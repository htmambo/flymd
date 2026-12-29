import './imePatch'
import { initNetworkPolicy, networkAllowed } from './core/networkPolicy'
initNetworkPolicy()

/*
  flymd 主入口（中文注释）
*/
// 性能标记：应用启动
performance.mark('flymd-app-start')
import './style.css'
import './mobile.css'  // 移动端样式
import { initThemeUI, applySavedTheme, updateChromeColorsForMode } from './theme'
import { t, fmtStatus, getLocalePref, setLocalePref, getLocale, tLocale } from './i18n'
import { getPasteUrlTitleFetchEnabled } from './core/pasteUrlTitle'
import { getPasteRemoteImagesEnabled } from './core/pasteRemoteImages'
import { isOversizedDocumentSize, describeDocumentSize, formatDocumentSize, createOversizedNoticeDedup } from './core/largeDoc'
import { getSymbolAutoCompletionEnabled } from './core/symbolAutoCompletion'
import { lsSetStringCached } from './core/lsCache'
// KaTeX 样式改为按需动态加载（首次检测到公式时再加载）
// markdown-it 和 DOMPurify 改为按需动态 import，类型仅在编译期引用
import type MarkdownIt from 'markdown-it'
import type { LocalePref } from './i18n'
import type { VirtualPreview } from './core/virtualPreview'
import type { MarkdownBlockModelCache } from './core/markdownBlocks'
import type { Cm6ModeHost } from './modes/cm6ModeHost'
import { CM6_VIEW_CLASS, getLargeDocEnginePreference, resolveEditorEngine } from './modes/editorEngine'
// WYSIWYG: 锚点插件与锚点同步（用于替换纯比例同步）
import {
  enableWysiwygV2,
  disableWysiwygV2,
  wysiwygV2ToggleBold,
  wysiwygV2ToggleItalic,
  wysiwygV2ApplyLink,
  wysiwygV2GetSelectedText,
  wysiwygV2FindNext,
  wysiwygV2FindPrev,
  wysiwygV2ReplaceOne as wysiwygV2ReplaceOneSel,
  wysiwygV2ReplaceAllInDoc,
  wysiwygV2ReplaceAll,
  wysiwygV2HandleListTab,
  wysiwygV2DeleteTableRow,
  wysiwygV2DeleteTableColumn,
  wysiwygV2InsertTableRowAbove,
  wysiwygV2InsertTableRowBelow,
  wysiwygV2InsertTableColumnLeft,
  wysiwygV2InsertTableColumnRight,
  wysiwygV2IsHeaderCell,
} from './wysiwyg/v2/facade'
import { setWysiwygPreload } from './wysiwyg/v2/silentTransition'
// Tauri 插件（v2）
// Tauri 对话框：使用 ask 提供原生确认，避免浏览器 confirm 在关闭事件中失效
import { open, save, ask } from '@tauri-apps/plugin-dialog'
import { showThreeButtonDialog, showFileWatchConflictDialog, showFileWatchPrefsDialog, showFileWatchDiffDialog, type FileWatchPrefs } from './dialog'
import { createOpenFileWatcher } from './core/openFileWatcher'
import { attachExternalChangeWatcher } from './core/openFileWatcherIntegration'
import { readTextFile, writeTextFile, stat, readFile, writeFile, exists } from '@tauri-apps/plugin-fs'
import { Store } from '@tauri-apps/plugin-store'
// Tauri v2 插件 opener 的导出为 openUrl（外链）；本地路径统一走受控的 openPathGuarded
import { openUrl } from '@tauri-apps/plugin-opener'
import { openPathGuarded } from './core/openPathSafe'
import { normalizeExternalWebUrl, isAbsoluteNonLocalHref } from './core/externalLink'
import { getCurrentWindow, currentMonitor } from '@tauri-apps/api/window'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { appLocalDataDir } from '@tauri-apps/api/path'
// fileTree 异步门面（perf 批次 E）：模块整体懒加载，首个 init 在 reveal 后的阶段B；
// 门面签名与真实模块同型（FileTreeAPI），27 个调用点零改动
import { fileTreeFacade as fileTree, ensureFileTree } from './fileTreeFacade'
import type { AnyUploaderConfig } from './uploader/types'
import { uploadImageToCloud } from './uploader/upload'
import { parseUploaderConfigEnabledOnly, parseUploaderConfigForManagement, getUploaderRaw } from './uploader/storeConfig'
import { openUploaderDialog as openUploaderDialogInternal, testUploaderConnectivity } from './uploader/uploaderDialog'
import { uploadImageFromContextMenu } from './uploader/manualImageUpload'
import { transcodeToWebpIfNeeded } from './utils/image'
import { protectExcelDollarRefs } from './utils/excelFormula'
import { resolveLocalImageAbsPathFromSrc, toDocRelativeImagePathIfInImages } from './utils/localImageSrcResolve'
import { TAB_INDENT, applyTabIndentEdit, normalizeTabIndentText, getLeadingTabIndentLength, getTabIndentLengthEndingAt } from './utils/tabIndent'
import { nowMs, scheduleAfterFirstPaint } from './utils/scheduling'
import { isInputPendingCompat } from './utils/platform'
import { readLibraryDockedFromLocalStorage, writeLibraryDockedToLocalStorage, readLibrarySideFromLocalStorage, writeLibrarySideToLocalStorage, type LibrarySide } from './utils/libraryPrefs'
import { bindWindowMaximizedState } from './windows/maximizedState'
import { createWindowPlacement } from './windows/windowPlacement'
import { createWindowsCompositorPoke } from './windows/windowsCompositorPoke'
import { createWindowResize } from './windows/windowResize'
import { createTitlebarStatus } from './ui/titlebarStatus'
import {
  copySelectionAsRichHtmlWithEmbeddedImages,
  hasSelectionInside,
  copyImageFromDom,
  copyTextToClipboard,
  getImageLinkForCopy,
} from './utils/richClipboard'
import { copyTextToClipboard as copyTextToClipboardRobust } from './utils/clipboard'
import { saveImageToLocalAndGetPathCore, toggleUploaderEnabledFromMenuCore } from './core/imagePaste'
// 方案A：多库管理（统一 libraries/activeLibraryId）
import { getLibraries, getActiveLibraryId, getActiveLibraryRoot, setActiveLibraryId as setActiveLibId, upsertLibrary, getLibSwitcherPosition, getActiveLibrary } from './utils/library'
import { type MetadataLabelMap } from './core/metadataLabels'
import { injectPreviewMeta } from './ui/previewMeta'
import { createDocPositionStore } from './core/docPosition'
import { findTemplateForFolder, resolveTemplateContent } from './core/folderTemplates'
import { renderTemplate, extractFilenameFromTemplate } from './core/templateEngine'
import { initRibbonLibraryList, type RibbonLibraryListApi } from './ui/ribbonLibraryList'
import { bindSharedStore } from './utils/sharedStore'
import { decorateCodeBlocks } from './decorate'
import { ribbonIcons } from './icons'
import { APP_VERSION } from './core/appInfo'
import { singleFlight } from './core/singleFlight'
import type { UpdateAssetInfo, CheckUpdateResp } from './core/updateTypes'
// htmlToMarkdown 改为按需动态导入（仅在粘贴 HTML 时使用）
import {
  initWebdavSync,
  openWebdavSyncDialog,
  getWebdavSyncConfig,
  isWebdavConfiguredForActiveLibrary,
  syncNow as webdavSyncNow,
  setOnSyncComplete,
  setSyncBlockReasonProvider,
  openSyncLog as webdavOpenSyncLog,
  appendSyncLog as webdavAppendSyncLog,
} from './extensions/webdavSyncFacade'

// 平台适配层（Android 支持）
import { initPlatformIntegration } from './platform-integration'
import { createImageUploader } from './core/imageUpload'
import { resolveImageTarget, type ImageTargetDeps } from './core/imageTarget'
import { hasDownloadableMarkdownImages, rewriteHtmlImagesByDownload, rewriteMarkdownImagesByDownload } from './core/htmlPasteImages'
import { isInside, ensureDir, moveFileSafe, renameFileSafe, normalizePath, readTextFileAnySafe, writeTextFileAnySafe, statFileAnySafe } from './core/fsSafe'
import { assertSafeEntryName } from './core/pathSafety'
import { deleteFileSafe, newFileSafe } from './core/libraryFileOps'
import { getLibrarySort, setLibrarySort, type LibSortMode } from './core/librarySort'

// 顶层 window 几何工厂(被 startScaleFactor / ensureMinWindowSize / centerWindow 调用)
const windowPlacementApi = createWindowPlacement({ getCurrentWindow, currentMonitor, invoke })
// Windows 透明无边框拖动后残影/白条兜底
const windowsCompositorPokeApi = createWindowsCompositorPoke({ isTauriRuntime, getCurrentWindow })
// 窗口边缘 resize 工厂(decorations: false 时启用)
const windowResizeApi = createWindowResize({ getCurrentWindow, bindWindowMaximizedState, getWindowScaleFactorSafe: windowPlacementApi.getWindowScaleFactorSafe, isTauriRuntime })
// 顶栏标题/状态栏/滚动位置同步层(DOM 引用延后到查询完成后再注入,这里先占位)
let titlebarStatusApi: ReturnType<typeof createTitlebarStatus> | null = null
// 状态栏控制器：DOM 注入后创建；早期声明以便 showError 等早期定义可安全引用
let statusBar: StatusBarApi | null = null
// 平台 init(platform class + window drag)
let platformInitApi: PlatformInitApi | null = null
// 编辑器插入 / 包装
let editorInsertApi: EditorInsertApi | null = null
let katexCacheApi: KatexCacheApi | null = null
let katexCriticalStyleApi: KatexCriticalStyleApi | null = null
let dotBlinkApi: DotBlinkApi | null = null
let deferredStartupApi: DeferredStartupApi | null = null
// 插件运行时宿主：延迟初始化，避免把 extensions/runtime.ts 及其依赖压入启动包。
let pluginRuntime: PluginRuntimeHandles | null = null
const pluginRuntimeProxy = new Proxy({} as PluginRuntimeHandles, {
  get(_target, prop: string) {
    const runtime = pluginRuntime
    if (!runtime) {
      return (..._args: any[]) => {
        console.warn(`[PluginRuntime] ${String(prop)} 在初始化前被调用`)
      }
    }
    const value = (runtime as any)[prop]
    if (typeof value === 'function') {
      return value.bind(runtime)
    }
    return value
  },
}) as PluginRuntimeHandles
import {
  toggleFocusMode,
  getFocusMode,
  setCompactTitlebar,
  getCompactTitlebar,
  isFocusModeEnabled,
  isCompactTitlebarEnabled,
  setFocusModeFlag,
  syncCustomTitlebarPlacement,
  resetFocusModeDecorations,
} from './modes/focusModeHost'
import {
  type StickyNoteColor,
  type StickyNoteReminderMap,
  STICKY_NOTE_DEFAULT_OPACITY,
  STICKY_NOTE_DEFAULT_COLOR,
  applyStickyNoteAppearance,
  type StickyNoteModeDeps,
  type StickyNoteModeResult,
  type StickyNoteWindowDeps,
  enterStickyNoteModeCore,
  restoreWindowStateBeforeStickyCore,
} from './modes/stickyNote'
import {
  createStickyNotePrefsHost,
  type StickyNotePrefsHost,
} from './modes/stickyNoteHost'
import {
  createStickyNoteUi,
  type StickyNoteUiHandles,
} from './modes/stickyNoteUi'
import { createStickyAutoSaver } from './modes/stickyAutoSave'
import { createStickyTodoActions } from './modes/stickyTodoActions'
import { createWysiwygCaret } from './modes/wysiwygCaret'
import { createOutline } from './modes/outline'
import { createWysiwygAutoNewlines } from './modes/wysiwygAutoNewlines'
import { createPlatformInit, type PlatformInitApi } from './modes/platformInit'
import { createEditorInsert, type EditorInsertApi } from './core/editorInsert'
import { createKatexCache, type KatexCacheApi } from './modes/katexCache'
import { createKatexCriticalStyle, KATEX_CRITICAL_STYLE_ID, type KatexCriticalStyleApi } from './modes/katexCriticalStyle'
import { createDotBlink, type DotBlinkApi } from './modes/dotBlink'
import { createDeferredStartup, type DeferredStartupApi } from './core/deferredStartup'
import { extIsImage, fileToDataUrl } from './core/imageUtils'
import { ensurePreviewHeadingIds, isPreviewHashLink, scrollPreviewAnchorIntoView, makePreviewHeadingId, normalizePreviewAnchorText } from './core/previewAnchor'
import {
  initFocusModeEventsImpl,
  updateFocusSidebarBgImpl,
} from './modes/focusModeUi'
import type { PluginRuntimeHandles } from './extensions/pluginRuntimeHost'
import {
  initPluginsMenu,
  setPluginsMenuManagerOpener,
  getPluginsMenuItemsSnapshot,
  getPluginDropdownItems,
} from './extensions/pluginMenu'

import {
  setCommandPaletteProvider,
  openCommandPalette,
  closeCommandPalette,
  isCommandPaletteOpen,
} from './ui/commandPalette'
import { openLinkDialog, openRenameDialog } from './ui/linkDialogs'
import {
  initExtensionsPanel,
  refreshExtensionsUI as panelRefreshExtensionsUI,
  showExtensionsOverlay as panelShowExtensionsOverlay,
  prewarmExtensionsPanel as panelPrewarmExtensionsPanel,
} from './extensions/extensionsPanelFacade'
import { ensureUpdateOverlay, showUpdateOverlayLinux, showUpdateDownloadedOverlay, showInstallFailedOverlay, loadUpdateExtra, renderUpdateDetailsHTML } from './ui/updateOverlay'
import { openInBrowser, upMsg } from './core/updateUtils'
import { getUpdateCheckDisabled } from './core/updateCheckPrefs'
import { getDefaultOutlineTabEnabled } from './core/defaultOutlineTab'
import { initLibraryContextMenu } from './ui/libraryContextMenu'
import { initLibraryVaultList } from './ui/libraryVaultList'
import { showTopMenu, type TopMenuItemSpec } from './ui/topMenu'
import { createMainTopMenus } from './ui/mainTopMenus'
import { initCodeCopyEvents } from './ui/codeCopyEvents'
import {
  showContextMenu,
  type ContextMenuContext,
  type ContextMenuItemConfig,
  type PluginContextMenuItem,
} from './ui/contextMenus'
import {
  setOutlineHasContent,
  shouldUpdateOutlinePanel,
  syncDetachedOutlineVisibility,
} from './ui/outlineAutoHide'
import {
  configureOutlineDockUi,
  applyOutlineDockUi,
  getOutlineDocked,
  syncOutlineDockFromStore,
  appendOutlineDockMenuItems,
} from './ui/outlineDockUi'
import {
  openPluginMenuManager,
  type PluginMenuManagerHost,
} from './extensions/pluginMenuManager'
import { getMermaidConfig } from './core/mermaidConfig'
import { CONFIG_BACKUP_FILE_EXT, formatBackupTimestamp } from './core/configBackup'
import { pluginNotice } from './core/pluginNotice'
import { createStatusBar, type StatusBarApi } from './ui/statusBar'
import { shouldSanitizePreview, sanitizePreviewWith } from './core/sanitize'
// 应用版本号（用于窗口标题/关于弹窗）

// UI 缩放与预览宽度（已拆分到 core/uiZoom.ts）
import { applyUiZoom, zoomIn, zoomOut, zoomReset, getUiZoom, getPreviewWidth, setPreviewWidth, applyPreviewWidth, PREVIEW_WIDTH_STEP } from './core/uiZoom'
import { showZoomBubble, showWidthBubble, NotificationManager, showModeChangeNotification } from './core/uiNotifications'
import { tabManager } from './tabs/TabManager'
import { queueSave } from './core/saveCoordinator'
import { initAutoSave, type AutoSaveHandles } from './core/autoSave'

// 滚动条自动隐藏
import { initAutoHideScrollbar, destroyAutoHideScrollbar, rescanScrollContainers } from './core/scrollbar'
import { applyPlainTextPaste, type PlainPasteEnv } from './core/plainPaste'

type Mode = 'edit' | 'preview'
// 最近文件最多条数

// 渲染器（延迟初始化，首次进入预览时创建）
let md: MarkdownIt | null = null
let sanitizeHtml: ((html: string, cfg?: any) => string) | null = null
let katexCssLoaded = false

// KaTeX 渲染在大文档（特别是大量公式）场景下非常容易把 UI 线程卡死。
// 这里用时间切片把长任务切开：功能不变，但不会“切阅读模式像死机”。
let _katexMod: any | null = null
let _renderPreviewSeq = 0
// 图片加载后把所见模式模拟光标下移若干行，保证落在图片之后的正文里。
// 每次渲染最多生效一次，故每次 renderPreview 开头重置。
let _nudgedCaretForThisRender = false
const DEBUG_RENDER = false

// 大文档渲染期间，任何“后台工作”（KaTeX、索引等）都不该抢 UI。
// 用一个时间戳粗暴判断：用户刚操作过，就先别在主线程上继续干重活。
let _lastUserInputAt = 0
let _userInputListenersAbort: AbortController | null = null
function markUserInput() {
  try { _lastUserInputAt = Date.now() } catch {}
}
try {
  if (!_userInputListenersAbort) {
    _userInputListenersAbort = new AbortController()
    const signal = _userInputListenersAbort.signal
    window.addEventListener('pointerdown', markUserInput, { capture: true, passive: true, signal })
    window.addEventListener('wheel', markUserInput, { capture: true, passive: true, signal })
    window.addEventListener('keydown', markUserInput, { capture: true, passive: true, signal } as any)
    window.addEventListener('contextmenu', markUserInput, { capture: true, passive: true, signal })
    window.addEventListener('scroll', markUserInput, { capture: true, passive: true, signal })
  }
} catch {}

async function getKatexMod(): Promise<any> {
  if (_katexMod) return _katexMod
  _katexMod = await import('katex')
  return _katexMod
}

async function renderKatexPlaceholders(root: HTMLElement, forPrint?: boolean, seq?: number): Promise<void> {
  const nodes = Array.from(root.querySelectorAll('.md-math-inline, .md-math-block')) as HTMLElement[]
  if (nodes.length < 1) return
  try { if (DEBUG_RENDER) console.log('[KaTeX] 占位节点数:', nodes.length, 'forPrint=', !!forPrint) } catch {}

  let katexMod: any
  try { katexMod = await getKatexMod() } catch (e) { try { console.error('[KaTeX] 模块加载失败：', e) } catch {} ; return }
  if (typeof seq === 'number' && seq !== _renderPreviewSeq) return

  // CSS 动态加载失败时由 critical style 兜底。
  try {
    if (!katexCssLoaded) {
      await import('katex/dist/katex.min.css')
      katexCssLoaded = true
      katexCriticalStyleApi!.ensure()
    }
  } catch {}

  // 打印/导出：必须一次性渲染完。
  if (forPrint) {
    for (let i = 0; i < nodes.length; i++) {
      if (typeof seq === 'number' && seq !== _renderPreviewSeq) return
      const el = nodes[i]
      const latex = el.getAttribute('data-math') || ''
      const displayMode = el.classList.contains('md-math-block') || el.classList.contains('md-math-inline-display')
      try {
        el.innerHTML = katexCacheApi!.renderCached(katexMod, latex, displayMode)
      } catch {
        try { el.textContent = latex } catch {}
      }
    }
    return
  }

  // 交互预览：把渲染放到空闲时段，并在有输入待处理时主动让路。
  // 这能显著改善“右键菜单/按钮点击很久才响应”的问题。
  const ric: any = (globalThis as any).requestIdleCallback
  const maxPerSlice = 12
  let i = 0

  await new Promise<void>((resolve) => {
    const step = (deadline?: any) => {
      if (typeof seq === 'number' && seq !== _renderPreviewSeq) { resolve(); return }
      // 用户刚操作过（滚动/右键/点击/按键），先别抢 UI。
      try { if ((Date.now() - (_lastUserInputAt || 0)) < 120) { if (typeof ric === 'function') ric(step, { timeout: 200 }); else setTimeout(() => step(undefined), 50); return } } catch {}
      const budget = (() => {
        try { return deadline && typeof deadline.timeRemaining === 'function' ? (deadline.timeRemaining() || 0) : 0 } catch { return 0 }
      })()
      const endAt = nowMs() + Math.max(3, Math.min(6, budget || 4))
      let n = 0
      while (i < nodes.length && n < maxPerSlice) {
        if (typeof seq === 'number' && seq !== _renderPreviewSeq) { resolve(); return }
        if (isInputPendingCompat()) break
        const el = nodes[i++]
        const latex = el.getAttribute('data-math') || ''
        const displayMode = el.classList.contains('md-math-block') || el.classList.contains('md-math-inline-display')
        try {
          el.innerHTML = katexCacheApi!.renderCached(katexMod, latex, displayMode)
        } catch {
          try { el.textContent = latex } catch {}
        }
        n++
        if (nowMs() >= endAt) break
      }
      if (i >= nodes.length) { resolve(); return }
      if (typeof ric === 'function') ric(step, { timeout: 200 })
      else setTimeout(() => step(undefined), 16)
    }
    if (typeof ric === 'function') ric(step, { timeout: 200 })
    else setTimeout(() => step(undefined), 0)
  })
}

// Mermaid 预热：文档包含 mermaid/flow/seq 围栏时，在 Markdown 解析期间并行加载
// mermaid 模块（6.4MB，惰性 chunk）。renderMermaidIn 仍按需调用 loadMermaid，
// 两边共享同一动态 import 缓存，不会重复求值。
let _mermaidPreheatStarted = false
function maybePreheatMermaid(raw: string): void {
  if (_mermaidPreheatStarted) return
  if (!/^[ \t]*(?:`{3,}|~{3,})[ \t]*(?:mermaid|flow|seq)\b/im.test(raw)) return
  _mermaidPreheatStarted = true
  void import('./core/mermaidLoader')
    .then((m) => m.loadMermaid())
    .catch(() => {
      // 预热失败允许后续渲染重试（renderMermaidIn 仍会自行加载）
      _mermaidPreheatStarted = false
    })
}

// Mermaid 渲染：将 root 内的 ```mermaid / pre.mermaid 占位转为 SVG 图。
// 抽取自 renderPreview，供预览与右键 PDF 导出复用，保持渲染逻辑单一来源。
async function renderMermaidIn(root: HTMLElement): Promise<void> {
  try {
    const codeBlocks = root.querySelectorAll('pre > code.language-mermaid') as NodeListOf<HTMLElement>
    try { if (DEBUG_RENDER) console.log('[预处理] language-mermaid 代码块数量:', codeBlocks.length) } catch {}
    codeBlocks.forEach((code) => {
      try {
        const pre = code.parentElement as HTMLElement
        const text = code.textContent || ''
        const div = document.createElement('div')
        div.className = 'mermaid'
        div.textContent = text
        pre.replaceWith(div)
      } catch {}
    })
  } catch {}
  try {
    const preMermaid = root.querySelectorAll('pre.mermaid')
    try { if (DEBUG_RENDER) console.log('[预处理] pre.mermaid 元素数量:', preMermaid.length) } catch {}
    preMermaid.forEach((pre) => {
      try {
        const text = pre.textContent || ''
        const div = document.createElement('div')
        div.className = 'mermaid'
        div.textContent = text
        pre.replaceWith(div)
      } catch {}
    })
  } catch {}
  try {
    const nodes = Array.from(root.querySelectorAll('.mermaid')) as HTMLElement[]
    try { if (DEBUG_RENDER) console.log('[预处理] 准备渲染 Mermaid 节点:', nodes.length) } catch {}
    if (nodes.length > 0) {
      const _mmdT0 = performance.now()
      const { loadMermaid } = await import('./core/mermaidLoader')
      const mermaid = await loadMermaid()
      const _mmdLoadMs = Math.round(performance.now() - _mmdT0)
      if (_mmdLoadMs >= 300) { try { logInfo('[启动耗时] Mermaid模块加载', { 耗时ms: _mmdLoadMs }) } catch {} }
      // 每次渲染都重新 initialize：主题配置随应用主题/缩放变化，需要跟着更新。
      // （原先这段逻辑只写在 renderPreview 里那份已删除的内联副本中，
      //   由于它执行时占位符早已被本函数替换完毕，实际从未生效。）
      // 所见模式下静默 mermaid 的 parseError 回调，避免输入时的控制台噪音。
      try {
        if (wysiwyg) {
          try { (mermaid as any).parseError = () => {} } catch {}
          try { if ((mermaid as any).mermaidAPI) (mermaid as any).mermaidAPI.parseError = () => {} } catch {}
        }
      } catch {}
      mermaid.initialize(getMermaidConfig());
      // FR-2: mermaid.render 内部使用全局临时 DOM/样式状态，不可重入并发；
      // 用 promise 链把实际 render 调用串行化（prep/缓存/wrap 仍由 worker pool 并发），回填仍按文档序。
      let _mmdRenderTail: Promise<unknown> = Promise.resolve()
      const mermaidRenderSeq = (renderId: string, code: string): Promise<{ svg: string }> => {
        const run = _mmdRenderTail.then(() => mermaid.render(renderId, code))
        _mmdRenderTail = run.catch(() => {})
        return run
      }
      // 不要在这里 decorateCodeBlocks：renderPreview 传入的 root 是尚未挂载的
      // buf，而该装饰依赖 getComputedStyle / getBoundingClientRect 做像素测量，
      // 在游离节点上全返回 0。更糟的是它会把 pre 标记为 data-codebox=1，
      // 导致挂载后 mdHost 上的那次正确调用被守卫跳过，行号内边距就永久错了。
      type MmdRenderResult =
        | { kind: 'ok'; fig: HTMLElement; svgEl: SVGElement }
        | { kind: 'err'; error: any }
        | { kind: 'noop' }
      // 单图渲染：只准备结果、不直接改 DOM（回填统一按文档序进行）；逐图 try/catch，单图失败不影响其他节点
      const renderOne = async (i: number): Promise<MmdRenderResult> => {
        const el = nodes[i]
        const code = el.textContent || ''
        const hash = hashMermaidCode(code)
        const desiredId = `${hash}-${mermaidSvgCacheVersion}-${i}`
        try {
          let svgMarkup = getCachedMermaidSvg(code, desiredId)
          const cacheHit = !!svgMarkup
          if (!svgMarkup) {
            const renderId = `${hash}-${Date.now()}-${i}`
            const { svg } = await mermaidRenderSeq(renderId, code)
            cacheMermaidSvg(code, svg, renderId)
            svgMarkup = svg.split(renderId).join(desiredId)
          }
          // 安全整改 F-1.3：mermaid 自身的 strict 消毒放行 foreignObject，
          // 与项目预览策略不一致。这里统一走 buildSanitizedMermaidSvg 做项目侧二次消毒。
          const svgEl = await buildSanitizedMermaidSvg(svgMarkup || '')
          if (!svgEl) return { kind: 'noop' }
          try { normalizeMermaidSvg(svgEl) } catch {}
          try { svgEl.setAttribute('data-mmd-hash', hash) } catch {}
          try { svgEl.setAttribute('data-mmd-cache', cacheHit ? 'hit' : 'miss') } catch {}
          if (!svgEl.id) svgEl.id = desiredId
          const fig = document.createElement('div')
          fig.className = 'mmd-figure'
          // 记录 Mermaid 源码：导出 PDF 时按需重建为 <div class="mermaid">text</div> 后用 light theme 重新渲染，
          // 解决 dark mode 下导出 PDF 仍是黑底的问题。源码长度通常 < 1KB，data 属性开销可忽略。
          try { fig.dataset.source = code } catch {}
          fig.appendChild(svgEl)
          try { fig.appendChild(createMermaidToolsFor(svgEl)) } catch {}
          return { kind: 'ok', fig, svgEl }
        } catch (error: any) {
          return { kind: 'err', error }
        }
      }
      // worker pool（并发 4）渲染；池级异常时自动降级串行补齐未完成的节点（逐图 try/catch 不变）
      const results: Array<MmdRenderResult | undefined> = new Array(nodes.length)
      let nextRenderIndex = 0
      const runRenderWorker = async (): Promise<void> => {
        for (;;) {
          const i = nextRenderIndex++
          if (i >= nodes.length) return
          results[i] = await renderOne(i)
        }
      }
      try {
        const workerCount = Math.min(4, nodes.length)
        const workers: Array<Promise<void>> = []
        for (let w = 0; w < workerCount; w++) workers.push(runRenderWorker())
        await Promise.all(workers)
      } catch {
        for (let i = 0; i < nodes.length; i++) {
          if (results[i] === undefined) {
            try { results[i] = await renderOne(i) } catch (error: any) { results[i] = { kind: 'err', error } }
          }
        }
      }
      // 全部完成后按文档序回填（并发完成序≠文档序，直接回填会破坏输出等价性）
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i]
        const r = results[i]
        if (!r || r.kind === 'noop') continue
        if (r.kind === 'ok') {
          el.replaceWith(r.fig)
          try { postAttachMermaidSvgAdjust(r.svgEl) } catch {}
          continue
        }
        // 渲染失败：保留占位并把错误信息回填到 DOM，让用户能直接看到问题
        // （mermaid 11 移除了 st=>start: / Andrew->China: 等老式语法，会在 parse/render 时抛错）
        try {
          const e = r.error
          const msg = (e && (e.message || e.toString && e.toString())) || '未知错误'
          const hint = (e && e.hash && (e.hash.text || e.hash.token)) ? ` (line ${e.hash.line || '?'})` : ''
          try { console.warn('[Mermaid] 渲染失败：', msg) } catch {}
          const fig = document.createElement('div')
          fig.className = 'mmd-figure mmd-error'
          const title = document.createElement('div')
          title.className = 'mmd-error-title'
          title.textContent = 'Mermaid 渲染失败' + hint
          const body = document.createElement('pre')
          body.className = 'mmd-error-body'
          body.textContent = String(msg)
          fig.appendChild(title)
          fig.appendChild(body)
          el.replaceWith(fig)
        } catch {}
      }
      const _mmdTotalMs = Math.round(performance.now() - _mmdT0)
      if (_mmdTotalMs >= 300) { try { logInfo('[启动耗时] Mermaid渲染总耗时', { 耗时ms: _mmdTotalMs, 图数: nodes.length }) } catch {} }
    }
  } catch {}
}


// Mermaid 工具（已拆分到 core/mermaid.ts）
import { isMermaidCacheDisabled, adjustExistingMermaidSvgsForScale, exportMermaidViaDialog, createMermaidToolsFor, mermaidSvgCacheVersion, getCachedMermaidSvg, cacheMermaidSvg, normalizeMermaidSvg, postAttachMermaidSvgAdjust, invalidateMermaidSvgCache } from './core/mermaid'
import { buildSanitizedMermaidSvg } from './core/mermaidSanitize'
import { previewHighlight } from './core/previewHighlight'
import { createPreviewMarkdownIt, renderMarkdownCore, ensureHljsForSource } from './core/previewRenderer'
import { enhancePreviewLinks, enhancePreviewImages } from './core/previewDomEnhance'
// 当前 PDF 预览 URL（iframe 使用），用于页内跳转
let _currentPdfSrcUrl: string | null = null
let _currentPdfIframe: HTMLIFrameElement | null = null
type PdfViewCacheEntry = {
  filePath: string
  srcUrl: string
  wrap: HTMLDivElement
  iframe: HTMLIFrameElement
  lastActiveAt: number
  mtime: number
}
const _pdfViewCache = new Map<string, PdfViewCacheEntry>()
const PDF_VIEW_CACHE_MAX = 4
// 大纲缓存（Markdown/WYSIWYG）：避免重复重建 DOM
let _outlineLastSignature = ''
// 所见模式：用于滚动同步的“源位锚点”表
// 旧所见模式已移除：不再维护锚点表

// 判定「光标是否位于未闭合的 ```mermaid 围栏内」与具体图表无关，但一轮渲染里
// 每张 mermaid 都会调用 hashMermaidCode。原实现每次都从文档开头扫到光标，
// N 张图 = N 次全文扫描（O(n·m)）。按 (所见模式, 光标, 文本) 记忆化后，
// 一轮渲染最多只扫一次。
let _mermaidSkipCacheKey = ''
let _mermaidSkipCacheVal = false

function isCaretInsideOpenMermaidFence(): boolean {
  if (!wysiwyg) return false
  let key = ''
  try { key = `1:${editor.selectionStart >>> 0}:${editor.value}` } catch {}
  if (key && key === _mermaidSkipCacheKey) return _mermaidSkipCacheVal
  const val = computeCaretInsideOpenMermaidFence()
  _mermaidSkipCacheKey = key
  _mermaidSkipCacheVal = val
  return val
}

function computeCaretInsideOpenMermaidFence(): boolean {
  try {
    if (!wysiwyg) return false
    const text = editor.value
    const caret = editor.selectionStart >>> 0
    const lines = text.split('\n')
    const caretLine = (() => { try { return text.slice(0, caret).split('\n').length - 1 } catch { return -1 } })()
    let inside = false
    let fenceCh = ''
    let fenceLang = ''
    for (let i = 0; i <= Math.min(Math.max(0, caretLine), lines.length - 1); i++) {
      const ln = lines[i]
      const m = ln.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
      if (m) {
        const ch = m[1][0]
        if (!inside) {
          inside = true
          fenceCh = ch
          fenceLang = (m[2] || '').trim().split(/\s+/)[0]?.toLowerCase() || ''
        } else if (ch === fenceCh) {
          inside = false
          fenceCh = ''
          fenceLang = ''
        }
      }
    }
    return !!(inside && fenceLang === 'mermaid')
  } catch {
    return false
  }
}

function hashMermaidCode(code: string): string {
  try {
    // WYSIWYG 情况下，在编辑未闭合的 ```mermaid 围栏内时，跳过 Mermaid 渲染以避免每次输入导致整屏重排/闪烁
    if (isCaretInsideOpenMermaidFence()) { throw new Error('SKIP_MERMAID_RENDER_IN_WYSIWYG') }
    if (!code) return 'mmd-empty'
    let hash = 2166136261 >>> 0 // FNV-1a 32 位初始值
    for (let i = 0; i < code.length; i++) {
      hash ^= code.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
    return `mmd-${(hash >>> 0).toString(36)}`
  } catch {
    return 'mmd-fallback'
  }
}
// Mermaid 全局 API 注册（依赖模块级变量，保留在 main.ts）
try {
  if (typeof window !== 'undefined') {
    ;(window as any).invalidateMermaidSvgCache = invalidateMermaidSvgCache
    ;(window as any).isMermaidCacheDisabled = () => { try { return isMermaidCacheDisabled() } catch { return true } }
    ;(window as any).setDisableMermaidCache = (v: boolean) => {
      try { lsSetStringCached('flymd:disableMermaidCache', v ? '1' : '0') } catch {}
      try { invalidateMermaidSvgCache('toggle disable mermaid cache') } catch {}
      try { if (mode === 'preview') { void renderPreview() } else if (wysiwyg) { scheduleWysiwygRender() } } catch {}
    }
    ;(window as any).setMermaidScale = (n: number) => {
      try { const v = (!Number.isFinite(n) || n <= 0) ? '1' : String(n); lsSetStringCached('flymd:mermaidScale', v) } catch {}
      try { adjustExistingMermaidSvgsForScale() } catch {}
    }
    try { if (isMermaidCacheDisabled()) invalidateMermaidSvgCache('startup: cache disabled') } catch {}

    // 暴露创建工具条与导出能力给所见模式插件使用
    try { ;(window as any).createMermaidToolsFor = (svg: SVGElement) => createMermaidToolsFor(svg) } catch {}
    try { ;(window as any).exportMermaidFromElement = (svg: SVGElement, fmt?: 'svg'|'png') => { if (!svg) return; if (fmt) { if (fmt === 'svg') { void (async()=>{ const clone = svg.cloneNode(true) as SVGElement; if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns','http://www.w3.org/2000/svg'); const xml = `<?xml version="1.0" encoding="UTF-8"?>\n` + new XMLSerializer().serializeToString(clone); const p = await save({ defaultPath: 'mermaid.svg', filters: [{name:'SVG',extensions:['svg']}] as any } as any); if (p) await writeTextFile(p, xml) })(); } else { void exportMermaidViaDialog(svg) } } else { void exportMermaidViaDialog(svg) } } } catch {}

    // 动态注入一条 CSS，确保 Mermaid SVG 在所有环境中自适应父容器宽度
    try {
      const id = 'flymd-mermaid-responsive-style'
      if (!document.getElementById(id)) {
        const style = document.createElement('style')
        style.id = id
        style.textContent = [
          '.preview-body svg[data-mmd-hash],',
          '.preview-body .mermaid svg,',
          '.preview-body svg { display:block; max-width:100%; height:auto; }'
        ].join('\n')
        document.head.appendChild(style)
      }
    } catch {}
  }
} catch {}

// 应用状态
let fileTreeReady = false
let _libraryVaultListUi: { refresh(): Promise<void> } | null = null
let _ribbonLibsUi: RibbonLibraryListApi | null = null
let temporaryLibraryRoot: string | null = null
let mode: Mode = 'edit'
// 所见即所得开关（Overlay 模式）
let wysiwyg = false
let wysiwygV2Active = false
// 打开文档后自动切所见：用于取消过期的后台任务（避免快速连点导致“晚到的切换”覆盖新文档）
let _autoWysiwygAfterOpenSeq = 0
// 程序化批量打开（启动/切库全量打开记录的 recent）期间置位，跳过 openFile2 的
// "当前文档已修改，是否保存后再切换？"询问；详见 openFile2 内使用处。
let _suppressOpenSwitchConfirm = false
// 批量打开期间置位，跳过 recent 推入（打开顺序不应反转库配置记录的最近使用顺序）。
let _suppressRecentPush = false
// 批量还原期间是否有文件希望进入所见模式（默认所见/打开前所见）：
// 批量中跳过逐文件的后台所见切换，批量结束后对最终激活文档补一次。
// 注：批量还原的"跳过逐文件预览渲染/刷面板"语义已迁移为 openFile2(p, { quiet: true })
// 显式参数（替代此前的全局 _batchRestoringTabs 标志），避免隐式副作用。
let _batchOpenWantsWysiwyg = false
// 启动早期（插件运行时/ASP 规则尚未注册）被跳过的 Office 文档路径，
// 待 Word 预览扩展注册完成后由 ric 初始化块补打开。防止二进制 docx 被当纯文本渲染。
let _pendingOfficeOpenRetry: string | null = null
// Office 预览打开临时副本（temp_dir 下）期间置位：抑制 syncTemporaryLibraryRootForOpenedPath，
// 避免把库根切到预览缓存目录（用户会看到"临时库"、缓存目录被写入 .flymd/config.json）。
let _suppressTempLibrarySync = false
// 模式切换时的滚动位置缓存（百分比 0-1）
let lastScrollPercent = 0
let _wysiwygRaf = 0
// 所见模式：针对行内 $ 与 代码围栏 ``` 的“闭合后需回车再渲染”延迟标记
let wysiwygHoldInlineDollarUntilEnter = false
let wysiwygHoldFenceUntilEnter = false

// 模式切换提示：在右下角通知区域显示当前模式
function notifyModeChange(): void {
  try {
    showModeChangeNotification(mode, !!wysiwyg)
  } catch {}
  // 模式切换会改变「行/列」的可见性(阅读/所见无光标语义),立即刷新状态栏常驻项
  try { titlebarStatusApi?.refreshStatus() } catch {}
}
// 当前行高亮元素
let wysiwygLineEl: HTMLDivElement | null = null
// 点状光标元素与度量缓存
let wysiwygCaretEl: HTMLDivElement | null = null
// _wysiwygCaretLineIndex / _wysiwygCaretVisualColumn / _caretCharWidth / _caretFontKey
// 已闭包到 src/modes/wysiwygCaret.ts 工厂内,main.ts 不再持有。
// 注：库树的选中态由 fileTree.ts 自己的 state.selected 维护，main.ts 不再持有副本。
// 「新建文档」改为向 fileTree 查询（getSelectedDir 会在选中项是文件时回退到其父目录），
// 此前此处读的是一个恒为 null 的变量，导致在文件树里选中的文件夹被完全忽略。
function getSelectedFolderPath(): string | null {
  try { return fileTree.getSelectedDir() } catch { return null }
}
// 库面板停靠状态：true=固定在左侧并收缩编辑区；false=覆盖式抽屉
  let libraryDocked = true
  let librarySide: LibrarySide = 'left'
  let libraryVisible = true
  // 大纲布局模式：embedded=嵌入库侧栏；left=库 | 大纲 | 编辑区；right=库 | 编辑区 | 大纲
  type OutlineLayout = 'embedded' | 'left' | 'right'
  let outlineLayout: OutlineLayout = 'embedded'
// 非固定模式下：离开侧栏后自动隐藏的延迟定时器
let _libLeaveTimer: number | null = null
// 便签模式：专注+阅读+无侧栏，顶部显示锁定/置顶按钮
let stickyNoteMode = false
let stickyNoteLocked = false   // 窗口位置锁定（禁止拖动）
let stickyNoteOnTop = false    // 窗口置顶
let stickyTodoAutoPreview = false // 便签快速待办编辑后是否需要自动返回阅读模式
let stickyNoteOpacity = STICKY_NOTE_DEFAULT_OPACITY   // 窗口透明度
let stickyNoteColor: StickyNoteColor = STICKY_NOTE_DEFAULT_COLOR  // 便签背景色
let stickyNoteReminders: StickyNoteReminderMap = {}   // 便签待办提醒状态（按文件+文本标记）

// 平台 init 工厂实例化(platform class + window drag)— 必须早于首次调用处
platformInitApi = createPlatformInit({
  isCompactTitlebarEnabled,
  isFocusModeEnabled,
  getStickyNoteMode: () => stickyNoteMode,
  getStickyNoteLocked: () => stickyNoteLocked,
  getCurrentWindow: () => {
    try { return getCurrentWindow() } catch { return null }
  },
})

// 编辑器插入 / 包装工厂实例化(纯函数,无外部依赖)
editorInsertApi = createEditorInsert({
  getEditor: () => editor,
  setDirty: (v) => { dirty = v },
  refreshTitle: () => { titlebarStatusApi?.refreshTitle() },
  refreshStatus: () => { titlebarStatusApi?.refreshStatus() },
})

// KaTeX HTML 渲染缓存工厂实例化(纯性能缓存,Map 状态闭包持有)
katexCacheApi = createKatexCache({
  max: 1500,
  maxLen: 512,
})

// KaTeX 兜底 CSS 注入工厂实例化(idempotent,DOM 早返)
katexCriticalStyleApi = createKatexCriticalStyle({
  id: KATEX_CRITICAL_STYLE_ID,
})

// 所见模式光标点闪烁工厂实例化(800ms 周期,状态机)
dotBlinkApi = createDotBlink({
  intervalMs: 800,
  // perf 批次 I：失焦时给 .container 打标记，CSS 侧暂停闪烁动画，降低后台 CPU
  getHost: () => document.querySelector('.container') as HTMLElement | null,
})

// 启动期非关键模块延迟加载调度工厂实例化
// (Tabs / SplitPreview / SourceLineNumbers / LibraryResize / i18n / autoSave)
deferredStartupApi = createDeferredStartup({
  scheduleAfterFirstPaint,
  applyI18nUi,
  loadAutoSave: () => { try { void getAutoSave().loadFromStore() } catch {} },
})
// 边缘唤醒热区元素（非固定且隐藏时显示，鼠标靠近自动展开库）
let _libEdgeEl: HTMLDivElement | null = null
let _libFloatToggleEl: HTMLButtonElement | null = null
// 4 个 localStorage 工具(read/writeLibraryDockedFrom/ToLocalStorage + Side)由 utils/libraryPrefs 提供

let currentFilePath: string | null = null
// YAML Front Matter 当前缓存，仅用于渲染/所见模式，源码始终保留完整文本
let currentFrontMatter: string | null = null
// 全局“未保存更改”标记（供关闭时提示与扩展查询）
let dirty = false // 是否有未保存更改（此处需加分号，避免下一行以括号开头被解析为对 false 的函数调用）
// 暴露一个轻量只读查询函数，避免直接访问变量引起耦合
;(window as any).flymdIsDirty = () => dirty

function hasUnsavedChangesForExit(): boolean {
  try {
    const hasUnsavedTabs = (window as any).flymdHasUnsavedTabs
    if (typeof hasUnsavedTabs === 'function') {
      return dirty || !!hasUnsavedTabs()
    }
  } catch {}
  return dirty
}
// 自动保存句柄（通过模块化实现，避免 main.ts 膨胀）
let _autoSaveHandles: AutoSaveHandles | null = null
function getAutoSave(): AutoSaveHandles {
  if (!_autoSaveHandles) {
    _autoSaveHandles = initAutoSave({
      getDirty: () => dirty,
      getCurrentFilePath: () => currentFilePath,
      saveFile: () => saveFile(),
      canWriteFile: () => typeof writeTextFile === 'function',
      getStore: () => store,
    })
  }
  return _autoSaveHandles
}

// Recipes 引擎（定时/触发式 AI 任务，YAML 驱动）
// 设计见 docs/Task/Active/2026-11-01-scheduled-ai-recipes.md
//
// 注意：这里只做 **类型** 引入（编译期擦除，不产生运行时静态 import）。
// recipes 的 YAML 解析依赖 js-yaml，而 js-yaml chunk 不得进入入口静态闭包
// （见 scripts/check-entry-closure.mjs 的 NFR-2 门禁），所以引擎本体
// 在启动时按需动态加载。
import type { RecipesEngine } from './core/recipes/engine'

let _recipesEngine: RecipesEngine | null = null
let _recipesEnginePromise: Promise<RecipesEngine> | null = null
async function getRecipesEngine(): Promise<RecipesEngine> {
  if (_recipesEngine) return _recipesEngine
  if (!_recipesEnginePromise) {
    _recipesEnginePromise = (async () => {
      const mod = await import('./core/recipes/engine')
      const { getSecret } = await import('./core/secureStore')
      _recipesEngine = mod.initRecipesEngine({
        getStore: () => store,
        // AI 助手 apiKey 已迁到系统钥匙串，recipes 取配置时从这里 hydrate。
        getSecret: (key: string) => getSecret(key),
      })
      return _recipesEngine
    })()
  }
  return await _recipesEnginePromise
}

// 最近一次粘贴组合键：normal=Ctrl+V, plain=Ctrl+Shift+V；用于在 paste 事件中区分行为
let _lastPasteCombo: 'normal' | 'plain' | null = null

// 配置存储（使用 tauri store）
let store: Store | null = null
let uploaderEnabledSnapshot = false
// 配置备份（已拆分到 core/configBackup.ts）
import { CONFIG_BACKUP_VERSION, PLUGINS_DIR, SETTINGS_FILE_NAME, BACKUP_PREFIX_APPDATA, BACKUP_PREFIX_APPLOCAL, normalizeBackupPath, base64ToBytes, getSettingsBaseDir, collectConfigBackupFiles, resolveBackupPath, ensureParentDirsForBackup, clearDirectory, clearAppLocalDataForRestore, type ConfigBackupPayload } from './core/configBackup'
// 便携模式（已拆分到 core/portable.ts）
import { exportPortableBackupSilent, readPortableBackupPayload } from './core/portable'

async function isPortableModeEnabled(): Promise<boolean> {
  try {
    if (!store) return false
    const raw = await store.get('portableMode')
    return !!(raw as any)?.enabled
  } catch {
    return false
  }
}

async function setPortableModeEnabled(next: boolean): Promise<void> {
  try {
    if (!store) return
    const raw = ((await store.get('portableMode')) as any) || {}
    raw.enabled = next
    await store.set('portableMode', raw)
    await store.save()
  } catch {}
}

// 便携模式：导入备份（依赖 store，保留在 main.ts）
async function maybeAutoImportPortableBackup(): Promise<void> {
  try {
    // 先看当前环境是否真有导入必要，别每次启动都傻读一遍大备份文件
    const portableEnabled = await isPortableModeEnabled()

    // 检查当前配置中是否已有库配置（用于判断是否为“新环境首次运行”）
    let hasLibraries = false
    try {
      const libs = await getLibraries()
      hasLibraries = Array.isArray(libs) && libs.length > 0
    } catch {}

    // 触发自动导入的条件：
    //    - 情况 A：用户明确开启了便携模式（原有行为，保持不变）；
    //    - 情况 B：当前环境尚无库配置，但发现了便携备份（新机器首次运行单文件版时，自动从便携备份恢复）。
    if (!portableEnabled && hasLibraries) return

    // 到这里再去读备份，避免无意义的磁盘 IO 阻塞启动
    const payload = await readPortableBackupPayload()
    if (!payload) return

    await restoreConfigFromPayload(payload)
  } catch (err) {
    console.warn('[Portable] 自动导入异常', err)
  }
}

// 恢复配置（依赖 store，保留在 main.ts）
async function restoreConfigFromPayload(payload: ConfigBackupPayload): Promise<{ settings: boolean; pluginFiles: number }> {
  const files = Array.isArray(payload?.files) ? payload.files : []
  if (!files.length) throw new Error('备份文件为空')
  try {
    if (store) {
      await store.close()
    }
  } catch {}
  store = null
  try { bindSharedStore(null) } catch {}
  let pluginFiles = 0
  let hasSettings = false
  let hasAppDataScope = false
  let hasAppLocalScope = false
  for (const entry of files) {
    const normalized = normalizeBackupPath(entry?.path || '')
    if (!normalized) continue
    if (normalized === SETTINGS_FILE_NAME || normalized.startsWith(BACKUP_PREFIX_APPDATA + '/')) hasSettings = true
    if (normalized.startsWith(`${BACKUP_PREFIX_APPLOCAL}/${PLUGINS_DIR}`) || normalized.startsWith('flymd/')) pluginFiles++
    if (normalized.startsWith(BACKUP_PREFIX_APPDATA + '/')) hasAppDataScope = true
    if (normalized.startsWith(BACKUP_PREFIX_APPLOCAL + '/')) hasAppLocalScope = true
  }
  if (hasAppDataScope) {
    await clearDirectory(getSettingsBaseDir(), '')
  }
  if (hasAppLocalScope) {
    await clearAppLocalDataForRestore()
  } else if (pluginFiles > 0) {
    await pluginRuntimeProxy.removePluginDir(PLUGINS_DIR)
  }
  for (const entry of files) {
    const info = resolveBackupPath(entry?.path || '')
    if (!info) continue
    const data = base64ToBytes(entry?.data || '')
    await ensureParentDirsForBackup(info)
    await writeFile(info.relPath as any, data, { baseDir: info.baseDir } as any)
  }
  try {
    store = await Store.load(SETTINGS_FILE_NAME)
    await store?.save()
    try { bindSharedStore(store) } catch {}
  } catch {}
  return { settings: hasSettings, pluginFiles }
}
let _appLocalDataDirCached: string | null | undefined
async function getAppLocalDataDirCached(): Promise<string | null> {
  if (typeof _appLocalDataDirCached !== 'undefined') return _appLocalDataDirCached
  try {
    const mod: any = await import('@tauri-apps/api/path')
    if (mod && typeof mod.appLocalDataDir === 'function') {
      const dir = await mod.appLocalDataDir()
      if (dir && typeof dir === 'string') {
        _appLocalDataDirCached = dir.replace(/[\\/]+$/, '')
        return _appLocalDataDirCached
      }
    }
  } catch {}
  _appLocalDataDirCached = null
  return _appLocalDataDirCached
}

async function readUploaderEnabledState(): Promise<boolean> {
  try {
    if (!store) return uploaderEnabledSnapshot
    const up = await getUploaderRaw(store)
    if (up && typeof up === 'object') {
      uploaderEnabledSnapshot = !!(up as any).enabled
    }
    return uploaderEnabledSnapshot
  } catch {
    return uploaderEnabledSnapshot
  }
}

async function toggleUploaderEnabledFromMenu(): Promise<boolean> {
  uploaderEnabledSnapshot = await toggleUploaderEnabledFromMenuCore(
    {
      getStore: () => store,
      pluginNotice: (msg, level, ms) => pluginNotice(msg, level, ms),
    },
    uploaderEnabledSnapshot,
  )
  return uploaderEnabledSnapshot
}

async function handleManualSyncFromMenu(): Promise<void> {
  try {
    if (isTemporaryLibraryActive()) {
      pluginNotice('临时库不参与 WebDAV 同步', 'err', 2200)
      return
    }
    const result = await webdavSyncNow('manual')
    if (!result) {
      pluginNotice('同步失败', 'err', 2200)
      return
    }
    if (result.skipped) {
      pluginNotice('同步已跳过', 'ok', 1800)
      return
    }
    pluginNotice(`同步完成：上传${result.uploaded}，下载${result.downloaded}`, 'ok', 2200)
  } catch (err) {
    console.error('manual sync failed', err)
    const msg = (err && (err as any).message) ? (err as any).message : String(err || 'unknown')
    pluginNotice('同步失败：' + msg, 'err', 2600)
  }
}

async function handleOpenSyncLogFromMenu(): Promise<void> {
  try {
    await webdavOpenSyncLog()
  } catch (err) {
    console.error('open sync log failed', err)
    pluginNotice('打开同步日志失败', 'err', 2200)
  }
}

async function handleExportConfigFromMenu(): Promise<void> {
  try {
    if (store) {
      try { await store.save() } catch {}
    }
    const { files } = await collectConfigBackupFiles()
    if (!files.length) {
      pluginNotice('没有可导出的配置', 'err', 2200)
      return
    }
    const ts = formatBackupTimestamp(new Date())
    const defaultName = `flymd-config-${ts}.${CONFIG_BACKUP_FILE_EXT}`
    const target = await save({
      defaultPath: defaultName,
      filters: [{ name: 'flyMD 配置备份', extensions: [CONFIG_BACKUP_FILE_EXT, 'json'] }]
    } as any)
    if (!target) return
    const payload: ConfigBackupPayload = {
      version: CONFIG_BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      files
    }
    await writeTextFile(target, JSON.stringify(payload, null, 2))
    pluginNotice('配置与日志已完整导出', 'ok', 2200)
  } catch (err) {
    console.error('export config failed', err)
    const msg = (err && (err as any).message) ? (err as any).message : String(err || 'unknown')
    pluginNotice('导出配置失败：' + msg, 'err', 3000)
  }
}

async function handleImportConfigFromMenu(): Promise<void> {
  try {
    const picked = await open({
      filters: [{ name: 'flyMD 配置备份', extensions: [CONFIG_BACKUP_FILE_EXT, 'json'] }]
    } as any)
    const path = Array.isArray(picked) ? (picked[0] || '') : (picked || '')
    if (!path) return
    const text = await readTextFile(path)
    let payload: ConfigBackupPayload | null = null
    try {
      payload = JSON.parse(text) as ConfigBackupPayload
    } catch {
      throw new Error('备份文件损坏或格式不正确')
    }
    if (!payload || typeof payload.version !== 'number' || payload.version < 1 || !Array.isArray(payload.files)) {
      throw new Error('备份文件不兼容')
    }
    const confirmed = await ask('导入配置会清空并覆盖当前所有 flyMD 配置、扩展、日志与缓存数据，并需要重启后生效，是否继续？')
    if (!confirmed) return
    const result = await restoreConfigFromPayload(payload)
    const restoredMsg = result.settings ? '配置/日志已恢复' : '文件已恢复'
    pluginNotice(`${restoredMsg}，请重启应用以确保生效`, 'ok', 2600)
    const restart = await ask('导入完成，是否立即重启应用？')
    if (restart) {
      try { location.reload() } catch {}
    }
  } catch (err) {
    console.error('import config failed', err)
    const msg = (err && (err as any).message) ? (err as any).message : String(err || 'unknown')
    pluginNotice('导入配置失败：' + msg, 'err', 3200)
  }
}

async function togglePortableModeFromMenu(): Promise<void> {
  try {
    const enabled = await isPortableModeEnabled()
    const next = !enabled
    await setPortableModeEnabled(next)
    if (next) {
      // 显式提示：正在开启便携模式（导出配置可能需要时间）
      pluginNotice(t('portable.enabling') || '正在开启便携模式…', 'ok', 3000)
      await exportPortableBackupSilent()
      pluginNotice(t('portable.enabled') || '便携模式已开启，所有配置写入根目录方便携带', 'ok', 2000)
    } else {
      pluginNotice(t('portable.disabled') || '便携模式已关闭', 'ok', 2000)
    }
  } catch (err) {
    console.error('toggle portable mode failed', err)
    pluginNotice(t('portable.toggleFail') || '切换便携模式失败', 'err', 2200)
  }
}

async function buildBuiltinContextMenuItems(ctx: ContextMenuContext): Promise<ContextMenuItemConfig[]> {
  const items: ContextMenuItemConfig[] = []
  const tempLibraryActive = isTemporaryLibraryActive()
  const syncCfg = tempLibraryActive ? null : await (async () => { try { return await getWebdavSyncConfig() } catch { return null as any } })()
  const syncEnabled = !tempLibraryActive && !!syncCfg?.enabled
  const syncConfigured = !tempLibraryActive && await (async () => { try { return await isWebdavConfiguredForActiveLibrary() } catch { return false } })()
  let syncTooltip = ''
  if (tempLibraryActive) syncTooltip = '临时库不参与 WebDAV 同步'
  else if (!syncConfigured) syncTooltip = t('sync.tooltip.notConfigured') || '当前库未配置 WebDAV，同步已禁用'
  else if (!syncEnabled) syncTooltip = t('sync.tooltip.disabled') || '已配置 WebDAV，但同步未启用'
  // 编辑器内置：纯文本粘贴（忽略 HTML / 图片 等富文本）
  items.push({
    label: t('ctx.pastePlain') || '纯文本粘贴',
    icon: '📋',
    tooltip: '忽略 HTML/图片 等富文本，仅插入纯文本内容',
    condition: (c) => c.mode === 'edit' || c.mode === 'wysiwyg',
    onClick: async () => {
      try {
        let text = ''
        try {
          const nav = navigator as any
          if (nav.clipboard && typeof nav.clipboard.readText === 'function') {
            text = await nav.clipboard.readText()
          }
        } catch {}
        if (!text) {
          try {
            alert('无法读取剪贴板内容，请使用 Ctrl+Shift+V 进行纯文本粘贴')
          } catch {}
          return
        }
        const env: PlainPasteEnv = {
          insertAtCursor: (t) => editorInsertApi?.insertAtCursor(t),
          isPreviewMode: () => mode === 'preview',
          isWysiwygMode: () => wysiwyg,
          renderPreview: async () => scheduleRenderPreview(),
          scheduleWysiwygRender: () => scheduleWysiwygRender(),
        }
        await applyPlainTextPaste(text, env)
      } catch {}
    },
  })
  // 编辑器内置:复制选中内容(纯文本到系统剪贴板)
  // 无选区时置灰可见,不隐藏,符合桌面右键菜单惯例;
  // selectedText 由 buildContextMenuContext 统一三种模式(edit/preview/wysiwyg)填充。
  items.push({
    label: t('ctx.copySelection') || '复制选中内容',
    icon: '📑',
    tooltip: '将当前选中的文本复制到系统剪贴板(纯文本)',
    disabled: !ctx.selectedText,
    onClick: async () => {
      // 二次校验:即便渲染时 selectedText 非空,菜单点击瞬间也可能被清空
      const text = ctx.selectedText
      if (!text) return
      const ok = await copyTextToClipboard(text)
      pluginNotice(
        ok ? `已复制 ${text.length} 个字符` : '复制失败:无法写入剪贴板',
        ok ? 'ok' : 'err',
        1800,
      )
    },
  })
  items.push({
    label: '打印',
    icon: '🖨️',
    tooltip: '以阅读模式渲染并打印当前文档（不包含 UI/通知）',
    onClick: async () => { await printCurrentDoc() },
  })
  items.push({
    label: t('ctx.copyRichEmbed') || '复制为富文本（内嵌图片）',
    icon: '📄',
    tooltip: '将当前选区复制为 HTML 富文本，并尽量把图片内嵌为 data: URL（可能受 CORS/鉴权影响）',
    condition: (c) => {
      if (c.mode !== 'preview') return false
      const root = document.querySelector('.preview') as HTMLElement | null
      if (!root) return false
      return hasSelectionInside(root)
    },
    onClick: async () => {
      try {
        const root = document.querySelector('.preview') as HTMLElement | null
        if (!root) return
        const r = await copySelectionAsRichHtmlWithEmbeddedImages(root)
        if (!r.ok) {
          pluginNotice('复制失败：无法写入剪贴板（可能是权限/格式不支持）', 'err', 2600)
          return
        }
        const tip = r.totalImages > 0 ? `（图片内嵌 ${r.embeddedImages}/${r.totalImages}）` : ''
        pluginNotice('已复制为富文本' + tip, 'ok', 2000)
      } catch {
        pluginNotice('复制失败', 'err', 2200)
      }
    },
  })
  items.push({
    label: t('sync.now') || '立即同步',
    icon: '🔁',
    tooltip: syncTooltip || undefined,
    disabled: tempLibraryActive || !syncEnabled || !syncConfigured,
    onClick: async () => { await handleManualSyncFromMenu() }
  })
  items.push({
    label: t('sync.openlog') || '打开同步日志',
    icon: '📘',
    onClick: async () => { await handleOpenSyncLogFromMenu() }
  })
  const enabled = await readUploaderEnabledState()
  items.push({
    label: t('menu.uploader') || '图床上传',
    note: enabled ? '已开启' : '未开启',
    icon: '🖼️',
    onClick: async () => { await toggleUploaderEnabledFromMenu() }
  })
  // 右键图片：手动上传当前图片到图床（不依赖全局开关）
  try {
    const target = ctx.targetElement as HTMLElement | undefined | null
    const img = target?.closest('img') as HTMLImageElement | null
    if (img && (ctx.mode === 'preview' || ctx.mode === 'wysiwyg')) {
      items.push({
        label: t('ctx.copyImage') || '复制图片',
        icon: '🖼️',
        tooltip: '复制图片本体到剪贴板（部分远程图片可能因 CORS/鉴权失败）',
        onClick: async (c) => {
          const el = c.targetElement as HTMLElement | null
          const im = el?.closest('img') as HTMLImageElement | null
          if (!im) return
          const ok = await copyImageFromDom(im)
          pluginNotice(ok ? '图片已复制' : '复制图片失败', ok ? 'ok' : 'err', 2200)
        },
      })
      items.push({
        label: t('ctx.copyImageLink') || '复制图片链接',
        icon: '🔗',
        onClick: async (c) => {
          const el = c.targetElement as HTMLElement | null
          const im = el?.closest('img') as HTMLImageElement | null
          if (!im) return
          const link = getImageLinkForCopy(im)
          const ok = await copyTextToClipboard(link)
          pluginNotice(ok ? '图片链接已复制' : '复制失败', ok ? 'ok' : 'err', 2200)
        },
      })
      items.push({
        label: '上传此图片到图床',
        icon: '☁️',
        tooltip: '即使关闭自动图床，也可单独上传当前图片；上传后会生成 Markdown 并复制到剪贴板',
        onClick: async (c) => {
          await uploadImageFromContextMenu(c)
        },
      })
    }
  } catch {}

  // 所见模式：表格右键菜单（添加行/列、删除行/列）
  try {
    if (ctx.mode === 'wysiwyg') {
      const target = ctx.targetElement as HTMLElement | undefined | null
      const cell = target?.closest?.('td,th') as HTMLElement | null
      if (cell) {
        // 表头行上方无法插入行（GFM 要求表头行为首行）——与命令守卫同源判定
        const isHeaderCell = wysiwygV2IsHeaderCell(cell)
        const addRowAboveDisabledTip = t('ctx.table.addRowAboveDisabled') || '表头行上方无法添加行'
        items.push({
          label: t('ctx.table.addRowAbove') || '添加行（上方）',
          icon: '➕',
          tooltip: isHeaderCell ? addRowAboveDisabledTip : '在当前行上方插入一行',
          disabled: isHeaderCell,
          onClick: (c) => {
            try { wysiwygV2InsertTableRowAbove((c.targetElement as any) || null) } catch {}
          },
        })
        items.push({
          label: t('ctx.table.addRowBelow') || '添加行（下方）',
          icon: '➕',
          tooltip: '在当前行下方插入一行',
          onClick: (c) => {
            try { wysiwygV2InsertTableRowBelow((c.targetElement as any) || null) } catch {}
          },
        })
        items.push({
          label: t('ctx.table.addColumnLeft') || '添加列（左侧）',
          icon: '⬅️',
          tooltip: '在当前列左侧插入一列',
          onClick: (c) => {
            try { wysiwygV2InsertTableColumnLeft((c.targetElement as any) || null) } catch {}
          },
        })
        items.push({
          label: t('ctx.table.addColumnRight') || '添加列（右侧）',
          icon: '➡️',
          tooltip: '在当前列右侧插入一列',
          onClick: (c) => {
            try { wysiwygV2InsertTableColumnRight((c.targetElement as any) || null) } catch {}
          },
        })
        items.push({
          label: t('ctx.table.deleteRow') || '删除行',
          icon: '🗑️',
          tooltip: t('ctx.table.deleteRow.tip') || '删除当前单元格所在行',
          onClick: (c) => {
            try { wysiwygV2DeleteTableRow((c.targetElement as any) || null) } catch {}
          },
        })
        items.push({
          label: t('ctx.table.deleteColumn') || '删除列',
          icon: '🗑️',
          tooltip: t('ctx.table.deleteColumn.tip') || '删除当前单元格所在列',
          onClick: (c) => {
            try { wysiwygV2DeleteTableColumn((c.targetElement as any) || null) } catch {}
          },
        })
      }
    }
  } catch {}
  return items
}

// ============ 右键菜单系统 ============

// 构建右键菜单上下文
function getContextMenuDeps(): ContextMenuDeps {
  return {
    editor,
    // main.ts 顶层 mode 是 Mode 联合类型,这里窄化到 ContextMenuMode 三个字面量
    mode: mode as ContextMenuMode,
    currentFilePath,
    wysiwygV2Active,
    wysiwygV2GetSelectedText,
  }
}

// 初始化右键菜单监听
let _contextMenuListenerInitialized = false
function initContextMenuListener() {
  if (_contextMenuListenerInitialized) return
  _contextMenuListenerInitialized = true
  try {
    // 监听编辑器的右键事件
    editor.addEventListener('contextmenu', (e) => {
      if (e.shiftKey) return
      try { e.preventDefault() } catch {}
      const ctx = buildContextMenuContext(e, getContextMenuDeps())
      void showContextMenu(e.clientX, e.clientY, ctx, {
        pluginItems: getPluginCtxItemsSafe(),
        buildBuiltinItems: buildBuiltinContextMenuItems,
      })
    })

    // 监听预览区域的右键事件
    const preview = document.querySelector('.preview') as HTMLElement
    if (preview) {
      preview.addEventListener('contextmenu', (e) => {
        if (e.shiftKey) return
        try { e.preventDefault() } catch {}
        const ctx = buildContextMenuContext(e, getContextMenuDeps())
        void showContextMenu(e.clientX, e.clientY, ctx, {
          pluginItems: getPluginCtxItemsSafe(),
          buildBuiltinItems: buildBuiltinContextMenuItems,
        })
      })
    }

    document.addEventListener('contextmenu', (e) => {
      if (!wysiwygV2Active) return
      if (e.shiftKey) return
      const root = document.getElementById('md-wysiwyg-root') as HTMLElement | null
      if (!root || !root.contains(e.target as Node)) return
      try { e.preventDefault() } catch {}
      const ctx = buildContextMenuContext(e, getContextMenuDeps())
      void showContextMenu(e.clientX, e.clientY, ctx, {
        pluginItems: getPluginCtxItemsSafe(),
        buildBuiltinItems: buildBuiltinContextMenuItems,
      })
    }, true)
  } catch (err) {
    console.error('初始化右键菜单监听失败:', err)
  }
}

// 文档阅读/编辑位置持久化（最小实现）
// 实现已抽离到 core/docPosition.ts；此处仅做依赖注入与 call site 包装
const _docPos = createDocPositionStore({
  getStore: () => store,
  getCurrentFilePath: () => currentFilePath,
  getEditor: () => editor,
  getPreview: () => preview,
  getMode: () => (wysiwyg ? 'wysiwyg' : mode),
  refreshStatus: () => { try { titlebarStatusApi?.refreshStatus() } catch {} },
})
async function saveCurrentDocPosNow() { await _docPos.saveNow() }
function scheduleSaveDocPos() { _docPos.scheduleSave() }
async function restoreDocPosIfAny(path?: string) { await _docPos.restore(path) }

// ============ 右键菜单系统结束 ============

// 日志系统（已拆分到 core/logger.ts）
import { appendLog, logInfo, logWarn, logDebug } from './core/logger'
// Office 预览缓存路径判定（纯函数）：锁定阅读模式/只读保存的守卫依据
import { isOfficePreviewCachePath } from './core/officePreviewPath'
// 视觉列号工具(calcVisualColumn/offsetForVisualColumn/advanceVisualColumn)
// 已抽离到 src/utils/visualColumn.ts,仅 src/modes/wysiwygCaret.ts 复用,main.ts 无引用。
import { splitYamlFrontMatter } from './core/frontMatter'
import { resolvePreviewLocalDocPath } from './utils/previewPath'
import { scanTaskList, hasTaskListCandidate } from './plugins/markdownItTaskList'
import { onCalloutFoldClick, onCalloutCopyClick } from './plugins/calloutPreviewEvents'
import {
  buildContextMenuContext,
  buildContextMenuContextForPalette,
  type ContextMenuDeps,
  type ContextMenuMode,
} from './ui/contextMenuContext'
import { getRecentFiles as getRecent, pushRecentFile as pushRecent, getLibraryCurrentFile } from './core/recentFiles'
import {
  clearOutlineHeadsCache,
  cssEscapeCompat,
  ensureOutlineHeadsCacheFromCtx,
} from './ui/outlineHeadsCache'
import { confirmDialog } from './ui/confirmDialog'
import { initCodeWrap } from './core/codeWrap'
import { setLibraryScopeCache, getLibraryScope, readLibraryConfig, resolveStoredLibraryPath } from './core/libraryConfig'
import { pickLibraryRoot as pickLibraryRootNative } from './core/libraryScope'

// 统一确认弹框：使用应用内弹窗，居中于窗口并跟随主题；
// 原生 ask 的位置由窗口管理器决定（部分 Linux WM 会落在左上角），不再使用。
async function confirmNative(message: string, title = '确认') : Promise<boolean> {
  try {
    return await confirmDialog(message, title)
  } catch {
    // 最安全的默认：不执行破坏性操作
    return false
  }
}

function showError(msg: string, err?: unknown) {
  void appendLog('ERROR', msg, err)
  // 组装一次文本、查询一次元素、写入一次。
  // 此前这里先写 `错误: msg`，紧接着又被一个 IIFE 用 `错误: msg - detail`
  // 无条件覆盖 —— 两次 getElementById + 两次 textContent 赋值都白做。
  let text = `错误: ${msg}`
  try {
    const detail = (err instanceof Error)
      ? err.message
      : (typeof err === 'string' ? err : (err ? JSON.stringify(err) : ''))
    if (detail) text += ` - ${detail}`
  } catch {}
  try {
    if (statusBar) statusBar.setMessage(text)
    else console.error('错误:', msg, err)
  } catch {
    console.error('错误:', msg, err)
  }
}

function guard<T extends (...args: any[]) => any>(fn: T) {
  return (...args: Parameters<T>) => {
    try {
      const r = fn(...args)
      if (r && typeof (r as any).then === 'function') {
        ;(r as Promise<any>).catch((e) => showError('处理事件失败', e))
      }
    } catch (e) {
      showError('处理事件异常', e)
    }
  }
}

// UI 结构搭建
const app = document.getElementById('app')!
app.innerHTML = `
  <aside class="ribbon" id="ribbon">
    <div class="ribbon-libs" id="ribbon-libs"></div>
    <div class="ribbon-divider" id="ribbon-libs-divider"></div>
    <div class="ribbon-top">
      <button class="ribbon-btn" id="btn-filetree" title="${t('lib.toggle')}">${ribbonIcons.folder}</button>
      <button class="ribbon-btn" id="btn-open" title="${t('menu.file')}">${ribbonIcons.fileText}</button>
      <button class="ribbon-btn" id="btn-filewatch" title="${t('menu.filewatchPrefs')} (Ctrl+Shift+W)">${ribbonIcons.eye}</button>
      <button class="ribbon-btn" id="btn-mode" title="${t('menu.mode')}">${ribbonIcons.layout}</button>
      <button class="ribbon-btn" id="btn-plugins" title="${t('menu.plugins')}">${ribbonIcons.menu}</button>
      <button class="ribbon-btn" id="btn-update" title="${t('menu.update')}">${ribbonIcons.refreshCw}</button>
      <button class="ribbon-btn" id="btn-about" title="${t('menu.about')}">${ribbonIcons.info}</button>
    </div>
    <div class="ribbon-bottom">
      <button class="ribbon-btn" id="btn-theme" title="${t('menu.theme.tooltip')}">${ribbonIcons.settings}</button>
      <button class="ribbon-btn" id="btn-extensions" title="${t('menu.extensions')}">${ribbonIcons.grid}</button>
      <button class="ribbon-btn" id="btn-lang" title="${t('menu.language')}">${ribbonIcons.type}</button>
    </div>
  </aside>
  <main class="main-content">
    <div class="tabbar-row" id="tabbar-row">
      <div class="tabbar-placeholder" id="tabbar-placeholder"></div>
      <div class="filename" id="filename">${t('filename.untitled')}</div>
      <div class="window-controls" id="window-controls">
        <button class="window-btn window-minimize" id="window-minimize" title="最小化"><svg viewBox="0 0 10 10"><path d="M0 5h10" stroke="currentColor" stroke-width="1"/></svg></button>
        <button class="window-btn window-maximize" id="window-maximize" title="最大化"><svg viewBox="0 0 10 10"><rect x="1" y="1" width="8" height="8" stroke="currentColor" stroke-width="1" fill="none"/></svg></button>
        <button class="window-btn window-close" id="window-close" title="关闭"><svg viewBox="0 0 10 10"><path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" stroke-width="1"/></svg></button>
      </div>
    </div>
    <div class="focus-trigger-zone" id="focus-trigger-zone"></div>
    <div class="container">
      <textarea id="editor" class="editor" spellcheck="false" placeholder="${t('editor.placeholder')}"></textarea>
      <div id="preview" class="preview hidden"></div>
      <div class="statusbar" id="statusbar">
        <div class="statusbar-left" id="statusbar-left">
          <div class="filepath-badge" id="filepath-badge"></div>
        </div>
        <div class="statusbar-msg" id="status" role="status" aria-live="polite"></div>
        <div class="statusbar-right" id="statusbar-right" aria-hidden="true">
          <span class="statusbar-item" id="statusbar-pos"></span>
          <span class="statusbar-item" id="statusbar-chars"></span>
          <span class="statusbar-item" id="statusbar-dirty" data-dirty="0"></span>
          <span class="statusbar-item" id="statusbar-zoom"></span>
        </div>
      </div>
      <div class="notification-container" id="notification-container"></div>
      <div class="status-zoom" id="status-zoom"><span id="zoom-label">100%</span> <button id="zoom-reset" title="重置缩放">重置</button></div>
    </div>
    <!-- 旧按钮保留但隐藏，避免破坏现有逻辑引用 -->
    <div class="menu-item" id="btn-new" style="display:none;" title="${t('file.new')} (Ctrl+N)">${t('file.new')}</div>
    <div class="menu-item" id="btn-save" style="display:none;" title="${t('file.save')} (Ctrl+S)">${t('file.save')}</div>
    <div class="menu-item" id="btn-saveas" style="display:none;" title="${t('file.saveas')} (Ctrl+Shift+S)">${t('file.saveas')}</div>
    <div class="menu-item" id="btn-toggle" style="display:none;" title="${t('mode.edit')}/${t('mode.read')} (Ctrl+E)">${t('mode.read')}</div>
  </main>
`
// 状态栏控制器：状态栏 DOM 由上面的模板注入,此处创建控制器
try { statusBar = createStatusBar() } catch {}

// 退出时释放定时器与观察器
try { window.addEventListener('pagehide', () => { try { statusBar?.dispose() } catch {} }) } catch {}

try { logInfo('打点:DOM就绪') } catch {}

// 性能标记：DOM 就绪
performance.mark('flymd-dom-ready')

// 初始化平台适配（Android 支持）
initPlatformIntegration().catch((e) => console.error('[Platform] Initialization failed:', e))
// 初始化平台类（用于 CSS 平台适配，Windows 显示窗口控制按钮）
try { platformInitApi?.initPlatformClass() } catch {}
// Windows 透明窗口拖动残影/白条兜底
try { windowsCompositorPokeApi.start() } catch {}
// 应用已保存主题并挂载主题 UI
try { applySavedTheme() } catch {}
try { initThemeUI() } catch {}
// 将专注模式切换函数暴露到全局，供主题面板调用
;(window as any).flymdToggleFocusMode = async (enabled: boolean) => {
  try {
    await toggleFocusMode(enabled, store)
    try { updateFocusSidebarBg() } catch {}
  } catch {}
}
// 将紧凑标题栏切换函数暴露到全局，供主题面板调用
;(window as any).flymdSetCompactTitlebar = async (enabled: boolean) => {
  try {
    await setCompactTitlebar(enabled, store, true)
  } catch {}
}
// 初始化专注模式事件
try { initFocusModeEvents() } catch {}
// 初始化窗口拖拽（为 mac / Linux 上的紧凑标题栏补齐拖动支持）
try { platformInitApi?.initWindowDrag() } catch {}
// 初始化窗口边缘 resize（decorations: false 时提供窗口调整大小功能）
try { windowResizeApi.init() } catch {}
// 恢复专注模式状态（需要等 store 初始化后执行，见下方 store 初始化处）

const editor = document.getElementById('editor') as HTMLTextAreaElement
const preview = document.getElementById('preview') as HTMLDivElement
const filepathBadge = document.getElementById('filepath-badge') as HTMLDivElement
// 点击路径徽章：复制当前文件完整路径
filepathBadge.addEventListener('click', () => {
  void (async () => {
    if (!currentFilePath) return
    const ok = await copyTextToClipboardRobust(currentFilePath)
    pluginNotice(ok ? '已复制路径' : '复制失败', ok ? 'ok' : 'err', 1800)
  })()
})
let _previewLinkEventsBound = false

async function openPreviewLocalDoc(filePath: string, openInNewTab: boolean): Promise<void> {
  const win = window as any
  if (openInNewTab && typeof win.flymdOpenFile === 'function') {
    await win.flymdOpenFile(filePath)
    return
  }
  if (typeof win.flymdOpenFileOriginal === 'function') {
    try {
      win.__flymdOpenFileInternal = true
      await win.flymdOpenFileOriginal(filePath)
    } finally {
      try { win.__flymdOpenFileInternal = false } catch {}
    }
    return
  }
  await openFile2(filePath)
}

try { ensurePreviewLinkHandlingBound() } catch {}

function ensurePreviewLinkHandlingBound(): void {
  if (_previewLinkEventsBound || !preview) return
  preview.addEventListener('click', (ev) => {
    void (async () => {
      try {
        if (ev.defaultPrevented || ev.button !== 0) return
        const targetNode = ev.target as Node | null
        const targetEl = targetNode instanceof Element ? targetNode : targetNode?.parentElement
        const link = targetEl?.closest('a[href]') as HTMLAnchorElement | null
        if (!link || !preview.contains(link)) return

        const href = String(link.getAttribute('href') || '').trim()
        if (!href) return
        if (isPreviewHashLink(href)) {
          if (_virtualPreview?.isActive) {
            ev.preventDefault()
            try { ev.stopPropagation() } catch {}
            const id = normalizePreviewAnchorText(href.slice(1))
            void _virtualPreview.scrollToAnchor(id)
            return
          }
          if (scrollPreviewAnchorIntoView(href, preview)) {
            ev.preventDefault()
            try { ev.stopPropagation() } catch {}
          }
          return
        }

        const resolvedPath = resolvePreviewLocalDocPath(href, currentFilePath)
        if (!resolvedPath) {
          // 非本地文档链接一律不允许在 WebView 内导航：
          // - 绝对/协议相对/未知 scheme（含 //evil、ftp:、custom:）先 preventDefault；
          // - 可识别的 web/mailto/tel 交给系统浏览器；协议相对统一补 https:。
          if (isAbsoluteNonLocalHref(href)) {
            ev.preventDefault()
            try { ev.stopPropagation() } catch {}
          }
          const externalUrl = normalizeExternalWebUrl(href)
          if (externalUrl) {
            try {
              await openUrl(externalUrl)
            } catch (err) {
              showError('打开链接失败', err)
            }
          }
          return
        }

        ev.preventDefault()
        try { ev.stopPropagation() } catch {}

        if (!(await exists(resolvedPath))) {
          showError(`链接目标不存在: ${resolvedPath}`)
          return
        }

        await openPreviewLocalDoc(resolvedPath, !!(ev.ctrlKey || ev.metaKey))
      } catch (err) {
        showError('打开链接失败', err)
      }
    })()
  }, true)
  _previewLinkEventsBound = true
}
// 编辑器底部 padding 的“基线值”（从 CSS 计算得到，包含文末留白）
let _editorPadBottomBasePx = 40
try { _editorPadBottomBasePx = parseFloat(window.getComputedStyle(editor).paddingBottom || '40') || 40 } catch {}

function ensurePreviewHosts(): { mdHost: HTMLDivElement; pdfHost: HTMLDivElement } {
  try {
    const mdExisting = preview.querySelector('#preview-md-host') as HTMLDivElement | null
    const pdfExisting = preview.querySelector('#preview-pdf-host') as HTMLDivElement | null
    if (mdExisting && pdfExisting) {
      return { mdHost: mdExisting, pdfHost: pdfExisting }
    }

    const mdHost = mdExisting || document.createElement('div')
    mdHost.id = 'preview-md-host'
    mdHost.className = 'preview-md-host'
    mdHost.style.width = '100%'
    mdHost.style.minHeight = '100%'

    const pdfHost = pdfExisting || document.createElement('div')
    pdfHost.id = 'preview-pdf-host'
    pdfHost.className = 'preview-pdf-host'
    pdfHost.style.width = '100%'
    pdfHost.style.height = '100%'

    // 若 preview 已经被旧逻辑写入过内容，把现有节点迁移到 mdHost，避免“丢预览”
    if (!mdExisting && !pdfExisting) {
      const nodes = Array.from(preview.childNodes)
      if (nodes.length > 0) {
        nodes.forEach((n) => mdHost.appendChild(n))
      }
      preview.appendChild(mdHost)
      preview.appendChild(pdfHost)
    } else {
      if (!mdExisting) preview.appendChild(mdHost)
      if (!pdfExisting) preview.appendChild(pdfHost)
    }

    return { mdHost, pdfHost }
  } catch {
    // 极端兜底：不破坏现有行为
    const mdHost = document.createElement('div')
    mdHost.id = 'preview-md-host'
    const pdfHost = document.createElement('div')
    pdfHost.id = 'preview-pdf-host'
    return { mdHost, pdfHost }
  }
}

function setPreviewKind(kind: 'md' | 'pdf') {
  const { mdHost, pdfHost } = ensurePreviewHosts()
  if (kind === 'md') {
    mdHost.style.display = ''
    pdfHost.style.display = 'none'
  } else {
    closeReadingPreview()
    mdHost.style.display = 'none'
    pdfHost.style.display = ''
  }
}

function prunePdfViewCache(keepKey: string) {
  try {
    if (_pdfViewCache.size <= PDF_VIEW_CACHE_MAX) return
    const entries = Array.from(_pdfViewCache.entries()).sort((a, b) => (a[1].lastActiveAt - b[1].lastActiveAt))
    for (const [k, v] of entries) {
      if (_pdfViewCache.size <= PDF_VIEW_CACHE_MAX) break
      if (k === keepKey) continue
      try { v.iframe.src = 'about:blank' } catch {}
      try { v.wrap.remove() } catch {}
      _pdfViewCache.delete(k)
    }
  } catch {}
}

// 初始化预览宿主容器（Markdown / PDF 分离），避免互相覆盖导致 PDF 反复重载
try { ensurePreviewHosts(); setPreviewKind('md') } catch {}
// 窗口控制按钮（紧凑标题栏模式使用）
try {
  const minBtn = document.getElementById('window-minimize') as HTMLButtonElement | null
  const maxBtn = document.getElementById('window-maximize') as HTMLButtonElement | null
  const closeBtn = document.getElementById('window-close') as HTMLButtonElement | null
  const svgMaximize = '<svg viewBox="0 0 10 10"><rect x="1" y="1" width="8" height="8" stroke="currentColor" stroke-width="1" fill="none"/></svg>'
  const svgRestore = '<svg viewBox="0 0 10 10"><rect x="3" y="1" width="6" height="6" stroke="currentColor" stroke-width="1" fill="none"/><rect x="1" y="3" width="6" height="6" stroke="currentColor" stroke-width="1" fill="none"/></svg>'
  const applyMainWindowMaximizedState = (isMaximized: boolean) => {
    if (!maxBtn) return
    maxBtn.innerHTML = isMaximized ? svgRestore : svgMaximize
    maxBtn.title = isMaximized ? '还原' : '最大化'
  }
  if (minBtn) {
    minBtn.addEventListener('click', async () => {
      try { await getCurrentWindow().minimize() } catch {}
    })
  }
  if (maxBtn) {
    applyMainWindowMaximizedState(false)
    maxBtn.addEventListener('click', async () => {
      try {
        const win = getCurrentWindow()
        const isMax = await win.isMaximized()
        if (isMax) {
          await win.unmaximize()
          applyMainWindowMaximizedState(false)
          // body.window-maximized 会禁用全部 resize 手柄,必须与真实状态同步,
          // 否则「还原」后 class 仍留着 → 手柄永久 pointer-events:none → 窗口再也调不了大小
          windowResizeApi.applyMaximizedState(false)
        } else {
          await win.maximize()
          applyMainWindowMaximizedState(true)
          windowResizeApi.applyMaximizedState(true)
        }
      } catch {}
    })
    if (isTauriRuntime()) {
      void bindWindowMaximizedState(getCurrentWindow, applyMainWindowMaximizedState)
    }
  }
  if (closeBtn) {
    // 关闭按钮不再走 win.close() → onCloseRequested 的默认链路；
    // 改为 emit 事件，让 listen 回调统一调用 performExit()，
    // 与 Cmd+Q 路径保持一致，避免 DOM 事件回调直接触发退出导致的卡死。
    // 延迟到下一事件循环 emit：让当前 click 事件及 Rust 鼠标事件先处理完毕，
    // 防止在 macOS 上 IPC 与原生窗口事件并发导致的卡死。
    closeBtn.addEventListener('click', () => {
      setTimeout(() => {
        try { void getCurrentWindow().emit('flymd://request-close', {}) } catch {}
      }, 0)
    })
  }
} catch {}
// 任务列表：扫描与回写（阅读模式）
let _taskMapLast: Array<{ line: number; ch: number }> = []
let _taskSourceLast = ''
let _taskEventsBound = false
let _calloutFoldEventsBound = false
let _calloutCopyEventsBound = false

try {
  // 便签快速待办：编辑框失焦或按下回车后自动返回阅读模式（仅在从阅读模式触发的待办插入场景生效）
  editor.addEventListener('blur', () => {
    if (!stickyNoteMode || !stickyTodoAutoPreview) return
    void maybeAutoReturnStickyPreview()
  })
  editor.addEventListener('keydown', (e: KeyboardEvent) => {
    if (!stickyNoteMode || !stickyTodoAutoPreview) return
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      // 不干扰原有回车行为，只在事件后异步切回阅读模式
      setTimeout(() => { void maybeAutoReturnStickyPreview() }, 0)
    }
  })
} catch {}

function onTaskCheckboxChange(ev: Event) {
  try {
    if (wysiwyg) return
    const el = ev.target as HTMLInputElement | null
    if (!el || el.type !== 'checkbox') return
    if (!(el.classList && el.classList.contains('task-list-item-checkbox'))) return
    const id = Number((el as any).dataset?.taskId ?? -1)
    if (!Number.isFinite(id) || id < 0) return
    const m = _taskMapLast[id]
    const content = String((editor as HTMLTextAreaElement).value || '')
    // 源码修改到下一次预览挂载之间，旧复选框的行号可能已经失效。
    if (!m || _taskSourceLast !== content) {
      ev.preventDefault()
      return
    }
    const lines = content.split('\n')
    const ln = lines[m.line] || ''
    const idx = m.ch >>> 0
    if (!(idx > 0 && idx < ln.length)) return
    const before = ln.slice(0, idx)
    const after = ln.slice(idx + 1)
    const nextCh = el.checked ? 'x' : ' '
    if (ln[idx] === nextCh) return
    lines[m.line] = before + nextCh + after
    _taskSourceLast = lines.join('\n')
    editor.value = _taskSourceLast
    dirty = true
    try { titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
    // 立即更新删除线样式（无需等待 renderPreview）
    try {
      const listItem = el.closest('li.task-list-item') as HTMLElement | null
      if (listItem) {
        if (el.checked) {
          listItem.style.textDecoration = 'line-through'
          listItem.style.opacity = '0.65'
        } else {
          listItem.style.textDecoration = ''
          listItem.style.opacity = ''
        }
      }
    } catch {}
    try { scheduleRenderPreview() } catch {}
    try { if (currentFilePath) { void saveFile() } else { void saveAs() } } catch {}
  } catch {}
}
/** 清空状态栏中槽的瞬态消息(不触碰右侧常驻统计) */
function clearStatusMessage(): void {
  try { statusBar?.clearMessage() } catch {}
}

// 缩放百分比接入状态栏：core/uiZoom 在缩放变化时派发 flymd:uiZoom:changed
try {
  const syncZoom = (): void => {
    try {
      const scale = getUiZoom()
      statusBar?.setZoom(Math.round(scale * 100) + '%')
    } catch {}
  }
  window.addEventListener('flymd:uiZoom:changed', syncZoom)
  syncZoom()
} catch {}

/**
 * 源码编辑器当前是否可见。
 * 决定状态栏是否显示「行/列」:阅读模式与所见模式没有光标语义。
 * 分屏模式(源码+阅读并排)源码仍可见 → 显示行/列。
 */
function isSourceEditorVisible(): boolean {
  try {
    const container = document.querySelector('.container') as HTMLElement | null
    if (!container) return false
    if (container.classList.contains('wysiwyg-v2')) return false
    const preview = document.getElementById('preview')
    const previewVisible = !!preview && !preview.classList.contains('hidden')
    if (previewVisible && !container.classList.contains('split-preview')) return false
    return true
  } catch {
    return false
  }
}

// 大纲面板子系统(Markdown / WYSIWYG / PDF 三路径)
const outlineApi = createOutline({
  getCurrentFilePath: () => currentFilePath,
  getEditor: () => editor,
  getWysiwyg: () => wysiwyg,
  getMode: () => mode,
  getPdfIframe: () => _currentPdfIframe,
  getPdfSrcUrl: () => _currentPdfSrcUrl,
  getOutlineLayout: () => outlineLayout,
  getOutlineLastSignature: () => _outlineLastSignature,
  setOutlineLastSignature: (s) => { _outlineLastSignature = s },
  shouldUpdateOutlinePanel,
  syncDetachedOutlineVisibility,
  notifyWorkspaceLayoutChanged,
  applyOutlineDockUi,
  setOutlineHasContent,
  getOutlineDocked,
  clearOutlineHeadsCache,
  ensureOutlineHeadsCacheFromCtx,
  cssEscapeCompat,
  makePreviewHeadingId,
  readFile,
  stat,
  logDebug,
  logWarn,
})

// WYSIWYG 自动换行(代码围栏 / 行内数学)工厂实例化
// 注：返回的 handle 原本存在 wysiwygAutoNewlinesApi，但该变量从未被读取，故只保留
// 实例化调用本身（内部会注册事件监听，不能删）。
createWysiwygAutoNewlines({
  getWysiwyg: () => wysiwyg,
  getEditor: () => editor,
  getDirty: () => dirty,
  setDirty: (v) => { dirty = v },
  getHoldFence: () => wysiwygHoldFenceUntilEnter,
  setHoldFence: (v) => { wysiwygHoldFenceUntilEnter = v },
  getHoldInlineDollar: () => wysiwygHoldInlineDollarUntilEnter,
  setHoldInlineDollar: (v) => { wysiwygHoldInlineDollarUntilEnter = v },
  refreshTitle: () => { titlebarStatusApi?.refreshTitle() },
  refreshStatus: () => { titlebarStatusApi?.refreshStatus() },
})

// 顶栏标题/状态栏/滚动位置同步层(DOM 就绪后实例化)
titlebarStatusApi = createTitlebarStatus({
  getCurrentFilePath: () => currentFilePath,
  getDirty: () => dirty,
  filenameLabel: filepathBadge,
  slots: statusBar as StatusBarApi,
  isSourceEditorVisible: () => isSourceEditorVisible(),
  editor,
  preview,
  getMode: () => mode,
  getWysiwyg: () => wysiwyg,
  getLastScrollPercent: () => lastScrollPercent,
  setLastScrollPercent: (p) => { lastScrollPercent = p },
  flymdGetSourceEditorPositionInfo: (pos) => (window as any).flymdGetSourceEditorPositionInfo?.(pos) || null,
  getCurrentWindow,
  t: t as (key: string, params?: Record<string, string | number>) => string,
  fmtStatus,
  scheduleOutlineUpdate: () => outlineApi.scheduleOutlineUpdate(),
})

// 所见模式：输入即渲染 + 覆盖式同窗显示

function scheduleWysiwygRender() {
  try {
    if (_cm6Host) {
      if (_wysiwygRaf) cancelAnimationFrame(_wysiwygRaf)
      _wysiwygRaf = requestAnimationFrame(() => {
        _wysiwygRaf = 0
        try { _cm6Host?.syncFromTextarea() } catch (e) {
          try { logWarn('[CM6] 外部内容同步失败，回退源码模式', { err: String(e) }) } catch {}
          void setWysiwygEnabled(false)
        }
      })
      return
    }
    if (!wysiwyg || !wysiwygV2Active) return
    if (_wysiwygRaf) cancelAnimationFrame(_wysiwygRaf)
    _wysiwygRaf = requestAnimationFrame(() => {
      _wysiwygRaf = 0
      try {
        const value = String((editor as HTMLTextAreaElement).value || '')
        const { body } = splitYamlFrontMatter(value)
        void wysiwygV2ReplaceAll(body)
      } catch {}
    })
  } catch {}
}

// YAML Front Matter 解析：仅检测文首形如

// 预览消毒：默认开启（localStorage flymd:sanitizePreview 可关闭，
// 见 core/sanitize.ts），DOMPurify 按需动态加载并缓存。
// KaTeX 占位符（data-math 属性）是普通 span，消毒后保留，后续仍由 KaTeX.render() 替换。
let _previewSanitize: ((h: string) => string) | null = null
async function sanitizePreviewHtml(html: string): Promise<string> {
  try {
    if (!shouldSanitizePreview()) return html
    if (!_previewSanitize) {
      const mod: any = await import('dompurify')
      const DOMPurify = mod?.default || mod
      _previewSanitize = (h: string) => sanitizePreviewWith(DOMPurify, h)
    }
    return _previewSanitize(html)
  } catch (e) {
    // fail-closed：消毒器不可用时把原文当纯文本转义，绝不回退到未消毒 HTML
    try { console.error('[sanitize] 预览消毒失败，降级为纯文本:', e) } catch {}
    try {
      const d = document.createElement('div')
      d.textContent = html
      return d.innerHTML
    } catch {
      return ''
    }
  }
}

// 供所见 V2 调用：将粘贴/拖拽的图片保存到本地，并返回可写入 Markdown 的路径（自动生成不重复文件名）
async function saveImageToLocalAndGetPath(file: File, fname: string, force?: boolean): Promise<string | null> {
  return await saveImageToLocalAndGetPathCore(
    {
      getEditorValue: () => editor.value,
      setEditorValue: (v: string) => { editor.value = v },
      insertAtCursor: (text: string) => editorInsertApi?.insertAtCursor(text),
      markDirtyAndRefresh: () => {
        dirty = true
        titlebarStatusApi?.refreshTitle()
        titlebarStatusApi?.refreshStatus()
      },
      getCurrentFilePath: () => currentFilePath,
      ensureDir: async (dir: string) => { try { await ensureDir(dir) } catch {} },
      writeBinaryFile: async (path: string, bytes: Uint8Array) => { await writeFile(path as any, bytes as any) },
      exists: async (p: string) => !!(await exists(p as any)),
      isTauriRuntime: () => isTauriRuntime(),
      getAlwaysSaveLocalImages: () => getAlwaysSaveLocalImages(),
      getUploaderConfig: () => getUploaderConfig(),
      getTranscodePrefs: () => getTranscodePrefs(),
      getDefaultPasteDir: () => getDefaultPasteDir(),
      getUserPicturesDir: () => getUserPicturesDir(),
    },
    file,
    fname,
    { force: !!force },
  )
}

async function buildWysiwygV2FromTextarea(): Promise<HTMLDivElement | null> {
  let root = document.getElementById('md-wysiwyg-root') as HTMLDivElement | null
  if (!root) {
    root = document.createElement('div')
    root.id = 'md-wysiwyg-root'
    const host = document.querySelector('.container') as HTMLDivElement | null
    if (host) host.appendChild(root)
  }
  // 确保 .scrollView 滚动容器存在（所见模式的实际滚动宿主）
  let scrollView = root.querySelector('.scrollView') as HTMLDivElement | null
  if (!scrollView) {
    scrollView = document.createElement('div')
    scrollView.className = 'scrollView'
    // 清空 root 并添加 scrollView
    root.innerHTML = ''
    root.appendChild(scrollView)
  }
  // 给 scrollView 一个占位提示，避免用户误以为空白（即使在“后台预热”时也无害）
  try { if (scrollView) scrollView.textContent = '正在加载所见编辑器…' } catch {}

  // 调用 enableWysiwygV2 来创建/更新编辑器（会自动处理清理和重建）
  const __st = (editor as HTMLTextAreaElement).selectionStart >>> 0
  let __mdInit = (editor as HTMLTextAreaElement).value
  // 保留原有换行补两个空格的逻辑（行首/行尾软换行处理）
  try {
    if (__st > 0 && __mdInit[__st - 1] === '\n' && (__st < 2 || __mdInit[__st - 2] !== '\n')) {
      const before = __mdInit.slice(0, __st - 1)
      const after = __mdInit.slice(__st - 1)
      if (!/  $/.test(before)) { __mdInit = before + '  ' + after }
    }
  } catch {}
  // 剥离 YAML Front Matter：所见模式只编辑正文，但保存时拼回头部，保证文件内容零破坏
  const fmSplit = splitYamlFrontMatter(__mdInit)
  currentFrontMatter = fmSplit.frontMatter
  const __mdInitBody = fmSplit.body
  await enableWysiwygV2(scrollView!, __mdInitBody, (mdNext) => {
    // 外部重载期间(从磁盘重新拉取内容后写入)跳过此回调,避免覆盖 reload 显式设的 dirty=false
    try { if ((window as any).__flymdExternalReloadInProgress) return } catch {}
    try {
      const bodyNext = normalizeTabIndentText(String(mdNext || ''))
      const fm = currentFrontMatter || ''
      const combined = fm ? fm + bodyNext : bodyNext
      if (combined !== editor.value) {
        editor.value = combined
        dirty = true
        titlebarStatusApi?.refreshTitle()
        titlebarStatusApi?.refreshStatus()
        // 通用“内容变更钩子”：供插件在所见模式内容落盘后执行额外逻辑
        try {
          const hook = (window as any).flymdPiclistAutoUpload
          if (typeof hook === 'function') hook()
        } catch {}
      }
    } catch {}
  })
  wysiwygV2Active = true
  // root.display 由 CSS/调用方控制；这里仅保证节点存在
  try { if (root) (root as HTMLElement).style.display = 'block' } catch {}
  return root
}

type SetWysiwygOptions = {
  // 打开时已按偏好判定 CM6，复用同一份体积数据并恢复文档选区。
  cm6Size?: ReturnType<typeof autoWysiwygBlockedBySize>
  // 打开文档后的自动切换：先在后台创建编辑器，准备好再一次性切入，避免“源码闪一下”
  background?: boolean
  // 后台任务完成前可能已经打开了另一个文档；此时不允许提交 UI 切换
  shouldCommit?: () => boolean
  // 标记真实用户操作
  userInitiated?: boolean
  // 用户明确要求承担 Milkdown 大文档构建成本时使用
  forceMilkdown?: boolean
}

let _cm6Host: Cm6ModeHost | null = null
let _cm6Request = 0

function currentEditorGuard() {
  const openSeq = _autoWysiwygAfterOpenSeq
  const tabId = tabManager.getActiveTabId()
  const path = currentFilePath
  const initialMode = mode
  return () => openSeq === _autoWysiwygAfterOpenSeq && tabId === tabManager.getActiveTabId()
    && path === currentFilePath && mode === initialMode && !wysiwyg
}

function cm6TargetSize() {
  const size = autoWysiwygBlockedBySize()
  return resolveEditorEngine(size, getLargeDocEnginePreference()) === 'cm6' ? size : null
}

function isCm6Active(): boolean {
  return !!_cm6Host
}

try {
  ;(window as any).flymdIsCm6Active = isCm6Active
  ;(window as any).flymdCm6ScrollToOffset = (offset: number) => {
    if (!_cm6Host || !Number.isFinite(offset)) return
    _cm6Host.setSelection(Math.max(0, offset))
    _cm6Host.focus()
  }
} catch {}

function isCm6LivePreviewEnabled(): boolean {
  try { return localStorage.getItem('flymd:cm6LivePreview') !== 'false' } catch { return true }
}

async function enableCm6Mode(size: ReturnType<typeof autoWysiwygBlockedBySize>, shouldCommit: () => boolean, restoreSelection: boolean): Promise<void> {
  const started = performance.now()
  const container = document.querySelector('.container') as HTMLDivElement | null
  if (!container) throw new Error('CM6 宿主容器不存在')
  const [{ Cm6ModeHost }, { createCm6LivePreview }] = await Promise.all([
    import('./modes/cm6ModeHost'),
    import('./modes/cm6LivePreview'),
  ])
  if (!shouldCommit()) return
  const livePreview = isCm6LivePreviewEnabled() ? createCm6LivePreview({
    render: async (element, kind, source) => {
      if (kind === 'mermaid') {
        const pre = document.createElement('pre')
        pre.className = 'mermaid'
        pre.textContent = source
        element.replaceChildren(pre)
        await renderMermaidIn(element)
      } else {
        const math = document.createElement('div')
        math.className = 'md-math-block'
        math.setAttribute('data-math', source)
        element.replaceChildren(math)
        await renderKatexPlaceholders(element, true, _renderPreviewSeq)
      }
    },
  }) : []
  _cm6Host = Cm6ModeHost.mount({ container, editor, extensions: livePreview })
  if (restoreSelection && editor.selectionEnd) _cm6Host.setSelection(editor.selectionStart, editor.selectionEnd)
  wysiwyg = true
  wysiwygV2Active = false
  mode = 'edit'
  container.classList.remove('wysiwyg-v2-loading')
  container.classList.add('wysiwyg-v2', CM6_VIEW_CLASS)
  try { preview.classList.add('hidden') } catch {}
  try { applyUiZoom() } catch {}
  try { updateChromeColorsForMode('wysiwyg') } catch {}
  try { applyLibraryLayout() } catch {}
  try { rescanScrollContainers() } catch {}
  try { _cm6Host.focus() } catch {}
  try { titlebarStatusApi?.syncToggleButton() } catch {}
  try { window.dispatchEvent(new CustomEvent('flymd:mode:changed', { detail: { wysiwyg, engine: 'cm6' } })) } catch {}
  try { logInfo('[CM6] 流畅编辑模式已启用', { 耗时ms: Math.round(performance.now() - started), 字节: size.bytes, 行数: size.lines, 路径: currentFilePath || '' }) } catch {}
  if (size.blocked) notifyOversizedDocSkipped(size.bytes, size.lines)
}

function destroyCm6Mode(): void {
  if (!_cm6Host) return
  try { _cm6Host.destroy() } catch (e) {
    try { logWarn('[CM6] 销毁失败，保留 textarea 同步镜像', { err: String(e) }) } catch {}
  }
  _cm6Host = null
  try { document.querySelector('.container')?.classList.remove(CM6_VIEW_CLASS) } catch {}
}

async function setWysiwygEnabled(enable: boolean, opts?: SetWysiwygOptions) {
  try {
    if (enable && opts?.shouldCommit && !opts.shouldCommit()) return
    const request = ++_cm6Request
    // Office 转换预览标签锁定阅读模式：禁止进入所见（编辑态）。
    // 覆盖 Ctrl+W / 模式菜单"所见"项 / btn-wysiwyg / 打开后自动开所见 / TabManager 恢复所见。
    // 退出所见（enable=false）始终允许。
    if (enable && isOfficePreviewTabActive()) {
      await ensureOfficePreviewReadonly()
      notifyOfficeReadonlyBlocked()
      return
    }
    if (wysiwyg === enable) {
      if (enable && _cm6Host && opts?.forceMilkdown) await setWysiwygEnabled(false)
      else return
    }
    if (enable && !opts?.forceMilkdown) {
      const size = opts?.cm6Size ?? cm6TargetSize()
      if (size) {
        const isCurrent = opts?.shouldCommit ?? currentEditorGuard()
        const shouldCommit = () => request === _cm6Request && isCurrent()
        try {
          await enableCm6Mode(size, shouldCommit, !!opts?.cm6Size)
        } catch (e) {
          if (!shouldCommit()) return
          try { destroyCm6Mode() } catch {}
          wysiwyg = false
          mode = 'edit'
          preview.classList.add('hidden')
          editor.disabled = false
          editor.focus()
          titlebarStatusApi?.syncToggleButton()
          window.dispatchEvent(new CustomEvent('flymd:mode:changed', { detail: { mode, wysiwyg } }))
          try { logWarn('[CM6] 启用失败，回退源码模式', { err: String(e) }) } catch {}
          try { NotificationManager.show('plugin-error', '流畅编辑模式启用失败，已回退源码模式') } catch {}
        }
        return
      }
    }
    titlebarStatusApi?.saveScrollPosition()  // 保存当前滚动位置到全局缓存
    const container = document.querySelector('.container') as HTMLDivElement | null
    // 旧所见模式已移除：不要再添加 .wysiwyg，否则容器会被隐藏
    if (container) container.classList.remove('wysiwyg')

    if (!enable) {
      destroyCm6Mode()
      wysiwyg = false
      if (container) { container.classList.remove('wysiwyg-v2-loading'); container.classList.remove('wysiwyg-v2'); }
    } else if (!opts?.background) {
      // 先进入 loading 状态：不隐藏编辑器，避免空白期（手动切换入口保持原行为）
      wysiwyg = true
      if (container) { mode = 'edit'; container.classList.add('wysiwyg-v2'); container.classList.add('wysiwyg-v2-loading') }
    } else {
      // 后台预热：不改全局 wysiwyg、不改 .wysiwyg-v2，保持当前视图直到编辑器准备好
      setWysiwygPreload(container, true)
    }

  if (enable) {
      // 优先启用 V2：真实所见编辑视图
      try {
        const root = await buildWysiwygV2FromTextarea()

        if (opts?.background) {
          // 后台预热过程中，可能已经切换到别的文档；此时不允许提交 UI
          const ok = (() => {
            try { return opts?.shouldCommit ? !!opts.shouldCommit() : true } catch { return false }
          })()
          if (!ok) {
            setWysiwygPreload(container, false)
            // 清理：仅在“仍未进入所见”的情况下才销毁实例，避免打断用户手动切换
            if (!wysiwyg) {
              try { await disableWysiwygV2() } catch {}
              wysiwygV2Active = false
            }
            return
          }
          // 一次性切入：现在才更新全局状态与容器 class，避免用户看到一次“源码/预览闪一下”
          wysiwyg = true
          mode = 'edit'
          setWysiwygPreload(container, false)
          if (container) { container.classList.remove('wysiwyg-v2-loading'); container.classList.add('wysiwyg-v2'); }
        } else {
          if (container) { container.classList.remove('wysiwyg-v2-loading'); container.classList.add('wysiwyg-v2'); }
        }

        // 所见模式启用后应用当前缩放
        try { applyUiZoom() } catch {}
        // 更新外圈UI颜色（标题栏、侧栏等）跟随所见模式背景
        try { updateChromeColorsForMode('wysiwyg') } catch {}
        try { if (root) (root as HTMLElement).style.display = 'block' } catch {}
        try { preview.classList.add('hidden') } catch {}
        // 根据“库是否固定”应用布局：WYSIWYG V2 在固定库时仍占满全宽
        try { applyLibraryLayout() } catch {}
        // 移除旧滚轮处理器
        // 取消右下角提示信息，避免遮挡与视觉噪声
        // 确保富文本视图获得焦点
        setTimeout(() => {
          try {
            const pm = root!.querySelector('.ProseMirror') as HTMLElement | null
            pm?.focus()
          } catch {}
        }, 0)
        // 若大纲面板当前可见，切换到所见模式后立即刷新大纲，并绑定观察/滚动
        try {
          const outline = document.getElementById('lib-outline') as HTMLDivElement | null
          if (outline && shouldUpdateOutlinePanel(outlineLayout, outline)) {
            _outlineLastSignature = ''
            outlineApi.renderOutlinePanel()
            outlineApi.ensureOutlineObserverBound()
            outlineApi.bindOutlineScrollSync()
          }
        } catch {}
        titlebarStatusApi?.restoreScrollPosition(3, 100)  // 带重试机制恢复滚动位置
        // 重新扫描滚动容器（确保 WYSIWYG 的 .scrollView 滚动监听器生效）
        try { rescanScrollContainers() } catch {}
        return
      } catch (e) {
        console.error('启用所见V2失败，将回退到旧模式', e)
        wysiwygV2Active = false
        // 若 V2 启动失败，需确保 loading 态与 v2 类被清理，避免根容器保持隐藏导致“空白/不可编辑”
        try {
          const container2 = document.querySelector('.container') as HTMLDivElement | null
          container2?.classList.remove('wysiwyg-v2-loading')
          container2?.classList.remove('wysiwyg-v2')
          setWysiwygPreload(container2, false)
        } catch {}
      }
      // 进入所见模式时，清理一次延迟标记，避免历史状态影响
      wysiwygHoldInlineDollarUntilEnter = false
      wysiwygHoldFenceUntilEnter = false
      // 使用点状光标替代系统竖线光标
      try { if (container) container.classList.add('no-caret') } catch {}
      try { preview.classList.remove('hidden') } catch {}
      await renderPreview()
      try { wysiwygCaretApi.updateWysiwygVirtualPadding() } catch {}
      wysiwygCaretApi.updateWysiwygLineHighlight(); wysiwygCaretApi.updateWysiwygCaretDot(); dotBlinkApi!.start()
    } else {
      if (wysiwygV2Active) {
        try { await disableWysiwygV2() } catch {}
        wysiwygV2Active = false
        if (container) container.classList.remove('wysiwyg-v2')
        // 右下角提示已取消，无需移除
      }
      try { applyLibraryLayout() } catch {}
      // 更新外圈UI颜色（标题栏、侧栏等）跟随当前模式背景
      try { updateChromeColorsForMode(mode === 'preview' ? 'preview' : 'edit') } catch {}
      if (mode !== 'preview') { try { preview.classList.add('hidden') } catch {} } else { try { preview.classList.remove('hidden') } catch {} }
      try { if (container) container.classList.remove('no-caret') } catch {}
      // 退出所见后确保编辑器可编辑并聚焦
      try { (editor as HTMLTextAreaElement).disabled = false; (editor as HTMLTextAreaElement).style.pointerEvents = 'auto'; (editor as HTMLTextAreaElement).focus() } catch {}
      if (wysiwygLineEl) wysiwygLineEl.classList.remove('show')
      if (wysiwygCaretEl) wysiwygCaretEl.classList.remove('show')
      // 退出所见模式时清理延迟标记
      wysiwygHoldInlineDollarUntilEnter = false
      wysiwygHoldFenceUntilEnter = false
      dotBlinkApi!.stop()
      // 若大纲面板当前可见，退出所见模式后也立即刷新大纲并绑定预览滚动同步
      try {
        const outline = document.getElementById('lib-outline') as HTMLDivElement | null
        if (outline && shouldUpdateOutlinePanel(outlineLayout, outline)) {
          _outlineLastSignature = ''
          // 预览渲染可能稍后完成，延迟一次以确保提取到标题
          setTimeout(() => { try { outlineApi.renderOutlinePanel(); outlineApi.bindOutlineScrollSync() } catch {} }, 0)
        }
      } catch {}
      // 退出所见：清掉动态 padding，让 CSS 负责底部留白
      try { (editor as any).style.paddingBottom = '' } catch {}
      try { _editorPadBottomBasePx = parseFloat(window.getComputedStyle(editor).paddingBottom || '40') || _editorPadBottomBasePx } catch {}
      titlebarStatusApi?.restoreScrollPosition(2, 50)  // 带重试机制恢复滚动位置
    }
    // 更新按钮提示（统一为简单说明，移除无用快捷键提示）
    try {
      const b = document.getElementById('btn-wysiwyg') as HTMLDivElement | null
      if (b) b.title = (wysiwyg ? '\u9000\u51fa' : '\u5f00\u542f') + '\u6240\u89c1\u6a21\u5f0f (Ctrl+W)'
    } catch {}
    // 触发模式变更事件（专注模式侧栏背景跟随）
    try { window.dispatchEvent(new CustomEvent('flymd:mode:changed', { detail: { wysiwyg } })) } catch {}
  } catch {}
}

async function toggleWysiwyg() {
  await setWysiwygEnabled(!wysiwyg, { userInitiated: true })
  try { notifyModeChange() } catch {}
}

/**
 * 大文档引擎判定：统一在 setWysiwygEnabled 入口选择 CM6 或 Milkdown。
 * CM6 大文档路径避免 Milkdown Editor.create 的同步整篇构建；
 * auto 在达到阈值时使用 CM6，小文档继续使用 Milkdown。
 * 所有打开 / 批量收尾 / 启动 / 标签恢复 / 默认设置都经过同一路由。
 * 用户仍可通过 forceMilkdown 明确选择完整 Milkdown。
 */
function autoWysiwygBlockedBySize(): { blocked: boolean; bytes: number; lines: number } {
  try {
    const content = readEditorContent()
    const size = describeDocumentSize(content)
    return { blocked: isOversizedDocumentSize(size), bytes: size.bytes, lines: size.lines }
  } catch (e) {
    // 性能守卫必须 fail-closed：判定失败时宁可不让用户进所见模式，
    // 也不要放行一次十几秒的界面冻结。bytes/lines 记 0，提示语会走
    // "无法确认文档大小"分支，不给出误导性的尺寸。
    try { console.error('[autoWysiwygBlockedBySize] 体积判定失败，保守阻断:', e) } catch {}
    return { blocked: true, bytes: 0, lines: 0 }
  }
}

/**
 * 读取编辑器当前内容。
 * `editor` 是模块级的 textarea 常量，但这里仍做运行时类型校验：
 * 万一将来换成非 textarea 的编辑器，读到的"空串"会让守卫静默放行
 * （fail-open）——那正是守卫要防的后果。读不到就抛异常，由上面的
 * fail-closed 分支处理。
 */
function readEditorContent(): string {
  const el = editor as unknown
  if (!el || typeof el !== 'object') throw new Error('editor 不可用')
  const value = (el as { value?: unknown }).value
  if (typeof value !== 'string') throw new Error('editor.value 不是字符串，无法判定体积')
  return value
}

// perf 批次 I：打开路径与启动路径都可能触发"跳过所见模式"，同一文档只提示一次
// （按路径去重：换一个大文档仍会再次提示）
// 去重逻辑在 core/largeDoc.ts（可单测）：空路径用哨兵值参与比较，
// 避免"从未提示"与"已对未保存文档提示过"撞车导致反复弹提示。
const _oversizedNoticeDedup = createOversizedNoticeDedup()

/** 超大文档提示的停留时长：给用户读完尺寸说明并决定是否手动开启的时间 */
const OVERSIZED_NOTICE_DURATION_MS = 12000

/** 非阻断提示：告知大文档已进入 CM6，并保留完整 Milkdown 逃生入口 */
function notifyOversizedDocSkipped(bytes: number, lines: number): void {
  try {
    if (!_oversizedNoticeDedup.consume(currentFilePath || '', bytes + ':' + lines)) return
    const known = bytes > 0 || lines > 0
    NotificationManager.showWithActions(
      'mode-wysiwyg',
      known
        ? `文档较大（${formatDocumentSize(bytes)} / ${lines} 行），已使用流畅编辑模式`
        : '无法确认文档大小，已使用流畅编辑模式',
      {
        duration: OVERSIZED_NOTICE_DURATION_MS,
        actions: [
          {
            label: '使用完整所见（可能卡顿）',
            onClick: () => {
              void (async () => {
                try {
                  await setWysiwygEnabled(true, { userInitiated: true, forceMilkdown: true })
                } catch (err) {
                  console.error('[notifyOversizedDocSkipped] 手动启用所见模式失败:', err)
                  try { NotificationManager.show('plugin-error', '所见模式启用失败，请稍后重试') } catch {}
                }
              })()
            },
          },
        ],
      },
    )
  } catch (e) {
    try { console.error('[notifyOversizedDocSkipped] 提示失败:', e) } catch {}
  }
}

// WYSIWYG caret 反馈 5 个函数(updateWysiwygLineHighlight / measureCharWidth /
// moveWysiwygCaretByLines / updateWysiwygCaretDot / updateWysiwygVirtualPadding /
// ensureWysiwygCaretDotInView)已抽离到 src/modes/wysiwygCaret.ts。
// 4 个模块级缓存(_wysiwygCaretLineIndex / _wysiwygCaretVisualColumn / _caretCharWidth /
// _caretFontKey)闭包到工厂内部。_editorPadBottomBasePx 因 main.ts 还有 2 处外部写入,
// 走 wysiwygCaretApi.getPadBottomBasePx/setPadBottomBasePx 保持共享。

// autoNewlineAfterBackticksInWysiwyg / autoNewlineAfterInlineDollarInWysiwyg 已抽离到 src/modes/wysiwygAutoNewlines.ts
// 2 个 hold 状态(wysiwygHoldFenceUntilEnter / wysiwygHoldInlineDollarUntilEnter)走 factory deps 保持 main-local 共享。
// Ribbon 菜单按钮已在 HTML 模板中定义，无需动态插入
const containerEl = document.querySelector('.container') as HTMLDivElement
// Ctrl/Cmd + 滚轮：缩放/放大编辑、预览、所见模式字号；Shift + 滚轮：调整阅读宽度
try {
  const wheelZoom = (e: WheelEvent) => {
    try {
      const dyRaw = e.deltaY
      const dxRaw = e.deltaX
      const dy = (Math.abs(dyRaw) >= Math.abs(dxRaw) ? dyRaw : dxRaw) || 0
      // Ctrl/Cmd + 滚轮：优先处理，避免与其他组合键冲突
      if (e.ctrlKey || e.metaKey) {
        if (!dy) return
        e.preventDefault()
        if (dy < 0) zoomIn(); else if (dy > 0) zoomOut()
        showZoomBubble()
        return
      }
      // Shift + 滚轮：调整阅读/所见最大宽度（部分系统下 Shift 会把滚轮映射为横向滚动，需要兼容 deltaX）
      if (e.shiftKey && !e.ctrlKey && !e.metaKey) {
        if (!dy) return
        e.preventDefault()
        const cur = getPreviewWidth()
        const delta = dy < 0 ? PREVIEW_WIDTH_STEP : -PREVIEW_WIDTH_STEP
        setPreviewWidth(cur + delta)
        showWidthBubble()
        return
      }
    } catch {}
  }
  // 容器上监听，passive: false 以便阻止默认行为（浏览器页面缩放）
  if (containerEl) containerEl.addEventListener('wheel', wheelZoom, { passive: false })
  // 绑定“重置缩放”按钮
  try {
    const btn = document.getElementById('zoom-reset') as HTMLButtonElement | null
    if (btn) btn.addEventListener('click', () => { try { zoomReset() } catch {} })
  } catch {}
} catch {}

// 初始化应用缩放：读取已保存缩放并应用到编辑/预览/WYSIWYG
try { applyUiZoom() } catch {}
// 初始化阅读/所见宽度：读取已保存宽度并应用到预览/所见容器
try { applyPreviewWidth() } catch {}

  if (containerEl) {
  // 修复在所见模式中滚轮无法滚动编辑区的问题：
  // 在容器层捕获 wheel 事件，直接驱动 textarea 的滚动并同步预览
  // 旧所见模式移除：不再绑定容器层滚轮处理器
  // 所见模式：当前行高亮覆盖层
  try {
    wysiwygLineEl = document.createElement('div') as HTMLDivElement
    wysiwygLineEl.id = 'wysiwyg-line'
    wysiwygLineEl.className = 'wysiwyg-line'
    containerEl.appendChild(wysiwygLineEl)
    wysiwygCaretEl = document.createElement('div') as HTMLDivElement
wysiwygCaretEl.id = 'wysiwyg-caret'
    wysiwygCaretEl.className = 'wysiwyg-caret'
    containerEl.appendChild(wysiwygCaretEl)
    // 旧所见模式移除：不再创建覆盖部件
  } catch {}
  const panel = document.createElement('div')
  panel.id = 'recent-panel'
  panel.className = 'recent-panel hidden'
  containerEl.appendChild(panel)
  const defaultOutlineTabEnabled = getDefaultOutlineTabEnabled()

  // �ĵ��ⲿ(�ⲿ)
    const library = document.createElement('div')
  library.id = 'library'
  library.className = 'library hidden side-left'
  library.innerHTML = `
    <div class="lib-header">
      <div class="lib-vault-row">
        <button class="lib-vault-btn" id="btn-library" title="${t('lib.menu')}">
          <span class="lib-vault-icon">${ribbonIcons.database}</span>
          <span class="lib-vault-name" id="lib-path"></span>
          <span class="lib-vault-arrow">${ribbonIcons.chevronDown}</span>
        </button>
      </div>
      <div class="lib-vault-list hidden" id="lib-vault-list"></div>
      <div class="lib-actions">
        <button class="lib-action-btn lib-icon-btn ${defaultOutlineTabEnabled ? '' : 'active'}" id="lib-tab-files" title="${t('tab.files')}">${ribbonIcons.layers}</button>
        <button class="lib-action-btn lib-icon-btn ${defaultOutlineTabEnabled ? 'active' : ''}" id="lib-tab-outline" title="${t('tab.outline')}">${ribbonIcons.list}</button>
        <button class="lib-action-btn lib-icon-btn" id="lib-layout" title="${t('outline.layout')}">${ribbonIcons.columnsThree}</button>
        <button class="lib-action-btn lib-icon-btn" id="btn-search" title="${t('search.title' as any)}">${ribbonIcons.search}</button>
        <button class="lib-action-btn lib-icon-btn hidden" id="lib-refresh" title="${t('lib.refresh')}">${ribbonIcons.refreshCw}</button>
        <button class="lib-action-btn lib-icon-btn" id="lib-side" title="${t('lib.side.left')}">${ribbonIcons.sidebarLeft}</button>
        <button class="lib-action-btn lib-icon-btn" id="lib-pin" title="${t('lib.pin.auto')}">${ribbonIcons.pin}</button>
      </div>
    </div>
    <div class="lib-tree ${defaultOutlineTabEnabled ? 'hidden' : ''}" id="lib-tree"></div>
    <div class="lib-outline ${defaultOutlineTabEnabled ? '' : 'hidden'}" id="lib-outline"></div>
  `
  containerEl.appendChild(library)
  // 创建边缘唤醒热区（默认隐藏）
  try {
    _libEdgeEl = document.createElement('div') as HTMLDivElement
    _libEdgeEl.id = 'lib-edge'
    _libEdgeEl.style.position = 'absolute'
    _libEdgeEl.style.left = '0'
    _libEdgeEl.style.top = '0'
    _libEdgeEl.style.bottom = '0'
    _libEdgeEl.style.width = '36px' // 热区宽度：原 6px，向内扩大 30px
    _libEdgeEl.style.zIndex = '14'
    _libEdgeEl.style.pointerEvents = 'auto'
    _libEdgeEl.style.background = 'transparent'
    _libEdgeEl.style.display = 'none'
    _libEdgeEl.addEventListener('mouseenter', () => { try { if (!libraryDocked) showLibrary(true, false) } catch {} })
    containerEl.appendChild(_libEdgeEl)
  } catch {}
  try {
    const elPath = library.querySelector('#lib-path') as HTMLDivElement | null
    // 去除"未选择库目录"默认提示，保持为空，避免长期提示误导
    if (elPath) elPath.textContent = ''
    // 库侧栏库列表（多库快速切换）
    try {
      const elList = library.querySelector('#lib-vault-list') as HTMLDivElement | null
      if (elList) {
        _libraryVaultListUi = initLibraryVaultList(elList, {
          getLibraries,
          getActiveLibraryId,
          setActiveLibraryId: async (id: string) => { await activatePersistedLibrary(id) },
          onAfterSwitch: async () => { await refreshLibraryUiAndTree(true) },
        })
      }
    } catch {}
    // 初次渲染尝试同步库路径显示（若已存在旧配置）
    try { void refreshLibraryUiAndTree(false) } catch {}
    // 绑定标签页切换：目录 / 大纲
      const tabFiles = library.querySelector('#lib-tab-files') as HTMLButtonElement | null
      const tabOutline = library.querySelector('#lib-tab-outline') as HTMLButtonElement | null
      const treeEl = library.querySelector('#lib-tree') as HTMLDivElement | null
      const outlineEl = document.getElementById('lib-outline') as HTMLDivElement | null
      function activateLibTab(kind: 'files' | 'outline') {
        try {
          tabFiles?.classList.toggle('active', kind === 'files')
          tabOutline?.classList.toggle('active', kind === 'outline')
          if (treeEl) {
            const hideTree = (outlineLayout === 'embedded') && (kind !== 'files')
            treeEl.classList.toggle('hidden', hideTree)
          }
          if (outlineEl) {
            const hideOutline = (outlineLayout === 'embedded') && (kind !== 'outline')
            outlineEl.classList.toggle('hidden', hideOutline)
          }
          if (kind === 'outline') { try { outlineApi.renderOutlinePanel() } catch {} }
        } catch {}
      }
      tabFiles?.addEventListener('click', () => activateLibTab('files'))
      tabOutline?.addEventListener('click', () => activateLibTab('outline'))
      try {
        window.addEventListener('flymd:library:defaultOutlineTab:changed', (ev) => {
          const enabled = !!((ev as CustomEvent).detail?.enabled)
          activateLibTab(enabled ? 'outline' : 'files')
        })
      } catch {}
      activateLibTab(defaultOutlineTabEnabled ? 'outline' : 'files')
      // 大纲标签右键菜单：选择"嵌入 / 剥离 / 右侧"三种布局
      tabOutline?.addEventListener('contextmenu', (ev) => {
        try { ev.preventDefault() } catch {}
        try { showOutlineLayoutMenu(ev.clientX, ev.clientY) } catch {}
      })
      // 布局按钮点击显示布局菜单
      const elLayout = library.querySelector('#lib-layout') as HTMLButtonElement | null
      if (elLayout) {
        elLayout.addEventListener('click', (ev) => {
          try {
            const rect = elLayout.getBoundingClientRect()
            showOutlineLayoutMenu(rect.left, rect.bottom + 4)
          } catch {}
        })
      }
    // 绑定固定/自动切换按钮
      const elPin = library.querySelector('#lib-pin') as HTMLButtonElement | null
    if (elPin) {
      ;(async () => { try { libraryDocked = await getLibraryDocked(); elPin.innerHTML = libraryDocked ? ribbonIcons.pinOff : ribbonIcons.pin; elPin.title = libraryDocked ? t('lib.pin.auto') : t('lib.pin.fixed'); applyLibraryLayout() } catch {} })()
      elPin.addEventListener('click', () => { void setLibraryDocked(!libraryDocked) })
    }
      const elSide = library.querySelector('#lib-side') as HTMLButtonElement | null
    if (elSide) {
      updateLibrarySideButton()
      elSide.addEventListener('click', () => {
        void setLibrarySide(librarySide === 'left' ? 'right' : 'left')
      })
    }
        // 绑定侧栏收起/展开按钮
        const elToggle = library.querySelector('#lib-toggle') as HTMLButtonElement | null
        if (elToggle) {
          elToggle.addEventListener('click', () => {
            try {
              showLibrary(false)
            } catch {}
          })
        }
    } catch {}
  // 大纲固定/自动隐藏（剥离布局）：模块化 UI（尽量别再往 main.ts 堆逻辑）
  try {
    configureOutlineDockUi({
      getStore: () => store as any,
      t: (k: string) => t(k as any) as any,
      getOutlineLayout: () => outlineLayout as any,
      requestApplyOutlineLayout: () => { try { applyOutlineLayout() } catch {} },
    })
  } catch {}
  // 创建浮动展开按钮（侧栏隐藏时显示，仅在专注模式）
  try {
    const floatToggle = document.createElement('button')
    floatToggle.id = 'lib-float-toggle'
    floatToggle.className = 'lib-float-toggle side-left'
    floatToggle.innerHTML = '&gt;'
    floatToggle.title = '展开侧栏'
    floatToggle.addEventListener('click', () => {
      try {
        showLibrary(true, false)
      } catch {}
    })
    containerEl.appendChild(floatToggle)
    _libFloatToggleEl = floatToggle
    // 初始化状态：如果侧栏此刻是隐藏的，直接显示展开按钮
    try {
      const isHidden = library.classList.contains('hidden')
      floatToggle.classList.toggle('show', isHidden)
    } catch {}
    // 监听侧栏显示/隐藏状态，切换浮动按钮显示
    const observer = new MutationObserver(() => {
      try {
        const isHidden = library.classList.contains('hidden')
        floatToggle.classList.toggle('show', isHidden)
      } catch {}
    })
    observer.observe(library, { attributes: true, attributeFilter: ['class'] })
  } catch {}
  // 恢复库侧栏上次的可见状态
  ;(async () => {
    try {
      const visible = await getLibraryVisible()
      libraryVisible = visible
      showLibrary(visible, false)
    } catch {
      showLibrary(libraryVisible, false)
    }
  })()

    // 插入链接对话框：初始化并挂载到容器
    const link = document.createElement('div')
    link.id = 'link-overlay'
    link.className = 'link-overlay hidden'
  link.innerHTML = `
      <div class="link-dialog" role="dialog" aria-modal="true" aria-labelledby="link-title">
        <div class="link-header">
          <div id="link-title">${t('dlg.link')}</div>
          <button id="link-close" class="about-close" title="${t('about.close')}">×</button>
        </div>
        <form class="link-body" id="link-form">
          <label class="link-field">
            <span>${t('dlg.text')}</span>
            <input id="link-text" type="text" placeholder="${t('dlg.link.text.ph')}" />
          </label>
          <label class="link-field">
            <span>${t('dlg.url')}</span>
            <input id="link-url" type="text" placeholder="${t('dlg.url.ph')}" />
          </label>
          <div class="link-actions">
            <button type="button" id="link-cancel">${t('dlg.cancel')}</button>
            <button type="submit" id="link-ok">${t('dlg.insert')}</button>
          </div>
        </form>
    </div>
  `
  containerEl.appendChild(link)

  // 重命名对话框（样式复用“插入链接”对话框风格）
  const rename = document.createElement('div')
  rename.id = 'rename-overlay'
  rename.className = 'link-overlay hidden'
  rename.innerHTML = `
      <div class="link-dialog" role="dialog" aria-modal="true" aria-labelledby="rename-title">
        <div class="link-header">
          <div id="rename-title">${t('dlg.rename')}</div>
          <button id="rename-close" class="about-close" title="${t('about.close')}">×</button>
        </div>
        <form class="link-body" id="rename-form">
          <label class="link-field">
            <span>${t('dlg.name')}</span>
            <input id="rename-text" type="text" placeholder="${t('dlg.name.ph')}" />
          </label>
          <label class="link-field">
            <span>${t('dlg.ext')}</span>
            <input id="rename-ext" type="text" disabled />
          </label>
          <div class="link-actions">
            <button type="button" id="rename-cancel">${t('dlg.cancel')}</button>
            <button type="submit" id="rename-ok">${t('dlg.ok')}</button>
          </div>
        </form>
    </div>
  `
  containerEl.appendChild(rename)

  // 图床设置对话框
  const upl = document.createElement('div')
  upl.id = 'uploader-overlay'
  upl.className = 'upl-overlay hidden'
  upl.innerHTML = `
    <div class="upl-dialog" role="dialog" aria-modal="true" aria-labelledby="upl-title">
      <div class="upl-header">
        <div id="upl-title">${t('upl.title')}</div>
        <button id="upl-close" class="about-close" title="${t('about.close')}">×</button>
      </div>
      <div class="upl-desc">${t('upl.desc')}</div>
      <form class="upl-body" id="upl-form">
        <div class="upl-grid">
          <div class="upl-section-title" id="upl-sec-provider">${t('upl.section.provider')}</div>
          <label for="upl-provider">${t('upl.provider')}</label>
          <div class="upl-field">
            <select id="upl-provider">
              <option value="s3">${t('upl.provider.s3')}</option>
              <option value="imgla">${t('upl.provider.imgla')}</option>
            </select>
            <div class="upl-hint" id="upl-provider-hint">${t('upl.provider.hint')}</div>
          </div>
          <div class="upl-section-title" id="upl-sec-basic">${t('upl.section.basic')}</div>
          <label for="upl-enabled">${t('upl.enable')}</label>
          <div class="upl-field">
            <label class="switch">
              <input id="upl-enabled" type="checkbox" />
              <span class="trk"></span><span class="kn"></span>
            </label>
          </div>
          <label for="upl-always-local">${t('upl.alwaysLocal')}</label>
          <div class="upl-field">
            <label class="switch">
              <input id="upl-always-local" type="checkbox" />
              <span class="trk"></span><span class="kn"></span>
            </label>
            <div class="upl-hint" id="upl-hint-alwaysLocal">${t('upl.hint.alwaysLocal')}</div>
            <div class="upl-hint" id="upl-hint-webdavDragImport">${t('upl.hint.webdavDragImport')}</div>
          </div>
          <label for="upl-local-prefer-relative">${t('upl.localPreferRelative')}</label>
          <div class="upl-field">
            <label class="switch">
              <input id="upl-local-prefer-relative" type="checkbox" />
              <span class="trk"></span><span class="kn"></span>
            </label>
            <div class="upl-hint" id="upl-hint-localPreferRelative">${t('upl.hint.localPreferRelative')}</div>
          </div>

          <div class="upl-group" data-upl-provider="s3">
            <label for="upl-ak">${t('upl.ak')}</label>
            <div class="upl-field"><input id="upl-ak" type="text" placeholder="${t('upl.ak.ph')}" /></div>
            <label for="upl-sk">${t('upl.sk')}</label>
            <div class="upl-field"><input id="upl-sk" type="password" placeholder="${t('upl.sk.ph')}" /></div>
            <label for="upl-bucket">${t('upl.bucket')}</label>
            <div class="upl-field"><input id="upl-bucket" type="text" placeholder="${t('upl.bucket.ph')}" /></div>
            <label for="upl-endpoint">${t('upl.endpoint')}</label>
            <div class="upl-field">
              <input id="upl-endpoint" type="url" placeholder="${t('upl.endpoint.ph')}" />
              <div class="upl-hint" id="upl-hint-endpoint">${t('upl.endpoint.hint')}</div>
            </div>
            <label for="upl-region">${t('upl.region')}</label>
            <div class="upl-field"><input id="upl-region" type="text" placeholder="${t('upl.region.ph')}" /></div>
            <div class="upl-section-title" id="upl-sec-access">${t('upl.section.access')}</div>
            <label for="upl-domain">${t('upl.domain')}</label>
            <div class="upl-field">
              <input id="upl-domain" type="url" placeholder="${t('upl.domain.ph')}" />
              <div class="upl-hint" id="upl-hint-domain">${t('upl.domain.hint')}</div>
            </div>
            <label for="upl-template">${t('upl.template')}</label>
            <div class="upl-field">
              <input id="upl-template" type="text" placeholder="${t('upl.template.ph')}" />
              <div class="upl-hint" id="upl-hint-template">${t('upl.template.hint')}</div>
            </div>
          </div>

          <div class="upl-group" data-upl-provider="imgla">
            <div class="upl-section-title" id="upl-sec-imgla">${t('upl.imgla.section')}</div>
            <label id="upl-imgla-home-label">${t('upl.imgla.home')}</label>
            <div class="upl-field">
              <div class="upl-inline-row">
                <a id="upl-imgla-open" href="https://www.imgla.net/" target="_blank" rel="noopener noreferrer">https://www.imgla.net/</a>
                <span class="upl-inline-note">${t('upl.imgla.promo')}</span>
              </div>
            </div>
            <label for="upl-imgla-baseurl">${t('upl.imgla.baseUrl')}</label>
            <div class="upl-field">
              <input id="upl-imgla-baseurl" type="url" placeholder="${t('upl.imgla.baseUrl.ph')}" />
              <div class="upl-hint" id="upl-hint-imgla-baseurl">${t('upl.imgla.baseUrl.hint')}</div>
            </div>
            <label for="upl-imgla-token">${t('upl.imgla.token')}</label>
            <div class="upl-field">
              <input id="upl-imgla-token" type="password" placeholder="${t('upl.imgla.token.ph')}" />
              <div class="upl-hint" id="upl-hint-imgla-token">${t('upl.imgla.token.hint')}</div>
            </div>
            <label for="upl-imgla-strategy">${t('upl.imgla.strategy')}</label>
            <div class="upl-field">
              <div style="display:flex;align-items:center;gap:8px;min-width:220px;">
                <select id="upl-imgla-strategy-sel" style="flex:1;min-width:0;"></select>
                <input id="upl-imgla-strategy" type="number" min="1" step="1" style="width:96px;" placeholder="1" />
                <button type="button" id="upl-imgla-strategy-refresh" class="btn-secondary">${t('upl.refresh')}</button>
              </div>
              <div class="upl-hint" id="upl-hint-imgla-strategy">${t('upl.imgla.strategy.hint')}</div>
            </div>
            <label for="upl-imgla-album">${t('upl.imgla.album')}</label>
            <div class="upl-field">
              <div style="display:flex;align-items:center;gap:8px;min-width:220px;">
                <select id="upl-imgla-album" style="flex:1;min-width:0;"></select>
                <button type="button" id="upl-imgla-album-refresh" class="btn-secondary">${t('upl.refresh')}</button>
              </div>
              <div class="upl-hint" id="upl-hint-imgla-album">${t('upl.imgla.album.hint')}</div>
            </div>
          </div>

          <div class="upl-section-title" id="upl-sec-advanced">${t('upl.section.advanced')}</div>
          <div class="upl-group" data-upl-provider="s3">
            <label for="upl-pathstyle">${t('upl.pathstyle')}</label>
            <div class="upl-field"><input id="upl-pathstyle" type="checkbox" /></div>
            <label for="upl-acl">${t('upl.acl')}</label>
            <div class="upl-field"><input id="upl-acl" type="checkbox" checked /></div>
          </div>
          <label for="upl-webp-enable">${t('upl.webp.enable')}</label>
          <div class="upl-field">
            <label class="switch">
              <input id="upl-webp-enable" type="checkbox" />
              <span class="trk"></span><span class="kn"></span>
            </label>
          </div>
          <label for="upl-webp-quality">${t('upl.webp.quality')}</label>
          <div class="upl-field">
            <div style="display:flex;align-items:center;gap:8px;min-width:220px;">
              <input id="upl-webp-quality" type="range" min="0.6" max="0.95" step="0.01" value="0.85" />
              <span id="upl-webp-quality-val">0.85</span>
            </div>
            <div class="upl-hint" id="upl-webp-quality-hint">${t('upl.webp.quality.hint')}</div>
          </div>
          <label for="upl-webp-local">${t('upl.webp.local')}</label>
          <div class="upl-field">
            <label class="switch">
              <input id="upl-webp-local" type="checkbox" />
              <span class="trk"></span><span class="kn"></span>
            </label>
          </div>
        </div>
        <div class="upl-actions">
          <div id="upl-test-result"></div>
          <button type="button" id="upl-test" class="btn-secondary">${t('dlg.test')}</button>
          <button type="button" id="upl-cancel" class="btn-secondary">${t('dlg.cancel')}</button>
          <button type="submit" id="upl-save" class="btn-primary">${t('file.save')}</button>
        </div>
      </form>
    </div>
  `
  containerEl.appendChild(upl)
  }

// 插入链接 / 重命名 对话框逻辑已拆分到 ./ui/linkDialogs
async function initStore() {
  try {
    // Tauri v2 使用 Store.load，在应用数据目录下持久化
    store = await Store.load('flymd-settings.json')
    try { bindSharedStore(store) } catch {}
    // PR-7 桥接（libraryPrivate 动态 import + 迁移挂载）已移至启动 IIFE 阶段B
    // （reveal 后执行）：其唯一消费方是 reveal 后流程，reveal 前加载会拖慢首帧（NFR-1）
    void logInfo('应用存储初始化成功')
    return true
  } catch (error) {
    console.error('存储初始化失败:', error)
    console.warn('将以无持久化（内存）模式运行')
    void logWarn('存储初始化失败：使用内存模式', error)
    try { bindSharedStore(null) } catch {}
    return false
  }
}

// 延迟加载高亮库并创建 markdown-it
// 任务列表（阅读模式）：将 "- [ ]" / "- [x]" 渲染为复选框
// （perf 批次 F：实例构建与纯字符串管线抽到 core/previewRenderer，此处为薄壳）
//
// perf F-1.6：markdown-it 实例构建不再无条件加载 hljs 核心；
// 改为按需（文档确实含围栏代码块时）加载，入口是 ensureHljsForSource。
const previewRendererDeps = {
  ...previewHighlight,
  debugRender: DEBUG_RENDER,
}
async function ensureRenderer() {
  if (md) return
  md = await createPreviewMarkdownIt(previewRendererDeps)
}

type RenderPreviewOptions = {
  // 打印：不要插入所见模式的模拟光标等交互性标记
  forPrint?: boolean
}

// 让出主线程到下一个空闲期：启动后台任务的各个重活步骤之间插入，
// 用户的首次输入/窗口操作可以插队执行，避免"能看不能动"的连续 jank。
// timeout 保证空闲长期不来时任务仍会推进。
function nextIdle(timeout = 800): Promise<void> {
  return new Promise((resolve) => {
    try {
      const ric: any = (window as any).requestIdleCallback
      if (typeof ric === 'function') ric(() => resolve(), { timeout })
      else setTimeout(resolve, 0)
    } catch {
      setTimeout(resolve, 0)
    }
  })
}

// 启动性能诊断：包裹耗时步骤，超过阈值才写日志（避免日志 IPC 本身成为干扰）
async function timedStep<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
  const t0 = performance.now()
  try {
    return await fn()
  } finally {
    const cost = Math.round(performance.now() - t0)
    if (cost >= 100) { try { logInfo(`[启动耗时] ${label}`, { 耗时ms: cost }) } catch {} }
  }
}

let _renderPreviewTimer: number | null = null

function cancelReadingPreview() {
  if (_renderPreviewTimer !== null) window.clearTimeout(_renderPreviewTimer)
  _renderPreviewTimer = null
  _renderPreviewSeq++
  cancelPendingPreview?.()
  preview.classList.remove('rendering')
}

function closeReadingPreview() {
  cancelReadingPreview()
  _taskMapLast = []
  _taskSourceLast = ''
  _virtualPreview?.destroy()
  _virtualPreview = null
}

// 防抖调度预览渲染：快速连续输入/粘贴时只触发一次
function scheduleRenderPreview(opts?: RenderPreviewOptions): void {
  try {
    if (_renderPreviewTimer != null) {
      window.clearTimeout(_renderPreviewTimer)
    }
    // 大文档单次全量渲染成本随长度线性上升（真机实测 623KB 约 4.6s）。
    // 固定 150ms 防抖会让连续输入退化成排队渲染，这里按长度放宽到 250/400ms。
    // 小文档保持原 150ms，交互手感不变。
    const docLen = (editor?.value || '').length
    const delay = docLen > 200_000 ? 400 : docLen > 80_000 ? 250 : 150
    _renderPreviewTimer = window.setTimeout(() => {
      _renderPreviewTimer = null
      const t0 = performance.now()
      void Promise.resolve(renderPreview(opts)).finally(() => {
        const cost = Math.round(performance.now() - t0)
        if (cost >= 300) {
          try { logInfo('[启动耗时] 预览渲染', { 耗时ms: cost, 文档长度: (editor?.value || '').length }) } catch {}
        }
      })
    }, delay)
  } catch {}
}

let _virtualPreview: VirtualPreview | null = null
let _virtualPreviewCache: MarkdownBlockModelCache | null = null
let cancelPendingPreview: (() => void) | undefined
function releasePreviewCache() {
  // 切换库后仍可继续阅读当前文档；随文档版本持有的线程由切页或退出预览释放。
  _virtualPreviewCache?.clear()
}
tabManager.addEventListener(event => {
  if (event.type === 'tab-closed') _virtualPreviewCache?.clear()
})
window.addEventListener('flymd:library:changed', releasePreviewCache)
let _virtualFindTotal: number | null = null
let _virtualFindIndex = -1
let _virtualFindRequestSeq = 0

function clearVirtualFindResult() {
  _virtualFindRequestSeq++
  _virtualFindTotal = null
  _virtualFindIndex = -1
  const label = document.getElementById('find-count')
  if (label) label.textContent = ''
}

function getReadingRendererPreference(): 'virtual' | 'legacy' {
  try { return localStorage.getItem('flymd:readingRenderer') === 'legacy' ? 'legacy' : 'virtual' } catch { return 'virtual' }
}

function isVirtualPreviewActive(): boolean {
  return !!_virtualPreview?.isActive
}

try { (window as any).flymdIsVirtualPreview = isVirtualPreviewActive } catch {}
try {
  ;(window as any).flymdVirtualPreviewScrollToLine = (line: number | 'start' | 'end') => {
    const model = _virtualPreview?.currentModel
    if (!model || !_virtualPreview?.isActive) return false
    if (typeof line === 'number') void _virtualPreview.scrollToSourceLine(Math.max(0, line - model.originalLineOffset))
    else void _virtualPreview.scrollToBoundary(line)
    return true
  }
  ;(window as any).flymdVirtualPreviewScrollToOffset = async (offset: number) => _virtualPreview?.scrollToOriginalOffset(offset) ?? null
  ;(window as any).flymdVirtualPreviewScrollToAnchor = async (id: string) => {
    return await _virtualPreview?.scrollToAnchor(normalizePreviewAnchorText(id))
  }
} catch {}

async function renderVirtualPreview(
  raw: string,
  mdHost: HTMLDivElement,
  seq: number,
  previewMeta: any,
  previewMetaLabels: MetadataLabelMap | null,
  originalLineOffset: number,
): Promise<boolean> {
  const started = performance.now()
  try {
    const [{ VirtualPreview: Renderer }, blocks] = await Promise.all([
      import('./core/virtualPreview'),
      import('./core/markdownBlocks'),
    ])
    if (seq !== _renderPreviewSeq) return true
    if (!_virtualPreviewCache) _virtualPreviewCache = new blocks.MarkdownBlockModelCache()
    const originalSource = String(editor.value || '')
    let model = _virtualPreviewCache.get(raw)
    if (!model || model.originalSource !== originalSource || model.originalLineOffset !== originalLineOffset) {
      const scheduler = await import('./core/previewScheduler')
      if (seq !== _renderPreviewSeq) return true
      cancelPendingPreview = scheduler.cancelPendingPreview
      const parsed = await scheduler.parsePreview(raw, md!, { originalSource, originalLineOffset })
      if (!parsed || seq !== _renderPreviewSeq || editor.value !== originalSource) return true
      model = parsed
      // Worker 加载器只在当前会话中有效，复用由调度器负责。
      if (model.loadBlocks) _virtualPreviewCache.clear()
      else _virtualPreviewCache.set(raw, model)
    } else {
      cancelPendingPreview?.()
    }
    if (model.requiresLegacy) return false
    if (seq !== _renderPreviewSeq) return true

    if (!_virtualPreview) {
      _virtualPreview = new Renderer(preview, mdHost, {
        md: md!,
        sanitize: sanitizePreviewHtml,
        onDocumentChange: clearVirtualFindResult,
        enhance: async (root, model) => {
          try { await renderMermaidIn(root) } catch {}
          if (_virtualPreview?.currentModel !== model) return
          try { await decorateCodeBlocks(root) } catch {}
          if (_virtualPreview?.currentModel !== model) return
          try { void renderKatexPlaceholders(root, false, _renderPreviewSeq) } catch {}
          try {
            const footnoteMod = await import('./plugins/markdownItFootnote')
            if (_virtualPreview?.currentModel !== model) return
            const enhance = (footnoteMod as any).enhanceFootnotes as ((root: HTMLElement, mapRoot?: HTMLElement | null) => void) | undefined
            if (typeof enhance === 'function') enhance(root, _virtualPreview?.currentFootnoteRoot)
          } catch {}
          try { enhancePreviewLinks(root, { currentFilePath }) } catch {}
          try { enhancePreviewImages(root, { currentFilePath, libraryRoot: getLibraryScope().root, forPrint: false }) } catch {}
        },
      })
    }

    const accepted = await _virtualPreview.setDocument(model, currentFilePath ?? tabManager.getActiveTabId() ?? '')
    if (!accepted || seq !== _renderPreviewSeq) return true
    const metaHost = _virtualPreview.currentMetaHost
    if (metaHost) {
      metaHost.replaceChildren()
      try { injectPreviewMeta(metaHost as HTMLDivElement, previewMeta, { metadataLabels: previewMetaLabels, currentFilePath }) } catch {}
    }
    _taskMapLast = hasTaskListCandidate(originalSource) ? scanTaskList(originalSource) : []
    _taskSourceLast = _taskMapLast.length ? originalSource : ''
    if (!_taskEventsBound) {
      try { preview.addEventListener('click', onTaskCheckboxChange as any, true); preview.addEventListener('change', onTaskCheckboxChange, true) } catch {}
      _taskEventsBound = true
    }
    if (!_calloutFoldEventsBound) { try { preview.addEventListener('click', onCalloutFoldClick as any, true) } catch {} ; _calloutFoldEventsBound = true }
    if (!_calloutCopyEventsBound) { try { preview.addEventListener('click', onCalloutCopyClick as any, true) } catch {} ; _calloutCopyEventsBound = true }
    try { outlineApi.renderOutlinePanel() } catch {}
    const elapsed = Math.round(performance.now() - started)
    if (elapsed >= 100) {
      try { logInfo('[渲染] 视口预览', { 耗时ms: elapsed, ..._virtualPreview.stats }) } catch {}
    }
    return true
  } catch (e) {
    if (seq !== _renderPreviewSeq) return true
    try { logWarn('[渲染] 视口预览失败，回退整篇渲染', { err: String(e) }) } catch {}
    try { _virtualPreview?.destroy() } catch {}
    _virtualPreview = null
    return false
  }
}

async function preparePreviewSource(source: string) {
  const { body, frontMatter } = splitYamlFrontMatter(source)
  const removed = source.slice(0, source.length - body.length)
  const originalLineOffset = removed ? removed.split('\n').length - 1 : 0
  let previewMeta = null
  let previewMetaLabels: MetadataLabelMap | null = null
  if (frontMatter) {
    try {
      previewMeta = (await import('./core/frontMatterMeta')).parseFrontMatterMeta(frontMatter)
      if (previewMeta) previewMetaLabels = (await getActiveLibrary())?.metadataLabels || null
    } catch {}
  }
  return { body, originalLineOffset, previewMeta, previewMetaLabels }
}

// 渲染预览（带安全消毒）
async function renderPreview(opts?: RenderPreviewOptions) {
  const seq = ++_renderPreviewSeq
  // perf 批次 H：入口段（caret 注入/front matter/ensureRenderer）从函数顶部起算
  const _fnStart = performance.now()
  _nudgedCaretForThisRender = false
  try { if (DEBUG_RENDER) console.log('=== 开始渲染预览 ===') } catch {}
  // 首次预览开始打点
  try { if (!(renderPreview as any)._firstLogged) { (renderPreview as any)._firstLogged = true; logInfo('打点:首次预览开始') } } catch {}
  // perf 批次 H 定位打点：模式与入口段推进（DEBUG 级，仅调试日志开启时落盘）
  try { logDebug('[renderPreview] 开始', { wysiwyg, mode, forPrint: !!opts?.forPrint }) } catch {}
  try { if ((currentFilePath || '').toLowerCase().endsWith('.pdf')) return } catch {}
  // perf 批次 H：纯编辑模式（未开分屏预览）时预览面板不可见——623KB 文档单次渲染
  // ~4.6s，编辑期间每个击键都全量渲染纯属浪费（真机实测：编辑模式 20 秒内 13 次
  // 连续渲染）。跳过渲染，大纲改走源码路径更新。
  const split = mode === 'edit' && !!(window as any).flymdGetSplitPreviewEnabled?.()
  if (mode === 'edit' && !split && !opts?.forPrint) {
    try { outlineApi?.scheduleOutlineUpdateFromSource() } catch {}
    try { logDebug('[renderPreview] 纯编辑模式跳过渲染') } catch {}
    return
  }
  try { setPreviewKind('md') } catch {}
  const { mdHost } = ensurePreviewHosts()
  await ensureRenderer()
  try { logDebug('[renderPreview] ensureRenderer 完成') } catch {}
  if (seq !== _renderPreviewSeq) return
  let raw = editor.value
  // 与后续 Markdown 解析并行预热 mermaid（仅当文档确实含图表围栏）。
  try { maybePreheatMermaid(raw) } catch {}
  // 所见模式：用一个”.”标记插入点，优先不破坏 Markdown 结构
  try {
    if (wysiwyg && mode !== 'preview' && !opts?.forPrint) {
      try { logDebug('[renderPreview] caret 注入开始') } catch {}
      const st = editor.selectionStart >>> 0
      const before = raw.slice(0, st)
      const lineStart = before.lastIndexOf('\n') + 1
      const curLine = before.slice(lineStart)
      const fenceRE = /^ {0,3}(```+|~~~+)/
      // 计算在光标之前是否处于围栏代码块内
      const preText = raw.slice(0, lineStart)
      const preLines = preText.split('\n')
      let insideFence = false
      let fenceCh = ''
      for (const ln of preLines) {
        const m = ln.match(fenceRE)
        if (m) {
          const ch = m[1][0]
          if (!insideFence) { insideFence = true; fenceCh = ch }
          else if (ch === fenceCh) { insideFence = false; fenceCh = '' }
        }
      }
      const isFenceLine = fenceRE.test(curLine)
      let injectAt = st
      // 行首：将点放在不破坏语法的前缀之后
      if (st === lineStart) {
        const mBQ = curLine.match(/^ {0,3}> ?/)
        const mH = curLine.match(/^ {0,3}#{1,6} +/)
        const mUL = curLine.match(/^ {0,3}[-*+] +/)
        const mOL = curLine.match(/^ {0,3}\d+\. +/)
        const prefixLen = (mBQ?.[0]?.length || mH?.[0]?.length || mUL?.[0]?.length || mOL?.[0]?.length || 0)
        if (prefixLen > 0) injectAt = lineStart + prefixLen
      }
      // 围栏行：开围栏行→围栏符之后；关围栏行→跳过
      if (isFenceLine) {
        const m = curLine.match(fenceRE)
        if (m) {
          const ch = m[1][0]
          if (!insideFence) {
            injectAt = lineStart + m[0].length
          } else if (ch === fenceCh) {
            injectAt = -1
          }
        }
      }
      if (injectAt >= 0) {
        // 使用下划线 '_' 作为可见“光标”；代码块中用纯 '_'，其他位置用 span 包裹以实现闪烁
        const dotStr = insideFence && !isFenceLine ? '_' : '<span class="caret-dot">_</span>'
        raw = raw.slice(0, injectAt) + dotStr + raw.slice(injectAt)
      }
      try {
        const lines = raw.split('\n')
        let openFenceIdx = -1
        let openFenceChar = ''
        for (let i = 0; i < lines.length; i++) {
          const m = lines[i].match(/^ {0,3}(`{3,}|~{3,})/)
          if (m) {
            const ch = m[1][0]
            if (openFenceIdx < 0) { openFenceIdx = i; openFenceChar = ch }
            else if (ch === openFenceChar) { openFenceIdx = -1; openFenceChar = '' }
          }
        }
        if (openFenceIdx >= 0) {
          lines[openFenceIdx] = lines[openFenceIdx].replace(/^(\s*)(`{3,}|~{3,})/, (_all, s: string, fence: string) => {
            return s + fence[0] + '\u200B' + fence.slice(1)
          })
        }
        let openMathIdx = -1
        for (let i = 0; i < lines.length; i++) {
          if (/^ {0,3}\$\$/.test(lines[i])) {
            if (openMathIdx < 0) openMathIdx = i
            else openMathIdx = -1
          }
        }
        if (openMathIdx >= 0) {
          lines[openMathIdx] = lines[openMathIdx].replace(/^(\s*)\$\$/, (_all, s: string) => s + '$\u200B$')
        }

        // 3) 当前行：未闭合的单个 $（行内数学）
        try {
          if (!insideFence && !isFenceLine) {
            const curIdx = (() => { try { return before.split('\n').length - 1 } catch { return -1 } })()
            if (curIdx >= 0 && curIdx < lines.length) {
              const line = lines[curIdx]
              const singlePos: number[] = []
              for (let i = 0; i < line.length; i++) {
                if (line[i] !== '$') continue
                // 跳过 $$（块级）
                if (i + 1 < line.length && line[i + 1] === '$') { i++; continue }
                // 跳过转义 \$（奇数个反斜杠）
                let bs = 0
                for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) bs++
                if ((bs & 1) === 1) continue
                singlePos.push(i)
              }
              if ((singlePos.length & 1) === 1) {
                const idx = singlePos[singlePos.length - 1]
                // 在单个 $ 后插入零宽字符，阻断 markdown-it-katex 的行内渲染识别
                lines[curIdx] = line.slice(0, idx + 1) + '\u200B' + line.slice(idx + 1)
              }
            }
          }
        } catch {}
        raw = lines.join('\n')
      } catch {}
    }
  } catch {}
  const { body, previewMeta, previewMetaLabels, originalLineOffset } = await preparePreviewSource(raw)
  raw = body
  if (seq !== _renderPreviewSeq) return
  if (!opts?.forPrint && !wysiwyg && (mode === 'preview' || split) && getReadingRendererPreference() === 'virtual') {
    try { preview.classList.add('rendering') } catch {}
    const handled = await renderVirtualPreview(raw, mdHost, seq, previewMeta, previewMetaLabels, originalLineOffset)
    if (seq !== _renderPreviewSeq) return
    preview.classList.remove('rendering')
    if (handled) {
      if (split) (window as any).flymdSyncSplitPreview?.()
      try { if (!(renderPreview as any)._firstDone) { (renderPreview as any)._firstDone = true; logInfo('打点:首次预览完成') } } catch {}
      return
    }
  }
  cancelPendingPreview?.()
  _virtualPreview?.destroy()
  _virtualPreview = null
  // 虚拟预览在实际解析的线程按需加载高亮库，传统预览与打印在这里加载。
  try { await ensureHljsForSource(previewRendererDeps, raw) } catch {}
  if (seq !== _renderPreviewSeq) return
  // perf 批次 H：分段耗时观测（总计 ≥300ms 才记录，避免刷屏）；真机卡顿可直接归因
  const _segStart = performance.now()
  try { logDebug('[renderPreview] 入口段结束，管线开始') } catch {}
  let _tSeg = _segStart
  let _msPipeline = 0, _msSanitize = 0, _msMermaid = 0, _msMount = 0, _msDecorate = 0
  const html = await renderMarkdownCore(raw, md!)
  _msPipeline = Math.round(performance.now() - _tSeg)
  const _msEntry = Math.round(_segStart - _fnStart)
  _tSeg = performance.now()
  // 按需加载 KaTeX 样式：检测渲染结果是否包含 katex 片段
  try {
    if (!katexCssLoaded && /katex/.test(html)) {
      await import('katex/dist/katex.min.css')
      katexCssLoaded = true
    }
  } catch {}
  try { if (DEBUG_RENDER) console.log('Markdown 渲染后的 HTML 片段:', html.substring(0, 500)) } catch {}

  const safe = await sanitizePreviewHtml(html)
  if (seq !== _renderPreviewSeq) return
  _msSanitize = Math.round(performance.now() - _tSeg)
  _tSeg = performance.now()
  // WYSIWYG 防闪烁：使用离屏容器完成 Mermaid 替换后一次性提交
  try {
    preview.classList.add('rendering')
    const buf = document.createElement('div') as HTMLDivElement
    buf.className = 'preview-body md-content'
    buf.innerHTML = safe
    ensurePreviewHeadingIds(buf)
    // KaTeX 渲染放到 DOM 提交之后，并使用时间切片避免长任务卡死（见 renderKatexPlaceholders）。
    try { await renderMermaidIn(buf) } catch {}
    if (seq !== _renderPreviewSeq) return
    // 任务列表映射与事件绑定（阅读和源码分屏）
    try {
      if (!wysiwyg) {
        const _rawForTasks = (editor as HTMLTextAreaElement).value
        // 预检是 scanTaskList 的严格超集:不命中时 scanTaskList 必返回 [],直接置空跳过全文扫描
        const taskMapNow: Array<{ line: number; ch: number }> = hasTaskListCandidate(_rawForTasks) ? scanTaskList(_rawForTasks) : []
        const boxes = Array.from(buf.querySelectorAll('input.task-list-item-checkbox')) as HTMLInputElement[]
        boxes.forEach((el, i) => { try { (el as HTMLInputElement).setAttribute('type','checkbox') } catch {}; try { (el as any).dataset.taskId = String(i) } catch {} })
        _taskMapLast = taskMapNow
        _taskSourceLast = taskMapNow.length ? _rawForTasks : ''
        if (!_taskEventsBound) { try { preview.addEventListener('click', onTaskCheckboxChange as any, true); preview.addEventListener('change', onTaskCheckboxChange, true) } catch {} ; _taskEventsBound = true }
        if (!_calloutFoldEventsBound) { try { preview.addEventListener('click', onCalloutFoldClick as any, true) } catch {} ; _calloutFoldEventsBound = true }
        if (!_calloutCopyEventsBound) { try { preview.addEventListener('click', onCalloutCopyClick as any, true) } catch {} ; _calloutCopyEventsBound = true }
      }
    } catch {}
    _msMermaid = Math.round(performance.now() - _tSeg)
    _tSeg = performance.now()
    // 一次性替换预览 DOM
    try {
      try { injectPreviewMeta(buf, previewMeta, { metadataLabels: previewMetaLabels, currentFilePath }) } catch {}
      if (seq !== _renderPreviewSeq) return
      mdHost.innerHTML = ''
      mdHost.appendChild(buf)
      _msMount = Math.round(performance.now() - _tSeg)
      _tSeg = performance.now()
      // 预览脚注增强：跳转 + 悬浮
      try {
        const footnoteMod = await import('./plugins/markdownItFootnote')
        const enhance = (footnoteMod as any).enhanceFootnotes as ((root: HTMLElement) => void) | undefined
        if (typeof enhance === 'function') enhance(mdHost)
      } catch {}
      // 代码块装饰只在挂载后的 mdHost 上做（依赖 getComputedStyle/getBoundingClientRect 像素测量；
      // 原先对游离 buf 的调用测量全为 0 且会置 data-codebox=1 让本次调用被守卫跳过，已删除）
      // perf 批次 H：分相重构后（纯写分片 → 单次布局读齐 → 纯写应用），数千代码块不再冻结
      try { await decorateCodeBlocks(mdHost) } catch {}
      _msDecorate = Math.round(performance.now() - _tSeg)
      _tSeg = performance.now()
      // 公式多的文档（例如 solag.md）这里是主要性能瓶颈：切片渲染避免 UI “假死”。
      try {
        if (opts?.forPrint) await renderKatexPlaceholders(buf, true, seq)
        else { void renderKatexPlaceholders(buf, false, seq) }
      } catch {}
      // 便签模式：为待办项添加推送和提醒按钮，并自动调整窗口高度
      try { if (stickyNoteMode) { stickyTodoActionsApi.addStickyTodoButtons(); scheduleAdjustStickyHeight() } } catch {}
      // 预览更新后自动刷新大纲（节流由内部逻辑与渲染频率保障）
      try { outlineApi.renderOutlinePanel() } catch {}
    } catch {}
  } catch {} finally { try { if (seq === _renderPreviewSeq) preview.classList.remove('rendering') } catch {} }
  if (seq !== _renderPreviewSeq) return
  if (split) (window as any).flymdSyncSplitPreview?.()
  // 外链安全属性 + 本地图片处理：已抽到 core/previewDomEnhance（perf 批次 G），
  // wysiwyg 光标 nudging 依赖本文件状态，经 onImageRendered 回调留在本文件
  enhancePreviewLinks(mdHost, { currentFilePath })
  try {
    enhancePreviewImages(mdHost, {
      currentFilePath,
      libraryRoot: getLibraryScope().root,
      forPrint: opts?.forPrint,
      onImageRendered: (el) => {
        // WYSIWYG: nudge caret after image render when editor has no scroll space
        try { wysiwygCaretApi.updateWysiwygVirtualPadding() } catch {}
        if (_nudgedCaretForThisRender || !wysiwyg) return
        try {
          const er = Math.max(0, editor.scrollHeight - editor.clientHeight)
          const pr = Math.max(0, preview.scrollHeight - preview.clientHeight)
          if (er <= 0 && pr > 0 && editor.selectionStart === editor.selectionEnd) {
            const st = window.getComputedStyle(editor)
            const fs = parseFloat(st.fontSize || '16') || 16
            const v = parseFloat(st.lineHeight || '')
            const lh = (Number.isFinite(v) && v > 0 ? v : fs * 1.6)
            const approx = Math.round(((el.clientHeight || 0) / (lh || 16)) * 0.3)
            const lines = Math.max(4, Math.min(12, approx || 0))
            const moved = wysiwygCaretApi.moveWysiwygCaretByLines(lines, wysiwygCaretApi.getVisualColumn())
            if (moved !== 0) {
              _nudgedCaretForThisRender = true; wysiwygCaretApi.updateWysiwygLineHighlight(); wysiwygCaretApi.updateWysiwygCaretDot(); dotBlinkApi!.start(); try { wysiwygCaretApi.ensureWysiwygCaretDotInView() } catch {} }
          }
        } catch {}
      },
    })
  } catch {}
  const _msLinksImages = Math.round(performance.now() - _tSeg)
  const _msTotal = Math.round(performance.now() - _segStart)
  // perf 批次 H：分段耗时观测——总计 ≥300ms 才记录，真机卡顿直接看日志归因
  if (_msTotal >= 300) {
    try {
      logInfo('[启动耗时] 预览渲染分段', {
        总计ms: _msTotal,
        入口ms: _msEntry,
        管线ms: _msPipeline,
        消毒ms: _msSanitize,
        mermaidms: _msMermaid,
        挂载ms: _msMount,
        装饰ms: _msDecorate,
        链接图片ms: _msLinksImages,
        文档长度: raw.length,
      })
    } catch {}
  }

  // 阅读/预览模式：在 Mermaid 渲染完成后统一依据当前全局缩放重算一次 SVG 宽度
  // 等价于用户手动点击一次工具条上的“R”，但不会修改缩放值本身，避免每次打开都需要手动复位
  try {
    if (!wysiwyg) adjustExistingMermaidSvgsForScale()
  } catch {}

  // 首次预览完成打点
  try { if (!(renderPreview as any)._firstDone) { (renderPreview as any)._firstDone = true; logInfo('打点:首次预览完成') } } catch {}
}

// 拖拽支持：
// extIsImage / fileToDataUrl 已抽离到 src/core/imageUtils.ts

// insertAtCursor / wrapSelection 已抽离到 src/core/editorInsert.ts
// 22 个 call site 全部用 editorInsertApi?. 前缀,见该工厂实例化(705 附近)

// 文本格式化与插入工具

async function formatBold() {
  if (wysiwygV2Active) {
    try {
      // 所见模式 V2：直接在 Milkdown 内部对选区应用加粗命令，避免重置整个文档导致光标跳转
      await wysiwygV2ToggleBold()
      return
    } catch {}
  }
  editorInsertApi?.wrapSelection('**', '**', '加粗文本')
}
async function formatItalic() {
  if (wysiwygV2Active) {
    try {
      // 所见模式 V2：直接在 Milkdown 内部对选区应用斜体命令
      await wysiwygV2ToggleItalic()
      return
    } catch {}
  }
  editorInsertApi?.wrapSelection('*', '*', '斜体文本')
}
async function insertLink() {
  if (wysiwygV2Active) {
    const selectedText = wysiwygV2GetSelectedText()
    const preset = selectedText || '链接文本'
    const result = await openLinkDialog(preset, 'https://')
    if (!result || !result.url) return
    // 所见模式：传入 label，让内部根据“是否有选区”决定是覆盖选区还是插入一段新文本
    await wysiwygV2ApplyLink(result.url, result.label)
    return
  }
  const start = editor.selectionStart
  const end = editor.selectionEnd
  const val = editor.value
  const labelPreset = val.slice(start, end) || '链接文本'
  const result = await openLinkDialog(labelPreset, 'https://')
  if (!result || !result.url) return
  const insert = `[${result.label}](${result.url})`
  editor.value = val.slice(0, start) + insert + val.slice(end)
  const pos = start + insert.length
  editor.selectionStart = editor.selectionEnd = pos
  dirty = true
  titlebarStatusApi?.refreshTitle()
  titlebarStatusApi?.refreshStatus()
}


// 粘贴/拖拽上传核心模块包装
const _imageUploader = createImageUploader({
  getEditorValue: () => editor.value,
  setEditorValue: (v: string) => { editor.value = v },
  getMode: () => mode,
  isWysiwyg: () => !!wysiwyg,
  renderPreview: () => { try { scheduleRenderPreview() } catch {} },
  scheduleWysiwygRender: () => { try { scheduleWysiwygRender() } catch {} },
  markDirtyAndRefresh: () => {
    dirty = true
    titlebarStatusApi?.refreshTitle()
    titlebarStatusApi?.refreshStatus()
  },
  insertAtCursor: (text: string) => editorInsertApi?.insertAtCursor(text),
  getCurrentFilePath: () => currentFilePath,
  isTauriRuntime: () => isTauriRuntime(),
  ensureDir: async (dir: string) => { try { await ensureDir(dir) } catch {} },
  getDefaultPasteDir: () => getDefaultPasteDir(),
  getUserPicturesDir: () => getUserPicturesDir(),
  getAlwaysSaveLocalImages: () => getAlwaysSaveLocalImages(),
  getPreferRelativeLocalImages: () => getPreferRelativeLocalImages(),
  getUploaderConfig: () => getUploaderConfig(),
  getTranscodePrefs: () => getTranscodePrefs(),
  exists: async (p: string) => !!(await exists(p as any)),
  writeBinaryFile: async (path: string, bytes: Uint8Array) => { await writeFile(path as any, bytes as any) },
  fileToDataUrl: (f: File) => fileToDataUrl(f),
  transcodeToWebpIfNeeded: (blob, fname, quality, opts) => transcodeToWebpIfNeeded(blob, fname, quality, opts),
})

// 运行时环境检测（是否在 Tauri 中）
function isTauriRuntime(): boolean {
  try {
    // Tauri v1/v2 均可通过以下全局标记判断
    return typeof window !== 'undefined' && (!!(window as any).__TAURI_INTERNALS__ || !!(window as any).__TAURI__)
  } catch { return false }
}

type AboutOverlayModule = typeof import('./ui/aboutOverlay')

let _aboutOverlayModulePromise: Promise<AboutOverlayModule> | null = null
let _aboutOverlayBound = false
let _startupWindowShown = false

function loadAboutOverlayModule(): Promise<AboutOverlayModule> {
  if (!_aboutOverlayModulePromise) {
    _aboutOverlayModulePromise = import('./ui/aboutOverlay')
  }
  return _aboutOverlayModulePromise
}

async function setAboutOverlayVisible(show: boolean): Promise<void> {
  try {
    const mod = await loadAboutOverlayModule()
    mod.initAboutOverlay()

    if (!_aboutOverlayBound) {
      const overlay = document.getElementById('about-overlay') as HTMLDivElement | null
      const closeBtn = document.getElementById('about-close') as HTMLButtonElement | null
      if (overlay) {
        overlay.addEventListener('click', (e) => {
          if (e.target === overlay) {
            void setAboutOverlayVisible(false)
          }
        })
      }
      if (closeBtn) {
        closeBtn.addEventListener('click', () => {
          void setAboutOverlayVisible(false)
        })
      }
      _aboutOverlayBound = true
    }

    mod.showAbout(show)
  } catch (e) {
    console.warn('[About] 打开关于面板失败:', e)
  }
}

async function revealMainWindowOnce(): Promise<void> {
  if (_startupWindowShown) return
  _startupWindowShown = true
  if (!isTauriRuntime()) return
  try {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve())
      })
    })
    const win = getCurrentWindow()
    await win.show()
    await win.setFocus()
    // Rust 侧第二显示通道（幂等，exactly-once）：非 Tauri 运行时或命令不可用都必须静默
    try {
      void invoke('flymd_window_ready').catch(() => {})
    } catch {}
  } catch {}
}

function setUpdateBadge(on: boolean, tip?: string) {
  try {
    const btn = document.getElementById('btn-update') as HTMLDivElement | null
    if (!btn) return
    if (on) {
      btn.classList.add('has-update')
      if (tip) btn.title = tip
    } else {
      btn.classList.remove('has-update')
      btn.title = tip || t('menu.update')
    }
  } catch {}
}

try {
  window.addEventListener('flymd:updateCheckDisabled:changed', (ev) => {
    const disabled = !!((ev as CustomEvent).detail?.disabled)
    if (disabled) setUpdateBadge(false)
  })
} catch {}

async function checkUpdateInteractive() {
  try {
    if (!networkAllowed() || getUpdateCheckDisabled()) {
      setUpdateBadge(false)
      NotificationManager.show('appUpdate', t('update.checkDisabled'), 3000)
      return
    }
    // 使用通知系统显示检查进度
    const checkingId = NotificationManager.show('appUpdate', '正在检查更新…', 0)
    const resp = await invoke('check_update', { force: true, include_prerelease: false }) as any as CheckUpdateResp

    // 隐藏检查中的通知
    NotificationManager.hide(checkingId)

    if (!resp || !resp.hasUpdate) {
      titlebarStatusApi?.setUpdateBadge(false)
      // 显示"已是最新版本"通知（5秒后消失）
      NotificationManager.show('appUpdate', `已是最新版本 v${APP_VERSION}`, 5000)
      return
    }

    titlebarStatusApi?.setUpdateBadge(true, `发现新版本 v${resp.latest}`)
    const USE_OVERLAY_UPDATE = true; if (USE_OVERLAY_UPDATE) { await showUpdateOverlay(resp); return }
    // Windows：自动下载并运行；Linux：展示两个下载链接（依据后端返回的资产类型判断）
    if (resp.assetWin) {
      if (!resp.assetWin) {
        NotificationManager.show('appUpdate', '发现新版本，但未找到 Windows 安装包', 5000)
        await openInBrowser(resp.htmlUrl)
        return
      }
      const ok = await confirmNative(`发现新版本 v${resp.latest}（当前 v${resp.current}）\n是否立即下载并安装？`, '更新')
      if (!ok) {
        NotificationManager.show('appUpdate', '已取消更新', 3000)
        return
      }
      try {
        const downloadId = NotificationManager.show('appUpdate', '正在下载安装包…', 0)
        let savePath = ''
        {
          const direct = resp.assetWin.directUrl
          // 优先直连，其次备用代理
          const urls = [
            direct,
            'https://ghfast.top/' + direct,
            'https://gh-proxy.com/' + direct,
            'https://cdn.gh-proxy.com/' + direct,
            'https://edgeone.gh-proxy.com/' + direct,
          ]
          let ok = false
          for (const u of urls) {
            try {
              // 传 useProxy: false，避免后端二次拼接代理
              savePath = await invoke('download_file', { url: u, useProxy: false, expectedSha256: resp.assetWin.sha256 ?? null }) as any as string
              ok = true
              break
            } catch {}
          }
          if (!ok) throw new Error('all proxies failed')
        }
        NotificationManager.hide(downloadId)
        if (!resp.assetWin.sha256) {
          // 没有摘要就不自动提权运行：只提示保存位置，让用户手动确认
          NotificationManager.show('appUpdate', '安装包未提供摘要，已停止自动安装', 6000)
          showUpdateDownloadedOverlay(savePath, resp)
          return
        }
        NotificationManager.show('appUpdate', '下载完成，正在启动安装…', 5000)
        try {
          await invoke('run_installer', { path: savePath })
          NotificationManager.show('appUpdate', '已启动安装程序，即将关闭…', 3000)
          setTimeout(() => { try { void getCurrentWindow().destroy() } catch {} }, 800)
        } catch (e) {
          showUpdateDownloadedOverlay(savePath, resp)
        }
      } catch (e) {
        NotificationManager.show('appUpdate', '下载或启动安装失败，将打开发布页', 5000)
        await openInBrowser(resp.htmlUrl)
      }
      return
    }
    // macOS：自动下载并打开（根据返回的双资产选择）
    if (resp.assetMacosArm || resp.assetMacosX64) {
      const a = (resp.assetMacosArm || resp.assetMacosX64) as UpdateAssetInfo
      const ok = await confirmNative(`发现新版本 v${resp.latest}（当前 v${resp.current}）\n是否立即下载并安装？`, '更新')
      if (!ok) {
        NotificationManager.show('appUpdate', '已取消更新', 3000)
        return
      }
      try {
        const downloadId = NotificationManager.show('appUpdate', '正在下载安装包…', 0)
        let savePath = ''
        {
          const direct = a.directUrl
          const urls = [
            direct,
            'https://ghfast.top/' + direct,
            'https://gh-proxy.com/' + direct,
            'https://cdn.gh-proxy.com/' + direct,
            'https://edgeone.gh-proxy.com/' + direct,
          ]
          let ok = false
          for (const u of urls) {
            try {
              savePath = await invoke('download_file', { url: u, useProxy: false, expectedSha256: a.sha256 ?? null }) as any as string
              ok = true
              break
            } catch {}
          }
          if (!ok) throw new Error('all proxies failed')
        }
        NotificationManager.hide(downloadId)
        if (!a.sha256) {
          NotificationManager.show('appUpdate', '安装包未提供摘要，已停止自动打开', 6000)
          showUpdateDownloadedOverlay(savePath, resp as any)
          return
        }
        NotificationManager.show('appUpdate', '下载完成，正在打开…', 5000)
        try {
          await openPathGuarded(savePath)
        } catch {
          showUpdateDownloadedOverlay(savePath, resp as any)
        }
      } catch (e) {
        NotificationManager.show('appUpdate', '下载或打开失败，将打开发布页', 5000)
        await openInBrowser(resp.htmlUrl)
      }
      return
    }

    // Linux：展示选择
    showUpdateOverlayLinux(resp)
  } catch (e) {
    upMsg('检查更新失败')
  }
}

// Windows：下载并尝试安装（直连/代理轮试），失败时弹出失败提示
async function downloadAndInstallWin(asset: UpdateAssetInfo, resp: CheckUpdateResp) {
  try {
    upMsg('正在下载安装包…')
    let savePath = ''
    const direct = asset.directUrl
    const urls = [
      direct,
      'https://ghfast.top/' + direct,
      'https://gh-proxy.com/' + direct,
      'https://cdn.gh-proxy.com/' + direct,
      'https://edgeone.gh-proxy.com/' + direct,
    ]
    let ok = false
    for (const u of urls) {
      try {
        // 传 useProxy: false，避免后端二次拼接代理
        savePath = await (invoke as any)('download_file', { url: u, useProxy: false, expectedSha256: asset.sha256 ?? null }) as string
        ok = true
        break
      } catch {}
    }
    if (!ok) throw new Error('all proxies failed')
    if (!asset.sha256) {
      // 无摘要 → 不做提权自动安装，改为展示保存位置
      showUpdateDownloadedOverlay(savePath, resp)
      return
    }
    upMsg('下载完成，正在启动安装…')
    try {
      await (invoke as any)('run_installer', { path: savePath })
      upMsg('已启动安装程序，即将关闭…')
      try { setTimeout(() => { try { void getCurrentWindow().destroy() } catch {} }, 800) } catch {}
    } catch (e) {
      // 安装启动失败 → 弹失败窗口
      showInstallFailedOverlay(savePath, resp)
    }
  } catch (e) {
    upMsg('下载或启动安装失败，将打开发布页')
    try { await openInBrowser(resp.htmlUrl) } catch {}
  }
}

// 统一的更新弹窗：展示 notes，并按平台提供操作按钮
async function showUpdateOverlay(resp: CheckUpdateResp) {
  const ov = ensureUpdateOverlay()
  const body = ov.querySelector('#update-body') as HTMLDivElement
  const act = ov.querySelector('#update-actions') as HTMLDivElement
  const extra = await loadUpdateExtra().catch(() => null)
  body.innerHTML = await renderUpdateDetailsHTML(resp, extra)
  act.innerHTML = ''
  const mkBtn = (label: string, onClick: () => void) => { const b = document.createElement('button'); b.textContent = label; b.addEventListener('click', onClick); act.appendChild(b); return b }

  // Windows：立即更新 + 发布页
  if (resp.assetWin) {
    { const b = mkBtn('立即更新', () => { ov.classList.add('hidden'); void downloadAndInstallWin(resp.assetWin!, resp) }); try { b.classList.add('btn-primary') } catch {} }
    { const b = mkBtn('发布页', () => { void openInBrowser(resp.htmlUrl) }); try { b.classList.add('btn-secondary') } catch {} }
    ov.classList.remove('hidden')
    return
  }
  // macOS：若提供资产，直接下载后 open；否则仅发布页
  if (resp.assetMacosArm || resp.assetMacosX64) {
    const a = (resp.assetMacosArm || resp.assetMacosX64) as UpdateAssetInfo
    { const b = mkBtn('立即更新', async () => {
      ov.classList.add('hidden')
      try {
        upMsg('正在下载安装包…')
        let savePath = ''
        const direct = a.directUrl
        const urls = [direct, 'https://ghfast.top/' + direct, 'https://gh-proxy.com/' + direct, 'https://cdn.gh-proxy.com/' + direct, 'https://edgeone.gh-proxy.com/' + direct]
        let ok = false
        for (const u of urls) { try { savePath = await (invoke as any)('download_file', { url: u, useProxy: false, expectedSha256: a.sha256 ?? null }) as string; ok = true; break } catch {} }
        if (!ok) throw new Error('all proxies failed')
        if (!a.sha256) {
          showUpdateDownloadedOverlay(savePath, resp)
          return
        }
        upMsg('下载完成，正在打开…')
        try { await openPathGuarded(savePath) } catch { showInstallFailedOverlay(savePath, resp) }
      } catch { try { await openInBrowser(resp.htmlUrl) } catch {} }
    }); try { b.classList.add('btn-primary') } catch {} }
    { const b = mkBtn('发布页', () => { void openInBrowser(resp.htmlUrl) }); try { b.classList.add('btn-secondary') } catch {} }
    ov.classList.remove('hidden')
    return
  }
  // Linux：沿用现有按钮组
  showUpdateOverlayLinux(resp)
}

function checkUpdateSilentOnceAfterStartup() {
  try {
    if (!networkAllowed() || getUpdateCheckDisabled()) return
    setTimeout(async () => {
      try {
        if (!networkAllowed() || getUpdateCheckDisabled()) return
        const _t0 = performance.now()
        const resp = await invoke('check_update', { force: false, include_prerelease: false }) as any as CheckUpdateResp
        const _cost = Math.round(performance.now() - _t0)
        if (_cost >= 1000) { try { logInfo('[启动耗时] 应用更新检查', { 耗时ms: _cost }) } catch {} }
        if (resp && resp.hasUpdate) {
          titlebarStatusApi?.setUpdateBadge(true, `发现新版本 v${resp.latest}`)
          // 显示应用更新通知（10秒后自动消失，点击打开更新对话框）
          NotificationManager.show('appUpdate', `发现新版本 v${resp.latest}，点击查看详情`, 10000, () => {
            showUpdateOverlay(resp)
          })
        }
      } catch {
        // 静默失败不提示
      }
    }, 5000)
  } catch {}
}

// —— Office 转换预览标签：锁定阅读模式 ——
// doc/docx 的临时转换副本（temp_dir()/flymd-office-preview/...）只允许阅读（preview）：
// 禁止源码/所见/分屏切换与保存（编辑缓存副本无任何意义：不触及原 Word 文件，
// 源文件一变转换缓存重建，修改即静默丢失）。守卫只作用于"当前活动 tab"并强制
// preview，绝不修改其他 tab 的 tab.mode（各 tab 状态由 TabManager 独立保存/恢复）。

function isOfficePreviewTabActive(): boolean {
  try { return !!currentFilePath && isOfficePreviewCachePath(currentFilePath) } catch { return false }
}

// 只读拦截提示：3 秒节流，避免连按快捷键时提示刷屏
let _officeReadonlyNoticeAt = 0
function notifyOfficeReadonlyBlocked(): void {
  try {
    const now = Date.now()
    if (now - _officeReadonlyNoticeAt < 3000) return
    _officeReadonlyNoticeAt = now
    pluginNotice(t('officePreview.readonlyNotice'), 'ok', 2600)
  } catch {}
}

// 若当前是 Office 预览标签：强制回到阅读模式（先退所见叠加态再置 preview），返回 true。
// 非 Office 标签返回 false，调用方继续走原逻辑。
async function ensureOfficePreviewReadonly(): Promise<boolean> {
  if (!isOfficePreviewTabActive()) return false
  logInfo('Office 预览副本锁定阅读模式：拦截切模式/所见/分屏', { path: currentFilePath })
  try {
    if (wysiwyg) {
      // 先落 preview 再退所见，避免退出所见时按旧 mode 隐藏预览（与 Ctrl+R 处理一致）
      mode = 'preview'
      try { preview.classList.remove('hidden') } catch {}
      try { await setWysiwygEnabled(false) } catch {}
    }
    if (mode !== 'preview') mode = 'preview'
    try { preview.classList.remove('hidden') } catch {}
    try { await renderPreview() } catch {}
    try { titlebarStatusApi?.syncToggleButton() } catch {}
    // 分屏是全局叠加态：源码栏会露出临时副本内容，锁定时一并关闭
    try { (window as any).flymdSetSplitPreviewEnabled?.(false) } catch {}
    try { notifyModeChange() } catch {}
  } catch {}
  return true
}

// 切换模式
async function toggleMode() {
  // Office 转换预览标签锁定阅读模式：拦截源码/阅读切换
  // （覆盖 btn-toggle、Ctrl+E、模式菜单"编辑"项、flymdToggleModeShortcut 钩子）
  if (await ensureOfficePreviewReadonly()) { notifyOfficeReadonlyBlocked(); return }
  titlebarStatusApi?.saveScrollPosition()  // 保存当前滚动位置到全局缓存
  mode = mode === 'edit' ? 'preview' : 'edit'
  if (mode === 'preview') {
    try { wysiwygCaretApi.updateWysiwygVirtualPadding() } catch {}
    try { preview.classList.remove('hidden') } catch {}
    try { await renderPreview() } catch {}
    titlebarStatusApi?.restoreScrollPosition(2, 50)  // 带重试机制恢复滚动位置
  } else {
    if (!wysiwyg) try { preview.classList.add('hidden') } catch {}
    try { editor.focus() } catch {}
    titlebarStatusApi?.restoreScrollPosition()  // 带重试机制恢复滚动位置
  }
  ;(document.getElementById('btn-toggle') as HTMLButtonElement).textContent = mode === 'edit' ? '阅读' : '源码'
  // 模式切换后，如大纲面板可见，强制按当前模式重建一次大纲
  try {
    const outline = document.getElementById('lib-outline') as HTMLDivElement | null
    if (outline && shouldUpdateOutlinePanel(outlineLayout, outline)) {
      _outlineLastSignature = ''
      outlineApi.renderOutlinePanel()
      if (mode !== 'edit') outlineApi.bindOutlineScrollSync()
    }
  } catch {}
  // 触发模式变更事件（专注模式侧栏背景跟随）
  try { window.dispatchEvent(new CustomEvent('flymd:mode:changed', { detail: { mode } })) } catch {}
  try { notifyModeChange() } catch {}
}

// 提取 Ctrl+E 的切换逻辑，供快捷键和其它入口共用
async function handleToggleModeShortcut() {
  if (wysiwyg) {
    try { await setWysiwygEnabled(false) } catch {}
    try { notifyModeChange() } catch {}
    // 更新专注模式侧栏背景色
    setTimeout(() => updateFocusSidebarBg(), 100)
    return
  }
  await toggleMode()
  // 更新专注模式侧栏背景色
  setTimeout(() => updateFocusSidebarBg(), 100)
}

async function showPdfPreview(filePathRaw: string, opts?: { updateRecent?: boolean; forceReload?: boolean }) {
  const filePath = normalizePath(filePathRaw || '')
  if (!filePath) return

  // 先退出所见模式：所见模式会隐藏 preview，PDF 必须占用 preview 区域
  try { if (wysiwyg) await setWysiwygEnabled(false) } catch {}

  // 基础状态：路径/标题/模式
  currentFilePath = filePath as any
  dirty = false
  titlebarStatusApi?.refreshTitle()
  try { editor.value = '' } catch {}

  mode = 'preview'
  try { preview.classList.remove('hidden') } catch {}
  try { titlebarStatusApi?.syncToggleButton() } catch {}
  try { notifyModeChange() } catch {}

  // PDF 视图：复用 iframe，避免切回标签反复重载
  setPreviewKind('pdf')
  const { pdfHost } = ensurePreviewHosts()

  const key = filePath.replace(/\\/g, '/')
  const now = Date.now()
  let entry = _pdfViewCache.get(key) || null
  if (!entry || opts?.forceReload) {
    // 统一从 convertFileSrc 生成 URL，避免字符串拼接造成注入/转义问题
    const srcUrl: string = typeof convertFileSrc === 'function' ? convertFileSrc(filePath) : (filePath as any)
    _currentPdfSrcUrl = srcUrl

    // 若已有条目但要求强制重载，复用 DOM，避免反复创建 iframe
    if (entry && opts?.forceReload) {
      try { entry.iframe.src = srcUrl } catch {}
      entry.srcUrl = srcUrl
      entry.lastActiveAt = now
      _currentPdfIframe = entry.iframe
    } else {
      // 创建新 PDF iframe 容器
      const wrap = document.createElement('div')
      wrap.className = 'pdf-preview'
      wrap.style.width = '100%'
      wrap.style.height = '100%'
      const iframe = document.createElement('iframe')
      iframe.title = 'PDF 预览'
      iframe.style.width = '100%'
      iframe.style.height = '100%'
      iframe.style.border = '0'
      iframe.setAttribute('allow', 'fullscreen')
      iframe.src = srcUrl
      wrap.appendChild(iframe)

      // 隐藏其它 PDF 视图，仅显示当前
      for (const v of _pdfViewCache.values()) {
        try { v.wrap.style.display = 'none' } catch {}
      }
      pdfHost.appendChild(wrap)

      let mtime = 0
      try {
        const st = await stat(filePath as any)
        const cand = (st as any)?.mtimeMs ?? (st as any)?.mtime ?? (st as any)?.modifiedAt
        mtime = Number(cand) || 0
      } catch {}

      entry = { filePath, srcUrl, wrap, iframe, lastActiveAt: now, mtime }
      _pdfViewCache.set(key, entry)
      _currentPdfIframe = iframe
      prunePdfViewCache(key)
    }
  } else {
    entry.lastActiveAt = now
    _currentPdfSrcUrl = entry.srcUrl
    _currentPdfIframe = entry.iframe
  }

  // 确保当前条目可见
  try {
    for (const [k, v] of _pdfViewCache.entries()) {
      v.wrap.style.display = (k === key) ? '' : 'none'
    }
  } catch {}

  // 若大纲面板当前可见，切到 PDF 后刷新一次（避免显示上一个文档的大纲）
  try {
    const outline = document.getElementById('lib-outline') as HTMLDivElement | null
    if (outline && shouldUpdateOutlinePanel(outlineLayout, outline)) {
      _outlineLastSignature = ''
      setTimeout(() => { try { outlineApi.renderOutlinePanel() } catch {} }, 0)
    }
  } catch {}

  const updateRecent = opts?.updateRecent !== false
  if (updateRecent) {
    try { await pushRecent(store, currentFilePath as any) } catch {}
    try { await renderRecentPanel(false) } catch {}
  }

  logInfo('PDF 预览就绪', { path: filePath, cached: !!(entry && !opts?.forceReload) })
}

// 全新的文件打开实现（避免历史遗留的路径处理问题）
async function openFile2(preset?: unknown, opts?: { quiet?: boolean }) {
  try {
    // 如果是事件对象（点击/键盘），忽略它，相当于未传入预设路径
    if (preset && typeof preset === 'object') {
      const evt = preset as any
      if ('isTrusted' in evt || 'target' in evt || typeof evt?.preventDefault === 'function') {
        preset = undefined
      }
    }

    // 若标签系统已挂钩 flymdOpenFile，则优先走挂钩入口（否则会绕过“新标签打开”等逻辑）
    try {
      const anyWin = window as any
      const hooked = anyWin?.flymdOpenFile
      const internal = !!anyWin?.__flymdOpenFileInternal
      if (!internal && typeof hooked === 'function' && hooked !== openFile2) {
        await hooked(preset, opts)
        return
      }
    } catch {}

    if (!preset && dirty) {
      const confirmed = await confirmNative('当前文件尚未保存，是否放弃更改并继续打开？', '打开文件')
      if (!confirmed) { logDebug('用户取消打开文件操作（未保存）'); return }
    }

    if (!preset) {
      if (typeof open !== 'function') {
        alert('文件打开功能需要在 Tauri 应用中使用')
        return
      }
    }

    // 兼容 macOS 场景：部分环境下 multiple:false 仍可能返回数组；若为数组取首个
    const aspFilters = (() => {
      try {
        // 懒解析：模块顶层解构的 pluginHost 是未初始化桩，必须经 proxy 现取
        const host: any = pluginRuntimeProxy.pluginHost
        const fn = host?.getAdditionalSuffixDialogFilters
        if (typeof fn !== 'function') return []
        const list = fn.call(host)
        if (!Array.isArray(list)) return []
        return list
          .filter((x: any) => x && typeof x === 'object')
          .map((x: any) => ({
            name: String(x.name || '').trim() || 'Additional',
            extensions: Array.isArray(x.extensions)
              ? x.extensions.map((e: any) => String(e || '')).filter(Boolean)
              : [],
          }))
          .filter((x: any) => x.extensions && x.extensions.length > 0)
      } catch {
        return []
      }
    })()
    let selected: any = (typeof preset === 'string')
      ? preset
      : (await open({ multiple: false, filters: [
        { name: 'Markdown', extensions: ['md', 'markdown', 'txt'] },
        { name: 'PDF', extensions: ['pdf'] },
        ...aspFilters,
      ] }))
    if (!selected) return
    if (Array.isArray(selected)) { if (selected.length < 1) return; selected = selected[0] }

    const selectedPath = normalizePath(selected)
    if (await isDirectoryPath(selectedPath)) {
      pluginNotice('暂不支持打开文件夹，请选择具体文档', 'err', 2600)
      return
    }
    // 无库启动期白名单：用户通过对话框显式选择的文件，登记到后端 any 路径命令白名单。
    // 必须在读取（read_text_file_any 兜底）之前登记，否则无库时读取会被新校验拒绝。
    try {
      if (typeof invoke === 'function') await invoke('grant_open_path', { path: selectedPath })
    } catch {}
    // 同一文件且当前存在未保存内容时，避免误覆盖编辑态
    const currentPathNormalized = currentFilePath ? normalizePath(currentFilePath) : ''
    const reopeningSameFile = !!currentPathNormalized && currentPathNormalized === selectedPath
    if (reopeningSameFile && dirty) {
      const shouldReload = await confirmNative('当前文档存在未保存的更改，重新加载将放弃这些内容，是否继续？', '重新加载文档')
      if (!shouldReload) {
        logDebug('openFile2.skipSameFileReload', { selectedPath })
        return
      }
    }
    logDebug('openFile2.selected', { typeof: typeof selected, selected })
    logDebug('openFile2.normalizedPath', { typeof: typeof selectedPath, selectedPath })

    // 记录当前是否处于所见模式，以便在打开新文档后按需恢复
    const wasWysiwyg = !!wysiwyg
    // 递增序号：用于取消过期的“打开后自动切所见”后台任务
    const openSeq = ++_autoWysiwygAfterOpenSeq
    const openTabId = tabManager.getActiveTabId()
    const isCurrentOpen = () => openSeq === _autoWysiwygAfterOpenSeq && openTabId === tabManager.getActiveTabId()

    // 检查“默认所见模式”设置，并结合之前是否处于所见模式，决定打开后是否应处于所见
    let wysiwygDefault = false
    try {
      const WYSIWYG_DEFAULT_KEY = 'flymd:wysiwyg:default'
      wysiwygDefault = localStorage.getItem(WYSIWYG_DEFAULT_KEY) === 'true'
    } catch {}
    // Office 转换预览副本（doc/docx 的临时 md）：强制阅读模式，
    // 两个 bypass 在此收敛——"默认源码模式"打开后落编辑、默认所见/打开前所见自动开所见
    const officePreviewTab = isOfficePreviewCachePath(selectedPath)

    // 若当前有未保存更改，且目标文件不同，则先询问是否保存。
    // 启动/切库"全量打开记录的 recent"等程序化批量打开时置 _suppressOpenSwitchConfirm，
    // 跳过询问（等价用户选"否"）：被跳过的脏标签内容已由标签系统保存在其标签内，不会丢。
    if (dirty && !_suppressOpenSwitchConfirm && selectedPath && selectedPath !== currentFilePath) {
      const doSave = await confirmNative('当前文档已修改，是否保存后再切换？', '切换文档')
      if (doSave) {
        const owner = tabManager.getActiveTab()
        await saveFile()
        if (dirty || owner !== tabManager.getActiveTab()) return
      }
      // 选择“否”时直接继续切换；取消由 confirmNative 返回 false 的语义中无法区分“否/取消”，因此默认视为不保存继续
    }

    // ASP：根据文件后缀决定打开策略（避免在核心硬编码新后缀）
    try {
      const ext = (selectedPath.split(/\./).pop() || '').toLowerCase()
      if (ext === 'pdf') {
        await showPdfPreview(selectedPath, { updateRecent: true, forceReload: reopeningSameFile })
        await syncTemporaryLibraryRootForOpenedPath(selectedPath)
        return
      }
      const rule = (() => {
        try {
          return (pluginRuntimeProxy.pluginHost as any)?.getAdditionalSuffixRule?.(ext) || null
        } catch {
          return null
        }
      })()
      if (rule && rule.openWith && rule.openWith.mode === 'plugin') {
        const target = String(rule.openWith.pluginId || '').trim()
        const method = String(rule.openWith.method || 'open').trim() || 'open'
        const api = (() => {
          try {
            return (pluginRuntimeProxy.pluginHost as any)?.getPluginAPI?.(target) || null
          } catch {
            return null
          }
        })()
        const mod = (() => {
          try {
            return (pluginRuntimeProxy.pluginHost as any)?.getActivePluginModule?.(target) || null
          } catch {
            return null
          }
        })()
        const fn =
          (api && typeof api[method] === 'function' ? api[method] : null) ||
          (mod && typeof mod[method] === 'function' ? mod[method] : null) ||
          (mod && typeof mod.open === 'function' ? mod.open : null) ||
          null
        if (typeof fn === 'function') {
          await fn(selectedPath)
          try { await pushRecent(store, selectedPath as any) } catch {}
          try { await renderRecentPanel(false) } catch {}
        } else {
          const pretty = String(rule.displayName || `.${ext}`) || `.${ext}`
          pluginNotice(`需要先安装并启用 ${target} 扩展才能打开 ${pretty} 文件`, 'err', 3200)
        }
        return
      }
    } catch {}

    // Office 二进制文档防护门：没有 ASP 规则命中时（Word 预览扩展未启用，或启动早期
    // 插件运行时尚未完成注册——如文件关联传入的 docx 走启动待打开路径），绝不能按纯文本
    // 读入并渲染：MB 级二进制会把 markdown 渲染管线拖成近似死循环（WebView 主线程卡死）。
    // 记录路径，待 ric 初始化块注册完成后补打开。
    const officeExt = (selectedPath.split(/\./).pop() || '').toLowerCase()
    const officeRule = (() => {
      try {
        return (pluginRuntimeProxy.pluginHost as any)?.getAdditionalSuffixRule?.(officeExt) || null
      } catch {
        return null
      }
    })()
    if (!officeRule && (officeExt === 'doc' || officeExt === 'docx')) {
      _pendingOfficeOpenRetry = selectedPath
      logWarn('Office 文档直开被跳过（ASP 规则未就绪）', { path: selectedPath })
      try { pluginNotice(t('officePreview.ruleNotReady'), 'ok', 3200) } catch {}
      return
    }

    // 读取文件内容：优先使用 fs 插件；若因路径权限受限（forbidden path / not allowed）回退到后端命令
    _currentPdfSrcUrl = null
    _currentPdfIframe = null
    try { setPreviewKind('md') } catch {}
    let content: string
    try {
      content = await readTextFileAnySafe(selectedPath as any)
    } catch (e: any) {
      const isForbidden = isForbiddenPathError(e)
      if (isForbidden && typeof invoke === 'function') {
        // 使用后端无范围限制的读取作为兜底
        content = await invoke<string>('read_text_file_any', { path: selectedPath })
      } else {
        throw e
      }
    }
    if (!isCurrentOpen()) return
    const autoEdit = (wysiwygDefault || wasWysiwyg) && !officePreviewTab
    // 取消新建标签时排入的刷新，在写入新内容前退出旧编辑器，避免它在同步库根时回写旧文档。
    cancelReadingPreview()
    if (autoEdit || wysiwyg) {
      // 直达编辑器时不再渲染中间预览，释放上一文档的 DOM 与查找索引。
      _virtualPreview?.destroy()
      _virtualPreview = null
      document.getElementById('preview-md-host')?.replaceChildren()
      clearVirtualFindResult()
      mode = 'preview'
      preview.classList.remove('hidden')
      if (wysiwyg) await setWysiwygEnabled(false)
      if (!isCurrentOpen()) return
    }
    editor.value = content
    currentFilePath = selectedPath
    const isCurrentDocument = () => isCurrentOpen() && currentFilePath === selectedPath
    dirty = false
    await syncTemporaryLibraryRootForOpenedPath(selectedPath)
    if (!isCurrentDocument()) return
    titlebarStatusApi?.refreshTitle()
    titlebarStatusApi?.refreshStatus()

    // 注册激活标签到外部变更监听
    try { extWatcherIntegration?.registerFor(currentFilePath) } catch (e) { console.warn('[extWatcher] registerFor failed', e) }

    const cm6Size = autoEdit && !opts?.quiet ? cm6TargetSize() : null
    if (autoEdit) {
      // quiet（批量还原）期间只做标记，等批量结束统一为最终激活标签切入所见
      if (opts?.quiet) { _batchOpenWantsWysiwyg = true }
      // textarea 赋值后光标默认落在末尾。无位置记录时从文首进入 CM6。
      if (cm6Size || opts?.quiet) editor.setSelectionRange(0, 0)
      // 仅 Milkdown 预热期间需要先展示阅读预览。
      if (!opts?.quiet && !cm6Size) {
        try { await renderPreview() } catch (e) { try { showError('预览渲染失败', e) } catch {} }
      }
      try { titlebarStatusApi?.syncToggleButton() } catch {}
    } else {
      // 打开后默认进入预览/源码（尊重”默认源码模式”设置；Office 预览副本强制阅读模式）
      await switchToPreviewAfterOpen(officePreviewTab, opts)
    }
    // Office 预览副本锁定阅读模式：若全局分屏处于开启态，关闭（源码栏会露出临时副本）
    if (officePreviewTab) {
      try { (window as any).flymdSetSplitPreviewEnabled?.(false) } catch {}
    }

    // 恢复上次阅读/编辑位置（编辑器光标/滚动与预览滚动）
    if (!isCurrentDocument()) return
    const shouldCommit = () => isCurrentDocument() && mode === 'preview' && !wysiwyg
    await restoreDocPosIfAny(selectedPath)
    if (!isCurrentDocument()) return

    // 默认所见/上次所见：后台无感切入（准备好再一次性切换）
    // quiet 期间跳过：逐文件定时器只会相互取消，批量结束后对最终激活文档统一补一次
    if (cm6Size) {
      await setWysiwygEnabled(true, { cm6Size, shouldCommit })
      if (!isCurrentDocument()) return
    } else if (!opts?.quiet && autoEdit && !wysiwyg) {
      setTimeout(() => {
        void (async () => {
          try {
            await setWysiwygEnabled(true, {
              background: true,
              shouldCommit,
            })
          } catch (e) {
            console.error('[WYSIWYG] 打开文档后启用所见模式失败:', e)
            try { NotificationManager.show('plugin-error', '所见模式自动启用失败，可从模式菜单手动开启') } catch {}
          }
        })()
      }, 0)
    }

    // quiet（批量还原）打开期间不推入 recent：
    // 保持库配置里记录的"最近使用顺序"不被打开顺序反转
    if (!_suppressRecentPush) {
      await pushRecent(store, currentFilePath)
    }
    // quiet 期间跳过逐文件刷面板，批量结束后统一刷一次
    if (!opts?.quiet) {
      await renderRecentPanel(false)
    }
    logInfo('文件打开成功', { path: selectedPath, size: content.length })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (msg.includes('invoke') || msg.includes('Tauri')) {
      alert('此功能需要在 Tauri 桌面应用中使用\n当前运行在浏览器环境')
    }
    showError('打开文件失败', error)
  }
}

async function persistDocument(target: string): Promise<void> {
  const owner = tabManager.getActiveTab()
  const source = currentFilePath
  if (isOfficePreviewCachePath(target)) return notifyOfficeReadonlyBlocked()
  const existing = tabManager.findTabByPath(target)
  if (existing && existing !== owner) throw new Error('目标文件已在其他标签页中打开')
  await queueSave(owner, source, target, editor.value, async snapshot => {
    if (owner && (owner.filePath !== source || tabManager.findTabById(owner.id) !== owner)) return
    const opened = tabManager.findTabByPath(target)
    if (opened && opened !== owner) throw new Error('目标文件已在其他标签页中打开')
    extWatcherIntegration?.beginSelfWriteCurrent(target)
    try {
      await invoke('write_document_atomic', { path: target, content: snapshot.content })
    } catch (error) {
      extWatcherInstance?.abortSelfWrite(target)
      throw error
    }
    extWatcherIntegration?.finishSelfWriteCurrent(target)
    let clean = false
    if (owner) {
      clean = tabManager.finishSave(snapshot)
    } else if (!tabManager.getActiveTab() && currentFilePath === source) {
      if (source !== target) (window as any).flymdSetCurrentFilePath(target)
      dirty = editor.value !== snapshot.content
      clean = !dirty
      titlebarStatusApi?.refreshTitle()
    }
    const detail = { path: target, tabId: owner?.id, revision: snapshot.revision }
    window.dispatchEvent(new CustomEvent('flymd-file-saved', { detail }))
    if (clean) {
      statusBar?.setMessage('文件已保存')
      setTimeout(() => { clearStatusMessage(); titlebarStatusApi?.refreshStatus() }, 2000)
    }
    void pushRecent(store, target).then(() => renderRecentPanel(false)).catch(error => {
      console.warn('更新最近文件失败', error)
    })
  })
}

async function saveFile() {
  try {
    if (!currentFilePath) {
      await saveAs()
      return
    }

    // Office 转换预览副本只读：绝不把内容写回缓存目录——改动不触及原 Word 文件，
    // 源文件一变转换缓存即重建，写入只会静默丢失并污染缓存/最近列表
    if (isOfficePreviewCachePath(currentFilePath)) {
      logInfo('Office 预览副本为只读，跳过保存', { path: currentFilePath })
      notifyOfficeReadonlyBlocked()
      return
    }

    // 检查 Tauri API
    if (typeof writeTextFile !== 'function') {
      alert('文件保存功能需要在 Tauri 应用中使用')
      return
    }

    await persistDocument(currentFilePath)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (msg.includes('invoke') || msg.includes('Tauri')) {
      alert('此功能需要在 Tauri 桌面应用中使用\n当前运行在浏览器环境')
    }
    showError('保存文件失败', error)
  }
}

// 导出使用独立的整篇快照，避免读取虚拟视口或被输入防抖、切页替换。
async function withPrintPreview<T>(consume: (element: HTMLDivElement, path: string | null) => Promise<T>): Promise<T> {
  const path = currentFilePath
  const libraryRoot = getLibraryScope().root
  const { body, previewMeta, previewMetaLabels } = await preparePreviewSource(editor.value)
  await ensureRenderer()
  await ensureHljsForSource(previewRendererDeps, body)
  const element = document.createElement('div')
  element.className = 'preview-body md-content'
  element.innerHTML = await sanitizePreviewHtml(await renderMarkdownCore(body, md!))
  ensurePreviewHeadingIds(element)
  await renderMermaidIn(element)
  injectPreviewMeta(element, previewMeta, { metadataLabels: previewMetaLabels, currentFilePath: path })
  const host = document.createElement('div')
  host.className = 'preview'
  host.style.cssText = 'position:fixed;inset:0 auto auto 0;width:210mm;opacity:0;pointer-events:none;z-index:-1'
  host.setAttribute('inert', '')
  host.appendChild(element)
  document.body.appendChild(host)
  try {
    await decorateCodeBlocks(element)
    await renderKatexPlaceholders(element, true)
    enhancePreviewLinks(element, { currentFilePath: path })
    enhancePreviewImages(element, { currentFilePath: path, libraryRoot, forPrint: true })
    return await consume(element, path)
  } finally {
    host.remove()
  }
}

async function exportCurrentDocToPdf(target: string): Promise<void> {
  const out = String(target || '').trim()
  if (!out) throw new Error('导出 PDF 目标路径为空')
  if (typeof writeFile !== 'function') {
    alert('导出 PDF 功能需要在 Tauri 应用中使用')
    throw new Error('writeFile not available')
  }
  const cancelSource = { cancelled: false }
  const { openProgressOverlay } = await import('./core/progressOverlay')
  const overlay = openProgressOverlay({
    title: '正在导出 PDF',
    sub: '准备中…',
    onCancel: () => { cancelSource.cancelled = true },
  })
  try {
    overlay.appendLog('输出：' + out)
    try { statusBar?.setMessage('正在导出 PDF...') } catch {}

    overlay.setSub('正在渲染预览…')
    const { exportPdf } = await import('./exporters/pdf')
    const fmt = (v: any) => {
      try { return typeof v === 'string' ? v : JSON.stringify(v) } catch { return String(v) }
    }
    const bytes = await withPrintPreview((el, path) => exportPdf(el, {
      sourceFilePath: path || undefined,
      cancelSource,
      onLog: (msg: string, data?: any) => overlay.appendLog(data != null ? (msg + ' ' + fmt(data)) : msg),
      onProgress: (p: any) => {
        try {
          const msg = String(p?.message || '').trim()
          if (msg) overlay.setSub(msg)
          const done = Number(p?.done)
          const total = Number(p?.total)
          if (Number.isFinite(done) && Number.isFinite(total) && total > 0) overlay.setProgress(done, total)
        } catch {}
      },
    }))

    overlay.setSub('正在写入文件…')
    await writeFile(out as any, bytes as any)

    overlay.setTitle('导出完成')
    overlay.setSub('已写入：' + out)
    try { statusBar?.setMessage('已导出') } catch {}
    setTimeout(() => { clearStatusMessage(); titlebarStatusApi?.refreshStatus() }, 2000)
    setTimeout(() => { try { overlay.close() } catch {} }, 800)
  } catch (e: any) {
    if (e && typeof e === 'object' && (e as any)._flymdCancelled === true) {
      overlay.markCancelled()
      try { statusBar?.setMessage('已取消导出') } catch {}
      setTimeout(() => { clearStatusMessage(); titlebarStatusApi?.refreshStatus() }, 2000)
      return
    }
    const msg = (e && (e.message || e.toString?.())) ? String(e.message || e.toString()) : String(e || '')
    overlay.fail('导出失败', msg)
    showError('导出失败', e)
  }
}

// 打印：始终按阅读模式渲染（不打印 UI/通知）
async function printCurrentDoc(): Promise<void> {
  try {
    statusBar?.setMessage('正在准备打印...')
  } catch {}
  try {
    const { printElement } = await import('./core/print')
    const title = (() => {
      try {
        const p = String(currentFilePath || '').trim()
        if (!p) return document.title || '打印'
        return p.split(/[\\/]+/).pop() || p
      } catch {
        return document.title || '打印'
      }
    })()
    await withPrintPreview(el => printElement(el, { title }))
    try { statusBar?.setMessage('已打开打印') } catch {}
    setTimeout(() => { clearStatusMessage(); titlebarStatusApi?.refreshStatus() }, 2000)
  } catch (e) {
    showError('打印失败', e)
  }
}

// 另存为
async function saveAs() {
  const owner = tabManager.getActiveTab()
  const source = currentFilePath
  try {
    // 检查 Tauri API
    if (typeof save !== 'function') {
      alert('文件保存功能需要在 Tauri 应用中使用')
      return
    }

    const target = await save({ filters: [ { name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }, { name: 'PDF', extensions: ['pdf'] }, { name: 'Word (DOCX)', extensions: ['docx'] }, { name: 'WPS', extensions: ['wps'] } ] })
    if (!target) {
      logDebug('用户取消另存为操作')
      return
    }
    if (owner !== tabManager.getActiveTab() || source !== currentFilePath) return
    logInfo('另存为文件', { path: target })
    // 导出分支：根据扩展名处理 PDF/DOCX/WPS
    const ext = (() => { const m = String(target).toLowerCase().match(/\.([a-z0-9]+)$/); return m ? m[1] : ''; })();
    if (ext === 'pdf' || ext === 'docx' || ext === 'wps') {
      try {
        if (ext === 'pdf') {
          // 与 exportCurrentDocToPdf 共用同一份实现（此前这里是整段复制，
          // 两份已各自漂移）。后者额外维护 status 文案与完成提示。
          await exportCurrentDocToPdf(target)
        } else {
          statusBar?.setMessage('正在导出 ' + ext.toUpperCase() + '...');
          const bytes = await withPrintPreview(async el => {
            el.querySelectorAll('.code-expand').forEach(node => node.remove())
            if (ext === 'docx') {
              const { exportDocx } = await import('./exporters/docx')
              return exportDocx(el, {})
            }
            const { exportWps } = await import('./exporters/wps')
            return exportWps(el.outerHTML, {})
          })
          try { extWatcherIntegration?.beginSelfWriteCurrent(target) } catch {}
          await writeFile(target, bytes)
        }
        extWatcherIntegration?.finishSelfWriteCurrent(target)
        logInfo('文件导出成功', { path: target, ext });
        statusBar?.setMessage('已导出');
        setTimeout(() => { clearStatusMessage(); titlebarStatusApi?.refreshStatus() }, 2000);
        return;
      } catch (e) {
        showError('导出失败', e);
        return;
      }
    }
    await persistDocument(target)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (msg.includes('invoke') || msg.includes('Tauri')) {
      alert('此功能需要在 Tauri 桌面应用中使用\n当前运行在浏览器环境')
    }
    showError('另存为失败', error)
  }
}

// 新建
async function newFile() {
  if (dirty) {
    const saveIt = await confirmNative('当前文档已修改，是否保存后再新建？', '新建文件')
    if (saveIt) {
      const owner = tabManager.getActiveTab()
      await saveFile()
      if (dirty || owner !== tabManager.getActiveTab()) return
    }
    // 选择否/取消：继续新建但不保存（confirmNative 无法区分，按否处理）
  }
  editor.value = ''
  // 旧路径解监听
  try { if (currentFilePath) extWatcherIntegration?.unregisterFor(currentFilePath) } catch {}
  currentFilePath = null
  dirty = false
  titlebarStatusApi?.refreshTitle()
  titlebarStatusApi?.refreshStatus()
  if (mode === 'preview') {
          await renderPreview()
  } else if (wysiwyg) {
    scheduleWysiwygRender()
  }
}

// 最近文件管理

// 渲染/切换 最近文件 面板
async function renderRecentPanel(toggle = true) {
  const panel = document.getElementById('recent-panel') as HTMLDivElement
  if (!panel) return
  const recents = await getRecent(store)
  // 文件名/路径来自文件系统与同步目录，可能包含 HTML。这里全部走 DOM API +
  // textContent/dataset，避免 `<img onerror>` 这类文件名在面板渲染时执行。
  const valid = (Array.isArray(recents) ? recents : [])
    .filter((p): p is string => p != null && typeof p === 'string')
  if (valid.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent = '暂时没有最近文件'
    panel.replaceChildren(empty)
  } else {
    const frag = document.createDocumentFragment()
    valid.forEach((p, idx) => {
      const item = document.createElement('div')
      item.className = 'item'
      item.dataset.path = p
      item.appendChild(document.createTextNode(`${idx + 1}. ${p.split(/[/\\\\]/).pop()}`))
      const pathEl = document.createElement('div')
      pathEl.className = 'path'
      pathEl.textContent = p
      item.appendChild(pathEl)
      frag.appendChild(item)
    })
    panel.replaceChildren(frag)
  }
  // 绑定点击
  panel.querySelectorAll('.item').forEach((el) => {
    el.addEventListener('click', async () => {
      const p = (el as HTMLDivElement).dataset.path!
      await openFile2(p)
      panel.classList.add('hidden')
    })
  })
  if (toggle) panel.classList.toggle('hidden')
}

// 同步预览/编辑按钮文案，避免编码问题

// 打开文件后强制切换为预览模式
// forcePreview：Office 转换预览副本等只读标签——绕过"默认源码模式"设置，强制阅读模式
async function switchToPreviewAfterOpen(forcePreview = false, opts?: { quiet?: boolean }) {
  try {
    // 所见模式会在外部显式关闭/重新开启，这里只负责普通预览
    if (wysiwyg) return

    // 如果开启了“默认源码模式”，则保持源码编辑视图，不自动切到预览
    // （forcePreview 时跳过：只读副本不允许落编辑态）
    if (!forcePreview) {
      try {
        const SOURCEMODE_DEFAULT_KEY = 'flymd:sourcemode:default'
        const sourcemodeDefault = localStorage.getItem(SOURCEMODE_DEFAULT_KEY) === 'true'
        if (sourcemodeDefault) {
          mode = 'edit'
          try { preview.classList.add('hidden') } catch {}
          try { titlebarStatusApi?.syncToggleButton() } catch {}
          try { notifyModeChange() } catch {}
          return
        }
      } catch {}
    }

    mode = 'preview'
    // quiet 期间跳过逐文件渲染：只有最终激活标签需要渲染，批量结束后统一补一次
    if (!opts?.quiet) {
      try { await renderPreview() } catch (e) { try { showError('预览渲染失败', e) } catch {} }
    }
    try { preview.classList.remove('hidden') } catch {}
    try { titlebarStatusApi?.syncToggleButton() } catch {}
  } catch {}
}

// 绑定事件

// 显示/隐藏 关于 弹窗
function normalizePathForCompare(p: string): string {
  return normalizePath(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function samePathLoose(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b)
}

function getParentDir(path: string): string {
  const p = normalizePath(path).trim()
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  if (idx <= 0) return ''
  const dir = p.slice(0, idx)
  if (/^[a-zA-Z]:$/.test(dir)) return dir + p[idx]
  return dir
}

function getPathName(path: string): string {
  const p = normalizePath(path).replace(/[\\/]+$/, '')
  return p.split(/[\\/]+/).filter(Boolean).pop() || p
}

function isMarkdownLikeDocPath(path: string): boolean {
  return /\.(md|markdown|txt)$/i.test(String(path || ''))
}

async function isDirectoryPath(path: string): Promise<boolean> {
  try {
    const st: any = await stat(path as any)
    return !!st?.isDirectory
  } catch {
    return false
  }
}

async function isUnsafeTemporaryLibraryRoot(root: string): Promise<boolean> {
  try {
    const r = normalizePath(root).replace(/[\\/]+$/, '')
    if (!r) return false
    if (/[\\/]EBWebView(?:[\\/]|$)/i.test(r)) return true
    const appLocal = await getAppLocalDataDirCached()
    if (!appLocal) return false
    const a = normalizePath(appLocal).replace(/[\\/]+$/, '')
    return samePathLoose(a, r) || isInside(a, r)
  } catch {
    return false
  }
}

async function findPersistedLibraryForPath(path: string): Promise<{ id: string; root: string; name?: string } | null> {
  try {
    const p = normalizePath(path)
    const libs = await getLibraries()
    for (const lib of libs) {
      const root = normalizePath((lib as any)?.root || '')
      if (!root) continue
      if (samePathLoose(root, p) || isInside(root, p)) return lib
    }
  } catch {}
  return null
}

function setTemporaryLibraryRoot(root: string | null): boolean {
  const next = root ? normalizePath(root).replace(/[\\/]+$/, '') : null
  const cur = temporaryLibraryRoot ? normalizePath(temporaryLibraryRoot).replace(/[\\/]+$/, '') : null
  if ((next || null) === (cur || null)) return false
  temporaryLibraryRoot = next || null
  try { void refreshLibraryScopeCache() } catch {}
  return true
}

function clearTemporaryLibraryRoot(): boolean {
  return setTemporaryLibraryRoot(null)
}

function isTemporaryLibraryActive(): boolean {
  return !!temporaryLibraryRoot
}

// 关闭当前文档回到"无打开文件"的空白状态（初始启动态：空编辑器 + 隐藏预览 + 无 PDF）。
// 纯清理，不写入最近列表——"最近"只由打开/保存动作维护；幂等，可重复调用。
async function closeToBlank(): Promise<void> {
  try {
    try { if (wysiwyg) await setWysiwygEnabled(false) } catch {}
    try { if (currentFilePath) extWatcherIntegration?.unregisterFor(currentFilePath) } catch {}
    // PDF 视图态清理（缓存的 iframe 留在 pdfHost 内不销毁，仅切回 md 宿主）
    _currentPdfSrcUrl = null
    _currentPdfIframe = null
    try { setPreviewKind('md') } catch {}
    try { editor.value = '' } catch {}
    currentFilePath = null as any
    dirty = false
    mode = 'edit'
    try { preview.classList.add('hidden') } catch {}
    const toggleBtn = document.getElementById('btn-toggle') as HTMLButtonElement | null
    if (toggleBtn) toggleBtn.textContent = '阅读'
    try { titlebarStatusApi?.refreshTitle() } catch {}
    try { titlebarStatusApi?.refreshStatus() } catch {}
    try { titlebarStatusApi?.syncToggleButton() } catch {}
    // 大纲面板可见时重建，避免残留旧文档大纲
    try {
      const outline = document.getElementById('lib-outline') as HTMLDivElement | null
      if (outline && shouldUpdateOutlinePanel(outlineLayout, outline)) {
        _outlineLastSignature = ''
        setTimeout(() => { try { outlineApi.renderOutlinePanel() } catch {} }, 0)
      }
    } catch {}
  } catch (e) {
    console.warn('关闭到空白状态失败:', e)
  }
}

// 校验单路径当前是否可打开（字符串、存在、不是目录）
async function isOpenableFilePath(p: unknown): Promise<boolean> {
  try {
    if (!p || typeof p !== 'string') return false
    if (await isDirectoryPath(p)) return false
    return !!(await statFileAnySafe(p))
  } catch {
    return false
  }
}

// 从最近列表（库优先，无库回落全局）+ 库内"当前文件"标识，挑出启动/切库要全量
// 打开的文件集合：paths=全部仍可打开的 recent（保持 recent 顺序，存在性校验并发执行、
// 按原序回填，跳过目录与失效项）；库内记录的 currentFile（最后激活标签）若因 recent 截断
// （RECENT_MAX=5）不在列表中，也补入一并打开；
// active=应激活的标签（currentFile 优先，校验失败回落 paths[0]）。
async function pickRecentSetToOpen(): Promise<{ paths: string[]; active: string | null }> {
  const paths: string[] = []
  try {
    const recents = await getRecent(store)
    // Office 缓存路径判定与存在性校验解耦：判定函数一次性加载（保持 import 失败时
    // "不过滤"的原语义），存在性校验用 allSettled 并发——任一失败不影响其余，
    // 再按 recent 原序过滤，保持串行版的容错语义
    let isOfficeCachePath: (p: any) => boolean = () => false
    try {
      const m = await import('./extensions/officePreview')
      isOfficeCachePath = (p: any) => m.isOfficePreviewCachePath(p)
    } catch {}
    const candidates: string[] = []
    for (const p of recents) {
      if (!p || typeof p !== 'string') continue
      // Office 预览缓存目录里的临时副本不参与恢复：重开无意义，且重开会经
      // openFile2 触发库根同步，把当前库翻切成只含临时副本的"临时库"
      try { if (isOfficeCachePath(p)) continue } catch {}
      candidates.push(p)
    }
    const checks = await Promise.allSettled(candidates.map((p) => isOpenableFilePath(p)))
    for (let i = 0; i < candidates.length; i++) {
      const r = checks[i]
      if (r.status === 'fulfilled' && r.value) paths.push(candidates[i])
    }
  } catch {}
  let active: string | null = null
  try {
    const cur = await getLibraryCurrentFile()
    let curIsOfficeCache = false
    try {
      const m = await import('./extensions/officePreview')
      curIsOfficeCache = m.isOfficePreviewCachePath(cur)
    } catch {}
    // 同 recent 过滤：缓存目录里的临时副本不作为"当前文件"恢复
    if (cur && !curIsOfficeCache && await isOpenableFilePath(cur)) {
      if (!paths.includes(cur)) paths.push(cur)
      active = cur
    }
  } catch {}
  if (!active) active = paths[0] || null
  return { paths, active }
}

// 把文件集合全部打开为标签（首个文件复用当前空白标签，其余新建；已打开的由
// flymdOpenFile 挂钩自动"切换到已有标签"去重），最后激活 active 对应的标签
// （不改变标签顺序）。批量打开期间屏蔽脏文档切换询问，且不推入 recent
// （避免打开顺序反转库配置记录的"最近使用顺序"）。
// 批量期间通过 quiet: true 参数让 openFile2 跳过每个文件的完整预览渲染/后台所见切换/
// 面板刷新：这些只对最终激活标签有意义，逐文件执行会把刚显示窗口的主线程占满
// （"窗口出来了但操作要卡一会"），统一在批量结束后补一次。
async function openRecentSetAsTabs(paths: string[], active: string | null, startup = false): Promise<void> {
  _suppressOpenSwitchConfirm = true
  _suppressRecentPush = true
  _batchOpenWantsWysiwyg = false
  try {
    // 普通文本标签只恢复元数据。PDF、Office 和扩展处理的文件继续走专用打开流程。
    const deferText = !!active && !!tabManager.getActiveTab() && paths.every(p => /\.(md|markdown|txt)$/i.test(p))
    for (const p of paths) {
      if (deferText && p !== active) continue
      // perf 批次 H：当前激活文件已在启动首波打开并渲染完毕——批量重开同文件会
      // 触发一次完整的 623KB 重渲染（真机实测启动序列同文件被渲染 3 遍 ≈ 30s）
      try { if (p === currentFilePath) continue } catch {}
      try { await openFile2(p, { quiet: true }) } catch (e) { console.warn('打开最近文件失败:', p, e) }
    }
    if (deferText && currentFilePath === active) {
      paths.forEach((path, index) => tabManager.restoreInactive(path, index, async file => {
        try { await invoke('grant_open_path', { path: file }) } catch {}
        try {
          return await readTextFileAnySafe(file)
        } catch (error) {
          showError('打开文件失败', error)
          throw error
        }
      }))
    } else if (deferText) {
      for (const path of paths) {
        if (path !== active) await openFile2(path, { quiet: true })
      }
    }
  } finally {
    _suppressOpenSwitchConfirm = false
    _suppressRecentPush = false
  }
  // perf 批次 H：激活目标就是当前文件（首波已渲染）时跳过切换——
  // switchToTab → restoreTabState → refreshPreview 会对同一文件再触发一次全量渲染
  if (active && active !== currentFilePath) {
    try { const m = await import('./tabs/integration'); await m.activateTabByPathIfOpen(active) } catch {}
  }
  // 统一收尾高亮：批量打开期间逐文件触发的文件树高亮同步是异步的
  // （revealAndSelect 内部有目录展开 await），并发竞争可能留下旧路径高亮；
  // 全部打开 + 激活完成后，以最终激活文档为准再同步一次
  // （revealAndSelect 的序号护栏保证本次调用为最终态，不被旧调用覆盖）
  try { await (window as any).flymdRevealInFileTree?.(currentFilePath || null) } catch {}
  // 启动时还要恢复草稿，由启动流程决定最终文档的编辑引擎。
  try { await renderRecentPanel(false) } catch {}
  const wantsWysiwyg = _batchOpenWantsWysiwyg
  _batchOpenWantsWysiwyg = false
  if (startup) return
  const autoEdit = wantsWysiwyg && !wysiwyg && !isOfficePreviewTabActive() && !_currentPdfSrcUrl
  const cm6Size = autoEdit ? cm6TargetSize() : null
  if (cm6Size) {
    cancelReadingPreview()
    await setWysiwygEnabled(true, { cm6Size })
    return
  }
  if (!wysiwyg && mode === 'preview') scheduleRenderPreview()
  if (autoEdit) {
    const shouldCommit = currentEditorGuard()
    const ricW: any = (window as any).requestIdleCallback || ((cb: any) => setTimeout(cb, 800))
    ricW(() => {
      void (async () => {
        try {
          await timedStep('批量还原后启用所见模式', () => setWysiwygEnabled(true, {
            background: true,
            shouldCommit,
          }))
        } catch (e) {
          console.error('[WYSIWYG] 批量还原后启用所见模式失败:', e)
          try { NotificationManager.show('plugin-error', '所见模式自动启用失败，可从模式菜单手动开启') } catch {}
        }
      })()
    }, { timeout: 1500 })
  }
}

// 切库前关闭当前文档：脏文件弹三态（保存/不保存/取消切库），防止切库丢数据。
// 返回 false 表示用户取消切库，调用方应中止；关闭动作不写入最近列表。
async function closeCurrentDocForLibrarySwitch(): Promise<boolean> {
  try {
    if (dirty) {
      const result = await showThreeButtonDialog(t('dlg.switchLib.unsaved'), t('dlg.switchLib.title'))
      if (result === 'cancel') return false
      if (result === 'save') {
        // 保存失败或"另存为"被取消时 dirty 仍为 true → 中止切库
        try {
          if (!currentFilePath) await saveAs()
          else await saveFile()
        } catch { return false }
        if (dirty) return false
      }
      // discard：不保存直接关闭
    }
    await closeToBlank()
    return true
  } catch (e) {
    console.warn('切库关闭文档失败:', e)
    return true
  }
}

async function activatePersistedLibrary(id: string): Promise<void> {
  const prevScope = getLibraryScope()
  // 切库前：当前库作用域仍在，先把标签会话与"当前文件"标识落盘到旧库
  // （标识写入有 500ms 防抖，这里 flush 避免尚未触发就切换作用域导致写错库/丢失）
  try {
    const m = await import('./tabs/integration')
    m.saveSessionForLibrarySwitch()
    await m.flushActiveFileMarkerToLibrary()
  } catch {}
  // 切库先关闭旧库打开的文件（用户取消则中止切库，不改变当前库）
  const closed = await closeCurrentDocForLibrarySwitch()
  if (!closed) return
  clearTemporaryLibraryRoot()
  await setActiveLibId(id)
  await refreshLibraryScopeCache()
  // 切换到不同的持久化库：以库自身配置文件为准——不做完整会话恢复（避免系统层
  // 会话主导打开集合），只重置到单个空白标签供随后复用；未保存草稿随后按新库
  // 会话抢救（restoreDirtyDraftsFromSession）。
  const nextScope = getLibraryScope()
  const tabsMod = await import('./tabs/integration')
  // 重置或切换标签会自动保存会话，需提前取出目标库的旧草稿。
  const drafts = tabsMod.readSessionRawWithMigration()
  if (nextScope.persisted && nextScope.id && nextScope.id !== prevScope.id) {
    await tabsMod.resetToBlankTabForLibrarySwitch()
  }
  // 把新库记录的文件全量打开为标签（recent + currentFile），激活 currentFile，
  // 再抢救新库会话中的未保存草稿；无有效项则保持空白
  try {
    const { paths, active } = await pickRecentSetToOpen()
    if (paths.length) await openRecentSetAsTabs(paths, active)
    else await closeToBlank()
    await tabsMod.restoreDirtyDraftsFromSession(drafts)
    if (active) await tabsMod.activateTabByPathIfOpen(active)
    // 切库最终高亮：同启动流程，草稿抢救/最终激活期间的异步事件可能清掉或
    // 移走高亮，统一在全部完成后以最终激活文档为准收尾一次
    try { await (window as any).flymdRevealInFileTree?.(currentFilePath || null) } catch {}
  } catch (e) {
    console.warn('切库后打开最近文件失败:', e)
  }
}

// 同步"当前库作用域"缓存到 libraryConfig 模块（库内私有配置的读写都以此为依据）。
// 库激活/切换/临时库变化/库删除后都必须调用；变化时会派发 flymd:library:changed。
async function refreshLibraryScopeCache(): Promise<void> {
  try {
    if (temporaryLibraryRoot) {
      setLibraryScopeCache({ id: null, root: temporaryLibraryRoot, persisted: false })
      return
    }
    const lib = await getActiveLibrary()
    if (lib) setLibraryScopeCache({ id: lib.id, root: lib.root, persisted: true })
    else setLibraryScopeCache({ id: null, root: null, persisted: false })
  } catch {}
}

async function syncTemporaryLibraryRootForOpenedPath(path: string): Promise<void> {
  if (_suppressTempLibrarySync) return
  const p = normalizePath(path)
  if (!p) return
  // 硬白名单：Office 预览缓存目录（temp_dir()/flymd-office-preview/...）里的
  // 临时 md/pdf 副本绝不允许翻切库根。本函数是临时库根的唯一翻切入口，在此拦截
  // 即覆盖全部路径（比逐调用点置 _suppressTempLibrarySync 更能防未来新增路径）。
  try {
    const m = await import('./extensions/officePreview')
    if (m.isOfficePreviewCachePath(p)) {
      logInfo('Office 预览缓存路径，跳过临时库根同步', { path: p })
      return
    }
  } catch {}

  const persisted = await findPersistedLibraryForPath(p)
  let nextRoot: string | null = null

  if (persisted) {
    nextRoot = null
  } else if (temporaryLibraryRoot && isInside(temporaryLibraryRoot, p)) {
    nextRoot = temporaryLibraryRoot
  } else if (isMarkdownLikeDocPath(p)) {
    const parent = getParentDir(p)
    nextRoot = parent && !(await isUnsafeTemporaryLibraryRoot(parent)) ? parent : null
  }

  const changed = setTemporaryLibraryRoot(nextRoot)
  if (changed) {
    if (nextRoot) {
      try { showLibrary(true, false) } catch {}
    }
    await refreshLibraryUiAndTree(true)
  }
  if (nextRoot && fileTreeReady) {
    try { await fileTree.revealAndSelect(p) } catch {}
  }
}

async function getLibraryRoot(): Promise<string | null> {
  if (temporaryLibraryRoot) return temporaryLibraryRoot
  // 统一通过 utils 获取当前激活库（兼容 legacy）
  try { return await getActiveLibraryRoot() } catch { return null }
}

// fileTree.init 的选项在历史上被复制到 9 个调用点，且已经漂移：
// 其中两处（重新加载/切换库路径）的 onOpenNewFile 漏掉了「切回编辑模式 +
// 隐藏预览 + 聚焦编辑器」，导致从这两处新建文件后界面停在阅读模式。
// 统一由这里产出，避免再次分叉。
type FileTreeOpts = Parameters<typeof fileTree.init>[1]
function makeFileTreeOpts(overrides?: Partial<FileTreeOpts>): FileTreeOpts {
  return {
    getRoot: getLibraryRoot,
    onOpenFile: async (p: string) => { await openFile2(p) },
    onOpenNewFile: async (p: string) => {
      await openFile2(p)
      mode = 'edit'
      preview.classList.add('hidden')
      try { (editor as HTMLTextAreaElement).focus() } catch {}
    },
    onMoved: async (src: string, dst: string) => {
      try {
        if (currentFilePath === src) {
          currentFilePath = dst as any
          titlebarStatusApi?.refreshTitle()
        }
      } catch {}
    },
    ...(overrides || {}),
  }
}

async function setLibraryRoot(p: string) {
  // 兼容旧代码：设置库路径即插入/更新库并设为激活。
  // upsertLibrary 会把库置为激活但不清已打开的文件，因此随后补完整切库流程：
  // 关闭旧库文件（含未保存确认），按新库自身配置打开现场。
  try {
    clearTemporaryLibraryRoot()
    const lib = await upsertLibrary({ root: p })
    await activatePersistedLibrary(lib.id)
  } catch {}
}

// —— 大纲滚动同步 ——

// 大纲子系统已抽离到 src/modes/outline.ts(outlineApi)。模块级状态 + 函数全部闭包到工厂内。

// 粘贴图片默认保存目录（无打开文件时使用）
// 按库隔离：持久化库激活时读库内 .flymd/config.json 的 defaultPasteDir；否则回落全局 Store
async function getDefaultPasteDir(): Promise<string | null> {
  try {
    const scope = getLibraryScope()
    if (scope.persisted && scope.root) {
      const cfg = await readLibraryConfig()
      if (cfg && typeof cfg.defaultPasteDir === 'string' && cfg.defaultPasteDir) {
        // 库内存相对路径（跨机器兼容）；兼容旧版绝对路径
        return resolveStoredLibraryPath(scope.root, cfg.defaultPasteDir)
      }
    }
    if (!store) return null
    const val = await store.get('defaultPasteDir')
    return (typeof val === 'string' && val) ? val : null
  } catch { return null }
}

// 读取图床上传配置：仅在“启用”且字段完整时返回（用于粘贴/拖拽自动上传）
async function getUploaderConfig(): Promise<AnyUploaderConfig | null> {
  try {
    if (!store) return null
    const up = await getUploaderRaw(store)
    return parseUploaderConfigEnabledOnly(up as any)
  } catch { return null }
}

// 读取图床配置（不受 enabled 影响）：用于管理/相册等场景
async function getUploaderRawConfig(): Promise<AnyUploaderConfig | null> {
  try {
    if (!store) return null
    const up = await getUploaderRaw(store)
    return parseUploaderConfigForManagement(up as any, { enabledOnly: false })
  } catch { return null }
}

// ImageTargetDeps 的统一构造。此前这 10 个字段被复制在 4 个调用点
// （插件 API 桥接 ×2、网页富文本粘贴 ×2），任何一处漏改都会让对应路径的
// 图片落盘行为与其他处不一致。
function makeImageTargetDeps(overrides?: Partial<ImageTargetDeps>): ImageTargetDeps {
  return {
    getCurrentFilePath: () => currentFilePath,
    isTauriRuntime: () => isTauriRuntime(),
    ensureDir: async (dir: string) => { try { await ensureDir(dir) } catch {} },
    exists: async (p: string) => !!(await exists(p as any)),
    getDefaultPasteDir: () => getDefaultPasteDir(),
    getUserPicturesDir: () => getUserPicturesDir(),
    getAlwaysSaveLocalImages: () => getAlwaysSaveLocalImages(),
    getUploaderConfig: () => getUploaderConfig(),
    getTranscodePrefs: () => getTranscodePrefs(),
    writeBinaryFile: async (path: string, bytes: Uint8Array) => { await writeFile(path as any, bytes as any) },
    transcodeToWebpIfNeeded: (blob: Blob, fname: string, quality: number, o: { skipAnimated: boolean }) => transcodeToWebpIfNeeded(blob, fname, quality, o),
    ...(overrides || {}),
  }
}

// 网页粘贴 / forceLocal 场景专用：强制本地保存并禁用图床。
// 这是有意与默认行为不同，故显式命名为常量而不是散落在调用点里。
const FORCE_LOCAL_IMAGE_DEPS: Partial<ImageTargetDeps> = {
  getAlwaysSaveLocalImages: async () => true,
  getUploaderConfig: async () => null,
}

// 将获取上传配置的方法暴露到全局，供所见 V2 的上传插件使用
try {
  if (typeof window !== 'undefined') {
    ;(window as any).flymdGetUploaderConfig = getUploaderConfig
    ;(window as any).flymdGetUploaderRawConfig = getUploaderRawConfig
    ;(window as any).flymdGetUploaderStoreRaw = async () => {
      try {
        if (!store) return null
        return await getUploaderRaw(store)
      } catch { return null }
    }
    ;(window as any).flymdGetCurrentFilePath = () => currentFilePath
    ;(window as any).flymdGetDefaultPasteDir = () => getDefaultPasteDir()
    ;(window as any).flymdAlwaysSaveLocalImages = () => getAlwaysSaveLocalImages()
    ;(window as any).flymdPreferRelativeLocalImages = () => getPreferRelativeLocalImages()
    // libraryContextMenu 的「移动到」用它做越权校验。此前该函数只被读取、
    // 从未被赋值，导致 `!isInside` 恒为真 —— 菜单项永远走 alert 分支，
    // 功能完全不可用，守卫也是死的。
    ;(window as any).flymdIsInside = (root: string, p: string) => { try { return isInside(root, p) } catch { return false } }
    ;(window as any).flymdSaveImageToLocalAndGetPath = (file: File, name: string, force?: boolean) => saveImageToLocalAndGetPath(file, name, force)
    ;(window as any).flymdResolveImageTarget = (blob: Blob, name: string, mime?: string, opts?: any) => resolveImageTarget(
      makeImageTargetDeps(),
      blob,
      name,
      mime,
      { forceLocal: !!opts?.forceLocal, preferRelative: true },
    )
    ;(window as any).flymdRewriteHtmlImages = (html: string, opts?: any) => rewriteHtmlImagesByDownload(
      makeImageTargetDeps(FORCE_LOCAL_IMAGE_DEPS),
      html,
      {
        ...(opts || {}),
        forceLocal: true,
      },
    )
    ;(window as any).flymdRewriteMarkdownImages = (markdown: string, opts?: any) => rewriteMarkdownImagesByDownload(
      makeImageTargetDeps(FORCE_LOCAL_IMAGE_DEPS),
      markdown,
      {
        ...(opts || {}),
        forceLocal: true,
      },
    )
  }
} catch {}

// 暴露标签系统需要的函数（包装器模式）
try {
  if (typeof window !== 'undefined') {
    // 状态获取/设置
    ;(window as any).flymdSetCurrentFilePath = (path: string | null) => {
      const prev = currentFilePath
      currentFilePath = path
      // 联动外部变更监听:旧路径解监听,新路径注册
      try {
        if (prev && prev !== path) extWatcherIntegration?.unregisterFor(prev)
        if (path) extWatcherIntegration?.registerFor(path)
      } catch (e) { console.warn('[extWatcher] flymdSetCurrentFilePath hook failed', e) }
    }
    ;(window as any).flymdSetDirty = (d: boolean) => { dirty = d; titlebarStatusApi?.refreshTitle() }
    ;(window as any).flymdGetMode = () => mode
    ;(window as any).flymdSetMode = (m: Mode) => {
      mode = m
      if (mode === 'preview') {
        try { preview.classList.remove('hidden') } catch {}
      } else {
        closeReadingPreview()
        if (!wysiwyg) try { preview.classList.add('hidden') } catch {}
      }
      try {
        (document.getElementById('btn-toggle') as HTMLButtonElement).textContent = mode === 'edit' ? '阅读' : '源码'
      } catch {}
    }
    ;(window as any).flymdGetWysiwygEnabled = () => wysiwyg
    ;(window as any).flymdGetEditorContent = () => editor?.value ?? ''
    ;(window as any).flymdEnterEditModeForSplit = () => {
      try {
        if (wysiwyg || mode !== 'preview') return false
        mode = 'edit'
        try { preview.classList.add('hidden') } catch {}
        try { editor.focus({ preventScroll: true } as any) } catch { try { editor.focus() } catch {} }
        try { titlebarStatusApi?.syncToggleButton() } catch {}
        try { window.dispatchEvent(new CustomEvent('flymd:mode:changed', { detail: { mode, enteringSplit: true } })) } catch {}
        return true
      } catch {
        return false
      }
    }
    // UI 刷新
    ;(window as any).flymdRefreshTitle = () => titlebarStatusApi?.refreshTitle()
    ;(window as any).flymdRefreshPreview = () => { try { scheduleRenderPreview() } catch {} }
    ;(window as any).flymdCancelSplitPreview = () => {
      if ((window as any).flymdGetSplitPreviewEnabled?.()) cancelReadingPreview()
      else closeReadingPreview()
    }
    ;(window as any).flymdScheduleRenderPreview = (opts?: RenderPreviewOptions) => { try { scheduleRenderPreview(opts) } catch {} }
    ;(window as any).flymdRefreshFileTree = async () => {
      try {
        await fileTree.refresh()
      } catch (e) {
        console.error('[文件树] 手动刷新失败:', e)
      }
    }
    // 多标签切换时：同步库侧栏的选中高亮到当前文档。
    // 串行队列 + 合并：高亮只关心最终状态，排队中的旧路径直接丢弃。
    // 背景：启动批量打开时，旧路径的同步请求可能堵在 fileTree.init 的 await 后面，
    // 等进入 revealAndSelect 时反而拿到更新的序号、覆盖掉正确高亮
    // （激活文档与高亮文件不匹配的根因），因此保序必须做在这一层。
    let _revealRunning = false
    let _revealPending: Array<{ path: string | null; resolve: () => void }> = []
    const doRevealInFileTree = async (path: string | null) => {
      try {
        const treeEl = document.getElementById('lib-tree') as HTMLDivElement | null
        if (treeEl && !fileTreeReady) {
          await fileTree.init(treeEl, makeFileTreeOpts())
          fileTreeReady = true
        }
        // init 失败/未初始化时，revealAndSelect 会自行兜底，不要在这里抛异常
        if (fileTreeReady) {
          await fileTree.revealAndSelect(path)
        }
      } catch {}
    }
    const drainRevealQueue = async () => {
      _revealRunning = true
      try {
        while (_revealPending.length) {
          // 合并：只执行最后入队的路径，之前的直接放行
          const last = _revealPending.pop()!
          const skipped = _revealPending
          _revealPending = []
          for (const s of skipped) { try { s.resolve() } catch {} }
          await doRevealInFileTree(last.path)
          try { last.resolve() } catch {}
        }
      } finally {
        _revealRunning = false
      }
    }
    ;(window as any).flymdRevealInFileTree = (path: string | null): Promise<void> => {
      return new Promise<void>((resolve) => {
        _revealPending.push({ path, resolve })
        if (!_revealRunning) void drainRevealQueue()
      })
    }
    // 模式切换快捷逻辑（等价于 Ctrl+E）
    ;(window as any).flymdToggleModeShortcut = () => handleToggleModeShortcut()
    // 文件操作
    ;(window as any).flymdShowPdfPreview = (path: string, opts?: any) => showPdfPreview(path, opts)
    ;(window as any).flymdOpenFile = openFile2
    ;(window as any).flymdNewFile = newFile
    ;(window as any).flymdSaveFile = saveFile
    ;(window as any).flymdRenamePathWithDialog = (path: string) => renamePathWithDialog(path)
    ;(window as any).flymdRenameCurrentFileForTypecho = async (id: string, title: string) => {
      try {
        if (!currentFilePath) return null
        const idStr = String(id || '').trim()
        const baseTitle = String(title || '').trim()
        let safeTitle = baseTitle || idStr || '未命名'
        safeTitle = safeTitle
          .replace(/[\\/:*?"<>|]/g, '')
          .replace(/\s+/g, '-')
          .replace(/-+/g, '-')
          .replace(/^-+|-+$/g, '')
        if (!safeTitle) safeTitle = idStr || 'untitled'
        const core = idStr ? `${idStr}-${safeTitle}` : safeTitle
        const m = currentFilePath.match(/(\.[^\\/\\.]+)$/)
        const ext = m ? m[1] : ''
        const newName = core + ext
        const newPath = await renameFileSafe(currentFilePath, newName)
        currentFilePath = newPath as any
        titlebarStatusApi?.refreshTitle()
        const treeEl = document.getElementById('lib-tree') as HTMLDivElement | null
        if (treeEl && fileTreeReady) {
          try { await fileTree.refresh() } catch {}
        }
        return newPath
      } catch (e) {
        console.error('[Typecho] 自动重命名当前文件失败', e)
        return null
      }
    }
    // 仅为容器内的 <img> 注入 data-abs-path / data-raw-src：
    // 不在此处启动实际加载（图片实际加载由 exportPdf 的 inlineImagesForPdf 在挂载后接管）。
    // 这样 PDF 导出器（pdf.ts::inlineImagesForPdf）能直接通过 data-abs-path 命中本地相对路径，
    // 解决右键导出时 src 已被替换为 asset: 协议、丢失原始相对路径的问题。
    // 安全考量：仅基于当前 <img> 的 src 解析并覆盖 data-abs-path，
    // 避免信任 Markdown 原始 HTML 中由用户输入带来的 data-abs-path 属性。
    function injectImageAbsPaths(root: ParentNode, currentFilePath?: string | null): void {
      try {
        const imgs = root.querySelectorAll ? root.querySelectorAll('img') : []
        imgs.forEach((img) => {
          try {
            const el = img as HTMLImageElement
            const src = el.getAttribute('src') || ''
            if (!src) return
            // 已可加载协议：无需解析；remote/asset/blob/data 走 remote 分支或保持原样
            if (/^(data:|blob:|https?:|asset:)/i.test(src)) return
            const abs = resolveLocalImageAbsPathFromSrc(src, currentFilePath)
            if (!abs) return
            // 始终用本次解析结果覆盖：保证 data-abs-path 与 src 严格对应，
            // 拒绝来自原始 HTML 的可疑预置值。data-raw-src 同理覆盖。
            el.setAttribute('data-abs-path', abs)
            el.setAttribute('data-raw-src', src)
            // 注意：不进行 WebDAV 同步 remap；remap 失败兜底由 exportPdf 的
            // inlineImagesForPdf 在内联读取失败时再做（避免本地路径被错误改写）。
          } catch {}
        })
      } catch {}
    }

    // Markdown 渲染器（用于 PDF 导出等功能）
    ;(window as any).flymdRenderMarkdown = async (markdown: string): Promise<string> => {
      await ensureRenderer()
      if (!md) throw new Error('Markdown 渲染器未初始化')

      let raw = String(markdown || '')

      // 移除 YAML Front Matter
      try {
        const { body } = splitYamlFrontMatter(raw)
        raw = body
      } catch {}

      // Excel 公式里的 `$` 不是行内数学分隔符：先转义
      raw = protectExcelDollarRefs(raw)

      // 修复 Obsidian callout 内无 > 前缀的空行导致 blockquote 被分断的问题
      try {
        const { normalizeCalloutMarkdown } = await import('./plugins/markdownItCallout')
        if (typeof normalizeCalloutMarkdown === 'function') {
          raw = normalizeCalloutMarkdown(raw)
        }
      } catch {}

      // 确保 highlight.js 核心已加载（见 renderPreview 内同名注释：原逐语言调用已失效）
      // perf F-1.6：按需加载 —— 仅当导出的 Markdown 确实含围栏代码块时才付出加载成本
      try { await ensureHljsForSource(previewRendererDeps, raw) } catch {}
      return md.render(raw)
    }
    // 渲染 Markdown 到指定容器：在纯渲染基础上补全 Mermaid/KaTeX 等 DOM 后处理，
    // 供右键 PDF 导出复用，使其与主菜单导出（走预览 DOM）的内容效果一致。
    // 可选 currentFilePath：用于给 <img> 注入 data-abs-path/data-raw-src，
    // 使导出器（pdf.ts::inlineImagesForPdf）能基于文件路径解析本地相对路径。
    ;(window as any).flymdRenderMarkdownToContainer = async (container: HTMLElement, markdown: string, currentFilePath?: string | null): Promise<void> => {
      const render = (window as any).flymdRenderMarkdown as ((md: string) => Promise<string>) | undefined
      if (typeof render !== 'function') throw new Error('Markdown 渲染器未初始化')
      const rendered = await render(markdown)
      // 导出路径（右键 PDF 等）同样把 md.render 的原始 HTML 写进 DOM。
      // 这里无条件消毒（不受 flymd:sanitizePreview 排障开关影响），
      // 否则「打开恶意 md → 导出 PDF」会绕过预览消毒执行事件属性。
      let safeExportHtml = rendered
      try {
        const mod: any = await import('dompurify')
        const DOMPurify = mod?.default || mod
        safeExportHtml = sanitizePreviewWith(DOMPurify, rendered)
      } catch (e) {
        // 消毒器不可用时拒绝导出，避免 fail-open
        throw new Error('导出前 HTML 消毒失败: ' + String(e))
      }
      container.innerHTML = safeExportHtml
      try { ensurePreviewHeadingIds(container) } catch {}
      // 注入图片绝对路径属性：与主预览路径保持一致，便于导出器直接命中。
      // 必须在 Mermaid/KaTeX 之前处理，避免二者对图片节点做无关转换。
      try { injectImageAbsPaths(container, currentFilePath) } catch {}
      try { await renderMermaidIn(container) } catch {}
      try { await renderKatexPlaceholders(container, true) } catch {}
    }
    // 重新渲染容器内的 Mermaid 节点（PDF 导出用）：
    // 关键：必须无视主题缓存（cache key 不含 theme）与一次性初始化，
    // 否则在 dark mode 应用导出的 PDF 仍会拿到暗色 SVG（classDiagram 黑底/黑字不可见）。
    // 策略：先清缓存，再强制 mermaid.initialize(light)，最后逐节点重新渲染。
    ;(window as any).flymdReRenderMermaidIn = async (container: HTMLElement): Promise<void> => {
      try {
        const figs = Array.from(container.querySelectorAll('.mmd-figure[data-source]')) as HTMLElement[]
        if (figs.length === 0) return
        // 把 .mmd-figure[data-source] 还原为 <div class="mermaid">text</div>
        for (const fig of figs) {
          try {
            const src = String(fig.getAttribute('data-source') || '')
            if (!src) continue
            const div = document.createElement('div')
            div.className = 'mermaid'
            div.textContent = src
            fig.replaceWith(div)
          } catch {}
        }
        // 清空 SVG 缓存：避免 getMermaidConfig() 在 dark 时缓存的暗色 SVG 被复用。
        try { invalidateMermaidSvgCache('pdf-export: force light theme') } catch {}
        // 强制把 Mermaid 重置为未初始化状态，并用 light config 重新初始化。
        // 这样 mermaid.render 内部颜色会按 light theme 生成，避免 classDiagram 黑底黑字。
        const { loadMermaid } = await import('./core/mermaidLoader')
        const mermaid = await loadMermaid()
        const lightCfg = (() => {
          try { return getMermaidConfig() } catch { return { startOnLoad: false, securityLevel: 'strict', theme: 'default' } }
        })()
        // 覆盖 theme：忽略 body.dark-mode / prefers-color-scheme（用户在系统暗色环境下也想要亮色 PDF）
        try { lightCfg.theme = 'default' } catch {}
        try { if (lightCfg.themeVariables) delete lightCfg.themeVariables } catch {}
        try { mermaid.initialize(lightCfg) } catch (e) { try { console.error('[PDF导出] Mermaid light 初始化失败', e) } catch {} }
        // 逐节点重新渲染
        const nodes = Array.from(container.querySelectorAll('.mermaid')) as HTMLElement[]
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i]
          const code = el.textContent || ''
          const hash = hashMermaidCode(code)
          const renderId = `${hash}-pdf-${Date.now()}-${i}`
          try {
            const { svg } = await mermaid.render(renderId, code)
            // 安全整改 F-1.3：与三处主插入点共用同一个消毒 helper
            const svgEl = await buildSanitizedMermaidSvg(svg || '')
            if (svgEl) {
              try { normalizeMermaidSvg(svgEl) } catch {}
              const desiredId = `${hash}-pdf-${i}`
              if (!svgEl.id) svgEl.id = desiredId
              const fig = document.createElement('div')
              fig.className = 'mmd-figure'
              try { fig.dataset.source = code } catch {}
              fig.appendChild(svgEl)
              try { fig.appendChild(createMermaidToolsFor(svgEl)) } catch {}
              el.replaceWith(fig)
              try { postAttachMermaidSvgAdjust(svgEl) } catch {}
            }
          } catch {}
        }
      } catch {}
    }
    // 在系统文件管理器中打开（Windows: 资源管理器 / macOS: Finder / Linux: 默认文件管理器）
    ;(window as any).flymdOpenInExplorer = async (path: string, isDir?: boolean) => {
      try {
        const p = String(path || '').trim()
        if (!p) return

        // 文件：打开父目录；文件夹：直接打开该文件夹。
        const raw = p.replace(/[\\/]+$/, '')
        let target = isDir ? raw : (raw.replace(/[\\/][^\\/]*$/, '') || raw)

        // Windows 盘符根目录：C: -> C:\ （否则资源管理器会打开“当前目录”而非盘符根）
        if (/^[A-Za-z]:$/.test(target)) target += '\\'

        await openPathGuarded(target)
      } catch {}
    }
    // 便签模式：以新实例打开并自动进入便签模式
    ;(window as any).flymdCreateStickyNote = async (path: string) => {
      try {
        await invoke('open_as_sticky_note', { path })
      } catch (e) {
        console.error('[便签] 创建便签失败:', e)
        throw e
      }
    }
    // 确认对话框
    ;(window as any).flymdConfirmNative = confirmNative
    // 所见模式内容替换：仅在 V2 已启用且当前处于所见模式时才生效
    ;(window as any).flymdWysiwygV2ReplaceAll = async (md: string) => {
      try {
        if (!wysiwyg || !wysiwygV2Active) return
        await wysiwygV2ReplaceAll(String(md || ''))
      } catch {}
    }
  }
} catch {}

// 暴露通知管理器供其他模块使用
try {
  ;(window as any).NotificationManager = NotificationManager
} catch {}

// 读取“总是保存到本地”配置
async function getAlwaysSaveLocalImages(): Promise<boolean> {
  try {
    if (!store) return false
    const up = await getUploaderRaw(store)
    if (!up || typeof up !== 'object') return false
    return !!(up as any).alwaysLocal
  } catch { return false }
}

// 读取“本地图片写入相对路径”配置（仅影响插入行为，不改已有内容）
async function getPreferRelativeLocalImages(): Promise<boolean> {
  try {
    if (!store) return false
    const up = await getUploaderRaw(store)
    if (!up || typeof up !== 'object') return false
    return !!(up as any).localPreferRelative
  } catch { return false }
}

// 读取图片转码偏好（即使未启用图床也可读取）
async function getTranscodePrefs(): Promise<{ convertToWebp: boolean; webpQuality: number; saveLocalAsWebp: boolean }> {
  try {
    if (!store) return { convertToWebp: false, webpQuality: 0.85, saveLocalAsWebp: false }
    const up = await getUploaderRaw(store)
    const o = (up && typeof up === 'object') ? (up as any) : null
    return {
      convertToWebp: !!o?.convertToWebp,
      webpQuality: (typeof o?.webpQuality === 'number' ? o.webpQuality : 0.85),
      saveLocalAsWebp: !!o?.saveLocalAsWebp,
    }
  } catch { return { convertToWebp: false, webpQuality: 0.85, saveLocalAsWebp: false } }
}

// 抓取网页 <title>，用于将纯 URL 粘贴转换为 [标题](url)
async function fetchPageTitle(url: string): Promise<string | null> {
  try {
    const { fetchTextSmart } = await import('./extensions/runtime')
    const html = await fetchTextSmart(url)
    if (!html) return null
    const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    if (!m) return null
    let title = m[1] || ''
    // 归一化空白，避免标题里带有多行/多空格
    title = title.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (!title) return null
    return title
  } catch {
    return null
  }
}

// 暴露到全局，供所见模式在粘贴 URL 时复用同一套抓取标题逻辑
try { (window as any).flymdFetchPageTitle = fetchPageTitle } catch {}

// 图床设置对话框入口：委托给独立 UI 模块，减少 main.ts 体积
async function openUploaderDialog(): Promise<void> {
  await openUploaderDialogInternal({
    getStore: () => store,
    showError,
    setUploaderEnabledSnapshot(enabled: boolean) {
      uploaderEnabledSnapshot = enabled
    },
  })
}

function updateLibrarySideButton() {
  try {
    const btn = document.getElementById('lib-side') as HTMLButtonElement | null
    if (!btn) return
    btn.innerHTML = librarySide === 'right' ? ribbonIcons.sidebarRight : ribbonIcons.sidebarLeft
    btn.title = t(librarySide === 'right' ? 'lib.side.right' : 'lib.side.left')
  } catch {}
}

function syncLibraryEdgeState(libVisible: boolean) {
  try {
    if (!_libEdgeEl) return
    _libEdgeEl.style.display = (!libraryDocked && !libVisible) ? 'block' : 'none'
    if (librarySide === 'right') {
      _libEdgeEl.style.left = ''
      _libEdgeEl.style.right = '0'
    } else {
      _libEdgeEl.style.left = '0'
      _libEdgeEl.style.right = ''
    }
  } catch {}
}

function syncLibraryFloatToggle() {
  try {
    if (!_libFloatToggleEl) {
      return
    }
    _libFloatToggleEl.classList.toggle('side-right', librarySide === 'right')
    _libFloatToggleEl.classList.toggle('side-left', librarySide !== 'right')
    _libFloatToggleEl.innerHTML = librarySide === 'right' ? '&lt;' : '&gt;'
  } catch {}
}

  // 根据当前大纲布局模式应用布局（大纲剥离/嵌入）
function applyOutlineLayout() {
  try {
    const container = document.querySelector('.container') as HTMLDivElement | null
    const libraryEl = document.getElementById('library') as HTMLDivElement | null
    const outlineEl = document.getElementById('lib-outline') as HTMLDivElement | null
    if (!container || !outlineEl) return

    const treeEl = libraryEl?.querySelector('#lib-tree') as HTMLDivElement | null
    const tabFiles = libraryEl?.querySelector('#lib-tab-files') as HTMLButtonElement | null
    const tabOutline = libraryEl?.querySelector('#lib-tab-outline') as HTMLButtonElement | null

    // 默认：嵌入库侧栏（与旧行为一致）
    if (outlineLayout === 'embedded') {
      if (libraryEl && outlineEl.parentElement !== libraryEl) {
        libraryEl.appendChild(outlineEl)
      }
      outlineEl.classList.remove('outline-floating', 'side-left', 'side-right')
      container.classList.remove('with-outline-left', 'with-outline-right')
      try { applyOutlineDockUi() } catch {}

      // 嵌入模式：按当前 Tab 决定显示目录/大纲，避免从剥离切回后两者同时可见
      const showOutline = !!tabOutline?.classList.contains('active') && !tabFiles?.classList.contains('active')
      if (treeEl) treeEl.classList.toggle('hidden', showOutline)
      outlineEl.classList.toggle('hidden', !showOutline)

      notifyWorkspaceLayoutChanged()
      return
    }

    // 剥离：挂到容器下作为独立列
    if (outlineEl.parentElement !== container) {
      container.appendChild(outlineEl)
    }
    outlineEl.classList.add('outline-floating')
    const isLeft = outlineLayout === 'left'
    outlineEl.classList.toggle('side-left', isLeft)
    outlineEl.classList.toggle('side-right', !isLeft)

    // 剥离模式：目录始终可见；大纲是否显示由“是否有内容”决定
    if (treeEl) treeEl.classList.remove('hidden')
    syncDetachedOutlineVisibility(outlineLayout, container, outlineEl, getOutlineDocked())
    try { applyOutlineDockUi() } catch {}

    notifyWorkspaceLayoutChanged()
  } catch {}
}

  // 布局变化通知：供插件/外部代码在库/大纲/Panel 变化时重新计算工作区
  function notifyWorkspaceLayoutChanged(): void {
    try {
      const winAny = window as any
      const fn = winAny && winAny.__onWorkspaceLayoutChanged
      if (typeof fn === 'function') fn()
    } catch {}
  }

  // 库面板显示/隐藏：使用覆盖式抽屉，不再改动容器布局（避免编辑区被右移抖动）
  function applyLibraryLayout() {
  let visible = false
  try {
    const lib = document.getElementById('library') as HTMLDivElement | null
    const container = document.querySelector('.container') as HTMLDivElement | null
    if (lib) {
      lib.classList.toggle('side-right', librarySide === 'right')
      lib.classList.toggle('side-left', librarySide !== 'right')
      const toggleBtn = document.getElementById('lib-toggle') as HTMLButtonElement | null
      if (toggleBtn) toggleBtn.textContent = librarySide === 'right' ? '>' : '<'
      visible = !lib.classList.contains('hidden')
    }
      if (container) {
        container.classList.remove('with-library-left', 'with-library-right')
        if (visible && libraryDocked) {
          container.classList.add('with-library')
          container.classList.add(librarySide === 'right' ? 'with-library-right' : 'with-library-left')
        } else {
          container.classList.remove('with-library')
        }
      }
    } catch {}
    // 库布局变化后，同步更新大纲布局（用于处理“库固定/位置改变时大纲列位置更新”）
    try { applyOutlineLayout() } catch {}
    notifyWorkspaceLayoutChanged()
  syncLibraryEdgeState(visible)
  syncLibraryFloatToggle()
  syncCustomTitlebarPlacement()
}

  // 库面板显示/隐藏：使用覆盖式抽屉为默认；若开启“固定”，则并排显示
  function showLibrary(show: boolean, persist = true) {
  libraryVisible = !!show
  const lib = document.getElementById('library') as HTMLDivElement | null
  if (!lib) return
  lib.classList.toggle('hidden', !show)
    applyLibraryLayout()
  if (show && !fileTreeReady) {
    void (async () => {
      try { await refreshLibraryUiAndTree(true) } catch {}
    })()
  }
  // 非固定模式：绑定悬停离开自动隐藏
  if (show && !libraryDocked) {
    try {
      // 仅绑定一次
      if (!(lib as any)._hoverBound) {
        const onEnter = () => { if (_libLeaveTimer != null) { clearTimeout(_libLeaveTimer); _libLeaveTimer = null } }
        const onLeave = (ev: MouseEvent) => {
          try {
            if (libraryDocked) return
            const rt = ev.relatedTarget as Node | null
            if (rt && lib.contains(rt)) return
            if (_libLeaveTimer != null) { clearTimeout(_libLeaveTimer); _libLeaveTimer = null }
            _libLeaveTimer = window.setTimeout(() => {
              try { if (!libraryDocked && lib && !lib.matches(':hover')) showLibrary(false, false) } catch {}
            }, 200)
          } catch {}
        }
        lib.addEventListener('mouseenter', onEnter)
        lib.addEventListener('mouseleave', onLeave)
        ;(lib as any)._hoverBound = true
      }
    } catch {}
  }
    // 更新边缘热区可见性
    try {
      const libVisible = !lib.classList.contains('hidden')
      syncLibraryEdgeState(libVisible)
    } catch {}
  if (persist) { void persistLibraryVisible() }
}

  async function setLibraryDocked(docked: boolean, persist = true) {
    libraryDocked = !!docked
    writeLibraryDockedToLocalStorage(libraryDocked)
    try {
      if (persist && store) {
        await store.set('libraryDocked', libraryDocked)
        await store.save()
      }
    } catch {}
    // 更新按钮图标和提示
    try {
      const btn = document.getElementById('lib-pin') as HTMLButtonElement | null
      if (btn) {
        btn.innerHTML = libraryDocked ? ribbonIcons.pinOff : ribbonIcons.pin
        btn.title = libraryDocked ? t('lib.pin.auto') : t('lib.pin.fixed')
      }
    } catch {}
    applyLibraryLayout()
    // 若当前已显示且切到“非固定”，补绑定悬停自动隐藏
    try {
      const lib = document.getElementById('library') as HTMLDivElement | null
      if (lib && !lib.classList.contains('hidden') && !libraryDocked) showLibrary(true, false)
    } catch {}
  }

  async function getLibraryDocked(): Promise<boolean> {
    const fromLs = readLibraryDockedFromLocalStorage()
    if (fromLs != null) { libraryDocked = fromLs; return fromLs }
    try {
      if (!store) return libraryDocked
      const v = await store.get('libraryDocked')
      libraryDocked = !!v
      writeLibraryDockedToLocalStorage(libraryDocked)
      return libraryDocked
    } catch {
      return libraryDocked
    }
  }

async function persistLibraryVisible() {
  try { if (!store) return; await store.set('libraryVisible', libraryVisible); await store.save() } catch {}
}

  async function getLibraryVisible(): Promise<boolean> {
  try {
    if (!store) return libraryVisible
    const v = await store.get('libraryVisible')
    if (typeof v === 'boolean') return v
  } catch {}
    return true
  }

  const OUTLINE_LAYOUT_KEY = 'outlineLayout'
  const OUTLINE_LAYOUT_LS_KEY = 'flymd:outlineLayout'
  function isOutlineLayout(v: any): v is OutlineLayout { return v === 'embedded' || v === 'left' || v === 'right' }

  // 大纲布局：右键菜单 UI（挂在“大纲”标签上）
  function showOutlineLayoutMenu(x: number, y: number) {
    try {
      const existing = document.getElementById('outline-layout-menu') as HTMLDivElement | null
      if (existing && existing.parentElement) existing.parentElement.removeChild(existing)
      const menu = document.createElement('div')
      menu.id = 'outline-layout-menu'
      menu.style.position = 'fixed'
      menu.style.zIndex = '99999'
      menu.style.left = `${x}px`
      menu.style.top = `${y}px`
      menu.style.background = 'var(--bg)'
      menu.style.border = '1px solid var(--border)'
      menu.style.borderRadius = '8px'
      menu.style.padding = '4px 0'
      menu.style.boxShadow = '0 8px 24px rgba(15,23,42,0.2)'
      menu.style.minWidth = '140px'
      menu.style.fontSize = '12px'

      // 菜单标题：提示用户这是“大纲布局”菜单
      try {
        const title = document.createElement('div')
        title.textContent = t('outline.layout') || '大纲布局'
        title.style.padding = '6px 12px'
        title.style.fontSize = '12px'
        title.style.fontWeight = '600'
        title.style.color = 'var(--fg)'
        title.style.opacity = '0.85'
        title.style.cursor = 'default'
        title.style.userSelect = 'none'
        title.style.borderBottom = '1px solid var(--border)'
        title.style.marginBottom = '4px'
        menu.appendChild(title)
      } catch {}
      const makeItem = (label: string, mode: OutlineLayout) => {
        const item = document.createElement('div')
        item.textContent = label
        item.style.padding = '6px 12px'
        item.style.cursor = 'pointer'
        item.style.whiteSpace = 'nowrap'
        item.style.color = 'var(--fg)'
        if (outlineLayout === mode) {
          item.style.fontWeight = '600'
        }
        item.addEventListener('mouseenter', () => { item.style.background = 'rgba(148,163,184,0.16)' })
        item.addEventListener('mouseleave', () => { item.style.background = 'transparent' })
        item.addEventListener('click', () => {
          try { void setOutlineLayout(mode) } catch {}
          // 必须走 close()：它会一并摘掉 onDocClick/onDocCtx 这两个 capture 阶段的
          // document 监听器。直接 removeChild(menu) 会让它们残留在文档上，
          // 每切换一次布局就泄漏一对。
          close()
        })
        return item
      }
      menu.appendChild(makeItem('内嵌模式', 'embedded'))
      menu.appendChild(makeItem('独立左侧', 'left'))
      menu.appendChild(makeItem('独立右侧', 'right'))
      try { appendOutlineDockMenuItems(menu, outlineLayout) } catch {}
      const close = () => {
        try {
          document.removeEventListener('click', onDocClick, true)
          document.removeEventListener('contextmenu', onDocCtx, true)
          if (menu.parentElement) menu.parentElement.removeChild(menu)
        } catch {}
      }
      const onDocClick = (ev: MouseEvent) => {
        try {
          if (menu.contains(ev.target as Node)) return
        } catch {}
        close()
      }
      const onDocCtx = (ev: MouseEvent) => {
        try {
          if (menu.contains(ev.target as Node)) return
        } catch {}
        close()
      }
      document.addEventListener('click', onDocClick, true)
      document.addEventListener('contextmenu', onDocCtx, true)
      document.body.appendChild(menu)
    } catch {}
  }

  async function setOutlineLayout(mode: OutlineLayout, persist = true): Promise<void> {
    outlineLayout = mode
    // 本地快速记忆：即使 Store 不可用也能恢复（并且关闭时导出便携配置更稳）
    try { localStorage.setItem(OUTLINE_LAYOUT_LS_KEY, outlineLayout) } catch {}
    try {
      if (persist && store) {
        await store.set(OUTLINE_LAYOUT_KEY, outlineLayout)
        await store.save()
      }
    } catch {}
    applyOutlineLayout()
    // 剥离布局：切换后立刻刷新一次，保证“无大纲自动隐藏/有大纲自动出现”即时生效
    try { if (outlineLayout !== 'embedded') outlineApi.renderOutlinePanel() } catch {}
  }

  async function getOutlineLayout(): Promise<OutlineLayout> {
    let fromLs: OutlineLayout | null = null
    try {
      const v = localStorage.getItem(OUTLINE_LAYOUT_LS_KEY)
      if (isOutlineLayout(v)) fromLs = v
    } catch {}

    if (fromLs) {
      outlineLayout = fromLs
      return fromLs
    }

    let fromStore: OutlineLayout | null = null
    try {
      if (store) {
        const v = await store.get(OUTLINE_LAYOUT_KEY)
        if (isOutlineLayout(v)) fromStore = v
      }
    } catch {}

    // localStorage 写入是同步的，更接近“用户刚刚点的那一下”；优先用它，再把 Store 补齐
    const picked = fromLs ?? fromStore ?? outlineLayout

    try { if (picked !== fromLs) localStorage.setItem(OUTLINE_LAYOUT_LS_KEY, picked) } catch {}
    try { if (store && picked !== fromStore) { await store.set(OUTLINE_LAYOUT_KEY, picked); await store.save() } } catch {}

    return picked
  }

  async function setLibrarySide(side: LibrarySide, persist = true) {
    librarySide = side === 'right' ? 'right' : 'left'
    writeLibrarySideToLocalStorage(librarySide)
    try {
      if (persist && store) {
        await store.set('librarySide', librarySide)
        await store.save()
      }
    } catch {}
    updateLibrarySideButton()
    applyLibraryLayout()
  }

  async function getLibrarySide(): Promise<LibrarySide> {
    const fromLs = readLibrarySideFromLocalStorage()
    if (fromLs) { librarySide = fromLs; return fromLs }
    try {
      if (!store) return librarySide
      const v = await store.get('librarySide')
      if (v === 'left' || v === 'right') {
        librarySide = v
        writeLibrarySideToLocalStorage(v)
        return v
      }
    } catch {}
    return librarySide
    }

// ========== 专注模式（Focus Mode）==========
// 隐藏顶栏，鼠标移到顶部边缘时自动显示

function initFocusModeEvents() {
  // 将 DOM 事件绑定的具体实现拆分到 modes/focusModeUi.ts，降低 main.ts 复杂度
  initFocusModeEventsImpl({
    isFocusModeEnabled,
    setFocusModeFlag,
    getMode: () => mode,
    setMode: (m) => { mode = m },
    getWysiwyg: () => wysiwyg,
    setWysiwygEnabled,
    getStickyNoteMode: () => stickyNoteMode,
    getPreviewElement: () => preview,
    syncToggleButton: () => { try { titlebarStatusApi?.syncToggleButton() } catch {} },
    notifyModeChange: () => { try { notifyModeChange() } catch {} },
    updateFocusSidebarBg: () => { try { updateFocusSidebarBg() } catch {} },
  })
}

// initPlatformClass / initWindowDrag 已抽离到 src/modes/platformInit.ts
// 平台依赖(isCompactTitlebarEnabled / isFocusModeEnabled / stickyNoteMode/Locked / getCurrentWindow)走 factory deps。

// 窗口边缘 resize 初始化：为 decorations: false 时提供窗口调整大小功能

// 更新专注模式下侧栏背景色：跟随编辑区背景色和网格设置
function updateFocusSidebarBg() {
  updateFocusSidebarBgImpl({
    isFocusModeEnabled,
    getMode: () => mode,
    getWysiwyg: () => wysiwyg,
  })
}

// 便签配置宿主：封装配置读写与外观控制
const stickyNotePrefsHost: StickyNotePrefsHost = createStickyNotePrefsHost({
  appLocalDataDir,
  readTextFileAnySafe,
  writeTextFileAnySafe,
  getStore: () => store,
  getOpacity: () => stickyNoteOpacity,
  setOpacity: (v) => { stickyNoteOpacity = v },
  getColor: () => stickyNoteColor,
  setColor: (c) => { stickyNoteColor = c },
  getReminders: () => stickyNoteReminders,
  setReminders: (m) => { stickyNoteReminders = m },
})

const loadStickyNotePrefs = stickyNotePrefsHost.loadStickyNotePrefs
const saveStickyNotePrefs = stickyNotePrefsHost.saveStickyNotePrefs
const toggleStickyOpacitySlider = stickyNotePrefsHost.toggleStickyOpacitySlider
const toggleStickyColorPicker = stickyNotePrefsHost.toggleStickyColorPicker

// 监听模式切换事件，更新专注模式侧栏背景和外圈UI颜色
window.addEventListener('flymd:mode:changed', (ev: Event) => {
  const enteringSplit = (ev as CustomEvent).detail?.enteringSplit
  if (wysiwyg || (mode === 'edit' && !enteringSplit && !(window as any).flymdGetSplitPreviewEnabled?.())) closeReadingPreview()
  try { updateFocusSidebarBg() } catch {}
  // 更新外圈UI颜色（标题栏、侧栏等）跟随当前模式背景
  try {
    const detail = (ev as CustomEvent).detail || {}
    // 优先使用事件携带的模式信息，否则使用全局 mode/wysiwyg 状态
    let currentMode: 'edit' | 'wysiwyg' | 'preview' = 'edit'
    if (detail.wysiwyg === true) {
      currentMode = 'wysiwyg'
    } else if (detail.mode === 'preview' || (typeof detail.mode === 'undefined' && mode === 'preview')) {
      currentMode = 'preview'
    } else if (detail.wysiwyg === false && wysiwyg === false) {
      currentMode = mode === 'preview' ? 'preview' : 'edit'
    }
    updateChromeColorsForMode(currentMode)
  } catch {}
})
// 监听主题变更事件，更新专注模式侧栏背景
window.addEventListener('flymd:theme:changed', () => updateFocusSidebarBg())

// 监听夜间模式切换事件，重置 mermaid 并刷新预览
window.addEventListener('flymd:darkmode:changed', async () => {
  try {
    // 清除 mermaid SVG 缓存，避免使用旧主题的缓存
    try { invalidateMermaidSvgCache() } catch {}
    // 根据当前模式刷新预览
    if (mode === 'preview') {
      await renderPreview()
    } else if (wysiwyg) {
      scheduleWysiwygRender()
    }
  } catch {}
})

// 代码块自动换行开关：恢复 body class；切换时按当前模式重渲染（阅读模式需重算行号高度）
try { initCodeWrap() } catch {}
window.addEventListener('flymd:codeWrap:changed', async () => {
  try {
    if (mode === 'preview') {
      await renderPreview()
    } else if (wysiwyg) {
      scheduleWysiwygRender()
    }
  } catch {}
})

// 暴露 updateFocusSidebarBg 到全局，供其他模块调用
;(window as any).updateFocusSidebarBg = () => {
  try { updateFocusSidebarBg() } catch {}
}

// ========== 专注模式结束 ==========

// ========== 便签模式 ==========
// 便签 UI 行为：通过 modes/stickyNoteUi.ts 集中实现，main.ts 只注入状态与依赖
// 便签自动保存：内容一变就落盘（防抖 + 串行写，避免写盘风暴/乱序覆盖）
const _stickyAutoSaver = createStickyAutoSaver({
  isStickyNoteMode: () => stickyNoteMode,
  isDirty: () => dirty,
  hasCurrentFile: () => !!currentFilePath,
  saveNow: () => saveFile(),
})
const stickyNoteUi: StickyNoteUiHandles = createStickyNoteUi({
  getMode: () => mode,
  setMode: (m) => { mode = m },
  getStickyNoteMode: () => stickyNoteMode,
  getStickyTodoAutoPreview: () => stickyTodoAutoPreview,
  setStickyTodoAutoPreview: (v) => { stickyTodoAutoPreview = v },
  isWysiwygActive: () => !!wysiwyg || !!wysiwygV2Active,
  getEditor: () => editor,
  getPreview: () => preview,
  markDirtyAndRefresh: () => {
    try {
      dirty = true
      titlebarStatusApi?.refreshTitle()
      titlebarStatusApi?.refreshStatus()
      _stickyAutoSaver.schedule()
    } catch {}
  },
  flushAutoSave: () => _stickyAutoSaver.flush(),
  renderPreview: async () => scheduleRenderPreview(),
  syncToggleButton: () => { try { titlebarStatusApi?.syncToggleButton() } catch {} },
  notifyModeChange: () => { try { notifyModeChange() } catch {} },
  getStickyNoteLocked: () => stickyNoteLocked,
  setStickyNoteLocked: (v) => { stickyNoteLocked = v },
  getStickyNoteOnTop: () => stickyNoteOnTop,
  setStickyNoteOnTop: (v) => { stickyNoteOnTop = v },
  getCurrentWindow,
  importDpi: () => import('@tauri-apps/api/dpi'),
  toggleStickyOpacitySlider,
  toggleStickyColorPicker,
})

const {
  maybeAutoReturnStickyPreview,
  scheduleAdjustStickyHeight,
  createStickyNoteControls,
} = stickyNoteUi

// 便签模式运行时依赖：由 stickyNote.ts 统一驱动模式切换与窗口行为
const stickyNoteModeDeps: StickyNoteModeDeps = {
  loadPrefs: () => loadStickyNotePrefs(),
  getStore: () => store,
  getMode: () => mode,
  setMode: (m) => { mode = m },
  isWysiwygActive: () => !!wysiwyg || !!wysiwygV2Active,
  disableWysiwyg: () => setWysiwygEnabled(false),
  renderPreview: async () => scheduleRenderPreview(),
  showPreviewPanel: (show) => {
    try {
      preview.classList.toggle('hidden', !show)
    } catch {}
  },
  syncToggleButton: () => {
    try { titlebarStatusApi?.syncToggleButton() } catch {}
  },
  openFile: (filePath) => openFile2(filePath),
  toggleFocusMode: (enable) => toggleFocusMode(enable, store),
  showLibrary: (show, focus) => showLibrary(show, focus),
  createControls: () => createStickyNoteControls(),
  forceLightTheme: () => {
    try { document.body.classList.remove('dark-mode') } catch {}
  },
  addBodyStickyClass: () => {
    try { document.body.classList.add('sticky-note-mode') } catch {}
  },
  applyAppearance: (color, opacity) => applyStickyNoteAppearance(color, opacity),
  scheduleAdjustHeight: () => { scheduleAdjustStickyHeight() },
  getCurrentWindow: () => getCurrentWindow(),
  currentMonitor: () => currentMonitor(),
  importDpi: () => import('@tauri-apps/api/dpi'),
  getScreenSize: () => {
    try {
      const screenW = window?.screen?.availWidth || window?.screen?.width
      const screenH = window?.screen?.availHeight || window?.screen?.height
      if (!screenW || !screenH) return null
      return { width: screenW, height: screenH }
    } catch {
      return null
    }
  },
  logError: (scope, e) => {
    console.error('[便签模式] ' + scope + ':', e)
  },
}

// 便签模式 todo 按钮(推送 + 提醒)工厂
const stickyTodoActionsApi = createStickyTodoActions({
  getPreview: () => preview,
  getCurrentFilePath: () => currentFilePath,
  getReminders: () => stickyNoteReminders,
  setReminders: (m) => { stickyNoteReminders = m },
  savePrefs: saveStickyNotePrefs,
  getOpacity: () => stickyNoteOpacity,
  getColor: () => stickyNoteColor,
  getPluginAPI: (id) => pluginRuntimeProxy.pluginHost.getPluginAPI(id),
  pluginNotice,
  alert: (msg) => { try { alert(msg) } catch {} },
})

// WYSIWYG caret 反馈工厂(行高亮 + caret dot + 虚拟 padding)
const wysiwygCaretApi = createWysiwygCaret({
  getWysiwyg: () => wysiwyg,
  getEditor: () => editor,
  getPreview: () => preview,
  getLineEl: () => wysiwygLineEl,
  getCaretEl: () => wysiwygCaretEl,
  getPadBottomBasePx: () => _editorPadBottomBasePx,
  setPadBottomBasePx: (n) => { _editorPadBottomBasePx = n },
})

// 进入便签模式
async function enterStickyNoteMode(filePath: string) {
  stickyNoteMode = true
  try {
    const result: StickyNoteModeResult = await enterStickyNoteModeCore(stickyNoteModeDeps, filePath)
    stickyNoteOpacity = result.opacity
    stickyNoteColor = result.color
  } catch (e) {
    console.error('[便签模式] 进入便签模式失败:', e)
  }
}

// ========== 便签模式结束 ==========

// 恢复便签前的窗口大小和位置（供下次正常启动或关闭便签窗口时使用）
async function restoreWindowStateBeforeSticky(): Promise<void> {
  const deps: StickyNoteWindowDeps = {
    getStore: () => store,
    getCurrentWindow,
    importDpi: () => import('@tauri-apps/api/dpi'),
  }
  await restoreWindowStateBeforeStickyCore(deps)
}

// 兜底：强制退出专注模式，恢复原生标题栏（等价于“手动切换一次专注模式再切回来”的效果）
// 已迁移到 modes/focusModeHost.ts：此处仅保留引用（函数签名不变）

async function pickLibraryRoot(): Promise<string | null> {
  try {
    // 库根由 Rust 侧弹原生目录对话框选定（pick_library_root）：
    // 用户意图由系统对话框证明，渲染层无法伪造——这正是
    // grant_fs_scope 不再接受任意路径的前提。
    const p = await pickLibraryRootNative()
    if (!p) return null
    await setLibraryRoot(p)
    return p
  } catch (e) {
    showError('选择库目录失败', e)
    return null
  }
}

// 通用重命名帮助函数：弹出对话框并在文件树/当前文档中同步路径
async function renamePathWithDialog(path: string): Promise<string | null> {
  try {
    const base = path.replace(/[\\/][^\\/]*$/, '')
    const oldFull = path.split(/[\\/]+/).pop() || ''
    const m = oldFull.match(/^(.*?)(\.[^.]+)?$/)
    const oldStem = (m?.[1] || oldFull)
    const oldExt = (m?.[2] || '')
    const newStem = await openRenameDialog(oldStem, oldExt)
    if (!newStem || newStem === oldStem) return null
    const name = newStem + oldExt
    // 对话框输入未净化：含分隔符 / .. 会把文件移到原目录之外
    try { assertSafeEntryName(name) } catch (e) { alert(e instanceof Error ? e.message : String(e)); return null }
    const dst = base + (base.includes('\\') ? '\\' : '/') + name
    if (await exists(dst)) {
      alert('同名已存在')
      return null
    }
    await moveFileSafe(path, dst)
    if (currentFilePath === path) {
      currentFilePath = dst as any
      titlebarStatusApi?.refreshTitle()
    }
    // 通知其他模块：某个文件已从 path 重命名/移动到 dst
    try {
      window.dispatchEvent(new CustomEvent('flymd-file-renamed', { detail: { src: path, dst } }))
    } catch {}
    const treeEl = document.getElementById('lib-tree') as HTMLDivElement | null
    if (treeEl && !fileTreeReady) {
      await fileTree.init(treeEl, makeFileTreeOpts())
      fileTreeReady = true
    } else if (treeEl) {
      await fileTree.refresh()
    }
    try {
      const nodes = Array.from(((document.getElementById('lib-tree') || document.body).querySelectorAll('.lib-node') as any)) as HTMLElement[]
      const node = nodes.find(n => (n as any).dataset?.path === dst)
      if (node) node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    } catch {}
    return dst
  } catch (e) {
    showError('重命名失败', e)
    return null
  }
}

function showFileMenu() {
  mainTopMenusApi.showFileMenu()
}

function showModeMenu() {
  mainTopMenusApi.showModeMenu()
}

let mainTopMenusApi: ReturnType<typeof createMainTopMenus>
mainTopMenusApi = createMainTopMenus({
  t: t as (key: string) => string,
  getAutoSave,
  isPortableModeEnabled,
  openFile2,
  saveFile,
  saveAs,
  renderRecentPanel,
  handleExportConfigFromMenu,
  handleImportConfigFromMenu,
  togglePortableModeFromMenu,
  openFileWatchPrefsDialog,
  saveScrollPosition: () => { try { titlebarStatusApi?.saveScrollPosition() } catch {} },
  restoreScrollPosition: (retries?: number, delay?: number) => { try { titlebarStatusApi?.restoreScrollPosition(retries, delay) } catch {} },
  setWysiwygEnabled,
  notifyModeChange,
  syncToggleButton: () => { try { titlebarStatusApi?.syncToggleButton() } catch {} },
  updateChromeColorsForMode,
  renderPreview,
  preview,
  editor,
  getMode: () => mode,
  setMode: (m) => { mode = m },
  getWysiwyg: () => wysiwyg,
  isOfficePreviewActive: () => isOfficePreviewTabActive(),
  flymdGetSplitPreviewEnabled: () => !!(window as any).flymdGetSplitPreviewEnabled?.(),
})

function changeLocaleWithNotice(pref: LocalePref) {
  try {
    const prevLocale = getLocale()
    setLocalePref(pref)
    applyI18nUi()
    const newLocale = getLocale()
    if (prevLocale === newLocale) return
    const msgPrev = tLocale(prevLocale, 'lang.restartToApply')
    const msgNew = tLocale(newLocale, 'lang.restartToApply')
    NotificationManager.show('extension', msgPrev)
    NotificationManager.show('extension', msgNew)
  } catch {}
}

function showLangMenu() {
  const anchor = document.getElementById('btn-lang') as HTMLDivElement | null
  if (!anchor) return
  const pref = getLocalePref()
  const items: TopMenuItemSpec[] = [
    { label: `${pref === 'auto' ? '✓ ' : ''}${t('lang.auto')}`, action: () => { changeLocaleWithNotice('auto') } },
    { label: `${pref === 'zh' ? '✓ ' : ''}${t('lang.zh')}`, action: () => { changeLocaleWithNotice('zh') } },
    { label: `${pref === 'en' ? '✓ ' : ''}${t('lang.en')}`, action: () => { changeLocaleWithNotice('en') } },
  ]
  showTopMenu(anchor, items)
}

function setLibSwitcherDomState(pos: 'sidebar' | 'ribbon') {
  const ribbonLibs = document.getElementById('ribbon-libs')
  const ribbonDivider = document.getElementById('ribbon-libs-divider')
  const libVaultList = document.getElementById('lib-vault-list')

  if (pos === 'ribbon') {
    ribbonLibs?.classList.remove('hidden')
    // 分隔线是否显示由 ribbon 组件根据库数量决定，避免这里写特殊情况
    ribbonDivider?.classList.add('hidden')
    libVaultList?.classList.add('hidden')
  } else {
    ribbonLibs?.classList.add('hidden')
    ribbonDivider?.classList.add('hidden')
    libVaultList?.classList.remove('hidden')
  }

  return { ribbonLibs, ribbonDivider, libVaultList }
}

// 刷新文件树并更新库名称显示
async function refreshLibraryUiAndTree(refreshTree = true) {
  // 库删除/切换等入口都可能改变当前库，先同步作用域缓存（兜底，幂等）
  try { await refreshLibraryScopeCache() } catch {}
  // 更新库名称显示
  try {
    const id = await getActiveLibraryId()
    let libName = ''
    if (temporaryLibraryRoot) {
      libName = '临时：' + (getPathName(temporaryLibraryRoot) || temporaryLibraryRoot)
    } else if (id) {
      const libs = await getLibraries()
      const cur = libs.find(x => x.id === id)
      libName = cur?.name || ''
    }
    // 更新库侧栏顶部的库名显示
    const elPath = document.getElementById('lib-path') as HTMLSpanElement | null
    if (elPath) elPath.textContent = libName || t('lib.menu')
    // 根据 switcher 位置设置决定刷新哪个组件
    const switcherPos = await getLibSwitcherPosition()
    const { ribbonLibs, ribbonDivider } = setLibSwitcherDomState(switcherPos)
    if (switcherPos === 'ribbon') {
      // ribbon 模式：初始化/刷新 ribbon 库列表，隐藏侧栏库列表
      if (!_ribbonLibsUi && ribbonLibs) {
        _ribbonLibsUi = initRibbonLibraryList(ribbonLibs, {
          getLibraries,
          getActiveLibraryId,
          setActiveLibraryId: async (id: string) => { await activatePersistedLibrary(id) },
          onAfterSwitch: async () => { await refreshLibraryUiAndTree(true) },
          dividerEl: ribbonDivider,
        })
      } else if (_ribbonLibsUi) {
        await _ribbonLibsUi.render()
      }
    } else {
      // sidebar 模式：刷新侧栏库列表，隐藏 ribbon 库列表
      if (_libraryVaultListUi) await _libraryVaultListUi.refresh()
    }
  } catch {}

  if (!refreshTree) return
  try {
    try { const s = await getLibrarySort(store); (fileTree as any).setSort(s as any) } catch {}
    const treeEl = document.getElementById('lib-tree') as HTMLDivElement | null
    if (treeEl && !fileTreeReady) {
      await fileTree.init(treeEl, makeFileTreeOpts())
      fileTreeReady = true
    } else if (treeEl) {
      await fileTree.refresh()
    }
  } catch {}
}

// 快速文件搜索（Quick Switcher）：延迟初始化，减少入口包体积
let _quickSearch: any = null
async function ensureQuickSearch() {
  if (_quickSearch) return _quickSearch
  const { createQuickSearch } = await import('./ui/quickSearch')
  _quickSearch = createQuickSearch({
    getLibraryRoot: async () => {
      try { return await getLibraryRoot() } catch { return null }
    },
    openFile: async (p: string) => { await openFile2(p) },
    showError: (msg: string, err?: any) => showError(msg, err),
    getPluginAPI: (ns: string) => {
      try { return pluginRuntimeProxy.pluginHost.getPluginAPI(ns) } catch { return null }
    },
  })
  return _quickSearch
}
async function showQuickSearch() { await (await ensureQuickSearch()).show() }

// 库选择菜单：列出已保存库并切换；库的增删改名统一放到“库设置”
async function showLibraryMenu() {
  // 优先使用 ribbon 顶部的库选择器按钮，回退到旧版 lib-choose
  const anchor = (document.getElementById('btn-library') || document.getElementById('lib-choose')) as HTMLButtonElement | null
  if (!anchor) return
  try {
    const libs = await getLibraries()
    const activeId = await getActiveLibraryId()
    const items: TopMenuItemSpec[] = []
    for (const lib of libs) {
      const cur = !temporaryLibraryRoot && lib.id === activeId
      const label = (cur ? "\u2714\uFE0E " : '') + lib.name
      items.push({
        label,
        action: async () => {
          try { await activatePersistedLibrary(lib.id) } catch {}
          await refreshLibraryUiAndTree(true)
        }
      })
    }
    // 末尾操作项
    items.push({ label: (t('lib.settings.title') || '库设置') + '…', action: async () => {
      try {
        const { openLibrarySettingsDialog } = await import('./ui/librarySettingsDialog')
        await openLibrarySettingsDialog({
          onRefreshUi: async (opt) => {
            if (opt?.rebuildTree) clearTemporaryLibraryRoot()
            await refreshLibraryUiAndTree(!!opt?.rebuildTree)
            try { if (mode === 'preview') await renderPreview() } catch {}
          },
          // 新增库后走完整切库流程：关闭旧库打开的文件，按新库自身配置打开现场
          onActivateLibrary: async (id) => { await activatePersistedLibrary(id) },
        })
      } catch {}
    } })
    showTopMenu(anchor, items)
  } catch {}
}

function applyI18nUi() {
  try {
    // 菜单
    const map: Array<[string, string]> = [
      ['btn-open', t('menu.file')],
      ['btn-filewatch', `${t('menu.filewatchPrefs')} (Ctrl+Shift+W)`],
      ['btn-mode', t('menu.mode')],
      ['btn-recent', t('menu.recent')],
      ['btn-uploader', t('menu.uploader')],
      ['btn-extensions', t('menu.extensions')],
      ['btn-library', t('lib.menu')],
      ['btn-filetree', t('lib.toggle')],
      ['btn-update', t('menu.update')],
      ['btn-about', t('menu.about')],
    ]
    for (const [id, text] of map) {
      const el = document.getElementById(id) as HTMLDivElement | null
      if (el) {
        // Ribbon 按钮和库 vault 按钮只更新 title，不覆盖 SVG 图标
        if (el.classList.contains('ribbon-btn') || el.classList.contains('lib-vault-btn')) {
          el.title = text
        } else {
          el.textContent = text
          el.title = text
        }
      }
    }
    // 主题与插件按钮：标题与提示分离（Ribbon 按钮只更新 title）
    try {
      const themeBtn = document.getElementById('btn-theme') as HTMLDivElement | null
      if (themeBtn) {
        themeBtn.title = t('menu.theme.tooltip')
        if (!themeBtn.classList.contains('ribbon-btn')) {
          themeBtn.textContent = t('menu.theme')
        }
      }
      const pluginsBtn = document.getElementById('btn-plugins') as HTMLDivElement | null
      if (pluginsBtn) {
        pluginsBtn.title = t('menu.plugins.tooltip')
        if (!pluginsBtn.classList.contains('ribbon-btn')) {
          pluginsBtn.textContent = t('menu.plugins')
        }
      }
    } catch {}
    // 文件名/状态/编辑器占位
    try { (document.getElementById('editor') as HTMLTextAreaElement | null)?.setAttribute('placeholder', t('editor.placeholder')) } catch {}
    try { titlebarStatusApi?.refreshTitle() } catch {}
    try { titlebarStatusApi?.refreshStatus() } catch {}
    // 库页签/按钮（图标模式，仅更新 title）
    try {
      const elF = document.getElementById('lib-tab-files') as HTMLButtonElement | null
      if (elF) elF.title = t('tab.files')
      const elO = document.getElementById('lib-tab-outline') as HTMLButtonElement | null
      if (elO) elO.title = t('tab.outline')
      const elL = document.getElementById('lib-layout') as HTMLButtonElement | null
      if (elL) elL.title = t('outline.layout')
      const elC = document.getElementById('lib-choose') as HTMLButtonElement | null
      if (elC) elC.textContent = t('lib.choose')
      const elR = document.getElementById('lib-refresh') as HTMLButtonElement | null
      if (elR) elR.title = t('lib.refresh')
      const elP = document.getElementById('lib-pin') as HTMLButtonElement | null
      if (elP) elP.title = libraryDocked ? t('lib.pin.auto') : t('lib.pin.fixed')
      updateLibrarySideButton()
    } catch {}
    // 图床设置（若已创建）
    try {
      const uplRoot = document.getElementById('uploader-overlay') as HTMLDivElement | null
      if (uplRoot) {
        const titleEl = uplRoot.querySelector('#upl-title') as HTMLDivElement | null
        const descEl = uplRoot.querySelector('.upl-desc') as HTMLDivElement | null
        if (titleEl) titleEl.textContent = t('upl.title')
        if (descEl) descEl.textContent = t('upl.desc')
        const setLabel = (forId: string, txt: string) => {
          const lab = uplRoot.querySelector(`label[for="${forId}"]`) as HTMLLabelElement | null
          if (lab) lab.textContent = txt
        }
        setLabel('upl-enabled', t('upl.enable'))
        setLabel('upl-always-local', t('upl.alwaysLocal'))
        setLabel('upl-local-prefer-relative', t('upl.localPreferRelative'))
        setLabel('upl-provider', t('upl.provider'))
        setLabel('upl-ak', t('upl.ak'))
        setLabel('upl-sk', t('upl.sk'))
        setLabel('upl-bucket', t('upl.bucket'))
        setLabel('upl-endpoint', t('upl.endpoint'))
        setLabel('upl-region', t('upl.region'))
        setLabel('upl-domain', t('upl.domain'))
        setLabel('upl-template', t('upl.template'))
        setLabel('upl-pathstyle', t('upl.pathstyle'))
        setLabel('upl-acl', t('upl.acl'))
        setLabel('upl-imgla-baseurl', t('upl.imgla.baseUrl'))
        setLabel('upl-imgla-token', t('upl.imgla.token'))
        setLabel('upl-imgla-strategy', t('upl.imgla.strategy'))
        setLabel('upl-imgla-album', t('upl.imgla.album'))
        setLabel('upl-webp-enable', t('upl.webp.enable'))
        setLabel('upl-webp-quality', t('upl.webp.quality'))
        setLabel('upl-webp-local', t('upl.webp.local'))
        const setPh = (id: string, ph: string) => { const inp = uplRoot.querySelector(`#${id}`) as HTMLInputElement | null; if (inp) inp.placeholder = ph }
        const setText = (id: string, txt: string) => { const el = uplRoot.querySelector(`#${id}`) as HTMLElement | null; if (el) el.textContent = txt }
        setPh('upl-ak', t('upl.ak.ph'))
        setPh('upl-sk', t('upl.sk.ph'))
        setPh('upl-bucket', t('upl.bucket.ph'))
        setPh('upl-endpoint', t('upl.endpoint.ph'))
        setPh('upl-region', t('upl.region.ph'))
        setPh('upl-domain', t('upl.domain.ph'))
        setPh('upl-template', t('upl.template.ph'))
        setPh('upl-imgla-baseurl', t('upl.imgla.baseUrl.ph'))
        setPh('upl-imgla-token', t('upl.imgla.token.ph'))
        setPh('upl-imgla-strategy', t('upl.imgla.strategy.ph'))

        setText('upl-sec-provider', t('upl.section.provider'))
        setText('upl-sec-basic', t('upl.section.basic'))
        setText('upl-sec-access', t('upl.section.access'))
        setText('upl-sec-imgla', t('upl.imgla.section'))
        setText('upl-sec-advanced', t('upl.section.advanced'))

        setText('upl-provider-hint', t('upl.provider.hint'))
        setText('upl-hint-alwaysLocal', t('upl.hint.alwaysLocal'))
        setText('upl-hint-localPreferRelative', t('upl.hint.localPreferRelative'))
        setText('upl-hint-endpoint', t('upl.endpoint.hint'))
        setText('upl-hint-domain', t('upl.domain.hint'))
        setText('upl-hint-template', t('upl.template.hint'))
        setText('upl-webp-quality-hint', t('upl.webp.quality.hint'))
        setText('upl-imgla-home-label', t('upl.imgla.home'))
        setText('upl-hint-imgla-baseurl', t('upl.imgla.baseUrl.hint'))
        setText('upl-hint-imgla-token', t('upl.imgla.token.hint'))
        setText('upl-hint-imgla-strategy', t('upl.imgla.strategy.hint'))
        setText('upl-hint-imgla-album', t('upl.imgla.album.hint'))

        try {
          const btn = uplRoot.querySelector('#upl-imgla-album-refresh') as HTMLButtonElement | null
          if (btn) btn.textContent = t('upl.refresh')
        } catch {}
      }
    } catch {}
    // 扩展管理（若已创建）：重绘或更新文本
    try {
      const extOverlay = document.getElementById('extensions-overlay') as HTMLDivElement | null
      if (extOverlay) {
        // 简单做法：刷新整块 UI 的静态文案
        const titleEl = extOverlay.querySelector('.ext-header div') as HTMLDivElement | null
        if (titleEl) titleEl.textContent = t('ext.title')
        const stTitles = extOverlay.querySelectorAll('.ext-subtitle') as NodeListOf<HTMLDivElement>
        if (stTitles[0]) stTitles[0].textContent = t('ext.install.section')
        // 第二/第三个小节标题在 refreshExtensionsUI 中按需重建
        const input = extOverlay.querySelector('#ext-install-input') as HTMLInputElement | null
        if (input) input.placeholder = t('ext.install.placeholder')
        const btnInstall = extOverlay.querySelector('#ext-install-btn') as HTMLButtonElement | null
        if (btnInstall) btnInstall.textContent = t('ext.install.btn')
        // 列表区域走 refresh 重建，确保按钮文本（设置/启用/禁用/移除/刷新）也同步
        void panelRefreshExtensionsUI()
      }
    } catch {}
    // WebDAV 同步窗口（若已创建）：仅更新标题与按钮
    try {
      const syncOverlay = document.getElementById('sync-overlay') as HTMLDivElement | null
      if (syncOverlay) {
        const tEl = syncOverlay.querySelector('#sync-title') as HTMLDivElement | null
        if (tEl) tEl.textContent = t('sync.title')
        const closeEl = syncOverlay.querySelector('#sync-close') as HTMLButtonElement | null
        if (closeEl) closeEl.title = t('about.close')
        const openLog = syncOverlay.querySelector('#sync-openlog') as HTMLButtonElement | null
        if (openLog) openLog.textContent = t('sync.openlog')
        const saveBtn = syncOverlay.querySelector('#sync-save') as HTMLButtonElement | null
        if (saveBtn) saveBtn.textContent = t('sync.save')
      }
    } catch {}
    // 重命名对话框（若已创建）
    try {
      const renameOverlay = document.getElementById('rename-overlay') as HTMLDivElement | null
      if (renameOverlay) {
        const titleEl = renameOverlay.querySelector('#rename-title') as HTMLDivElement | null
        if (titleEl) titleEl.textContent = t('dlg.rename')
        const closeEl = renameOverlay.querySelector('#rename-close') as HTMLButtonElement | null
        if (closeEl) closeEl.title = t('about.close')
        const labels = renameOverlay.querySelectorAll('.link-field > span') as NodeListOf<HTMLSpanElement>
        if (labels[0]) labels[0].textContent = t('dlg.name')
        if (labels[1]) labels[1].textContent = t('dlg.ext')
        const nameInput = renameOverlay.querySelector('#rename-text') as HTMLInputElement | null
        if (nameInput) nameInput.placeholder = t('dlg.name.ph')
        const cancelBtn = renameOverlay.querySelector('#rename-cancel') as HTMLButtonElement | null
        if (cancelBtn) cancelBtn.textContent = t('dlg.cancel')
        const okBtn = renameOverlay.querySelector('#rename-ok') as HTMLButtonElement | null
        if (okBtn) okBtn.textContent = t('dlg.ok')
      }
    } catch {}
    // 插入链接对话框（若已创建）
    try {
      const linkOverlay = document.getElementById('link-overlay') as HTMLDivElement | null
      if (linkOverlay) {
        const titleEl = linkOverlay.querySelector('#link-title') as HTMLDivElement | null
        if (titleEl) titleEl.textContent = t('dlg.link')
        const closeEl = linkOverlay.querySelector('#link-close') as HTMLButtonElement | null
        if (closeEl) closeEl.title = t('about.close')
        const labels = linkOverlay.querySelectorAll('.link-field > span') as NodeListOf<HTMLSpanElement>
        if (labels[0]) labels[0].textContent = t('dlg.text')
        if (labels[1]) labels[1].textContent = t('dlg.url')
        const textInput = linkOverlay.querySelector('#link-text') as HTMLInputElement | null
        if (textInput) textInput.placeholder = t('dlg.link.text.ph')
        const urlInput = linkOverlay.querySelector('#link-url') as HTMLInputElement | null
        if (urlInput) urlInput.placeholder = t('dlg.url.ph')
        const testBtn = linkOverlay.querySelector('#link-test') as HTMLButtonElement | null
        if (testBtn) testBtn.textContent = t('dlg.test')
        const cancelBtn = linkOverlay.querySelector('#link-cancel') as HTMLButtonElement | null
        if (cancelBtn) cancelBtn.textContent = t('dlg.cancel')
        const insertBtn = linkOverlay.querySelector('#link-insert') as HTMLButtonElement | null
        if (insertBtn) insertBtn.textContent = t('dlg.insert')
      }
    } catch {}
  } catch {}
}

// 启动失败降级路径会再次调用 bindEvents()。此守卫避免把里面几十个监听器
// （keydown / paste / drop / beforeunload …）重复绑定一遍——重复绑定会让每个事件
// 触发多次，包括保存与退出确认。
let _bindEventsDone = false
function bindEvents() {
  if (_bindEventsDone) return
  _bindEventsDone = true
  try { ensureEditorKeyHooksBound() } catch {}
// 全局：确保编辑器键盘钩子仅绑定一次（切换文档/重开窗也生效）
  function ensureEditorKeyHooksBound() {
    try {
      const w = window as any
      if (w._editorKeyHooksBound) return
      w._editorKeyHooksBound = true

      const getEditor = (): HTMLTextAreaElement | null => document.getElementById('editor') as HTMLTextAreaElement | null
      const isEditMode = () => (typeof mode !== 'undefined' && mode === 'edit' && !wysiwyg)

      const pairs: Array<[string, string]> = [["(", ")"],["[", "]"],["{", "}"],["\"", "\""],["'", "'"],["*","*"],["_","_"]]
      const openClose = Object.fromEntries(pairs as any) as Record<string,string>
      const closers = new Set(Object.values(openClose))

      function handleKeydown(e: KeyboardEvent) {
        const ta = getEditor(); if (!ta) return
        if (e.target !== ta) return
        if (!isEditMode()) return
        if (e.ctrlKey || e.metaKey || e.altKey) return
        if (!getSymbolAutoCompletionEnabled()) return
        if (e.key === '*') {
          e.preventDefault()
          handleImmediateStarCompletion(ta)
          return
        }
        if (e.key === '`') {
          e.preventDefault()
          handleImmediateBacktickCompletion(ta)
          return
        }
        const val = String(ta.value || '')
        const s = ta.selectionStart >>> 0
        const epos = ta.selectionEnd >>> 0

        // 跳过右侧
        if (closers.has(e.key) && s === epos && val[s] === e.key) { e.preventDefault(); ta.selectionStart = ta.selectionEnd = s + 1; return }

        // 通用成对/环绕（不含反引号）
        const close = (openClose as any)[e.key]; if (!close) return
        // 交给 imePatch 在 beforeinput 阶段处理，避免与此处重复
        e.preventDefault()
        if (s !== epos) {
          const before = val.slice(0, s); const mid = val.slice(s, epos); const after = val.slice(epos)
          ta.value = before + e.key + mid + close + after
          ta.selectionStart = s + 1; ta.selectionEnd = s + 1 + mid.length
        } else {
          const before = val.slice(0, s); const after = val.slice(epos)
          ta.value = before + e.key + close + after
          ta.selectionStart = ta.selectionEnd = s + 1
        }
        try { dirty = true; titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
        if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
      }

      function handleTabIndent(e: KeyboardEvent) {
        const ta = getEditor(); if (!ta) return
        if (e.target !== ta) return
        if (!isEditMode()) return
        if (e.key !== 'Tab' || e.ctrlKey || e.metaKey) return
        e.preventDefault()
        try { e.stopImmediatePropagation() } catch {}
        try { e.stopPropagation() } catch {}
        const result = applyTabIndentEdit(
          String(ta.value || ''),
          ta.selectionStart >>> 0,
          ta.selectionEnd >>> 0,
          !!e.shiftKey,
        )
        if (result.changed) {
          ta.value = result.value
        }
        ta.selectionStart = result.selectionStart
        ta.selectionEnd = result.selectionEnd
        try { dirty = true; titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
        if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
      }

      document.addEventListener('keydown', (e) => { try { handleKeydown(e) } catch {} }, true)
      document.addEventListener('keydown', (e) => { try { handleTabIndent(e) } catch {} }, true)
      document.addEventListener('keydown', (e) => {
        try {
          const ev = e as KeyboardEvent
          if (ev.key !== 'Tab' || ev.ctrlKey || ev.metaKey || !wysiwygV2Active) return
          const tgt = e.target as HTMLElement | null
          const rootEl = document.getElementById('md-wysiwyg-root')
          if (!rootEl || !tgt || !rootEl.contains(tgt)) return

          // 列表项优先：Tab 缩进到次级列表，Shift+Tab 反缩进
          // 这里必须先处理，否则后续的段落缩进会把 Tab “吃掉”，导致列表永远只有一层。
          const inList = (() => { try { return wysiwygV2HandleListTab(!!ev.shiftKey) } catch { return false } })()
          if (inList) {
            ev.preventDefault(); try { ev.stopPropagation() } catch {} ; try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}
            return
          }

          ev.preventDefault(); try { ev.stopPropagation() } catch {} ; try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}

          const em = TAB_INDENT
          const sel = window.getSelection()
          // 反缩进：Shift+Tab 删除光标前一组，或当前段落行首一组
          if (ev.shiftKey) {
            try {
              if (sel && sel.rangeCount > 0) {
                const r = sel.getRangeAt(0)
                // 删除紧邻光标前的实体
                if (r.startContainer && r.startContainer.nodeType === 3) {
                  const tn = r.startContainer as Text
                  const off = r.startOffset >>> 0
                  const need = getTabIndentLengthEndingAt(tn.data, off)
                  if (need > 0) {
                    tn.deleteData(off - need, need)
                    const rr = document.createRange(); rr.setStart(tn, off - need); rr.collapse(true)
                    sel.removeAllRanges(); sel.addRange(rr)
                    return
                  }
                }
                // 尝试删除当前块的行首实体
                const block = (tgt.closest('p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre') as HTMLElement) || (rootEl as HTMLElement)
                if (block && block.firstChild && block.firstChild.nodeType === 3) {
                  const t0 = (block.firstChild as Text)
                  const leadingIndentLength = getLeadingTabIndentLength(t0.data || '')
                  if (leadingIndentLength > 0) {
                    t0.deleteData(0, leadingIndentLength)
                    const rr = document.createRange(); rr.setStart(t0, 0); rr.collapse(true)
                    sel?.removeAllRanges(); sel?.addRange(rr)
                  }
                }
              }
            } catch {}
            return
          }

          // 正向缩进：若当前段落行首已是缩进，则不重复；否则插入一组
          try {
            if (sel && sel.rangeCount > 0) {
              const block = (tgt.closest('p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre') as HTMLElement) || (rootEl as HTMLElement)
              const already = (() => { try { const fc = block?.firstChild; return !!(fc && fc.nodeType === 3 && getLeadingTabIndentLength((fc as Text).data || '') > 0) } catch { return false } })()
              if (already) return
            }
          } catch {}

          let ok = false
          try { ok = document.execCommand('insertText', false, em) } catch {}
          if (!ok && sel && sel.rangeCount > 0) {
            const r = sel.getRangeAt(0)
            r.deleteContents()
            r.insertNode(document.createTextNode(em))
            try { sel.removeAllRanges(); const rr = document.createRange(); rr.setStart(r.endContainer, r.endOffset); rr.collapse(true); sel.addRange(rr) } catch {}
          }
        } catch {}
      }, true)
      document.addEventListener('keydown', (e: KeyboardEvent) => {
        try {
          if (e.key !== 'Backspace') return
          const anyEv = e as any
          if (anyEv?.defaultPrevented) return
          const target = e.target as HTMLElement | null
          if (!target) return
          if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return
          const el = target as HTMLInputElement | HTMLTextAreaElement
          const s = el.selectionStart ?? 0
          const end = el.selectionEnd ?? s
          if (s === 0 && end === 0) {
            e.preventDefault()
            try { e.stopPropagation() } catch {}
            try { (anyEv as any).stopImmediatePropagation && (anyEv as any).stopImmediatePropagation() } catch {}
          }
        } catch {}
      }, true)
    } catch {}
  }
  // 全局错误捕获
  window.addEventListener('error', (e) => { try { (e as any)?.preventDefault?.() } catch {}; showError(e.message || '未捕获错误', (e as any)?.error) })
  window.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => { try { e.preventDefault() } catch {}; const reason = (e?.reason instanceof Error) ? e.reason : new Error(String(e?.reason ?? '未知拒绝'))
    showError('未处理的 Promise 拒绝', reason)
  })

  // 菜单项点击事件
  const btnOpen = document.getElementById('btn-open')
  const btnMode = document.getElementById('btn-mode')
  const btnSave = document.getElementById('btn-save')
  const btnSaveas = document.getElementById('btn-saveas')
  const btnToggle = document.getElementById('btn-toggle')
  const btnNew = document.getElementById('btn-new')
  const btnRecent = document.getElementById('btn-recent')
  const btnLibrary = document.getElementById('btn-library')
  const btnAbout = document.getElementById('btn-about')
  const btnUpdate = document.getElementById('btn-update')
  const btnUploader = document.getElementById('btn-uploader')
  const btnWysiwyg = document.getElementById('btn-wysiwyg')
  const btnLang = document.getElementById('btn-lang')
  const btnFilewatch = document.getElementById('btn-filewatch')

  if (btnOpen) btnOpen.addEventListener('click', guard(() => showFileMenu()))
  if (btnMode) btnMode.addEventListener('click', guard(() => showModeMenu()))
  if (btnLang) btnLang.addEventListener('click', guard(() => showLangMenu()))
  if (btnFilewatch) btnFilewatch.addEventListener('click', guard(() => { void openFileWatchPrefsDialog() }))
  if (btnSave) btnSave.addEventListener('click', guard(() => saveFile()))
  if (btnSaveas) btnSaveas.addEventListener('click', guard(() => saveAs()))
  if (btnToggle) btnToggle.addEventListener('click', guard(() => toggleMode()))
  if (btnWysiwyg) btnWysiwyg.addEventListener('click', guard(() => toggleWysiwyg()))
  // 查找替换对话框（源码模式，Ctrl+H）
  let _findPanel: HTMLDivElement | null = null
  let _findInput: HTMLInputElement | null = null
  let _replaceInput: HTMLInputElement | null = null
  let _findCase: HTMLInputElement | null = null
  let _lastFind = ''
  let _findNextFn: ((fromCaret?: boolean) => void) | null = null
  let _findPrevFn: (() => void) | null = null
  let _findUpdateLabelFn: (() => void) | null = null
  function showFindPanelFindOnly() {
    showFindPanel()
    if (!_findPanel) return
    try { (_findPanel as HTMLDivElement).dataset.mode = 'find-only' } catch {}
  }
  function ensureFindPanel() {
    if (_findPanel) return
    const panel = document.createElement('div')
    panel.id = 'find-replace-panel'
    panel.style.position = 'fixed'
    panel.style.right = '16px'
    panel.style.top = '56px'
    panel.style.zIndex = '9999'
    panel.style.background = 'var(--bg)'
    panel.style.color = 'var(--fg)'
    panel.style.border = '1px solid var(--border)'
    panel.style.boxShadow = '0 6px 16px rgba(0,0,0,0.15)'
    panel.style.borderRadius = '8px'
    panel.style.padding = '8px 10px'
    panel.style.display = 'none'
    panel.style.minWidth = '260px'
    panel.innerHTML = `
      <div style="display:flex; gap:8px; align-items:center; margin-bottom:6px;">
        <input id="find-text" type="text" placeholder="查找... (Enter=下一个, Shift+Enter=上一个)" style="flex:1; padding:6px 8px; border:1px solid var(--border); border-radius:6px; background:var(--bg); color:var(--fg);" />
        <span id="find-count" style="text-align:center; font-size:11px; color:var(--muted); white-space:nowrap; padding:3px 6px; border-radius:4px; background:rgba(127,127,127,0.08); border:1px solid rgba(127,127,127,0.12);"></span>
        <label title="区分大小写" style="display:flex; align-items:center; gap:4px; user-select:none;">
          <input id="find-case" type="checkbox" />Aa
        </label>
      </div>
      <div style="display:flex; gap:8px; align-items:center;">
        <input id="replace-text" type="text" placeholder="替换为..." style="flex:1; padding:6px 8px; border:1px solid var(--border); border-radius:6px; background:var(--bg); color:var(--fg);" />
        <button id="btn-find-prev" style="padding:6px 8px;">上一个</button>
        <button id="btn-find-next" style="padding:6px 8px;">下一个</button>
      </div>
      <div style="display:flex; gap:8px; align-items:center; margin-top:8px;">
        <button id="btn-replace" style="padding:6px 10px;">替换</button>
        <button id="btn-replace-all" style="padding:6px 10px;">全部替换</button>
        <button id="btn-close-find" style="margin-left:auto; padding:6px 10px;">关闭 (Esc)</button>
      </div>
    
    `
    document.body.appendChild(panel)
    _findPanel = panel
    _findInput = panel.querySelector('#find-text') as HTMLInputElement
    _replaceInput = panel.querySelector('#replace-text') as HTMLInputElement
    _findCase = panel.querySelector('#find-case') as HTMLInputElement
    const btnPrev = panel.querySelector('#btn-find-prev') as HTMLButtonElement
    const btnNext = panel.querySelector('#btn-find-next') as HTMLButtonElement
    const btnRep = panel.querySelector('#btn-replace') as HTMLButtonElement
    const btnAll = panel.querySelector('#btn-replace-all') as HTMLButtonElement
    const btnClose = panel.querySelector('#btn-close-find') as HTMLButtonElement
    const lblCount = panel.querySelector('#find-count') as HTMLSpanElement | null

    function norm(s: string) { return (_findCase?.checked ? s : s.toLowerCase()) }
    function getSel() { return { s: editor.selectionStart >>> 0, e: editor.selectionEnd >>> 0 } }
    // 设置选区并将其滚动到视口中间附近（仅源码模式 textarea）
    function setSel(s: number, e: number) {
      try {
        if (_cm6Host) {
          _cm6Host.setSelection(s >>> 0, e >>> 0)
          _cm6Host.focus()
          return
        }
        const ta = editor as HTMLTextAreaElement
        const len = String(ta.value || '').length >>> 0
        const start = s >>> 0
        ta.selectionStart = start
        ta.selectionEnd = e >>> 0
        try { ta.focus() } catch {}
        if (len > 0 && ta.scrollHeight > ta.clientHeight + 4) {
          const ratio = Math.max(0, Math.min(1, start / len))
          const target = ratio * ta.scrollHeight
          const view = ta.clientHeight
          ta.scrollTop = Math.max(0, target - view * 0.4)
        }
      } catch {
        // 降级路径：至少确保选区被设置
        try { editor.selectionStart = s; editor.selectionEnd = e } catch {}
      }
    }

    // 统计当前查询词在整个文档中的出现次数及当前命中序号（基于 editor.value，适用于编辑/所见模式）
    function countMatchesInEditor(termRaw: string): { total: number; index: number } {
      const term = String(termRaw || '')
      if (!term) return { total: 0, index: 0 }
      const val = String(editor.value || '')
      if (!val) return { total: 0, index: 0 }
      const hay = norm(val)
      const needle = norm(term)
      if (!needle) return { total: 0, index: 0 }
      const sel = getSel()
      let total = 0
      let curIndex = 0
      let pos = 0
      const step = Math.max(1, needle.length)
      for (;;) {
        const idx = hay.indexOf(needle, pos)
        if (idx < 0) break
        total++
        const start = idx
        const end = idx + term.length
        if (!curIndex && sel.s >= start && sel.s <= end) curIndex = total
        pos = idx + step
      }
      return { total, index: curIndex }
    }
    function updateFindCountLabel() {
      if (!lblCount) return
      const term = String(_findInput?.value || '')
      if (!term) { lblCount.textContent = ''; return }
      try {
        // 阅读模式：优先使用预览 DOM 的匹配信息
        if (mode === 'preview' && !wysiwyg) {
          const virtual = isVirtualPreviewActive()
          const total = virtual ? _virtualFindTotal : _previewFindMatches.length
          if (total === null) { lblCount.textContent = ''; return }
          if (!total) { lblCount.textContent = '未找到'; return }
          const foundIndex = virtual ? _virtualFindIndex : _previewFindIndex
          const cur = foundIndex >= 0 ? (foundIndex + 1) : 0
          lblCount.textContent = cur > 0 ? `${cur}/${total}` : `${total}个`
          return
        }
        const { total, index } = countMatchesInEditor(term)
        if (!total) { lblCount.textContent = '未找到'; return }
        lblCount.textContent = index > 0 ? `${index}/${total}` : `${total}个`
      } catch {
        try { lblCount.textContent = '' } catch {}
      }
    }
    _findUpdateLabelFn = () => { try { updateFindCountLabel() } catch {} }

    // 阅读模式查找：使用浏览器原生查找 API
    let _previewFindIndex = -1
    let _previewFindMatches: Range[] = []

    function findInPreview(term: string, caseSensitive: boolean, forward: boolean) {
      try {
        const virtual = _virtualPreview
        if (virtual?.isActive) {
          const request = ++_virtualFindRequestSeq
          void virtual.find(term, caseSensitive, forward).then(result => {
            if (request !== _virtualFindRequestSeq) return
            _virtualFindTotal = result.total
            _virtualFindIndex = result.index
            updateFindCountLabel()
          }).catch(() => {})
          return true
        }
        // 清除之前的高亮
        const sel = window.getSelection()
        if (sel) sel.removeAllRanges()

        // 如果搜索词变了，或当前无缓存结果，则重新收集匹配项
        if (_lastFind !== term || _previewFindMatches.length === 0) {
          _previewFindMatches = []
          _previewFindIndex = -1
          _lastFind = term

          // 收集所有匹配项
          const walker = document.createTreeWalker(
            preview,
            NodeFilter.SHOW_TEXT,
            null
          )

          let node: Node | null
          while ((node = walker.nextNode())) {
            const text = node.textContent || ''
            const searchText = caseSensitive ? text : text.toLowerCase()
            const searchTerm = caseSensitive ? term : term.toLowerCase()

            let pos = 0
            while ((pos = searchText.indexOf(searchTerm, pos)) !== -1) {
              const range = document.createRange()
              range.setStart(node, pos)
              range.setEnd(node, pos + term.length)
              _previewFindMatches.push(range)
              pos += term.length
            }
          }
        }

        if (_previewFindMatches.length === 0) return false

        // 移动到下一个/上一个匹配项
        if (forward) {
          _previewFindIndex = (_previewFindIndex + 1) % _previewFindMatches.length
        } else {
          if (_previewFindIndex <= 0) {
            _previewFindIndex = _previewFindMatches.length - 1
          } else {
            _previewFindIndex--
          }
        }

        // 高亮当前匹配项
        const range = _previewFindMatches[_previewFindIndex]
        if (sel) {
          sel.removeAllRanges()
          sel.addRange(range)
        }

        // 滚动到可见区域（以预览容器为基准，居中显示）
        try {
          const pv = preview as HTMLDivElement | null
          if (pv && pv.scrollHeight > pv.clientHeight + 4) {
            const pvRect = pv.getBoundingClientRect()
            const rect = range.getBoundingClientRect()
            const currentTop = pv.scrollTop >>> 0
            const delta = rect.top - pvRect.top
            const targetTop = Math.max(0, currentTop + delta - pv.clientHeight * 0.35)
            pv.scrollTo({ top: targetTop, behavior: 'smooth' })
          } else {
            // 兜底：若预览不可滚动，则退化为元素自身的 scrollIntoView
            const el = (range.startContainer as any)?.parentElement as HTMLElement | null
            el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
          }
        } catch {}

        return true
      } catch (e) {
        console.error('Preview find error:', e)
        return false
      }
    }

    function findNext(fromCaret = true) {
      const term = String(_findInput?.value || '')
      if (!term) { if (lblCount) lblCount.textContent = ''; return }

      // 阅读模式：在预览区查找
      if (mode === 'preview' && !wysiwyg) {
        findInPreview(term, !!_findCase?.checked, true)
        updateFindCountLabel()
        return
      }

      if (wysiwyg && !_cm6Host) { try { wysiwygV2FindNext(term, !!_findCase?.checked) } catch {} ; updateFindCountLabel(); return }
      const val = String(editor.value || '')
      const hay = norm(val)
      const needle = norm(term)
      const { e } = getSel()
      const startPos = fromCaret ? Math.max(e, 0) : 0
      let idx = hay.indexOf(needle, startPos)
      if (idx < 0 && startPos > 0) idx = hay.indexOf(needle, 0) // 循环查找
      if (idx >= 0) {
        setSel(idx, idx + term.length)
        updateFindCountLabel()
      } else {
        updateFindCountLabel()
      }
    }
    function findPrev() {
      // 上一个：严格在光标前搜索；未命中则循环到最后一个
      const term = String(_findInput?.value || '')
      if (!term) { if (wysiwyg) { try { (document.querySelector('#md-wysiwyg-root .ProseMirror') as HTMLElement)?.focus() } catch {} } else { try { editor.focus() } catch {} } ; return }

      // 阅读模式：在预览区查找
      if (mode === 'preview' && !wysiwyg) {
        findInPreview(term, !!_findCase?.checked, false)
        updateFindCountLabel()
        return
      }

      if (wysiwyg && !_cm6Host) { try { wysiwygV2FindPrev(term, !!_findCase?.checked) } catch {} ; updateFindCountLabel(); return }
      const val = String(editor.value || '')
      const hay = norm(val)
      const needle = norm(term)
      const { s } = getSel()
      const before = hay.slice(0, Math.max(0, s >>> 0))
      let idx = before.lastIndexOf(needle)
      if (idx < 0) idx = hay.lastIndexOf(needle) // 循环到文末最后一个
      if (idx >= 0) {
        setSel(idx, idx + term.length)
      } else {
        // 未找到也要把焦点送回编辑器，避免按钮聚焦导致选区高亮消失
        try { editor.focus() } catch {}
      }
      updateFindCountLabel()
    }
    function replaceOne() {
      const term = String(_findInput?.value || '')
      const rep = String(_replaceInput?.value || '')
      if (!term) return
      // 阅读模式不支持替换
      if (mode === 'preview' && !wysiwyg) {
        alert('阅读模式下不支持替换，请切换到源码模式')
        return
      }
      if (wysiwyg) { try { wysiwygV2ReplaceOneSel(term, rep, !!_findCase?.checked) } catch {} ; return }
      const { s, e } = getSel()
      const cur = editor.value.slice(s, e)
      const match = (_findCase?.checked ? cur === term : cur.toLowerCase() === term.toLowerCase())
      if (!match) { findNext(false); return }
      const ta = editor as HTMLTextAreaElement
      const val = String(ta.value || '')
      ta.focus(); ta.selectionStart = s; ta.selectionEnd = e
      if (!insertUndoable(ta, rep)) {
        editor.value = val.slice(0, s) + rep + val.slice(e)
      }
      const pos = s + rep.length
      setSel(pos, pos)
      dirty = true; titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus(); if (mode === 'preview') { scheduleRenderPreview() } else if (wysiwyg) { scheduleWysiwygRender() }
      findNext(false)
      updateFindCountLabel()
    }
    function replaceAll() {
      const term = String(_findInput?.value || '')
      if (!term) return
      const rep = String(_replaceInput?.value || '')
      // 阅读模式不支持替换
      if (mode === 'preview' && !wysiwyg) {
        alert('阅读模式下不支持替换，请切换到源码模式')
        return
      }
      if (wysiwyg) { try { wysiwygV2ReplaceAllInDoc(term, rep, !!_findCase?.checked) } catch {} ; return }
      const ta = editor as HTMLTextAreaElement
      const val = String(ta.value || '')
      const needle = norm(term)
      if (!needle) return
      let i = 0, changed = val, count = 0
      if (_findCase?.checked) {
        // 大小写敏感：直接遍历替换
        for (;;) {
          const idx = changed.indexOf(term, i)
          if (idx < 0) break
          changed = changed.slice(0, idx) + rep + changed.slice(idx + term.length)
          i = idx + rep.length; count++
        }
      } else {
        // 不区分大小写：逐段查找对齐替换
        let pos = 0
        while (pos < changed.length) {
          const seg = changed.slice(pos)
          const idx = seg.toLowerCase().indexOf(term.toLowerCase())
          if (idx < 0) break
          const real = pos + idx
          changed = changed.slice(0, real) + rep + changed.slice(real + term.length)
          pos = real + rep.length; count++
        }
      }
      if (count > 0) {
        ta.focus(); ta.selectionStart = 0; ta.selectionEnd = val.length
        if (!insertUndoable(ta, changed)) {
          editor.value = changed
        }
        const caret = Math.min(editor.value.length, editor.selectionEnd + rep.length)
        setSel(caret, caret)
        dirty = true; titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus(); if (mode === 'preview') { scheduleRenderPreview() } else if (wysiwyg) { scheduleWysiwygRender() }
      }
      updateFindCountLabel()
    }

    _findNextFn = (fromCaret?: boolean) => { findNext(fromCaret) }
    _findPrevFn = () => { findPrev() }

    function resetPreviewFind() {
      _lastFind = ''
      _previewFindIndex = -1
      _previewFindMatches = []
      _virtualPreview?.resetFind()
      clearVirtualFindResult()
      updateFindCountLabel()
    }
    _findInput?.addEventListener('input', resetPreviewFind)
    _findCase?.addEventListener('change', resetPreviewFind)
    _findInput?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); if (ev.shiftKey) findPrev(); else findNext() } })
    btnPrev?.addEventListener('click', () => findPrev())
    btnNext?.addEventListener('click', () => findNext())
    btnRep?.addEventListener('click', () => replaceOne())
    btnAll?.addEventListener('click', () => replaceAll())
    btnClose?.addEventListener('click', () => { panel.style.display = 'none'; if (wysiwyg) { try { (document.querySelector('#md-wysiwyg-root .ProseMirror') as HTMLElement)?.focus() } catch {} } else { try { editor.focus() } catch {} } })
  }
  function showFindPanel() {
    ensureFindPanel()
    if (!_findPanel) return
    try { delete (_findPanel as HTMLDivElement).dataset.mode } catch {}
    // 选区文本用作初始查找词
    try {
      let sel = ''
      if (wysiwyg) { sel = String(wysiwygV2GetSelectedText() || '') }
      else { sel = editor.value.slice(editor.selectionStart >>> 0, editor.selectionEnd >>> 0) }
      if (sel && _findInput && _findInput.value !== sel) {
        _findInput.value = sel
        _findInput.dispatchEvent(new Event('input'))
      }
    } catch {}
    try { if (_findUpdateLabelFn) _findUpdateLabelFn() } catch {}
    _findPanel.style.display = 'block'
    setTimeout(() => { try { (_findInput as HTMLInputElement).focus(); (_findInput as HTMLInputElement).select() } catch {} }, 0)
  }

  // 全局快捷键：Ctrl+H 打开查找替换
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    try {
      // 命令面板打开时，不抢占快捷键
      if (isCommandPaletteOpen()) return
      // 查找面板打开时，回车键用于切换到下一个/上一个（在所有模式下都拦截）
      if (_findPanel && _findPanel.style.display !== 'none' && e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        if (e.shiftKey) { if (_findPrevFn) _findPrevFn() } else { if (_findNextFn) _findNextFn(true) }
        return
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); showFindPanelFindOnly(); return }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'h') { e.preventDefault(); showFindPanel(); return }
      if (e.key === 'Escape' && _findPanel && _findPanel.style.display !== 'none') { e.preventDefault(); _findPanel.style.display = 'none'; if (wysiwyg) { try { (document.querySelector('#md-wysiwyg-root .ProseMirror') as HTMLElement)?.focus() } catch {} } else { try { editor.focus() } catch {} } ; return }
    } catch {}
  }, true)  // 使用捕获阶段，确保在其他监听器之前处理

  // 撤销友好插入/删除：通过 execCommand / setRangeText 保持到原生撤销栈
  function insertUndoable(ta: HTMLTextAreaElement, text: string): boolean {
    try { ta.focus(); document.execCommand('insertText', false, text); return true } catch {
      try {
        const s = ta.selectionStart >>> 0, e = ta.selectionEnd >>> 0
        ta.setRangeText(text, s, e, 'end')
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
        return true
      } catch { return false }
    }
  }
  function deleteUndoable(ta: HTMLTextAreaElement): boolean {
    try { ta.focus(); document.execCommand('delete'); return true } catch {
      const s = ta.selectionStart >>> 0, e = ta.selectionEnd >>> 0
      if (s !== e) {
        ta.setRangeText('', s, e, 'end')
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
        return true
      }
      return false
    }
  }
  function refreshEditorAfterAutoWrap() {
    dirty = true
    try { titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
    if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
  }
  function replaceEditorRange(ta: HTMLTextAreaElement, start: number, end: number, text: string, selStart: number, selEnd: number) {
    const val = String(ta.value || '')
    ta.selectionStart = start
    ta.selectionEnd = end
    if (!insertUndoable(ta, text)) {
      ta.value = val.slice(0, start) + text + val.slice(end)
    }
    ta.selectionStart = selStart
    ta.selectionEnd = selEnd
    refreshEditorAfterAutoWrap()
  }
  function getExactMarkerWrapRange(val: string, s: number, e: number, marker: string, count: number): { start: number, end: number, inner: string } | null {
    const token = marker.repeat(count)
    const start = s - count
    const end = e + count
    if (start < 0 || end > val.length) return null
    if (val.slice(start, s) !== token || val.slice(e, end) !== token) return null
    if (start > 0 && val[start - 1] === marker) return null
    if (end < val.length && val[end] === marker) return null
    return { start, end, inner: val.slice(s, e) }
  }
  function handleImmediateStarCompletion(ta: HTMLTextAreaElement): boolean {
    const val = String(ta.value || '')
    const s = ta.selectionStart >>> 0
    const e = ta.selectionEnd >>> 0
    const italicWrap = getExactMarkerWrapRange(val, s, e, '*', 1)
    if (italicWrap) {
      const token = '**'
      const selStart = italicWrap.start + token.length
      const selEnd = s === e ? selStart : (selStart + italicWrap.inner.length)
      replaceEditorRange(ta, italicWrap.start, italicWrap.end, token + italicWrap.inner + token, selStart, selEnd)
      return true
    }
    if (getExactMarkerWrapRange(val, s, e, '*', 2)) return true
    const mid = val.slice(s, e)
    const ins = '*' + mid + '*'
    const selStart = s + 1
    const selEnd = e > s ? (selStart + mid.length) : selStart
    replaceEditorRange(ta, s, e, ins, selStart, selEnd)
    return true
  }

  function handleImmediateBacktickCompletion(ta: HTMLTextAreaElement): boolean {
    const val = String(ta.value || '')
    const s = ta.selectionStart >>> 0
    const e = ta.selectionEnd >>> 0
    const mid = val.slice(s, e)
    if (e > s && /\n/.test(mid)) {
      const content = '\n' + mid + '\n'
      const caret = s + content.length + 3
      replaceEditorRange(ta, s, e, '```' + content + '```', caret, caret)
      return true
    }
    const doubleWrap = getExactMarkerWrapRange(val, s, e, '`', 2)
    if (doubleWrap) {
      const content = doubleWrap.inner ? ('\n' + doubleWrap.inner + '\n') : '\n\n'
      const caret = doubleWrap.inner ? (doubleWrap.start + content.length + 3) : (doubleWrap.start + 4)
      replaceEditorRange(ta, doubleWrap.start, doubleWrap.end, '```' + content + '```', caret, caret)
      return true
    }
    const singleWrap = getExactMarkerWrapRange(val, s, e, '`', 1)
    if (singleWrap) {
      const token = '``'
      const selStart = singleWrap.start + token.length
      const selEnd = s === e ? selStart : (selStart + singleWrap.inner.length)
      replaceEditorRange(ta, singleWrap.start, singleWrap.end, token + singleWrap.inner + token, selStart, selEnd)
      return true
    }
    const ins = '`' + mid + '`'
    const selStart = s + 1
    const selEnd = e > s ? (selStart + mid.length) : selStart
    replaceEditorRange(ta, s, e, ins, selStart, selEnd)
    return true
  }

  // 源码模式：列表回车续写（无序/有序；有序数字递增；空项回车退出列表）
  function tryHandleListEnter(ta: HTMLTextAreaElement, e: KeyboardEvent): boolean {
    try {
      if (!e || e.key !== 'Enter') return false
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false
      const s = ta.selectionStart >>> 0
      const epos = ta.selectionEnd >>> 0
      if (s !== epos) return false

      const val = String(ta.value || '')
      const lineStart = val.lastIndexOf('\n', Math.max(0, s - 1)) + 1
      const nl = val.indexOf('\n', s)
      const lineEnd = nl === -1 ? val.length : nl
      const line = val.slice(lineStart, lineEnd)
      if (!line) return false

      // 围栏代码块里不要做列表续写（否则写代码时会被“聪明”地打断）
      try {
        const fenceRE = /^ {0,3}(```+|~~~+)/
        const preText = val.slice(0, lineStart)
        const preLines = preText.split('\n')
        let insideFence = false
        let fenceCh = ''
        for (const ln of preLines) {
          const m = ln.match(fenceRE)
          if (m) {
            const ch = m[1][0]
            if (!insideFence) { insideFence = true; fenceCh = ch }
            else if (ch === fenceCh) { insideFence = false; fenceCh = '' }
          }
        }
        if (insideFence) return false
      } catch {}

      // 兼容 blockquote 内的列表：先剥离 > 前缀，再匹配列表头；续写时再把 > 前缀拼回去
      let quotePrefix = ''
      let rest = line
      try {
        const mQ = line.match(/^(\s*(?:>\s*)+)(.*)$/)
        if (mQ) { quotePrefix = mQ[1] || ''; rest = mQ[2] || '' }
      } catch {}

      // 无序：- / + / *
      const mUl = rest.match(/^(\s*)([-+*])(\s+)(\[(?: |x|X)\]\s+)?(.*)$/)
      // 有序：1. / 1)
      const mOl = rest.match(/^(\s*)(\d+)([.)])(\s+)(\[(?: |x|X)\]\s+)?(.*)$/)
      if (!mUl && !mOl) return false

      const indentWithin = (mUl ? mUl[1] : mOl![1]) || ''
      const hasTask = !!(mUl ? mUl[4] : mOl![5])
      const tail = (mUl ? mUl[5] : mOl![6]) || ''

      // 便签模式：屏蔽任务列表的“回车自动续写下一条”补全动作。
      // 这是源码编辑器的便利功能，但在便签场景下会导致用户按回车时莫名多出一个空的 "- [ ] "。
      if (stickyNoteMode && hasTask) return false

      const markerPartLen = (() => {
        if (mUl) return (mUl[2] + mUl[3] + (mUl[4] || '')).length
        return (mOl![2] + mOl![3] + mOl![4] + (mOl![5] || '')).length
      })()
      const prefixStart = lineStart + quotePrefix.length + indentWithin.length
      const prefixEnd = prefixStart + markerPartLen

      // 光标在表头内部时不接管，避免“回车把表头拆了”这种诡异行为
      if (s < prefixEnd) return false

      // 空项：退出列表（不再插入新表头）
      if (tail.trim() === '' && s === lineEnd) {
        e.preventDefault()
        e.stopPropagation()
        // blockquote 内：保留 > 前缀，仅删列表标记；否则删完整前缀（包含缩进）
        const delStart = quotePrefix ? prefixStart : lineStart
        ta.selectionStart = delStart
        ta.selectionEnd = prefixEnd
        deleteUndoable(ta)
        const caret = quotePrefix ? prefixStart : lineStart
        try { ta.selectionStart = ta.selectionEnd = caret } catch {}
        dirty = true
        try { titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
        if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
        return true
      }

      // 续写：插入换行 + 下一条表头
      const nextPrefix = (() => {
        if (mUl) {
          const bullet = mUl[2]
          return quotePrefix + indentWithin + bullet + ' ' + (hasTask ? '[ ] ' : '')
        }
        const num = Number.parseInt(mOl![2], 10)
        const nextNum = Number.isFinite(num) ? (num + 1) : 1
        const delim = mOl![3]
        return quotePrefix + indentWithin + String(nextNum) + delim + ' ' + (hasTask ? '[ ] ' : '')
      })()

      e.preventDefault()
      e.stopPropagation()
      ta.selectionStart = s
      ta.selectionEnd = s
      insertUndoable(ta, '\n' + nextPrefix)
      dirty = true
      try { titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
      if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
      return true
    } catch {
      return false
    }
  }

  // 源码模式：成对标记补全（自动/环绕/跳过/成对删除）
  try {
    (editor as HTMLTextAreaElement).addEventListener('keydown', (e: KeyboardEvent) => { if ((e as any).defaultPrevented) return; if (e.ctrlKey || e.metaKey || e.altKey) return
      try { if (tryHandleListEnter(editor as HTMLTextAreaElement, e)) return } catch {}
      if (!getSymbolAutoCompletionEnabled()) return
      // 星号：第一次斜体，第二次立刻扩成加粗，不再傻等定时器
      if (e.key === '*') {
        e.preventDefault()
        handleImmediateStarCompletion(editor as HTMLTextAreaElement)
        return
      }
      if (e.key === '`') {
        e.preventDefault()
        handleImmediateBacktickCompletion(editor as HTMLTextAreaElement)
        return
      }
      // 波浪线：一次按键即完成成对环抱补全（~~ 语法）
      if (e.key === '~') {
        const ta = editor as HTMLTextAreaElement
        const val = String(ta.value || '')
        const s0 = ta.selectionStart >>> 0
        const e0 = ta.selectionEnd >>> 0
        e.preventDefault()
        ta.selectionStart = s0; ta.selectionEnd = e0
        const mid = val.slice(s0, e0)
        const ins = (e0 > s0) ? ('~~' + mid + '~~') : '~~~~'
        if (!insertUndoable(ta, ins)) {
          ta.value = val.slice(0, s0) + ins + val.slice(e0)
        }
        if (e0 > s0) { ta.selectionStart = s0 + 2; ta.selectionEnd = s0 + 2 + mid.length } else { ta.selectionStart = ta.selectionEnd = s0 + 2 }
        dirty = true; try { titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
        if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
        return
      }
      const _pairs: Array<[string, string]> = [
        ["(", ")"], ["[", "]"], ["{", "}"], ['"', '"'], ["'", "'"], ["*", "*"], ["_", "_"]
      ]
      const openClose: Record<string, string> = Object.fromEntries(_pairs as any)
      const closers = new Set(Object.values(openClose))
      const ta = editor as HTMLTextAreaElement
      const val = String(ta.value || '')
      const s = ta.selectionStart >>> 0
      const epos = ta.selectionEnd >>> 0

      // 成对删除：Backspace 位于一对括号/引号之间（可撤销）
      if (e.key === 'Backspace' && s === epos && s > 0 && s < val.length) {
        const prev = val[s - 1]
        const next = val[s]
        // 处理 ~~|~~ 的成对删除
        if (s >= 2 && s + 2 <= val.length && val.slice(s - 2, s) === '~~' && val.slice(s, s + 2) === '~~') {
          e.preventDefault()
          ta.selectionStart = s - 2; ta.selectionEnd = s + 2
          if (!deleteUndoable(ta)) {
            ta.value = val.slice(0, s - 2) + val.slice(s + 2)
            ta.selectionStart = ta.selectionEnd = s - 2
          } else {
            ta.selectionStart = ta.selectionEnd = s - 2
          }
          dirty = true; try { titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
          if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
          return
        }
        if (openClose[prev] && openClose[prev] === next) {
          e.preventDefault()
          ta.selectionStart = s - 1; ta.selectionEnd = s + 1
          if (!deleteUndoable(ta)) {
            ta.value = val.slice(0, s - 1) + val.slice(s + 1)
            ta.selectionStart = ta.selectionEnd = s - 1
          } else {
            ta.selectionStart = ta.selectionEnd = s - 1
          }
          dirty = true; try { titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
          if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
          return
        }
      }

      // 跳过右侧：输入右括号/引号，若当前位置已是相同字符，则只移动光标
      if (closers.has(e.key) && s === epos && val[s] === e.key) {
        e.preventDefault()
        ta.selectionStart = ta.selectionEnd = s + 1
        return
      }

      // 自动/环绕补全
      const close = openClose[e.key]
      // 交给 imePatch 在 beforeinput 阶段处理，避免与此处重复
        if (!close) return
      e.preventDefault()
      if (s !== epos) {
        // 环绕选区
        const before = val.slice(0, s)
        const mid = val.slice(s, epos)
        const after = val.slice(epos)
        ta.value = before + e.key + mid + close + after
        ta.selectionStart = s + 1
        ta.selectionEnd = s + 1 + mid.length
      } else {
        // 插入成对并定位中间
        const before = val.slice(0, s)
        const after = val.slice(epos)
        ta.value = before + e.key + close + after
        ta.selectionStart = ta.selectionEnd = s + 1
      }
      dirty = true; try { titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
      if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
    })
  } catch {}  // 源码模式：Tab/Shift+Tab 段落缩进/反缩进
  try {
    (editor as HTMLTextAreaElement).addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.ctrlKey || e.metaKey) return
      e.preventDefault()
      try {
        const ta = editor as HTMLTextAreaElement
        const result = applyTabIndentEdit(
          String(ta.value || ''),
          ta.selectionStart >>> 0,
          ta.selectionEnd >>> 0,
          !!e.shiftKey,
        )
        if (result.changed) {
          ta.value = result.value
        }
        ta.selectionStart = result.selectionStart
        ta.selectionEnd = result.selectionEnd
        dirty = true
        try { titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {}
        if (mode === 'preview') { try { scheduleRenderPreview() } catch {} } else if (wysiwyg) { try { scheduleWysiwygRender() } catch {} }
      } catch {}
    })
  } catch {}
  if (btnUpdate) btnUpdate.addEventListener('click', guard(() => checkUpdateInteractive()))
  // 代码复制按钮（事件委托）
  // 库侧栏右键菜单
  initLibraryContextMenu({
    getCurrentFilePath: () => currentFilePath,
    isDirty: () => !!dirty,
    normalizePath,
    getLibraryRoot,
    renameFileSafe,
    deleteFileSafe,
    openFile: async (p: string) => { await openFile2(p) },
    ensureTreeInitialized: async () => {
      const treeEl = document.getElementById('lib-tree') as HTMLDivElement | null
      if (treeEl && !fileTreeReady) {
        await fileTree.init(treeEl, makeFileTreeOpts())
        fileTreeReady = true
      }
    },
    refreshTree: async () => {
      const treeEl = document.getElementById('lib-tree') as HTMLDivElement | null
      if (treeEl && !fileTreeReady) {
        await fileTree.init(treeEl, makeFileTreeOpts())
        fileTreeReady = true
      } else if (treeEl) {
        await fileTree.refresh()
      }
    },
    updateTitle: () => { titlebarStatusApi?.refreshTitle() },
    confirmNative: async (msg: string) => { return await confirmNative(msg) },
    exists: async (p: string) => { return await exists(p as any) },
    askOverwrite: async (msg: string) => { return await ask(msg) },
    moveFileSafe,
    setSort: async (mode: LibSortMode) => { await setLibrarySort(store, mode) },
    applySortToTree: async (mode: LibSortMode) => {
      try { fileTree.setSort(mode) } catch {}
      try { await fileTree.refresh() } catch {}
    },
    clearFolderOrderForParent: async (p: string) => {
      try { (await import('./fileTree')).clearFolderOrderForParent(p) } catch {}
    },
    onAfterDeleteCurrent: () => {
      if (currentFilePath) {
        currentFilePath = null as any
        try { (editor as HTMLTextAreaElement).value = '' } catch {}
        try {
          _currentPdfSrcUrl = null
          _currentPdfIframe = null
          const { mdHost } = ensurePreviewHosts()
          mdHost.innerHTML = ''
          setPreviewKind('md')
        } catch {}
        titlebarStatusApi?.refreshTitle()
      }
    },
  })

  // 所见模式：右键打印（已去除，根据用户反馈移除该菜单）
  initCodeCopyEvents()

  // 阅读模式：Ctrl/Cmd+A 只选择正文，避免把库名/侧栏/标题栏一起选中
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    try {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return
      if ((e.key || '').toLowerCase() !== 'a') return
      if (typeof mode === 'undefined' || mode !== 'preview') return

      const active = document.activeElement as HTMLElement | null
      if (active) {
        const tag = (active.tagName || '').toUpperCase()
        if (tag === 'INPUT' || tag === 'TEXTAREA') return
        // contenteditable 或 ProseMirror 等富文本输入，不抢系统全选行为
        if ((active as any).isContentEditable) return
        try { if (active.closest && active.closest('[contenteditable="true"]')) return } catch {}
      }

      const previewEl = document.getElementById('preview') as HTMLElement | null
      if (!previewEl || previewEl.classList.contains('hidden')) return

      // PDF 预览时不抢（通常在 iframe 内处理）
      const mdHost = previewEl.querySelector('#preview-md-host') as HTMLElement | null
      if (mdHost && mdHost.style.display === 'none') return

      const bodyEl = previewEl.querySelector('.preview-body') as HTMLElement | null
      if (!bodyEl) return

      const sel = window.getSelection()
      if (!sel) return
      const r = document.createRange()
      r.selectNodeContents(bodyEl)
      sel.removeAllRanges()
      sel.addRange(r)

      e.preventDefault()
      try { e.stopPropagation() } catch {}
      try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}
    } catch {}
  }, true)
  // 库重命名/删除快捷键

  // 快捷键：插入链接、重命名、删除（库树）
  document.addEventListener('keydown', guard(async (e: KeyboardEvent) => {
    // 开发模式：F12 / Ctrl+Shift+I 打开 DevTools（不影响生产）
    try {
      if ((import.meta as any).env?.DEV) {
        const isF12 = e.key === 'F12'
        const isCtrlShiftI = (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'i'
        if (isF12 || isCtrlShiftI) {
          e.preventDefault()
          try { (getCurrentWebview() as any).openDevtools() } catch {}
          return
        }
      }
    } catch {}
    // 命令面板打开时：不再处理其它全局快捷键，避免抢输入
    try {
      if (isCommandPaletteOpen()) {
        const isCtrlShiftP = (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'p'
        if (isCtrlShiftP) {
          e.preventDefault()
          closeCommandPalette()
        }
        return
      }
    } catch {}
    // Office 转换预览标签锁定阅读模式：吞掉切源码/所见/分屏快捷键
    // （Ctrl+E、Ctrl+W、Ctrl+Shift+E；Ctrl+R 目标态即阅读，幂等，放行）
    if (isOfficePreviewTabActive() && (e.ctrlKey || e.metaKey) && !e.altKey) {
      const officeKey = (e.key || '').toLowerCase()
      if (officeKey === 'e' || officeKey === 'w') {
        e.preventDefault()
        try { e.stopPropagation() } catch {}
        try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}
        await ensureOfficePreviewReadonly()
        notifyOfficeReadonlyBlocked()
        return
      }
    }
    // Ctrl+Shift+P：命令面板（聚合扩展菜单+右键菜单）
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'p') {
      e.preventDefault()
      await openCommandPalette()
      return
    }
    // Ctrl+Shift+W:文件监听设置(所有平台兜底;编辑器聚焦时也可开)
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'w') {
      e.preventDefault()
      try { e.stopPropagation() } catch {}
      try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}
      void openFileWatchPrefsDialog()
      return
    }
    // Ctrl/Cmd+P：打印（始终按阅读模式渲染）
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'p') {
      e.preventDefault()
      try { e.stopPropagation(); /* 防止编辑器内部再次处理 */ } catch {}
      try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}
      await printCurrentDoc()
      return
    }
    // 记录最近一次 Ctrl/Cmd(+Shift)+V 组合键（仅在编辑器/所见模式聚焦时生效，用于区分普通粘贴与纯文本粘贴）
    try {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        const active = document.activeElement as HTMLElement | null
        const inMdEditor = active === (editor as any)
        const inWysiwyg = !!(active && (active.classList.contains('ProseMirror') || active.closest('.ProseMirror')))
        _lastPasteCombo = (inMdEditor || inWysiwyg) ? (e.shiftKey ? 'plain' : 'normal') : null
        try { (window as any).__flymdLastPasteCombo = _lastPasteCombo } catch {}
      }
    } catch {}
    // 编辑快捷键（全局）：插入链接 / 加粗 / 斜体
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); guard(insertLink)(); return }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'w') {
      e.preventDefault();
      await toggleWysiwyg();
      // 更新专注模式侧栏背景色
      setTimeout(() => updateFocusSidebarBg(), 100);
      return
    }
    // Ctrl+Shift+R：打开最近文件面板
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'r') {
      e.preventDefault()
      try { await renderRecentPanel(true) } catch {}
      return
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      try { e.stopPropagation(); /* 防止编辑器内部再次处理 */ } catch {}
      try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}
      titlebarStatusApi?.saveScrollPosition()  // 保存当前滚动位置
      try {
        if (wysiwyg) {
          // 先确定进入"阅读"(预览)状态，再退出所见，避免退出所见时根据旧 mode 隐藏预览
          mode = 'preview'
          try { preview.classList.remove('hidden') } catch {}
          try { await renderPreview() } catch {}
          try { await setWysiwygEnabled(false) } catch {}
          try { titlebarStatusApi?.syncToggleButton() } catch {}
          // 更新专注模式侧栏背景色
          setTimeout(() => updateFocusSidebarBg(), 100);
          // 更新外圈UI颜色
          try { updateChromeColorsForMode('preview') } catch {}
          titlebarStatusApi?.restoreScrollPosition()  // 恢复滚动位置
          try { notifyModeChange() } catch {}
          return
        }
      } catch {}
      if (mode !== 'preview') {
        mode = 'preview'
        try { preview.classList.remove('hidden') } catch {}
        try { await renderPreview() } catch {}
        try { titlebarStatusApi?.syncToggleButton() } catch {}
        // 更新专注模式侧栏背景色
        setTimeout(() => updateFocusSidebarBg(), 100);
        // 更新外圈UI颜色
        try { updateChromeColorsForMode('preview') } catch {}
        titlebarStatusApi?.restoreScrollPosition()  // 恢复滚动位置
        try { notifyModeChange() } catch {}
      }
      return
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      try { e.stopPropagation() } catch {}
      try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}
      await handleToggleModeShortcut();
      return
    }
    // 源码模式分屏：Ctrl+Shift+E，委托给分屏模块（仅源码模式生效）
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault()
      try { e.stopPropagation() } catch {}
      try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}
      try {
        const flymd = (window as any)
        if (typeof flymd.flymdToggleSplitPreview === 'function') {
          flymd.flymdToggleSplitPreview()
        }
      } catch {}
      return
    }
    if (e.ctrlKey && e.key.toLowerCase() === 'b') {
      e.preventDefault()
      await formatBold()
      if (mode === 'preview') {
        scheduleRenderPreview()
      } else if (wysiwyg && !wysiwygV2Active) {
        // 仅旧所见模式需要从 Markdown 重渲染；V2 直接在编辑视图内部操作
        scheduleWysiwygRender()
      }
      return
    }
    if (e.ctrlKey && e.key.toLowerCase() === 'i') {
      e.preventDefault()
      await formatItalic()
      if (mode === 'preview') {
        scheduleRenderPreview()
      } else if (wysiwyg && !wysiwygV2Active) {
        scheduleWysiwygRender()
      }
      return
    }
    // Ctrl+Shift+Z：显示/隐藏库侧栏（文件树）
    // 只绑定 Ctrl（不绑定 Cmd），避免在 macOS 抢走 Cmd+Shift+Z 的“重做”。
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      try { e.stopPropagation() } catch {}
      try { (e as any).stopImmediatePropagation && (e as any).stopImmediatePropagation() } catch {}
      try { await toggleLibraryFileTreeFromRibbon() } catch {}
      return
    }
    // 专注模式快捷键 Ctrl+Shift+F
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); await toggleFocusMode(undefined, store); return }
    // 文件操作快捷键
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); await openFile2(); return }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); await saveAs(); return }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); await saveFile(); return }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
      e.preventDefault()
      const flymd = (window as any)
      if (flymd.flymdNewFile) {
        await flymd.flymdNewFile()
      }
      return
    }
    try {
      const lib = document.getElementById('library') as HTMLDivElement | null
      const libVisible = lib && !lib.classList.contains('hidden')
      if (!libVisible) return
      const row = document.querySelector('#lib-tree .lib-node.selected') as HTMLElement | null
      if (!row) return
      const p = (row as any).dataset?.path as string || ''
      if (!p) return
      if (e.key === 'F2') {
        e.preventDefault()
        const root = await getLibraryRoot()
        if (!root) return
        if (!isInside(root, p)) { alert('越权操作禁止'); return }
        await renamePathWithDialog(p)
        return
      }
      // Delete 键删除文件功能已移除，避免干扰编辑器中的文字删除
      // 用户可以通过右键菜单或其他方式删除文件
    } catch (e) { showError('操作失败', e) }
  }), { capture: true })
  if (btnNew) btnNew.addEventListener('click', guard(async () => {
    try {
      let dir = getSelectedFolderPath()
      if (!dir) {
        if (currentFilePath) dir = currentFilePath.replace(/[\\/][^\\/]*$/, '')
        if (!dir) dir = await getLibraryRoot()
        if (!dir) dir = await pickLibraryRoot()
      }
      if (!dir) return

      // 检查文件夹模板
      let initialContent: string | undefined
      let fileNameHint = '新建文档'
      try {
        const root = await getLibraryRoot()
        if (root) {
          const relativeDir = dir.replace(/[\\/]+$/, '').substring(root.length).replace(/^[\\/]+/, '')
          const cfg = await findTemplateForFolder(root, relativeDir)
          if (cfg) {
            let templateContent = await resolveTemplateContent(root, cfg.templatePath)
            if (templateContent) {
              const s = dir.includes('\\') ? '\\' : '/'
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
        }
      } catch {}

      const p = await newFileSafe(dir, fileNameHint + '.md', initialContent)
      await openFile2(p)
      mode='edit'; preview.classList.add('hidden'); try { (editor as HTMLTextAreaElement).focus() } catch {}
      const treeEl = document.getElementById('lib-tree') as HTMLDivElement | null
      if (treeEl && !fileTreeReady) { await fileTree.init(treeEl, makeFileTreeOpts()); fileTreeReady = true } else if (treeEl) { await fileTree.refresh() }
      try { const tree = document.getElementById('lib-tree') as HTMLDivElement | null; const nodes = Array.from(tree?.querySelectorAll('.lib-node.lib-dir') || []) as HTMLElement[]; const target = nodes.find(n => (n as any).dataset?.path === dir); if (target) target.dispatchEvent(new MouseEvent('click', { bubbles: true })) } catch {}
      return
    } catch (e) { showError('新建文件失败', e) }
  }))
  if (btnRecent) btnRecent.addEventListener('click', guard(() => renderRecentPanel(true)))
  // Ribbon 顶部库选择器：点击打开库切换菜单（参考 Obsidian vault 选择器）
  if (btnLibrary) btnLibrary.addEventListener('click', guard(async () => {
    await showLibraryMenu()
  }))
  // 库侧栏搜索按钮：快速文件搜索
  const btnSearch = document.getElementById('btn-search')
  if (btnSearch) btnSearch.addEventListener('click', guard(() => showQuickSearch()))

  async function toggleLibraryFileTreeFromRibbon(): Promise<void> {
    const lib = document.getElementById('library')
    const showing = lib && !lib.classList.contains('hidden')
    if (showing) { showLibrary(false); return }
    // 显示并准备数据
    showLibrary(true)
    let root = await getLibraryRoot()
    if (!root) root = await pickLibraryRoot()
    try { await refreshLibraryUiAndTree(false) } catch {}
    try { const s = await getLibrarySort(store); (fileTree as any).setSort(s as any) } catch {}
    const treeEl = document.getElementById('lib-tree') as HTMLDivElement | null
    if (treeEl && !fileTreeReady) {
      await fileTree.init(treeEl, makeFileTreeOpts())
      fileTreeReady = true
    } else if (treeEl) {
      await fileTree.refresh()
    }
  }

  // Ribbon 库切换区初始化（根据设置决定显示方案）
  ;(async () => {
    try {
      const switcherPos = await getLibSwitcherPosition()
      const { ribbonLibs, ribbonDivider } = setLibSwitcherDomState(switcherPos)

      if (switcherPos === 'ribbon') {
        // 方案2：垂直标题栏
        if (ribbonLibs) {
          _ribbonLibsUi = initRibbonLibraryList(ribbonLibs, {
            getLibraries,
            getActiveLibraryId,
            setActiveLibraryId: async (id: string) => { await activatePersistedLibrary(id) },
            onAfterSwitch: async () => { await refreshLibraryUiAndTree(true) },
            dividerEl: ribbonDivider,
          })
        }
      }
    } catch (e) {
      console.error('[RibbonLibraryList] 初始化失败:', e)
    }
  })()

  // Ribbon 文件树切换按钮
  const btnFiletree = document.getElementById('btn-filetree')
  if (btnFiletree) btnFiletree.addEventListener('click', guard(async () => {
    await toggleLibraryFileTreeFromRibbon()
  }))
  // 非固定模式：点击库外空白自动隐藏
  document.addEventListener('mousedown', (ev) => {
    try {
      const lib = document.getElementById('library') as HTMLDivElement | null
      if (!lib) return
      const visible = !lib.classList.contains('hidden')
      if (!visible) return
      if (libraryDocked) return // 仅非固定模式
      const t = ev.target as Node
      if (lib && !lib.contains(t)) showLibrary(false, false)
    } catch {}
  }, { capture: true })
  if (btnAbout) btnAbout.addEventListener('click', guard(async () => { await setAboutOverlayVisible(true) }))
  if (btnUploader) btnUploader.addEventListener('click', guard(() => openUploaderDialog()))

  // 所见模式：输入/合成结束/滚动时联动渲染与同步
  editor.addEventListener('input', () => { scheduleSaveDocPos() })
  editor.addEventListener('compositionend', () => { scheduleSaveDocPos() })
  editor.addEventListener('scroll', () => { scheduleSaveDocPos() })
  editor.addEventListener('keyup', () => { scheduleSaveDocPos() })
  editor.addEventListener('click', () => { scheduleSaveDocPos() })
  // 便签模式：失焦时强制落盘，避免“改完就关窗口”撞上防抖窗口期
  editor.addEventListener('blur', () => { try { void _stickyAutoSaver.flush() } catch {} })

  // 接近底部输入时自动”吸底”，让文末留白自然生效（源码模式 + 旧所见共用 textarea）
  try {
    let wasNearBottomBeforeInput = false
    let raf = 0
    let cachedLineHeightPx = 0
    let _stickyComposing = false
    editor.addEventListener('compositionstart', () => { _stickyComposing = true }, { passive: true } as any)
    editor.addEventListener('compositionend', () => { _stickyComposing = false }, { passive: true } as any)
    const refreshLineHeightPx = (): number => {
      try {
        const style = window.getComputedStyle(editor)
        let lh = parseFloat(style.lineHeight || '')
        if (!lh || Number.isNaN(lh)) {
          const fs = parseFloat(style.fontSize || '16') || 16
          lh = fs * 1.6
        }
        cachedLineHeightPx = lh
        return lh
      } catch {
        cachedLineHeightPx = 24
        return 24
      }
    }
    const getLineHeightPx = (): number => {
      return cachedLineHeightPx > 0 ? cachedLineHeightPx : refreshLineHeightPx()
    }
    const isNearBottom = (): boolean => {
      try {
        const max = Math.max(0, editor.scrollHeight - editor.clientHeight)
        if (max <= 0) return true
        const th = Math.max(24, Math.round(getLineHeightPx() * 2))
        return (max - editor.scrollTop) <= th
      } catch { return false }
    }
    const isCaretAtDocEnd = (): boolean => {
      try {
        if (editor.selectionStart !== editor.selectionEnd) return false
        const len = String(editor.value || '').length >>> 0
        return (editor.selectionEnd >>> 0) === len
      } catch { return false }
    }
    const stickToBottom = () => {
      try {
        const near = wasNearBottomBeforeInput || isNearBottom()
        wasNearBottomBeforeInput = false
        if (!near) return
        if (!isCaretAtDocEnd()) return
        try { if (raf) cancelAnimationFrame(raf) } catch {}
        raf = requestAnimationFrame(() => {
          raf = 0
          try {
            const max = Math.max(0, editor.scrollHeight - editor.clientHeight)
            editor.scrollTop = max
          } catch {}
        })
      } catch {}
    }
    refreshLineHeightPx()
    window.addEventListener('resize', () => { refreshLineHeightPx() })
    window.addEventListener('flymd:theme:changed', () => { refreshLineHeightPx() })
    window.addEventListener('flymd:mode:changed', () => { refreshLineHeightPx() })
    window.addEventListener('flymd:uiZoom:changed', () => { refreshLineHeightPx() })
    // composing 期间跳过 scrollHeight 读取 — 每次读取都强制浏览器同步计算整个 textarea 的文本布局
    editor.addEventListener('beforeinput', () => { try { if (!_stickyComposing) wasNearBottomBeforeInput = isNearBottom() } catch {} }, { passive: true } as any)
    editor.addEventListener('input', () => { try { if (!_stickyComposing) stickToBottom() } catch {} }, { passive: true } as any)
    editor.addEventListener('compositionend', () => { try { stickToBottom() } catch {} }, { passive: true } as any)
  } catch {}

  // 预览滚动也记录阅读位置
  preview.addEventListener('scroll', () => { scheduleSaveDocPos() })

  // ===== 初始化滚动条自动隐藏（支持悬停保持显示） =====
  try {
    initAutoHideScrollbar()
  } catch (err) {
    console.warn('滚动条自动隐藏初始化失败', err)
    // 失败不影响应用其他功能
  }

  // 绑定全局点击（图床弹窗测试按钮）
  document.addEventListener('click', async (ev) => {
    const t = ev?.target as HTMLElement
    if (t && t.id === 'upl-test') {
      ev.preventDefault()
      const overlay = document.getElementById('uploader-overlay') as HTMLDivElement | null
      const testRes = overlay?.querySelector('#upl-test-result') as HTMLDivElement | null
      const ep = (overlay?.querySelector('#upl-endpoint') as HTMLInputElement)?.value || ''
      if (testRes) { testRes.textContent = '测试中...'; (testRes as any).className = ''; testRes.id = 'upl-test-result' }
      try {
        const res = await testUploaderConnectivity(ep)
        if (testRes) { testRes.textContent = res.ok ? '可达' : '不可达'; (testRes as any).className = res.ok ? 'ok' : 'err' }
      } catch (e: any) {
        if (testRes) { testRes.textContent = '测试失败'; (testRes as any).className = 'err' }
      }
    }
  })

  // 文本变化
  editor.addEventListener('input', () => {
    const wasDirty = dirty
    dirty = true
    if (!wasDirty) titlebarStatusApi?.refreshTitle()
    else {
      try { outlineApi.scheduleOutlineUpdateFromSource() } catch {}
    }
    // 便签模式：内容一变就自动保存（防抖）
    try { _stickyAutoSaver.schedule() } catch {}
  })
  // keyup / click 状态刷新：RAF 节流，避免每次击键同步读 DOM
  {
    let _statusRaf = 0
    let _lastStatusEv: Event | undefined
    const scheduleStatusRefresh = (ev: Event) => {
      _lastStatusEv = ev
      if (_statusRaf) return
      _statusRaf = requestAnimationFrame(() => {
        _statusRaf = 0
        try { (titlebarStatusApi as any)?.refreshStatus?.(_lastStatusEv) } catch {}
        try { (pluginRuntimeProxy.pluginHost as any)?.notifySelectionChangeForPlugins?.() } catch {}
        _lastStatusEv = undefined
      })
    }
    editor.addEventListener('keyup', scheduleStatusRefresh)
    editor.addEventListener('click', scheduleStatusRefresh)
  }
  // 粘贴到编辑器：
  // - Ctrl+Shift+V：始终按纯文本粘贴（忽略 HTML/图片等富文本信息）
  // - 普通 Ctrl+V：优先将 HTML 转译为 Markdown；其次处理图片文件占位+异步上传；否则走默认粘贴
  editor.addEventListener('paste', guard(async (e: ClipboardEvent) => {
    try {
      const dt = e.clipboardData
      if (!dt) return

      // 统一提取常用数据，便于后续分支复用
      const types = dt.types ? Array.from(dt.types) : []
      const hasHtmlType = types.some(t => String(t).toLowerCase() === 'text/html')
      const html = hasHtmlType ? dt.getData('text/html') : ''
      const plainText = dt.getData('text/plain') || dt.getData('text') || ''
      const plainTrim = plainText.trim()
      const pasteCombo = _lastPasteCombo
      const urlTitleFetchEnabled = getPasteUrlTitleFetchEnabled()
      // 使用一次即清空，避免状态污染后续粘贴
      _lastPasteCombo = null

      // 0) Ctrl+Shift+V：强制走"纯文本粘贴"路径，完全忽略 HTML / 图片 等富文本
      if (pasteCombo === 'plain') {
        try {
          e.preventDefault()
          const env: PlainPasteEnv = {
            insertAtCursor: (t) => editorInsertApi?.insertAtCursor(t),
            isPreviewMode: () => mode === 'preview',
            isWysiwygMode: () => wysiwyg,
            renderPreview: async () => scheduleRenderPreview(),
            scheduleWysiwygRender: () => scheduleWysiwygRender(),
          }
          await applyPlainTextPaste(plainText, env)
        } catch {}
        return
      }

      // 1) 处理 HTML → Markdown（像 Typora 那样保留格式）
      try {
        if (html && html.trim()) {
          // 粗略判断是否为“富文本”而非纯文本包装，避免过度拦截
          const looksRich = /<\s*(p|div|h[1-6]|ul|ol|li|pre|table|img|a|blockquote|strong|em|b|i|code)[\s>]/i.test(html)
          if (looksRich) {
            // 这里必须同步阻止默认粘贴，避免出现“纯文本 + Markdown”双重插入
            e.preventDefault()

            // 按需加载 DOMPurify 做一次清洗，避免恶意剪贴板 HTML 注入。
            // 安全整改 F-1.4：改用项目自己的 PREVIEW_SANITIZE_CONFIG，
            // 而不是 DOMPurify 默认配置 —— 默认配置放行 style 属性与 form/input，
            // 与预览侧策略不一致（粘贴内容随后会被转 Markdown 或按 PM schema 解析，
            // 但在这之前它仍是一段活的 HTML）。
            let safe = html
            // 提取 base href 以便相对链接转绝对（若存在）
            let baseUrl: string | undefined
            try {
              const m = html.match(/<base\s+href=["']([^"']+)["']/i)
              if (m && m[1]) baseUrl = m[1]
            } catch {}
            try {
              if (!sanitizeHtml) {
                const mod: any = await import('dompurify')
                const DOMPurify = mod?.default || mod
                sanitizeHtml = (h: string, cfg?: any) => sanitizePreviewWith(DOMPurify, h)
              }
              safe = sanitizeHtml!(html)
            } catch {}

            // 网页富文本粘贴：远程/data 图片下载到当前文档 images/，并写成相对路径
            if (getPasteRemoteImagesEnabled()) {
              let noticeId = ''
              try {
                const r = await rewriteHtmlImagesByDownload(
                  makeImageTargetDeps(FORCE_LOCAL_IMAGE_DEPS),
                  safe,
                  {
                    baseUrl,
                    forceLocal: true,
                    onProgress: (done, total) => {
                      if (!total) return
                      try {
                        if (!noticeId) noticeId = NotificationManager.show('extension', `正在下载图片 0/${total}`, 0)
                        NotificationManager.updateMessage(noticeId, `正在下载图片 ${Math.min(done, total)}/${total}`)
                      } catch {}
                    },
                  },
                )
                safe = r.html
              } catch {
                // 图片本地化失败不能吞掉正文粘贴
              } finally {
                try { if (noticeId) NotificationManager.hide(noticeId) } catch {}
              }
            }

            // 转成 Markdown 文本（动态导入）
            let mdText = ''
            try {
              const { htmlToMarkdown } = await import('./html2md')
              mdText = htmlToMarkdown(safe, { baseUrl }) || ''
            } catch (err) {
              console.warn('HTML to Markdown conversion failed:', err)
            }

            // 转译失败时退回纯文本，保证不会“吃掉”粘贴内容
            const finalText = (mdText && mdText.trim()) ? mdText : plainText
            if (finalText) {
              editorInsertApi?.insertAtCursor(finalText)
              if (mode === 'preview') scheduleRenderPreview(); else if (wysiwyg) scheduleWysiwygRender()
            }
            return
          }
        }
      } catch {}

      // 1a) 处理纯 Markdown 图片语法：![alt](https://...)
      // 这类粘贴没有 text/html，不能走上面的 HTML 图片重写分支。
      if (getPasteRemoteImagesEnabled() && plainText && hasDownloadableMarkdownImages(plainText)) {
        e.preventDefault()
        let noticeId = ''
        try {
          const r = await rewriteMarkdownImagesByDownload(
            makeImageTargetDeps(FORCE_LOCAL_IMAGE_DEPS),
            plainText,
            {
              forceLocal: true,
              onProgress: (done, total) => {
                if (!total) return
                try {
                  if (!noticeId) noticeId = NotificationManager.show('extension', `正在下载图片 0/${total}`, 0)
                  NotificationManager.updateMessage(noticeId, `正在下载图片 ${Math.min(done, total)}/${total}`)
                } catch {}
              },
            },
          )
          editorInsertApi?.insertAtCursor(r.markdown || plainText)
          if (mode === 'preview') scheduleRenderPreview(); else if (wysiwyg) scheduleWysiwygRender()
          return
        } catch {
          editorInsertApi?.insertAtCursor(plainText)
          if (mode === 'preview') scheduleRenderPreview(); else if (wysiwyg) scheduleWysiwygRender()
          return
        } finally {
          try { if (noticeId) NotificationManager.hide(noticeId) } catch {}
        }
      }

      // 1b) Ctrl+V 且仅有单个 URL：插入占位提示 [正在抓取title]，异步抓取网页标题后替换为 [标题](url)
      if (pasteCombo === 'normal' && urlTitleFetchEnabled) {
        try {
          const url = plainTrim
          // 仅在剪贴板内容是“单行 http/https URL”时触发，避免误伤普通文本
          if (url && /^https?:\/\/[^\s]+$/i.test(url)) {
            e.preventDefault()
            const placeholder = '[正在抓取title]'
            // 先插入占位提示，让用户感知到粘贴正在进行；此处不触发预览渲染，避免多次重绘
            editorInsertApi?.insertAtCursor(placeholder)

            let finalText = url
            try {
              const title = await fetchPageTitle(url)
              if (title && title.trim()) {
                // 基本转义标题中的方括号，避免破坏 Markdown 语法
                const safeTitle = title.replace(/[\[\]]/g, '\\$&')
                finalText = `[${safeTitle}](${url})`
              }
            } catch {}

            try {
              const v = String((editor as HTMLTextAreaElement).value || '')
              const idx = v.indexOf(placeholder)
              if (idx >= 0) {
                const before = v.slice(0, idx)
                const after = v.slice(idx + placeholder.length)
                const next = before + finalText + after
                ;(editor as HTMLTextAreaElement).value = next
                const caret = before.length + finalText.length
                ;(editor as HTMLTextAreaElement).selectionStart = caret
                ;(editor as HTMLTextAreaElement).selectionEnd = caret
                dirty = true
                titlebarStatusApi?.refreshTitle()
                titlebarStatusApi?.refreshStatus()
              } else {
                // 占位符已被用户编辑删除，退回为在当前位置插入最终文本
                editorInsertApi?.insertAtCursor(finalText)
              }
              if (mode === 'preview') scheduleRenderPreview(); else if (wysiwyg) scheduleWysiwygRender()
            } catch {}
            return
          }
        } catch {}
      }

      // 2) 若包含图片文件，使用占位 + 异步上传
      const items = Array.from(dt.items || [])
      const imgItem = items.find((it) => it.kind === 'file' && /^image\//i.test(it.type))
      if (!imgItem) return

      const file = imgItem.getAsFile()
      if (!file) return

      e.preventDefault()

      // 生成文件名
      const mime = (file.type || '').toLowerCase()
      const ext = (() => {
        if (mime.includes('jpeg')) return 'jpg'
        if (mime.includes('png')) return 'png'
        if (mime.includes('gif')) return 'gif'
        if (mime.includes('webp')) return 'webp'
        if (mime.includes('bmp')) return 'bmp'
        if (mime.includes('avif')) return 'avif'
        if (mime.includes('svg')) return 'svg'
        return 'png'
      })()
      const ts = new Date()
      const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
      const rand = Math.random().toString(36).slice(2, 6)
      const fname = `pasted-${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}-${rand}.${ext}`

      // 占位符 + 异步上传，不阻塞编辑（已拆分到 core/imageUpload）
      if (file) await _imageUploader.startAsyncUploadFromFile(file as any, fname)
      return
      // 若启用图床上传，优先尝试上传，成功则直接插入外链并返回
      try {
        const upCfg = await getUploaderConfig()
        if (upCfg && file) {
          const safeFile = file as File
          const pub = await uploadImageToCloud(safeFile as any, fname, safeFile.type || 'application/octet-stream', upCfg as any)
          editorInsertApi?.insertAtCursor(`![${fname}](${pub.publicUrl})`)
          if (mode === 'preview') scheduleRenderPreview(); else if (wysiwyg) scheduleWysiwygRender()
          return
        }
      } catch (e) {
        console.warn('直连上传失败，改用本地保存/内联', e)
      }

      if (file) await _imageUploader.startAsyncUploadFromFile(file as any, fname)
    } catch (err) {
      showError('处理粘贴图片失败', err)
    }
  }))
  // 拖拽到编辑器：插入图片（本地文件或 URL）
  editor.addEventListener('dragover', (e) => { e.preventDefault() })
  editor.addEventListener('drop', async (e) => {
    try {
      e.preventDefault()
      const dt = e.dataTransfer
      if (!dt) return
      const files = Array.from(dt.files || [])
      // 在 Tauri 环境下，文件拖入统一交给 tauri://file-drop 处理，避免与 DOM 层重复
      if (isTauriRuntime() && files.length > 0) {
        return
      }
      if (files.length > 0) {
        // Always-save-local: prefer local images folder
        try {
          const alwaysLocal = await getAlwaysSaveLocalImages()
          if (alwaysLocal) {
            const imgFiles = files.filter((f) => extIsImage(f.name) || (f.type && f.type.startsWith('image/')))
            if (imgFiles.length > 0) {
              const partsLocal: string[] = []
              if (isTauriRuntime() && currentFilePath) {
                const base = currentFilePath.replace(/[\\/][^\\/]*$/, '')
                const sep = base.includes('\\') ? '\\' : '/'
                const imgDir = base + sep + 'images'
                try { await ensureDir(imgDir) } catch {}
                const preferRel = await getPreferRelativeLocalImages()
                for (const f of imgFiles) {
                  try {
                    const dst = imgDir + sep + f.name
                    const buf = new Uint8Array(await f.arrayBuffer())
                    await writeFile(dst as any, buf as any)
                    const rel = preferRel ? toDocRelativeImagePathIfInImages(dst, currentFilePath) : null
                    const mdUrl = rel || (() => {
                      const needAngle = /[\s()]/.test(dst) || /^[a-zA-Z]:/.test(dst) || /\\/.test(dst)
                      return needAngle ? `<${dst}>` : dst
                    })()
                    partsLocal.push(`![${f.name}](${mdUrl})`)
                  } catch {}
                }
                if (partsLocal.length > 0) {
                  editorInsertApi?.insertAtCursor(partsLocal.join('\n'))
                  if (mode === 'preview') await renderPreview(); else if (wysiwyg) scheduleWysiwygRender()
                  return
                }
              } else if (isTauriRuntime() && !currentFilePath) {
                const dir = await getDefaultPasteDir()
                if (dir) {
                  const baseDir = dir.replace(/[\\/]+$/, '')
                  const sep = baseDir.includes('\\') ? '\\' : '/'
                  try { await ensureDir(baseDir) } catch {}
                  for (const f of imgFiles) {
                    try {
                      const dst = baseDir + sep + f.name
                      const buf = new Uint8Array(await f.arrayBuffer())
                      await writeFile(dst as any, buf as any)
                      const needAngle = /[\s()]/.test(dst) || /^[a-zA-Z]:/.test(dst) || /\\/.test(dst)
                      const mdUrl = needAngle ? `<${dst}>` : dst
                      partsLocal.push(`![${f.name}](${mdUrl})`)
                    } catch {}
                  }
                  if (partsLocal.length > 0) {
                    editorInsertApi?.insertAtCursor(partsLocal.join('\n'))
                    if (mode === 'preview') await renderPreview(); else if (wysiwyg) scheduleWysiwygRender()
                    return
                  }
                }
              }
              // Fallback to data URLs
              const partsData: string[] = []
              for (const f of imgFiles) {
                try { const url = await fileToDataUrl(f); partsData.push(`![${f.name}](${url})`) } catch {}
              }
              if (partsData.length > 0) {
                editorInsertApi?.insertAtCursor(partsData.join('\n'))
                if (mode === 'preview') await renderPreview(); else if (wysiwyg) scheduleWysiwygRender()
                return
              }
            }
          }
        } catch {}
        // 优先检查是否有 MD 文件（浏览器环境）
        const mdFile = files.find((f) => /\.(md|markdown|txt)$/i.test(f.name))
        if (mdFile) {
          const reader = new FileReader()
          reader.onload = async (evt) => {
            try {
              const content = evt.target?.result as string
              if (content !== null && content !== undefined) {
                if (dirty) {
                  const ok = await confirmNative('当前文件尚未保存，是否放弃更改并打开拖拽的文件？', '打开文件')
                  if (!ok) return
                }
                editor.value = content
                currentFilePath = null
                dirty = false
                titlebarStatusApi?.refreshTitle()
                titlebarStatusApi?.refreshStatus()
                if (mode === 'preview') await renderPreview(); else if (wysiwyg) scheduleWysiwygRender()
                // 拖入 MD 文件后默认预览
                await switchToPreviewAfterOpen()
              }
            } catch (err) {
              showError('读取拖拽的MD文件失败', err)
            }
          }
          reader.onerror = () => showError('文件读取失败', reader.error)
          reader.readAsText(mdFile, 'UTF-8')
          return
        }
        // 若启用图床上传，优先尝试上传，成功则直接插入外链后返回
        try {
          const upCfg = await getUploaderConfig()
          if (upCfg) {
            const partsUpload: string[] = []
            for (const f of files) {
              if (extIsImage(f.name) || (f.type && f.type.startsWith('image/'))) {
                try {
                  let fileForUpload: Blob = f
                  let nameForUpload: string = f.name
                  let typeForUpload: string = f.type || 'application/octet-stream'
                  try {
                    if (upCfg?.convertToWebp) {
                      const r = await transcodeToWebpIfNeeded(f, nameForUpload, upCfg.webpQuality ?? 0.85, { skipAnimated: true })
                      fileForUpload = r.blob
                      nameForUpload = r.fileName
                      typeForUpload = r.type || 'image/webp'
                    }
                  } catch {}
                  const pub = await uploadImageToCloud(fileForUpload, nameForUpload, typeForUpload, upCfg)
                  partsUpload.push(`![${nameForUpload}](${pub.publicUrl})`)
                } catch (e) {
                  console.warn('直连上传失败，跳过此文件使用本地兜底', f.name, e)
                }
              }
            }
            if (partsUpload.length > 0) {
              editorInsertApi?.insertAtCursor(partsUpload.join('\n'))
              if (mode === 'preview') await renderPreview(); else if (wysiwyg) scheduleWysiwygRender()
              return
            }
          }
        } catch {}
        // 处理图片
        const parts: string[] = []
        for (const f of files) {
          if (extIsImage(f.name) || (f.type && f.type.startsWith('image/'))) {
            const url = await fileToDataUrl(f)
            parts.push(`![${f.name}](${url})`)
          }
        }
        if (parts.length > 0) {
          editorInsertApi?.insertAtCursor(parts.join('\n'))
          if (mode === 'preview') await renderPreview()
          }
        return
      }
      const uriList = dt.getData('text/uri-list') || ''
      const plain = dt.getData('text/plain') || ''
      const cand = (uriList.split('\n').find((l) => /^https?:/i.test(l)) || '').trim() || plain.trim()
      if (cand && /^https?:/i.test(cand)) {
        const isImg = extIsImage(cand)
        editorInsertApi?.insertAtCursor(`${isImg ? '!' : ''}[${isImg ? 'image' : 'link'}](${cand})`)
        if (mode === 'preview') await renderPreview(); else if (wysiwyg) scheduleWysiwygRender()
      }
    } catch (err) {
      showError('拖拽处理失败', err)
    }
  })
  // 快捷键
  // 统一的退出流程（供关闭按钮、onCloseRequested、Cmd+Q 等路径复用）
  // 事件对象可选：来自 onCloseRequested 时用于阻止默认关闭。
  //
  // 关闭前 WebDAV 同步的"用户感知上限"：超过此值前端流程不再等待，直接进入
  // destroy。底层 webdavSyncNow('shutdown') 仍由自身 cfg.timeoutMs 控制
  // （默认 120000，shutdown 路径取 min(60000, cfg.timeoutMs)=60000），可能继
  // 续在后台跑完——这是已知限制：Promise.race 不会取消底层任务，但窗口已
  // hide，用户感知到的是"应用关掉了"。如有取消机制重构，再统一收口。
  const SHUTDOWN_SYNC_TIMEOUT_MS = 8000

  // 退出主体。三条退出路径（关闭按钮 emit / Cmd+Q listen / onCloseRequested）
  // 可能在同一事件循环内并发抵达；singleFlight first-wins 保证主体只跑一遍，
  // 其余调用复用同一 Promise（含正在等待用户的对话框），settle 后清空以便
  // "取消退出"再次发起。无锁会导致：多个保存对话框同时弹出 / 多次 webdav
  // shutdown sync 并发 / 多个 hide()/destroy() timer 排队。
  const runExit = singleFlight(async (): Promise<void> => {
    const win = getCurrentWindow()
    // macOS 上在关闭回调同步链里直接 destroy 窗口可能触发 WebKit 死锁/卡死；
    // 先隐藏窗口让主线程 RunLoop 完成当前事件，再延迟销毁。
    const destroyWin = async () => {
      try { await win.hide() } catch {}
      setTimeout(() => {
        try { win.destroy() } catch { try { win.close() } catch {} }
      }, 150)
    }

    let portableActive = false
    try { portableActive = await isPortableModeEnabled() } catch {}
    const runPortableExportOnExit = async () => {
      if (portableActive) {
        // 便携模式导出依赖 settings 文件：先把关键 UI 状态刷到 Store，避免导出旧配置
        try {
          if (store) {
            await store.set(OUTLINE_LAYOUT_KEY, outlineLayout)
            await store.save()
          }
        } catch {}
        try { await exportPortableBackupSilent() } catch (err) { console.warn('[Portable] 关闭时导出失败', err) }
      }
    }

    const restoreStickyIfNeeded = async () => {
      // 便签模式：关闭前先恢复窗口大小和位置，避免 tauri-plugin-window-state 记住便签的小窗口尺寸
      if (stickyNoteMode) {
        try { await restoreWindowStateBeforeSticky() } catch {}
      }
    }

    const runShutdownSyncIfEnabled = async (): Promise<boolean> => {
      try {
        const cfg = await getWebdavSyncConfig()
        if (!(cfg.enabled && cfg.onShutdown)) return false

        // 关闭前同步至少要留一条“触发”日志，方便用户事后核对
        try { await webdavAppendSyncLog('[shutdown-once] 收到关闭请求，准备执行关闭前同步') } catch {}

        // 隐藏窗口到后台，避免用户以为卡死
        try { await win.hide() } catch {}

        const t0 = Date.now()
        let summary = 'unknown'
        try {
          // 关闭前同步外层超时（SHUTDOWN_SYNC_TIMEOUT_MS）：见上方常量注释，
          // 这是用户感知上限；底层 webdavSyncNow 仍受其 cfg.timeoutMs 控制。
          const syncPromise = webdavSyncNow('shutdown')
          const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error('shutdown sync timeout')), SHUTDOWN_SYNC_TIMEOUT_MS)
          })
          const result = await Promise.race([syncPromise, timeoutPromise])
          if (!result) summary = 'failed(null)'
          else if ((result as any).skipped) summary = 'skipped'
          else summary = `ok up=${result.uploaded} down=${result.downloaded}`
        } catch (e) {
          summary = 'error ' + String((e as any)?.message || e || '')
        }
        const cost = Date.now() - t0
        try { await webdavAppendSyncLog(`[shutdown-once] 关闭前同步结束 cost=${cost}ms ${summary}`) } catch {}

        // 短暂延迟确保日志写入完成
        try { await new Promise(r => setTimeout(r, 500)) } catch {}
        return true
      } catch {
        return false
      }
    }

    const exitNow = async (opts?: { includeDirtyContent?: boolean }) => {
      // 退出流程一旦推进到 exitNow（无论 save/discard/无未保存），
      // 立即停止会话自动保存定时器，避免 destroy 期间又被触发或在 discard
      // 路径把 dirty 内容再写一次到 storage。
      try { (window as any).flymdStopTabSessionAutoSave?.() } catch {}
      // 保存标签会话（所有打开的文件）；discard 路径传 includeDirtyContent:false，
      // 避免把用户已选择丢弃的内容持久化到 storage、下次启动又被恢复。
      // autoReschedule:false —— saveTabSession 默认会在末尾重新排定自动保存定时器，
      // 且不带 opts，includeDirtyContent 会被重置为默认的 true。本函数在 save 之后
      // 还有若干 await（文件标识 flush / 便签恢复 / 便携导出 / 关闭前同步），
      // 总耗时超过 5s（自动保存周期）时定时器就会触发，把刚丢弃的内容又写回去。
      try { (window as any).flymdSaveTabSession?.({ ...(opts || {}), autoReschedule: false }) } catch {}
      // 落盘"当前文件"标识（防抖 500ms 可能未触发，退出前必须 flush 一次）
      try { const m = await import('./tabs/integration'); await m.flushActiveFileMarkerToLibrary() } catch {}
      try { await restoreStickyIfNeeded() } catch {}
      try { await runPortableExportOnExit() } catch {}
      try { await runShutdownSyncIfEnabled() } catch {}
      try { await destroyWin() } catch {}
    }

    // 统计所有标签的未保存数量（标签系统未就绪时退回到“仅当前文档”）
    const tabApi = window as any
    const dirtyCount: number = (typeof tabApi.flymdCountDirtyTabs === 'function')
      ? tabApi.flymdCountDirtyTabs()
      : (dirty ? 1 : 0)

    if (dirtyCount === 0) {
      await exitNow()
      return
    }

    try { await saveCurrentDocPosNow() } catch {}

    // 使用自定义三按钮对话框（多语言文案）；多个未保存文档时给出数量
    const msg = dirtyCount > 1
      ? t('dlg.exit.unsavedMulti', { count: dirtyCount })
      : t('dlg.exit.unsaved')
    const result = await showThreeButtonDialog(msg, t('dlg.exit.title'))

    if (result === 'cancel') {
      // 取消退出，不做任何操作
      return
    }
    if (result === 'discard') {
      // 直接退出，放弃所有未保存更改
      // 关键：传 includeDirtyContent:false，确保 dirty 内容不写入会话快照，
      // 否则下次启动 restoreTabSession 会把用户已丢弃的内容又恢复出来——
      // 这与 discard 的语义直接冲突。
      await exitNow({ includeDirtyContent: false })
      return
    }

    // result === 'save'：保存所有未保存标签；任一未完成（含另存为取消/失败）则不退出
    let allSaved = false
    try {
      // 优先使用标签系统提供的“保存所有未保存标签”；未就绪时退回单文档保存
      const saveAll = (window as any).flymdSaveAllDirtyTabsForExit ?? (window as any).flymdSaveAllDirtyTabs
      if (typeof saveAll === 'function') {
        allSaved = !!(await saveAll())
      } else {
        // 退回：仅保存当前文档
        const wasDirty = dirty
        if (!currentFilePath) {
          await saveAs()
        } else {
          await saveFile()
        }
        // 仅当 dirty 从 true 变为 false 时视为保存成功；
        // 如果用户在文件选择器中点击了“取消”或保存失败，保持窗口不退出
        allSaved = wasDirty ? !dirty : true
      }
    } catch (e) {
      showError('保存失败', e)
      allSaved = false
    }

    if (allSaved) {
      await exitNow()
    }
  })

  // 关闭前确认入口。preventDefault 必须每次调用都执行（即使调用被 singleFlight
  // 去重），否则并发抵达的 onCloseRequested 事件会放行系统默认关闭。
  async function performExit(event?: any): Promise<void> {
    try { event?.preventDefault?.() } catch {}
    return runExit()
  }

  // 关闭前确认（未保存）
  // 注意：Windows 平台上在 onCloseRequested 中调用浏览器 confirm 可能被拦截/无效，
  // 使用 Tauri 原生 ask 更稳定；必要时再降级到 confirm。
  try {
    void getCurrentWindow().onCloseRequested(async (event) => {
      try { await performExit(event) } catch {}
    })
  } catch (e) {
    // 浏览器/非 Tauri 环境下预期失败,无 action
  }

  // 监听窗口主动关闭请求：关闭按钮不再直接调用 performExit，而是 emit 该事件，
  // 使关闭按钮与 Cmd+Q 走同样的异步事件路径，避免 macOS 上直接调用导致的卡死。
  try {
    void getCurrentWindow().listen('flymd://request-close', () => {
      try { void performExit() } catch {}
    })
  } catch {}

  // macOS：监听 Rust 侧应用菜单 Quit/Cmd+Q 事件，复用统一退出流程保存现场后退出
  try {
    void getCurrentWindow().listen('flymd://request-exit', () => {
      try { void performExit() } catch {}
    })
  } catch {}

  // 点击外部区域时关闭最近文件面板
  // 浏览器/非 Tauri 环境下的关闭前确认兜底
  try {
    if (!isTauriRuntime()) {
      window.addEventListener('beforeunload', (e) => {
        try { void saveCurrentDocPosNow() } catch {}
        try { (window as any).flymdSaveTabSession?.() } catch {}
        if (hasUnsavedChangesForExit()) {
          e.preventDefault()
          ;(e as any).returnValue = ''
        }
      })
    }
  } catch {}
  // 应用关闭前清理滚动条监听等资源
  try {
    window.addEventListener('beforeunload', () => {
      try { destroyAutoHideScrollbar() } catch {}
      try { _userInputListenersAbort?.abort() } catch {}
    })
  } catch {}
  document.addEventListener('click', (e) => {
    const panel = document.getElementById('recent-panel') as HTMLDivElement
    if (!panel || panel.classList.contains('hidden')) return
    const target = e.target as Node | null
    // 只要点击在面板外部，就关闭最近文件面板
    if (target && !panel.contains(target)) {
      panel.classList.add('hidden')
    }
  })
  // 便签模式：全局屏蔽右键菜单（仅便签模式生效，避免影响其他模式）
  document.addEventListener('contextmenu', (e: MouseEvent) => {
    if (!stickyNoteMode) return
    e.preventDefault()
    e.stopPropagation()
  }, true)
  // 库按钮内部操作
  try {
    const chooseBtn = document.getElementById('lib-choose') as HTMLButtonElement | null
    const refreshBtn = document.getElementById('lib-refresh') as HTMLButtonElement | null
    if (chooseBtn) chooseBtn.addEventListener('click', guard(async () => { await showLibraryMenu() }))
  if (refreshBtn) refreshBtn.addEventListener('click', guard(async () => { try { const s = await getLibrarySort(store); (fileTree as any).setSort(s as any) } catch {} const treeEl = document.getElementById('lib-tree') as HTMLDivElement | null; if (treeEl && !fileTreeReady) { await fileTree.init(treeEl, makeFileTreeOpts()); fileTreeReady = true } else if (treeEl) { await fileTree.refresh() } }))
  } catch {}
  // 监听 Tauri 文件拖放（用于直接打开 .md/.markdown/.txt 文件）
  ;(async () => {
    try {
      const mod = await import('@tauri-apps/api/event')
      if (typeof mod.listen === 'function') {
        const DRAG_DROP = (mod as any)?.TauriEvent?.DRAG_DROP ?? 'tauri://drag-drop'
        await getCurrentWindow().listen(DRAG_DROP, async (ev: any) => {
          try {
            const payload: any = ev?.payload ?? ev
            // 仅在真正 drop 时处理（避免 hover/cancel 噪声）
            if (payload && typeof payload === 'object' && payload.action && payload.action !== 'drop') return
            const arr = Array.isArray(payload) ? payload : (payload?.paths || payload?.urls || payload?.files || [])
            const paths: string[] = (Array.isArray(arr) ? arr : []).map((p) => normalizePath(p))
            const checkedPaths = await Promise.all(paths.map(async (p) => ({ path: p, isDir: await isDirectoryPath(p) })))
            const hasDroppedDir = checkedPaths.some((x) => x.isDir)
            const filePaths = checkedPaths.filter((x) => !x.isDir).map((x) => x.path)
            if (hasDroppedDir) {
              pluginNotice('暂不支持拖入文件夹，请选择具体文档', 'err', 2600)
            }
            const md = filePaths.find((p) => /\.(md|markdown|txt)$/i.test(p))
            if (md) { void openFile2(md); return }
            const imgs = filePaths.filter((p) => /\.(png|jpe?g|gif|svg|webp|bmp|avif|ico)$/i.test(p))
            if (imgs.length > 0) {
              // 若所见 V2 激活：交由所见模式自身处理（支持拖拽到编辑区）
              if (wysiwygV2Active) {
                return
              }
              // Always-save-local: prefer local images folder for dropped files
              try {
                const alwaysLocal = await getAlwaysSaveLocalImages()
                let forceLocal = !!alwaysLocal
                // WebDAV 同步开启时：拖入本地图片默认导入到当前文档 images/，避免“库外绝对路径”导致跨设备不可见
                try {
                  const cfg = await getWebdavSyncConfig()
                  if (cfg && (cfg as any).enabled) forceLocal = true
                } catch {}
                if (forceLocal) {
                  const partsLocal: string[] = []
                  if (isTauriRuntime() && currentFilePath) {
                    const base = currentFilePath.replace(/[\\/][^\\/]*$/, '')
                    const sep = base.includes('\\') ? '\\' : '/'
                    const imgDir = base + sep + 'images'
                    try { await ensureDir(imgDir) } catch {}
                    const preferRel = await getPreferRelativeLocalImages()
                    for (const p of imgs) {
                      try {
                        const name = (p.split(/[\\/]+/).pop() || 'image')
                        const dst = imgDir + sep + name
                        const bytes = await readFile(p as any)
                        await writeFile(dst as any, bytes as any)
                        const rel = preferRel ? toDocRelativeImagePathIfInImages(dst, currentFilePath) : null
                        const mdUrl = rel || (() => {
                          const needAngle = /[\s()]/.test(dst) || /^[a-zA-Z]:/.test(dst) || /\\/.test(dst)
                          return needAngle ? `<${dst}>` : dst
                        })()
                        partsLocal.push(`![${name}](${mdUrl})`)
                      } catch {}
                    }
                    if (partsLocal.length > 0) {
                      editorInsertApi?.insertAtCursor(partsLocal.join('\n'))
                      if (mode === 'preview') await renderPreview(); else if (wysiwyg) scheduleWysiwygRender()
                      return
                    }
                  }
                }
              } catch {}
              // 若启用直连上传，优先尝试上传到 S3/R2
              try {
                const upCfg = await getUploaderConfig()
                if (upCfg) {
                  const toLabel = (p: string) => { const segs = p.split(/[\\/]+/); return segs[segs.length - 1] || 'image' }
                  const parts: string[] = []
                  for (const p of imgs) {
                    try {
                      const name = toLabel(p)
                      const mime = (() => {
                        const m = name.toLowerCase().match(/\.([a-z0-9]+)$/); const ext = m ? m[1] : ''
                        if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
                        if (ext === 'png') return 'image/png'
                        if (ext === 'gif') return 'image/gif'
                        if (ext === 'webp') return 'image/webp'
                        if (ext === 'bmp') return 'image/bmp'
                        if (ext === 'avif') return 'image/avif'
                        if (ext === 'svg') return 'image/svg+xml'
                        if (ext === 'ico') return 'image/x-icon'
                        return 'application/octet-stream'
                      })()
                      const bytes = await readFile(p as any)
                      let blob: Blob = new Blob([bytes], { type: mime })
                      let name2: string = name
                      let mime2: string = mime
                      try {
                        if (upCfg?.convertToWebp) {
                          const r = await transcodeToWebpIfNeeded(blob, name, upCfg.webpQuality ?? 0.85, { skipAnimated: true })
                          blob = r.blob
                          name2 = r.fileName
                          mime2 = r.type || 'image/webp'
                        }
                      } catch {}
                      const pub = await uploadImageToCloud(blob, name2, mime2, upCfg)
                      parts.push(`![${name2}](${pub.publicUrl})`)
                    } catch (e) {
                      console.warn('单张图片上传失败，跳过：', p, e)
                      const needAngle = /[\s()]/.test(p) || /^[a-zA-Z]:/.test(p) || /\\/.test(p)
                      parts.push(`![${toLabel(p)}](${needAngle ? `<${p}>` : p})`)
                    }
                  }
                  editorInsertApi?.insertAtCursor(parts.join('\n'))
                  if (mode === 'preview') await renderPreview(); else if (wysiwyg) scheduleWysiwygRender()
                  return
                }
              } catch (e) { console.warn('直连上传失败或未配置，回退为本地路径', e) }
              const toLabel = (p: string) => { const segs = p.split(/[\\/]+/); return segs[segs.length - 1] || 'image' }
              // 直接插入原始本地路径；预览阶段会自动转换为 asset: 以便显示
              const toMdUrl = (p: string) => {
                const needAngle = /[\s()]/.test(p) || /^[a-zA-Z]:/.test(p) || /\\/.test(p)
                return needAngle ? `<${p}>` : p
              }
              const text = imgs.map((p) => `![${toLabel(p)}](${toMdUrl(p)})`).join('\n')
              editorInsertApi?.insertAtCursor(text)
              if (mode === 'preview') await renderPreview(); return
            }
          } catch (err) {
            showError('文件拖拽事件处理失败', err)
          }
        })
        await mod.listen('open-file', (ev: any) => {
          try {
            const payload = ev?.payload ?? ev
            if (typeof payload === 'string' && payload) void openFile2(payload)
          } catch (err) {
            showError('打开方式参数处理失败', err)
          }
        })
        // PDF 预览里，键盘事件会被 iframe/原生 PDF 渲染吞掉，主文档收不到 Ctrl+Shift+P。
        // 桌面端用原生菜单加速键捕获后，转发到前端在 PDF 模式下打开命令面板。
        await mod.listen('flymd://command-palette', () => {
          try {
            const p = String(currentFilePath || '')
            if (!p.toLowerCase().endsWith('.pdf')) return
            if (isCommandPaletteOpen()) closeCommandPalette()
            else void openCommandPalette()
          } catch {}
        })
        // Tauri 原生菜单(CmdOrCtrl+Shift+W / Windows 例外 menubar)→ 打开文件监听设置
        await mod.listen('flymd://filewatch-prefs', () => {
          try { void openFileWatchPrefsDialog() } catch {}
        })
      }
    } catch {
      // 非 Tauri 环境或事件 API 不可用，忽略
    }
  })()
}

// 启动
(async () => {
  try {
    try { logInfo('打点:JS启动') } catch {}

    // 性能探针门控：仅在 dev 构建 / 显式开启 __FLYMD_PERF_PROBE__ 时启动。
    // 生产构建不开：避免 observer/setInterval/PerformanceObserver 对首屏主线程的额外开销。
    const PERF_PROBES_ENABLED = !!(import.meta as any)?.env?.DEV
      || (window as any).__FLYMD_PERF_PROBE__ === 1

    if (PERF_PROBES_ENABLED) {
      // 启动期长任务监控（前 30s）：凡是主线程连续占用 ≥300ms 的任务都记录到日志，
      // 用于定位"窗口出来了但操作要等几秒才响应"的元凶
      try {
        const PO: any = (window as any).PerformanceObserver
        if (PO) {
          const obs = new PO((list: any) => {
            try {
              for (const e of list.getEntries()) {
                if (e.duration >= 300) {
                  logInfo('[启动长任务]', { 开始ms: Math.round(e.startTime), 耗时ms: Math.round(e.duration), 名称: String(e.name || '') })
                }
              }
            } catch {}
          })
          obs.observe({ entryTypes: ['longtask'] })
          setTimeout(() => { try { obs.disconnect() } catch {} }, 30000)
        }
      } catch {}

      // 主线程卡顿探针（WebKitGTK 不支持 longtask API，改用定时器漂移检测：
      // 500ms 定时器若晚到 ≥600ms，说明主线程被同步任务占住了）
      try {
        let _lagLast = performance.now()
        const _lagIv = setInterval(() => {
          try {
            const now = performance.now()
            const drift = now - _lagLast - 500
            _lagLast = now
            if (drift >= 600) {
              logInfo('[主线程卡顿]', { 卡顿ms: Math.round(drift), 发生时刻: new Date().toISOString(), 启动后ms: Math.round(now) })
            }
          } catch {}
        }, 500)
        setTimeout(() => { try { clearInterval(_lagIv) } catch {} }, 60000)
      } catch {}
    }

    // fileTree chunk 预取（perf 批次 E）：与 initStore/阶段A 并行拉取，首个实际使用
    // （阶段B 的 fileTree.init）时通常已就绪；ensureFileTree 为单例，重复调用无代价
    void ensureFileTree()

    // 尝试初始化存储（确保完成后再加载扩展，避免读取不到已安装列表）
    await initStore()

    // 定时/触发式 AI 任务（YAML recipes）
    // 库根由 libraryConfig 的库作用域提供；库切换时引擎自己重载 recipe 并重排调度。
    // 引擎按需动态加载（js-yaml 不得进入口静态闭包，见 NFR-2）。
    // 加载失败不影响主流程（recipes 是增强能力，不是必需品）。
    try {
      const recipesEngine = await getRecipesEngine()
      recipesEngine.start()
    } catch (e) {
      console.warn('[recipes] 启动失败：', e)
    }

    // 便签模式检测（前置到 reveal 前：窗口几何恢复组需依据是否便签启动决定跳过）。
    // get_cli_args 为幂等命令（Rust 侧重新收集 env 参数），单次调用并缓存，
    // 后续 macOS 兜底打开直接复用缓存值，不再二次 IPC。
    let startupCliArgs: string[] = []
    let isStickyNoteStartup = false
    let stickyNoteStartupPath: string | null = null
    try {
      startupCliArgs = (await invoke<string[]>('get_cli_args')) || []
      const stickyIndex = startupCliArgs.findIndex(a => a === '--sticky-note')
      if (stickyIndex >= 0) {
        const p = startupCliArgs[stickyIndex + 1]
        if (p && typeof p === 'string') {
          isStickyNoteStartup = true
          stickyNoteStartupPath = p
        }
      }
    } catch (e) {
      console.warn('[便签模式] 检测启动参数失败:', e)
    }

    // 阶段A 恢复组：紧凑标题栏 + 窗口几何恢复，串行执行（外审 T1-R3：标题栏装饰变化
    // 会影响几何测量，先定标题栏再测几何）。
    // NFR-1 硬性要求：窗口几何（restoreWindowStateBeforeSticky / ensureMinWindowSize /
    // centerWindow 等窗口 IPC）必须在 reveal 前完成，禁止后移至 show 之后。
    // 几何组内部保持原串行次序（restore → ensureMin → focusMode → center，center 依赖最终尺寸/位置）。
    const compactTitlebarTask = (async () => {
      // 同步从 store 加载紧凑标题栏状态,避免后续 getCurrentWindow 拖拽判断读到过期的默认值
      const compact = await getCompactTitlebar(store).catch(() => isCompactTitlebarEnabled())
      // 启动期的 setCompactTitlebar(persist=false) 只刷新装饰,不允许其异常中断主流程
      await setCompactTitlebar(compact, store, false).catch((e) => {
        try { console.warn('启动期 setCompactTitlebar 失败:', e) } catch {}
      })
    })()
    const windowGeometryTask = (async () => {
      // 非便签模式启动时，检查是否有便签前保存的状态需要恢复（若存在则恢复并清除记录），并将窗口居中
      if (isStickyNoteStartup) return
      // 1) 若存在便签前窗口状态，先恢复
      try { await restoreWindowStateBeforeSticky() } catch {}
      // 2) 兜底：窗口过小则拉回 960x640，避免残留便签尺寸
      try { await windowPlacementApi.ensureMinWindowSize() } catch {}
      // 3) 恢复专注模式状态（从 Store 读取；若未开启则兜底重置，防止异常无标题栏状态）
      try {
        const savedFocusMode = await getFocusMode(store)
        if (savedFocusMode) {
          await toggleFocusMode(true, store)
        } else {
          await resetFocusModeDecorations()
        }
      } catch {}
      // 4) 统一将窗口居中显示，避免位置跑偏
      try { await windowPlacementApi.centerWindow() } catch {}

      // 移除透明度 CSS 变量，确保主窗口不透明
      try { document.documentElement.style.removeProperty('--sticky-opacity') } catch {}

      // 恢复源码模式状态（如果有便签前记录）
      try {
        if (store) {
          const editorState = await (store as any).get('editorModeBeforeSticky') as { mode: string; wysiwygV2Active: boolean } | null
          if (editorState) {
            // 恢复源码模式，并清除记录
            // 注意：这里只是恢复状态变量，UI 切换会在后续文件打开时自动处理
            mode = editorState.mode as 'edit' | 'preview'
            // wysiwygV2Active 的恢复需要等 UI 加载完成后处理，这里只清除记录
            await (store as any).delete('editorModeBeforeSticky')
            await (store as any).save()
          }
        }
      } catch (e) {
        console.warn('[启动] 恢复源码模式状态失败:', e)
      }
    })()
    // 先定标题栏再测几何：compact 切换改变标题栏装饰/内容高度，与几何测量并发
    // 完成顺序不定会在慢机上得到错误几何（外审 T1-R3）；两项仍都在 reveal 前完成
    await compactTitlebarTask
    await windowGeometryTask
    // 开发模式：不再自动打开 DevTools，改为快捷键触发，避免干扰首屏
    // 快捷键见下方全局 keydown（F12 或 Ctrl+Shift+I）
    // 核心功能：必须执行
    titlebarStatusApi?.refreshTitle()
    titlebarStatusApi?.refreshStatus()
    bindEvents()  // 🔧 关键：无论存储是否成功，都要绑定事件
    initContextMenuListener()  // 初始化右键菜单监听
    try { logInfo('打点:事件绑定完成') } catch {}
    await revealMainWindowOnce()
    // 性能标记：窗口 reveal 完成（阶段A 结束；此后才允许 chunk 加载/写盘，NFR-1）
    performance.mark('flymd-window-reveal')

    // 阶段B（reveal 后）：libraryPrivate 桥接 / 库作用域缓存 / 扩展面板宿主 /
    // 便携备份 / 布局恢复。保持在主链上 await（不进 ric）：库作用域缓存是紧随其后的
    // openFile2 与最近文件恢复（getRecent → getLibraryScope）的读取前提，
    // 延迟到空闲期会与主链读取竞争，导致按库读取落空（FR-1）。
    try {
      // libraryPrivate 动态 import（原 initStore 内联，唯一消费方是 reveal 后流程）：
      // PR-7 注册 store getter + 挂 library changed 桥接,触发 PR-4 一次性迁移。
      // 必须先于 refreshLibraryScopeCache：首次 setLibraryScopeCache 会派发
      // library:changed，桥接未挂载则本次迁移不会被触发
      try {
        const { setStoreForMigration, installLibraryChangedBridge } = await import('./core/libraryPrivate')
        setStoreForMigration(() => store as any)
        installLibraryChangedBridge()
      } catch (e) { try { console.warn('[init] library private bridge failed', e) } catch {} }
      // 库私有配置作用域缓存：必须在任何按库读写之前就绪
      try { await refreshLibraryScopeCache() } catch {}
      let layout: OutlineLayout = outlineLayout
      let side: LibrarySide = librarySide
      let docked: boolean = libraryDocked
      await Promise.all([
        // 初始化扩展管理面板宿主（依赖 store 等全局状态；host 赋值，无视觉副作用）
        (async () => {
          try {
            // 动态加载核心扩展常量/函数，避免在启动包中静态引入 runtime 依赖。
            const { CORE_AI_EXTENSION_ID, markCoreExtensionBlocked } = await import('./extensions/coreExtensions')
            await initExtensionsPanel({
              getStore: () => store,
              pluginNotice,
              showError,
              confirmNative: (message: string, title?: string) => confirmNative(message, title),
              openUploaderDialog,
              openWebdavSyncDialog,
              getWebdavSyncConfig,
              getOfficePreviewConfig: async () => {
                try {
                  const m = await import('./extensions/officePreview')
                  return { enabled: m.isOfficePreviewEnabled() }
                } catch { return { enabled: false } }
              },
              setOfficePreviewEnabled: async (enabled: boolean) => {
                try {
                  const m = await import('./extensions/officePreview')
                  await m.setOfficePreviewEnabled(enabled)
                } catch (e) { console.warn('切换 Word 预览状态失败', e) }
              },
              openInBrowser,
              // 插件运行时延迟初始化：通过 Proxy 把实际调用转发到初始化后的 pluginRuntime。
              installPluginFromGit: (ref, opt) => pluginRuntimeProxy.installPluginFromGit(ref, opt),
              installPluginFromLocal: (path, opt) => pluginRuntimeProxy.installPluginFromLocal(path, opt),
              activatePlugin: (p) => pluginRuntimeProxy.activatePlugin(p),
              deactivatePlugin: (id) => pluginRuntimeProxy.deactivatePlugin(id),
              getActivePluginModule: (id: string) => pluginRuntimeProxy.pluginHost.getActivePluginModule(id),
              coreAiExtensionId: CORE_AI_EXTENSION_ID,
              markCoreExtensionBlocked: (id: string) => markCoreExtensionBlocked(store, id),
              removePluginDir: (dir: string) => pluginRuntimeProxy.removePluginDir(dir),
              openPluginSettings: (p) => pluginRuntimeProxy.openPluginSettings(p),
            })
          } catch {}
        })(),
        // 便携模式备份自动导入（reveal 后执行，不阻塞首帧）
        (async () => { try { await maybeAutoImportPortableBackup() } catch {} })(),
        // 布局项读取（应用放到并行组完成后串行执行）
        (async () => {
          const [l, s, d] = await Promise.all([
            getOutlineLayout().catch(() => outlineLayout),
            getLibrarySide().catch(() => librarySide),
            getLibraryDocked().catch(() => libraryDocked),
          ])
          layout = l
          side = s
          docked = d
        })(),
      ])
      // 布局串行应用（并行组完成后）；写盘项（syncOutlineDockFromStore 的补齐写）最后
      try { await setOutlineLayout(layout, false) } catch {}
      try { await setLibrarySide(side, false) } catch {}
      try { await setLibraryDocked(docked, false) } catch {}
      try { await syncOutlineDockFromStore() } catch {}
    } catch {}
    // 性能标记：阶段B 完成
    performance.mark('flymd-phase-b-done')

    // 待打开路径：get_pending_open_path 为消费(take)语义（Rust 侧 slot.take()），
    // 单次调用并缓存；下方兜底分支直接复用缓存值（二次调用恒为 null，重复 IPC 无意义）
    let handledStartupOpenPath = false
    let startupPendingOpenPath: string | null = null
    try {
      startupPendingOpenPath = await invoke<string | null>('get_pending_open_path')
      if (startupPendingOpenPath && typeof startupPendingOpenPath === 'string') {
        handledStartupOpenPath = true
        await openFile2(startupPendingOpenPath)
      }
    } catch {}

    // 性能标记：首次渲染完成
    performance.mark('flymd-first-render')
    deferredStartupApi!.schedule()
    // 在线公告（官网 announcements.json）：非紧急 UI，延后 1.5s 发起，
    // 让出启动尾段的主线程与网络（P3-5）；失败静默
    try {
      setTimeout(() => {
        void import('./core/onlineAnnouncements')
          .then(({ initOnlineAnnouncements }) => initOnlineAnnouncements())
          .catch(() => {})
      }, 1500)
    } catch {}

    // 绑定扩展按钮（立即绑定，但延迟加载扩展）
    try { const btnExt = document.getElementById('btn-extensions'); if (btnExt) btnExt.addEventListener('click', () => { void panelShowExtensionsOverlay(true) }) } catch {}

    // 延迟初始化扩展系统和 WebDAV（使用 requestIdleCallback）
    const ric: any = (window as any).requestIdleCallback || ((cb: any) => setTimeout(cb, 100))
      ric(async () => {
        try {
          // 动态加载扩展运行时宿主，避免把 extensions/runtime.ts 及其依赖压入启动包。
          const [runtimeMod, pluginRuntimeHostMod, coreExtensionsMod] = await timedStep('扩展运行时模块加载', () => Promise.all([
            import('./extensions/runtime'),
            import('./extensions/pluginRuntimeHost'),
            import('./extensions/coreExtensions'),
          ]))
          // 扩展：初始化目录并激活已启用扩展（此时 Store 已就绪）
          await runtimeMod.ensurePluginsDir()
          // js-yaml 依赖方,在使用点动态加载,避免进入入口静态闭包(NFR-2)
          // 加载失败不拖垮整个扩展初始化:降级为抛错桩,插件调用 yamlLoad 时得到明确错误
          let yamlLoad: (raw: string) => any
          try {
            yamlLoad = (await import('js-yaml')).load
          } catch (e) {
            console.error('[扩展] js-yaml 动态加载失败,yamlLoad 降级为抛错桩', e)
            yamlLoad = () => { throw new Error('js-yaml 加载失败,YAML 解析不可用') }
          }
          pluginRuntime = pluginRuntimeHostMod.initPluginRuntime({
            getStore: () => store,
            getEditor: () => editor,
            getPreviewRoot: () => preview,
            getCurrentFilePath: () => currentFilePath,
            getLibraryRoot: () => getLibraryRoot(),
            isPreviewMode: () => mode === 'preview',
            isWysiwyg: () => !!wysiwyg || !!wysiwygV2Active,
            renderPreview: () => { try { scheduleRenderPreview() } catch {} },
            scheduleWysiwygRender: () => { try { scheduleWysiwygRender() } catch {} },
            markDirtyAndRefresh: () => {
              try {
                dirty = true
                titlebarStatusApi?.refreshTitle()
                titlebarStatusApi?.refreshStatus()
              } catch {}
            },
            splitYamlFrontMatter: (raw: string) => splitYamlFrontMatter(raw),
            yamlLoad: (raw: string) => yamlLoad(raw),
            pluginNotice: (msg: string, level?: 'ok' | 'err', ms?: number) => pluginNotice(msg, level, ms),
            confirmNative: (message: string, title?: string) => confirmNative(message, title),
            exportCurrentDocToPdf: (target: string) => exportCurrentDocToPdf(target),
            openFileByPath: (path: string) => openFile2(path),
            createStickyNote: async (filePath: string) => {
              try {
                const fn = (window as any).flymdCreateStickyNote
                if (typeof fn !== 'function') {
                  throw new Error('当前环境不支持便签功能')
                }
                await fn(filePath)
              } catch (e) {
                console.error('createStickyNote 失败', e)
                throw e
              }
            },
            openUploaderSettings: () => { void openUploaderDialog() },
            openWebdavSettings: () => { void openWebdavSyncDialog() },
            getWebdavConfigSnapshot: async () => {
              try { return await getWebdavSyncConfig() } catch { return null }
            },
            wysiwygV2ApplyLink: wysiwygV2ApplyLink,
          })
          // 初始化统一的"插件"菜单按钮
          initPluginsMenu()
          // 桌面端：语音转写（内置模块，入口收纳到“插件”菜单）
          try {
            const { initSpeechTranscribeFeature } = await import('./extensions/speechTranscribe')
            initSpeechTranscribeFeature({
              getStore: () => store,
              insertAtCursor: (text: string) => { try { editorInsertApi?.insertAtCursor(text) } catch {} },
              pluginNotice: (msg: string, level?: 'ok' | 'err', ms?: number) => { try { pluginNotice(msg, level, ms) } catch {} },
              confirmNative: (message: string, title?: string) => confirmNative(message, title || '确认'),
            })
          } catch {}
          // 桌面端：自动语音笔记（流式 ASR：登录/余额/充值/实时听写）
          try {
            const { initAsrNoteFeature } = await import('./extensions/asrNote')
            initAsrNoteFeature({
              appVersion: APP_VERSION,
              getStore: () => store,
              getEditor: () => editor,
              isPreviewMode: () => mode === 'preview',
              isWysiwyg: () => !!wysiwyg || !!wysiwygV2Active,
              renderPreview: () => { void renderPreview() },
              scheduleWysiwygRender: () => { try { scheduleWysiwygRender() } catch {} },
              markDirtyAndRefresh: () => { try { dirty = true; titlebarStatusApi?.refreshTitle(); titlebarStatusApi?.refreshStatus() } catch {} },
              pluginNotice: (msg: string, level?: 'ok' | 'err', ms?: number) => { try { pluginNotice(msg, level, ms) } catch {} },
              openInBrowser: (url: string) => { try { void openInBrowser(url) } catch {} },
            })
          } catch {}
          // 桌面端：Word 文档预览（内置扩展：doc/docx → 临时 Markdown/PDF 副本预览）
          try {
            const { initOfficePreviewFeature } = await import('./extensions/officePreview')
            await initOfficePreviewFeature({
              getStore: () => store,
              pluginNotice: (msg: string, level?: 'ok' | 'err', ms?: number) => { try { pluginNotice(msg, level, ms) } catch {} },
              // 懒解析：模块顶层 pluginRuntimeProxy 解构拿到的是未初始化桩，必须现取
              getPluginHost: () => pluginRuntime?.pluginHost ?? null,
              refreshFileTree: async () => { if (fileTreeReady) await fileTree.refresh() },
              // 打开临时 md 副本：抑制 recent 推入（避免临时文件污染最近列表）
              // 并抑制临时库根同步（临时副本在系统缓存目录，绝不能把库切过去）
              openMarkdownPreviewTab: async (p: string) => {
                _suppressRecentPush = true
                _suppressTempLibrarySync = true
                try { await openFile2(p) } finally { _suppressRecentPush = false; _suppressTempLibrarySync = false }
              },
              // 复用现有 PDF 预览；临时 PDF 同样不进 recent
              showPdfPreview: async (p: string) => { await showPdfPreview(p, { updateRecent: false }) },
            })
          } catch (e) { console.warn('[Extensions] Word 预览初始化失败:', e) }
          await nextIdle()
          try {
            await timedStep('激活全部已启用插件', () => pluginRuntime!.loadAndActivateEnabledPlugins())
          } finally {
            // perf 批次 I：插件就绪状态暴露给 UI（竞态窗口内触发插件命令会排队等待）
            try { (window as any).flymdPluginsReady = true } catch {}
            performance.mark('flymd-plugins-ready')
          }
          // 插件可能注册了额外后缀（ASP），刷新文件树以应用过滤与图标规则
          await nextIdle()
          try { if (fileTreeReady) await timedStep('插件后缀生效后刷新文件树', () => fileTree.refresh()) } catch {}
          // 启动早期被防护门跳过的 Office 文档：此时 ASP 规则已就绪，补打开
          // （扩展被停用时给出明确提示，不再重试，避免二进制落入文本渲染管线）
          try {
            if (_pendingOfficeOpenRetry) {
              const p = _pendingOfficeOpenRetry
              _pendingOfficeOpenRetry = null
              const ext2 = String(p.split(/\./).pop() || '').toLowerCase()
              const hasRule = !!(pluginRuntime?.pluginHost?.getAdditionalSuffixRule?.(ext2))
              if (hasRule) {
                await openFile2(p)
              } else {
                logWarn('Office 文档待打开被放弃（Word 预览扩展未启用）', { path: p })
                try { pluginNotice(t('officePreview.needEnable'), 'err', 4200) } catch {}
              }
            }
          } catch (e) { console.warn('Office 待打开补发失败:', e) }
          await nextIdle()
          if (networkAllowed('onlineAI')) await timedStep('核心扩展启动后检查', () => coreExtensionsMod.ensureCoreExtensionsAfterStartup(
            store,
            APP_VERSION,
            (p) => pluginRuntime!.activatePlugin(p),
            async () => confirmNative(
              '是否安装 AI 助手扩展？它会从 GitHub 下载并启用，用于提供 AI 写作能力。选择“取消”将不再询问。',
              '安装 AI 助手',
            ),
          ))
          // 启动后后台检查一次扩展更新（仅提示，不自动更新）
          //
          // perf 批次 I：这一步**必须脱离启动关键路径**。真机实测该检查会拉取
          // raw.githubusercontent.com 上的 manifest，单次耗时 47,728ms；它原本被
          // await 在启动链上，把"应用就绪"从秒级拖到分钟级。
          // 它本来就是后台提示型任务（失败只提示、不影响任何已装插件的使用），
          // 因此改为不再 await ——检查自行在后台完成，结果仍以通知呈现。
          await nextIdle()
          if (networkAllowed('pluginUpdates')) void timedStep('扩展更新检查', () => pluginRuntime!.checkPluginUpdatesOnStartup()).catch((e) => {
            try { console.warn('[Extensions] 扩展更新检查失败:', e) } catch {}
          })
        } catch (e) {
          console.warn('[Extensions] 延迟初始化失败:', e)
        }
      })
    // WebDAV 初始化错开启动关键期（800ms 后再等空闲），避免与扩展激活争夺主线程
    setTimeout(() => ric(async () => {
      try {
        // 将 WebDAV 插件 API 暴露给插件宿主
        try {
          const anyWin = window as any
          const pluginCallbacks: Array<(reason: any) => void> =
            (anyWin.__webdavPluginCallbacks =
              anyWin.__webdavPluginCallbacks || [])
          anyWin.__webdavPluginApi = {
            getConfig: async () => {
              try {
                return await getWebdavSyncConfig()
              } catch {
                return null
              }
            },
            registerExtraPaths: async (input: any) => {
              try {
                if (!input) return
                let owner = 'legacy'
                let paths: any = input
                if (
                  input &&
                  typeof input === 'object' &&
                  !Array.isArray(input) &&
                  Object.prototype.hasOwnProperty.call(input, 'paths')
                ) {
                  owner = String((input as any).owner || '').trim() || 'unknown'
                  paths = (input as any).paths
                }
                if (!paths) paths = []
                if (!Array.isArray(paths)) paths = [paths]
                // 直接交给 WebDAV 扩展内部处理
                try {
                  const mod: any = await import('./extensions/webdavSync')
                  if (typeof mod.setExtraSyncPaths === 'function') {
                    mod.setExtraSyncPaths(owner, paths)
                  } else if (typeof mod.registerExtraSyncPaths === 'function') {
                    mod.registerExtraSyncPaths(paths)
                  }
                } catch {}
              } catch {}
            },
            onSyncComplete: (cb: (reason: any) => void) => {
              try {
                if (typeof cb !== 'function') return
                pluginCallbacks.push(cb)
              } catch {}
            },
          }
          // 把 WebDAV 同步完成统一汇总：刷新库树 + 通知插件
          // （门面是懒加载，注册动作需 await 后再 init，避免初始化时序竞态）
          await setOnSyncComplete(async () => {
            try {
              await refreshLibraryUiAndTree(true)
            } catch (e) {
              console.warn('[WebDAV] 刷新库失败:', e)
            }
            try {
              const list: Array<(r: any) => void> =
                (window as any).__webdavPluginCallbacks || []
              for (const fn of list) {
                try {
                  fn('manual')
                } catch {}
              }
            } catch {}
          })
        } catch {}
        await setSyncBlockReasonProvider(() => {
          if (!networkAllowed()) return '已启用离线模式'
          return isTemporaryLibraryActive() ? '临时库不参与 WebDAV 同步' : null
        })
        await timedStep('WebDAV初始化', () => initWebdavSync())
      } catch (e) {
        console.warn('[WebDAV] 延迟初始化失败:', e)
      }
    }), 800)
    // 启动后后台预热扩展管理面板：提前完成市场索引加载与 UI 构建
    // （再错开一些，等扩展激活/WebDAV 初始化完成后再跑；
    // 无有效市场缓存时 prewarm 内部直接跳过，不在启动关键期触发网络请求）
    setTimeout(() => ric(async () => {
      try {
        if (networkAllowed()) await timedStep('扩展面板预热', () => panelPrewarmExtensionsPanel())
      } catch (e) {
        console.warn('[ExtensionsPanel] 延迟预热失败:', e)
      }
    }), 2000)
    // 开启 DevTools 快捷键（生产/开发环境均可）
    try {
      document.addEventListener('keydown', (e: KeyboardEvent) => {
        const isF12 = e.key === 'F12'
        const isCtrlShiftI = (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'i'
        if (isF12 || isCtrlShiftI) { e.preventDefault(); try { (getCurrentWebview() as any).openDevtools() } catch {} }
      })
    } catch {}
    // 便签模式进入：启动参数检测已前置到 reveal 前（窗口几何组依赖其结果），
    // 此处仅按原时序延迟进入便签模式，确保 UI 初始化完成
    if (isStickyNoteStartup && stickyNoteStartupPath) {
      const stickyFilePath = stickyNoteStartupPath
      setTimeout(async () => {
        try { await enterStickyNoteMode(stickyFilePath) } catch (e) {
          console.error('[便签模式] 进入便签模式失败:', e)
        }
      }, 300)
    }

    // 窗口几何恢复（restoreWindowStateBeforeSticky / ensureMinWindowSize / focusMode /
    // centerWindow）已前置到 reveal 前的阶段A 并行组（NFR-1：禁止后移至 show 之后）

    // 兜底：主动询问后端是否有"默认程序/打开方式"传入的待打开路径
    if (!handledStartupOpenPath) {
      try {
        // 优先复用启动时单次调用的缓存值；缓存为空（take 后槽位为空恒返回 null，
        // 安全）时补捞一次——覆盖 reveal 后 OS 晚投递/第二实例晚到的待打开路径（外审 T1-R1）
        let path = startupPendingOpenPath
        if (!path) {
          try { path = await invoke<string | null>('get_pending_open_path') } catch {}
        }
        if (path && typeof path === 'string') {
          handledStartupOpenPath = true
          await openFile2(path)
        } else {
          // macOS 兜底：通过后端命令读取启动参数，获取 Finder "打开方式"传入的文件
          // （get_cli_args 幂等，复用启动时缓存的 startupCliArgs，不再二次 IPC）
          try {
            const ua = navigator.userAgent || ''
            const isMac = /Macintosh|Mac OS X/i.test(ua)
            if (isMac) {
              const args = startupCliArgs
              const pick = (args || []).find((a) => {
                if (!a || typeof a !== 'string') return false
                const low = a.toLowerCase()
                if (low.startsWith('-psn_')) return false
                return /\.(md|markdown|txt|pdf)$/.test(low)
              })
              if (pick) { handledStartupOpenPath = true; await openFile2(pick) }
            }
          } catch {}
        }
      } catch {}
    }

    let needsStartupPreview = false
    // 启动自动打开记录的文件（以库自身配置文件为准）：
    // 有库以库内 config.json 的 recent + currentFile 为准，无库回落全局最近列表；
    // 无有效项则保持空白。仅主窗口执行，且必须让位于文件关联/命令行传入的
    // 待打开路径（handledStartupOpenPath）。
    // 顺序：先初始化标签系统（main 窗口 restoreSession=false，不做完整会话恢复——
    // 系统层会话不得主导打开集合）→ 把记录的文件全部打开为标签 → 抢救会话中的
    // 未保存草稿（系统层会话的唯一职责，见 restoreDirtyDraftsFromSession）→
    // 激活"当前文件"（currentFile 校验失败回落首个 recent）。
    // 这消除了旧版"启动打开 recent 与 setTimeout(500) 会话恢复相互竞争、
    // 旧空白会话覆盖刚打开的 recent 文件"的时序 bug。
    if (!handledStartupOpenPath) {
      try {
        const isPrimary = (() => { try { return getCurrentWindow().label === 'main' } catch { return true } })()
        if (isPrimary) {
          let tabsMod: any = null
          try {
            tabsMod = await import('./tabs/integration')
            await timedStep('标签系统初始化', () => tabsMod.initTabSystem({ restoreSession: false }))
          } catch {}
          const drafts = tabsMod?.readSessionRawWithMigration()
          const { paths, active } = await timedStep('挑选启动打开文件集', () => pickRecentSetToOpen())
          if (paths.length) {
            await timedStep('批量打开最近文件为标签', () => openRecentSetAsTabs(paths, active, true))
            needsStartupPreview = true
          }
          try { if (tabsMod) await timedStep('抢救会话未保存草稿', () => tabsMod.restoreDirtyDraftsFromSession(drafts)) } catch {}
          if (active) {
            try { if (tabsMod) await tabsMod.activateTabByPathIfOpen(active) } catch {}
          }
          // 启动现场最终高亮：批量打开、草稿抢救（openFile 会发 tab-switched）、
          // 最终激活（目标已激活时 activateTabByPathIfOpen 不发事件）期间的
          // 文件树高亮同步均为异步事件驱动，相互时序不可控；
          // 统一在全部完成之后，以最终激活文档为准收尾一次
          // （revealAndSelect 的序号护栏保证本次为最终态，不被旧调用覆盖）
          try { await (window as any).flymdRevealInFileTree?.(currentFilePath || null) } catch {}
        }
      } catch (e) {
        console.warn('启动自动打开最近文件失败:', e)
      }
    }

    performance.mark('flymd-session-restored')
    // 草稿和活动标签确定后再选引擎。默认源码优先，便签、PDF 和 Office 各自接管视图。
    let enableOnIdle = false
    try {
      const autoEdit = localStorage.getItem('flymd:wysiwyg:default') === 'true'
        && localStorage.getItem('flymd:sourcemode:default') !== 'true'
        && !stickyNoteMode && !stickyNoteStartupPath && !wysiwyg && !isOfficePreviewTabActive()
        && !/\.pdf$/i.test(currentFilePath || '')
      if (autoEdit && !(handledStartupOpenPath && (mode as Mode) === 'edit')) {
        const cm6Size = cm6TargetSize()
        if (cm6Size) {
          cancelReadingPreview()
          await timedStep('默认启用流畅编辑模式', () => setWysiwygEnabled(true, { cm6Size }))
        } else {
          enableOnIdle = true
        }
      }
    } catch (e) {
      console.error('[WYSIWYG] 检查默认所见模式设置失败:', e)
    }
    if ((needsStartupPreview || _renderPreviewTimer !== null) && (mode as Mode) === 'preview' && !wysiwyg) {
      cancelReadingPreview()
      await renderPreview()
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      performance.mark('flymd-document-visible')
      performance.mark('flymd-interactive')
    }))
    // 尝试加载最近文件（可能失败）
    try {
      if (!currentFilePath) void renderRecentPanel(false)
    } catch (e) {
      console.warn('最近文件面板加载失败:', e)
    }

    setTimeout(() => {
      try { if (_cm6Host) _cm6Host.focus(); else editor.focus() } catch {}
      performance.mark('flymd-editor-ready')
      logInfo('打点:可输入')
    }, 0)
    // 可交互后预热常用动态模块（不阻塞首屏）
    try {
      const ric: any = (window as any).requestIdleCallback || ((cb: any) => setTimeout(cb, 200))
      ric(async () => {
        try {
          const modules: Promise<unknown>[] = [
            import('markdown-it'),
            import('dompurify'),
            import('highlight.js/lib/core'),
          ]
          if (!_cm6Host && autoWysiwygBlockedBySize().blocked) {
            modules.push(import('./modes/cm6ModeHost'), import('./modes/cm6LivePreview'))
          }
          await Promise.allSettled(modules)
          performance.mark('flymd-preload-ready')
        } catch {}
      })
    } catch {}
    // 性能标记：应用就绪
    performance.mark('flymd-app-ready')

    // 计算并输出启动性能
    try {
      const appStart = performance.getEntriesByName('flymd-app-start')[0]?.startTime || 0
      const domReady = performance.getEntriesByName('flymd-dom-ready')[0]?.startTime || 0
      const firstRender = performance.getEntriesByName('flymd-first-render')[0]?.startTime || 0
      const appReady = performance.getEntriesByName('flymd-app-ready')[0]?.startTime || 0
      if (DEBUG_RENDER) {
        console.log('[启动性能]', {
          'DOM就绪': `${(domReady - appStart).toFixed(0)}ms`,
          '首次渲染': `${(firstRender - appStart).toFixed(0)}ms`,
          '应用就绪': `${(appReady - appStart).toFixed(0)}ms`,
          '总耗时': `${(appReady - appStart).toFixed(0)}ms`
        })
      }
    } catch {}

    void logInfo('flyMD (飞速MarkDown) 应用初始化完成')

    if (enableOnIdle && !wysiwyg) {
      const shouldCommit = currentEditorGuard()
      const ricW: any = (window as any).requestIdleCallback || ((cb: any) => setTimeout(cb, 800))
      ricW(async () => {
        try {
          await timedStep('默认启用所见模式', () => setWysiwygEnabled(true, { shouldCommit }))
        } catch (e) {
          console.error('[WYSIWYG] 默认启用所见模式失败:', e)
        }
      }, { timeout: 1500 })
    }

    performance.mark('flymd-background-scheduled')
    // 延迟更新检查到空闲时间（原本是 5 秒后）
    const ricUpdate: any = (window as any).requestIdleCallback || ((cb: any) => setTimeout(cb, 5000))
    ricUpdate(() => {
      try {
        checkUpdateSilentOnceAfterStartup()
      } catch (e) {
        console.warn('[Update] 延迟检查失败:', e)
      }
    })
  } catch (error) {
    console.error('应用启动失败:', error)
    showError('应用启动失败', error)

    // 🔧 即使启动失败，也尝试绑定基本事件
    try {
      if (_bindEventsDone) {
        console.log('基础事件此前已绑定，跳过重复绑定')
      } else {
        bindEvents()
        console.log('已降级绑定基本事件')
      }
    } catch (e) {
      console.error('事件绑定也失败了:', e)
    }
  }
})()

// 获取用户图片目录：优先使用 Tauri API，失败则基于 homeDir 猜测 Pictures
// 获取用户图片目录：优先使用 Tauri API，失败则基于 homeDir 猜测 Pictures
async function getUserPicturesDir(): Promise<string | null> {
  try {
    const mod: any = await import('@tauri-apps/api/path')
    if (mod && typeof mod.pictureDir === 'function') {
      const p = await mod.pictureDir()
      if (p && typeof p === 'string') return p.replace(/[\\/]+$/, '')
    }
    if (mod && typeof mod.homeDir === 'function') {
      const h = await mod.homeDir()
      if (h && typeof h === 'string') {
        const base = h.replace(/[\\/]+$/, '')
        const sep = base.includes('\\') ? '\\' : '/'
        return base + sep + 'Pictures'
      }
    }
  } catch {}
  return null
}

// 注：旧的 startAsyncUploadFromFile / startAsyncUploadFromBlob 兼容入口（委托给
// _imageUploader）已随占位上传支持移除；调用方统一直接走 _imageUploader.*。

// ========== 扩展/插件：运行时与 UI ==========

// 插件运行时宿主：延迟到 requestIdleCallback 中初始化，避免把 extensions/runtime.ts
// 及其依赖（pluginHost、market 等）压入启动包。见 initApp() 中的延迟初始化块。

// 注意：不要从 pluginRuntimeProxy 顶层解构具体句柄——模块求值时运行时未初始化，
// 解构拿到的是永久桩函数。所有使用必须写成 pluginRuntimeProxy.xxx 调用时懒解析。

// 懒取插件右键菜单项：运行时未初始化时 Proxy 会返回桩函数，这里防御为非数组即返回空表
const getPluginCtxItemsSafe = (): PluginContextMenuItem[] => {
  try {
    const items = pluginRuntimeProxy.pluginContextMenuItems
    return Array.isArray(items) ? items : []
  } catch {
    return []
  }
}

// ASP：提供给文件树使用的“额外后缀展示配置”查询入口（避免在 fileTree.ts 中直接依赖插件运行时）
try {
  ;(window as any).__flymdGetAdditionalSuffixMeta = () => {
    try {
      // 懒解析：模块顶层解构的 pluginHost 是未初始化桩，必须经 proxy 现取
      return (pluginRuntimeProxy.pluginHost as any)?.getAdditionalSuffixFileTreeMeta?.() || {}
    } catch {
      return {}
    }
  }
} catch {}
// 若文件树已初始化，则刷新一次以应用新的后缀规则（例如 .zhixu）
try { if (fileTreeReady) { void fileTree.refresh() } } catch {}

// 插件菜单管理：提供“右键菜单 / 下拉菜单”可见性开关的宿主依赖
const pluginMenuManagerHost: PluginMenuManagerHost = {
  getInstalledPlugins: () => pluginRuntimeProxy.getInstalledPlugins(),
  getPluginContextMenuItems: () => getPluginCtxItemsSafe(),
  getDropdownPlugins: () => {
    try {
      return getPluginsMenuItemsSnapshot()
    } catch {
      return []
    }
  },
}

// 将“菜单管理”入口挂接到“插件”下拉菜单的第一项
setPluginsMenuManagerOpener(() => {
  void openPluginMenuManager(pluginMenuManagerHost)
})

// 命令面板：聚合“扩展菜单 + 右键菜单”入口（不收录依赖 targetElement 的项）
setCommandPaletteProvider(async () => {
  try {
    const { buildCommandPaletteCommands } = await import('./core/commandPalette')
    return await buildCommandPaletteCommands({
      getDropdownItems: () => {
        try { return getPluginDropdownItems() || [] } catch { return [] }
      },
      getPluginContextMenuItems: () => {
        try { return getPluginCtxItemsSafe() } catch { return [] }
      },
      buildBuiltinContextMenuItems: (ctx) => buildBuiltinContextMenuItems(ctx),
      getContextMenuContext: () => buildContextMenuContextForPalette(getContextMenuDeps()),
    })
  } catch {
    return []
  }
})

// 注：这里曾是给第三方脚本兜底的 showExtensionsOverlay 空实现，但它从未挂到 window 上，
// 实际无任何调用方，故删除；真正的实现仍在 extensionsPanel 的同名导出。

// 将所见模式开关暴露到全局，便于在 WYSIWYG V2 覆盖层中通过双击切换至源码模式
try { (window as any).flymdSetWysiwygEnabled = async (enable: boolean) => { try { await setWysiwygEnabled(enable) } catch (e) { console.error('flymdSetWysiwygEnabled 调用失败', e) } } } catch {}
// 公开设置插件市场地址的 helper，便于远端/本地切换索引
try {
  (window as any).flymdSetPluginMarketUrl = async (url: string | null) => {
    try {
      if (!store) return false
      const key = 'pluginMarket:url'
      if (url && /^https?:\/\//i.test(url)) { await store.set(key, url) } else { await store.set(key, null as any) }
      await store.set('pluginMarket:cache', null as any)
      await store.save()
      console.log('[Extensions] Plugin market URL set to:', url)
      return true
    } catch (e) { console.error('flymdSetPluginMarketUrl 失败', e); return false }
  }
} catch {}

// ============================================================
// 打开文件外部变更监听 — 装配
// ============================================================

let extWatcherInstance: ReturnType<typeof createOpenFileWatcher> | null = null
let extWatcherIntegration: ReturnType<typeof attachExternalChangeWatcher> | null = null

/** 文件监听偏好默认值(首次安装 / store 缺失 / load 失败时兜底) */
const DEFAULT_FILE_WATCH_PREFS: FileWatchPrefs = {
  enabled: true,
  autoReloadClean: true,
  debugLog: false,
}

/**
 * 偏好内存 cache。
 * Tauri Store v2 的 `get<T>()` 是 async,但 watcher 集成层在
 * handleExternalChange 入口需要**同步**读取偏好,故采用 cache 模式:
 *  - 启动时(loadFileWatchPrefsFromStore)一次性从 store 加载到 cache
 *  - 后续 getFileWatchPrefs 同步读 cache
 *  - setFileWatchPrefs 同步更新 cache + 异步落盘
 * 这样保证"watcher 已挂载后,所有读路径都用最新值"。
 */
let fileWatchPrefsCache: FileWatchPrefs = { ...DEFAULT_FILE_WATCH_PREFS }

/** 从 store 加载偏好到 cache(仅在 init 阶段调一次) */
async function loadFileWatchPrefsFromStore(): Promise<void> {
  if (!store) return
  try {
    const raw = await store.get('externalFileWatch' as any) as Partial<FileWatchPrefs> | undefined
    fileWatchPrefsCache = {
      enabled: raw?.enabled ?? DEFAULT_FILE_WATCH_PREFS.enabled,
      autoReloadClean: raw?.autoReloadClean ?? DEFAULT_FILE_WATCH_PREFS.autoReloadClean,
      debugLog: raw?.debugLog ?? DEFAULT_FILE_WATCH_PREFS.debugLog,
    }
  } catch (e) {
    console.warn('[fileWatchPrefs] load failed, using defaults', e)
    fileWatchPrefsCache = { ...DEFAULT_FILE_WATCH_PREFS }
  }
}

/** 同步读(每次 handleExternalChange 入口会调) */
function getFileWatchPrefs(): FileWatchPrefs {
  return { ...fileWatchPrefsCache }
}

/** 写回:同步更新 cache + 异步落盘 store */
async function setFileWatchPrefs(p: FileWatchPrefs): Promise<boolean> {
  // 先同步更新 cache,保证事件路径立即生效
  fileWatchPrefsCache = { ...p }
  if (!store) return true
  try {
    await store.set('externalFileWatch' as any, p)
    await store.save()
    return true
  } catch (e) {
    console.error('[fileWatchPrefs] save failed', e)
    return false
  }
}

/**
 * 打开偏好模态:用户保存后写回 store,若总开关翻转则同步刷新 watcher 句柄。
 */
async function openFileWatchPrefsDialog(): Promise<void> {
  const before = getFileWatchPrefs()
  const result = await showFileWatchPrefsDialog(before)
  if (!result) return
  const ok = await setFileWatchPrefs(result)
  if (!ok) {
    try { NotificationManager.show('plugin-error', t('filewatch.prefs.saveFailed') || '偏好保存失败,请重试', 3000) } catch {}
    return
  }
  // 总开关变化:立即让 watcher 释放/重建句柄(#7 PR-1.1 已支持)
  if (result.enabled !== before.enabled && extWatcherIntegration) {
    extWatcherIntegration.setEnabled(result.enabled)
  }
  // 把"打开偏好"事件暴露出去,便于诊断/测试
  try { window.dispatchEvent(new CustomEvent('flymd-filewatch-prefs-updated', { detail: result })) } catch {}
}

/**
 * 把外部内容(已读到的 content)写回 editor 并完成所有副作用。
 *
 * 用于:
 *  - reloadCurrentFileFromDisk:读盘成功后调本函数
 *  - applyMergedContent(diff 视图产出的合并结果):跳过读盘,直接写回
 *
 * 关键时序(避免 renderPreview 被并发打断):
 *   1) ed.value = content 同步覆盖
 *   2) 不派发 input 事件(避免触发 setupDirtySync 把 dirty 设回 true)
 *   3) restore scroll/selection
 *   4) 设 __flymdExternalReloadInProgress = true(让 wysiwyg onChange 进入"程序性更新"模式)
 *   5) 根据模式重渲染(wysiwyg / preview / edit)
 *   6) await 两帧(等 wysiwyg 同步 + 异步 onChange 全部进守卫窗口)
 *   7) **守卫仍开启时** dirty = false + titlebarStatusApi?.refreshTitle() / titlebarStatusApi?.refreshStatus()(防 wysiwyg 异步 onChange 覆盖)
 *   8) 清守卫
 *   9) 派发 flymd-file-reloaded
 *
 * 注:不读盘版本(merge 场景)不需要 markSelfWrite — 合并结果未写盘,后续由用户主动 saveFile()
 *   走 beginSelfWrite/finishSelfWrite 抑制窗口。reload 路径由 watcher 内部按"非用户主动写"处理。
 */
async function applyExternalContentToEditor(content: string): Promise<void> {
  if (!currentFilePath) return
  const ed = document.getElementById('editor') as HTMLTextAreaElement | null
  if (!ed) return
  // perf 批次 H：磁盘内容与编辑器完全一致时（外部监视器的启动期首次比对、
  // 自身写盘后迟到的事件），整个重载+预览重渲（大文档实测 ~20s 双渲染）纯属
  // 浪费——跳过写入与渲染，仅复位 dirty/标题并同步标签簿记。
  // 注意：所见模式下 ed.value 是最后一次序列化结果，磁盘一致即无外部变更，
  // PM 文档无需重建。
  if (ed.value === content) {
    try { dirty = false } catch {}
    try { titlebarStatusApi?.refreshTitle() } catch {}
    try { window.dispatchEvent(new CustomEvent('flymd-file-reloaded')) } catch {}
    try { logDebug('[applyExternalContent] 内容与编辑器一致，跳过重载与渲染', { path: currentFilePath, length: content.length }) } catch {}
    return
  }
  const prevStart = ed.selectionStart
  const prevEnd = ed.selectionEnd
  const prevScroll = ed.scrollTop
  const logFile = (msg: string, extra?: any) => {
    try { logDebug(`[applyExternalContent] ${msg}`, { path: currentFilePath, ...(extra || {}) }) } catch {}
  }
  logFile('start', { mode, wysiwyg, length: content.length })

  ed.value = content
  // 不派发 input 事件。main.ts 顶部 editor 'input' 监听无任何守卫直接设 dirty=true,
  // pauseDirtySync 只能屏蔽 setupDirtySync/integration.ts,屏蔽不了它。
  // preview 同步走 renderPreview,wysiwyg 同步走 scheduleWysiwygRender,均不依赖 input 事件。
  // 恢复光标/滚动(防止被 input handler 覆盖)
  try { ed.selectionStart = prevStart; ed.selectionEnd = prevEnd; ed.scrollTop = prevScroll } catch {}
  // dirty = false / refreshTitle / refreshStatus 不在这里设 — 下移到 finally 内、
  // 守卫仍开启的窗口,避免 wysiwyg Milkdown 异步 onChange 在 await 两帧后到达把 dirty=false 覆盖回 true

  // 通知 wysiwyg onChange 回调进入"程序性更新"模式:期间跳过设 dirty,
  // 避免 scheduleWysiwygRender 触发的 Milkdown onChange 把我们刚设的 dirty=false 覆盖
  try { (window as any).__flymdExternalReloadInProgress = true } catch {}
  try {
    // 强制重渲染(适配 preview / edit / wysiwyg 三种模式)
    if (wysiwyg) {
      // 关键:同步更新 currentFrontMatter,否则 wysiwyg onChange 会用旧 front matter 拼回 textarea,
      // 静默丢失外部对 YAML 头部的修改
      try {
        const fmSplit = splitYamlFrontMatter(content)
        currentFrontMatter = fmSplit.frontMatter
      } catch (e) { logFile('splitYamlFrontMatter failed', { err: String(e) }) }
      try { scheduleWysiwygRender() } catch (e) { logFile('scheduleWysiwygRender failed', { err: String(e) }) }
      // 等两帧:Milkdown onChange 可能晚于 scheduleWysiwygRender 调度,两帧后大概率已落地
      await new Promise((r) => requestAnimationFrame(() => r(null)))
      await new Promise((r) => requestAnimationFrame(() => r(null)))
    } else if (mode === 'preview') {
      try { await renderPreview() } catch (e) { logFile('renderPreview failed (preview mode)', { err: String(e) }) }
    }
    // edit 模式:textarea 可见,ed.value 已同步,无需重渲染
  } catch (e) {
    logFile('post-render error', { err: String(e) })
  } finally {
    // 在守卫仍开启的窗口内设 dirty:此时任何后续触发的 wysiwyg onChange 都会被守卫挡掉,
    // 不会把 dirty=false 覆盖回 true。即使上面渲染抛了异常,守卫也必须复位(否则全局卡死)。
    try { dirty = false } catch {}
    try { titlebarStatusApi?.refreshTitle() } catch (e) { logFile('refreshTitle failed (post-render)', { err: String(e) }) }
    try { titlebarStatusApi?.refreshStatus() } catch (e) { logFile('refreshStatus failed (post-render)', { err: String(e) }) }
    try { (window as any).__flymdExternalReloadInProgress = false } catch {}
  }
  logFile('done')
  try { titlebarStatusApi?.refreshTitle() } catch {}  // 再次刷新一次,确保 dirty=false 反映到标题
  // 通知 tab 系统:reloaded 后需要把 tab.content 同步到 ed.value、tab.dirty=false
  try { window.dispatchEvent(new CustomEvent('flymd-file-reloaded')) } catch {}
}

/**
 * 读盘 + 降级到 read_text_file_any 的统一函数(供 reload / readExternalForDiff 共用)。
 *
 * 行为:
 *  - 正常路径:readTextFileAnySafe 成功 → 返回内容
 *  - 命中 EACCES/EPERM/forbidden path:尝试 invoke('read_text_file_any') 再读一次
 *  - 仍失败:抛错(让 caller 自己处理 toast / 降级)
 *
 * 错误信息识别复用 main.ts 其它路径的同一套正则(保持一致)。
 */
// 判断错误是否为 Tauri fs 插件的路径权限限制（沙箱 scope 未覆盖该路径）。
// 这类错误可以退回到后端 *_any 命令（无 scope 限制）重试一次。
// 此前这段正则被复制在 5 处（读/写/reload/外部 diff），任何一处漏改都会
// 让对应路径的降级行为与其他处不一致。
function isForbiddenPathError(e: unknown): boolean {
  try {
    const msg = (e && (e as any).message || (e as any)?.toString?.()) ? String((e as any).message || (e as any).toString()) : ''
    return /forbidden\s*path/i.test(msg) || /not\s*allowed/i.test(msg) || /EACCES|EPERM|Access\s*Denied/i.test(msg)
  } catch {
    return false
  }
}

async function readTextFileWithFallback(path: string): Promise<string> {
  try {
    return await readTextFileAnySafe(path as any)
  } catch (e: any) {
    if (isForbiddenPathError(e) && typeof invoke === 'function') {
      return await invoke<string>('read_text_file_any', { path })
    }
    throw e
  }
}

/**
 * 从磁盘重新载入当前文件到 editor,保留光标/滚动位置。
 * 用于外部变更自动重载与冲突弹窗后的"重新加载"。
 *
 * 读盘 + fallback 后,把内容委托给 applyExternalContentToEditor 完成所有副作用。
 */
async function reloadCurrentFileFromDisk(): Promise<void> {
  if (!currentFilePath) return
  const ed = document.getElementById('editor') as HTMLTextAreaElement | null
  if (!ed) return
  const logFile = (msg: string, extra?: any) => {
    try { logDebug(`[reloadCurrentFile] ${msg}`, { path: currentFilePath, ...(extra || {}) }) } catch {}
  }
  logFile('start')

  let content: string
  try {
    content = await readTextFileWithFallback(currentFilePath)
  } catch (e: any) {
    try { NotificationManager.show('plugin-error', t('filewatch.reloadFailed') || '重新加载失败', 3000) } catch {}
    logFile('read failed', { err: String(e) })
    throw e
  }
  logFile('read ok', { length: content.length })

  await applyExternalContentToEditor(content)
}

function initExternalChangeWatcher(): void {
  if (extWatcherInstance) return
  // logger 注入受偏好"调试日志"开关控制;warn 始终出(避免静默失败)
  const fileWatchLogger = {
    debug: (msg: string, details?: unknown) => {
      try { if (getFileWatchPrefs().debugLog) logDebug(msg, details) } catch {}
    },
    warn: (msg: string, details?: unknown) => {
      try { logWarn(msg, details) } catch {}
    },
  }
  extWatcherInstance = createOpenFileWatcher({ logger: fileWatchLogger, stat: statFileAnySafe })
  extWatcherIntegration = attachExternalChangeWatcher({
    watcher: extWatcherInstance,
    isDirty: () => !!dirty,
    getCurrentFilePath: () => currentFilePath,
    isSkippablePath: (p: string) => /\.(pdf)$/i.test(String(p || '')),
    reloadCurrentFile: () => reloadCurrentFileFromDisk(),
    applyMergedContent: async (content: string) => {
      // 用户在 diff 视图产出的合并结果:写回 editor,不要 markSelfWrite。
      // 合并路径不写盘,若 markSelfWrite 会把盘上"旧外部"读成 snapshot,
      // 等用户 Ctrl+S 写盘后 watch 事件命中 → 重弹冲突 → 死循环。
      // 真正的"自写入抑制"由 saveFile() 的 beginSelfWrite/finishSelfWrite 窗口保障。
      await applyExternalContentToEditor(content)
    },
    readExternalForDiff: async (filePath: string) => {
      // 走和 reloadCurrentFileFromDisk 一样的 fallback 链;失败返回 null 让 dialog 走降级提示
      try {
        return await readTextFileWithFallback(filePath)
      } catch (e) {
        try { logDebug('[readExternalForDiff] failed', { path: filePath, err: String(e) }) } catch {}
        return null
      }
    },
    getLocalContent: () => {
      const ed = document.getElementById('editor') as HTMLTextAreaElement | null
      return ed ? ed.value : ''
    },
    notifyAutoReloaded: () => {
      try { NotificationManager.show('plugin-success', t('filewatch.autoReloaded'), 2200) } catch {}
    },
    notifyExternalChangedNoReload: () => {
      try { NotificationManager.show('plugin-success', t('filewatch.externalChangedNoReload'), 2500) } catch {}
    },
    notifyMissing: () => {
      try { NotificationManager.show('plugin-error', t('filewatch.missing'), 3000) } catch {}
    },
    askConflictChoice: (p: string) => showFileWatchConflictDialog(p),
    askDiffView: (_p: string, external: string, local: string) => showFileWatchDiffDialog(_p, external, local),
    notifyKept: () => {
      try { NotificationManager.show('plugin-success', t('filewatch.kept'), 1800) } catch {}
    },
    notifyReloadedAfterConflict: () => {
      try { NotificationManager.show('plugin-success', t('filewatch.reloadedAfterConflict'), 2200) } catch {}
    },
    notifyMerged: () => {
      try { NotificationManager.show('plugin-success', t('filewatch.merged') || '已应用合并结果', 2200) } catch {}
    },
    notifyDiffReadFailed: () => {
      try { NotificationManager.show('plugin-error', t('filewatch.reloadFailed') || '读取外部文件失败', 3000) } catch {}
    },
    enabled: () => getFileWatchPrefs().enabled,
    autoReloadCleanEnabled: () => getFileWatchPrefs().autoReloadClean,
  })
  // 暴露给 tabs/integration.ts 等其他模块
  try { (window as any).extWatcherIntegration = extWatcherIntegration } catch {}
  try { (window as any).flymdOpenFileWatchPrefs = openFileWatchPrefsDialog } catch {}
  // 调试用:在 DevTools Console 调 flymdOpenDiffTest('external text', 'local text') 手动打开 diff 视图
  // 用于排查"弹窗不显示"等问题,任何 throw 都会被 dialog 内部的 try/catch 捕获并写入 flymdLastDiffError
  try {
    ;(window as any).flymdOpenDiffTest = (external: string, local: string) => {
      return showFileWatchDiffDialog('debug.md', external, local)
    }
  } catch {}
  // 关键:从 store 加载偏好到 cache,保证后续同步读路径拿到最新值
  //   (Tauri Store v2 的 get 是 async,必须先 await 再让 watcher 处理事件)
  void loadFileWatchPrefsFromStore().catch((e) => {
    console.warn('[extWatcher] load prefs failed', e)
  })
}

try { initExternalChangeWatcher() } catch (e) { console.error('[extWatcher] init failed', e) }
