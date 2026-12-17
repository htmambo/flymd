// 所见模式 V2：基于 Milkdown 的真实所见编辑视图
// 暴露 enable/disable 与 setMarkdown/getMarkdown 能力，供主流程挂接

import { history } from '@milkdown/plugin-history'
import { logDebug } from '../../core/logger'
import { postAttachMermaidSvgAdjust, scrubInvalidSvgSizeAttrs, getCachedMermaidSvg, cacheMermaidSvg } from '../../core/mermaid'
import { buildSanitizedMermaidSvg } from '../../core/mermaidSanitize'
import { sanitizePreviewWith } from '../../core/sanitize'
import { isCodeContentClipped } from '../../ui/codeExpandClip'
import { acquireEditLockAsync, bindEditLockEditor } from './editLock'
import { attachOverlayError } from './overlayError'
import {
  buildLocalMathReparseTransaction,
  findMathNodesInRange,
  mathChangedRangeKey,
  mathChangedRangePlugin,
  restoreSelectionAfterReparse,
} from './mathBlockReparse'
import { Editor, rootCtx, defaultValueCtx, editorViewOptionsCtx, editorViewCtx, commandsCtx, remarkStringifyOptionsCtx, parserCtx, prosePluginsCtx } from '@milkdown/core'
import { TextSelection, type Command } from '@milkdown/prose/state'
import { DOMParser as ProseDOMParser } from '@milkdown/prose/model'
import { readFile } from '@tauri-apps/plugin-fs'
// 用于外部（main.ts）在所见模式下插入 Markdown（文件拖放时复用普通模式逻辑）
import { replaceAll, getMarkdown } from '@milkdown/utils'
import { commonmark } from '@milkdown/preset-commonmark'
import { gfm } from '@milkdown/preset-gfm'
import { automd, inlineSyncConfig } from '@milkdown/plugin-automd'
import { listener, listenerCtx, type ListenerManager } from '@milkdown/plugin-listener'
import { upload, uploadConfig } from '@milkdown/plugin-upload'
import { uploader } from './plugins/paste'
import { protectExcelDollarRefs, unprotectExcelDollarRefs } from '../../utils/excelFormula'
import { getPasteUrlTitleFetchEnabled } from '../../core/pasteUrlTitle'
import { getPasteRemoteImagesEnabled } from '../../core/pasteRemoteImages'
import { hasDownloadableMarkdownImages } from '../../core/htmlPasteImages'
import { guessSyncedDocImageAbsPath } from '../../utils/localImagePath'
import { resolveLibraryRootImageAbsPath, resolveLocalImageAbsPathFromSrc } from '../../utils/localImageSrcResolve'
import { getLibraryScope } from '../../core/libraryConfig'
import { normalizeTabIndentText } from '../../utils/tabIndent'
import { getSymbolAutoCompletionEnabled } from '../../core/symbolAutoCompletion'
import { mermaidPlugin } from './plugins/mermaid'
import { mathInlineViewPlugin, mathBlockViewPlugin } from './plugins/math'
import { htmlMediaPlugin } from './plugins/htmlMedia'
import { calloutNode, calloutRemark, calloutViewPlugin } from './plugins/callout'
import { remarkHtmlInlineTags, subMark, supMark, abbrMark, htmlInlineTagStringifyHandlers } from './plugins/htmlInlineTags'
import { maybeConvertHtmlTableBlocksToGfm, isWysiwygHtmlTableSrcEditEnabled } from './plugins/htmlTable'
import { taskListTogglePlugin } from './plugins/taskList'
import { docBoundaryEscapePlugin, trailingParagraphPlugin } from './plugins/docBoundaryEscape'
import { clearExpandedCodeBlocks, codeBlockIndexFromDom, setCodeBlockExpandedByIndex, codeExpandDecorationPlugin, isCodeBlockExpandedByIndex } from './plugins/codeExpandState'
import { codeBlockJumpPlugin } from './plugins/codeBlockJump'
import { contentRootClassPlugin } from './plugins/contentRootClass'
import { guardStrongBoundaryForCommonMark, stripStrongBoundaryGuard } from '../../plugins/strongBoundaryCompat'
import { remarkMathPlugin, katexOptionsCtx, mathInlineSchema, mathBlockSchema, mathInlineInputRule, mathBlockInputRule } from '@milkdown/plugin-math'
import { liftListItem, sinkListItem } from 'prosemirror-schema-list'
import { deleteColumn, deleteRow } from 'prosemirror-tables'
import { buildTableInsertTransaction, isHeaderCellPos, type TableInsertKind } from './tableOps'
// 注：保留 automd 插件以提供编辑功能，通过 CSS 隐藏其 UI 组件
// 引入富文本所见视图的必要样式（避免工具条/布局错乱导致不可编辑/不可滚动）
// 注：不直接导入 @milkdown/crepe/style.css，避免 Vite 对未导出的样式路径解析失败。

let _editor: Editor | null = null
let _root: HTMLElement | null = null
let _onChange: ((md: string) => void) | null = null
let _suppressInitialUpdate = false
let _lastMd = ''
// 上次已通过 _onChange 通知外层的序列化结果；null = 本次 enable 尚未通知过。
// 序列化值不变的事务（属性类/格式化抵消）跳过下游 _onChange（textarea 全量写 + 行号 O(n) diff 空跑）。
let _lastNotifiedMd: string | null = null
// 最新文档对象的"原始序列化"（未经本文件后处理管线）与对应文档对象引用：
// 两者成对捕获（C3 配对），供 math reparse 定时器做新鲜度判定；
// 引用相等即说明缓存串对应当前文档，引用不等则退化为按文档实况判断，
// 防陈旧串覆盖新编辑。enable 时双双置 null。
let _lastRawSerializedMd: string | null = null
let _lastRawSerializedDoc: unknown = null
let _imgObserver: MutationObserver | null = null
let _overlayHost: HTMLDivElement | null = null
// 注：曾计划用 MutationObserver 监听 ProseMirror 清除我们插入的元素，
// 但该观察器从未被创建/挂载，按需渲染改为全局渲染，故此处不再保留声明。
// 同时移除的还有 _activeMermaidPre / _activeMermaidPreBySelection / _activeMermaidPreByMouse：
// 它们只被已删除的 onPmSelectionChange / onPmMouseMove 读写（“光标优先于鼠标”的按需渲染策略），
// 在 mousemove / selectionchange 监听被注释掉后已无写入方与读取方。
// 所见模式代码块复制按钮覆盖层
const _codeCopyWraps = new Map<HTMLElement, HTMLDivElement>()
let _codeCopyRaf: number | null = null
let _codeCopyHost: HTMLElement | null = null
let _pmView: any = null // 当前 milkdown EditorView（代码块序号计算等需要）
let _codeCopyScrollHandler: (() => void) | null = null
let _codeCopyRoot: HTMLElement | null = null
let _codeCopyRootScrollCaptureHandler: (() => void) | null = null
let _codeCopyResizeObserver: ResizeObserver | null = null
let _codeCopyWindowResizeHandler: (() => void) | null = null
let _inlineCodeMouseTimer: number | null = null
let _rootMouseDownHandler: ((ev: MouseEvent) => void) | null = null

// HTML 块节点视图选择器（耦合 Milkdown html 节点视图渲染结构）
const HTML_BLOCK_SELECTOR = 'span[data-type="html"]'
const HTML_NODE_TYPE = 'html'

// 所见模式 preprocessor:只处理所见模式不原生支持但有等价 GFM 语法的标签
// - <s>x</s>     → ~~x~~  (GFM strikethrough,preset-gfm 已支持,等价不污染)
// - <sub>/<sup>/<abbr> 通过 remark 插件 + $mark 扩展渲染,不动源 markdown
function transformInlineHtmlForWysiwyg(md: string): string {
  try {
    return md.replace(/<s>([^<]*?)<\/s>/g, (_m, inner) => `~~${inner}~~`)
  } catch {
    return md
  }
}

function hasDollarText(node: any): boolean {
  try { return String(node?.textContent || '').includes('$') } catch { return false }
}

function shouldSkipAutomdForDollar(payload: any): boolean {
  try {
    return hasDollarText(payload?.prevNode) ||
      hasDollarText(payload?.nextNode) ||
      String(payload?.text || '').includes('$')
  } catch {
    return false
  }
}

function isEscapedDollarSlash(text: string, slashIndex: number): boolean {
  if (text[slashIndex] !== '\\' || text[slashIndex + 1] !== '$') return false
  let count = 0
  for (let i = slashIndex; i >= 0 && text[i] === '\\'; i--) count++
  return (count & 1) === 1
}

function isEscapedDollar(text: string, dollarIndex: number): boolean {
  if (text[dollarIndex] !== '$') return false
  return dollarIndex > 0 && isEscapedDollarSlash(text, dollarIndex - 1)
}

function dollarContext(text: string, beforeEnd: number, afterStart: number): { before: string, after: string } {
  const size = 16
  const normalize = (s: string) => s.replace(/\\(?=\$)/g, '')
  return {
    before: normalize(text.slice(Math.max(0, beforeEnd - size), beforeEnd)),
    after: normalize(text.slice(afterStart, afterStart + size)),
  }
}

function contextMatchesEscapedDollar(
  token: { before: string, after: string },
  current: { before: string, after: string }
): boolean {
  const beforeOk = token.before.length >= 4 && token.before === current.before
  const afterOk = token.after.length >= 4 && token.after === current.after
  const shortOk = token.before === current.before && token.after === current.after
  return beforeOk || afterOk || shortOk
}

function restoreEscapedDollars(previousMd: string, nextMd: string): string {
  const prev = String(previousMd || '')
  const next = String(nextMd || '')
  if (!prev.includes('\\$') || !next.includes('$')) return next

  const tokens: Array<{ before: string, after: string, used: boolean }> = []
  for (let i = 0; i < prev.length - 1; i++) {
    if (!isEscapedDollarSlash(prev, i)) continue
    tokens.push({ ...dollarContext(prev, i, i + 2), used: false })
    i++
  }
  if (tokens.length < 1) return next

  let out = ''
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== '$' || isEscapedDollar(next, i)) {
      out += next[i]
      continue
    }
    const current = dollarContext(next, i, i + 1)
    const token = tokens.find((item) => !item.used && contextMatchesEscapedDollar(item, current))
    if (token) {
      token.used = true
      out += '\\$'
    } else {
      out += '$'
    }
  }
  return out
}

async function applyHtmlTableToGfmIfEnabled(): Promise<void> {
  if (!_editor) return
  try {
    const mdNow = await (_editor as any).action(getMarkdown())
    const current = stripStrongBoundaryGuard(String(mdNow || ''))
    const next = maybeConvertHtmlTableBlocksToGfm(current)
    if (next !== current) {
      await (_editor as any).action(replaceAll(guardStrongBoundaryForCommonMark(next)))
    }
  } catch {}
}

// 主题面板开关：无需重启所见模式也能立即生效
try {
  if (typeof window !== 'undefined') {
    window.addEventListener('flymd:wysiwyg:htmlTableToMd', () => {
      void applyHtmlTableToGfmIfEnabled()
    })
  }
} catch {}

// 根据 DOM 元素删除 Milkdown 文档中的对应节点（仅用于所见模式内简易删除）
function deleteWysiwygNodeByDom(el: HTMLElement | null, typeNames: string[]): void {
  try {
    if (!_editor || !el || !typeNames.length) return
    void _editor.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      const { state } = view
      let pos: number
      try {
        pos = view.posAtDOM(el, 0)
      } catch {
        const parent = el.parentElement
        if (!parent) return
        try {
          pos = view.posAtDOM(parent, 0)
        } catch {
          return
        }
      }
      const $pos = state.doc.resolve(pos)
      for (let d = $pos.depth; d > 0; d--) {
        const node = $pos.node(d)
        const name = node.type?.name
        if (!name || !typeNames.includes(name)) continue
        const from = $pos.before(d)
        const to = $pos.after(d)
        view.dispatch(state.tr.delete(from, to).scrollIntoView())
        return
      }
    })
  } catch {}
}

function runWysiwygTableCommandByDom(target: HTMLElement | null, cmd: Command): boolean {
  try {
    const view = _getView()
    if (!view) return false
    const cell = target?.closest?.('td,th') as HTMLElement | null
    if (!cell) return false

    const state = view.state
    let pos = 0
    try {
      pos = view.posAtDOM(cell, 0)
    } catch {
      return false
    }

    const tr0 = state.tr.setSelection(TextSelection.near(state.doc.resolve(pos))) as any
    const st0 = state.apply(tr0)

    let nextTr: any | null = null
    const ok = cmd(st0 as any, (tr: any) => { nextTr = tr }, view)
    if (!ok || !nextTr) return false

    try { nextTr = nextTr.scrollIntoView() } catch {}
    view.dispatch(nextTr)
    try { view.focus() } catch {}
    return true
  } catch {
    return false
  }
}

// 所见模式：表格右键操作（基于当前右键命中的单元格）
export function wysiwygV2DeleteTableRow(target: HTMLElement | null): boolean {
  return runWysiwygTableCommandByDom(target, deleteRow as any)
}

export function wysiwygV2DeleteTableColumn(target: HTMLElement | null): boolean {
  return runWysiwygTableCommandByDom(target, deleteColumn as any)
}

// 所见模式：表格插入行/列。
//
// 与删除操作不同，这里不能沿用 runWysiwygTableCommandByDom —— 它会先把选区挪到
// 单元格起始处（TextSelection.near），而插入列需要精确知道「被点击的是第几列」。
// 因此这里只做位置解析，不移动选区，由 tableOps 自行完成选区落点。
function runWysiwygTableInsertByDom(
  target: HTMLElement | null,
  kind: TableInsertKind,
): boolean {
  try {
    const view = _getView()
    if (!view) return false
    const cell = target?.closest?.('td,th') as HTMLElement | null
    if (!cell) return false

    let pos = 0
    try {
      pos = view.posAtDOM(cell, 0)
    } catch {
      return false
    }

    const tr = buildTableInsertTransaction(view.state, pos, kind)
    if (!tr) return false

    view.dispatch(tr)
    try { view.focus() } catch {}
    return true
  } catch {
    return false
  }
}

export function wysiwygV2InsertTableRowAbove(target: HTMLElement | null): boolean {
  return runWysiwygTableInsertByDom(target, 'rowAbove')
}

export function wysiwygV2InsertTableRowBelow(target: HTMLElement | null): boolean {
  return runWysiwygTableInsertByDom(target, 'rowBelow')
}

export function wysiwygV2InsertTableColumnLeft(target: HTMLElement | null): boolean {
  return runWysiwygTableInsertByDom(target, 'columnLeft')
}

export function wysiwygV2InsertTableColumnRight(target: HTMLElement | null): boolean {
  return runWysiwygTableInsertByDom(target, 'columnRight')
}

/**
 * 判断右键命中的单元格是否位于表头行。
 *
 * 与插入命令的守卫同源（都走 tableOps 的结构化判定），避免 UI 置灰态与命令
 * 实际行为出现分歧（例如表头行的 DOM 渲染并非 <th> 时的错位）。
 */
export function wysiwygV2IsHeaderCell(target: HTMLElement | null): boolean {
  try {
    const view = _getView()
    if (!view) return false
    const cell = target?.closest?.('td,th') as HTMLElement | null
    if (!cell) return false
    let pos = 0
    try {
      pos = view.posAtDOM(cell, 0)
    } catch {
      return false
    }
    return isHeaderCellPos(view.state, pos)
  } catch {
    return false
  }
}

function toLocalAbsFromSrc(src: string): string | null {
  try {
    if (!src) return null
    let s = String(src).trim()
    // 去掉 Markdown 尖括号 <...>
    if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1)
    // 尽量解码一次
    try { s = decodeURIComponent(s) } catch {}
    // data/blob/asset/http 跳过
    if (/^(data:|blob:|asset:|https?:)/i.test(s)) return null
    // file:// 解析
    if (/^file:/i.test(s)) {
      try {
        const u = new URL(s)
        let p = u.pathname || ''
        if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1)
        p = decodeURIComponent(p)
        if (/^[a-zA-Z]:\//.test(p)) p = p.replace(/\//g, '\\')
        return p
      } catch { /* fallthrough */ }
    }
    // Windows 盘符或 UNC
    if (/^[a-zA-Z]:[\\/]/.test(s)) return s.replace(/\//g, '\\')
    if (/^\\\\/.test(s)) return s.replace(/\//g, '\\')
    // 绝对路径（类 Unix）
    if (/^\//.test(s)) return s
    return null
  } catch { return null }
}

function fromFileUri(u: string): string | null {
  try {
    if (!/^file:/i.test(u)) return null
    const url = new URL(u)
    const host = url.hostname || ''
    let p = url.pathname || ''
    if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1)
    p = decodeURIComponent(p)
    if (host) {
      // UNC: file://server/share/path -> \\server\share\path
      const pathPart = p.replace(/^\//, '').replace(/\//g, '\\')
      return '\\' + '\\' + host + (pathPart ? '\\' + pathPart : '')
    }
    if (/^[a-zA-Z]:\//.test(p)) p = p.replace(/\//g, '\\')
    return p
  } catch { return null }
}
function extractBaseUrlFromHtml(html: string): string | undefined {
  try {
    const m = String(html || '').match(/<base\s+href=["']([^"']+)["']/i)
    return m && m[1] ? m[1] : undefined
  } catch {
    return undefined
  }
}

function hasDownloadableHtmlImages(html: string, baseUrl?: string): boolean {
  try {
    if (!/<img\b/i.test(html || '')) return false
    const template = document.createElement('template')
    template.innerHTML = html
    const imgs = Array.from(template.content.querySelectorAll('img[src]')) as HTMLImageElement[]
    for (const img of imgs) {
      const raw = String(img.getAttribute('src') || '').trim()
      if (/^(data:image\/|https?:\/\/)/i.test(raw)) return true
      if (baseUrl) {
        try {
          const u = new URL(raw, baseUrl)
          if (/^https?:$/i.test(u.protocol)) return true
        } catch {}
      }
    }
  } catch {}
  return false
}

function insertHtmlAtSelection(view: any, html: string): boolean {
  try {
    const template = document.createElement('template')
    template.innerHTML = html
    const slice = ProseDOMParser.fromSchema(view.state.schema).parseSlice(template.content.cloneNode(true) as any)
    view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
    return true
  } catch {
    return false
  }
}

function insertMarkdownAtSelection(markdown: string): boolean {
  try {
    let inserted = false
    _editor?.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      const parser = ctx.get(parserCtx)
      const source = guardStrongBoundaryForCommonMark(String(markdown || ''))
      const slice = parser(source)
      if (!slice || typeof slice === 'string') {
        view.dispatch(view.state.tr.insertText(String(markdown || '')).scrollIntoView())
        inserted = true
        return
      }
      view.dispatch(view.state.tr.replaceSelection(slice as any).scrollIntoView())
      inserted = true
    })
    return inserted
  } catch {
    return false
  }
}

function rewriteLocalImagesToAsset() {
  try {
    const host0 = _root as HTMLElement | null
    const host = (host0?.querySelector('.ProseMirror') as HTMLElement | null) || host0
    if (!host) return

    const getCurrentFilePath = async (): Promise<string | null> => {
      try {
        const fn = (window as any).flymdGetCurrentFilePath
        const v = typeof fn === 'function' ? await fn() : null
        return typeof v === 'string' && v ? v : null
      } catch { return null }
    }

    const toDataUrl = async (
      abs0: string,
      rawSrc = abs0,
    ): Promise<{ dataUrl: string; absPath: string } | null> => {
      try {
        let abs = abs0
        let bytes: Uint8Array | null = null
        try {
          bytes = (await readFile(abs as any)) as any
        } catch {
          bytes = null
        }
        if (!bytes) {
          const cur = await getCurrentFilePath()
          if (cur) {
            const libraryAbs = resolveLibraryRootImageAbsPath(rawSrc, cur, getLibraryScope().root)
            if (libraryAbs && libraryAbs !== abs0) {
              try {
                bytes = (await readFile(libraryAbs as any)) as any
                abs = libraryAbs
              } catch {
                bytes = null
              }
            }
            if (!bytes) {
              const remapped = guessSyncedDocImageAbsPath(cur, abs0)
              if (remapped && remapped !== abs0) {
                try {
                  bytes = (await readFile(remapped as any)) as any
                  abs = remapped
                } catch {
                  bytes = null
                }
              }
            }
          }
        }
        if (!bytes) return null
        const mime = (() => {
          const m = (abs || '').toLowerCase().match(/\.([a-z0-9]+)$/)
          switch (m?.[1]) {
            case 'jpg':
            case 'jpeg': return 'image/jpeg'
            case 'png': return 'image/png'
            case 'gif': return 'image/gif'
            case 'webp': return 'image/webp'
            case 'bmp': return 'image/bmp'
            case 'avif': return 'image/avif'
            case 'ico': return 'image/x-icon'
            case 'svg': return 'image/svg+xml'
            default: return 'application/octet-stream'
          }
        })()
        const blob = new Blob([bytes as BlobPart], { type: mime })
        const dataUrl = await new Promise<string>((resolve, reject) => {
          try {
            const fr = new FileReader()
            fr.onerror = () => reject(fr.error || new Error('读取图片失败'))
            fr.onload = () => resolve(String(fr.result || ''))
            fr.readAsDataURL(blob)
          } catch (e) { reject(e as any) }
        })
        return { dataUrl, absPath: abs }
      } catch { return null }
    }

    const convertOne = (imgEl: HTMLImageElement) => {
      try {
        const raw = imgEl.getAttribute('src') || ''
        // 记录原始 src，供所见模式图片编辑弹窗显示/编辑真实路径，而不是 base64
        if (!imgEl.getAttribute('data-flymd-src-raw')) {
          imgEl.setAttribute('data-flymd-src-raw', raw)
        }
        void (async () => {
          // 快路径：绝对路径/file:// 可同步识别，无需取 currentFilePath
          const absFast = toLocalAbsFromSrc(raw)
          if (absFast) {
            const r = await toDataUrl(absFast)
            if (r?.dataUrl) {
              try { imgEl.setAttribute('data-abs-path', r.absPath) } catch {}
              if (imgEl.src !== r.dataUrl) imgEl.src = r.dataUrl
            }
            return
          }

          // 相对路径：依赖当前文档路径作为 base
          const cur = await getCurrentFilePath()
          const abs = resolveLocalImageAbsPathFromSrc(raw, cur)
          if (!abs) return
          const r = await toDataUrl(abs, raw)
          if (r?.dataUrl) {
            try { imgEl.setAttribute('data-abs-path', r.absPath) } catch {}
            if (imgEl.src !== r.dataUrl) imgEl.src = r.dataUrl
          }
        })()
      } catch {}
    }

    host.querySelectorAll('img[src]').forEach((img) => { try { convertOne(img as HTMLImageElement) } catch {} })

    if (_imgObserver) { try { _imgObserver.disconnect() } catch {} }
    _imgObserver = new MutationObserver((list) => {
      try {
        for (const m of list) {
          if (m.type === 'attributes' && (m.target as any)?.tagName === 'IMG') {
            const el = m.target as HTMLImageElement
            if (!m.attributeName || m.attributeName.toLowerCase() === 'src') convertOne(el)
          } else if (m.type === 'childList') {
            m.addedNodes.forEach((n) => {
              try {
                if ((n as any)?.nodeType === 1) {
                  const el = n as Element
                  if (el.tagName === 'IMG') { convertOne(el as any) }
                  el.querySelectorAll?.('img[src]')?.forEach((img) => { try { convertOne(img as HTMLImageElement) } catch {} })
                }
              } catch {}
            })
          }
        }
      } catch {}
    })
    _imgObserver.observe(host, { subtree: true, attributes: true, attributeFilter: ['src'], childList: true })
  } catch {}
}

function cleanupEditorOnly() {
  try { if (_imgObserver) { _imgObserver.disconnect(); _imgObserver = null } } catch {}
  try { cleanupCodeCopyOverlay() } catch {}
  // 解绑上一次 enable 注册的 table hover 监听器,避免反复 enable 导致监听器累积卡死
  try {
    const host = _root?.querySelector?.('.ProseMirror') as HTMLElement | null
    if (host && (host as any).__tableHoverCleanup) {
      try { (host as any).__tableHoverCleanup() } catch {}
      ;(host as any).__tableHoverCleanup = null
    }
  } catch {}
  if (_editor) {
    try { _editor.destroy() } catch {}
    _editor = null
  }
}

export async function enableWysiwygV2(root: HTMLElement, initialMd: string, onChange: (md: string) => void) {
  // 规范化内容：空内容也是合法的（新文档或空文档）
  const content0 = normalizeTabIndentText((initialMd || '').toString())
  // 把 <s>/<sub>/<sup> 三个所见模式不原生识别的 HTML 标签转成等价形式
  // - <s>...</s>     -> ~~...~~      (GFM strikethrough,preset-gfm 支持)
  // - <sub>...</sub> -> 保留 HTML    (remark 插件 + $mark 渲染)
  // - <sup>...</sup> -> 保留 HTML    (同上)
  // 只对 inline 形式做转换(行内非 <table> 等块级),不影响块级 HTML
  const content1 = transformInlineHtmlForWysiwyg(content0)
  const content = maybeConvertHtmlTableBlocksToGfm(content1)
  // 保护 Excel 公式里的 `$`，避免被 remark-math / 输入规则误识别为行内数学
  const contentForEditor = guardStrongBoundaryForCommonMark(protectExcelDollarRefs(content))
  console.log('[WYSIWYG V2] enableWysiwygV2 called, content length:', content.length)
  // perf 批次 H4 定位：启用链路各阶段 console.error 直写 stderr（同步块内可观测）
  const _wT0 = performance.now()
  // 文件 logger 版本：await 边界之间可落盘（console 版本仅同步块内可见）
  const _wMarkF = (at: string) => { try { logDebug('[WYSIWYG 启用链]', `${at} ${Math.round(performance.now() - _wT0)}ms`) } catch {} }
  const _wMark = (at: string) => { try { console.error('[WYSIWYG diag]', at, Math.round(performance.now() - _wT0) + 'ms') } catch {} }
  _wMark('预处理完成(guard/protect)')
  _wMarkF('预处理完成(guard/protect)');

  // 仅销毁旧编辑器与观察器，保留外层传入的 root（避免被移除导致空白）
  cleanupEditorOnly()
  _root = root
  _onChange = onChange
  _suppressInitialUpdate = true
  _lastMd = content
  _lastNotifiedMd = null
  _lastRawSerializedMd = null
  _lastRawSerializedDoc = null

  _wMark('cleanup/状态复位完成')
  _wMarkF('cleanup/状态复位完成');
  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, root)
      ctx.set(defaultValueCtx, contentForEditor)
      // 配置编辑器视图选项，确保可编辑
      ctx.set(editorViewOptionsCtx, { editable: () => true })
      // 文档边界插件（首块上方逃逸 + 末尾空段落）：直接注入 prose 插件列表。
      // 不走 .use($prose(...)) —— 其 SchemaReady 异步加载链路在本接入方式下会静默不生效。
      ctx.update(prosePluginsCtx, (ps) => [...ps, contentRootClassPlugin, docBoundaryEscapePlugin, trailingParagraphPlugin, codeExpandDecorationPlugin, codeBlockJumpPlugin, mathChangedRangePlugin])
      // 配置上传：接入现有图床上传逻辑，同时允许从 HTML 粘贴的文件触发上传
      try {
        ctx.update(uploadConfig.key, (prev) => ({
          ...prev,
          uploader,
          enableHtmlFileUploader: true,
        }))
      } catch {}
      // 统一 Markdown 序列化时的无序列表标记为 '-'，避免 Milkdown 默认改写为 '*'
      try {
        ctx.update(remarkStringifyOptionsCtx, (prev) => ({
          ...prev,
          bullet: '-',
          handlers: { ...(prev as any)?.handlers, ...htmlInlineTagStringifyHandlers },
        } as any))
      } catch {}
      try {
        ctx.update(inlineSyncConfig.key, (prev: any) => {
          const shouldSyncNode = typeof prev?.shouldSyncNode === 'function'
            ? prev.shouldSyncNode
            : null
          return {
            ...prev,
            shouldSyncNode: (payload: any) => {
              if (shouldSkipAutomdForDollar(payload)) return false
              return shouldSyncNode ? shouldSyncNode(payload) : false
            },
          }
        })
      } catch {}
    })
    .use(commonmark)
    .use(gfm)
    .use(taskListTogglePlugin)
    .use(upload)
    .use(remarkMathPlugin)
    .use(katexOptionsCtx)
    .use(mathInlineSchema)
    .use(mathBlockSchema)
    .use(mathInlineInputRule)
    .use(mathBlockInputRule)
    .use(mathInlineViewPlugin)
    .use(mathBlockViewPlugin)
    .use(mermaidPlugin)
    .use(htmlMediaPlugin)
    .use(calloutNode)
    .use(calloutRemark)
    .use(calloutViewPlugin)
    .use(remarkHtmlInlineTags)
    .use(subMark)
    .use(supMark)
    .use(abbrMark)
    .use(automd)
    .use(listener)
    .use(history)
    .create()
  _wMark('Editor.create 完成(milkdown 解析+PM 文档构建)')
  _wMarkF('Editor.create 完成(milkdown 解析+PM 文档构建)');

  // 文档边界规范化：当文档末尾是 code_block/math_block 等"无文本入口"的块时，
  // plugin-trailing 需要通过一次事务在末尾补空段落（否则点击块下方/按↓无法逃出）。
  // 在注册 listener 之前静默派发一次空事务触发该规则，避免打开文档即触发 onChange/脏标记；
  // 若文档确有变化，同步刷新 _lastMd 使后续编辑的转义还原逻辑基于最新序列化结果。
  try {
    const view0 = (editor as any).ctx.get(editorViewCtx)
    if (view0?.state) {
      const docBefore = view0.state.doc
      view0.dispatch(view0.state.tr.setMeta('addToHistory', false))
      if (!view0.state.doc.eq(docBefore)) {
        const mdAfter = String(await (editor as any).action(getMarkdown()) || '')
        _lastMd = mdAfter
      }
    }
  } catch {}
  // 代码块展开状态按会话记忆，切换文档/重建编辑器时清空；缓存 view 供序号计算
  try { clearExpandedCodeBlocks() } catch {}
  try { _pmView = (editor as any).ctx.get(editorViewCtx) } catch {}

  try { rewriteLocalImagesToAsset() } catch {}

  try { rewriteLocalImagesToAsset() } catch {}
  // 初次渲染后聚焦
  try {
    const view = (editor as any).ctx.get(editorViewCtx)
    requestAnimationFrame(() => { try { view?.focus() } catch {} })
  } catch {}
  // 初次渲染后重写本地图片为 asset: url（仅影响 DOM，不改 Markdown）
  try { setTimeout(() => { try { rewriteLocalImagesToAsset() } catch {} }, 0) } catch {}
  // 首次挂载后运行一次增强渲染（Mermaid 块）- 已由 Milkdown 插件自动处理
  // try { setTimeout(() => { try { scheduleMermaidRender() } catch {} }, 60) } catch {}
  // try { window.addEventListener('resize', () => { try { scheduleMermaidRender() } catch {} }) } catch {}
  // 成功创建后清理占位文案（仅移除纯文本节点，不影响编辑器 DOM）
  try {
    if (_root && _root.firstChild && (_root.firstChild as any).nodeType === 3) {
      _root.removeChild(_root.firstChild)
    }
  } catch {}
  // 兜底：确保编辑区可见且占满容器
  try {
    const pm = _root?.querySelector('.ProseMirror') as HTMLElement | null
    if (pm) {
      pm.style.display = 'block'
      pm.style.minHeight = '100%'
      pm.style.width = '100%'
      // 所见模式内：中英文括号/引号成对补全/跳过/成对删除（仅限 ProseMirror 视图）
      try { setupBracketPairingForWysiwyg(pm) } catch {}
      // 滚动时刷新覆盖渲染（重定位 Mermaid 预览块）- 已由 Milkdown 插件处理
      // try { pm.addEventListener('scroll', () => { try { scheduleMermaidRender() } catch {} }) } catch {}
      // 鼠标/光标触发 Mermaid 渲染（非实时）- 注释掉按需渲染，改用全局渲染
      // try { pm.addEventListener('mousemove', (ev) => { try { onPmMouseMove(ev as any) } catch {} }, true) } catch {}
      // try { document.addEventListener('selectionchange', () => { try { onPmSelectionChange() } catch {} }, true) } catch {} 
      // 双击 KaTeX / Mermaid / 图片 进入源码编辑
      try { pm.addEventListener('dblclick', (ev) => {
  const t = ev.target as HTMLElement | null;
  const mathHit = t?.closest?.("div[data-type='math_block']") || t?.closest?.("span[data-type='math_inline']");
  if (mathHit) { ev.stopPropagation(); try { enterLatexSourceEdit(mathHit as HTMLElement) } catch {}; return; }
  const imgHit = t?.closest?.('img');
  if (imgHit) { ev.stopPropagation(); try { enterImageSourceEdit(imgHit as HTMLElement) } catch {}; return; }
  // 仅对 HTML 块级表格（htmlMediaPlugin 渲染的 span[data-type="html"] > table）
  // 提供 HTML 源码编辑；GFM 表格本身即可见即可编辑，无需此入口。
  const tableHit = t?.closest?.('table');
  if (tableHit && tableHit.closest?.(HTML_BLOCK_SELECTOR) && isWysiwygHtmlTableSrcEditEnabled()) {
    ev.stopPropagation();
    try { enterTableSourceEdit(tableHit as HTMLElement) } catch {};
    return;
  }
  // 其它 HTML 块（htmlMediaPlugin 渲染为转义文本的 span[data-type="html"]）
  // 双击进入源码编辑；函数内部会再校验开关与块类型。
  const htmlHit = t?.closest?.(HTML_BLOCK_SELECTOR);
  if (htmlHit && isWysiwygHtmlTableSrcEditEnabled()) {
    ev.stopPropagation();
    try { enterHtmlBlockSourceEdit(htmlHit as HTMLElement) } catch {};
    return;
  }
}, true) } catch {} 
      try {
        pm.addEventListener('keydown', (ev) => {
          try {
            const kev = ev as KeyboardEvent
            if (kev.key === 'ArrowRight') {
              if (exitInlineCodeToRight()) {
                kev.preventDefault()
                try { kev.stopPropagation() } catch {}
                try { (kev as any).stopImmediatePropagation?.() } catch {}
              }
              return
            }
            if (kev.key === 'Enter') {
              tryHandleMathEnter(kev)
            }
          } catch {}
        }, true)
      } catch {}
      // 所见模式内粘贴 URL：支持和编辑模式一致的“抓取网页标题并插入链接”行为
      try {
        pm.addEventListener('paste', (ev: ClipboardEvent) => {
          try {
            const dt = ev.clipboardData
            if (!dt) return
            const plainText = dt.getData('text/plain') || dt.getData('text') || ''
            const plainTrim = plainText.trim()
            let pasteCombo: 'normal' | 'plain' | null = null
            try {
              const v = (window as any).__flymdLastPasteCombo
              pasteCombo = (v === 'normal' || v === 'plain') ? v : null
              ;(window as any).__flymdLastPasteCombo = null
            } catch {}
            if (pasteCombo === 'normal' && getPasteUrlTitleFetchEnabled() && plainTrim && /^https?:\/\/[^\s]+$/i.test(plainTrim)) {
              ev.preventDefault()
              void handleWysiwygPasteUrl(plainTrim)
              return
            }

            const html = dt.getData('text/html') || ''
            const baseUrl = extractBaseUrlFromHtml(html)
            if (pasteCombo !== 'plain' && getPasteRemoteImagesEnabled() && plainText && hasDownloadableMarkdownImages(plainText, baseUrl)) {
              ev.preventDefault()
              try { ev.stopPropagation() } catch {}
              try { (ev as any).stopImmediatePropagation?.() } catch {}
              void (async () => {
                let noticeId = ''
                try {
                  const rewriter = (window as any).flymdRewriteMarkdownImages
                  const rewritten = typeof rewriter === 'function'
                    ? await rewriter(plainText, {
                        baseUrl,
                        forceLocal: true,
                        onProgress: (done: number, total: number) => {
                          if (!total) return
                          try {
                            const nm = (window as any).NotificationManager
                            if (!noticeId && nm?.show) noticeId = nm.show('extension', `正在下载图片 0/${total}`, 0)
                            if (noticeId && nm?.updateMessage) nm.updateMessage(noticeId, `正在下载图片 ${Math.min(done, total)}/${total}`)
                          } catch {}
                        },
                      })
                    : { markdown: plainText }
                  const text = String(rewritten?.markdown || plainText)
                  if (!insertMarkdownAtSelection(text)) {
                    const view = _getView()
                    if (view) view.dispatch(view.state.tr.insertText(text).scrollIntoView())
                  }
                } catch {
                  try {
                    const view = _getView()
                    if (view) view.dispatch(view.state.tr.insertText(plainText).scrollIntoView())
                  } catch {}
                } finally {
                  try {
                    const nm = (window as any).NotificationManager
                    if (noticeId && nm?.hide) nm.hide(noticeId)
                  } catch {}
                }
              })()
              return
            }

            if (pasteCombo !== 'plain' && getPasteRemoteImagesEnabled() && html && hasDownloadableHtmlImages(html, baseUrl)) {
              ev.preventDefault()
              try { ev.stopPropagation() } catch {}
              try { (ev as any).stopImmediatePropagation?.() } catch {}
              void (async () => {
                let noticeId = ''
                try {
                  let safe = html
                  try {
                    // 安全整改 F-1.4：改用项目自己的 PREVIEW_SANITIZE_CONFIG，
                    // 而不是 DOMPurify 默认配置（默认放行 style 属性与 form/input，
                    // 与预览侧策略不一致）。
                    const mod: any = await import('dompurify')
                    const DOMPurify = mod?.default || mod
                    safe = sanitizePreviewWith(DOMPurify, html)
                  } catch {}
                  const rewriter = (window as any).flymdRewriteHtmlImages
                  const rewritten = typeof rewriter === 'function'
                    ? await rewriter(safe, {
                        baseUrl,
                        forceLocal: true,
                        onProgress: (done: number, total: number) => {
                          if (!total) return
                          try {
                            const nm = (window as any).NotificationManager
                            if (!noticeId && nm?.show) noticeId = nm.show('extension', `正在下载图片 0/${total}`, 0)
                            if (noticeId && nm?.updateMessage) nm.updateMessage(noticeId, `正在下载图片 ${Math.min(done, total)}/${total}`)
                          } catch {}
                        },
                      })
                    : { html: safe }
                  const view = _getView()
                  if (!view) return
                  const ok = insertHtmlAtSelection(view, String(rewritten?.html || safe))
                  if (!ok && plainText) {
                    view.dispatch(view.state.tr.insertText(plainText).scrollIntoView())
                  }
                } catch {
                  try {
                    const view = _getView()
                    if (view && plainText) view.dispatch(view.state.tr.insertText(plainText).scrollIntoView())
                  } catch {}
                } finally {
                  try {
                    const nm = (window as any).NotificationManager
                    if (noticeId && nm?.hide) nm.hide(noticeId)
                  } catch {}
                }
              })()
            }
          } catch {}
        }, true)
      } catch {}
      try { pm.addEventListener('mouseup', () => { try { scheduleInlineCodeMouseExit() } catch {} }, true) } catch {}
      try { pm.addEventListener('touchend', () => { try { scheduleInlineCodeMouseExit() } catch {} }, true) } catch {}
      try { setupCodeCopyOverlay(pm) } catch {}
      try { setupTableHoverButton(pm) } catch {}
    }
    const host = _root?.firstElementChild as HTMLElement | null
    if (host) {
      host.style.display = host.style.display || 'block'
      host.style.minHeight = host.style.minHeight || '100%'
      host.style.width = host.style.width || '100%'
    }
  } catch {}
  // 监听内容更新并回写给外层（用于保存与切回源码视图）
  try {
    const ctx = (editor as any).ctx
    const lm = ctx.get(listenerCtx) as ListenerManager
    try {
      // 注：ListenerManager 上原方法名是 'updated'，原代码误写为 'docChanged'
      // （老版本 listener API 曾有同名方法，新版本已合并到 updated）
      lm.updated((_ctx) => {
        if (_suppressInitialUpdate) return
        // 捕获当前文档对象引用（C3）：与 markdownUpdated 的原始序列化配对，
        // 供 reparse 定时器做新鲜度判定；两处各捕获一次，先后顺序无关
        try {
          const v = (_editor as any)?.ctx?.get?.(editorViewCtx)
          _lastRawSerializedDoc = v?.state?.doc ?? null
        } catch {}
        // scheduleMermaidRender() // 已由 Milkdown 插件处理
        try { scheduleMathBlockReparse() } catch {}
      })
    } catch {}
    lm.markdownUpdated((_ctx, markdown) => {
      if (_suppressInitialUpdate) return
      const md0 = String(markdown)
      // 记录原始序列化（C3，reparse 定时器复用）；文档引用同帧重捕获，保证成对更新
      _lastRawSerializedMd = md0
      try {
        const v0 = (_editor as any)?.ctx?.get?.(editorViewCtx)
        _lastRawSerializedDoc = v0?.state?.doc ?? null
      } catch {}
      // 统一 Windows/UNC/含空格路径的图片写法：在 Markdown 中为目标包上尖括号 <...>
      // 快跳（超集条件）：正则必需的 '](' 不存在时 pass 必为 no-op，省一次全文正则扫描
      const md2 = !md0.includes('](') ? md0 : (() => {
        try {
          return md0.replace(/!\[[^\]]*\]\(([^)]+)\)/g, (m, g1) => {
            const s = String(g1 || '').trim()
            // 已经是 <...> 的不处理
            if (s.startsWith('<') && s.endsWith('>')) return m
            const dec = (() => { try { return decodeURIComponent(s) } catch { return s } })()
            const localFromFile = fromFileUri(dec)
            if (localFromFile) return m.replace(s, `<${localFromFile}>`)
            const looksLocal = /^(?:file:|[a-zA-Z]:[\\/]|\\\\|\/)/.test(dec)
            const hasSpaceOrSlash = /[\s()\\]/.test(dec)
            if (looksLocal && hasSpaceOrSlash) {
              return m.replace(s, `<${dec}>`)
            }
            return m
          })
        } catch { return md0 }
      })()
      // Markdown转义字符反转义处理：还原被 Milkdown/remark 转义的方括号
      // 快跳：无反斜杠时不可能存在 \[ \] \[\[ 转义序列
      const md3 = !md2.includes('\\') ? md2 : (() => {
        try {
          let s = String(md2)
          // 第1步：还原 Obsidian 双向链接 \[\[ -> [[
          // 必须先处理双方括号，避免后续单方括号处理影响它
          s = s.replace(/\\\[\[/g, '[[').replace(/\\\]\]/g, ']]')
          // 第2步：还原单个方括号的转义 \[ -> [ 和 \] -> ]
          // 使用简单的全局替换，因为双方括号已经在第1步处理过了
          s = s.replace(/\\\[/g, '[').replace(/\\\]/g, ']')
          return s
        } catch { return md2 }
      })()
      // 快跳：stripStrongBoundaryGuard 仅删除零宽空格
      const md3Clean = md3.includes('\u200B') ? stripStrongBoundaryGuard(md3) : md3
      const md3Restored = restoreEscapedDollars(_lastMd, md3Clean)
      // 快跳：unprotectExcelDollarRefs 只在存在 \$ 序列时可能改动
      const md3Unprotected = md3Restored.includes('\\$') ? unprotectExcelDollarRefs(md3Restored) : md3Restored
      const md4 = normalizeTabIndentText(md3Unprotected)
      _lastMd = md4
      // 序列化结果与上次已通知值相同（属性类事务/格式化抵消）时跳过 _onChange：
      // 下游是 textarea 全量写 + 行号 O(n) diff，值相同则纯属空跑。
      // rewriteLocalImagesToAsset / scheduleCodeCopyRefresh 保留在守卫外，
      // 保留"上次执行瞬态失败、本次重试"的既有语义。
      if (md4 !== _lastNotifiedMd) {
        _lastNotifiedMd = md4
        try { _onChange?.(md4) } catch {}
      }
      try { setTimeout(() => { try { rewriteLocalImagesToAsset() } catch {} }, 0) } catch {}
      try { scheduleCodeCopyRefresh() } catch {}
      // Markdown 更新时，也刷新 Mermaid 渲染 - 已由 Milkdown 插件处理
      // scheduleMermaidRender()
    })
  } catch {}
  _suppressInitialUpdate = false
  _editor = editor
  _wMark('listener 注册完成')
  _wMarkF('listener 注册完成');
  // 把 editor 引用注入 editLock,使浮层源码编辑期间可以冻结整个编辑器
  try { bindEditLockEditor(() => _editor) } catch {}
  // 初次内容渲染完成后再刷一次代码块按钮覆盖层，避免“打开文件按钮不出现直到首次编辑”
  try { setTimeout(() => { try { scheduleCodeCopyRefresh() } catch {} }, 0) } catch {}
  // 围栏 math/katex/latex 代码块转换为 math_block 节点,让所见模式正确显示公式
  try { void transformMathFencesToMathBlocks(editor) } catch {}
  _wMark('enableWysiwygV2 全链路完成')
  _wMarkF('enableWysiwygV2 全链路完成');
}

// 围栏 math/katex/latex 代码块 → math_block 节点转换
// 所见模式的 code_block 节点走 hljs 高亮,不能直接渲染公式;
// 转换到 math_block 后由 milkdown-plugin-math + KaTeX 接管。
// 转换在 enable 完成后做一次,用户在所见模式下改 lang 不会自动同步
// (后续可加 post-processor)。
async function transformMathFencesToMathBlocks(editor: any): Promise<void> {
  try {
    const view: any = editor?.ctx?.get?.(editorViewCtx)
    if (!view) return
    const state = view.state
    const schema = state.schema
    const mathBlock = schema.nodes['math_block']
    const codeBlock = schema.nodes['code_block']
    if (!mathBlock || !codeBlock) return
    // 找到所有 lang=math|katex|latex 的 code_block
    const targets: Array<{ from: number; to: number; value: string }> = []
    state.doc.descendants((node: any, pos: number) => {
      if (node.type === codeBlock) {
        const lang = (node.attrs?.language || '').toLowerCase()
        if (lang === 'math' || lang === 'katex' || lang === 'latex') {
          const value = String(node.textContent || '')
          // 去掉围栏代码块常见的 $$..$$ 或 $..$ 包装
          let stripped = value.trim()
          stripped = stripped.replace(/^\\?\$\$([\s\S]*?)\\?\$\$/m, '$1').trim()
          stripped = stripped.replace(/^\\?\$(.*?)\\?\$/m, '$1').trim()
          // 还原 markdown 常见的 \_  转义(用户从 markdown 复制围栏时常会带,
          // KaTeX 不会自动去掉 \_  反斜杠,需要显式还原)
          stripped = stripped.replace(/\\\(/g, '(').replace(/\\\)/g, ')')
          stripped = stripped.replace(/\\_/g, '_')
          stripped = stripped.replace(/\\\[/g, '[').replace(/\\\]/g, ']')
          targets.push({ from: pos, to: pos + node.nodeSize, value: stripped })
        }
      }
    })
    if (!targets.length) return
    let tr = state.tr
    // 倒序替换,避免位置漂移
    for (const t of targets.reverse()) {
      const node = mathBlock.create({ value: t.value })
      tr = tr.replaceRangeWith(t.from, t.to, node)
    }
    view.dispatch(tr)
    console.log('[wysiwyg] 已转换', targets.length, '个 math/katex/latex 围栏为 math_block')
  } catch (e) {
    console.warn('[wysiwyg] 转换 math 围栏失败:', e)
  }
}

export async function disableWysiwygV2() {
  // 先立即隐藏根节点，避免长文本时 await 期间的视觉不一致
  try {
    const host = document.getElementById('md-wysiwyg-root') as HTMLElement | null
    if (host) host.style.display = 'none'
  } catch {}
  try {
    if (_editor) {
      try {
        const mdNow = await (_editor as any).action(getMarkdown())
        const clean = stripStrongBoundaryGuard(String(mdNow || ''))
        _lastMd = normalizeTabIndentText(unprotectExcelDollarRefs(restoreEscapedDollars(_lastMd, clean)))
      } catch {}
    }
  } catch {}
  try { if (_imgObserver) { _imgObserver.disconnect(); _imgObserver = null } } catch {}
  try { cleanupCodeCopyOverlay() } catch {}
  try { clearExpandedCodeBlocks() } catch {}
  try { _pmView = null } catch {}
  try { if (_overlayHost && _overlayHost.parentElement) { _overlayHost.parentElement.removeChild(_overlayHost); _overlayHost = null } } catch {}
  if (_editor) {
    try { await _editor.destroy() } catch {}
    _editor = null
    try { bindEditLockEditor(() => null) } catch {}
  }
  try {
    // 隐藏并移除根节点，避免覆盖层残留拦截点击
    const host = document.getElementById('md-wysiwyg-root') as HTMLElement | null
    if (host) {
      try { host.style.display = 'none' } catch {}
      try { host.innerHTML = '' } catch {}
      try { host.parentElement?.removeChild(host) } catch {}
    }
  } catch {}
  _root = null
  _onChange = null
}

export function isWysiwygV2Enabled(): boolean { return !!_editor }

// 供外部调用：将整个文档替换为指定 Markdown（简易接口）
export async function wysiwygV2ReplaceAll(markdown: string) {
  if (!_editor) return
  try {
    const ctx: any = (_editor as any).ctx
    // 若 editorView 尚未就绪或已被销毁，直接跳过，避免 MilkdownError 冒泡
    try { ctx.get(editorViewCtx) } catch { return }
    const next0 = maybeConvertHtmlTableBlocksToGfm(String(markdown || ''))
    _lastMd = normalizeTabIndentText(next0)
    const next = protectExcelDollarRefs(normalizeTabIndentText(next0))
    await _editor.action(replaceAll(next))
  } catch {}
}

// =============== 所见模式：查找 / 替换（Ctrl+H 面板接入） ===============
// 说明：
// - 简化实现：仅在单个文本节点内匹配，不跨节点；
// - 支持大小写开关、前后查找；
// - 替换：当前选区精确匹配则替换，否则先定位到下一处再替换；
// - 全部替换：单事务从后往前批量替换，避免位置偏移；

function _getView(): any { try { return (_editor as any)?.ctx?.get?.(editorViewCtx) } catch { return null } }

// 所见模式：列表项 Tab/Shift+Tab 缩进（次级列表/反缩进）
// 返回 true 表示“当前选区在列表项中，已尝试处理（无论是否真正发生缩进）”，外层应停止再做段落缩进。
export function wysiwygV2HandleListTab(outdent: boolean): boolean {
  try {
    const view = _getView()
    if (!view) return false
    const state = view.state
    const listItemType: any = (state as any)?.schema?.nodes?.list_item
    if (!listItemType) return false
    const sel: any = state.selection as any
    const $from: any = sel?.$from
    if (!$from) return false
    let inListItem = false
    for (let d = $from.depth; d > 0; d--) {
      if ($from.node(d)?.type === listItemType) { inListItem = true; break }
    }
    if (!inListItem) return false

    const cmd = outdent ? liftListItem(listItemType) : sinkListItem(listItemType)
    try { cmd(state as any, view.dispatch, view) } catch {}
    try { view.focus() } catch {}
    return true
  } catch { return false }
}
// 所见模式内“粘贴 URL 自动抓取标题”逻辑：在 ProseMirror 文档上直接构造/更新链接节点
async function handleWysiwygPasteUrl(url: string) {
  const href = String(url || '').trim()
  if (!href) return
  const placeholder = '正在抓取title'
  try { await wysiwygV2ApplyLink(href, placeholder) } catch {}
  let finalLabel = href
  try {
    const fn = (typeof window !== 'undefined') ? (window as any).flymdFetchPageTitle : null
    if (typeof fn === 'function') {
      const title = await fn(href)
      if (title && String(title).trim()) {
        const safe = String(title).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[\[\]]/g, '\\$&')
        if (safe) finalLabel = safe
      }
    }
  } catch {}
  if (!finalLabel || finalLabel === placeholder) return
  try { updateFirstLinkLabel(placeholder, finalLabel, href) } catch {}
}
// 在文档中找到第一个文本为 oldLabel 且 href 匹配的链接，并用 newLabel 替换其文本
function updateFirstLinkLabel(oldLabel: string, newLabel: string, href: string) {
  try {
    const view = _getView()
    if (!view) return
    const st = view.state
    const schema = st.schema as any
    const linkType = schema?.marks?.link
    if (!linkType) return
    // 注：TS 5.x 闭包内的赋值无法跨回调传播；用本地 alias 重新声明为声明类型，
    // 避免 TS 把 let 变量在闭包外的类型漏为 null 进而窄化成 never。
    let target: { from: number, to: number, node: any } | null = null
    st.doc.descendants((node: any, pos: number): boolean => {
      if (!node?.isText) return true
      const text = String(node.text || '')
      if (text !== oldLabel) return true
      const hasLink = (node.marks || []).some((m: any) => m.type === linkType && String(m.attrs?.href || '') === href)
      if (!hasLink) return true
      target = { from: pos, to: pos + text.length, node }
      return false
    })
    const found = target as { from: number, to: number, node: any } | null
    if (!found) return
    // 提取现有 link mark 的属性
    const targetNode = found.node
    const existingLink = (targetNode.marks || []).find((m: any) => m.type === linkType)
    const attrs = existingLink?.attrs || { href }
    // 创建带 link mark 的新文本节点
    const textNode = schema.text(newLabel, [linkType.create(attrs)])
    // 用 replaceWith 替换，保留 link mark
    const tr = st.tr.replaceWith(found.from, found.to, textNode).scrollIntoView()
    view.dispatch(tr)
  } catch {}
}

// 所见模式：中英文括号/引号成对补全 / 跳过右侧 / 成对删除（仅作用于 ProseMirror 视图，不影响源码模式逻辑）
function setupBracketPairingForWysiwyg(pm: HTMLElement | null) {
  try {
    if (!pm) return
  } catch { return }

  // 判断鼠标按下是否落在滚动条区域（否则会被“兜底 mousedown”误判为外部空白点击）
  const isMouseDownOnScrollbar = (ev: MouseEvent, el: HTMLElement): boolean => {
    try {
      const rc = el.getBoundingClientRect()
      const x = ev.clientX
      const y = ev.clientY
      if (x < rc.left || x > rc.right || y < rc.top || y > rc.bottom) return false

      const scrollableY = el.scrollHeight > el.clientHeight + 1
      const scrollableX = el.scrollWidth > el.clientWidth + 1
      if (!scrollableY && !scrollableX) return false

      // 非 overlay 滚动条：通过几何差值能准确拿到尺寸；overlay 场景差值可能为 0，用兜底宽度近似。
      const barW0 = Math.max(0, el.offsetWidth - el.clientWidth)
      const barH0 = Math.max(0, el.offsetHeight - el.clientHeight)
      const fallback = 20
      const barW = barW0 || (scrollableY ? fallback : 0)
      const barH = barH0 || (scrollableX ? fallback : 0)

      const onV = barW > 0 && x >= (rc.right - barW - 1)
      const onH = barH > 0 && y >= (rc.bottom - barH - 1)
      return onV || onH
    } catch { return false }
  }

  // 仅包含括号/引号类标点，不处理 * / _ / ~ 等 Markdown 语法
  const OPEN_TO_CLOSE: Record<string, string> = {
    '(': ')',
    '[': ']',
    '{': '}',
    '"': '"',
    "'": "'",
  }
  const CLOSERS = new Set<string>(Object.values(OPEN_TO_CLOSE))
  let prevSelFrom = 0
  let prevSelTo = 0
  let prevSelText = ''
  let _lastWrapTs = 0  // 记录上次环抱补全的时间戳，用于防抖

  const snapshotSelection = () => {
    try {
      const view = _getView()
      if (!view) return
      const st = view.state
      const sel = st.selection
      if (!(sel instanceof TextSelection)) return
      prevSelFrom = sel.from >>> 0
      prevSelTo = sel.to >>> 0
      if (prevSelFrom < prevSelTo) {
        prevSelText = st.doc.textBetween(prevSelFrom, prevSelTo, undefined, '\n')
      } else {
        prevSelText = ''
      }
    } catch {}
  }

  const handleBeforeInput = (ev: InputEvent) => {
    try {
      if (!getSymbolAutoCompletionEnabled()) return
      // 防抖：如果刚刚执行过环抱补全，跳过后续的 beforeinput 事件
      if (Date.now() - _lastWrapTs < 100) {
        ev.preventDefault()  // 必须阻止浏览器默认行为，否则会重复插入字符
        return
      }
      snapshotSelection()
      const data = (ev as any).data as string || ''
      if (!data || data.length !== 1) return
      // 组合输入阶段全部交给 IME；后续在 input(Composition*) 中统一处理
      if ((ev as any).isComposing) return

      const ch = data
      const isOpen = Object.prototype.hasOwnProperty.call(OPEN_TO_CLOSE, ch)
      const isClose = CLOSERS.has(ch)
      if (!isOpen && !isClose) return

      const view = _getView()
      if (!view) return
      const state = view.state
      const sel = state.selection
      if (!(sel instanceof TextSelection)) return
      // 代码块中不做括号自动补全，避免干扰源码输入
      const parent: any = sel.$from?.parent
      const typeName: string | undefined = parent?.type?.name
      if (typeName === 'code_block') return
      const from = sel.from >>> 0
      const to = sel.to >>> 0

      // 成对/环抱补全：插入 open+close，或用 open/close 环绕选区
      if (isOpen) {
        const closeCh = OPEN_TO_CLOSE[ch]
        ev.preventDefault()
        try { ev.stopPropagation() } catch {}
        let tr = state.tr
        if (from === to) {
          tr = tr.insertText(ch + closeCh, from, to)
          tr = tr.setSelection(TextSelection.create(tr.doc, from + ch.length)) as any
        } else {
          tr = tr.insertText(ch, from)
          tr = tr.insertText(closeCh, to + ch.length)
          const endPos = to + ch.length + closeCh.length
          tr = tr.setSelection(TextSelection.create(tr.doc, endPos)) as any
        }
        view.dispatch(tr)
        try { view.focus() } catch {}
        prevSelFrom = 0; prevSelTo = 0; prevSelText = ''
        return
      }

      // 右侧已存在相同闭合标点时：仅移动光标跳过，而不重复插入
      if (isClose && from === to) {
        const next = state.doc.textBetween(from, from + 1, undefined, '\n')
        if (next === ch) {
          ev.preventDefault()
          try { ev.stopPropagation() } catch {}
          const tr = state.tr.setSelection(TextSelection.create(state.doc, from + ch.length)) as any
          view.dispatch(tr)
          try { view.focus() } catch {}
        }
      }
    } catch {}
  }

  // 中文输入法等通过组合提交的括号/引号：在 input(Composition*) 阶段补全
  const handleInput = (ev: InputEvent) => {
    try {
      if (!getSymbolAutoCompletionEnabled()) return
      const data = (ev as any).data as string || ''
      if (!data) return
      const it = String((ev as any).inputType || '')
      // 仅处理组合相关提交，避免与普通按键路径重复
      if (!/Composition/i.test(it)) return

      const ch = data.length > 0 ? data[0] : ''
      const closeCh = OPEN_TO_CLOSE[ch]
      if (!closeCh) return

      const view = _getView()
      if (!view) return
      const state = view.state
      const sel = state.selection
      if (!(sel instanceof TextSelection)) return
      // 代码块中不做括号自动补全，避免干扰源码输入
      const parent: any = sel.$from?.parent
      const typeName: string | undefined = parent?.type?.name
      if (typeName === 'code_block') return

      // 组合输入 + 之前存在选区：环抱补全（ch + 选中文本 + closeCh）
      if (prevSelFrom < prevSelTo && prevSelText) {
        const from = prevSelFrom >>> 0
        const to = from + ch.length
        const seg = state.doc.textBetween(from, to, undefined, '\n')
        if (seg === ch) {
          let tr = state.tr.insertText(ch + prevSelText + closeCh, from, to)
          let endPos = from + ch.length + prevSelText.length + closeCh.length
          try {
            const extra = tr.doc.textBetween(endPos, endPos + ch.length + closeCh.length, undefined, '\n')
            if (extra === (ch + closeCh)) {
              tr = tr.delete(endPos, endPos + ch.length + closeCh.length)
            }
          } catch {}
          // 成对环抱后，将光标移到闭合符号之后
          tr = tr.setSelection(TextSelection.create(tr.doc, endPos)) as any
          view.dispatch(tr)
          prevSelFrom = 0; prevSelTo = 0; prevSelText = ''
          _lastWrapTs = Date.now()  // 记录环抱补全时间，用于防抖
          try { view.focus() } catch {}
          return
        }
      }

      // 无选区：组合输入后在右侧补全闭合符
      if (sel.empty) {
        const pos = sel.from >>> 0
        if (pos <= 0) return
        const prev = state.doc.textBetween(pos - 1, pos, undefined, '\n')
        if (prev !== ch) return
        const next = state.doc.textBetween(pos, pos + 1, undefined, '\n')
        if (next === closeCh) return
        let tr = state.tr.insertText(closeCh, pos, pos)
        tr = tr.setSelection(TextSelection.create(tr.doc, pos)) as any
        view.dispatch(tr)
        try { view.focus() } catch {}
      }
    } catch {}
  }

  const handleKeydown = (ev: KeyboardEvent) => {
    try {
      // 列表：行首 Backspace 退一层（或退出列表）
      // 目的：避免“删掉缩进后仍在缩进层级里继续输入”的诡异体验。
      if (ev.key === 'Backspace') {
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return
        if ((ev as any).isComposing) return
        const view = _getView()
        if (!view) return
        const state = view.state
        const sel: any = state.selection as any
        if (!(sel instanceof TextSelection)) return
        // 只在光标折叠且位于当前文本块行首时介入
        if (!sel.empty) return
        const $from: any = sel.$from
        if (!$from) return
        if (($from.parentOffset >>> 0) !== 0) return
        // 代码块里不要动
        const parent: any = $from.parent
        const typeName: string | undefined = parent?.type?.name
        if (typeName === 'code_block') return

        // 表格里 Backspace 交给编辑器默认行为
        for (let d = $from.depth; d > 0; d--) {
          const name = $from.node(d)?.type?.name
          if (!name) continue
          if (name === 'table' || name === 'table_row' || name === 'table_cell' || name === 'table_header') return
        }

        const listItemType: any = (state as any).schema?.nodes?.list_item
        if (listItemType) {
          let inListItem = false
          for (let d = $from.depth; d > 0; d--) {
            if ($from.node(d)?.type === listItemType) { inListItem = true; break }
          }
          if (inListItem) {
            const handled = liftListItem(listItemType)(state as any, view.dispatch, view)
            if (handled) {
              ev.preventDefault()
              try { ev.stopPropagation() } catch {}
              try { (ev as any).stopImmediatePropagation?.() } catch {}
              try { view.focus() } catch {}
              return
            }
          }
        }
      }

      // 所见模式：列表 Tab 缩进到次级列表，Shift+Tab 反缩进
      // 只在列表项里接管 Tab，避免影响表格单元格 Tab 导航、以及其它既有 Tab 行为
      if (ev.key === 'Tab') {
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return

        const view = _getView()
        if (!view) return
        const state = view.state
        const sel: any = state.selection as any
        const $from: any = sel?.$from
        if (!$from) return

        // 表格中 Tab 通常用于单元格切换，这里完全不干预
        for (let d = $from.depth; d > 0; d--) {
          const name = $from.node(d)?.type?.name
          if (!name) continue
          if (name === 'table' || name === 'table_row' || name === 'table_cell' || name === 'table_header') return
        }

        const listItemType: any = (state as any).schema?.nodes?.list_item
        if (!listItemType) return

        const cmd = ev.shiftKey ? liftListItem(listItemType) : sinkListItem(listItemType)
        const handled = cmd(state as any, view.dispatch, view)
        if (handled) {
          ev.preventDefault()
          try { ev.stopPropagation() } catch {}
          try { (ev as any).stopImmediatePropagation?.() } catch {}
        }
        return
      }

      if (!getSymbolAutoCompletionEnabled()) return
      if (ev.key !== 'Backspace') return
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return
      // 组合输入阶段不介入
      if ((ev as any).isComposing) return

      const view = _getView()
      if (!view) return
      const state = view.state
      const sel = state.selection
      if (!(sel instanceof TextSelection)) return
      // 代码块中不做括号自动补全，避免干扰源码输入
      const parent: any = sel.$from?.parent
      const typeName: string | undefined = parent?.type?.name
      if (typeName === 'code_block') return
      if (!sel.empty) return

      const pos = sel.from >>> 0
      if (pos === 0) return
      const prev = state.doc.textBetween(pos - 1, pos, undefined, '\n')
      const next = state.doc.textBetween(pos, pos + 1, undefined, '\n')
      if (!prev || !next) return
      const expectedClose = OPEN_TO_CLOSE[prev]
      if (!expectedClose || expectedClose !== next) return

      ev.preventDefault()
      try { ev.stopPropagation() } catch {}
      let tr = state.tr.delete(pos - 1, pos + 1)
      const newPos = Math.max(0, pos - 1)
      tr = tr.setSelection(TextSelection.create(tr.doc, newPos)) as any
      view.dispatch(tr)
      try { view.focus() } catch {}
    } catch {}
  }

  // 接近底部输入时自动“吸底”，让文末留白自然生效（仅在光标位于文末时触发）
  let _stickWasNearBottomBeforeInput = false
  let _stickRaf = 0
  const _getLineHeightPx = (): number => {
    try {
      const style = window.getComputedStyle(pm)
      let lh = parseFloat(style.lineHeight || '')
      if (!lh || Number.isNaN(lh)) {
        const fs = parseFloat(style.fontSize || '16') || 16
        lh = fs * 1.6
      }
      return lh
    } catch { return 24 }
  }
  const _getScrollHost = (): HTMLElement => {
    try {
      const root = _root as HTMLElement | null
      const sv = root?.querySelector?.('.scrollView') as HTMLElement | null
      return (sv || root || pm) as HTMLElement
    } catch { return pm }
  }
  const _isNearBottom = (): boolean => {
    try {
      const host = _getScrollHost()
      const max = Math.max(0, host.scrollHeight - host.clientHeight)
      if (max <= 0) return true
      const th = Math.max(24, Math.round(_getLineHeightPx() * 2))
      return (max - host.scrollTop) <= th
    } catch { return false }
  }
  const _isCaretAtDocEnd = (): boolean => {
    try {
      const view = _getView()
      if (!view) return false
      const st: any = view.state
      const sel: any = st?.selection
      if (!sel || !sel.empty) return false
      const end = (st?.doc?.content?.size >>> 0) || 0
      const pos = sel.to >>> 0
      return end > 0 && Math.abs(end - pos) <= 1
    } catch { return false }
  }
  const _stickToBottom = () => {
    try {
      const near = _stickWasNearBottomBeforeInput || _isNearBottom()
      _stickWasNearBottomBeforeInput = false
      if (!near) return
      if (!_isCaretAtDocEnd()) return
      try { if (_stickRaf) cancelAnimationFrame(_stickRaf) } catch {}
      _stickRaf = requestAnimationFrame(() => {
        _stickRaf = 0
        try {
          const host = _getScrollHost()
          host.scrollTop = Math.max(0, host.scrollHeight - host.clientHeight)
        } catch {}
      })
    } catch {}
  }

  try { pm.addEventListener('beforeinput', (e) => { try { _stickWasNearBottomBeforeInput = _isNearBottom() } catch {} ; try { handleBeforeInput(e as any) } catch {} }, true) } catch {}
  try { pm.addEventListener('input', (e) => { try { handleInput(e as any) } catch {} ; try { _stickToBottom() } catch {} }, true) } catch {}
  try { pm.addEventListener('keydown', (e) => { try { handleKeydown(e as any) } catch {} }, true) } catch {}

  // 兜底：空白/内容较少时，点击编辑区域外围空白也能把光标放回文档末尾并保持焦点
  try {
    const rootEl = _root as HTMLElement | null
    if (rootEl) {
      if (_rootMouseDownHandler) {
        try { rootEl.removeEventListener('mousedown', _rootMouseDownHandler, true) } catch {}
      }
      _rootMouseDownHandler = (ev: MouseEvent) => {
        try {
          // 只处理左键，避免影响右键菜单等交互
          if ((ev as any).button != null && (ev as any).button !== 0) return
          const tgt = ev.target as HTMLElement | null
          // ProseMirror 内部点击完全交给编辑器自身处理
          if (tgt && tgt.closest('.ProseMirror')) return
          // 覆盖层（如 Katex 编辑弹层、代码复制按钮等）内部点击也不拦截，避免干扰 textarea 光标定位
          if (tgt && tgt.closest('.overlay-host')) return
          // 点击/拖拽滚动条（轨道/滑块）不能被当成“空白区点击”，否则会先 scrollIntoView 跳到底部
          const root = rootEl
          const sv = root?.querySelector?.('.scrollView') as HTMLElement | null
          if (tgt) {
            if (sv && tgt === sv && isMouseDownOnScrollbar(ev, sv)) return
            if (root && tgt === root && isMouseDownOnScrollbar(ev, root)) return
          }
          // 这段逻辑只想覆盖“内容较少/不滚动”的场景：可滚动时绝对不要动滚动位置
          const scrollBox = sv || root
          if (scrollBox && scrollBox.scrollHeight > scrollBox.clientHeight + 1) return
          const view = _getView()
          if (!view) return
          const state = view.state
          const doc = state.doc
          const safePos = doc.content.size >>> 0
          const tr = state.tr.setSelection(TextSelection.create(doc, safePos))
          view.dispatch(tr)
          try { view.focus() } catch {}
          ev.preventDefault()
          try { ev.stopPropagation() } catch {}
        } catch {}
      }
      rootEl.addEventListener('mousedown', _rootMouseDownHandler, true)
    }
  } catch {}
}
function exitInlineCodeToRight(focusView = true): boolean {
  try {
    const view = _getView()
    if (!view) return false
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false
    const range = sel.getRangeAt(0)
    const codeEl = findInlineCodeAncestor(range.startContainer)
    if (!codeEl) return false
    if (!isCaretAtInlineCodeEnd(range, codeEl)) return false
    const parent = codeEl.parentNode
    if (!parent) return false
    const idx = Array.prototype.indexOf.call(parent.childNodes, codeEl)
    if (idx < 0) return false
    const pos = view.posAtDOM(parent as Node, idx + 1)
    const state = view.state
    const tr = state.tr.setSelection(TextSelection.create(state.doc, pos))
    view.dispatch(tr)
    if (focusView) {
      try { view.focus() } catch {}
    }
    return true
  } catch { return false }
}

function scheduleInlineCodeMouseExit() {
  try {
    if (_inlineCodeMouseTimer != null) { window.clearTimeout(_inlineCodeMouseTimer); _inlineCodeMouseTimer = null }
  } catch {}
  _inlineCodeMouseTimer = window.setTimeout(() => {
    _inlineCodeMouseTimer = null
    try { exitInlineCodeToRight() } catch {}
  }, 0)
}

// 所见模式下：输入 $$ 回车 后自动打开 KaTeX 源码编辑框
function tryHandleMathEnter(ev: KeyboardEvent) {
  try {
    if (ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return
    if (!_editor) return
    const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
    if (!view) return
    const state = view.state
    const $from = state.selection.$from
    const parent: any = $from.parent
    const text = String(parent?.textContent || '').trim()
    if (text !== '$$') return

    // 让 Milkdown 先处理输入规则（mathBlockInputRule），再定位到新建的 math_block 节点
    window.setTimeout(() => {
      try {
        const viewNow: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
        if (!viewNow) return
        const st = viewNow.state
        const $pos = st.selection.$from
        for (let d = $pos.depth; d >= 0; d--) {
          const node: any = $pos.node(d)
          if (node && node.type?.name === 'math_block') {
            const nodePos = $pos.before(d)
            let dom: HTMLElement | null = null
            try { dom = viewNow.nodeDOM(nodePos) as HTMLElement | null } catch {}
            if (dom) {
              try { (dom as any).dataset.flymdNewMath = '1' } catch {}
              try { enterLatexSourceEdit(dom) } catch {}
            }
            break
          }
        }
      } catch {}
    }, 0)
  } catch {}
}

function findInlineCodeAncestor(node: Node | null): HTMLElement | null {
  try {
    let cur: Node | null = node
    while (cur) {
      if (cur instanceof HTMLElement) {
        if (cur.tagName === 'CODE' && !cur.closest('pre')) return cur
      }
      cur = cur.parentNode
    }
    return null
  } catch { return null }
}

function isCaretAtInlineCodeEnd(range: Range, codeEl: HTMLElement): boolean {
  try {
    const probe = document.createRange()
    probe.selectNodeContents(codeEl)
    probe.collapse(false)
    return range.compareBoundaryPoints(Range.START_TO_START, probe) === 0
  } catch { return false }
}
function _norm(s: string, cs: boolean): string { return cs ? s : s.toLowerCase() }

function _find(term: string, cs: boolean, backwards = false): { from: number, to: number } | null {
  try {
    const view = _getView()
    if (!view || !term) return null
    const state = view.state
    const needle = _norm(String(term), cs)
    const selFrom = state.selection.from >>> 0
    let found: { from: number, to: number } | null = null

    const scan = (startPos: number, endPos: number) => {
      let hit: { from: number, to: number } | null = null
      state.doc.descendants((node: any, pos: number) => {
        if (!backwards && hit) return false
        if (!node?.isText) return true
        const text: string = String(node.text || '')
        if (!text) return true
        const absStart = pos >>> 0
        const absEnd = (pos + text.length) >>> 0
        if (absEnd <= startPos || absStart >= endPos) return true
        const localStart = Math.max(0, startPos - absStart)
        const localEnd = Math.min(text.length, endPos - absStart)
        const segment = text.slice(0, localEnd)
        if (!backwards) {
          const idx = _norm(segment, cs).indexOf(needle, localStart)
          if (idx >= 0) { const from = absStart + idx; hit = { from, to: from + term.length }; return false }
        } else {
          const idx = _norm(segment, cs).lastIndexOf(needle, Math.max(0, Math.min(localEnd - 1, selFrom - absStart)))
          if (idx >= 0 && idx < localEnd) { const from = absStart + idx; hit = { from, to: from + term.length }; return true }
        }
        return true
      })
      if (hit) { found = hit; return true }
      return false
    }

    if (!backwards) {
      if (!scan(state.selection.to >>> 0, state.doc.content.size >>> 0)) scan(0, selFrom)
    } else {
      if (!scan(0, selFrom)) scan(selFrom, state.doc.content.size >>> 0)
    }
    return found
  } catch { return null }
}

function _selectAndScroll(from: number, to: number): boolean {
  try {
    const view = _getView()
    if (!view) return false
    const st = view.state
    const tr = st.tr.setSelection(TextSelection.create(st.doc, from, to)).scrollIntoView()
    view.dispatch(tr)
    try { view.focus() } catch {}
    return true
  } catch { return false }
}

export function wysiwygV2FindNext(term: string, caseSensitive = false): boolean {
  const hit = _find(String(term || ''), !!caseSensitive, false)
  if (!hit) return false
  return _selectAndScroll(hit.from, hit.to)
}

export function wysiwygV2FindPrev(term: string, caseSensitive = false): boolean {
  const hit = _find(String(term || ''), !!caseSensitive, true)
  if (!hit) return false
  return _selectAndScroll(hit.from, hit.to)
}

export function wysiwygV2ReplaceOne(term: string, replacement: string, caseSensitive = false): boolean {
  try {
    const view = _getView()
    if (!view) return false
    const st = view.state
    const cur = st.doc.textBetween(st.selection.from, st.selection.to)
    const match = !!term && (caseSensitive ? cur === term : cur.toLowerCase() === term.toLowerCase())
    if (!match) {
      if (!wysiwygV2FindNext(term, caseSensitive)) return false
    }
    const st2 = view.state
    const tr = st2.tr.insertText(String(replacement || ''), st2.selection.from, st2.selection.to).scrollIntoView()
    view.dispatch(tr)
    try { view.focus() } catch {}
    return true
  } catch { return false }
}

export function wysiwygV2ReplaceAllInDoc(term: string, replacement: string, caseSensitive = false): number {
  try {
    const view = _getView()
    if (!view || !term) return 0
    const st = view.state
    const needle = _norm(String(term), !!caseSensitive)
    const matches: Array<{ from: number, to: number }> = []
    st.doc.descendants((node: any, pos: number) => {
      if (!node?.isText) return true
      const text = String(node.text || '')
      if (!text) return true
      const hay = _norm(text, !!caseSensitive)
      let i = 0
      for (;;) {
        const idx = hay.indexOf(needle, i)
        if (idx < 0) break
        const from = (pos >>> 0) + idx
        matches.push({ from, to: from + term.length })
        i = idx + Math.max(1, term.length)
      }
      return true
    })
    if (!matches.length) return 0
    let tr = st.tr
    for (let i = matches.length - 1; i >= 0; i--) {
      const m = matches[i]
      tr = tr.insertText(String(replacement || ''), m.from, m.to)
    }
    view.dispatch(tr.scrollIntoView())
    try { view.focus() } catch {}
    return matches.length
  } catch { return 0 }
}

// =============== 自动渲染覆盖层：Mermaid 代码块 ===============
// 全局渲染节流定时器
let _renderThrottleTimer: number | null = null
// 记录已渲染的 Mermaid 图表，避免重复渲染导致闪烁
const _renderedMermaid = new WeakMap<HTMLElement, string>()

function scheduleMermaidRender() {
  try { if (_renderThrottleTimer != null) { clearTimeout(_renderThrottleTimer); _renderThrottleTimer = null } } catch {}
  // 使用节流：300ms 内多次调用只执行一次
  _renderThrottleTimer = window.setTimeout(() => { try { renderMermaidNow() } catch {} }, 300)
}

function getHost(): HTMLElement | null {
  try {
    const host0 = _root as HTMLElement | null
    return (host0?.querySelector('.ProseMirror') as HTMLElement | null) || host0
  } catch { return null }
}

function ensureOverlayHost(): HTMLDivElement | null {
  try {
    const root = _root
    if (!root) return null
    if (_overlayHost && _overlayHost.parentElement) return _overlayHost
    const ov = document.createElement('div')
    ov.className = 'overlay-host'
    ov.style.position = 'absolute'
    ov.style.inset = '0'
    ov.style.zIndex = '5'
    ov.style.pointerEvents = 'none'
    root.appendChild(ov)
    _overlayHost = ov
    return ov
  } catch { return null }
}

function scheduleCodeCopyRefresh() {
  try {
    if (_codeCopyRaf != null) return
    _codeCopyRaf = window.requestAnimationFrame(() => {
      _codeCopyRaf = null
      try { refreshCodeCopyButtonsNow() } catch {}
    })
  } catch {}
}

function cleanupCodeCopyOverlay() {
  try {
    if (_codeCopyHost && _codeCopyScrollHandler) { _codeCopyHost.removeEventListener('scroll', _codeCopyScrollHandler) }
  } catch {}
  try {
    if (_codeCopyRoot && _codeCopyRootScrollCaptureHandler) {
      try { _codeCopyRoot.removeEventListener('scroll', _codeCopyRootScrollCaptureHandler, true) } catch {}
      try { _codeCopyRoot.removeEventListener('scroll', _codeCopyRootScrollCaptureHandler as any) } catch {}
    }
  } catch {}
  _codeCopyScrollHandler = null
  _codeCopyHost = null
  _codeCopyRootScrollCaptureHandler = null
  _codeCopyRoot = null
  try {
    if (_codeCopyResizeObserver) { _codeCopyResizeObserver.disconnect(); _codeCopyResizeObserver = null }
  } catch {}
  if (_codeCopyWindowResizeHandler) {
    try { window.removeEventListener('resize', _codeCopyWindowResizeHandler) } catch {}
    _codeCopyWindowResizeHandler = null
  }
  if (_codeCopyRaf != null) {
    try { cancelAnimationFrame(_codeCopyRaf) } catch {}
    _codeCopyRaf = null
  }
  for (const wrap of _codeCopyWraps.values()) {
    try { wrap.remove() } catch {}
  }
  _codeCopyWraps.clear()
}

function setupCodeCopyOverlay(host: HTMLElement | null) {
  cleanupCodeCopyOverlay()
  let scrollHost: HTMLElement | null = null
  try {
    const root = _root as HTMLElement | null
    // 优先使用 .scrollView，其次是 .ProseMirror
    const sv = root?.querySelector('.scrollView') as HTMLElement | null
    const pm = root?.querySelector('.ProseMirror') as HTMLElement | null
    scrollHost = sv || pm || host || root
  } catch {
    scrollHost = host
  }
  if (!scrollHost) return
  _codeCopyHost = scrollHost
  const onScroll = () => { scheduleCodeCopyRefresh() }
  _codeCopyScrollHandler = onScroll
  // 绑定到 scrollHost
  try {
    scrollHost.addEventListener('scroll', onScroll, { passive: true })
  } catch {
    try { scrollHost.addEventListener('scroll', onScroll) } catch {}
  }
  // scroll 事件不冒泡：额外在 root 上用 capture 捕获后代滚动（否则覆盖层会“钉死在顶部”）
  try {
    const root = _root as HTMLElement | null
    if (root) {
      _codeCopyRoot = root
      _codeCopyRootScrollCaptureHandler = onScroll
      try {
        root.addEventListener('scroll', onScroll, { passive: true, capture: true } as any)
      } catch {
        try { root.addEventListener('scroll', onScroll, true) } catch {}
      }
    }
  } catch {}
  if (typeof ResizeObserver !== 'undefined') {
    try {
      _codeCopyResizeObserver = new ResizeObserver(() => { scheduleCodeCopyRefresh() })
      _codeCopyResizeObserver.observe(scrollHost)
    } catch {}
  }
  const onResize = () => { scheduleCodeCopyRefresh() }
  _codeCopyWindowResizeHandler = onResize
  window.addEventListener('resize', onResize)
  // 初次挂载时 ProseMirror 的 DOM 可能还没把 <pre> 真正插进来：多刷一帧避免“打开文件看不到按钮”
  scheduleCodeCopyRefresh()
  try { requestAnimationFrame(() => { try { scheduleCodeCopyRefresh() } catch {} }) } catch {}
}

function getCodeCopyText(pre: HTMLElement): string | null {
  if (!pre || !pre.isConnected) return null
  if (!pre.offsetParent) return null
  if (pre.closest('.mermaid-node-wrapper')) return null
  const codeEl = pre.querySelector('code') as HTMLElement | null
  if (!codeEl) return null
  const raw = codeEl.textContent || ''
  if (!raw.trim()) return null

  // 只复制纯代码文本，不附带 ``` 或语言标记
  return raw
}

// —— C1（P1-12）：定位拆成"读测量 / 写应用"两阶段 ——
// 原实现逐 pre 交替"读 getBoundingClientRect → 写 display/left/top"，每个 pre 触发一次
// 强制 reflow；scroll 每帧全量刷新时大文档 = 每帧 N 次 reflow。两阶段后读阶段零写 DOM，
// 整帧只 flush 一次布局，定位输出与原内联计算逐字节等价。
interface CodeCopyPlacement {
  pre: HTMLElement
  /** 既有且仍在文档中的 wrap；null = 应用阶段需新建 */
  wrap: HTMLDivElement | null
  preRc: DOMRect
  visible: boolean
  top: number
  copyText: string
  /** 既有 wrap 的宽度（读阶段测得）；null = 新建 wrap，应用阶段补测 */
  wrapW: number | null
  /** 缩放按钮是否可见（读阶段判定，应用阶段只写） */
  overflowable: boolean
}

function measureCodeCopyPlacement(
  pre: HTMLElement,
  wrap: HTMLDivElement | null,
  rootRc: DOMRect,
): CodeCopyPlacement | null {
  const copyText = getCodeCopyText(pre)
  if (copyText == null) return null
  const preRc = pre.getBoundingClientRect()
  const base: CodeCopyPlacement = {
    pre,
    wrap,
    preRc,
    visible: false,
    top: 0,
    copyText,
    wrapW: wrap ? (wrap.offsetWidth || 60) : null,
    overflowable: false,
  }
  // 如果代码块完全在视口之上或之下，则隐藏对应按钮，避免在顶部堆积
  if (preRc.bottom <= rootRc.top || preRc.top >= rootRc.bottom) {
    return base
  }
  base.visible = true
  base.top = Math.max(0, (preRc.top - rootRc.top) + 4)
  try {
    const expanded = pre.classList.contains('code-expanded')
    base.overflowable = expanded || isCodeContentClipped(pre)
  } catch {}
  return base
}

function applyCodeCopyPlacement(p: CodeCopyPlacement, wrap: HTMLDivElement, rootRc: DOMRect) {
  try {
    // perf 批次 H：每帧对 3255 个 wrap 重写样式 = 每帧上万次样式失效（滚动卡顿主因）。
    // 值未变化时不写入（display/left/top 绝大多数帧保持不变）。
    if (!p.visible) {
      if (wrap.style.display !== 'none') wrap.style.display = 'none'
      return
    }
    if (wrap.style.display !== 'flex') wrap.style.display = 'flex'
    // 使用整个容器的宽度（包含 Delete + Copy 按钮）；新建 wrap 此刻补测（低频路径）
    const wrapW = p.wrapW ?? (wrap.offsetWidth || 60)
    // 所见模式下滚动发生在内部 scrollView，pre 与 root 的相对位置已经包含滚动偏移
    const left = Math.max(0, (p.preRc.left - rootRc.left) + Math.max(0, p.preRc.width - wrapW - 6))
    const posKey = left + ':' + p.top
    if ((wrap as any).__lastPos !== posKey) {
      wrap.style.left = left + 'px'
      wrap.style.top = p.top + 'px'
      ;(wrap as any).__lastPos = posKey
    }
  } catch {}
}

// 代码块“缩放”按钮图标（feather maximize-2 / minimize-2）
const CODE_EXPAND_ICON = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>'
const CODE_COLLAPSE_ICON = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline><line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>'

// 切换所见模式代码块的限高/全高显示（配合 CSS .code-expanded）
// 展开状态按代码块序号记入 codeExpandState，由 codeExpandDecorationPlugin 以
// Decoration 形式应用 class（对节点重建免疫）；切换后派发空事务刷新装饰。
// 切勿直接 pre.classList.toggle —— 会触发 automd 读 DOM → 重建节点 → 再加 class
// 的无限重建循环（实测每帧一次）。
function toggleWysiwygCodeExpand(view: any, pre: HTMLElement, btn: HTMLButtonElement): void {
  try {
    const idx = codeBlockIndexFromDom(view, pre)
    const expanded = !isCodeBlockExpandedByIndex(idx)
    setCodeBlockExpandedByIndex(idx, expanded)
    btn.title = expanded ? '恢复限高显示' : '全高显示代码块'
    btn.innerHTML = expanded ? CODE_COLLAPSE_ICON : CODE_EXPAND_ICON
    try { view.dispatch(view.state.tr) } catch {}
    // pre 高度变化后刷新按钮组定位与显隐
    try { scheduleCodeCopyRefresh() } catch {}
  } catch {}
}

// 构建单个 pre 的按钮组 wrap（Delete + Copy + Expand）；从刷新主循环抽出，逻辑原样保留
function createCodeCopyWrap(pre: HTMLElement, copyText: string, ov: HTMLElement): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'ov-codecopy'
  wrap.style.position = 'absolute'
  wrap.style.pointerEvents = 'none'
  wrap.style.zIndex = '8'
  wrap.style.display = 'flex'
  wrap.style.gap = '8px'
  // Delete 按钮（左侧，需二次确认）
  const delBtn = document.createElement('button')
  delBtn.type = 'button'
  delBtn.className = 'code-delete'
  delBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>'
  delBtn.style.pointerEvents = 'auto'
  ;(delBtn as any).__targetPre = pre
  ;(delBtn as any).__deleteArmed = false
  // 保存原始 SVG 图标用于重置
  const delBtnOriginalHTML = delBtn.innerHTML
  delBtn.addEventListener('click', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    const btn = ev.currentTarget as HTMLButtonElement
    // 第一次点击只进入"待确认"状态，第二次点击才真正删除
    if (!(btn as any).__deleteArmed) {
      ;(btn as any).__deleteArmed = true
      btn.textContent = '确认'
      btn.classList.add('armed')
      return
    }
    const targetPre = (btn as any).__targetPre as HTMLElement | null
    if (targetPre) deleteWysiwygNodeByDom(targetPre, ['code_block'])
  })
  // 失焦时重置确认状态
  delBtn.addEventListener('blur', () => {
    if ((delBtn as any).__deleteArmed) {
      ;(delBtn as any).__deleteArmed = false
      delBtn.innerHTML = delBtnOriginalHTML
      delBtn.classList.remove('armed')
    }
  })
  wrap.appendChild(delBtn)
  // Copy 按钮（右侧）
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'code-copy'
  btn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>'
  btn.style.pointerEvents = 'auto'
  ;(btn as any).__copyText = copyText
  wrap.appendChild(btn)
  // 缩放按钮（最右）：仅当内容超高（限高生效）或已展开时显示，点击切换限高/全高
  const expandBtn = document.createElement('button')
  expandBtn.type = 'button'
  expandBtn.className = 'code-expand'
  expandBtn.title = '全高显示代码块'
  expandBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>'
  expandBtn.style.pointerEvents = 'auto'
  expandBtn.style.display = 'none'
  expandBtn.addEventListener('click', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    try { toggleWysiwygCodeExpand(_pmView, pre, expandBtn as HTMLButtonElement) } catch {}
  })
  wrap.appendChild(expandBtn)
  ov.appendChild(wrap)
  return wrap
}

function refreshCodeCopyButtonsNow() {
  try {
    const host = getHost()
    const root = _root as HTMLElement | null
    const ov = ensureOverlayHost()
    if (!host || !root || !ov) return
    const rootRc = root.getBoundingClientRect()
    const pres = Array.from(host.querySelectorAll('pre')) as HTMLElement[]
    // —— 读阶段：一次性完成全部布局读（pre 矩形 / 既有 wrap 宽度 / 裁剪判定），期间零写 DOM ——
    const plans: CodeCopyPlacement[] = []
    const alive = new Set<HTMLElement>()
    for (const pre of pres) {
      const existing = _codeCopyWraps.get(pre) || null
      const existingWrap = existing && existing.parentElement ? existing : null
      const plan = measureCodeCopyPlacement(pre, existingWrap, rootRc)
      if (!plan) continue
      alive.add(pre)
      plans.push(plan)
    }
    // —— 写阶段：新建缺失 wrap → 更新 copyText → 应用定位/显隐；不再夹读 ——
    for (const plan of plans) {
      const wrap = plan.wrap || createCodeCopyWrap(plan.pre, plan.copyText, ov)
      if (!plan.wrap) _codeCopyWraps.set(plan.pre, wrap)
      else {
        const btn = wrap.querySelector('button.code-copy') as HTMLButtonElement | null
        if (btn) {
          ;(btn as any).__copyText = plan.copyText
        }
      }
      applyCodeCopyPlacement(plan, wrap, rootRc)
      // 刷新缩放按钮显隐：已展开时保持显示（供收回）；限高中内容超高才显示
      const expandBtn = wrap.querySelector('button.code-expand') as HTMLButtonElement | null
      if (expandBtn) {
        const want = plan.overflowable ? '' : 'none'
        if (expandBtn.style.display !== want) expandBtn.style.display = want
      }
    }
    for (const [pre, wrap] of Array.from(_codeCopyWraps.entries())) {
      if (!alive.has(pre) || !pre.isConnected) {
        try { wrap.remove() } catch {}
        _codeCopyWraps.delete(pre)
      }
    }
  } catch {}
}

// PR-2 A2: HTML 表格 hover 时显示"编辑源码"按钮
// 说明:表格不是 NodeView(由 gfm 表格插件直接渲染),所以走全局 hover 委托 + 浮层按钮,
//      类似 setupCodeCopyOverlay 的定位思路。点击按钮调用 enterTableSourceEdit(tableEl)。
function setupTableHoverButton(host: HTMLElement | null) {
  try {
    if (!host) return
    // 防止 enableWysiwygV2 重复调用导致 mouseover/mouseout 监听器累积,
    // 切模式时会让浏览器卡死;同时在 cleanupEditorOnly 时解绑
    const hostAny = host as any
    if (hostAny.__tableHoverCleanup) {
      try { hostAny.__tableHoverCleanup() } catch {}
      hostAny.__tableHoverCleanup = null
    }
    let currentBtn: HTMLButtonElement | null = null
    let currentTbl: HTMLElement | null = null
    const hide = () => {
      try { currentBtn?.remove() } catch {}
      currentBtn = null
      currentTbl = null
    }
    const show = (tbl: HTMLElement) => {
      try {
        if (currentTbl === tbl && currentBtn) { try { currentBtn.style.display = 'flex' } catch {}; return }
        hide()
        const ov = ensureOverlayHost()
        if (!ov) return
        const rc = tbl.getBoundingClientRect()
        const hostRc = (host.parentElement || host).getBoundingClientRect()
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'ov-table-edit-btn'
        btn.title = '编辑 HTML 表格源码'
        btn.setAttribute('aria-label', '编辑 HTML 表格源码')
        // 内联 SVG 铅笔图标(同 mermaid-edit-btn)
        btn.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 1.5l3 3-8.5 8.5H3v-3l8.5-8.5z"/><path d="M10 3l3 3"/></svg>'
        btn.style.position = 'absolute'
        btn.style.pointerEvents = 'auto'
        btn.style.zIndex = '8'
        btn.style.width = '22px'
        btn.style.height = '22px'
        btn.style.borderRadius = '11px'
        btn.style.background = 'var(--preview-bg)'
        btn.style.border = '1px solid var(--border-color, #d0d0d0)'
        btn.style.color = 'var(--text-color, #555)'
        btn.style.cursor = 'pointer'
        btn.style.padding = '0'
        btn.style.alignItems = 'center'
        btn.style.justifyContent = 'center'
        btn.style.boxShadow = '0 1px 3px rgba(0,0,0,0.12)'
        btn.style.left = Math.max(0, Math.round(rc.right - hostRc.left - 28)) + 'px'
        btn.style.top = Math.max(0, Math.round(rc.top - hostRc.top + 6)) + 'px'
        btn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation() })
        btn.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          try { enterTableSourceEdit(tbl) } catch {}
        })
        ov.appendChild(btn)
        currentBtn = btn
        currentTbl = tbl
      } catch {}
    }
    // mouseover 委托:命中 HTML 块级表格（span[data-type="html"] > table）时显示按钮,离开时隐藏
    // GFM 表格本身即可见即可编辑,不提供 HTML 源码编辑入口。
    const onOver = (ev: Event) => {
      try {
        if (!isWysiwygHtmlTableSrcEditEnabled()) { hide(); return }
        const t = ev.target as HTMLElement | null
        const tbl = t?.closest?.('table') as HTMLElement | null
        if (!tbl) { hide(); return }
        if (!tbl.closest?.(HTML_BLOCK_SELECTOR)) { hide(); return }
        show(tbl)
      } catch {}
    }
    const onOut = (ev: Event) => {
      try {
        const e = ev as MouseEvent
        const next = e.relatedTarget as Node | null
        if (next && currentTbl && currentTbl.contains(next)) return
        hide()
      } catch {}
    }
    host.addEventListener('mouseover', onOver)
    host.addEventListener('mouseout', onOut)
    // 滚动或编辑器被销毁时,隐藏按钮
    const onScroll = () => { hide() }
    try { host.addEventListener('scroll', onScroll, { passive: true, capture: true } as any) } catch {}
    // 清理闭包:cleanupEditorOnly 销毁 editor 时调用,避免监听器泄漏
    hostAny.__tableHoverCleanup = () => {
      try { host.removeEventListener('mouseover', onOver) } catch {}
      try { host.removeEventListener('mouseout', onOut) } catch {}
      try { host.removeEventListener('scroll', onScroll, true) } catch {}
      try { hide() } catch {}
    }
  } catch {}
}

async function renderMermaidInto(el: HTMLDivElement, code: string) {
  try {
    const { loadMermaid } = await import('../../core/mermaidLoader')
    const mermaid = await loadMermaid()
    // 所见模式：静默 mermaid 内部错误与日志，避免在输入中提示干扰
    try { (mermaid as any).parseError = () => {} } catch {}
    try { if ((mermaid as any).mermaidAPI) (mermaid as any).mermaidAPI.parseError = () => {} } catch {}
    try {
      mermaid.initialize?.({
        startOnLoad: false,
        // 与阅读模式统一为 strict（见 plugins/mermaid.ts 的说明）：
        // loose 会放行图内 HTML/click 回调，扩大注入面。
        securityLevel: 'strict',
        theme: 'default',
        logLevel: 'fatal' as any,
        fontSize: 16 as any,
        flowchart: { useMaxWidth: true } as any,
        themeVariables: { fontFamily: 'Segoe UI, Helvetica, Arial, sans-serif', fontSize: '16px' } as any,
      })
    } catch {}
    const id = 'mmd-' + Math.random().toString(36).slice(2)
    // perf: 命中全局 SVG 缓存时跳过 mermaid.render（主题切换时缓存已由 main.ts 失效）
    const _cachedSvgW = getCachedMermaidSvg(code || '', id)
    const { svg } = _cachedSvgW ? { svg: _cachedSvgW } : await mermaid.render(id, code || '')
    if (!_cachedSvgW && svg && svg.trim() && svg.includes('<svg')) {
      cacheMermaidSvg(code || '', svg, id)
    }
    // 包装为带工具条的容器
    el.innerHTML = ''
    // 安全整改 F-1.3：与阅读模式 / 所见模式插件共用同一个消毒 helper，
    // 剔除 mermaid 自身放行的 foreignObject。
    const svgEl = await buildSanitizedMermaidSvg(svg)
    if (svgEl) {
      const fig = document.createElement('div')
      fig.className = 'mmd-figure'
      fig.appendChild(svgEl)
      try {
        const mk: any = (window as any).createMermaidToolsFor
        if (typeof mk === 'function') {
          const tools = mk(svgEl)
          if (tools) fig.appendChild(tools)
        }
      } catch {}
      el.appendChild(fig)
    }
    try {
      const svgEl = el.querySelector('svg') as SVGElement | null
      if (svgEl) {
        try { scrubInvalidSvgSizeAttrs(svgEl) } catch {}
        try { (svgEl.style as any).display = 'block'; (svgEl.style as any).maxWidth = '100%'; (svgEl.style as any).height = 'auto' } catch {}
        try { if (!svgEl.getAttribute('preserveAspectRatio')) svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet') } catch {}
        try {
          const vb = svgEl.getAttribute('viewBox') || ''
          if (!/(\d|\s)\s*(\d|\s)/.test(vb)) {
            const w = parseFloat(svgEl.getAttribute('width') || '')
            const h = parseFloat(svgEl.getAttribute('height') || '')
            if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) svgEl.setAttribute('viewBox', `0 0 ${w} ${h}`)
          }
        } catch {}
        try { if (svgEl.hasAttribute('width')) svgEl.removeAttribute('width') } catch {}
        try { if (svgEl.hasAttribute('height')) svgEl.removeAttribute('height') } catch {}
        // 同步定宽 + viewBox 贴合时跳过重置，避免挂载后"先满宽再缩回"的布局抖动
        postAttachMermaidSvgAdjust(svgEl)
      }
    } catch {}
  } catch (e) {
    // 所见模式：隐藏渲染失败提示（保持空内容，不覆盖底下的源码输入）
    try { el.innerHTML = '' } catch {}
  }
}

// 注：onPmMouseMove / onPmSelectionChange 曾用于「鼠标/光标触发 Mermaid 按需渲染」，
// 但其监听注册处已被注释（见 setupWysiwygDom 内的 mousemove / selectionchange 注释行），
// 改为全局渲染。函数体无其它调用点，故随之删除；如需恢复按需渲染需连同监听一起恢复。

// ===== Latex 源码编辑：在 KaTeX 上方叠加一个 textarea 进行就地编辑，保存后仅更新该数学节点 =====

//  闭合后再渲染（不在输入起始处触发）
let _mathReparseTimer: number | null = null
// 进入浮层源码编辑(open→apply/close 全程)期间,阻止 scheduleMathBlockReparse 重放文档,
// 避免浮层刚要写入就被 reparse 顶掉导致 cachedFrom/cachedTo 错位
let _mathEditingActive = false
// 浮层错误显示:基于 overlayError.ts 复用同一个 handle,避免每次 apply 都重建 DOM
const _overlayErrHandles = new WeakMap<HTMLElement, ReturnType<typeof attachOverlayError>>()
function showOverlayError(wrap: HTMLElement, err: unknown): void {
  try {
    let h = _overlayErrHandles.get(wrap)
    if (!h) {
      h = attachOverlayError(wrap)
      _overlayErrHandles.set(wrap, h)
    }
    h.setError(err)
  } catch {}
}
/**
 * 块级公式的局部重解析（perf F-1.2）。
 *
 * 旧实现（已移除）：延迟 240ms 后取全文 Markdown，若含 `$$...$$` 就
 * `replaceAll(全文)` —— 用 tr.replace(0, docSize) 重建**整篇**文档。
 * 后果：
 *   - 含块级公式的文档里编辑**任何**内容都会触发（含与公式无关的段落）
 *   - 旧光标被映射到文档尾 → 用户看到"光标瞬间跳到底部"
 *   - undo 粒度被放大成"整篇文档替换"
 *
 * 新实现：按事务的 changed range 定位 math 节点，只对该节点做局部 replaceWith。
 *   - 事务未触及公式 → 直接跳过，不做任何序列化/派发
 *   - 事务触及公式 → 只替换那一个 math 节点（单步事务，选区由 PM 正常映射）
 *
 * 不变量保持：
 *   - _lastRawSerializedDoc / _lastRawSerializedMd 的"配对新鲜度"判定依旧存在
 *     （markdownUpdated 与 updated 各自捕获，见上面的 C3 注释）。旧实现依赖它来
 *     避免"用陈旧串覆盖新编辑"；新实现根本不使用序列化串来重放文档，因此该风险
 *     从根上消失 —— 但配对字段仍按原语义维护，供其它消费方使用。
 *   - _mathEditingActive（浮层源码编辑期间）依旧禁止重解析。
 *   - updateMilkdownMathFromDom 的既有语义不变（它自己写 attrs.value）。
 */
function scheduleMathBlockReparse() {
  if (_mathEditingActive) return // 浮层打开中:禁止 reparse
  try { if (_mathReparseTimer != null) { clearTimeout(_mathReparseTimer); _mathReparseTimer = null } } catch {}
  _mathReparseTimer = window.setTimeout(() => {
    _mathReparseTimer = null
    if (_mathEditingActive) return // 浮层打开中:再次检查
    try {
      const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
      const state: any = view?.state
      const doc: any = state?.doc
      if (!view || !state || !doc) return
      // C3（P0-9 子集）配对新鲜度判定（语义保留）：
      // _lastRawSerializedMd 与 _lastRawSerializedDoc 仍由 lm.updated / lm.markdownUpdated
      // 成对捕获，二者配对成立时（引用相等）说明缓存串确实对应当前文档。
      // 这里用它做一次**零成本**的快速筛：缓存串里根本没有块级公式 → 本次无需公式处理。
      // 引用不等（期间存在未经管线的变更）时不使用缓存串，退化为按当前文档实况判断，
      // 绝不用陈旧串覆盖新编辑。
      if (_lastRawSerializedDoc === doc && typeof _lastRawSerializedMd === 'string') {
        if (!_lastRawSerializedMd.includes('$$')) return
      }
      // 取最近一次文档改动的事务范围；没有改动范围 → 无需重解析
      const range: any = mathChangedRangeKey.getState(state) ?? null
      if (!range) return
      const hits = findMathNodesInRange(doc, range.from, range.to)
      if (!hits.length) return // 本次改动没碰到任何公式节点 → 直接跳过
      const tr = buildLocalMathReparseTransaction(state, hits)
      if (!tr) return // 没有需要重建的节点 → 不派发空事务
      restoreSelectionAfterReparse(tr)
      view.dispatch(tr)
    } catch {}
  }, 240)
}
function updateMilkdownMathFromDom(
  mathEl: HTMLElement,
  newValue: string,
  insertParagraphAfter: boolean = false,
  cachedFrom: number = -1,
  cachedTo: number = -1
): any {
  try {
    // 编辑锁由调用方(enterLatexSourceEdit)统一控制,此处不重入 500ms 定时
    const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
    if (!view || !mathEl) return view

    const isBlock = (mathEl.dataset?.type === 'math_block' || mathEl.tagName === 'DIV')
    const targetType = isBlock ? 'math_block' : 'math_inline'
    const isMath = (n: any) => !!n && (n.type?.name === 'math_inline' || n.type?.name === 'math_block')

    let from = cachedFrom, to = cachedTo

    // 如果没有缓存的位置，尝试动态查找
    if (from < 0 || to < 0) {
      let pos: number | null = null
      try { pos = view.posAtDOM(mathEl, 0) } catch {}
      if (pos == null || typeof pos !== 'number') return view
      const state = view.state
      const $pos = state.doc.resolve(pos)

      // 向上遍历深度找到 math 节点
      for (let d = $pos.depth; d >= 0; d--) {
        const node = $pos.node(d)
        if (node.type?.name === targetType) {
          from = $pos.before(d)
          to = $pos.after(d)
          break
        }
      }
      // 回退：检查 nodeAfter/nodeBefore
      if (from < 0) {
        if ($pos.nodeAfter && isMath($pos.nodeAfter)) {
          from = pos
          to = pos + $pos.nodeAfter.nodeSize
        } else if ($pos.nodeBefore && isMath($pos.nodeBefore)) {
          from = pos - $pos.nodeBefore.nodeSize
          to = pos
        }
      }
    }

    // 仍未找到则不执行
    if (from < 0 || to < 0 || from === to) {
      console.warn('[updateMilkdownMathFromDom] 无法找到 math 节点位置')
      return view
    }

    const state = view.state

    const schema = state.schema
    let node: any
    if (isBlock) {
      const t = schema.nodes['math_block']
      node = t?.create?.({ value: String(newValue || '') })
    } else {
      const t = schema.nodes['math_inline']
      const text = schema.text(String(newValue || ''))
      node = t?.create?.({}, text)
    }
    if (!node) return view

    let tr = state.tr.replaceRangeWith(from, to, node)

    // 如果需要在公式后插入新段落并移动光标
    if (insertParagraphAfter && isBlock) {
      const newMathEnd = from + node.nodeSize
      const paragraphType = schema.nodes['paragraph']
      if (paragraphType) {
        const newPara = paragraphType.create()
        tr = tr.insert(newMathEnd, newPara)
        // 设置光标到新段落内部（newMathEnd + 1 是段落开始位置）
        try {
          tr = tr.setSelection(TextSelection.create(tr.doc, newMathEnd + 1))
        } catch {}
      }
    }

    view.dispatch(tr.scrollIntoView())
    return view
  } catch (e) {
    console.error('[updateMilkdownMathFromDom] 错误:', e)
    return (_editor as any)?.ctx?.get?.(editorViewCtx)
  }
}

// PR-2 A3: 块级↔行内公式互转
// 把光标所在的 math_block / math_inline 节点替换为目标类型,保留 value
function convertMathNodeType(mathEl: HTMLElement, targetType: 'math_inline' | 'math_block'): boolean {
  try {
    const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
    if (!view || !mathEl) return false
    const pos = view.posAtDOM(mathEl, 0)
    if (typeof pos !== 'number') return false
    const state = view.state
    const $pos = state.doc.resolve(pos)
    const isMath = (n: any) => !!n && (n.type?.name === 'math_inline' || n.type?.name === 'math_block')
    let from = -1, to = -1, current: any = null
    for (let d = $pos.depth; d >= 0; d--) {
      const node = $pos.node(d)
      if (isMath(node)) {
        from = $pos.before(d)
        to = $pos.after(d)
        current = node
        break
      }
    }
    if (from < 0) {
      if ($pos.nodeAfter && isMath($pos.nodeAfter)) {
        current = $pos.nodeAfter
        from = pos
        to = pos + current.nodeSize
      } else if ($pos.nodeBefore && isMath($pos.nodeBefore)) {
        current = $pos.nodeBefore
        from = pos - current.nodeSize
        to = pos
      }
    }
    if (from < 0 || !current) return false
    if (current.type.name === targetType) return true // 已经是目标类型
    const schema = state.schema
    const target = schema.nodes[targetType]
    if (!target) return false
    const value = String(current.attrs?.value || current.textContent || '')
    let newNode: any
    if (targetType === 'math_block') {
      newNode = target.create({ value })
    } else {
      newNode = target.create({}, schema.text(value))
    }
    const tr = state.tr.replaceRangeWith(from, to, newNode)
    view.dispatch(tr.scrollIntoView())
    return true
  } catch (e) {
    console.error('[convertMathNodeType] 错误:', e)
    return false
  }
}
// 从图片 DOM 反向更新 Milkdown 文档中的 image 节点
function updateMilkdownImageFromDom(imgEl: HTMLImageElement, newSrc: string, newAlt: string) {
  try {
    const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
    if (!view || !imgEl) return
    let pos: number | null = null
    try { pos = view.posAtDOM(imgEl, 0) } catch {}
    if (pos == null || typeof pos !== 'number') return
    const state = view.state
    const $pos = state.doc.resolve(pos)
    const isImage = (n: any) => !!n && n.type?.name === 'image'
    let nodePos = pos
    let node: any = $pos.nodeAfter
    if (!isImage(node) && $pos.nodeBefore && isImage($pos.nodeBefore)) {
      node = $pos.nodeBefore
      nodePos = pos - node.nodeSize
    }
    if (!isImage(node)) return
    const attrs: any = { ...(node.attrs || {}) }
    const src = String(newSrc || '').trim()
    if (src) attrs.src = src
    attrs.alt = String(newAlt || '')
    const tr = state.tr.setNodeMarkup(nodePos, node.type, attrs, node.marks)
    view.dispatch(tr.scrollIntoView())
  } catch {}
}

function deleteMilkdownImageFromDom(imgEl: HTMLImageElement) {
  try {
    const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
    if (!view || !imgEl) return
    let pos: number | null = null
    try { pos = view.posAtDOM(imgEl, 0) } catch {}
    if (pos == null || typeof pos !== 'number') return
    const state = view.state
    const $pos = state.doc.resolve(pos)
    const isImage = (n: any) => !!n && n.type?.name === 'image'
    let nodePos = pos
    let node: any = $pos.nodeAfter
    if (!isImage(node) && $pos.nodeBefore && isImage($pos.nodeBefore)) {
      node = $pos.nodeBefore
      nodePos = pos - node.nodeSize
    }
    if (!isImage(node)) return
    const tr = state.tr.delete(nodePos, nodePos + node.nodeSize)
    view.dispatch(tr.scrollIntoView())
  } catch {}
}
// 图片源码编辑：在所见模式中双击图片，弹出 alt/src 编辑框
function enterImageSourceEdit(hitEl: HTMLElement) {
  try {
    const img = (hitEl.closest('img') as HTMLImageElement) || null
    if (!img) return
    const ov = ensureOverlayHost()
    if (!ov) return
    const hostRc = (_root as HTMLElement).getBoundingClientRect()
    const rc = img.getBoundingClientRect()
    const hostWidth = hostRc.width || 0

    const marginX = 16
    const baseWidth = rc.width || 0
    const minWidth = Math.max(320, baseWidth + 40)
    const maxWidth = Math.max(200, hostWidth - marginX * 2)
    const finalWidth = Math.min(maxWidth, minWidth)

    const wrap = document.createElement('div')
    wrap.className = 'ov-image'
    wrap.style.position = 'absolute'
    wrap.style.pointerEvents = 'none'
    const centerX = (rc.left - hostRc.left) + (rc.width / 2)
    let left = centerX - finalWidth / 2
    left = Math.max(marginX, Math.min(hostWidth - finalWidth - marginX, left))
    wrap.style.left = Math.max(0, Math.round(left)) + 'px'
    wrap.style.top = Math.max(8, Math.round(rc.bottom - hostRc.top + 8)) + 'px'
    wrap.style.width = Math.max(10, finalWidth) + 'px'

    const inner = document.createElement('div')
    inner.style.pointerEvents = 'auto'
    inner.style.background = 'var(--preview-bg)'
    inner.style.borderRadius = '4px'
    inner.style.padding = '6px'
    inner.style.boxSizing = 'border-box'
    inner.style.display = 'flex'
    inner.style.flexDirection = 'column'
    inner.style.rowGap = '4px'
    inner.style.position = 'relative'

    const altInput = document.createElement('input')
    altInput.type = 'text'
    altInput.value = img.getAttribute('alt') || ''
    altInput.placeholder = '替换文本（可选）'
    altInput.style.width = '100%'

    const urlInput = document.createElement('input')
    urlInput.type = 'text'
    // 优先使用记录下来的原始路径（file/本地相对路径等），避免展示 base64 / asset: 等转译结果
    urlInput.value = img.getAttribute('data-flymd-src-raw') || img.getAttribute('src') || ''
    urlInput.placeholder = '图片地址（必填）'
    urlInput.style.width = '100%'

    const btnRow = document.createElement('div')
    btnRow.style.display = 'flex'
    btnRow.style.justifyContent = 'flex-end'
    btnRow.style.columnGap = '8px'

    const btnDelete = document.createElement('button')
    btnDelete.type = 'button'
    btnDelete.textContent = 'Delete'

    const btnCancel = document.createElement('button')
    btnCancel.type = 'button'
    btnCancel.textContent = '取消'

    const btnOk = document.createElement('button')
    btnOk.type = 'button'
    btnOk.textContent = '确定'

    btnRow.appendChild(btnDelete)
    btnRow.appendChild(btnCancel)
    btnRow.appendChild(btnOk)

    inner.appendChild(altInput)
    inner.appendChild(urlInput)
    inner.appendChild(btnRow)
    wrap.appendChild(inner)
    ov.appendChild(wrap)
    const errHandle = attachOverlayError(wrap)

    const close = () => { try { ov.removeChild(wrap) } catch {} }
    const apply = () => {
      const src = urlInput.value.trim()
      const alt = altInput.value || ''
      if (!src) { try { urlInput.focus() } catch {}; return }
      try {
        try { img.setAttribute('data-flymd-src-raw', src) } catch {}
        updateMilkdownImageFromDom(img, src, alt)
        errHandle.clear()
        close()
      } catch (e) {
        errHandle.setError(e)
      }
    }

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { ev.preventDefault(); close(); return }
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); apply(); return }
    }

    altInput.addEventListener('keydown', onKey)
    urlInput.addEventListener('keydown', onKey)
    btnCancel.addEventListener('click', () => { close() })
    btnOk.addEventListener('click', () => { apply() })
    btnDelete.addEventListener('click', (ev) => {
      ev.preventDefault()
      // 第一次点击只进入"待确认"状态，第二次点击才真正删除图片
      if (!(btnDelete as any)._armed) {
        ;(btnDelete as any)._armed = true
        btnDelete.textContent = '确认删除'
        return
      }
      deleteMilkdownImageFromDom(img)
      close()
    })
    // 删除按钮失焦时重置确认状态
    btnDelete.addEventListener('blur', () => {
      if ((btnDelete as any)._armed) {
        ;(btnDelete as any)._armed = false
        btnDelete.textContent = 'Delete'
      }
    })

    setTimeout(() => { try { urlInput.focus(); urlInput.select() } catch {} }, 0)
  } catch {}
}

function enterLatexSourceEdit(hitEl: HTMLElement) {
  // 先异步等待编辑锁生效(editable=false 落地),再进入浮层主体缓存文档位置,
  // 消除加锁到锁定生效之间的击键竞态窗口(竞态会使 cachedFrom 偏移)
  void (async () => {
    let releaseEditLock: (() => void) | null = null
    try {
      const mathEl = (hitEl.closest("div[data-type='math_block']") as HTMLElement) || (hitEl.closest("span[data-type='math_inline']") as HTMLElement)
      if (!mathEl) return
      releaseEditLock = await acquireEditLockAsync()
      enterLatexSourceEditLocked(mathEl, releaseEditLock)
    } catch (e) {
      try { releaseEditLock?.() } catch {}
      try { console.error('[latex overlay]', e) } catch {}
    }
  })()
}

function enterLatexSourceEditLocked(mathEl: HTMLElement, releaseEditLock: () => void) {
  try {
    const isNew = !!(mathEl as any).dataset?.flymdNewMath
    try { delete (mathEl as any).dataset?.flymdNewMath } catch {}
    const rawCode = (mathEl.dataset?.value || mathEl.textContent || '')
    const code = String(rawCode || '').trim()
    const ov = ensureOverlayHost()

    // 缓存节点位置信息，避免 blur 时位置查找失败
    const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
    let cachedFrom = -1, cachedTo = -1
    if (view) {
      try {
        const pos = view.posAtDOM(mathEl, 0)
        if (typeof pos === 'number') {
          const state = view.state
          const $pos = state.doc.resolve(pos)
          const isMath = (n: any) => !!n && (n.type?.name === 'math_inline' || n.type?.name === 'math_block')
          const isBlockType = (mathEl.dataset?.type === 'math_block' || mathEl.tagName === 'DIV')
          const targetType = isBlockType ? 'math_block' : 'math_inline'
          // 向上遍历深度找到 math 节点
          for (let d = $pos.depth; d >= 0; d--) {
            const node = $pos.node(d)
            if (node.type?.name === targetType) {
              cachedFrom = $pos.before(d)
              cachedTo = $pos.after(d)
              break
            }
          }
          // 回退检查
          if (cachedFrom < 0) {
            if ($pos.nodeAfter && isMath($pos.nodeAfter)) {
              cachedFrom = pos
              cachedTo = pos + $pos.nodeAfter.nodeSize
            } else if ($pos.nodeBefore && isMath($pos.nodeBefore)) {
              cachedFrom = pos - $pos.nodeBefore.nodeSize
              cachedTo = pos
            }
          }
        }
      } catch {}
    }
    const hostRc = (_root as HTMLElement).getBoundingClientRect()
    const rc = mathEl.getBoundingClientRect()
    const hostWidth = hostRc.width || 0
    const isBlock = (mathEl.dataset?.type === 'math_block' || mathEl.tagName === 'DIV')

    // 计算编辑弹层宽度：在公式自身宽度基础上增加余量，并限制在容器范围内
    const marginX = 16
    const baseWidth = rc.width || 0
    const minWidth = Math.max(320, baseWidth + 40)
    const maxWidth = Math.max(200, hostWidth - marginX * 2)
    const finalWidth = Math.min(maxWidth, minWidth)

    const wrap = document.createElement('div')
    wrap.className = 'ov-katex'
    wrap.style.position = 'absolute'
    wrap.style.pointerEvents = 'none'
    // 水平居中对齐当前公式，并保证不会超出容器
    const centerX = (rc.left - hostRc.left) + (rc.width / 2)
    let left = centerX - finalWidth / 2
    left = Math.max(marginX, Math.min(hostWidth - finalWidth - marginX, left))
    wrap.style.left = Math.max(0, Math.round(left)) + 'px'
    // 垂直位置：放在公式下方留一点空隙
    wrap.style.top = Math.max(8, Math.round(rc.bottom - hostRc.top + 8)) + 'px'
    wrap.style.width = Math.max(10, finalWidth) + 'px'

    // B4: 浮层位置随文档滚动 / 公式尺寸变化实时重算
    const refreshPosition = () => {
      try {
        const rcN = mathEl.getBoundingClientRect()
        const hostN = (_root as HTMLElement).getBoundingClientRect()
        const w = wrap.offsetWidth || finalWidth
        const cx = (rcN.left - hostN.left) + (rcN.width / 2)
        let l = cx - w / 2
        l = Math.max(marginX, Math.min((hostN.width || 0) - w - marginX, l))
        wrap.style.left = Math.max(0, Math.round(l)) + 'px'
        wrap.style.top = Math.max(8, Math.round(rcN.bottom - hostN.top + 8)) + 'px'
      } catch {}
    }
    let positionCleanup: (() => void) | null = null
    try {
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => refreshPosition())
        ro.observe(mathEl)
        const onScroll = () => refreshPosition()
        window.addEventListener('scroll', onScroll, { passive: true })
        positionCleanup = () => {
          try { ro.disconnect() } catch {}
          try { window.removeEventListener('scroll', onScroll) } catch {}
        }
      } else if (typeof window !== 'undefined') {
        const ti = window.setInterval(refreshPosition, 200)
        positionCleanup = () => { try { window.clearInterval(ti) } catch {} }
      }
    } catch {
      // ResizeObserver / setInterval 不可用时静默退化:仍可在 close 时清理
      positionCleanup = null
    }

    const inner = document.createElement('div')
    inner.style.pointerEvents = 'auto'
    inner.style.background = 'var(--preview-bg)'
    inner.style.borderRadius = '4px'
    inner.style.padding = '6px'
    inner.style.boxSizing = 'border-box'
    inner.style.display = 'flex'
    inner.style.flexDirection = 'column'
    inner.style.alignItems = 'stretch'

    const header = document.createElement('div')
    header.style.display = 'flex'
    header.style.justifyContent = 'space-between'
    header.style.alignItems = 'center'
    header.style.marginBottom = '4px'

    // PR-2 A3: 块级↔行内互转按钮(仅当 schema 同时支持两种类型时显示)
    const convertBtn = document.createElement('button')
    convertBtn.type = 'button'
    try {
      const viewProbe: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
      if (viewProbe) {
        const schema = viewProbe.state?.schema
        const hasBoth = schema?.nodes?.['math_inline'] && schema?.nodes?.['math_block']
        convertBtn.style.display = hasBoth ? '' : 'none'
      } else {
        convertBtn.style.display = 'none'
      }
    } catch { convertBtn.style.display = 'none' }
    convertBtn.textContent = isBlock ? '→ 行内' : '→ 块级'
    convertBtn.title = isBlock ? '转换为行内公式' : '转换为块级公式'

    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.textContent = 'Delete'

    header.appendChild(convertBtn)
    header.appendChild(delBtn)
    inner.appendChild(header)

    const ta = document.createElement('textarea')
    // B5: 直接从 dataset.value 读取原始 latex,不再回填 $$...$$ / $...$ 包装
    ta.value = code
    ta.style.width = '100%'
    // 根据公式类型与渲染高度估算一个更宽松的编辑高度，避免复杂公式被挤在两行内
    const baseLines = isBlock ? 4 : 3
    const lineHeightPx = 20
    const renderH = rc.height || 0
    const minHeightPx = Math.max(baseLines * lineHeightPx, renderH + (isBlock ? 16 : 8))
    ta.style.minHeight = minHeightPx + 'px'
    ta.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace'
    ta.style.fontSize = '14px'
    ta.style.lineHeight = '1.4'
    ta.style.resize = 'vertical'

    inner.appendChild(ta)

    // B5: 新建空块时,在 textarea 上方放一个占位提示(单独 div,不污染 textarea 值)
    const showPlaceholder = isBlock && isNew && !code
    const ph = document.createElement('div')
    ph.textContent = '在此输入Katex公式'
    ph.style.fontSize = '12px'
    ph.style.color = 'var(--wysiwyg-muted, #888)'
    ph.style.marginBottom = '2px'
    ph.style.pointerEvents = 'none'
    if (showPlaceholder) inner.appendChild(ph)

    // B2: 编辑锁由 enterLatexSourceEdit 在进入本函数前异步申请并等待生效,
    //     本函数内所有退出路径都通过 closeOverlay 释放
    // B6: 浮层打开期间,阻止 scheduleMathBlockReparse 重放文档
    _mathEditingActive = true
    let _overlayClosed = false
    // 统一关闭逻辑：移除覆盖层并释放编辑锁
    const closeOverlay = () => {
      if (_overlayClosed) return
      _overlayClosed = true
      try { ov?.removeChild(wrap) } catch {}
      try { if (positionCleanup) positionCleanup() } catch {}
      try { releaseEditLock() } catch {}
      _mathEditingActive = false
    }
    // B2: 任何 throw 路径都通过 finally 兜底释放锁,避免 editor 永久冻结
    try {

    const apply = () => {
      // B5: 用户在 textarea 中的输入即为最终 latex,不再做 regex 去包装
      const v = String(ta.value || '')
      const isBlk = (mathEl.dataset?.type === 'math_block' || mathEl.tagName === 'DIV')
      // B3: 把 updateMilkdownMathFromDom 的 PM 异常显式捕到 overlay 错误条
      // 失败时不关闭浮层,允许用户修正后重试
      let resultView: any = null
      try {
        resultView = updateMilkdownMathFromDom(mathEl, v, isBlk, cachedFrom, cachedTo)
      } catch (err) {
        try { showOverlayError(wrap, err) } catch {}
        return
      }
      // 成功:清理错误条 + 关闭浮层
      try {
        const h = _overlayErrHandles.get(wrap)
        h?.clear()
      } catch {}
      closeOverlay()
      // 恢复编辑器焦点
      if (resultView) {
        setTimeout(() => {
          try { resultView.focus() } catch {}
        }, 50)
      }
    }

    ta.addEventListener('keydown', (ev) => {
      const kev = ev as KeyboardEvent
      if (kev.key === 'Escape') {
        kev.preventDefault()
        closeOverlay()
        // 恢复编辑器焦点
        const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
        if (view) setTimeout(() => { try { view.focus() } catch {} }, 50)
        return
      }
      if (kev.key === 'Enter' && (kev.ctrlKey || kev.metaKey)) {
        kev.preventDefault()
        apply()
      }
    })
    // B3: 用 textarea 的 focusout 替代文档级 mousedown 捕获
    //     当焦点离开 textarea 且新焦点不在 overlay 内时,自动 apply
    ta.addEventListener('focusout', (ev) => {
      const fe = ev as FocusEvent
      const next = fe.relatedTarget as Node | null
      if (next && wrap.contains(next)) return // 焦点仍停在 overlay 内,不关闭
      apply()
    })

    let deleteArmed = false
    const resetDeleteState = () => {
      if (deleteArmed) {
        deleteArmed = false
        delBtn.textContent = 'Delete'
      }
    }
    delBtn.addEventListener('click', (ev) => {
      ev.preventDefault()
      // 第一次点击只进入"待确认"状态，第二次点击才真正删除公式
      if (!deleteArmed) {
        deleteArmed = true
        delBtn.textContent = '确认删除'
        return
      }
      deleteWysiwygNodeByDom(mathEl, ['math_inline', 'math_block'])
      closeOverlay()
    })
    // PR-2 A3: 块级↔行内互转
    convertBtn.addEventListener('click', (ev) => {
      ev.preventDefault()
      try {
        const ok = convertMathNodeType(mathEl, isBlock ? 'math_inline' : 'math_block')
        if (ok) {
          // 转换后节点已被替换,关闭当前浮层;新节点会触发 NodeView 重新创建
          closeOverlay()
        }
      } catch (err) {
        try { showOverlayError(wrap, err) } catch {}
      }
    })
    // 删除按钮失焦时仅重置确认状态，不再负责关闭编辑框（关闭由文档级点击和 apply 控制）
    delBtn.addEventListener('blur', (ev) => {
      const related = (ev as FocusEvent).relatedTarget as HTMLElement | null
      resetDeleteState()
      // 焦点转移回 textarea 时，继续允许编辑；其它情况由文档级点击逻辑处理
      if (related === ta) return
    })

    wrap.appendChild(inner)
    ov?.appendChild(wrap)
    setTimeout(() => { try { ta.focus(); ta.select() } catch {} }, 0)
    } finally {
      // B2: 任何 throw 路径都保证释放锁并清掉 _mathEditingActive
      if (!_overlayClosed) {
        try { releaseEditLock() } catch {}
        _mathEditingActive = false
      }
    }
  } catch {}
}

// Mermaid 浮层源码编辑 (B7 入口)
// 通过 mermaid NodeView 的 dblclick 事件触发,在图表容器下方弹出 textarea 浮层。
// 编辑期间冻结整个编辑器 (避免 PM 事务破坏 cached 位置);
// Esc 取消,Ctrl/Cmd+Enter 或 focusout 自动应用。
function enterMermaidSourceEdit(domEl: HTMLElement) {
  // 先异步等待编辑锁生效,再进入浮层主体缓存文档位置,消除击键竞态窗口
  void (async () => {
    let releaseEditLock: (() => void) | null = null
    try {
      const wrapper = (domEl.closest('.mermaid-node-wrapper') as HTMLElement) || null
      const ov = ensureOverlayHost()
      if (!ov) return
      releaseEditLock = await acquireEditLockAsync()
      enterMermaidSourceEditLocked(domEl, wrapper, ov, releaseEditLock)
    } catch (e) {
      try { releaseEditLock?.() } catch {}
      try { console.error('[mermaid overlay]', e) } catch {}
    }
  })()
}

function enterMermaidSourceEditLocked(domEl: HTMLElement, wrapper: HTMLElement | null, ov: HTMLElement, releaseEditLock: () => void) {
  try {
    // 优先从 PM 文档直接拿 code_block 节点的源码 + 位置(避开 DOM 节点类型
    // 不匹配的问题:NodeView 的 preWrapper 不带 data-language 属性)
    const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
    let cachedFrom = -1, cachedTo = -1
    let initialCode = ''
    let anchorEl: HTMLElement | null = wrapper || domEl
    if (view) {
      try {
        const state = view.state
        // 先尝试用 domEl 找位置
        let pos: number | null = null
        try { pos = view.posAtDOM(domEl, 0) } catch {}
        if (pos == null && wrapper) {
          try { pos = view.posAtDOM(wrapper, 0) } catch {}
        }
        if (typeof pos === 'number' && pos >= 0) {
          const $pos = state.doc.resolve(pos)
          for (let d = $pos.depth; d >= 0; d--) {
            const node = $pos.node(d)
            if (node.type?.name === 'code_block') {
              cachedFrom = $pos.before(d)
              cachedTo = $pos.after(d)
              initialCode = String(node.textContent || '')
              break
            }
          }
        }
      } catch {}
    }
    // PM 路径没拿到源码时,降级到 DOM 读取(老路径,可能因 display:none 拿到空字符串)
    if (!initialCode && wrapper) {
      const anyPre = wrapper.querySelector('pre') as HTMLElement | null
      if (anyPre) {
        const anyCode = anyPre.querySelector('code') as HTMLElement | null
        initialCode = (anyCode?.textContent ?? anyPre.textContent ?? '').toString()
        anchorEl = anyPre
      }
    }

    // 编辑锁由 enterMermaidSourceEdit 在进入本函数前异步申请并等待生效
    // (避免浮层打开期间 PM 文档被修改,导致 cachedFrom/cachedTo 失效)
    let _overlayClosed = false

    // 位置:放在图表下方,沿用 anchor 元素的位置/宽度
    const hostRc = (_root as HTMLElement).getBoundingClientRect()
    const anchorRc = (anchorEl || wrapper || domEl).getBoundingClientRect()
    const marginX = 12
    const finalWidth = Math.max(280, Math.min(hostRc.width - marginX * 2, anchorRc.width || 320))

    // 构建浮层 (结构参考 ov-katex)
    const wrap = document.createElement('div')
    wrap.className = 'ov-mermaid-source'
    wrap.style.position = 'absolute'
    wrap.style.pointerEvents = 'none'
    wrap.style.zIndex = '20'
    wrap.style.width = finalWidth + 'px'
    wrap.style.left = Math.max(0, Math.round((anchorRc.left - hostRc.left) + (anchorRc.width - finalWidth) / 2)) + 'px'
    wrap.style.top = Math.max(8, Math.round(anchorRc.bottom - hostRc.top + 8)) + 'px'

    const inner = document.createElement('div')
    inner.style.pointerEvents = 'auto'
    inner.style.background = 'var(--preview-bg)'
    inner.style.borderRadius = '4px'
    inner.style.padding = '6px'
    inner.style.boxSizing = 'border-box'
    inner.style.display = 'flex'
    inner.style.flexDirection = 'column'
    inner.style.gap = '4px'
    inner.style.boxShadow = '0 2px 10px rgba(0,0,0,0.18)'

    const header = document.createElement('div')
    header.style.display = 'flex'
    header.style.justifyContent = 'space-between'
    header.style.alignItems = 'center'
    header.style.fontSize = '12px'
    header.style.opacity = '0.75'
    const hint = document.createElement('span')
    hint.textContent = '编辑 Mermaid 源码 (Esc 取消, Ctrl/Cmd+Enter 应用)'
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.textContent = 'Delete'
    header.appendChild(hint)
    header.appendChild(delBtn)
    inner.appendChild(header)

    const ta = document.createElement('textarea')
    ta.value = initialCode
    ta.spellcheck = false
    ta.style.width = '100%'
    ta.style.minHeight = '160px'
    ta.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace'
    ta.style.fontSize = '13px'
    ta.style.lineHeight = '1.5'
    ta.style.resize = 'vertical'
    ta.style.boxSizing = 'border-box'
    inner.appendChild(ta)

    const errBox = document.createElement('div')
    errBox.style.color = '#c0392b'
    errBox.style.fontSize = '12px'
    errBox.style.minHeight = '14px'
    errBox.style.whiteSpace = 'pre-wrap'
    errBox.style.display = 'none'
    inner.appendChild(errBox)

    wrap.appendChild(inner)
    ov.appendChild(wrap)

    const showOverlayError = (_w: HTMLElement, e: any) => {
      // B7 stub: overlayError.ts 尚未存在,本地先打 console
      try { console.error('[mermaid overlay]', e) } catch {}
    }
    const focusEditor = () => {
      const v: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
      if (v) setTimeout(() => { try { v.focus() } catch {} }, 30)
    }
    const closeOverlay = () => {
      if (_overlayClosed) return
      _overlayClosed = true
      try { ov.removeChild(wrap) } catch {}
      try { releaseEditLock() } catch {}
    }

    let applied = false
    const apply = () => {
      if (applied) return
      applied = true
      const newCode = ta.value
      // 1) 写回 DOM(如果存在)供后续 renderMermaidNow 读出
      try {
        const target = anchorEl?.querySelector?.('code') || anchorEl
        if (target) (target as HTMLElement).textContent = newCode
      } catch {}
      // 2) 让缓存失效,触发下一次 renderMermaidNow 重新渲染
      try { if (anchorEl) _renderedMermaid.delete(anchorEl as HTMLElement) } catch {}
      // 3) 派发 PM 事务,更新文档中的 code_block 内容
      try {
        const v: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
        if (v) {
          const state = v.state
          const schema = state.schema
          const codeBlockType = schema.nodes['code_block']
          if (codeBlockType) {
            let from = cachedFrom, to = cachedTo
            if ((from < 0 || to < 0) && anchorEl) {
              try {
                const p = v.posAtDOM(anchorEl, 0)
                if (typeof p === 'number' && p >= 0) {
                  const $p = state.doc.resolve(p)
                  for (let d = $p.depth; d >= 0; d--) {
                    const node = $p.node(d)
                    if (node.type === codeBlockType) {
                      from = $p.before(d)
                      to = $p.after(d)
                      break
                    }
                  }
                }
              } catch {}
            }
            if (from >= 0 && to > from) {
              const lang = (anchorEl?.getAttribute('data-language') || 'mermaid')
              const newNode = codeBlockType.create(
                { language: lang },
                newCode ? schema.text(newCode) : null
              )
              const tr = state.tr.replaceWith(from, to, newNode)
              v.dispatch(tr)
            }
          }
        }
      } catch (e) {
        try { showOverlayError(wrap, e) } catch {}
      }
      // 4) 触发 mermaid 重新渲染 (浮层已关闭,渲染发生在 ov-mermaid 覆盖层)
      try { scheduleMermaidRender() } catch {}
      closeOverlay()
      focusEditor()
    }

    const cancel = () => {
      if (applied) return
      applied = true
      closeOverlay()
      focusEditor()
    }

    // 键盘: Esc 取消, Ctrl/Cmd+Enter 应用
    ta.addEventListener('keydown', (ev) => {
      const kev = ev as KeyboardEvent
      if (kev.key === 'Escape') {
        kev.preventDefault()
        kev.stopPropagation()
        cancel()
        return
      }
      if (kev.key === 'Enter' && (kev.ctrlKey || kev.metaKey)) {
        kev.preventDefault()
        apply()
      }
    })

    // focusout: 焦点离开浮层时自动应用 (任务要求 focusout 触发,非 mousedown)
    wrap.addEventListener('focusout', (ev) => {
      const next = (ev as FocusEvent).relatedTarget as HTMLElement | null
      if (next && wrap.contains(next)) return // 焦点仍停在浮层内
      // 微小延迟,避免和点击其他浮层按钮竞争
      setTimeout(() => { try { apply() } catch {} }, 0)
    })

    // Delete 按钮: 第一次进入待确认,第二次真正删除
    let armed = false
    delBtn.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      if (!armed) {
        armed = true
        delBtn.textContent = '确认删除'
        return
      }
      try {
        const v: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
        if (v && anchorEl) {
          const p = v.posAtDOM(anchorEl, 0)
          if (typeof p === 'number' && p >= 0) {
            const state = v.state
            const $p = state.doc.resolve(p)
            for (let d = $p.depth; d >= 0; d--) {
              const node = $p.node(d)
              if (node.type?.name === 'code_block') {
                const from = $p.before(d)
                const to = $p.after(d)
                v.dispatch(state.tr.delete(from, to))
                break
              }
            }
          }
        }
      } catch (e) {
        try { showOverlayError(wrap, e) } catch {}
      }
      applied = true
      closeOverlay()
      focusEditor()
    })
    delBtn.addEventListener('blur', () => {
      if (delBtn.textContent === '确认删除') {
        setTimeout(() => {
          if (document.activeElement !== delBtn) {
            armed = false
            delBtn.textContent = 'Delete'
          }
        }, 100)
      }
    })

    setTimeout(() => { try { ta.focus(); ta.select() } catch {} }, 0)
  } catch (e) {
    try { console.error('[mermaid overlay]', e) } catch {}
  }
}

// 暴露给 mermaid NodeView (B7 入口),供双击事件调用
try { (window as any).__mdeditorEnterMermaidSourceEdit = enterMermaidSourceEdit } catch {}
// 暴露给表格 hover 编辑按钮(PR-2 A2)与 dblclick handler
try { (window as any).__mdeditorEnterTableSourceEdit = enterTableSourceEdit } catch {}

// PR-2 A1: 暴露给 math NodeView 的铅笔按钮
try { (window as any).__mdeditorEnterLatexSourceEdit = enterLatexSourceEdit } catch {}

// B8: HTML 源码编辑（表格 + 其它 HTML 块）
// 说明:htmlMediaPlugin 为 markdown 中的 HTML 块渲染 span[data-type="html"] 容器:
//      <table> 渲染为简化表格 DOM(createSafeTableElement 用 textContent 重建,丢属性),
//      <img> 渲染为真实 <img>(走独立的图片源码编辑入口),注释 display:none,
//      其它 HTML 渲染为转义文本。
//      本浮层从 ProseMirror html 节点的 attrs.value 读取原始源码(保真,不经 DOM 序列化),
//      应用时直接替换该节点的 value;复杂表格(rowspan/colspan/嵌套)保持 HTML 原样,
//      不做 GFM 转换。GFM 表格本身可见即可编辑,不走此路径。
function serializeTableEl(tableEl: HTMLElement): string {
  try {
    const clone = tableEl.cloneNode(true) as HTMLElement
    // 去掉 ProseMirror / 编辑态残留标记
    try { clone.removeAttribute('contenteditable') } catch {}
    try { clone.querySelectorAll('[contenteditable]').forEach((el) => el.removeAttribute('contenteditable')) } catch {}
    return clone.outerHTML
  } catch {
    return ''
  }
}

// 定位 HTML 块对应的 ProseMirror html 节点位置
// el 是 span[data-type="html"] 容器自身或其内部元素（由 htmlMediaPlugin 渲染）
function findHtmlBlockNodePos(el: HTMLElement): { view: any; from: number; to: number } {
  const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
  if (!view) return { view: null, from: -1, to: -1 }
  let pos: number | null = null
  try { pos = view.posAtDOM(el, 0) } catch {}
  if (pos === null || typeof pos !== 'number') return { view, from: -1, to: -1 }
  const state = view.state
  const $pos = state.doc.resolve(pos)
  for (let d = $pos.depth; d > 0; d--) {
    if ($pos.node(d)?.type?.name === HTML_NODE_TYPE) {
      return { view, from: $pos.before(d), to: $pos.after(d) }
    }
  }
  return { view, from: -1, to: -1 }
}

// 用新 HTML 源码替换 html 块节点的 value
// expectedValue 为打开浮层时读到的节点 value:apply 时先用它校验缓存位置仍指向
// 同一个节点(文档在浮层期间被改动则按 DOM 重新定位),避免改错相邻 HTML 块。
// GFM 表格不走这个路径，它本身即可见即可编辑。
function updateHtmlBlockNode(
  el: HTMLElement,
  newHtml: string,
  cachedFrom: number,
  expectedValue: string
): { ok: boolean; view: any } {
  let view: any = null
  try {
    view = (_editor as any)?.ctx?.get?.(editorViewCtx)
    if (!view) return { ok: false, view: null }
    const nodeValueAt = (pos: number): string | null => {
      try {
        const n = view.state.doc.nodeAt(pos)
        if (n && n.type?.name === HTML_NODE_TYPE) return String((n.attrs as any)?.value ?? '')
      } catch {}
      return null
    }
    let from = cachedFrom
    // 缓存位置上的节点与打开时不一致,说明文档已变更,改为按 DOM 重新定位
    if (from >= 0 && expectedValue && nodeValueAt(from) !== expectedValue) from = -1
    if (from < 0) {
      const found = findHtmlBlockNodePos(el)
      from = found.from
      // 重定位后再次校验节点身份,仍不一致则放弃,避免改错相邻 HTML 块
      if (from >= 0 && expectedValue && nodeValueAt(from) !== expectedValue) from = -1
    }
    if (from < 0) return { ok: false, view }

    const trimmed = String(newHtml || '').trim()
    if (!trimmed) return { ok: false, view }

    const state = view.state
    // from 是 html 节点的起始位置（$pos.before(d)），nodeAt(from) 直接命中该叶子节点
    const node = state.doc.nodeAt(from)
    if (!node || node.type?.name !== HTML_NODE_TYPE) return { ok: false, view }

    // 从实际节点推导 to，避免缓存偏移导致范围错误
    const actualTo = from + node.nodeSize

    // 保留原有 attrs，只更新 value
    const newAttrs = { ...(node.attrs as any), value: trimmed }
    const newNode = node.type.create(newAttrs)
    const tr = state.tr.replaceWith(from, actualTo, newNode)
    view.dispatch(tr.scrollIntoView())
    return { ok: true, view }
  } catch (e) {
    return { ok: false, view }
  }
}

// HTML 源码基础校验:text/html 解析是宽容的(不产生 parsererror),只能做存在性校验。
// 返回错误文案;合法时返回 null。
function validateHtmlSource(html: string, kind: 'table' | 'block'): string | null {
  try {
    const doc = new DOMParser().parseFromString(`<!doctype html><meta charset="utf-8">${html}`, 'text/html')
    if (kind === 'table' && !doc.querySelector('table')) return '未找到 <table> 标签,请检查源码'
    if (!doc.body || !doc.body.firstElementChild) return '未解析到有效的 HTML 内容'
  } catch {
    return 'HTML 解析失败,请检查源码'
  }
  return null
}

function enterTableSourceEdit(hitEl: HTMLElement) {
  try {
    if (!isWysiwygHtmlTableSrcEditEnabled()) return
    const tableEl = (hitEl.closest('table') as HTMLElement) || null
    if (!tableEl) return
    void enterHtmlSourceEdit(tableEl, 'table')
  } catch (e) {
    try { console.error('[html-table overlay]', e) } catch {}
  }
}

// 非表格 HTML 块（渲染为转义文本的 span[data-type="html"]）的源码编辑入口
function enterHtmlBlockSourceEdit(hitEl: HTMLElement) {
  try {
    if (!isWysiwygHtmlTableSrcEditEnabled()) return
    const span = (hitEl.closest(HTML_BLOCK_SELECTOR) as HTMLElement) || null
    if (!span) return
    // 表格/图片块有各自的编辑入口
    if (span.querySelector('table') || span.querySelector('img')) return
    void enterHtmlSourceEdit(span, 'block')
  } catch (e) {
    try { console.error('[html-block overlay]', e) } catch {}
  }
}

async function enterHtmlSourceEdit(el: HTMLElement, kind: 'table' | 'block') {
  // 先异步等待编辑锁生效(editable=false 落地),再缓存文档位置,
  // 消除加锁到锁定生效之间的击键竞态窗口(竞态会使 cachedFrom 偏移)
  let releaseEditLock: (() => void) | null = null
  try {
    releaseEditLock = await acquireEditLockAsync()
  } catch (e) {
    try { console.error('[html-source overlay]', e) } catch {}
    return
  }
  try {
    const ov = ensureOverlayHost()
    if (!ov) { try { releaseEditLock() } catch {}; return }

    // 缓存位置 + 打开时的节点 value(作为 apply 时的节点身份校验基准)
    let cachedFrom = -1
    let originalNodeValue = ''
    try {
      const found = findHtmlBlockNodePos(el)
      cachedFrom = found.from
      if (cachedFrom >= 0 && found.view) {
        const node = found.view.state.doc.nodeAt(cachedFrom)
        if (node && node.type?.name === HTML_NODE_TYPE) {
          const v = (node.attrs as any)?.value
          if (typeof v === 'string') originalNodeValue = v
        }
      }
    } catch {}

    // 取值：优先 html 节点的 value 属性（保真）；
    // 兜底：拿不到节点 value 时用 DOM 序列化（简化渲染结果，会丢属性，hint 中明示）
    let sourceHtml = originalNodeValue
    let usedDomFallback = false
    if (!sourceHtml && kind === 'table') {
      sourceHtml = serializeTableEl(el)
      usedDomFallback = !!sourceHtml
    }
    const hostRc = (_root as HTMLElement).getBoundingClientRect()
    const rc = el.getBoundingClientRect()
    const hostWidth = hostRc.width || 0
    const marginX = 16
    const baseWidth = rc.width || 0
    const minWidth = Math.max(360, baseWidth + 40)
    const maxWidth = Math.max(280, hostWidth - marginX * 2)
    const finalWidth = Math.min(maxWidth, minWidth)

    const wrap = document.createElement('div')
    wrap.className = 'ov-html-table'
    wrap.style.position = 'absolute'
    wrap.style.pointerEvents = 'none'
    const centerX = (rc.left - hostRc.left) + (rc.width / 2)
    let left = centerX - finalWidth / 2
    left = Math.max(marginX, Math.min(hostWidth - finalWidth - marginX, left))
    wrap.style.left = Math.max(0, Math.round(left)) + 'px'
    wrap.style.top = Math.max(8, Math.round(rc.bottom - hostRc.top + 8)) + 'px'
    wrap.style.width = Math.max(10, finalWidth) + 'px'

    const inner = document.createElement('div')
    inner.style.pointerEvents = 'auto'
    inner.style.background = 'var(--preview-bg)'
    inner.style.borderRadius = '4px'
    inner.style.padding = '6px'
    inner.style.boxSizing = 'border-box'
    inner.style.display = 'flex'
    inner.style.flexDirection = 'column'
    inner.style.rowGap = '4px'

    const hint = document.createElement('div')
    hint.style.fontSize = '12px'
    hint.style.opacity = '0.7'
    hint.textContent = (kind === 'table' ? '编辑 HTML 表格源码' : '编辑 HTML 源码') + '(Ctrl+Enter 应用,Esc 取消)'
    if (usedDomFallback) hint.textContent += ' — 未取到原始源码,保存将丢失表格属性'
    inner.appendChild(hint)

    const ta = document.createElement('textarea')
    ta.value = sourceHtml
    ta.style.width = '100%'
    ta.style.minHeight = Math.max(160, Math.round(rc.height || 0) + 24) + 'px'
    ta.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace'
    ta.style.fontSize = '13px'
    ta.style.lineHeight = '1.45'
    ta.style.resize = 'vertical'
    ta.style.boxSizing = 'border-box'
    inner.appendChild(ta)

    const btnRow = document.createElement('div')
    btnRow.style.display = 'flex'
    btnRow.style.justifyContent = 'flex-end'
    btnRow.style.columnGap = '8px'
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.textContent = '取消'
    const applyBtn = document.createElement('button')
    applyBtn.type = 'button'
    applyBtn.textContent = '应用'
    btnRow.appendChild(cancelBtn)
    btnRow.appendChild(applyBtn)
    inner.appendChild(btnRow)

    wrap.appendChild(inner)
    ov.appendChild(wrap)

    const errHandle = attachOverlayError(wrap)
    let _closed = false
    const closeOverlay = () => {
      if (_closed) return
      _closed = true
      try { ov.removeChild(wrap) } catch {}
      try { releaseEditLock?.() } catch {}
    }
    const refocusView = () => {
      try {
        const view: any = (_editor as any)?.ctx?.get?.(editorViewCtx)
        if (view) setTimeout(() => { try { view.focus() } catch {} }, 50)
      } catch {}
    }

    const apply = () => {
      const nextHtml = String(ta.value || '')
      const trimmed = nextHtml.trim()
      if (!trimmed) {
        errHandle.setError(kind === 'table' ? '表格源码不能为空' : '源码不能为空')
        try { ta.focus() } catch {}
        return
      }
      // 无改动:直接关闭,不派发事务、不置脏标记
      if (trimmed === sourceHtml.trim()) {
        errHandle.clear()
        closeOverlay()
        refocusView()
        return
      }
      const invalid = validateHtmlSource(trimmed, kind)
      if (invalid) {
        errHandle.setError(invalid)
        return
      }
      try {
        const result = updateHtmlBlockNode(el, nextHtml, cachedFrom, originalNodeValue)
        if (!result.ok) {
          errHandle.setError('无法应用:未能定位到原始 HTML 节点,请关闭后重试')
          return
        }
        errHandle.clear()
        closeOverlay()
        if (result.view) setTimeout(() => { try { result.view.focus() } catch {} }, 50)
      } catch (e) {
        try { errHandle.setError(e) } catch {}
      }
    }

    cancelBtn.addEventListener('click', (e) => {
      e.preventDefault()
      closeOverlay()
      refocusView()
    })
    applyBtn.addEventListener('click', (e) => {
      e.preventDefault()
      apply()
    })

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        closeOverlay()
        refocusView()
        return
      }
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault()
        apply()
      }
    }
    ta.addEventListener('keydown', onKey)
    ta.addEventListener('focusout', (ev) => {
      const fe = ev as FocusEvent
      const next = fe.relatedTarget as Node | null
      if (next && wrap.contains(next)) return
      apply()
    })

    setTimeout(() => { try { ta.focus(); ta.select() } catch {} }, 0)
  } catch (e) {
    // 异常兜底:释放锁(release 函数幂等,closeOverlay 已释放时重复调用无害)
    try { releaseEditLock?.() } catch {}
    try { console.error('[html-source overlay]', e) } catch {}
  }
}

function renderMermaidNow() {
  const host = getHost()
  const ov = ensureOverlayHost()
  if (!host || !ov) return

  const hostRc = (_root as HTMLElement).getBoundingClientRect()

  // 方案：使用覆盖层 + 给 pre 设置 min-height
  try {
    const allPres = Array.from(host.querySelectorAll('pre')) as HTMLElement[]

    const pres: HTMLElement[] = allPres.filter(pre => {
      const langFromAttr = (pre.getAttribute('data-language') || '').toLowerCase()
      return langFromAttr === 'mermaid'
    })


    for (const pre of pres) {
      try {
        const codeEl = pre.querySelector('code') as HTMLElement | null
        if (!codeEl) continue

        const code = (codeEl.textContent || '').trim()
        if (!code) continue

        // 为每个 pre 元素分配唯一 ID
        if (!pre.dataset.mermaidId) {
          pre.dataset.mermaidId = 'mmd-' + Math.random().toString(36).slice(2)
        }
        const mermaidId = pre.dataset.mermaidId

        // 检查是否已经渲染过
        const cached = _renderedMermaid.get(pre)
        if (cached === code) {
          // 更新覆盖层位置
          const exist = ov.querySelector(`.ov-mermaid[data-mermaid-id="${mermaidId}"]`) as HTMLDivElement | null
          if (exist) {
            const rc = pre.getBoundingClientRect()
            const codeRc = codeEl.getBoundingClientRect()
            exist.style.left = Math.max(0, rc.left - hostRc.left) + 'px'
            exist.style.top = Math.max(0, codeRc.bottom - hostRc.top + 8) + 'px'
            exist.style.width = Math.max(10, rc.width) + 'px'
          }
          continue
        }

        _renderedMermaid.set(pre, code)

        const rc = pre.getBoundingClientRect()
        const codeRc = codeEl.getBoundingClientRect()

        // 创建覆盖层
        const wrap = document.createElement('div')
        wrap.className = 'ov-mermaid'
        wrap.dataset.mermaidId = mermaidId
        wrap.style.position = 'absolute'
        wrap.style.left = Math.max(0, rc.left - hostRc.left) + 'px'
        wrap.style.top = Math.max(0, codeRc.bottom - hostRc.top + 8) + 'px'
        wrap.style.width = Math.max(10, rc.width) + 'px'
        wrap.style.pointerEvents = 'auto'
        wrap.style.zIndex = '10'

        const inner = document.createElement('div')
        inner.style.background = 'var(--preview-bg)'
        inner.style.borderRadius = '4px'
        inner.style.padding = '8px'
        inner.style.opacity = '0'
        inner.style.transition = 'opacity 0.15s ease-in'
        inner.style.boxSizing = 'border-box'

        wrap.appendChild(inner)
        ov.appendChild(wrap)

        // 双击切换回源代码
        wrap.addEventListener('dblclick', (e) => {
          e.stopPropagation()
          wrap.style.display = 'none'
          pre.scrollIntoView({ block: 'center', behavior: 'smooth' })
        })

        // 渲染图表
        void (async () => {
          try {
            await renderMermaidInto(inner, code)
            const renderedHeight = inner.getBoundingClientRect().height

            // 关键：设置 pre 的 min-height，使用 !important 防止被覆盖
            pre.style.setProperty('min-height', (renderedHeight + 32) + 'px', 'important')

            requestAnimationFrame(() => { inner.style.opacity = '1' })
          } catch (e) {
          }
        })()

      } catch (e) {
      }
    }
  } catch (e) {
  }
}







// =============== 所见模式内编辑快捷：加粗 / 斜体 / 链接 ===============
// 方案：调用 Milkdown 命令，同时在“有选区”时自动把光标移到选区末尾，避免继续输入时覆盖原文本
export async function wysiwygV2ToggleBold() {
  if (!_editor) return
  const { toggleStrongCommand } = await import('@milkdown/preset-commonmark')
  await _editor.action((ctx) => {
    const commands = ctx.get(commandsCtx)
    const view = ctx.get(editorViewCtx)
    const { state } = view
    const { empty } = state.selection
    const hadRange = !empty
    commands.call((toggleStrongCommand as any).key)
      if (hadRange) {
        try {
          const st2 = view.state
          const pos = st2.selection.to >>> 0
          const safePos = Math.max(0, Math.min(st2.doc.content.size, pos))
          let tr = st2.tr.setSelection(TextSelection.create(st2.doc, safePos))
          try { (tr as any).setStoredMarks([]) } catch {}
          view.dispatch(tr.scrollIntoView())
        } catch {}
      }
  })
}

export async function wysiwygV2ToggleItalic() {
  if (!_editor) return
  const { toggleEmphasisCommand } = await import('@milkdown/preset-commonmark')
  await _editor.action((ctx) => {
    const commands = ctx.get(commandsCtx)
    const view = ctx.get(editorViewCtx)
    const { state } = view
    const { empty } = state.selection
    const hadRange = !empty
    commands.call((toggleEmphasisCommand as any).key)
    if (hadRange) {
      try {
        const st2 = view.state
        const pos = st2.selection.to >>> 0
        const safePos = Math.max(0, Math.min(st2.doc.content.size, pos))
        let tr = st2.tr.setSelection(TextSelection.create(st2.doc, safePos))
        try { (tr as any).setStoredMarks([]) } catch {}
        view.dispatch(tr.scrollIntoView())
      } catch {}
    }
  })
}
// 所见模式链接应用：
// - 兼容旧签名：wysiwygV2ApplyLink(href, title?)
// - 新用法：wysiwygV2ApplyLink(href, label) —— 在无选区时插入带文本的链接，有选区时用 label 覆盖选中文本
export async function wysiwygV2ApplyLink(href: string, labelOrTitle?: string, maybeTitle?: string) {
  if (!_editor) return
  const { toggleLinkCommand, updateLinkCommand } = await import('@milkdown/preset-commonmark')
  await _editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    const commands = ctx.get(commandsCtx)
    const { state } = view
    // 兼容：如果传入了第三个参数，则视为旧签名 (href, title)
    const hasTitle = typeof maybeTitle === 'string'
    const title = hasTitle ? (labelOrTitle as string | undefined) : (maybeTitle as string | undefined)
    const label = hasTitle ? undefined : (labelOrTitle as string | undefined)

    const schema = state.schema as any
    const linkType = schema.marks?.link
    const attrs: any = title ? { href, title } : { href }

    // 新行为：提供了 label 时，统一用 replaceSelectionWith 插入一整个带 link mark 的文本节点
    // 这样不会出现“最后一个字符漏掉”的偏移问题，同时兼容“有选区”和“无选区”两种情况
    if (typeof label === 'string' && label && linkType) {
      try {
        let tr = state.tr
        const textNode = schema.text(label, [linkType.create(attrs)])
        // 无论是否有选区，直接用链接文本替换当前选区 / 光标位置
        tr = tr.replaceSelectionWith(textNode, false)
        // 将光标放到插入文本的末尾，避免继续输入覆盖选中文本
        const pos = tr.selection.to >>> 0
        tr = tr.setSelection(TextSelection.create(tr.doc, pos))
        // 关键：清空 storedMarks，避免后续输入继续继承链接样式
        try { (tr as any).setStoredMarks([]) } catch {}
        view.dispatch(tr.scrollIntoView())
        return
      } catch {
        // 若手工事务失败，兜底退回旧逻辑
      }
    }

    // 旧行为（无 label）：调用 Milkdown 内置命令，并在“有选区”时把光标移到链接之后
    if (!commands.call((toggleLinkCommand as any).key, attrs)) {
      commands.call((updateLinkCommand as any).key, attrs)
      return
    }
    try {
      const st2 = view.state
      if (!st2.selection.empty) {
        const pos = st2.selection.to >>> 0
        const safePos = Math.max(0, Math.min(st2.doc.content.size, pos))
        let tr = st2.tr.setSelection(TextSelection.create(st2.doc, safePos))
        try { (tr as any).setStoredMarks([]) } catch {}
        view.dispatch(tr.scrollIntoView())
      }
    } catch {}
  })
}

// 获取当前选中的文本
export function wysiwygV2GetSelectedText(): string {
  if (!_editor) return ''
  try {
    const view = (_editor as any).ctx?.get?.(editorViewCtx)
    if (!view) return ''
    const { state } = view
    const { from, to } = state.selection
    const selectedText = state.doc.textBetween(from, to, ' ')
    return selectedText || ''
  } catch {
    return ''
  }
}




