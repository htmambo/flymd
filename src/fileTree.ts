import { readDir, stat, mkdir, rename, remove, exists, writeFile, readFile, watch } from '@tauri-apps/plugin-fs'
import { invoke } from '@tauri-apps/api/core'
import { t } from './i18n'
import { isPathInside } from './core/pathCompare'
import { findTemplateForFolder, resolveTemplateContent } from './core/folderTemplates'
import { getLibraryScope, readLibraryConfig, writeLibraryConfig, toLibraryRelativePath, resolveLibraryPath, resolveStoredLibraryPath, LIBRARY_CONFIG_CHANGED_EVENT } from './core/libraryConfig'

// 库内配置被外部修改（WebDAV 同步/另一窗口）时：重载文件夹排序并刷新树
try {
  window.addEventListener(LIBRARY_CONFIG_CHANGED_EVENT, () => {
    try {
      _folderOrderMarker = null
      void (async () => {
        await loadFolderOrder()
        if (state.currentRoot) await refresh()
      })()
    } catch {}
  })
} catch {}
import { renderTemplate, extractFilenameFromTemplate } from './core/templateEngine'

export type FileTreeOptions = {
  // 获取库根目录（未设置时返回 null）
  getRoot: () => Promise<string | null>
  // 打开已有文件（双击文件触发）
  onOpenFile: (path: string) => Promise<void> | void
  // 新建文件后打开（用于默认进入编辑态）
  onOpenNewFile?: (path: string) => Promise<void> | void
  // Additional Suffix Plugin（ASP）：按需扩展文件树的可见后缀与图标
  // 返回对象 key 为后缀（不带点，建议小写），value 为展示配置
  getAdditionalSuffixMeta?: () => Promise<Record<string, FileTreeAdditionalSuffixMeta>> | Record<string, FileTreeAdditionalSuffixMeta>
  // 状态变更回调（选中/展开变化时可通知外层）
  onStateChange?: () => void
  // 文件被移动后的通知（用于外层更新当前打开文件路径等）
  onMoved?: (src: string, dst: string) => Promise<void> | void
}

export type FileTreeAdditionalSuffixMeta = {
  show?: boolean
  icon?: 'file' | 'pdf' | 'word'
}

export type FileTreeAPI = {
  init: (container: HTMLElement, opts: FileTreeOptions) => Promise<void>
  refresh: () => Promise<void>
  // 外部同步：展开并选中指定路径（用于多标签切换时同步侧栏高亮）
  revealAndSelect: (path: string | null) => Promise<void>
  getSelectedDir: () => string | null
  newFileInSelected: () => Promise<void>
  newFolderInSelected: () => Promise<void>
  // 设置排序方式
  setSort: (mode: 'name_asc' | 'name_desc' | 'mtime_asc' | 'mtime_desc') => void
}

const state = {
  container: null as HTMLElement | null,
  opts: null as FileTreeOptions | null,
  expanded: new Set<string>(),
  selected: null as string | null,
  selectedIsDir: false,
  watching: false,
  unwatch: null as null | (() => void),
  sortMode: 'name_asc' as 'name_asc' | 'name_desc' | 'mtime_asc' | 'mtime_desc',
  currentRoot: null as string | null,
  // ASP：后缀展示配置与 allow-set 缓存（仅在 refresh/render 时更新）
  additionalSuffixMeta: null as Record<string, FileTreeAdditionalSuffixMeta> | null,
  additionalSuffixAllow: null as Set<string> | null,
}

function normalizeSuffixKey(raw: string): string {
  try {
    let ext = String(raw || '').trim().toLowerCase()
    if (ext.startsWith('.')) ext = ext.slice(1)
    ext = ext.replace(/\s+/g, '').replace(/[^a-z0-9+_-]/g, '')
    return ext
  } catch {
    return ''
  }
}

async function updateAdditionalSuffixCache(): Promise<void> {
  const meta: Record<string, FileTreeAdditionalSuffixMeta> = {}
  try {
    const fn =
      state.opts?.getAdditionalSuffixMeta ||
      ((window as any).__flymdGetAdditionalSuffixMeta as any)
    const raw = typeof fn === 'function' ? await fn() : null
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw as any)) {
        const ext = normalizeSuffixKey(k)
        if (!ext) continue
        const item = (v && typeof v === 'object') ? (v as any) : {}
        const show =
          typeof item.show === 'boolean' ? item.show : true
        const icon: 'file' | 'pdf' | 'word' =
          item.icon === 'pdf' ? 'pdf' : item.icon === 'word' ? 'word' : 'file'
        meta[ext] = { show, icon }
      }
    }
  } catch {}

  const allow = new Set(['md', 'markdown', 'txt', 'pdf'])
  for (const [ext, item] of Object.entries(meta)) {
    if (item && item.show === false) continue
    allow.add(ext)
  }

  state.additionalSuffixMeta = meta
  state.additionalSuffixAllow = allow
}

async function ensureAdditionalSuffixCache(): Promise<void> {
  if (state.additionalSuffixMeta && state.additionalSuffixAllow) return
  await updateAdditionalSuffixCache()
}

// 文件监听回调可能非常频繁（尤其是 Linux/inotify），必须做去抖与串行化刷新
let _watchRefreshTimer: number | null = null
let _watchRefreshRunning = false
let _watchRefreshPending = false
// 监听刷新连续失败熔断上限：超过后不再自动重调度，等下一个 watch 事件或手动刷新
const WATCH_REFRESH_MAX_FAIL_STREAK = 3
// 监听刷新连续失败计数：catch 内借 _watchRefreshPending 重调度时熔断，成功即清零
let _watchRefreshFailStreak = 0
// debounce 合并窗口内的事件路径并集（去重），供 refreshTree 做增量失效（NFR-3）。
// 刷新任务出队时一次性取走并清空；事件路径在窗口内持续累积，跨重调度（_watchRefreshPending）不丢。
let _watchPendingPaths: Set<string> | null = null

// 渲染也可能被多处触发（切库/监听/手动刷新），必须支持“后来的覆盖先来的”，避免中途清空造成闪烁
let _renderJobId = 0
let _renderLoadingTimer: number | null = null
const MAX_DIRECTORY_PROBE_READS = 128

// 树容器可见性/尺寸监听：树在 display:none（默认大纲 tab、嵌入式大纲布局）期间，
// offsetTop/offsetHeight 全为 0，竖线高度量算会把 rail 压成 0；容器获得尺寸（首次显示/
// 切换 tab/大纲布局切换）时需重新量算。ResizeObserver 的回调发生在布局之后，量算可靠。
let _treeLineResizeObserver: ResizeObserver | null = null

function resetWatchRefreshScheduler() {
  try {
    if (_watchRefreshTimer != null) {
      clearTimeout(_watchRefreshTimer)
      _watchRefreshTimer = null
    }
  } catch {}
  _watchRefreshRunning = false
  _watchRefreshPending = false
  _watchRefreshFailStreak = 0
  _watchPendingPaths = null
}

function isRelevantWatchEvent(ev: any): boolean {
  // 只对 create/modify/remove（以及兜底 any）响应；忽略 access，避免“自己读目录/读文件触发自己刷新”的循环
  try {
    const t = ev?.type as any
    if (!t) return true
    if (typeof t === 'object' && t.access) return false
    const paths = Array.isArray(ev?.paths) ? ev.paths.map((p: unknown) => String(p || '')) : []
    // 已排除目录的变化不会影响文件树，不应触发整棵树重扫。
    if (paths.length > 0 && paths.every((path: string) => path.split(/[\\/]+/).some(shouldSkipLibraryDir))) return false
  } catch {}
  // 未知事件类型：宁可刷新一次，也不要悄悄不同步。
  return true
}

function scheduleRefreshTreeFromWatch(paths?: string[] | null) {
  try {
    if (paths && paths.length) {
      if (!_watchPendingPaths) _watchPendingPaths = new Set()
      for (const p of paths) {
        if (typeof p === 'string' && p) _watchPendingPaths.add(p)
      }
    }
    if (_watchRefreshTimer != null) clearTimeout(_watchRefreshTimer)
    _watchRefreshTimer = window.setTimeout(async () => {
      _watchRefreshTimer = null
      if (_watchRefreshRunning) {
        _watchRefreshPending = true
        return
      }
      _watchRefreshRunning = true
      // pending 在 try 外取走并清空：refreshTree 抛错时能把路径并集放回，避免这批
      // 路径的失效彻底丢失（此前实现中 catch 会静默吞掉并集）
      const pending = _watchPendingPaths ? Array.from(_watchPendingPaths) : null
      _watchPendingPaths = null
      try {
        await refreshTree(pending)
        _watchRefreshFailStreak = 0
      } catch {
        // 刷新失败：路径并集放回（与后续新事件合并），标脏强制下次全清全扫兜底，
        // 并借 _watchRefreshPending 重调度一次；连续失败熔断（≤3 次）防止持久故障下
        // 每 250ms 空转重试，此后等下一个 watch 事件或手动刷新（dirty 已置位）
        if (pending && pending.length) {
          if (!_watchPendingPaths) _watchPendingPaths = new Set()
          for (const p of pending) _watchPendingPaths.add(p)
        }
        _dirDocPresenceScanDirty = true
        _watchRefreshFailStreak++
        if (_watchRefreshFailStreak <= WATCH_REFRESH_MAX_FAIL_STREAK) _watchRefreshPending = true
      } finally {
        _watchRefreshRunning = false
        if (_watchRefreshPending) {
          _watchRefreshPending = false
          scheduleRefreshTreeFromWatch()
        }
      }
    }, 250)
  } catch {}
}

const EXPANDED_KEY_PREFIX = 'flymd:libExpanded:'
function expandedStorageKey(root: string) {
  return `${EXPANDED_KEY_PREFIX}${root}`
}

function restoreExpandedState(root: string | null) {
  state.expanded = new Set<string>()
  if (!root) return
  let restored = false
  try {
    const raw = localStorage.getItem(expandedStorageKey(root))
    if (raw) {
      const arr = JSON.parse(raw)
      if (Array.isArray(arr)) {
        restored = true
        for (const item of arr) {
          if (typeof item === 'string') state.expanded.add(item)
        }
      }
    }
  } catch {}
  if (!restored) state.expanded.add(root)
}

function persistExpandedState() {
  try {
    const root = state.currentRoot
    if (!root) return
    const arr = Array.from(state.expanded)
    localStorage.setItem(expandedStorageKey(root), JSON.stringify(arr))
  } catch {}
}

function setExpandedState(path: string, expanded: boolean) {
  state.expanded[expanded ? 'add' : 'delete'](path)
  persistExpandedState()
}

// 目录递归包含受支持文档的缓存
const hasDocCache = new Map<string, boolean>()
const hasDocPending = new Map<string, Promise<boolean>>()

// 文件夹自定义排序映射：父目录 -> 子目录路径 -> 顺序索引（仅作用于文件夹）
// 按库隔离：有库根（持久化库或临时库）时读写库内 .flymd/config.json 的 folderOrder 字段；
// 无库回落全局 localStorage 的 flymd:folderOrder（保持旧行为）。
// 内存中的 folderOrder 保持同步读取（排序比较器是同步的），加载/切换时异步刷新。
const folderOrder: Record<string, Record<string, number>> = {}
const FOLDER_ORDER_KEY = 'flymd:folderOrder'
let _folderOrderMarker: string | null = null

function applyFolderOrderMap(obj: any) {
  try {
    for (const k of Object.keys(folderOrder)) delete folderOrder[k]
    if (!obj || typeof obj !== 'object') return
    for (const [parent, children] of Object.entries(obj)) {
      if (!children || typeof children !== 'object') continue
      const m: Record<string, number> = {}
      for (const [child, ord] of Object.entries(children as any)) {
        const n = Number(ord)
        if (Number.isFinite(n)) m[child] = n
      }
      folderOrder[parent] = m
    }
  } catch {}
}

function readGlobalFolderOrder(): Record<string, Record<string, number>> {
  try {
    const raw = localStorage.getItem(FOLDER_ORDER_KEY)
    if (!raw) return {}
    const obj = JSON.parse(raw)
    return (obj && typeof obj === 'object') ? obj : {}
  } catch {
    return {}
  }
}

async function loadFolderOrder() {
  const scope = getLibraryScope()
  _folderOrderMarker = scope.root ? scope.root : ''
  if (scope.root) {
    const root = scope.root
    try {
      const cfg = await readLibraryConfig()
      if (cfg) {
        if (cfg.folderOrder && typeof cfg.folderOrder === 'object') {
          // 库内存相对路径，加载时解析回绝对（兼容旧版绝对路径数据）
          const resolved: Record<string, Record<string, number>> = {}
          for (const [parent, children] of Object.entries(cfg.folderOrder)) {
            if (!children || typeof children !== 'object') continue
            const absParent = resolveStoredLibraryPath(root, parent)
            const m: Record<string, number> = {}
            for (const [child, ord] of Object.entries(children as any)) {
              const n = Number(ord)
              if (Number.isFinite(n)) m[resolveStoredLibraryPath(root, child)] = n
            }
            resolved[absParent] = m
          }
          applyFolderOrderMap(resolved)
          return
        }
        // 播种：全局 localStorage 中属于本库的条目（存相对）
        const globalMap = readGlobalFolderOrder()
        const seeded: Record<string, Record<string, number>> = {}
        for (const [parent, children] of Object.entries(globalMap)) {
          const relParent = toLibraryRelativePath(root, parent)
          if (relParent == null) continue
          const m: Record<string, number> = {}
          for (const [child, ord] of Object.entries(children as any)) {
            const relChild = toLibraryRelativePath(root, child)
            const n = Number(ord)
            if (relChild != null && Number.isFinite(n)) m[relChild] = n
          }
          seeded[relParent] = m
        }
        // 内存中用绝对路径
        const seededAbs: Record<string, Record<string, number>> = {}
        for (const [parent, children] of Object.entries(seeded)) {
          const m: Record<string, number> = {}
          for (const [child, ord] of Object.entries(children)) {
            m[resolveLibraryPath(root, child)] = ord
          }
          seededAbs[resolveLibraryPath(root, parent)] = m
        }
        applyFolderOrderMap(seededAbs)
        if (Object.keys(seeded).length > 0) {
          try { await writeLibraryConfig({ folderOrder: seeded }) } catch {}
        }
        return
      }
    } catch {}
  }
  applyFolderOrderMap(readGlobalFolderOrder())
}

// 库切换后异步重载排序映射（刷新树前调用，幂等）
async function ensureFolderOrderLoaded() {
  const scope = getLibraryScope()
  const marker = scope.root ? scope.root : ''
  if (_folderOrderMarker === marker) return
  await loadFolderOrder()
}

function saveFolderOrder() {
  const scope = getLibraryScope()
  if (scope.root) {
    const root = scope.root
    // 入库前转相对路径（跨机器兼容），库外条目丢弃
    const rel: Record<string, Record<string, number>> = {}
    for (const [parent, children] of Object.entries(folderOrder)) {
      const relParent = toLibraryRelativePath(root, parent)
      if (relParent == null) continue
      const m: Record<string, number> = {}
      for (const [child, ord] of Object.entries(children)) {
        const relChild = toLibraryRelativePath(root, child)
        if (relChild != null) m[relChild] = ord
      }
      rel[relParent] = m
    }
    try { void writeLibraryConfig({ folderOrder: rel }) } catch {}
    return
  }
  try {
    localStorage.setItem(FOLDER_ORDER_KEY, JSON.stringify(folderOrder))
  } catch {}
}

// 获取某父目录下单个子目录的手动顺序索引（未设置时返回 Infinity）
function getFolderOrder(parent: string, child: string): number {
  const m = folderOrder[parent]
  if (!m) return Number.POSITIVE_INFINITY
  const n = m[child]
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY
}

// 更新某父目录下的文件夹顺序（传入当前的子目录路径数组，按该数组顺序重建索引）
function setFolderOrderForParent(parent: string, children: string[]) {
  const m: Record<string, number> = {}
  let idx = 0
  for (const p of children) {
    m[p] = idx++
  }
  folderOrder[parent] = m
  saveFolderOrder()
}

// 清空某个父目录下的自定义排序
export function clearFolderOrderForParent(parent: string) {
  try {
    if (folderOrder[parent]) delete folderOrder[parent]
    saveFolderOrder()
  } catch {}
}

function sep(p: string): string { return p.includes('\\') ? '\\' : '/' }
function norm(p: string): string { return p.replace(/[\\/]+/g, sep(p)) }
function join(a: string, b: string): string { const s = sep(a); return (a.endsWith(s) ? a : a + s) + b }
function base(p: string): string { return p.split(/[\\/]+/).slice(0, -1).join(sep(p)) }
function nameOf(p: string): string { const n = p.split(/[\\/]+/).pop() || p; return n }
function isInside(root: string, p: string): boolean { return isPathInside(root, p) }
function shouldSkipLibraryDir(p: string): boolean {
  const n = nameOf(p).trim().toLowerCase()
  return n === 'ebwebview'
    || n === 'node_modules'
    || n === '.git'
    || n === '.hg'
    || n === '.svn'
    || n === 'target'
    || n === 'dist'
    || n === 'build'
    || n === '.next'
    || n === '.vite'
    || n === 'code cache'
    || n === 'gpucache'
    || n === 'service worker'
}

// 暴露给单元测试使用(不改变内部调用,仅为可测性)
export const pathUtils = { sep, norm, join, base, nameOf, isInside }

async function ensureDir(dir: string) { try { await mkdir(dir, { recursive: true } as any) } catch {} }

async function moveFileSafe(src: string, dst: string): Promise<void> {
  try { await rename(src, dst) } catch {
    const data = await readFile(src)
    await ensureDir(base(dst))
    await writeFile(dst, data as any)
    try { await remove(src) } catch {}
  }
}

// 安全新建帮助函数已收敛到 core/libraryFileOps 单一来源（perf 批次 E1，原为本文件的
// 重复实现）；libraryContextMenu 也从 libraryFileOps 直接导入，使本模块可以整体懒加载
import { newFileSafe, newFolderSafe } from './core/libraryFileOps'

function saveSelection(path: string, isDir: boolean, row: HTMLElement) {
  state.selected = path
  state.selectedIsDir = isDir
  try {
    state.container?.querySelectorAll('.lib-node.selected').forEach(el => el.classList.remove('selected'))
  } catch {}
  row.classList.add('selected')
  state.opts?.onStateChange?.()
}

function clearDomSelection() {
  try {
    state.container?.querySelectorAll('.lib-node.selected').forEach(el => el.classList.remove('selected'))
  } catch {}
}

function findNodeByPath(path: string): HTMLElement | null {
  try {
    const root = state.container
    if (!root) return null
    const nodes = Array.from(root.querySelectorAll('.lib-node')) as HTMLElement[]
    for (const el of nodes) {
      if ((el as any)?.dataset?.path === path) return el
    }
  } catch {}
  return null
}

async function ensureDirExpanded(root: string, dirPath: string): Promise<void> {
  const row = findNodeByPath(dirPath)
  if (!row) return
  const kids = row.nextElementSibling as HTMLElement | null
  if (!kids || !kids.classList.contains('lib-children')) return

  // 展开目录：与点击行为一致（写入 expanded 状态 + 构建子节点）
  const alreadyExpanded = state.expanded.has(dirPath)
  if (!alreadyExpanded) setExpandedState(dirPath, true)
  try { row.classList.add('expanded') } catch {}
  try { kids.style.display = '' } catch {}
  if (kids.childElementCount === 0) {
    // 该目录的子层 = 父行 depth + 1
    const parentLevel = Number((row as any).dataset?.depth ?? 0)
    await buildDir(root, dirPath, kids, parentLevel + 1)
  }
  // 切换文件夹图标为展开状态
  const oldIcon = row.querySelector('.lib-ico-folder')
  if (oldIcon) {
    const newIcon = makeFolderIcon(dirPath, false, true) as unknown as SVGElement
    oldIcon.replaceWith(newIcon)
  }
  requestAnimationFrame(updateAllTreeLines)
}

function normToSep(p: string, s: string): string {
  return String(p || '').replace(/[\\/]+/g, s)
}

function buildDirChain(root: string, targetDir: string): string[] {
  const s = sep(root)
  const r = normToSep(root, s)
  const t = normToSep(targetDir, s)
  const baseRoot = r.endsWith(s) ? r : r + s
  if (!t.toLowerCase().startsWith(baseRoot.toLowerCase())) return [r]
  const rel = t.slice(baseRoot.length)
  const parts = rel.split(s).filter(Boolean)
  const out: string[] = [r]
  let cur = r
  for (const part of parts) {
    cur = cur + s + part
    out.push(cur)
  }
  return out
}

// revealAndSelect 调用序号：启动批量打开/快速切换时会有多个 reveal 并发，
// 每个调用内部有目录展开 await，早发起的调用可能晚完成并用旧路径覆盖新高亮
// （激活文档与高亮文件不匹配的根因）。用单调序号让过期调用在写状态前退出。
let _revealSeq = 0

async function revealAndSelect(path: string | null): Promise<void> {
  const seq = ++_revealSeq
  const isStale = () => seq !== _revealSeq
  // 任何情况下都先清掉旧高亮，避免“假选中”
  clearDomSelection()

  const root = await state.opts?.getRoot?.()
  if (isStale()) return
  if (!root || !state.container) {
    state.selected = null
    state.selectedIsDir = false
    state.opts?.onStateChange?.()
    return
  }

  const p = (typeof path === 'string' && path.trim()) ? path : null
  if (!p) {
    state.selected = null
    state.selectedIsDir = false
    state.opts?.onStateChange?.()
    return
  }

  // 只同步库目录内的文件；外部文件不应在库侧栏里“乱指”
  if (!isInside(root, p)) {
    state.selected = null
    state.selectedIsDir = false
    state.opts?.onStateChange?.()
    return
  }

  // 先记录选中目标（用于后续刷新/重建时恢复）
  state.selected = p
  state.selectedIsDir = false

  // 逐级展开到目标父目录，确保目标行存在
  try {
    const chain = buildDirChain(root, base(p))
    for (const dir of chain) {
      await ensureDirExpanded(root, dir)
      if (isStale()) return
    }
  } catch {}

  // 尝试命中并选中（若仍找不到，至少不会残留旧高亮）
  if (isStale()) return
  const hit = findNodeByPath(p)
  if (hit) {
    try {
      saveSelection(p, false, hit)
      scrollRowToTopIfNeeded(hit)
    } catch {}
  } else {
    state.opts?.onStateChange?.()
  }
}

// 激活行滚动定位：
// 1) 完全可见且不处于可见区底部 30% 时不滚动（避免每次切换都跳动）；
// 2) 部分可见（含被吸顶头部遮挡）或位于底部 30% 区域时，滚动到可见区顶部。
// 注意 .library 内有吸顶的 .lib-header（library.css，position: sticky），
// scrollIntoView(block:'start') 会把行藏到头部下方（看起来像滚出了文件树顶部），
// 因此直接按头部下边缘手算 scrollTop，且只动 .library 容器，不连带滚动外层祖先。
// （树内容不足一屏或目标已是最末几行时 scrollTop 会触顶钳制，属正常。）
function scrollRowToTopIfNeeded(row: HTMLElement): void {
  try {
    const scroller = row.closest('.library') as HTMLElement | null
    if (!scroller) { try { row.scrollIntoView({ block: 'nearest' }) } catch {}; return }
    const r = row.getBoundingClientRect()
    const s = scroller.getBoundingClientRect()
    const header = scroller.querySelector('.lib-header') as HTMLElement | null
    const headerH = header ? header.getBoundingClientRect().height : 0
    const visibleTop = s.top + headerH
    const visibleH = Math.max(0, s.bottom - visibleTop)
    // 底部 30% 区域的上边界：行的下边缘越过它就需要上移
    const bottomZoneTop = s.bottom - visibleH * 0.3
    if (r.top >= visibleTop && r.bottom <= bottomZoneTop) return
    // 目标：行的顶部对齐到吸顶头部下边缘，留 8px 间距
    scroller.scrollTop += r.top - visibleTop - 8
  } catch {}
}

function toMtimeMs(meta: any): number {
  try {
    const cands = [
      meta?.modifiedAt,
      meta?.modifiedTime,
      meta?.mtimeMs,
      meta?.mtime,
      meta?.modificationTime,
      meta?.st_mtime_ms,
      meta?.st_mtime,
      meta?.changedAt,
      meta?.ctimeMs,
      meta?.ctime,
    ]
    for (const v of cands) {
      if (v == null) continue
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) return n
      if (typeof v === 'string') {
        const t = Date.parse(v)
        if (Number.isFinite(t)) return t
      }
      try { if (v instanceof Date) { const t = (v as Date).getTime(); if (Number.isFinite(t)) return t } } catch {}
    }
  } catch {}
  return 0
}

async function listDir(root: string, dir: string): Promise<{ name: string; path: string; isDir: boolean }[]> {
  const items: { name: string; path: string; isDir: boolean; mtime?: number; ext?: string }[] = []
  let ents: any[] = []
  try { ents = await readDir(dir, { recursive: false } as any) as any[] } catch { ents = [] }
  const dirs: { name: string; path: string; isDir: boolean; mtime?: number }[] = []
  const probeBudget = { remaining: MAX_DIRECTORY_PROBE_READS }
  // 仅展示指定后缀的文档（内置 + ASP 扩展）
  await ensureAdditionalSuffixCache()
  const allow = state.additionalSuffixAllow || new Set(['md', 'markdown', 'txt', 'pdf'])
  for (const it of ents) {
    const needMtime = (state.sortMode === 'mtime_asc' || state.sortMode === 'mtime_desc')
    const p: string = typeof it?.path === 'string' ? it.path : join(dir, it?.name || '')
    let isDir = !!(it as any)?.isDirectory
    let st: any = null
    if ((it as any)?.isDirectory === undefined) {
      try { st = await stat(p) as any; isDir = !!st?.isDirectory } catch { isDir = false }
    }
    if (!st && needMtime) {
      try { st = await stat(p) as any } catch {}
    }
    if (isDir) {
      if (shouldSkipLibraryDir(p)) continue
      // 仅保留“包含受支持文档(递归)”的目录
      if (await dirHasSupportedDocRecursive(p, allow, 20, probeBudget)) {
        dirs.push({ name: nameOf(p), path: p, isDir: true, mtime: needMtime ? toMtimeMs(st) : undefined })
      }
    } else {
      const nm = nameOf(p)
      const ext = (nm.split('.').pop() || '').toLowerCase()
      if (allow.has(ext)) {
        items.push({ name: nm, path: p, isDir: false, mtime: needMtime ? toMtimeMs(st) : undefined, ext })
      }
    }
  }
  const isPdf = (e: any) => (e.ext || '').toLowerCase() === 'pdf'
  const pdfGrouped = (base: (a: any, b: any) => number) => (a: any, b: any) => {
    const ap = isPdf(a)
    const bp = isPdf(b)
    // pdf 永远成组：非 pdf 在前，pdf 在后
    if (ap && !bp) return 1
    if (!ap && bp) return -1
    return base(a, b)
  }

  const byNameAsc = (a: any, b: any) => a.name.localeCompare(b.name)
  const byNameDesc = (a: any, b: any) => -a.name.localeCompare(b.name)
  const byMtimeAsc = (a: any, b: any) => ((a.mtime ?? 0) - (b.mtime ?? 0)) || a.name.localeCompare(b.name)
  const byMtimeDesc = (a: any, b: any) => ((b.mtime ?? 0) - (a.mtime ?? 0)) || a.name.localeCompare(b.name)

  // 目录排序：手动顺序 + 原有规则
  const dirManualFirst = (cmp: (a: any, b: any) => number) => (a: any, b: any) => {
    const oa = getFolderOrder(dir, a.path)
    const ob = getFolderOrder(dir, b.path)
    const da = Number.isFinite(oa)
    const db = Number.isFinite(ob)
    if (da && !db) return -1
    if (!da && db) return 1
    if (da && db && oa !== ob) return oa - ob
    return cmp(a, b)
  }

  if (state.sortMode === 'name_asc') { dirs.sort(dirManualFirst(byNameAsc)); items.sort(pdfGrouped(byNameAsc)) }
  else if (state.sortMode === 'name_desc') { dirs.sort(dirManualFirst(byNameDesc)); items.sort(pdfGrouped(byNameDesc)) }
  else if (state.sortMode === 'mtime_asc') { dirs.sort(dirManualFirst(byMtimeAsc)); items.sort(pdfGrouped(byMtimeAsc)) }
  else if (state.sortMode === 'mtime_desc') { dirs.sort(dirManualFirst(byMtimeDesc)); items.sort(pdfGrouped(byMtimeDesc)) }
  else { dirs.sort(dirManualFirst(byNameAsc)); items.sort(pdfGrouped(byNameAsc)) }
  return [...dirs, ...items]
}

// 递归判断目录是否包含受支持文档（带缓存）
// 原生整树预扫描结果缓存（key：正斜杠归一化路径）：refreshTree 时由
// scan_dirs_doc_presence 一次性填充，避免逐目录递归 readDir 造成数千次 IPC
// 缓存不变性：key 格式统一为 normDirKey(dir)；任何对目录树的修改（创建/删除/重命名）
// 都通过 refresh/refreshTree 触发 invalidateDirDocPresenceScan 全量清理；
// 后续若有精细化增量更新，可按前缀清理（见 invalidateDirDocPresenceScan）。
//
// 缓存语义（关键 invariant）：
// - **只写入 true**：从未写入 false。`_dirDocPresenceScan.has(key)` 返回 false 表示"未扫描 / 未命中"，
//   绝不等价于"无文档"。消费方必须把"缓存命中"当作 hint，把"缓存缺失"当作 unknown → 走懒检查。
// - **命令返回 Err / 空数组 / 截断时，缓存保持为空**：UI 此时应渲染"未扫描"或走懒检查，**绝不渲染"无文档"**。
//   （dirHasSupportedDocRecursive 在 L753 的 _dirDocPresenceScan.has(key) 失败后会自动 fallback 到 readDir 递归。）
// - **失效必须赢得竞态**：invalidateDirDocPresenceScan 自增 epoch，让任何在途扫描结果作废，
//   防止"扫描在 T0 启动 → 用户在 T1 删除某目录文档触发 invalidate → T2 扫描完成用陈旧快照回填"复活已失效条目。
const _dirDocPresenceScan = new Map<string, boolean>()

// 预扫描 epoch：每次 prefetch 或 invalidate 自增；返回时若已被新轮覆盖则丢弃旧结果（防陈旧）。
let _dirDocPresenceScanEpoch = 0

// 后台预取失败标脏（FR-3 兜底）：为 true 时下一次 refreshTree 强制走全清 + root 全扫，
// 全扫完成后由 refreshTree/refresh 消费复位。
let _dirDocPresenceScanDirty = false

// 过期前缀扫描的重排队集合：前缀模式下晚到的失效（epoch 竞态）会作废在途前缀扫描，
// 其失效区域不在新一轮的扫描范围内 → 重排队，由下一次增量预取捎带补扫（FR-3 最终一致）。
// full-scan 分支消费时清空（全扫覆盖一切）；预取失败走脏标记兜底，无需排队。
let _dirDocPresencePendingPrefixes: string[] | null = null

// 同一脏期内延迟单次全扫重试只排一次；脏标记被成功全扫消费时一并复位
let _dirDocPresenceRetryScheduled = false

// 后台预取失败后的单次全扫重试延迟（B3）
const DIR_DOC_PRESENCE_RETRY_MS = 2000

// 路径 key 归一与段级前缀匹配：抽到独立模块便于单测与复用。
import { normDirKey } from './fileTreePathKey'
import { normalizeDocPresenceScanResult } from './core/docPresenceResult'
// watch 增量失效决策（纯函数，便于单测）：路径归一、祖先链前缀、N=64 降级阈值
import {
  resolveDocPresenceRefresh,
  docPresenceHintSetsEqual,
} from './core/docPresenceScan'

// 失效入口：不传 / 空数组 → 全量清；传单个前缀（向后兼容）或前缀数组 → 仅清匹配前缀
// （段级对齐匹配防误命中兄弟目录，normDirKey 归一大小写）。
// 即便当前没有在途扫描，自增 epoch 也是无副作用的（下次 prefetch 会用更大的 epoch 重新开始）。
function invalidateDirDocPresenceScan(prefix?: string | string[]): void {
  // 关键：让任何在途扫描结果作废——失效必须赢得竞态，防止"扫描完成用陈旧快照复活已失效条目"。
  _dirDocPresenceScanEpoch++
  if (!prefix) {
    _dirDocPresenceScan.clear()
    return
  }
  const prefixes = (Array.isArray(prefix) ? prefix : [prefix])
    .map((p) => normDirKey(p))
    .filter((k) => !!k)
  if (prefixes.length === 0) return
  // 祖先链匹配：对每个缓存 key 向上逐段查前缀集，O(keys×深度)；
  // 避免 O(keys×prefixes) 双重循环（N=64 上限下前缀可能达数百）。段级对齐匹配防误命中兄弟目录。
  const prefixSet = new Set(prefixes)
  for (const k of Array.from(_dirDocPresenceScan.keys())) {
    if (prefixSet.has(k)) { _dirDocPresenceScan.delete(k); continue }
    let idx = k.lastIndexOf('/')
    while (idx > 0) {
      const parent = k.slice(0, idx)
      if (prefixSet.has(parent)) { _dirDocPresenceScan.delete(k); break }
      idx = parent.lastIndexOf('/')
    }
  }
}

async function prefetchDirDocPresence(
  root: string,
  baseline?: ReadonlyMap<string, boolean>,
  prefixes?: string[] | null,
): Promise<boolean> {
  if (typeof invoke !== 'function') return false
  // 扫描后缀恒为 内置默认 ∪ ASP 允许集：additionalSuffixAllow 填充后本身已含默认值,
  // 但缓存未填充/被清空(root 切换、refresh 早退)时不得把内置后缀从 Rust 扫描中丢掉
  const allow = new Set(['md', 'markdown', 'txt', 'pdf'])
  if (state.additionalSuffixAllow) for (const e of state.additionalSuffixAllow) allow.add(e)
  // 自增 epoch：本轮异步返回时若已被新轮覆盖，直接放弃旧结果
  const myEpoch = ++_dirDocPresenceScanEpoch
  const t0 = Date.now()
  // Rust 端（scan_dirs_doc_presence）只返回"含受支持文档"的目录列表；
  // 未在列表中的目录视为"无文档"，避免返回全量 HashMap 造成的 IPC 体积浪费。
  // 传入 prefixes（增量路径）时 Rust 只扫描前缀子树；不传则 root 整树扫描（现状语义）。
  const prefixMode = !!(prefixes && prefixes.length)
  const raw = await invoke<unknown>('scan_dirs_doc_presence', {
    root,
    exts: Array.from(allow),
    maxDepth: 20,
    ...(prefixMode ? { prefixes } : {}),
  })
  const scan = normalizeDocPresenceScanResult(raw)
  const arr = scan.dirs
  // 新一轮 prefetch/invalidate 已发起，旧结果丢弃。full-scan 模式新轮必覆盖旧轮；
  // 前缀模式新轮只覆盖自己的前缀 → 本前缀集重排队，由下一次增量预取捎带（FR-3）。
  if (myEpoch !== _dirDocPresenceScanEpoch) {
    if (prefixMode) {
      _dirDocPresencePendingPrefixes = Array.from(
        new Set([...(_dirDocPresencePendingPrefixes || []), ...(prefixes || [])]),
      )
    }
    return false
  }
  if (prefixMode) {
    // 合并（不 clear）：失效侧已删被影响 key，本次只回填"仍含文档"的目录；
    // 缓存不变量"只写 true"保持——被删文档的目录不会被重新写入
    for (const dir of arr || []) {
      _dirDocPresenceScan.set(normDirKey(dir), true)
    }
  } else {
    _dirDocPresenceScan.clear()
    for (const dir of arr || []) {
      _dirDocPresenceScan.set(normDirKey(dir), true)
    }
  }
  // 截断/遍历错误：结果只是正例子集（缓存缺失会回退懒检查），但需要在日志里可见。
  if (scan.truncated || scan.errors > 0) {
    try {
      const { logWarn } = await import('./core/logger')
      logWarn('[扫描] 目录文档预扫描结果不完整', {
        root,
        截断: scan.truncated,
        遍历错误: scan.errors,
        已访问: scan.visited,
        返回目录: arr.length,
        增量模式: prefixMode,
      })
    } catch {}
  }
  const cost = Date.now() - t0
  if (cost >= 300) {
    try {
      const { logInfo } = await import('./core/logger')
      logInfo('[启动耗时] 目录文档预扫描', { 耗时ms: cost, 目录数: _dirDocPresenceScan.size })
    } catch {}
  }
  // 有基线（增量路径调用方在失效前留的快照）→ 比对 hint 集合是否变化，
  // 供后台预取完成后判断是否需要二次刷新（FR-3 最终一致）；无基线（渲染前全扫）→ true
  if (!baseline) return true
  return !docPresenceHintSetsEqual(baseline, _dirDocPresenceScan)
}

async function dirHasSupportedDocRecursive(
  dir: string,
  allow: Set<string>,
  depth = 20,
  budget = { remaining: MAX_DIRECTORY_PROBE_READS },
): Promise<boolean> {
  try {
    if (shouldSkipLibraryDir(dir)) { hasDocCache.set(dir, false); return false }
    if (hasDocCache.has(dir)) return hasDocCache.get(dir) as boolean
    // 优先命中原生整树预扫描结果（key 为正斜杠归一化路径）
    try {
      const key = normDirKey(dir)
      if (_dirDocPresenceScan.has(key)) {
        const v = _dirDocPresenceScan.get(key) as boolean
        hasDocCache.set(dir, v)
        return v
      }
    } catch {}
    if (hasDocPending.has(dir)) return await (hasDocPending.get(dir) as Promise<boolean>)

    const p = (async (): Promise<boolean> => {
      if (depth <= 0) { hasDocCache.set(dir, false); return false }
      // 预算耗尽时保留目录，避免为隐藏空目录而扫描整棵大树。
      if (budget.remaining <= 0) return true
      budget.remaining--
      let entries: any[] = []
      try { entries = await readDir(dir, { recursive: false } as any) as any[] } catch { entries = [] }
      // 先扫描本层文件
      for (const it of (entries || [])) {
        const full: string = typeof it?.path === 'string' ? it.path : join(dir, it?.name || '')
        let isDir = false
         if ((it as any)?.isDirectory !== undefined) { isDir = !!(it as any)?.isDirectory } else { try { isDir = !!(await stat(full) as any)?.isDirectory } catch { isDir = false } }
        if (!isDir) {
          const nm = nameOf(full)
          const ext = (nm.split('.').pop() || '').toLowerCase()
          if (allow.has(ext)) { hasDocCache.set(dir, true); return true }
        }
      }
      // 再递归子目录
      for (const it of (entries || [])) {
        const full: string = typeof it?.path === 'string' ? it.path : join(dir, it?.name || '')
        let isDir = false
         if ((it as any)?.isDirectory !== undefined) { isDir = !!(it as any)?.isDirectory } else { try { isDir = !!(await stat(full) as any)?.isDirectory } catch { isDir = false } }
        if (isDir) {
          const ok = await dirHasSupportedDocRecursive(full, allow, depth - 1, budget)
          if (ok) { hasDocCache.set(dir, true); return true }
        }
      }
      hasDocCache.set(dir, false)
      return false
    })()
    hasDocPending.set(dir, p)
    const r = await p
    hasDocPending.delete(dir)
    return r
  } catch { return false }
}

// 闭合文件夹图标（收起状态）
function makeFolderSvg(): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.classList.add('lib-ico', 'lib-ico-svg', 'lib-ico-folder')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z')
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '2')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

// 开口文件夹图标（展开状态）——Lucide folder-open 形状：前盖向右下翻开、后背板在上方
// 与闭合态轮廓本身就不同，叠加 .lib-ico-folder-open 的强调色样式后双重提示
function makeFolderOpenSvg(): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.classList.add('lib-ico', 'lib-ico-svg', 'lib-ico-folder-open')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  // Lucide folder-open（v0.x）：从前盖左上点开始，沿外轮廓回到后背板右侧
  path.setAttribute('d', 'M6 14l1.45-2.9A2 2 0 0 1 9.24 12H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2')
  path.setAttribute('fill', 'currentColor')
  path.setAttribute('fill-opacity', '0.22')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '2')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

// 房子/Home 图标（用于顶级库）
function makeLibrarySvg(): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.classList.add('lib-ico', 'lib-ico-svg', 'lib-ico-library')
  // Lucide home 图标
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9z')
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '2')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  // 门
  const door = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  door.setAttribute('d', 'M9 22V12h6v10')
  door.setAttribute('fill', 'none')
  door.setAttribute('stroke', 'currentColor')
  door.setAttribute('stroke-width', '2')
  door.setAttribute('stroke-linecap', 'round')
  door.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(door)
  return svg
}

// VS Code 风格 SVG 图标：普通文件（文档带折角）
function makeFileSvg(): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.classList.add('lib-ico', 'lib-ico-svg', 'lib-ico-file')
  // 文档形状：带右上角折角
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M3 1.5h6.5l3 3v10h-9.5v-13z M9.5 1.5v3h3')
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

// Markdown 图标：与标签栏的 M 图标保持同一语义
function makeMarkdownSvg(): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '20')
  svg.setAttribute('height', '16')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.classList.add('lib-ico', 'lib-ico-svg', 'lib-ico-markdown')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M20.56 18H3.44C2.65 18 2 17.37 2 16.59V7.41C2 6.63 2.65 6 3.44 6h17.12c.79 0 1.44.63 1.44 1.41v9.18c0 .78-.65 1.41-1.44 1.41zM6.81 15.19v-3.66l1.92 2.35 1.92-2.35v3.66h1.93V8.81h-1.93l-1.92 2.35-1.92-2.35H4.89v6.38h1.92zM19.69 12h-1.92V8.81h-1.92V12h-1.93l2.89 3.28L19.69 12z')
  path.setAttribute('fill', 'currentColor')
  path.setAttribute('stroke', 'none')
  svg.appendChild(path)
  return svg
}

// PDF 图标：与 Markdown 的 M 图标一样，直接显示文件类型
function makePdfSvg(): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 32 24')
  svg.setAttribute('width', '20')
  svg.setAttribute('height', '16')
  svg.classList.add('lib-ico', 'lib-ico-svg', 'lib-ico-pdf')
  const badge = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
  badge.setAttribute('x', '1.5')
  badge.setAttribute('y', '5')
  badge.setAttribute('width', '29')
  badge.setAttribute('height', '14')
  badge.setAttribute('rx', '1.8')
  badge.setAttribute('fill', 'currentColor')
  badge.classList.add('pdf-badge')
  svg.appendChild(badge)
  const text = document.createElementNS('http://www.w3.org/2000/svg', 'text')
  text.setAttribute('x', '16')
  text.setAttribute('y', '12.4')
  text.setAttribute('font-size', '8.8')
  text.setAttribute('font-weight', '800')
  text.setAttribute('font-family', 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif')
  text.setAttribute('text-anchor', 'middle')
  text.setAttribute('dominant-baseline', 'middle')
  text.setAttribute('textLength', '22')
  text.setAttribute('lengthAdjust', 'spacingAndGlyphs')
  text.classList.add('pdf-text')
  text.textContent = 'PDF'
  svg.appendChild(text)
  return svg
}

// Word 图标：与 PDF 徽标同模式，Word 蓝底 + 反色 "W"
function makeWordSvg(): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 32 24')
  svg.setAttribute('width', '20')
  svg.setAttribute('height', '16')
  svg.classList.add('lib-ico', 'lib-ico-svg', 'lib-ico-word')
  const badge = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
  badge.setAttribute('x', '1.5')
  badge.setAttribute('y', '5')
  badge.setAttribute('width', '29')
  badge.setAttribute('height', '14')
  badge.setAttribute('rx', '1.8')
  badge.setAttribute('fill', 'currentColor')
  badge.classList.add('word-badge')
  svg.appendChild(badge)
  const text = document.createElementNS('http://www.w3.org/2000/svg', 'text')
  text.setAttribute('x', '16')
  text.setAttribute('y', '12.4')
  text.setAttribute('font-size', '9.6')
  text.setAttribute('font-weight', '800')
  text.setAttribute('font-family', 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif')
  text.setAttribute('text-anchor', 'middle')
  text.setAttribute('dominant-baseline', 'middle')
  text.setAttribute('textLength', '12')
  text.setAttribute('lengthAdjust', 'spacingAndGlyphs')
  text.classList.add('word-text')
  text.textContent = 'W'
  svg.appendChild(text)
  return svg
}

// 文件夹图标：顶级库使用书架图标，普通文件夹根据展开状态切换图标
function makeFolderIcon(_path?: string, isRoot?: boolean, expanded?: boolean): HTMLElement {
  if (isRoot) {
    return makeLibrarySvg() as unknown as HTMLElement
  }
  if (expanded) {
    return makeFolderOpenSvg() as unknown as HTMLElement
  }
  return makeFolderSvg() as unknown as HTMLElement
}

// 移除文件后缀名（用于简洁显示）
function stripExt(name: string): string {
  const idx = name.lastIndexOf('.')
  return idx > 0 ? name.slice(0, idx) : name
}

async function buildDir(root: string, dir: string, parent: HTMLElement, level: number = 0) {
  parent.innerHTML = ''
  const entries = await listDir(root, dir)
  const dirEntries = entries.filter(e => e.isDir)
  const fileEntries = entries.filter(e => !e.isDir)

  // 目录行构建时，需要知道同级目录的顺序，用于拖拽排序后重写 folderOrder
  const allDirPaths = dirEntries.map(e => e.path)

  for (const e of [...dirEntries, ...fileEntries]) {
    const row = document.createElement('div')
    row.className = 'lib-node ' + (e.isDir ? 'lib-dir' : 'lib-file');
    (row as any).dataset.path = e.path;
    (row as any).dataset.depth = String(level);  // 行布局备用
    (row as any).dataset.scheme = String((level % 5) + 1)  // 配色 scheme(1-5 循环,scheme 0 = 原配色)
    const label = document.createElement('span')
    label.className = 'lib-name'
    // 文件隐藏后缀名，文件夹保持原名
    label.textContent = e.isDir ? e.name : stripExt(e.name)
    // 鼠标悬浮显示完整文件名（含后缀），避免省略号导致难以辨认
    label.title = e.name
    row.title = e.name

    if (e.isDir) {
      const exp = state.expanded.has(e.path)
      const ico = makeFolderIcon(e.path, false, exp)
      row.appendChild(ico); row.appendChild(label)
      const kids = document.createElement('div')
      kids.className = 'lib-children';
      // kids 不再写 data-scheme — rail 颜色由 CSS 用 :has(> .lib-node[data-scheme=N]) 取第一个子节点 scheme,
      // 视觉上"那一列 rail 属于那一列子级",与 stub(横线)同色连贯
      kids.style.display = 'none'
      parent.appendChild(row)
      parent.appendChild(kids)

      if (exp) { kids.style.display = ''; row.classList.add('expanded'); await buildDir(root, e.path, kids, level + 1) }

      row.addEventListener('click', async (ev) => {
        const was = state.expanded.has(e.path)
        if (ev.detail === 2) return
        saveSelection(e.path, true, row)
        const now = !was
        setExpandedState(e.path, now)
        kids.style.display = now ? '' : 'none'
        row.classList.toggle('expanded', now)
        // 切换文件夹图标
        const oldIcon = row.querySelector('.lib-ico-folder, .lib-ico-folder-open')
        if (oldIcon) {
          const newIcon = makeFolderIcon(e.path, false, now) as unknown as SVGElement
          oldIcon.replaceWith(newIcon)
        }
        if (now) {
          if (kids.childElementCount === 0) {
            await buildDir(root, e.path, kids, level + 1)
          }
        }
        // 展开或收起都会改变本层及所有祖先层的竖线高度，统一重算
        requestAnimationFrame(updateAllTreeLines)
      })

      // 目录同级内部拖拽排序（仅作用于显示顺序，不移动真实文件）
      ;(() => {
        let down = false
        let sx = 0, sy = 0
        let moved = false
        let ghost: HTMLDivElement | null = null
        let hoverRow: HTMLElement | null = null

        const onMouseMove = (ev: MouseEvent) => {
          if (!down) return
          const dx = ev.clientX - sx
          const dy = ev.clientY - sy
          if (!moved && Math.hypot(dx, dy) > 6) {
            moved = true
            ghost = document.createElement('div')
            ghost.className = 'ft-ghost'
            const gico = document.createElement('span')
            gico.className = 'lib-ico lib-ico-folder'
            gico.style.marginRight = '6px'
            gico.style.color = '#fff'
            const glab = document.createElement('span')
            glab.textContent = e.name
            glab.style.fontSize = '12px'
            ghost.appendChild(gico)
            ghost.appendChild(glab)
            ghost.style.position = 'fixed'
            ghost.style.left = ev.clientX + 8 + 'px'
            ghost.style.top = ev.clientY + 8 + 'px'
            ghost.style.padding = '6px 10px'
            ghost.style.background = 'rgba(17,17,17,0.85)'
            ghost.style.color = '#fff'
            ghost.style.borderRadius = '8px'
            ghost.style.boxShadow = '0 4px 12px rgba(0,0,0,0.35)'
            ghost.style.pointerEvents = 'none'
            ghost.style.zIndex = '99999'
            document.body.appendChild(ghost)
            try { document.body.style.userSelect = 'none' } catch {}
          }
          if (moved && ghost) {
            ghost.style.left = ev.clientX + 8 + 'px'
            ghost.style.top = ev.clientY + 8 + 'px'
            const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null
            const rowEl = el?.closest?.('.lib-node.lib-dir') as HTMLElement | null
            if (hoverRow && hoverRow !== rowEl) hoverRow.classList.remove('selected')
            if (rowEl) rowEl.classList.add('selected')
            hoverRow = rowEl
          }
        }

        const cleanup = () => {
          document.removeEventListener('mousemove', onMouseMove)
          document.removeEventListener('mouseup', onMouseUp, true)
          down = false
          moved = false
          if (ghost && ghost.parentElement) ghost.parentElement.removeChild(ghost)
          ghost = null
          if (hoverRow) hoverRow.classList.remove('selected')
          hoverRow = null
          try { document.body.style.userSelect = '' } catch {}
        }

        const onMouseUp = async (ev: MouseEvent) => {
          try {
            if (!moved) return
            ev.preventDefault()
            ev.stopPropagation()
            const target = hoverRow
            if (!target) return
            const targetPath = (target as any).dataset?.path as string | undefined
            if (!targetPath || targetPath === e.path) return
            const before = allDirPaths.slice()
            const srcIdx = before.indexOf(e.path)
            const dstIdx = before.indexOf(targetPath)
            if (srcIdx === -1 || dstIdx === -1) return
            before.splice(srcIdx, 1)
            before.splice(dstIdx, 0, e.path)
            setFolderOrderForParent(dir, before)
            await refresh()
          } finally {
            cleanup()
          }
        }

        row.addEventListener('mousedown', (ev) => {
          if (ev.button !== 0) return
          // Ctrl/Shift 等组合键保留给选择，避免误启动排序拖拽
          if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return
          // 在目录节点上按住左键，启动排序拖拽准备
          down = true
          moved = false
          sx = ev.clientX
          sy = ev.clientY
          document.addEventListener('mousemove', onMouseMove)
          document.addEventListener('mouseup', onMouseUp, true)
        }, true)
      })()

      row.addEventListener('dragover', (ev) => {
        ev.preventDefault()
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move'
        row.classList.add('selected')
        console.log('[拖动] 拖动到文件夹:', e.path)
      })
      // 一些平台需要在 dragenter 同样 preventDefault，才能从“禁止”光标切到可放置
      row.addEventListener('dragenter', (ev) => { try { ev.preventDefault(); if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move'; row.classList.add('selected') } catch {} })
      row.addEventListener('dragleave', () => { row.classList.remove('selected') })
      row.addEventListener('drop', async (ev) => {
        try {
          ev.preventDefault(); row.classList.remove('selected')
          console.log('[拖动] Drop事件触发，目标文件夹:', e.path)
          const src = ev.dataTransfer?.getData('text/plain') || ''
          if (!src) return
          const dst = join(e.path, nameOf(src))
          if (src === dst) return
          if (!isInside(root, src) || !isInside(root, dst)) return alert(t('ft.move.within'))
          let finalDst = dst
          if (await exists(dst)) {
            const choice = await conflictModal(t('ft.exists'), [t('action.overwrite'), t('action.renameAuto'), t('action.cancel')], 1)
            if (choice === 2) return
            if (choice === 1) {
              const nm = nameOf(src)
              const stem = nm.replace(/(\.[^.]+)$/,''); const ext = nm.match(/(\.[^.]+)$/)?.[1] || ''
              let i=1, cand=''
              do { cand = `${stem} ${++i}${ext}` } while (await exists(join(e.path, cand)))
              finalDst = join(e.path, cand)
              await moveFileSafe(src, finalDst)
            } else {
              await moveFileSafe(src, dst)
            }
          } else {
            await moveFileSafe(src, dst)
          }
          try { await state.opts?.onMoved?.(src, finalDst) } catch {}
          await refresh()
          console.log('[拖动] 移动完成:', src, '→', finalDst)
        } catch (err) { console.error('[拖动] 移动失败:', err) }
      })
    } else {
      // 为文件显示 VS Code 风格的黑白 SVG 图标
      const ext = (() => { try { return (e.name.split('.').pop() || '').toLowerCase() } catch { return '' } })()
      let iconEl: HTMLElement
      // 根据扩展名选择图标：PDF 使用专用图标；ASP 可为额外后缀指定 icon=pdf
      const aspIcon = (() => {
        try {
          const meta = state.additionalSuffixMeta || {}
          return meta[ext]?.icon
        } catch {
          return undefined
        }
      })()
      if (ext === 'pdf' || aspIcon === 'pdf') iconEl = makePdfSvg() as unknown as HTMLElement
      else if (aspIcon === 'word') iconEl = makeWordSvg() as unknown as HTMLElement
      else if (ext === 'md' || ext === 'markdown' || ext === 'txt') iconEl = makeMarkdownSvg() as unknown as HTMLElement
      else iconEl = makeFileSvg() as unknown as HTMLElement
      // 让图标与文字都成为可拖拽起点（某些内核仅触发“被按住元素”的拖拽，不会透传到父元素）
      try { iconEl.setAttribute('draggable', 'true') } catch {}
      try { label.setAttribute('draggable', 'true') } catch {}
      // 统一的拖拽启动处理（Edge/WebView2 兼容：设置 dataTransfer 与拖拽影像）
      let nativeDragStarted = false
      const startDrag = (ev: DragEvent) => {
        try {
          ev.stopPropagation()
          const dt = ev.dataTransfer
          if (!dt) return
          nativeDragStarted = true
          // 必须至少写入一种类型的数据，否则某些内核会判定为“无效拖拽”
          dt.setData('text/plain', e.path)
          // 兼容某些解析器：附带 URI 列表
          try {
            const fileUrl = (() => {
              try {
                const p = e.path.replace(/\\/g, '/').replace(/^([A-Za-z]):\//, 'file:///$1:/')
                return p.startsWith('file:///') ? p : ('file:///' + p.replace(/^\//, ''))
              } catch { return '' }
            })()
            if (fileUrl) dt.setData('text/uri-list', fileUrl)
          } catch {}
          // 允许移动/复制（由目标决定 dropEffect）
          dt.effectAllowed = 'copyMove'
          // 提供拖拽影像，避免出现无预览时的“禁止”提示
          try { dt.setDragImage(row, 4, 4) } catch {}
        } catch {}
      }
      row.addEventListener('dragstart', startDrag)
      iconEl.addEventListener('dragstart', startDrag as any)
      label.addEventListener('dragstart', startDrag as any)
      // 自绘拖拽兜底：在某些 WebView2 场景下，原生 DnD 会一直显示禁止图标，
      // 我们在移动阈值触发后启用自绘拖拽，模拟“拖到文件夹释放即可移动”。
      const setupFallbackDrag = (host: HTMLElement) => {
        let down = false, sx = 0, sy = 0, moved = false
        let ghost: HTMLDivElement | null = null
        let hoverEl: HTMLElement | null = null
        let prevRowDraggable: string | null = null
        let prevIconDraggable: string | null = null
        let prevLabelDraggable: string | null = null
        const suppressClick = (ev: MouseEvent) => { if (moved) { ev.stopImmediatePropagation(); ev.preventDefault() } }
        const restoreDraggable = () => {
          try { if (prevRowDraggable !== null) row.setAttribute('draggable', prevRowDraggable); else row.removeAttribute('draggable') } catch {}
          try { if (prevIconDraggable !== null) (iconEl as any).setAttribute('draggable', prevIconDraggable); else (iconEl as any).removeAttribute('draggable') } catch {}
          try { if (prevLabelDraggable !== null) label.setAttribute('draggable', prevLabelDraggable); else label.removeAttribute('draggable') } catch {}
        }
        const onMove = (ev: MouseEvent) => {
          if (!down) return
          // 若原生拖拽已经启动，放弃兜底
          if (nativeDragStarted) { cleanup(); return }
          const dx = ev.clientX - sx, dy = ev.clientY - sy
          if (!moved && Math.hypot(dx, dy) > 6) {
            moved = true
            ghost = document.createElement('div')
            ghost.className = 'ft-ghost'
            // 图标
            const gico = document.createElement('span')
            gico.className = 'lib-ico lib-ico-file'
            gico.style.color = '#fff'
            gico.style.marginRight = '6px'
            // 文本
            const glab = document.createElement('span')
            glab.textContent = e.name
            glab.style.fontSize = '12px'
            // 组合
            ghost.appendChild(gico)
            ghost.appendChild(glab)
            // 位置与通用样式（兜底）
            ghost.style.position = 'fixed'
            ghost.style.left = ev.clientX + 8 + 'px'
            ghost.style.top = ev.clientY + 8 + 'px'
            ghost.style.padding = '6px 10px'
            ghost.style.background = 'rgba(17,17,17,0.85)'
            ghost.style.color = '#fff'
            ghost.style.borderRadius = '8px'
            ghost.style.boxShadow = '0 4px 12px rgba(0,0,0,0.35)'
            ghost.style.pointerEvents = 'none'
            ghost.style.zIndex = '99999'
            document.body.appendChild(ghost)
            try { document.body.style.cursor = 'grabbing' } catch {}
            try { document.body.style.userSelect = 'none' } catch {}
          }
          if (moved && ghost) {
            ghost.style.left = ev.clientX + 8 + 'px'
            ghost.style.top = ev.clientY + 8 + 'px'
            // 命中测试：查找鼠标下的目录节点
            let el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null
            let tgt = el?.closest?.('.lib-node.lib-dir') as HTMLElement | null
            if (hoverEl && hoverEl !== tgt) hoverEl.classList.remove('selected')
            if (tgt) tgt.classList.add('selected')
            hoverEl = tgt
          }
          try { ev.preventDefault() } catch {}
        }
        const finish = async () => {
          try {
            const base = (hoverEl as any)?.dataset?.path as string | undefined
            if (!moved || !base) return
            const root = await state.opts!.getRoot()
            if (!root) return
            const dst = join(base, nameOf(e.path))
            if (e.path === dst) return
            if (!isInside(root, e.path) || !isInside(root, dst)) { alert(t('ft.move.within')); return }
            let finalDst = dst
            if (await exists(dst)) {
              try { if (ghost) ghost.style.display = 'none' } catch {}
              const choice = await conflictModal(t('ft.exists'), [t('action.overwrite'), t('action.renameAuto'), t('action.cancel')], 1)
              if (choice === 2) return
              if (choice === 1) {
                const nm = nameOf(e.path)
                const stem = nm.replace(/(\.[^.]+)$/,''); const ext = nm.match(/(\.[^.]+)$/)?.[1] || ''
                let i=1, cand=''
                do { cand = `${stem} ${++i}${ext}` } while (await exists(join(base, cand)))
                finalDst = join(base, cand)
                await moveFileSafe(e.path, finalDst)
              } else {
                await moveFileSafe(e.path, dst)
              }
            } else {
              await moveFileSafe(e.path, dst)
            }
            try { await state.opts?.onMoved?.(e.path, finalDst) } catch {}
            await refresh()
          } catch (err) { console.error('[拖动] 兜底移动失败:', err) }
        }
        const cleanup = () => {
          document.removeEventListener('mousemove', onMove)
          down = false
          moved = false
          try { if (ghost && ghost.parentElement) ghost.parentElement.removeChild(ghost) } catch {}
          try { document.querySelectorAll('.ft-ghost').forEach((el) => { try { (el as any).parentElement?.removeChild(el) } catch {} }) } catch {}
          try { document.body.style.cursor = '' } catch {}
          try { document.body.style.userSelect = '' } catch {}
          ghost = null
          if (hoverEl) hoverEl.classList.remove('selected')
          hoverEl = null
          try { host.removeEventListener('click', suppressClick, true) } catch {}
          restoreDraggable()
        }
        const onDown = (ev: MouseEvent) => {
          if (ev.button !== 0) return
          // 允许文本选择/点击，不阻止默认；兜底触发依靠移动阈值
          down = true; sx = ev.clientX; sy = ev.clientY; moved = false; nativeDragStarted = false
          try { ev.stopPropagation() } catch {}
          // 暂时禁用原生 DnD，避免阻断 mousemove
          try {
            prevRowDraggable = row.getAttribute('draggable')
            prevIconDraggable = (iconEl as any).getAttribute?.('draggable') ?? null
            prevLabelDraggable = label.getAttribute('draggable')
            row.removeAttribute('draggable')
            // 注意：<img> 默认 draggable=true，removeAttribute 会回到默认值，反而禁不掉；
            // 这里必须显式设置为 false 才能阻止原生拖拽抢走 mousemove。
            ;(iconEl as any).setAttribute?.('draggable', 'false')
            label.removeAttribute('draggable')
          } catch {}
          try { host.addEventListener('click', suppressClick, true) } catch {}
          document.addEventListener('mousemove', onMove)
          const onUp = async () => { document.removeEventListener('mouseup', onUp); if (!nativeDragStarted) { await finish() } cleanup() }
          document.addEventListener('mouseup', onUp, { once: true })
        }
        host.addEventListener('mousedown', onDown, true)
      }
      // 将兜底拖拽仅绑定到整行，避免多次绑定造成多个“幽灵”遗留
      setupFallbackDrag(row)
      row.appendChild(iconEl); row.appendChild(label)
      try { if (ext) row.classList.add('file-ext-' + ext) } catch {}

      // 单击加载文档并保持选中；支持 Ctrl+左键在新标签中打开并进入源码模式
      row.addEventListener('click', async (ev) => {
        try {
          // 忽略非左键点击，以及双击序列中的第二次点击（交给 dblclick 处理）
          if (ev.button !== 0 || ev.detail > 1) return
        } catch {}

        saveSelection(e.path, false, row)

        const isCtrlLike = !!(ev.ctrlKey || ev.metaKey)
        const win = (window as any)
        const hasFlyOpen = !!(win && typeof win.flymdOpenFile === 'function')

        // Ctrl+左键：通过全局 flymdOpenFile（带标签系统）打开，并在需要时模拟 Ctrl+E 进入源码模式
        if (isCtrlLike && hasFlyOpen) {
          ev.preventDefault()
          try { ev.stopPropagation() } catch {}
          const getPath = () => {
            try { return typeof win.flymdGetCurrentFilePath === 'function' ? win.flymdGetCurrentFilePath() : null } catch { return null }
          }
          const beforePath = getPath()
          try {
            await win.flymdOpenFile(e.path)
          } catch {
            // 回退到原有回调，避免功能完全失效
            try { await state.opts?.onOpenFile(e.path) } catch {}
          }

          const afterPath = getPath()
          const getMode = () => {
            try { return typeof win.flymdGetMode === 'function' ? win.flymdGetMode() : null } catch { return null }
          }
          const getWysiwyg = () => {
            try { return typeof win.flymdGetWysiwygEnabled === 'function' ? !!win.flymdGetWysiwygEnabled() : false } catch { return false }
          }

          // 仅在“真正切换到了目标文档”且当前不在纯文本编辑态时，才模拟 Ctrl+E 逻辑
          const shouldToggle =
            afterPath && afterPath === e.path && afterPath !== beforePath &&
            (getMode() !== 'edit' || getWysiwyg())

          if (shouldToggle && typeof win.flymdToggleModeShortcut === 'function') {
            try { await win.flymdToggleModeShortcut() } catch {}
          }
          return
        }

        // 普通单击：若多标签系统已挂钩，则通过 flymdOpenFile 打开；否则沿用旧行为
        if (hasFlyOpen) {
          try {
            await win.flymdOpenFile(e.path)
          } catch {
            try { await state.opts?.onOpenFile(e.path) } catch {}
          }
        } else {
          try { await state.opts?.onOpenFile(e.path) } catch {}
        }
      })
      // 双击加载，兼容旧习惯；同样优先走 flymdOpenFile（若存在）
      row.addEventListener('dblclick', async (ev) => {
        try {
          if (ev.button !== 0) return
        } catch {}
        const win = (window as any)
        const hasFlyOpen = !!(win && typeof win.flymdOpenFile === 'function')
        if (hasFlyOpen) {
          try {
            await win.flymdOpenFile(e.path)
          } catch {
            try { await state.opts?.onOpenFile(e.path) } catch {}
          }
        } else {
          try { await state.opts?.onOpenFile(e.path) } catch {}
        }
      })

      row.setAttribute('draggable','true')

      parent.appendChild(row)
    }
  }
  // 标记最后一个子节点（用于 └─ 拐角）
  const childNodes = parent.querySelectorAll(':scope > .lib-node')
  childNodes.forEach((node, index) => {
    if (index === childNodes.length - 1) {
      node.classList.add('last-child')
    }
  })
  // 计算并设置树线竖线高度
  updateTreeLine(parent)
}

function updateTreeLine(parent: HTMLElement): void {
  const childNodes = parent.querySelectorAll(':scope > .lib-node')
  if (childNodes.length > 0) {
    const lastNode = childNodes[childNodes.length - 1] as HTMLElement
    const lineHeight = lastNode.offsetTop + lastNode.offsetHeight / 2
    parent.style.setProperty('--tree-line-height', `${lineHeight}px`)
  } else {
    parent.style.setProperty('--tree-line-height', '0px')
  }
}

// 重算容器内所有层级的竖线高度。
// 构建期 buildDir/renderRoot 在“游离 DOM”上运行（renderRoot 末尾才 replaceChildren 挂载），
// 此时 offsetTop 恒为 0，单独的 updateTreeLine 会把每条竖线压成 13px；
// 且展开/收起子目录会改变祖先层高度。故挂载后/展开收起后统一在此重新量算。
// 先批量读取再批量写入，避免逐元素读写造成的多次回流。
function updateAllTreeLines(): void {
  const c = state.container
  if (!c) return
  const levels = Array.from(c.querySelectorAll('.lib-children')) as HTMLElement[]
  const heights = levels.map((el) => {
    const kids = el.querySelectorAll(':scope > .lib-node')
    if (kids.length === 0) return 0
    const last = kids[kids.length - 1] as HTMLElement
    return last.offsetTop + last.offsetHeight / 2
  })
  levels.forEach((el, i) => el.style.setProperty('--tree-line-height', `${heights[i]}px`))
}

async function renderRoot(root: string) {
  const container = state.container
  if (!container) return

  const jobId = ++_renderJobId
  // 上一次渲染可能还在跑：先取消它的“加载提示”，并把旧树保留在屏幕上
  try {
    try {
      if (_renderLoadingTimer != null) { clearTimeout(_renderLoadingTimer); _renderLoadingTimer = null }
      try { container.style.opacity = '' } catch {}
      _renderLoadingTimer = window.setTimeout(() => {
        try {
          if (_renderJobId !== jobId) return
          if (state.container !== container) return
          container.style.opacity = '0.65'
        } catch {}
      }, 120)
    } catch {}
    const topRow = document.createElement('div')
    topRow.className = 'lib-node lib-dir'
    ;(topRow as any).dataset.path = root
    ;(topRow as any).dataset.depth = '0'  // 根行 = depth 0
    ;(topRow as any).dataset.scheme = '1'  // 根行 scheme 1
    const ico = makeFolderIcon(root, true); const label = document.createElement('span'); label.className='lib-name'; label.textContent = nameOf(root) || root
    // 根目录也可能被省略号截断：悬浮显示完整路径
    label.title = root
    topRow.title = root
    topRow.appendChild(ico); topRow.appendChild(label)
    const kids = document.createElement('div')
    kids.className = 'lib-children'
    // 根 kids 不再写 data-scheme — rail 颜色由 CSS 用 :has(> .lib-node[data-scheme=N]) 取首个子节点 scheme,
    // 与非根层保持一致策略。根行本身的 scheme=1 仍写在 topRow(图标颜色用)。
    const rootExpanded = state.expanded.has(root)
    topRow.classList.toggle('expanded', rootExpanded)
    kids.style.display = rootExpanded ? '' : 'none'
    if (rootExpanded) await buildDir(root, root, kids, 1)
    updateTreeLine(kids)

    // 关键点：直到新树准备好，才一次性替换旧树；中间不出现“空白态”，自然就不闪
    if (_renderJobId !== jobId) return
    if (state.container !== container) return
    container.replaceChildren(topRow, kids)

    // 刷新后恢复选中态
    try {
      if (state.selected) {
        const all = Array.from(container.querySelectorAll('.lib-node')) as HTMLElement[]
        const hit = all.find((el) => (el as any).dataset?.path === state.selected)
        if (hit) { hit.classList.add('selected') }
      }
    } catch {}

    // 关键：树此刻才挂载，构建期（游离态）量算的 offsetTop 全为 0，必须挂载后重新量算竖线高度
    requestAnimationFrame(updateAllTreeLines)

    // 根节点的拖放处理
    topRow.addEventListener('dragover', (ev) => {
      ev.preventDefault()
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move'
      topRow.classList.add('selected')
      console.log('[拖动] 拖动到根文件夹:', root)
    })
    topRow.addEventListener('dragenter', (ev) => { try { ev.preventDefault(); if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move'; topRow.classList.add('selected') } catch {} })
    topRow.addEventListener('dragleave', () => { topRow.classList.remove('selected') })
    topRow.addEventListener('drop', async (ev) => {
      try {
        ev.preventDefault(); topRow.classList.remove('selected')
        const src = ev.dataTransfer?.getData('text/plain') || ''
        if (!src) return
        const dst = join(root, nameOf(src))
        if (src === dst) return
        if (!isInside(root, src) || !isInside(root, dst)) return alert(t('ft.move.within'))
        let finalDst = dst
        if (await exists(dst)) {
          const choice = await conflictModal(t('ft.exists'), [t('action.overwrite'), t('action.renameAuto'), t('action.cancel')], 1)
          if (choice === 2) return
          if (choice === 1) {
            const nm = nameOf(src)
            const stem = nm.replace(/(\.[^.]+)$/,''); const ext = nm.match(/(\.[^.]+)$/)?.[1] || ''
            let i=1, cand=''
            do { cand = `${stem} ${++i}${ext}` } while (await exists(join(root, cand)))
            finalDst = join(root, cand)
            await moveFileSafe(src, finalDst)
          } else {
            await moveFileSafe(src, dst)
          }
        } else {
          await moveFileSafe(src, dst)
        }
        try { await state.opts?.onMoved?.(src, finalDst) } catch {}
        await refresh()
        console.log('[拖动] 移动完成:', src, '→', finalDst)
      } catch (err) { console.error('[拖动] 移动失败:', err) }
    })

    topRow.addEventListener('click', async () => {
      const was = state.expanded.has(root)
      const now = !was
      setExpandedState(root, now)
      kids.style.display = now ? '' : 'none'
      topRow.classList.toggle('expanded', now)
      if (now && kids.childElementCount === 0) await buildDir(root, root, kids, 1)
      requestAnimationFrame(updateAllTreeLines)
    })
  } finally {
    // 只有当前任务才能收尾，避免旧任务把新任务的 loading/透明度干掉
    try {
      if (_renderJobId === jobId) {
        if (_renderLoadingTimer != null) { clearTimeout(_renderLoadingTimer); _renderLoadingTimer = null }
        try { container.style.opacity = '' } catch {}
      }
    } catch {}
  }
}

// 内部刷新函数，不重新设置监听。
// paths：watch 事件路径并集（已去重）；null/undefined 表示无路径上下文 → 全清 + root 全扫。
async function refreshTree(paths?: string[] | null) {
  const root = await state.opts!.getRoot()
  if (!root) {
    if (state.container) state.container.innerHTML = ''
    state.additionalSuffixMeta = null
    state.additionalSuffixAllow = null
    return
  }
  state.currentRoot = root
  await ensureFolderOrderLoaded()
  restoreExpandedState(root)
  await updateAdditionalSuffixCache()
  // 刷新前清理目录缓存，确保显示与实际文件状态一致
  try { hasDocCache.clear(); hasDocPending.clear() } catch {}

  // NFR-3 / A5：有路径上下文且去重后 ≤64 条 → 前缀增量失效，立即以缓存渲染，
  // 后台预取不阻塞渲染；无路径上下文 / >64（写放大防护）/ 后台预取曾失败标脏 →
  // 全清 + root 全扫（现状语义）。
  const strategy = resolveDocPresenceRefresh(paths, { dirty: _dirDocPresenceScanDirty }, root)
  if (strategy.kind === 'full-scan') {
    // 配套清理整树预扫描缓存（与 hasDocCache 语义一致；下一次 prefetch 会重新填充）
    try { invalidateDirDocPresenceScan() } catch {}
    // 全扫覆盖一切，重排队的前缀集合一并作废
    _dirDocPresencePendingPrefixes = null
    // 大库优化：渲染前在原生端一次性整树预扫描"目录是否含受支持文档"，
    // 避免渲染时逐目录递归 readDir 产生数千次 IPC（曾致启动后主线程被淹，操作卡 8~10 秒）
    try {
      await prefetchDirDocPresence(root)
      // 全扫成功才消费脏标记，同时复位"脏期内单次重试"配额
      _dirDocPresenceScanDirty = false
      _dirDocPresenceRetryScheduled = false
    } catch {
      // 全扫失败：保留/置位脏标记，下次刷新继续全清全扫兜底（渲染侧此时回落懒加载递归，hint 不会永久错误）
      _dirDocPresenceScanDirty = true
    }
    await renderRoot(root)
    return
  }

  // —— 增量路径：失效前留基线快照（拷贝，与失效同步相邻，之间无 await）——
  const baseline = new Map(_dirDocPresenceScan)
  try { invalidateDirDocPresenceScan(strategy.prefixes) } catch {}
  // 过期轮次遗留的前缀重排队集合随本次预取一并补扫（去重合并；取出即清空，
  // 本次扫描若再被作废会重新排队）
  const pendingPrefixes = _dirDocPresencePendingPrefixes
  _dirDocPresencePendingPrefixes = null
  const scanPrefixes = pendingPrefixes && pendingPrefixes.length
    ? Array.from(new Set([...strategy.prefixes, ...pendingPrefixes]))
    : strategy.prefixes
  // 后台预取先行启动（fire-and-forget，不阻塞返回）：即使下方渲染失败，
  // 失效前缀仍会被扫描结果回填（FR-3 最终一致）。
  void prefetchDirDocPresence(root, baseline, scanPrefixes)
    .then((hintsChanged) => {
      if (!hintsChanged) return
      // hint 与已渲染不一致：只更新受影响目录行 hint DOM 的定向刷新实现成本过高
      // （需反向映射 DOM 行 ↔ 失效前缀），先兜底整树重渲染——renderRoot 有 jobId 防交错，
      // 代价与一次普通渲染相当，且仅在 hint 真正变化时发生。
      void renderRoot(root).catch(() => {})
    })
    .catch((err) => {
      // logWarn + 标脏：下一次 refreshTree 走全清 + root 全扫兜底（FR-3）
      _dirDocPresenceScanDirty = true
      void import('./core/logger')
        .then(({ logWarn }) => logWarn('[文件树] 目录文档预扫描后台预取失败，已标脏，下次刷新全扫兜底', { err: String(err) }))
        .catch(() => {})
      // 延迟后单次全扫重试（refreshTree(null) 因 dirty 必走全清全扫分支），避免 hint
      // 长时间停留在懒加载回落；同一脏期内只排一次，重试再失败则等下一次刷新触发
      if (!_dirDocPresenceRetryScheduled) {
        _dirDocPresenceRetryScheduled = true
        window.setTimeout(() => { void refreshTree(null).catch(() => {}) }, DIR_DOC_PRESENCE_RETRY_MS)
      }
    })
  // 立即以缓存渲染（不等待后台扫描）：被失效前缀下的目录行会回落到懒加载递归
  // （数量受阈值约束），hint 允许短暂 stale（FR-3 允许短暂 stale、要求最终一致）
  await renderRoot(root)
}

async function refresh() {
  const root = await state.opts!.getRoot()
  // 若未选择库目录，不再在侧栏显示提示，保持空白即可，避免误导用户
  if (!root) {
    state.currentRoot = null
    state.expanded = new Set<string>()
    state.additionalSuffixMeta = null
    state.additionalSuffixAllow = null
    if (state.container) state.container.innerHTML = ''
    // 清理旧的监听器
    if (state.unwatch) {
      try { state.unwatch() } catch {}
      state.unwatch = null
      state.watching = false
    }
    resetWatchRefreshScheduler()
    return
  }

  // 如果库根目录改变了，需要重新设置监听
  if (state.currentRoot !== root) {
    if (state.unwatch) {
      try { state.unwatch() } catch {}
      state.unwatch = null
      state.watching = false
    }
    resetWatchRefreshScheduler()
  }

  state.currentRoot = root
  await ensureFolderOrderLoaded()
  restoreExpandedState(root)
  await updateAdditionalSuffixCache()
  // 刷新前清理目录缓存，确保显示与实际文件状态一致
  try { hasDocCache.clear(); hasDocPending.clear() } catch {}
  // 配套清理整树预扫描缓存（与 hasDocCache 语义一致；下一次 prefetch 会重新填充）
  try { invalidateDirDocPresenceScan() } catch {}
  // 全扫覆盖一切，重排队的前缀集合一并作废
  _dirDocPresencePendingPrefixes = null
  // 大库优化：渲染前在原生端一次性整树预扫描"目录是否含受支持文档"，
  // 避免渲染时逐目录递归 readDir 产生数千次 IPC（曾致启动后主线程被淹，操作卡 8~10 秒）
  try {
    await prefetchDirDocPresence(root)
    // refresh 恒走全清全扫；扫描成功才消费脏标记（并复位重试配额），失败保留下轮兜底
    _dirDocPresenceScanDirty = false
    _dirDocPresenceRetryScheduled = false
  } catch {
    _dirDocPresenceScanDirty = true
  }
  await renderRoot(root)

    // 设置文件监听（如果还未设置或根目录改变了）
    if (!state.watching) {
      try {
        const u = await watch(root, async (event) => {
          if (!isRelevantWatchEvent(event)) return
          // 透传事件路径：debounce 合并窗口内取去重并集，供 refreshTree 做增量失效（NFR-3）
          scheduleRefreshTreeFromWatch((event as any)?.paths ?? null)
        }, { recursive: true, delayMs: 250 } as any)
        state.unwatch = () => { try { u(); } catch {} }
        state.watching = true
        console.log('[文件树] 已启动文件监听:', root)
      } catch (err) {
        console.error('[文件树] 启动文件监听失败:', err)
        console.log('[文件树] 注意: 文件系统监听不可用，需要手动刷新或使用插件提供的刷新功能')
        // 监听失败时不要把 watching 置为 true，保持为 false，方便后续 refresh() 重试
        state.watching = false
        resetWatchRefreshScheduler()
      }
    }
  }

async function init(container: HTMLElement, opts: FileTreeOptions) {
  state.container = container; state.opts = opts
  await loadFolderOrder()
  // 树容器从 display:none 变为可见（大纲 tab → 目录 tab、大纲布局切换等）时，
  // 隐藏期间量算的竖线高度全是 0，必须重新量算，否则 rail 竖线全部消失
  try {
    if (typeof ResizeObserver !== 'undefined' && !_treeLineResizeObserver) {
      _treeLineResizeObserver = new ResizeObserver(() => { updateAllTreeLines() })
      _treeLineResizeObserver.observe(container)
    }
  } catch {}
  // 视觉上“别闪”：我们会保留旧树直到新树准备好，这里再补一个轻量淡化过渡
  try {
    if (!container.style.transition) container.style.transition = 'opacity 0.12s ease'
  } catch {}
  // 兜底：在整个文件树区域内允许 dragover，避免出现全局"禁止"光标
  try {
    container.addEventListener('dragover', (ev) => { ev.preventDefault() })
  } catch {}
  await refresh()
  // 文件监听已经在 refresh() 函数中自动设置
}

async function newFileInSelected() {
  const root = await state.opts!.getRoot()
  if (!root) return
  const dir = state.selectedIsDir ? (state.selected || root) : base(state.selected || root)

  // 检查文件夹模板
  let initialContent: string | undefined
  let fileNameHint = '新建文档'
  try {
    const relativeDir = dir.replace(/[\\/]+$/, '').substring(root.length).replace(/^[\\/]+/, '')
    const cfg = await findTemplateForFolder(root, relativeDir)
    if (cfg) {
      let templateContent = await resolveTemplateContent(root, cfg.templatePath)
      if (templateContent) {
        const s = sep(dir)
        const varsBase = {
          fileName: '新建文档',
          fileExt: 'md',
          fileTitle: '新建文档',
          now: new Date(),
          filePath: dir + s + '新建文档.md',
          fileRelativePath: relativeDir ? relativeDir + '/新建文档.md' : '新建文档.md',
          folderPath: dir,
          folderRelativePath: relativeDir,
          fileCreationDate: new Date(),
          fileModifiedDate: new Date(),
        }
        const { filename, cleanedTemplate } = await extractFilenameFromTemplate(templateContent, varsBase)
        if (filename) {
          fileNameHint = filename
        }
        templateContent = cleanedTemplate
        initialContent = await renderTemplate(templateContent, {
          ...varsBase,
          fileName: fileNameHint,
          fileTitle: fileNameHint,
          filePath: dir + s + fileNameHint + '.md',
          fileRelativePath: relativeDir ? relativeDir + '/' + fileNameHint + '.md' : fileNameHint + '.md',
        })
      }
    }
  } catch {}

  const p = await newFileSafe(dir, fileNameHint + '.md', initialContent)
  if (state.opts?.onOpenNewFile) await state.opts.onOpenNewFile(p); else await state.opts!.onOpenFile(p)
  await refresh()
}

async function newFolderInSelected() {
  const root = await state.opts!.getRoot(); if (!root) return
  const dir = state.selectedIsDir ? (state.selected || root) : base(state.selected || root)
  await newFolderSafe(dir)
  await refresh()
}

async function conflictModal(title: string, actions: string[], defaultIndex = 1): Promise<number> {
  return await new Promise<number>((resolve) => {
    try {
      let dom = document.getElementById('ft-modal') as HTMLDivElement | null
      if (!dom) {
        dom = document.createElement('div'); dom.id='ft-modal'; dom.style.position='fixed'; dom.style.inset='0'; dom.style.background='rgba(0,0,0,0.35)'; dom.style.display='flex'; dom.style.alignItems='center'; dom.style.justifyContent='center'; dom.style.zIndex='9999'
        const box = document.createElement('div'); box.className='ft-box'; box.style.background='var(--bg)'; box.style.color='var(--fg)'; box.style.border='1px solid var(--border)'; box.style.borderRadius='12px'; box.style.boxShadow='0 12px 36px rgba(0,0,0,0.2)'; box.style.minWidth='320px'; box.style.maxWidth='80vw'
        const hd = document.createElement('div'); hd.style.padding='12px 16px'; hd.style.fontWeight='600'; hd.style.borderBottom='1px solid var(--border)'; box.appendChild(hd)
        const bd = document.createElement('div'); bd.style.padding='14px 16px'; box.appendChild(bd)
        const ft = document.createElement('div'); ft.style.display='flex'; ft.style.gap='8px'; ft.style.justifyContent='flex-end'; ft.style.padding='8px 12px'; ft.style.borderTop='1px solid var(--border)'; box.appendChild(ft)
        dom.appendChild(box)
        document.body.appendChild(dom)
      }
      const box = dom.firstElementChild as HTMLDivElement
      const hd = box.children[0] as HTMLDivElement
      const bd = box.children[1] as HTMLDivElement
      const ft = box.children[2] as HTMLDivElement
      hd.textContent = title
      bd.textContent = t('ft.conflict.prompt')
      ft.innerHTML = ''
      actions.forEach((txt, idx) => {
        const b = document.createElement('button') as HTMLButtonElement
        b.textContent = txt
        b.style.border='1px solid var(--border)'; b.style.borderRadius='8px'; b.style.padding='6px 12px'; b.style.background= idx===defaultIndex ? '#2563eb' : 'rgba(127,127,127,0.08)'; b.style.color = idx===defaultIndex ? '#fff' : 'var(--fg)'
        b.addEventListener('click', () => { dom!.style.display='none'; resolve(idx) })
        ft.appendChild(b)
      })
      dom.style.display='flex'
    } catch { resolve(defaultIndex) }
  })
}

export const fileTree: FileTreeAPI = {
  init, refresh,
  revealAndSelect,
  getSelectedDir: () => (state.selectedIsDir ? (state.selected || null) : (state.selected ? base(state.selected) : null)),
  newFileInSelected, newFolderInSelected,
  setSort: (mode) => { state.sortMode = mode },
}

// 仅供测试（vitest）：暴露内部函数与状态，验证 watch 增量失效的调度语义
// （≤64 路径不 await 后台预取、>64 降级全扫、标脏兜底），不影响生产行为。
export const __fileTreeTestHooks = {
  refreshTree,
  scheduleRefreshTreeFromWatch,
  invalidateDirDocPresenceScan,
  prefetchDirDocPresence,
  get dirDocPresenceScan() { return _dirDocPresenceScan },
  get dirDocPresenceDirty() { return _dirDocPresenceScanDirty },
  get dirDocPresencePendingPrefixes() { return _dirDocPresencePendingPrefixes },
  resetForTest() {
    resetWatchRefreshScheduler()
    _dirDocPresenceScanDirty = false
    _dirDocPresenceRetryScheduled = false
    _dirDocPresencePendingPrefixes = null
    _dirDocPresenceScan.clear()
    hasDocCache.clear()
    hasDocPending.clear()
  },
}

export default fileTree
