// 插件宿主：负责插件激活/停用与运行时上下文
// 从 main.ts 拆分，保持对外行为不变，避免 main.ts 继续膨胀

import {
  readTextFile,
  readFile,
  readDir,
  remove,
  writeFile,
  mkdir,
  writeTextFile,
  open as openFs,
  SeekMode,
  BaseDirectory,
  exists,
  stat,
} from '@tauri-apps/plugin-fs'
import { save, open } from '@tauri-apps/plugin-dialog'
import type { Store } from '@tauri-apps/plugin-store'
import { getLibraryScope } from '../core/libraryConfig'
import { readLibraryPrivate, writeLibraryPrivate } from '../core/libraryPrivate'
import { readTextFileAnySafe, writeTextFileAnySafe } from '../core/fsSafe'
import { credentialKey, readCredential, writeCredential } from '../core/secureStore'

// 插件配置中的敏感字段不落盘，实际值存系统钥匙串。
// 仅对已知内置插件的已知 key 做定向处理，避免把所有插件配置都当作凭据。
const PLUGIN_SECRET_CONFIG: Record<string, { key: string; fields: string[] }> = {
  'ai-assistant': { key: 'ai.config', fields: ['apiKey'] },
}

/** 读取插件配置时，把敏感字段替换为钥匙串中的真实值（不影响入参）。 */
async function hydratePluginConfig(pluginId: string, key: string, value: any): Promise<any> {
  const rule = PLUGIN_SECRET_CONFIG[pluginId]
  if (!rule || key !== rule.key || !value || typeof value !== 'object') return value
  const out = { ...value }
  for (const field of rule.fields) {
    const plain = typeof out[field] === 'string' ? out[field] : ''
    out[field] = await readCredential(credentialKey('plugin', pluginId + ':' + key, field), plain)
  }
  return out
}

/** 写入插件配置前，把敏感字段移到钥匙串，配置里只留空串。 */
async function stripPluginConfig(pluginId: string, key: string, value: any): Promise<any> {
  const rule = PLUGIN_SECRET_CONFIG[pluginId]
  if (!rule || key !== rule.key || !value || typeof value !== 'object') return value
  const out = { ...value }
  for (const field of rule.fields) {
    const v = typeof out[field] === 'string' ? out[field] : ''
    if (v) await writeCredential(credentialKey('plugin', pluginId + ':' + key, field), v)
    out[field] = ''
  }
  return out
}
import { ensurePdfjsWorker } from '../core/pdfWorker'
import { PLUGINS_DIR } from '../core/configBackup'
import { sanitizePluginId, sanitizePluginRelPath } from './pluginPath'
import { normalizeSha256Hex, sha256HexBytes } from '../core/sha256'

// ===== PR-5: 库作用域存储工厂 =====
// 抽离成独立函数便于单测(类比 createDocPositionStore 模式)。
// 返回 3 个方法:get(key)/set(key,value)/remove(key),分别对应
// <libRoot>/.flymd/local.json 中 prefs.<pluginId> 段的读写删。
export interface PluginScopedStorage {
  get: (key: string) => Promise<any>
  set: (key: string, value: any) => Promise<boolean>
  remove: (key: string) => Promise<boolean>
}

export function createPluginScopedStorage(pluginId: string): PluginScopedStorage {
  return {
    get: async (key: string) => {
      try {
        const scope = getLibraryScope()
        if (!scope.persisted || !scope.root) return null
        const priv = await readLibraryPrivate()
        const all = (priv && priv.prefs && (priv.prefs as any)[pluginId]) || null
        if (!all || typeof all !== 'object') return null
        return (all as any)[key] ?? null
      } catch {
        return null
      }
    },
    set: async (key: string, value: any) => {
      try {
        const scope = getLibraryScope()
        if (!scope.persisted || !scope.root) return false
        const priv = (await readLibraryPrivate()) || ({} as any)
        const currentPrefs: Record<string, any> = (priv && priv.prefs) || {}
        const all: Record<string, any> = { ...(currentPrefs[pluginId] || {}) }
        all[key] = value
        // 浅合并 prefs 段(libraryPrivate 内部做 docPos 深合并,prefs 走顶层 spread)
        await writeLibraryPrivate(
          { prefs: { ...currentPrefs, [pluginId]: all } } as any,
          { immediate: true },
        )
        return true
      } catch {
        return false
      }
    },
    remove: async (key: string) => {
      try {
        const scope = getLibraryScope()
        if (!scope.persisted || !scope.root) return false
        const priv = (await readLibraryPrivate()) || ({} as any)
        const currentPrefs: Record<string, any> = (priv && priv.prefs) || {}
        const all: Record<string, any> = { ...(currentPrefs[pluginId] || {}) }
        if (!(key in all)) return true  // 已不存在,no-op 成功
        delete all[key]
        await writeLibraryPrivate(
          { prefs: { ...currentPrefs, [pluginId]: all } } as any,
          { immediate: true },
        )
        return true
      } catch {
        return false
      }
    },
  }
}
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { appLocalDataDir } from '@tauri-apps/api/path'
import { getHttpClient } from './runtime'
import { networkAllowed } from '../core/networkPolicy'
import type { InstalledPlugin } from './runtime'

// ---- 插件 invoke 命令边界 ----
// 插件通过 ctx.invoke(cmd, args) 调用 Tauri 命令。原生 invoke 是 raw 暴露。
//
// 仅内置或经用户授权使用兼容模式的扩展共享主窗口。隔离扩展通过消息桥访问白名单方法。
// 命令分两类，必须覆盖 src-tauri/src/main.rs 的 generate_handler! 全表：
// - PLUGIN_INVOKE_DENYLIST：应用内部命令，插件一律不可调用（破坏性 / 越权 / 内部实现）。
// - PLUGIN_INVOKE_PUBLIC_API：插件公开 API，官方内置插件与第三方插件均可能依赖。
// 两者必须互斥且并集等于命令全表；src/extensions/pluginInvokeBoundary.test.ts 会校验。
// 新增命令时，先决定归类，再同步本表与测试——否则 CI 失败。
export const PLUGIN_INVOKE_DENYLIST: ReadonlySet<string> = new Set<string>([
  // 动态 fs scope 授予：宿主内部命令，插件不可调用
  'grant_fs_scope',
  // 原生选库根：宿主内部命令，插件不可调用。
  // 库根决定整套 fs scope 的可信边界，必须只由宿主的原生对话框（用户意图）设置。
  'pick_library_root',
  // 无库启动期打开文件白名单登记：宿主内部命令，插件不可调用
  'grant_open_path',
  // 读取白名单环境变量（服务端共享令牌）：宿主内部命令，插件不可调用
  // （防止插件读取宿主的环境变量）
  'flymd_env_secret',
  // 系统钥匙串凭据读写：宿主内部命令，插件不可调用（防止插件窃取/覆写用户凭据）
  'secret_get',
  'secret_set',
  'secret_delete',
  // 破坏性 / 权限提升
  'move_to_trash',
  'write_file_atomic',
  'write_document_atomic',
  'cleanup_stale_tmp_files',
  'try_lock_file',
  'unlock_file',
  'read_file_locked',
  'write_file_locked',
  // 整树扫描与全文搜索：性能/隐私敏感，插件应通过宿主 API 而非直接调用
  'scan_dirs_doc_presence',
  'flymd_search_files_content',
  'cancel_content_search',
  'set_network_policy',
  'verify_market',
  // 更新链路：只能由宿主发起，避免插件把应用当作下载/安装原语
  'check_update',
  'download_file',
  'run_installer',
  // AI 写入护栏：library_root 若由插件提供，可让回滚写到库外任意路径
  'ai_guard_snapshot',
  'ai_guard_preview',
  'ai_guard_restore',
  'ai_guard_list',
  // 网络代理设置：改全局代理等于劫持后续所有请求
  'set_network_proxy',
  // 办公文档内部转换链路（宿主 officePreview 使用）
  'office_probe',
  'office_preview_cache_path',
  'docx_to_markdown',
  'office_to_pdf',
  // 任意二进制读取（无扩展名/内容限制，宿主 officePreview 使用）
  'read_file_bytes_any',
  // 文件/安装包打开原语（宿主更新与导出流程使用）
  'open_path_guarded',
  // 任意递归删除原语：插件不得直接调用。
  // 理由：删除原语没有可信根约束，等于把"任意路径递归删除"交给插件代码；
  // 可信根由服务端（Rust 侧）决定并收紧，插件侧只保留"不调用"这一层护栏。
  'force_remove_path',
])

// 插件公开 API：显式列出，便于契约测试发现遗漏。
// 注意：read_text_file_any / write_text_file_any / list_dir_any 仍是
// 大权限命令——官方插件（ai-novel、note-templates 等）依赖它们，短期内无法收紧；
// 它们的安全性取决于"插件是否可信"，而非本表。
// force_remove_path 已移入 denylist：任意递归删除必须由宿主侧定义可信根。
export const PLUGIN_INVOKE_PUBLIC_API: ReadonlySet<string> = new Set<string>([
  'upload_to_s3',
  'presign_put',
  'flymd_record_uploaded_image',
  'flymd_list_uploaded_images',
  'flymd_delete_uploaded_image',
  'flymd_imgla_list_albums',
  'flymd_imgla_list_strategies',
  'flymd_imgla_list_images',
  'flymd_imgla_delete_image',
  'flymd_imgla_upload',
  'read_text_file_any',
  'stat_any',
  'write_text_file_any',
  'list_dir_any',
  'get_pending_open_path',
  'http_xmlrpc_post',
  'ai_novel_api',
  'flymd_piclist_upload',
  'flymd_list_markdown_files',
  'flymd_ai_scope',
  'flymd_ai_scope_filter',
  'git_status_summary',
  'git_file_history',
  'git_file_diff',
  'git_init_repo',
  'git_commit_snapshot',
  'git_restore_file_version',
  'get_network_proxy',
  'android_pick_document',
  'android_create_document',
  'android_read_uri',
  'android_write_uri',
  'android_persist_uri_permission',
  'get_cli_args',
  'get_platform',
  'get_virtual_screen_size',
  'open_as_sticky_note',
  'flymd_window_ready',
])

function pluginInvoke(cmd: string, args?: Record<string, unknown>): Promise<any> {
  if (typeof cmd !== 'string' || !cmd) {
    return Promise.reject(new Error('plugin invoke: 命令名必须为非空字符串'))
  }
  if (PLUGIN_INVOKE_DENYLIST.has(cmd)) {
    const err = new Error(`plugin cannot invoke internal command: ${cmd}`)
    console.warn('[PluginSecurity] denied plugin invoke:', cmd)
    return Promise.reject(err)
  }
  return invoke(cmd, args)
}
import {
  watchPathsAbs,
  type PluginWatchEvent,
  type PluginWatchOptions,
} from './libraryWatch'
import type {
  PluginContextMenuItem,
  ContextMenuItemConfig,
} from '../ui/contextMenus'
import { initPluginsMenu, addToPluginsMenu, removeFromPluginsMenu, togglePluginDropdown } from './pluginMenu'
import {
  registerPluginRibbonButton,
  type PluginRibbonIconType,
} from './pluginRibbonManager'
import { NotificationManager } from '../core/uiNotifications'
import type { NotificationType } from '../core/uiNotifications'
import { t } from '../i18n'

// 选择变化监听
type PluginSelectionHandler = (sel: {
  start: number
  end: number
  text: string
}) => void

// Panel 布局
export type PluginDockSide = 'left' | 'right' | 'bottom'
export type PluginDockPanelState = {
  pluginId: string
  panelId: string
  side: PluginDockSide
  size: number
  visible: boolean
}
export type PluginDockPanelHandle = {
  setVisible: (visible: boolean) => void
  setSide: (side: PluginDockSide) => void
  setSize: (size: number) => void
  update: (opt: {
    side?: PluginDockSide
    size?: number
    visible?: boolean
  }) => void
  dispose: () => void
}

type PluginAPIRecord = { pluginId: string; api: any }

export type AdditionalSuffixOpenWith =
  | { mode: 'markdown' }
  | { mode: 'plugin'; pluginId: string; method?: string }

export type AdditionalSuffixFileTreeRule = {
  show?: boolean
  icon?: 'file' | 'pdf' | 'word'
}

export type AdditionalSuffixRegisterSpec = {
  // 需要支持的后缀（不带点，或带点均可）
  extensions: string[]
  // 用于“打开文件”对话框的显示名称（可选）；未提供时将使用 ".ext"
  displayName?: string
  // 文件树展示控制（可选）
  fileTree?: AdditionalSuffixFileTreeRule
  // 打开方式（可选，默认 markdown）
  openWith?: AdditionalSuffixOpenWith
}

export type AdditionalSuffixRuleRecord = {
  ownerPluginId: string
  ext: string
  displayName: string
  fileTree: { show: boolean; icon: 'file' | 'pdf' | 'word' }
  openWith: AdditionalSuffixOpenWith
}

// ASP 后缀名归一化：仅保留常见扩展名字符集，避免奇怪输入影响文件路径逻辑
function normalizeSuffixExt(raw: string): string {
  let ext = String(raw || '').trim().toLowerCase()
  if (ext.startsWith('.')) ext = ext.slice(1)
  ext = ext.replace(/\s+/g, '')
  ext = ext.replace(/[^a-z0-9+_-]/g, '')
  return ext
}

function normalizeTreeIcon(raw: unknown): 'file' | 'pdf' | 'word' {
  return raw === 'pdf' ? 'pdf' : raw === 'word' ? 'word' : 'file'
}

export type PluginHostState = {
  activePlugins: Map<string, any>
  pluginMenuAdded: Map<string, boolean>
  pluginMenuDisposers: Map<string, Array<() => void>>
  pluginWatchDisposers: Map<string, Array<() => void>>
  pluginAPIRegistry: Map<string, PluginAPIRecord>
  additionalSuffixRegistry: Map<string, AdditionalSuffixRuleRecord>
  pluginContextMenuItems: PluginContextMenuItem[]
  pluginSelectionHandlers: Map<string, PluginSelectionHandler>
  pluginDockPanels: Map<string, PluginDockPanelState>
}

export type PluginHostDeps = {
  // 全局存储
  getStore: () => Store | null
  // 编辑器 / 预览
  getEditor: () => HTMLTextAreaElement | null
  getPreviewRoot: () => HTMLDivElement | null
  getCurrentFilePath: () => string | null
  getLibraryRoot: () => Promise<string | null>
  isPreviewMode: () => boolean
  isWysiwyg: () => boolean
  renderPreview: () => void | Promise<void>
  scheduleWysiwygRender: () => void
  markDirtyAndRefresh: () => void
  // 文档结构
  splitYamlFrontMatter: (
    raw: string,
  ) => { frontMatter: string | null; body: string }
  yamlLoad: (raw: string) => any
  // 通知与确认
  pluginNotice: (msg: string, level?: 'ok' | 'err', ms?: number) => void
  confirmNative: (message: string, title?: string) => Promise<boolean>
  // 业务能力
  exportCurrentDocToPdf: (target: string) => Promise<void>
  openFileByPath: (path: string) => Promise<void>
  createStickyNote: (filePath: string) => Promise<void>
  // 布局刷新
  updatePluginDockGaps: () => void
  // 所见模式链接应用（用于插件实现正确的链接插入，确保光标跳出）
  wysiwygV2ApplyLink?: (href: string, labelOrTitle?: string, maybeTitle?: string) => Promise<void>
}

export type PluginHost = {
  activatePlugin: (p: InstalledPlugin) => Promise<void>
  deactivatePlugin: (id: string) => Promise<void>
  getActivePluginModule: (id: string) => any
  getPluginAPI: (namespace: string) => any | null
  getAdditionalSuffixRule: (ext: string) => AdditionalSuffixRuleRecord | null
  getAdditionalSuffixFileTreeMeta: () => Record<string, AdditionalSuffixFileTreeRule>
  getAdditionalSuffixDialogFilters: () => Array<{ name: string; extensions: string[] }>
  getContextMenuItems: () => PluginContextMenuItem[]
  openPluginSettings: (p: InstalledPlugin) => Promise<void>
  // 内置扩展（非插件安装）注册 ASP 后缀规则与 API 命名空间
  registerBuiltinSuffixRules: (ownerId: string, spec: AdditionalSuffixRegisterSpec) => void
  unregisterBuiltinSuffixRules: (ownerId: string) => void
  registerBuiltinAPI: (namespace: string, ownerId: string, api: any) => void
  // 主动向插件广播一次选区变化（编辑器 keyup/click 时由宿主调用）
  notifySelectionChangeForPlugins: () => void
}

let _appLocalDataDirCached: string | null | undefined

// pdfjs-dist 很大，且在 Vite 构建里通常被单独分包；这里做一次性懒加载缓存，
// 同时允许首次加载失败后下次重试，避免“首次调用偶发失败，二次才好”的烂体验。
let _pdfjsForTools: any | null = null
let _pdfjsForToolsPromise: Promise<any> | null = null

async function getPdfjsForTools(): Promise<any> {
  if (_pdfjsForTools) return _pdfjsForTools
  if (_pdfjsForToolsPromise) return _pdfjsForToolsPromise
  _pdfjsForToolsPromise = (async () => {
    const mod: any = await import('pdfjs-dist')
    const pdfjs: any =
      mod && (mod as any).getDocument
        ? mod
        : (mod && (mod as any).default ? (mod as any).default : mod)
    if (!pdfjs || typeof (pdfjs as any).getDocument !== 'function') {
      throw new Error('PDF.js 不可用')
    }
    _pdfjsForTools = pdfjs
    return pdfjs
  })().catch((e) => {
    // 允许下次再尝试加载
    _pdfjsForToolsPromise = null
    throw e
  })
  return _pdfjsForToolsPromise
}

// pdfjs-dist v5+ 在某些打包/运行时环境下需要显式配置 workerSrc/workerPort。
// 具体初始化收敛到 core/pdfWorker，避免 `?worker` 与 `?url` 两份产物同时打包。
async function ensurePdfjsWorkerForTools(pdfjs: any): Promise<boolean> {
  return ensurePdfjsWorker(pdfjs)
}

async function getAppLocalDataDirCached(): Promise<string | null> {
  if (typeof _appLocalDataDirCached !== 'undefined') return _appLocalDataDirCached
  try {
    const dir = await appLocalDataDir()
    if (dir && typeof dir === 'string') {
      _appLocalDataDirCached = dir.replace(/[\\/]+$/, '')
      return _appLocalDataDirCached
    }
  } catch {}
  _appLocalDataDirCached = null
  return _appLocalDataDirCached
}

async function resolvePluginInstallAbsolute(dir: string): Promise<string | null> {
  try {
    const base = await getAppLocalDataDirCached()
    if (!base) return null
    const sep = base.includes('\\') ? '\\' : '/'
    const cleaned = String(dir || '')
      .replace(/^[/\\]+/, '')
      .replace(/[\\/]+/g, '/')
    if (!cleaned) return base
    return base + sep + cleaned.replace(/\//g, sep)
  } catch {
    return null
  }
}

function toPluginAssetUrl(absDir: string | null, relPath: string): string {
  try {
    if (!absDir) return ''
    let rel = ''
    try {
      rel = sanitizePluginRelPath(relPath, '')
    } catch {
      return ''
    }
    if (!rel) return ''
    const sep = absDir.includes('\\') ? '\\' : '/'
    const abs = absDir + sep + rel.replace(/\//g, sep)
    return typeof convertFileSrc === 'function' ? convertFileSrc(abs) : abs
  } catch {
    return ''
  }
}

function pathSep(p: string): string {
  return p.includes('\\') ? '\\' : '/'
}

function joinPath(base: string, child: string): string {
  const s = pathSep(base)
  return (base.endsWith(s) ? base : base + s) + child
}

function normalizeRelative(base: string, target: string): string {
  const baseNorm = String(base || '').replace(/[\\/]+$/, '')
  const sep = pathSep(baseNorm)
  let rel = String(target || '')
  if (rel.toLowerCase().startsWith(baseNorm.toLowerCase())) {
    rel = rel.slice(baseNorm.length)
  }
  if (rel.startsWith(sep)) rel = rel.slice(1)
  return rel.replace(/\\/g, '/')
}

function isWindowsPath(p: string): boolean {
  return /[a-zA-Z]:[\\/]/.test(p) || p.includes('\\')
}

/**
 * 把插件给的路径归一成**库内相对路径**。
 * 绝对路径、前导斜杠、`..` 越界、空路径一律返回 null（调用方据此拒绝）。
 *
 * 前导斜杠也拒绝：约定与 MCP 的 `resolve_write_path` 一致——
 * 「路径必须是相对于库根的相对路径」，不猜测用户是不是想表达「从库根开始」。
 */
export function normalizeLibraryRelPath(p: unknown): string | null {
  if (typeof p !== 'string') return null
  const raw = p.trim().replace(/\\/g, '/')
  if (!raw) return null
  if (raw.startsWith('/')) return null
  if (/^[a-zA-Z]:/.test(raw)) return null
  const segs = raw.split('/').filter((s) => s !== '' && s !== '.')
  if (segs.some((s) => s === '..')) return null
  if (!segs.length) return null
  return segs.join('/')
}

/**
 * 断言某个库内相对路径在 AI 可见范围内。
 *
 * 判定在 Rust 侧做（规则只有一份：`flymd_mcp::config::McpConfig`），
 * 这里只负责把结果翻译成一句人话。
 */
async function assertPathAiVisible(root: string, rel: string): Promise<void> {
  try {
    const res = (await invoke('flymd_ai_scope_filter', {
      libraryRoot: root,
      paths: [rel],
    })) as { blocked?: string[] }
    if (Array.isArray(res?.blocked) && res.blocked.length > 0) {
      throw new Error(
        `路径「${rel}」在 AI 可见范围之外（已被目录排除规则排除）。` +
          `如需放开，在 <库根>/.flymd/ai-scope.json 的 allowDirs 里加上它。`,
      )
    }
  } catch (e) {
    // 判定本身失败要拦住：宁可拒绝一次合法写入，也不能在规则失效时放行
    if (e instanceof Error && /AI 可见范围之外/.test(e.message)) throw e
    throw new Error(`无法确认路径的 AI 可见范围：${(e as Error)?.message || String(e)}`)
  }
}

function normalizePathForKey(p: string): string {
  const raw = String(p || '').trim()
  const win = isWindowsPath(raw)
  let out = raw
    .replace(/[\\/]+$/, '')
    .replace(/[\\]+/g, '/')
    .replace(/\/+/g, '/')
  if (win) out = out.toLowerCase()
  return out
}

function fnv1a32Hex(str: string): string {
  let hash = 0x811c9dc5
  const prime = 0x01000193
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, prime)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

async function hashLibraryKey(root: string): Promise<string> {
  const input = normalizePathForKey(root)
  try {
    const c = (globalThis as any)?.crypto
    if (c && c.subtle && typeof c.subtle.digest === 'function') {
      const enc = new TextEncoder().encode(input)
      const buf = await c.subtle.digest('SHA-1', enc)
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
    }
  } catch {}
  return fnv1a32Hex(input)
}

function normalizeDirPrefixes(dirs: unknown): string[] {
  if (!Array.isArray(dirs)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const it of dirs) {
    const raw = String(it || '').trim()
    if (!raw) continue
    let d = raw
      .replace(/[\\]+/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
    d = d.replace(/^\.\//, '')
    if (!d) continue
    const key = d.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(d)
  }
  return out
}

function matchDirPrefix(
  relativePath: string,
  prefixes: string[],
  caseInsensitive: boolean,
): boolean {
  if (!prefixes.length) return false
  let rel = String(relativePath || '').replace(/[\\]+/g, '/')
  rel = rel.replace(/^\/+/, '').replace(/\/+$/, '')
  const relCmp = caseInsensitive ? rel.toLowerCase() : rel
  for (const raw of prefixes) {
    const p = caseInsensitive ? String(raw).toLowerCase() : String(raw)
    if (!p) continue
    if (relCmp === p) return true
    if (relCmp.startsWith(p + '/')) return true
  }
  return false
}

function matchIncludeScope(
  relativeDir: string,
  includePrefixes: string[],
  caseInsensitive: boolean,
): boolean {
  if (!includePrefixes.length) return true
  let rel = String(relativeDir || '').replace(/[\\]+/g, '/')
  rel = rel.replace(/^\/+/, '').replace(/\/+$/, '')
  // 库根目录永远允许进入，否则无法到达任何子目录
  if (!rel) return true
  const relCmp = caseInsensitive ? rel.toLowerCase() : rel
  for (const raw of includePrefixes) {
    const p = caseInsensitive ? String(raw).toLowerCase() : String(raw)
    if (!p) continue
    // 当前目录在 include 内
    if (relCmp === p) return true
    if (relCmp.startsWith(p + '/')) return true
    // 当前目录是 include 的祖先目录，需要继续深入
    if (p.startsWith(relCmp + '/')) return true
  }
  return false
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
      if (typeof v === 'number' && Number.isFinite(v)) return v
      if (typeof v === 'string') {
        const t = Date.parse(v)
        if (Number.isFinite(t)) return t
      }
      try {
        if (v instanceof Date) {
          const t = (v as Date).getTime()
          if (Number.isFinite(t)) return t
        }
      } catch {}
    }
  } catch {}
  return 0
}

function applyTextEditToTextarea(
  ed: HTMLTextAreaElement,
  start: number,
  end: number,
  text: string,
  opt?: { preserveSelection?: boolean },
): void {
  // 关键点：不要直接 ed.value=...，那样通常不会进入浏览器/系统的撤销栈（Ctrl+Z 失效）
  // 优先走“像用户输入一样”的路径，让编辑器撤销正常工作
  const prev = String(ed.value || '')
  const len = prev.length
  const s = start >>> 0
  const e = end >>> 0
  const a = Math.max(0, Math.min(len, Math.min(s, e)))
  const b = Math.max(0, Math.min(len, Math.max(s, e)))
  const insert = String(text || '')

  const doc = ed.ownerDocument
  const prevActive = doc ? (doc.activeElement as any) : null
  const prevSelStart = (() => {
    try {
      return ed.selectionStart >>> 0
    } catch {
      return 0
    }
  })()
  const prevSelEnd = (() => {
    try {
      return ed.selectionEnd >>> 0
    } catch {
      return 0
    }
  })()
  const prevScrollTop = (() => {
    try {
      return ed.scrollTop
    } catch {
      return 0
    }
  })()
  const prevScrollLeft = (() => {
    try {
      return ed.scrollLeft
    } catch {
      return 0
    }
  })()

  try {
    ed.setSelectionRange(a, b)
  } catch {}

  let applied = false
  let focusedByUs = false
  try {
    if (doc && typeof doc.execCommand === 'function') {
      // execCommand 需要焦点：为了不破坏用户当前输入位置，写完后把焦点还回去
      if (doc.activeElement !== ed) {
        try {
          ed.focus()
          focusedByUs = true
        } catch {}
      }
      applied = !!doc.execCommand('insertText', false, insert)
    }
  } catch {}

  if (focusedByUs && prevActive && prevActive !== ed) {
    try {
      if (typeof prevActive.focus === 'function') {
        try {
          prevActive.focus({ preventScroll: true })
        } catch {
          prevActive.focus()
        }
      }
    } catch {}
  }

  if (!applied) {
    try {
      if (typeof ed.setRangeText === 'function') {
        ed.setRangeText(insert, a, b, 'end')
        applied = true
      }
    } catch {}
  }

  if (!applied) {
    ed.value = prev.slice(0, a) + insert + prev.slice(b)
  }

  const nextValue = String(ed.value || '')
  const nextLen = nextValue.length
  try {
    if (opt && opt.preserveSelection) {
      ed.setSelectionRange(
        Math.min(prevSelStart, nextLen),
        Math.min(prevSelEnd, nextLen),
      )
    } else {
      const caret = Math.min(a + insert.length, nextLen)
      ed.setSelectionRange(caret, caret)
    }
  }
  catch {}

  try {
    ed.scrollTop = prevScrollTop
    ed.scrollLeft = prevScrollLeft
  } catch {}
}

// 历史安装记录里的 dir 可能来自旧版本（未净化）：读取/拼资产 URL 前统一校验。
function safePluginDir(p: InstalledPlugin): string {
  const rawDir = String(p.dir || '')
  if (
    rawDir.startsWith(`${PLUGINS_DIR}/`) &&
    !rawDir.includes('..') &&
    !rawDir.includes('\\') &&
    !/%2e|%2f/i.test(rawDir)
  ) {
    return rawDir
  }
  return `${PLUGINS_DIR}/${sanitizePluginId(p.id)}`
}

/**
 * 读取插件主文件并**在激活期复验落盘摘要**。
 *
 * 为什么必须复验：安装时校验过摘要，只说明"下载那一刻的字节是对的"。
 * 落盘之后，任何能写 AppLocalData/plugins/<id>/main.js 的进程（包括另一个
 * 声明了写权限的插件）都能把代码换掉，下次启动就以应用权限执行被替换的代码。
 * 安装记录里的 mainSha256 是唯一可用的信任锚：它与落盘字节必须一致。
 *
 * 口径对齐：摘要针对**落盘的原始字节**计算（与 runtime.ts 写入侧一致，
 * 写入用的是 writeFile 二进制），因此这里必须按二进制读，不能用 readTextFile
 * ——文本解码会剥掉 UTF-8 BOM，摘要对不上。
 *
 * 分支：
 * - 记录里有 mainSha256 且与落盘字节一致 → 正常加载（已校验）；
 * - 有 mainSha256 但不一致 → 拒绝激活并告警（fail-closed）；
 * - 没有 mainSha256（历史安装记录 / 本地安装未取到主文件）→ 允许加载，
 *   但必须打一条明确的"未校验"告警，不能静默通过。
 */
export async function readPluginMainCode(p: InstalledPlugin): Promise<string> {
  let rel = 'main.js'
  try {
    rel = sanitizePluginRelPath(p.main, 'main.js')
  } catch (e) {
    console.warn(`[Plugin ${p.id}] 非法 main 路径，回退 main.js:`, e)
  }
  const path = `${safePluginDir(p)}/${rel}`
  const bytes = await readFile(path as any, {
    baseDir: BaseDirectory.AppLocalData,
  } as any)
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes as any)

  const expected = normalizeSha256Hex(p.mainSha256)
  if (expected) {
    const actual = sha256HexBytes(raw)
    if (actual !== expected) {
      const err = new Error(
        `[Plugin ${p.id}] 主文件 SHA-256 校验失败，已拒绝激活（期望 ${expected}，实际 ${actual}）：${path}`,
      )
      console.error(err.message)
      throw err
    }
  } else {
    // 未校验分支：没有可对比的摘要。必须显式告警——静默通过等于把
    // "安装后被替换"这条攻击链藏起来。
    console.warn(
      `[Plugin ${p.id}] 主文件未校验（安装记录里没有 SHA-256，可能是历史安装记录或本地安装）：${path}`,
    )
  }

  // 用二进制解码：ignoreBOM=true 保留 BOM 字符，与旧的 readTextFile 行为一致。
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(raw)
}

export function createPluginHost(
  deps: PluginHostDeps,
  state: PluginHostState,
): PluginHost {
  // ASP 注册核心逻辑：插件 asp.register / 内置扩展 registerBuiltinSuffixRules 共用
  function registerSuffixRulesForOwner(
    ownerPluginId: string,
    spec: AdditionalSuffixRegisterSpec,
    opts?: { log?: boolean },
  ): void {
    const rawExts = (spec && Array.isArray(spec.extensions))
      ? spec.extensions
      : []
    if (!rawExts.length) {
      if (opts?.log) {
        console.warn(
          `[Plugin ${ownerPluginId}] asp.register: extensions 不能为空`,
        )
      }
      return
    }

    const reserved = new Set(['md', 'markdown', 'txt', 'pdf'])

    const displayNameRaw = String(spec.displayName || '').trim()
    const treeShow =
      typeof spec.fileTree?.show === 'boolean'
        ? spec.fileTree.show
        : true
    const treeIcon = normalizeTreeIcon(spec.fileTree?.icon)

    const openWith: AdditionalSuffixOpenWith = (() => {
      const ow: any = spec.openWith
      if (!ow || typeof ow !== 'object') return { mode: 'markdown' }
      if (ow.mode === 'plugin') {
        const pid = String(ow.pluginId || '').trim()
        if (!pid) return { mode: 'markdown' }
        const method = String(ow.method || '').trim() || undefined
        return { mode: 'plugin', pluginId: pid, method }
      }
      return { mode: 'markdown' }
    })()

    for (const raw of rawExts) {
      const ext = normalizeSuffixExt(raw)
      if (!ext) continue
      if (reserved.has(ext)) {
        if (opts?.log) {
          console.warn(
            `[Plugin ${ownerPluginId}] asp.register: 忽略内置后缀 "${ext}"`,
          )
        }
        continue
      }

      const displayName = displayNameRaw || `.${ext}`

      const existing = state.additionalSuffixRegistry.get(ext)
      if (existing && existing.ownerPluginId !== ownerPluginId) {
        if (opts?.log) {
          console.warn(
            `[Plugin ${ownerPluginId}] asp.register: 后缀 "${ext}" 已被插件 "${existing.ownerPluginId}" 注册，跳过`,
          )
        }
        continue
      }

      const record: AdditionalSuffixRuleRecord = {
        ownerPluginId,
        ext,
        displayName,
        fileTree: { show: treeShow, icon: treeIcon },
        openWith,
      }
      state.additionalSuffixRegistry.set(ext, record)
      if (opts?.log) {
        console.log(
          `[Plugin ${ownerPluginId}] asp.register: 已注册后缀 "${ext}"`,
        )
      }
    }
  }

  function unregisterSuffixRulesByOwner(ownerPluginId: string): void {
    const toRemove: string[] = []
    for (const [ext, record] of state.additionalSuffixRegistry.entries()) {
      if (record && record.ownerPluginId === ownerPluginId) toRemove.push(ext)
    }
    for (const ext of toRemove) {
      state.additionalSuffixRegistry.delete(ext)
    }
    if (toRemove.length) {
      console.log(
        `[ASP] unregisterByOwner(${ownerPluginId}): 已移除 ${toRemove.length} 个后缀`,
      )
    }
  }

  let notifySelectionChangeForPluginsRef: (() => void) | null = null

  async function activatePlugin(p: InstalledPlugin): Promise<void> {
    if (state.activePlugins.has(p.id)) return
    if (p.id === 'ai-assistant' && !networkAllowed('onlineAI')) return
    let code: string
    try {
      code = await readPluginMainCode(p)
    } catch (e) {
      // 摘要复验失败属于"拒绝激活"，必须让用户看见：否则插件只是"没出现"，
      // 用户无从判断是插件坏了还是被安全策略拦下了。
      try {
        deps.pluginNotice(
          `插件 "${p.name || p.id}" 未通过完整性校验，已拒绝加载`,
          'err',
          4000,
        )
      } catch {}
      throw e
    }
    const { bundledCode, grantKey } = await import('./pluginTrust')
    const digest = normalizeSha256Hex(p.mainSha256) || sha256HexBytes(new TextEncoder().encode(code))
    const grant = grantKey(p, digest)
    const isolated = !bundledCode(p, digest) && localStorage.getItem(grant) !== 'compatibility'
    if (isolated && p.permissions?.length && localStorage.getItem(grant) !== 'isolated') {
      const consent = await deps.confirmNative(
        t('ext.isolation.prompt', { name: p.name || p.id, permissions: p.permissions.join(', ') }),
        t('ext.isolation.title'),
      )
      if (!consent) throw new Error('用户取消扩展授权')
      localStorage.setItem(grant, 'isolated')
    }
    const http = await getHttpClient()
    const pluginAssetsAbs = await resolvePluginInstallAbsolute(safePluginDir(p))

    async function openAiWindow() {
      try {
        const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow')
        const label =
          'ai-assistant-' + Math.random().toString(36).slice(2, 8)
        // 独立 AI 窗口，仅供 AI 助手插件使用
        // 这里完全保持原有行为
        // eslint-disable-next-line no-new
        new WebviewWindow(label, {
          url: 'index.html#ai-assistant',
          width: 860,
          height: 640,
          title: 'AI 助手',
        })
      } catch (e) {
        console.error('openAiWindow 失败', e)
      }
    }

    const getSourceTextForPlugin = () => {
      try {
        const ed = deps.getEditor()
        return String(ed?.value || '')
      } catch {
        return ''
      }
    }

    const htmlToMarkdownForPlugin = async (
      html: string,
      opts?: { baseUrl?: string },
    ): Promise<string> => {
      try {
        const raw = String(html || '')
        if (!raw.trim()) return ''
        const mod2: any = await import('../html2md')
        const fn = (mod2 && (mod2.htmlToMarkdown || mod2.default)) as unknown
        if (typeof fn !== 'function') {
          console.warn(
            `[Plugin ${p.id}] htmlToMarkdown: 内部转换函数不可用`,
          )
          return ''
        }
        return await (fn as (h: string, o?: any) => string)(raw, opts || {})
      } catch (e) {
        console.error(`[Plugin ${p.id}] htmlToMarkdown 失败:`, e)
        return ''
      }
    }

    const getFrontMatterForPlugin = () => {
      try {
        const src = getSourceTextForPlugin()
        const r = deps.splitYamlFrontMatter(src)
        return r.frontMatter
      } catch {
        return null
      }
    }

    const getDocBodyForPlugin = () => {
      try {
        const src = getSourceTextForPlugin()
        const r = deps.splitYamlFrontMatter(src)
        return r.body
      } catch {
        return getSourceTextForPlugin()
      }
    }

    const getDocMetaForPlugin = (): any | null => {
      try {
        const fm = getFrontMatterForPlugin()
        if (!fm) return null
        let s = String(fm)
        s = s.replace(/^\uFEFF?---\s*\r?\n?/, '')
        s = s.replace(/\r?\n---\s*$/, '')
        const doc = deps.yamlLoad(s)
        if (!doc || typeof doc !== 'object') return null
        return doc
      } catch {
        return null
      }
    }

    const getSourceSelectionForPlugin = () => {
      try {
        const ed = deps.getEditor()
        if (!ed) return { start: 0, end: 0, text: '' }
        const s = ed.selectionStart >>> 0
        const e = ed.selectionEnd >>> 0
        const a = Math.min(s, e)
        const b = Math.max(s, e)
        const text = getSourceTextForPlugin().slice(a, b)
        return { start: a, end: b, text }
      } catch {
        return { start: 0, end: 0, text: '' }
      }
    }

    // 向所有已注册 onSelectionChange 的插件广播一次选区变化。
    // 宿主在编辑器 keyup/click（RAF 节流）时调用。state 来自 activatePlugin 参数，
    // 故函数体在此创建、引用挂到外层，由 createPluginHost 暴露。
    notifySelectionChangeForPluginsRef = () => {
      try {
        const sel = getSourceSelectionForPlugin()
        for (const fn of state.pluginSelectionHandlers.values()) {
          if (typeof fn === 'function') {
            try {
              fn(sel)
            } catch (e) {
              console.error('[Plugin] onSelectionChange 失败', e)
            }
          }
        }
      } catch {}
    }

    // 计算源码编辑器中当前光标（selectionEnd）在视口中的大致矩形
    const getSourceCaretRectForPlugin = () => {
      try {
        const ed = deps.getEditor()
        if (!ed) return null

        const value = String(ed.value || '')
        const caret = ed.selectionEnd >>> 0
        const before = value.slice(0, caret)
        const lines = before.split('\n')
        const lineIdx = Math.max(0, lines.length - 1)
        const colStr = lines[lineIdx] || ''

        const style = window.getComputedStyle(ed)
        let lh = parseFloat(style.lineHeight || '')
        if (!lh || Number.isNaN(lh)) {
          const fs = parseFloat(style.fontSize || '16') || 16
          lh = fs * 1.6
        }
        const padTop = parseFloat(style.paddingTop || '0') || 0
        const padLeft = parseFloat(style.paddingLeft || '0') || 0

        // 制表符按 4 个空格估算列数
        const tab4 = (s: string) => s.replace(/\t/g, '    ')
        const colLen = tab4(colStr).length

        // 估算单字符宽度
        const measureCharWidth = () => {
          try {
            const font = `${style.fontStyle} ${style.fontVariant} ${style.fontWeight} ${style.fontSize} / ${style.lineHeight} ${style.fontFamily}`
            const cacheKey = font || 'default'
            const anyFn = measureCharWidth as any
            anyFn._cache = anyFn._cache || {}
            const cache = anyFn._cache as Record<string, number>
            if (cache[cacheKey] && cache[cacheKey] > 0) return cache[cacheKey]
            const canvas = anyFn._canvas || document.createElement('canvas')
            anyFn._canvas = canvas
            const ctx = canvas.getContext('2d')
            if (!ctx) return cache[cacheKey] || 8
            ctx.font = font
            const w = ctx.measureText('0').width
            if (w && w > 0) cache[cacheKey] = w
            return cache[cacheKey] || 8
          } catch {
            return 8
          }
        }

        const ch = measureCharWidth()
        const edRect = ed.getBoundingClientRect()

        const relTop = padTop + lineIdx * lh - ed.scrollTop
        const relLeft = padLeft + colLen * ch - ed.scrollLeft

        const top = edRect.top + relTop
        const left = edRect.left + relLeft
        const height = lh
        const width = Math.max(1, ch)

        return {
          top,
          left,
          bottom: top + height,
          right: left + width,
          width,
          height,
        }
      } catch {
        return null
      }
    }

    const getLineTextForPlugin = (lineNumber: number): string => {
      try {
        const n = Number(lineNumber)
        if (!Number.isFinite(n)) return ''
        const fast = (() => {
          try {
            return (window as any).flymdGetSourceEditorLineText?.(n)
          } catch {
            return null
          }
        })()
        if (typeof fast === 'string') return fast
        const idx = Math.max(1, Math.floor(n)) - 1
        const lines = getSourceTextForPlugin().split(/\r?\n/)
        if (idx < 0 || idx >= lines.length) return ''
        return lines[idx]
      } catch {
        return ''
      }
    }

    // ===== AI 写入护栏：插件改写文档前留快照，可回滚 =====
    //
    // 插件的三个写入 API（setEditorValue / replaceRange / insertAtCursor）是
    // **同步**的，而快照要跨进程调 Rust 命令，是异步的。这里有两个约束：
    //
    // 1. 快照必须记下「写入前」的内容。所以在调用写入的**那一刻同步**捕获
    //    当前文本与写后文本，再异步落盘——即使快照命令晚于写入返回，
    //    存下来的仍然是正确的「写入前」内容。
    // 2. 多次写入的快照顺序必须与写入顺序一致，否则回滚会回到错误的版本。
    //    用一条 Promise 链把快照串起来。
    //
    // 快照失败只记警告、不阻断写入：同步 API 无法让调用方 await 一个失败。
    // 需要「失败即中止」的强保证时，走 MCP 写入通道（那边是全异步的）。
    let guardSnapshotQueue: Promise<void> = Promise.resolve()
    const scheduleGuardSnapshot = (beforeContent: string, afterContent: string, operation: string) => {
      try {
        const filePath = deps.getCurrentFilePath()
        if (!filePath) return // 未保存的新文档：没有可保护的东西
        guardSnapshotQueue = guardSnapshotQueue
          .then(async () => {
            try {
              const root = await deps.getLibraryRoot()
              if (!root) return
              await invoke('ai_guard_snapshot', {
                libraryRoot: root,
                path: filePath,
                newContent: afterContent,
                beforeContent,
                operation,
                actor: 'plugin',
                reason: null,
              })
            } catch (e) {
              console.warn('[plugin guard] 写入快照失败：', e)
            }
          })
          .catch(() => {})
      } catch (e) {
        console.warn('[plugin guard] 排队写入快照失败：', e)
      }
    }

    const ctx = {
      http,
      htmlToMarkdown: (html: string, opts?: { baseUrl?: string }) =>
        htmlToMarkdownForPlugin(html, opts),
      invoke: pluginInvoke,
      openAiWindow,
      getAssetUrl: (relPath: string) =>
        toPluginAssetUrl(pluginAssetsAbs, relPath),
      layout: {
        registerPanel: (
          panelId: string,
          opt: { side: PluginDockSide; size: number; visible?: boolean },
        ): PluginDockPanelHandle => {
          try {
            const id = String(panelId || 'default')
            const key = `${p.id}::${id}`
            const side: PluginDockSide = (opt && opt.side) || 'left'
            const size = Math.max(0, Number(opt && opt.size) || 0)
            const visible = !!(
              opt && (typeof opt.visible === 'boolean' ? opt.visible : true)
            )
            const stateItem: PluginDockPanelState = {
              pluginId: p.id,
              panelId: id,
              side,
              size,
              visible,
            }
            state.pluginDockPanels.set(key, stateItem)
            deps.updatePluginDockGaps()
            const handle: PluginDockPanelHandle = {
              setVisible(v: boolean) {
                const cur = state.pluginDockPanels.get(key)
                if (!cur) return
                cur.visible = !!v
                state.pluginDockPanels.set(key, cur)
                deps.updatePluginDockGaps()
              },
              setSide(s: PluginDockSide) {
                const cur = state.pluginDockPanels.get(key)
                if (!cur) return
                cur.side = s
                state.pluginDockPanels.set(key, cur)
                deps.updatePluginDockGaps()
              },
              setSize(sz: number) {
                const cur = state.pluginDockPanels.get(key)
                if (!cur) return
                cur.size = Math.max(0, Number(sz) || 0)
                state.pluginDockPanels.set(key, cur)
                deps.updatePluginDockGaps()
              },
              update(opt2: {
                side?: PluginDockSide
                size?: number
                visible?: boolean
              }) {
                const cur = state.pluginDockPanels.get(key)
                if (!cur) return
                if (opt2.side) cur.side = opt2.side
                if (typeof opt2.size === 'number') {
                  cur.size = Math.max(0, Number(opt2.size) || 0)
                }
                if (typeof opt2.visible === 'boolean') {
                  cur.visible = opt2.visible
                }
                state.pluginDockPanels.set(key, cur)
                deps.updatePluginDockGaps()
              },
              dispose() {
                state.pluginDockPanels.delete(key)
                deps.updatePluginDockGaps()
              },
            }
            return handle
          } catch {
            const noop: PluginDockPanelHandle = {
              setVisible: () => {},
              setSide: () => {},
              setSize: () => {},
              update: () => {},
              dispose: () => {},
            }
            return noop
          }
        },
      },
      storage: {
        get: async (key: string) => {
          try {
            const store = deps.getStore()
            if (!store) return null
            const all =
              ((await store.get('plugin:' + p.id)) as any) || {}
            return await hydratePluginConfig(p.id, key, all[key])
          } catch {
            return null
          }
        },
        set: async (key: string, value: any) => {
          try {
            const store = deps.getStore()
            if (!store) return
            const all =
              ((await store.get('plugin:' + p.id)) as any) || {}
            all[key] = await stripPluginConfig(p.id, key, value)
            await store.set('plugin:' + p.id, all)
            await store.save()
          } catch {}
        },
        // PR-5: 库作用域存储 (per-library)。数据写在 <libRoot>/.flymd/local.json 的
        // prefs.<pluginId> 段,随库目录走,WebDAV 同步被 PR-1 默认排除。
        // 与 storage.get/set 的关键差异: 旧 storage 跨库共享(用户级),
        // 新 storage.scoped 跟随库(数据级)。
        // 无库根 / 临时库: get 返回 null, set/remove 返回 false (不抛错,graceful 降级)。
        scoped: createPluginScopedStorage(p.id),
      },
      addMenuItem: (opt: {
        label: string
        title?: string
        onClick?: () => void
        children?: any[]
      }) => {
        try {
          if (state.pluginMenuAdded.get(p.id)) return () => {}
          state.pluginMenuAdded.set(p.id, true)

          // 独立显示：添加到菜单栏
          if (p.showInMenuBar) {
            const bar = document.querySelector(
              '.menubar',
            ) as HTMLDivElement | null
            if (!bar) return () => {}

            const el = document.createElement('div')
            el.className = 'menu-item'
            el.textContent =
              p.id === 'typecho-publisher-flymd'
                ? '发布'
                : opt.label || '扩展'
            if (opt.title) el.title = opt.title

            if (opt.children && opt.children.length > 0) {
              el.addEventListener('click', (ev) => {
                ev.preventDefault()
                ev.stopPropagation()
                try {
                  togglePluginDropdown(el, opt.children || [])
                } catch (e) {
                  console.error(e)
                }
              })
            } else {
              el.addEventListener('click', (ev) => {
                ev.preventDefault()
                ev.stopPropagation()
                try {
                  opt.onClick && opt.onClick()
                } catch (e) {
                  console.error(e)
                }
              })
            }

            bar.appendChild(el)
            const disposer = () => {
              try {
                el.remove()
              } catch {}
            }
            const list = state.pluginMenuDisposers.get(p.id) || []
            list.push(disposer)
            state.pluginMenuDisposers.set(p.id, list)
            return disposer
          }

          // 收纳到“插件”菜单
          addToPluginsMenu(p.id, {
            label: opt.label || '扩展',
            onClick: opt.onClick,
            children: opt.children,
          })
          const disposer = () => {
            removeFromPluginsMenu(p.id)
          }
          const list = state.pluginMenuDisposers.get(p.id) || []
          list.push(disposer)
          state.pluginMenuDisposers.set(p.id, list)
          return disposer
        } catch {
          return () => {}
        }
      },
      // 添加垂直菜单栏（Ribbon）按钮
      addRibbonButton: (opt: {
        icon: string
        iconType?: PluginRibbonIconType
        title: string
        onClick: (ev: MouseEvent) => void
      }) => {
        try {
          const disposer = registerPluginRibbonButton({
            pluginId: p.id,
            icon: opt.icon,
            iconType: opt.iconType || 'svg',
            title: opt.title,
            onClick: opt.onClick,
          })
          // 记录 disposer 以便插件停用时自动注销
          const list = state.pluginMenuDisposers.get(p.id) || []
          list.push(disposer)
          state.pluginMenuDisposers.set(p.id, list)
          return disposer
        } catch {
          return () => {}
        }
      },
      // 在指定元素上显示下拉菜单
      showDropdownMenu: (anchor: HTMLElement, items: any[]) => {
        try {
          togglePluginDropdown(anchor, items)
        } catch (e) {
          console.error('[Plugin] showDropdownMenu failed', e)
        }
      },
      ui: {
        notice: (
          msg: string,
          level?: 'ok' | 'err',
          ms?: number,
        ) => deps.pluginNotice(msg, level, ms),
        showNotification: (
          message: string,
          options?: {
            type?: 'success' | 'error' | 'info'
            duration?: number
            onClick?: () => void
          },
        ) => {
          try {
            const opt = options || {}
            let notifType: NotificationType = 'plugin-success'
            if (opt.type === 'error') notifType = 'plugin-error'
            else if (opt.type === 'info') notifType = 'extension'
            else notifType = 'plugin-success'
            return NotificationManager.show(
              notifType,
              message,
              opt.duration,
              opt.onClick,
            )
          } catch (err) {
            console.error('[Plugin] showNotification 失败', err)
            return ''
          }
        },
        hideNotification: (id: string) => {
          try {
            NotificationManager.hide(id)
          } catch (err) {
            console.error('[Plugin] hideNotification 失败', err)
          }
        },
        confirm: async (m: string) => {
          try {
            return await deps.confirmNative(m, '确认')
          } catch {
            return false
          }
        },
      },
      asp: {
        register: (spec: AdditionalSuffixRegisterSpec) => {
          try {
            registerSuffixRulesForOwner(p.id, spec, { log: true })
          } catch (e) {
            console.error(
              `[Plugin ${p.id}] asp.register 失败:`,
              e,
            )
          }
        },
        unregister: (rawExt: string) => {
          try {
            let ext = String(rawExt || '').trim().toLowerCase()
            if (ext.startsWith('.')) ext = ext.slice(1)
            ext = ext.replace(/\s+/g, '').replace(/[^a-z0-9+_-]/g, '')
            if (!ext) return
            const record = state.additionalSuffixRegistry.get(ext)
            if (!record) return
            if (record.ownerPluginId !== p.id) return
            state.additionalSuffixRegistry.delete(ext)
            console.log(`[Plugin ${p.id}] asp.unregister: 已移除后缀 "${ext}"`)
          } catch (e) {
            console.error(`[Plugin ${p.id}] asp.unregister 失败:`, e)
          }
        },
        unregisterAll: () => {
          try {
            const toRemove: string[] = []
            for (const [ext, record] of state.additionalSuffixRegistry.entries()) {
              if (record && record.ownerPluginId === p.id) toRemove.push(ext)
            }
            for (const ext of toRemove) {
              state.additionalSuffixRegistry.delete(ext)
            }
            if (toRemove.length) {
              console.log(`[Plugin ${p.id}] asp.unregisterAll: 已移除 ${toRemove.length} 个后缀`)
            }
          } catch (e) {
            console.error(`[Plugin ${p.id}] asp.unregisterAll 失败:`, e)
          }
        },
      },
      getCurrentFilePath: () => deps.getCurrentFilePath(),
      getLibraryRoot: () => deps.getLibraryRoot(),
      getEditorValue: () => getSourceTextForPlugin(),
      // ===== AI 写入护栏（插件侧入口）=====
      //
      // 库根由宿主提供（deps.getLibraryRoot），**不接受插件传入**——
      // 否则恶意插件可以传 libraryRoot="/" 让回滚写到库外。
      aiGuardList: async (limit?: number) => {
        const root = await deps.getLibraryRoot()
        if (!root) throw new Error('当前未打开任何库')
        return await invoke('ai_guard_list', { libraryRoot: root, limit: limit ?? 20 })
      },
      aiGuardRollbackLast: async (opts?: { path?: string; confirm?: boolean }) => {
        const root = await deps.getLibraryRoot()
        if (!root) throw new Error('当前未打开任何库')
        const list = (await invoke('ai_guard_list', { libraryRoot: root, limit: 20 })) as {
          items?: Array<{ id: string; path?: string; operation?: string }>
        }
        const items = Array.isArray(list?.items) ? list.items : []
        if (!items.length) throw new Error('没有可回滚的 AI 写入')
        const want = opts?.path ? String(opts.path).replace(/\\/g, '/') : ''
        const target = (want ? items.find((it: any) => it && String(it.path).replace(/\\/g, '/') === want) : null) || items[0]
        const res = (await invoke('ai_guard_restore', {
          libraryRoot: root,
          snapshotId: target.id,
          confirm: opts?.confirm !== false,
        })) as { content?: string | null; deleted?: boolean; path?: string }
        // 回滚后把内容同步回编辑器
        if (res && typeof res.content === 'string') {
          try {
            const ed = deps.getEditor()
            if (ed) {
              applyTextEditToTextarea(ed, 0, String(ed.value || '').length, res.content, { preserveSelection: true })
              deps.markDirtyAndRefresh()
              if (deps.isPreviewMode()) void deps.renderPreview()
              else if (deps.isWysiwyg()) deps.scheduleWysiwygRender()
            }
          } catch {}
        }
        return res
      },
      // ===== AI 可见范围（全应用统一的目录排除规则）=====
      //
      // 规则只有一份：在 Rust 的 `flymd_mcp::config::McpConfig` 里，MCP 服务器、
      // 桌面应用的 Rust 命令、这里全都走它。插件**不需要**自己实现一遍匹配逻辑，
      // 也不允许自己指定库根——库根由宿主提供。
      //
      // 配置位置：`<库根>/.flymd/ai-scope.json`（旧名 `mcp.json` 继续生效）。
      getAiScope: async () => {
        const root = await deps.getLibraryRoot()
        if (!root) throw new Error('当前未打开任何库')
        const res = (await invoke('flymd_ai_scope', { libraryRoot: root })) as {
          excluded?: string[]
          allowed?: string[]
        }
        return {
          excluded: Array.isArray(res?.excluded) ? res.excluded : [],
          allowed: Array.isArray(res?.allowed) ? res.allowed : [],
        }
      },
      /**
       * 批量判定哪些库内相对路径被排除。返回**被排除**的子集。
       * 判定在 Rust 侧做（一次 IPC 判一批），插件侧零规则副本。
       */
      filterAiExcludedPaths: async (paths: string[]) => {
        const root = await deps.getLibraryRoot()
        if (!root) throw new Error('当前未打开任何库')
        const list = Array.isArray(paths) ? paths.map((x) => String(x || '')) : []
        if (!list.length) return []
        const res = (await invoke('flymd_ai_scope_filter', {
          libraryRoot: root,
          paths: list,
        })) as { blocked?: string[] }
        return Array.isArray(res?.blocked) ? res.blocked : []
      },
      // ===== 库内受限读写 =====
      //
      // 插件原本要读写库内文件只能调 `read_text_file_any` / `write_text_file_any`，
      // 但那两个命令在插件 denylist 里（它们接受任意绝对路径，等于让插件以应用
      // 权限读写全盘）。这里给出**库根约束**的替代入口：
      // - 路径必须是库内相对路径，越界一律拒绝
      // - 落在被排除目录里的路径拒绝读写（AI 不该看见的地方，插件也不该碰）
      // - 写入前留护栏快照，可回滚
      readLibraryFile: async (relPath: string) => {
        const root = await deps.getLibraryRoot()
        if (!root) throw new Error('当前未打开任何库')
        const rel = normalizeLibraryRelPath(relPath)
        if (!rel) throw new Error('路径必须是库内相对路径')
        await assertPathAiVisible(root, rel)
        const abs = joinPath(root, rel)
        try {
          return await readTextFileAnySafe(abs)
        } catch {
          return null
        }
      },
      writeLibraryFile: async (relPath: string, content: string) => {
        const root = await deps.getLibraryRoot()
        if (!root) throw new Error('当前未打开任何库')
        const rel = normalizeLibraryRelPath(relPath)
        if (!rel) throw new Error('路径必须是库内相对路径')
        await assertPathAiVisible(root, rel)
        const abs = joinPath(root, rel)
        const text = String(content ?? '')

        let before: string | null = null
        try {
          before = await readTextFileAnySafe(abs)
        } catch {
          before = null
        }
        // 写入留快照：可回滚
        await invoke('ai_guard_snapshot', {
          libraryRoot: root,
          path: abs,
          newContent: text,
          beforeContent: before,
          operation: 'plugin_library_write',
          actor: 'plugin',
          reason: null,
        })
        const dir = abs.replace(/[\\/][^\\/]*$/, '')
        if (dir && dir !== abs) {
          try {
            await mkdir(dir as any, { recursive: true } as any)
          } catch {}
        }
        await writeTextFileAnySafe(abs, text)
      },
      setEditorValue: (v: string) => {
        try {
          const ed = deps.getEditor()
          if (!ed) return
          scheduleGuardSnapshot(String(ed.value || ''), String(v ?? ''), 'plugin_set_editor')
          applyTextEditToTextarea(
            ed,
            0,
            String(ed.value || '').length,
            v,
            { preserveSelection: true },
          )
          deps.markDirtyAndRefresh()
          if (deps.isPreviewMode()) {
            void deps.renderPreview()
          } else if (deps.isWysiwyg()) {
            deps.scheduleWysiwygRender()
          }
        } catch {}
      },
      getSelection: () => getSourceSelectionForPlugin(),
      getSelectedMarkdown: () => getSourceSelectionForPlugin().text,
      getSourceCaretRect: () => getSourceCaretRectForPlugin(),
      getSourceText: () => getSourceTextForPlugin(),
      getFrontMatterRaw: () => getFrontMatterForPlugin(),
      getDocBody: () => getDocBodyForPlugin(),
      getDocMeta: () => getDocMetaForPlugin(),
      getLineText: (lineNumber: number) => getLineTextForPlugin(lineNumber),
      replaceRange: (start: number, end: number, text: string) => {
        try {
          const ed = deps.getEditor()
          if (!ed) return
          const cur = String(ed.value || '')
          const s = Math.max(0, Math.min(cur.length, Number(start) || 0))
          const e = Math.max(s, Math.min(cur.length, Number(end) || 0))
          scheduleGuardSnapshot(cur, cur.slice(0, s) + String(text ?? '') + cur.slice(e), 'plugin_replace_range')
          applyTextEditToTextarea(ed, start, end, text)
          deps.markDirtyAndRefresh()
          if (deps.isPreviewMode()) {
            void deps.renderPreview()
          } else if (deps.isWysiwyg()) {
            deps.scheduleWysiwygRender()
          }
        } catch {}
      },
      insertAtCursor: (text: string) => {
        try {
          const ed = deps.getEditor()
          if (!ed) return
          const s = ed.selectionStart >>> 0
          const e = ed.selectionEnd >>> 0
          const cur = String(ed.value || '')
          const lo = Math.min(s, e)
          const hi = Math.max(s, e)
          scheduleGuardSnapshot(cur, cur.slice(0, lo) + String(text ?? '') + cur.slice(hi), 'plugin_insert_cursor')
          applyTextEditToTextarea(ed, Math.min(s, e), Math.max(s, e), text)
          deps.markDirtyAndRefresh()
          if (deps.isPreviewMode()) {
            void deps.renderPreview()
          } else if (deps.isWysiwyg()) {
            deps.scheduleWysiwygRender()
          }
        } catch {}
      },
      applyLink: async (url: string, label?: string) => {
        try {
          const urlStr = String(url || '').trim()
          if (!urlStr) throw new Error('链接地址不能为空')
          const labelStr = label ? String(label).trim() : ''

          // 所见模式：调用wysiwygV2ApplyLink（关键：会清空storedMarks）
          if (deps.isWysiwyg() && deps.wysiwygV2ApplyLink) {
            await deps.wysiwygV2ApplyLink(urlStr, labelStr || '链接文本')
            return
          }

          // 源码模式：字符串替换
          const ed = deps.getEditor()
          if (!ed) return

          const s = ed.selectionStart >>> 0
          const e = ed.selectionEnd >>> 0
          const a = Math.min(s, e)
          const b = Math.max(s, e)
          const v = String(ed.value || '')

          let finalLabel = labelStr
          if (!finalLabel) {
            const selected = v.slice(a, b).trim()
            finalLabel = selected || '链接文本'
          }

          const md = `[${finalLabel}](${urlStr})`
          applyTextEditToTextarea(ed, a, b, md)

          deps.markDirtyAndRefresh()
          if (deps.isPreviewMode()) {
            void deps.renderPreview()
          } else if (deps.isWysiwyg()) {
            deps.scheduleWysiwygRender()
          }
        } catch (e) {
          console.error(`[Plugin ${p.id}] applyLink 失败:`, e)
          throw e
        }
      },
      readTextFile: async (absPath: string) => {
        try {
          const p2 = String(absPath || '').trim()
          if (!p2) {
            throw new Error('absPath 不能为空')
          }
          return await readTextFile(p2 as any)
        } catch (e) {
          console.error(`[Plugin ${p.id}] readTextFile 失败:`, e)
          throw e
        }
      },
      watchLibrary: async (
        cb: (ev: PluginWatchEvent) => void,
        opt?: PluginWatchOptions,
      ) => {
        const root = await deps.getLibraryRoot()
        if (!root) throw new Error('当前未打开任何库')
        if (typeof cb !== 'function') {
          throw new Error('cb 必须是函数')
        }
        const unwatch = await watchPathsAbs(root, [String(root)], cb, opt)
        let disposed = false
        const disposer = () => {
          try {
            if (disposed) return
            disposed = true
            // unwatch() 类型为 () => void（@tauri-apps/plugin-fs UnwatchFn），
            // 但代码意图是支持返回 Promise 的 disposer。把结果视为 unknown 后
            // 再做 .catch 检查，可同时兼容 void 与 Promise 两种实现。
            const r = unwatch() as unknown
            if (r && typeof (r as any).catch === 'function') {
              ;(r as any).catch(() => {})
            }
          } catch {}
        }
        const list = state.pluginWatchDisposers.get(p.id) || []
        list.push(disposer)
        state.pluginWatchDisposers.set(p.id, list)
        return disposer
      },
      watchPaths: async (
        paths: string | string[],
        cb: (ev: PluginWatchEvent) => void,
        opt?: (PluginWatchOptions & { base?: 'library' | 'absolute' }),
      ) => {
        const root = await deps.getLibraryRoot()
        if (!root) throw new Error('当前未打开任何库')
        if (typeof cb !== 'function') {
          throw new Error('cb 必须是函数')
        }
        const arr = Array.isArray(paths) ? paths : [paths]
        const base = opt?.base === 'absolute' ? 'absolute' : 'library'
        const rootSlash = String(root).replace(/[\\/]+$/, '')
        const sep = rootSlash.includes('\\') ? '\\' : '/'

        const toAbs = (p0: string) => {
          const p2 = String(p0 || '').trim()
          if (!p2) return ''
          if (base === 'absolute') return p2
          if (
            /^[a-zA-Z]:[\\/]/.test(p2) ||
            p2.startsWith('\\\\') ||
            p2.startsWith('/')
          ) {
            return p2
          }
          const rel = p2.replace(/^[/\\]+/, '').replace(/[\\/]+/g, sep)
          return rootSlash + sep + rel
        }

        const absList = arr.map(toAbs).filter(Boolean)
        if (!absList.length) throw new Error('paths 不能为空')

        const unwatch = await watchPathsAbs(root, absList, cb, opt)
        let disposed = false
        const disposer = () => {
          try {
            if (disposed) return
            disposed = true
            // unwatch() 类型为 () => void（@tauri-apps/plugin-fs UnwatchFn），
            // 但代码意图是支持返回 Promise 的 disposer。把结果视为 unknown 后
            // 再做 .catch 检查，可同时兼容 void 与 Promise 两种实现。
            const r = unwatch() as unknown
            if (r && typeof (r as any).catch === 'function') {
              ;(r as any).catch(() => {})
            }
          } catch {}
        }
        const list = state.pluginWatchDisposers.get(p.id) || []
        list.push(disposer)
        state.pluginWatchDisposers.set(p.id, list)
        return disposer
      },
      exists: async (absPath: string) => {
        try {
          const p2 = String(absPath || '').trim()
          if (!p2) return false
          return await exists(p2 as any)
        } catch (e) {
          console.error(`[Plugin ${p.id}] exists 失败:`, e)
          return false
        }
      },
      writeTextFile: async (absPath: string, content: string) => {
        try {
          const p2 = String(absPath || '').trim()
          if (!p2) {
            throw new Error('absPath 不能为空')
          }
          await writeTextFile(p2 as any, String(content ?? ''), {} as any)
        } catch (e) {
          console.error(`[Plugin ${p.id}] writeTextFile 失败:`, e)
          throw e
        }
      },
      ensureDir: async (absPath: string) => {
        try {
          const p2 = String(absPath || '').trim()
          if (!p2) throw new Error('absPath 不能为空')
          await mkdir(p2 as any, { recursive: true } as any)
          return true
        } catch (e) {
          console.error(`[Plugin ${p.id}] ensureDir 失败:`, e)
          return false
        }
      },
      removePath: async (absPath: string, opt?: { recursive?: boolean }) => {
        try {
          const p2 = String(absPath || '').trim()
          if (!p2) throw new Error('absPath 不能为空')
          await remove(p2 as any, { recursive: !!(opt && opt.recursive) } as any)
          return true
        } catch (e) {
          console.error(`[Plugin ${p.id}] removePath 失败:`, e)
          return false
        }
      },
      appendTextFile: async (absPath: string, content: string) => {
        try {
          const p2 = String(absPath || '').trim()
          if (!p2) {
            throw new Error('absPath 不能为空')
          }
          const text = String(content ?? '')
          if (!text) return
          const file = await openFs(p2 as any, {
            write: true,
            create: true,
          } as any)
          try {
            await file.seek(0, SeekMode.End)
            await file.write(new TextEncoder().encode(text))
          } finally {
            try {
              await (file as any).close?.()
            } catch {}
          }
        } catch (e) {
          console.error(`[Plugin ${p.id}] appendTextFile 失败:`, e)
          throw e
        }
      },
      listLibraryFiles: async (opt?: {
        extensions?: string[]
        maxDepth?: number
        includeDirs?: string[]
        excludeDirs?: string[]
      }) => {
        const root = await deps.getLibraryRoot()
        if (!root) {
          throw new Error('当前未打开任何库')
        }
        const base = String(root).replace(/[\\/]+$/, '')
        const allow = new Set(
          (opt?.extensions || ['md', 'markdown']).map((x) =>
            String(x || '').replace(/^\./, '').toLowerCase(),
          ),
        )
        const maxDepth =
          Number.isFinite(opt?.maxDepth) && opt?.maxDepth !== undefined
            ? Math.max(0, Number(opt?.maxDepth))
            : 32
        const includeDirs = normalizeDirPrefixes(opt?.includeDirs)
        const excludeDirs = normalizeDirPrefixes(opt?.excludeDirs)
        const caseInsensitive = isWindowsPath(base)
        const out: Array<{
          path: string
          relative: string
          name: string
          mtime?: number
        }> = []

        const walk = async (dir: string, depth: number) => {
          if (depth < 0) return
          let entries: any[] = []
          try {
            entries = (await readDir(dir, {
              recursive: false,
            } as any)) as any[]
          } catch {
            entries = []
          }
          for (const it of entries || []) {
            const name = String((it as any)?.name || '').trim()
            const full: string =
              typeof (it as any)?.path === 'string' && (it as any)?.path
                ? (it as any)?.path
                : joinPath(dir, name || '')
            let isDir: boolean =
              (it as any)?.isDirectory !== undefined
                ? !!(it as any)?.isDirectory
                : false
            if ((it as any)?.isDirectory === undefined) {
              try {
                const st = (await stat(full as any)) as any
                isDir = !!st?.isDirectory
              } catch {
                isDir = false
              }
            }
            if (isDir) {
              const relDir = normalizeRelative(base, full)
              if (matchDirPrefix(relDir, excludeDirs, caseInsensitive)) {
                continue
              }
              if (!matchIncludeScope(relDir, includeDirs, caseInsensitive)) {
                continue
              }
              await walk(full, depth - 1)
              continue
            }
            const nm =
              name || (full.split(/[\\/]+/).pop() as string) || full
            const ext = (nm.split('.').pop() || '').toLowerCase()
            if (allow.size > 0 && !allow.has(ext)) continue
            const rel = normalizeRelative(base, full)
            if (matchDirPrefix(rel, excludeDirs, caseInsensitive)) continue
            if (
              includeDirs.length > 0 &&
              !matchDirPrefix(rel, includeDirs, caseInsensitive)
            ) {
              continue
            }
            const meta = (it as any)?.metadata
            out.push({
              path: full,
              relative: rel,
              name: nm,
              mtime: toMtimeMs(meta),
            })
          }
        }

        await walk(base, maxDepth)
        out.sort((a, b) =>
          a.relative.localeCompare(b.relative, 'en', {
            sensitivity: 'base',
          }),
        )
        // ===== AI 可见范围过滤 =====
        //
        // 插件自己传的 excludeDirs 只是插件侧的偏好；**全应用统一**的目录排除规则
        // （内置默认 + <库根>/.flymd/ai-scope.json）在这里统一生效——
        // 否则同一个库，RAG 知识库里的模板目录会被检索到，而 MCP 客户端看不到，
        // 两边的 AI 看到的内容就不一样了。
        //
        // 判定在 Rust 侧做（一次 IPC 判一批），规则只有一份实现。
        if (out.length) {
          try {
            const res = (await invoke('flymd_ai_scope_filter', {
              libraryRoot: base,
              paths: out.map((f) => f.relative),
            })) as { blocked?: string[] }
            const blocked = new Set(
              (Array.isArray(res?.blocked) ? res.blocked : []).map((x) =>
                String(x || '').replace(/\\/g, '/').toLowerCase(),
              ),
            )
            if (blocked.size) {
              const kept = out.filter(
                (f) => !blocked.has(String(f.relative || '').replace(/\\/g, '/').toLowerCase()),
              )
              out.length = 0
              out.push(...kept)
            }
          } catch (e) {
            // 判定失败时**保持原样**并记警告：宁可少一条列表，也不要因为一次
            // IPC 抖动就把整个库的枚举结果清空。
            console.warn(`[Plugin ${p.id}] AI 可见范围过滤失败，保留原列表:`, e)
          }
        }
        return out
      },
      getPluginDataDir: async () => {
        const root = await deps.getLibraryRoot()
        if (!root) {
          throw new Error('当前未打开任何库')
        }
        const base = await getAppLocalDataDirCached()
        if (!base) {
          throw new Error('无法获取 AppLocalDataDir')
        }
        const sep = pathSep(base)
        const libraryKey = await hashLibraryKey(root)
        const dir =
          base +
          sep +
          ['flymd', 'plugin-data', p.id, libraryKey].join(sep)
        try {
          if (!(await exists(dir as any))) {
            await mkdir(dir as any, { recursive: true } as any)
          }
        } catch {}
        return dir.replace(/[\\/]+$/, '')
      },
      readFileBinary: async (absPath: string) => {
        try {
          const p2 = String(absPath || '').trim()
          if (!p2) {
            throw new Error('absPath 不能为空')
          }
          const bytes = await readFile(p2 as any)
          if (bytes instanceof Uint8Array) return bytes
          if (Array.isArray(bytes)) return new Uint8Array(bytes as any)
          if ((bytes as any)?.buffer instanceof ArrayBuffer) {
            return new Uint8Array((bytes as any).buffer)
          }
          throw new Error('无法解析文件字节数据')
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] readFileBinary 失败:`,
            e,
          )
          throw e
        }
      },
      // 获取 PDF 页数：供插件在解析前做额度风险提示（不保证所有环境都可用）
      getPdfPageCount: async (
        bytes: Uint8Array | ArrayBuffer | number[],
      ): Promise<number> => {
        try {
          let data: Uint8Array
          if (bytes instanceof Uint8Array) {
            data = bytes
          } else if (bytes instanceof ArrayBuffer) {
            data = new Uint8Array(bytes)
          } else if (Array.isArray(bytes)) {
            data = new Uint8Array(bytes)
          } else if ((bytes as any)?.buffer instanceof ArrayBuffer) {
            data = new Uint8Array((bytes as any).buffer)
          } else {
            throw new Error('bytes 必须是 Uint8Array / ArrayBuffer / number[]')
          }

          const openAndCount = async (): Promise<number> => {
            const pdfjs = await getPdfjsForTools()
            // 先确保 worker 配置齐全：否则 pdfjs-dist 可能直接报 workerSrc 未配置
            const ok = await ensurePdfjsWorkerForTools(pdfjs)
            const getDocOpts: any = { data }
            if (!ok) getDocOpts.disableWorker = true
            const task = (pdfjs as any).getDocument(getDocOpts)
            const doc = (task as any).promise ? await (task as any).promise : await task
            const n = (doc && typeof doc.numPages === 'number') ? doc.numPages : 0
            try { await doc?.destroy?.() } catch {}
            try { await task?.destroy?.() } catch {}
            return (n >>> 0) || 0
          }

          // 某些环境/时序下首次懒加载或初始化可能偶发失败：做一次极轻量重试。
          try {
            return await openAndCount()
          } catch {
            await new Promise<void>((r) => setTimeout(() => r(), 60))
            return await openAndCount()
          }
        } catch (e) {
          console.error(`[Plugin ${p.id}] getPdfPageCount 失败:`, e)
          throw e
        }
      },
      writeFileBinary: async (
        absPath: string,
        bytes: Uint8Array | ArrayBuffer | number[],
      ) => {
        try {
          const p2 = String(absPath || '').trim()
          if (!p2) {
            throw new Error('absPath 不能为空')
          }
          let data: Uint8Array
          if (bytes instanceof Uint8Array) {
            data = bytes
          } else if (bytes instanceof ArrayBuffer) {
            data = new Uint8Array(bytes)
          } else if (Array.isArray(bytes)) {
            data = new Uint8Array(bytes)
          } else if ((bytes as any)?.buffer instanceof ArrayBuffer) {
            data = new Uint8Array((bytes as any).buffer)
          } else {
            throw new Error('bytes 必须是 Uint8Array / ArrayBuffer / number[]')
          }
          await writeFile(p2 as any, data as any, {} as any)
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] writeFileBinary 失败:`,
            e,
          )
          throw e
        }
      },
      openFileByPath: async (path: string) => {
        try {
          await deps.openFileByPath(path)
        } catch (e) {
          console.error('plugin openFileByPath 失败', e)
          throw e
        }
      },
      createStickyNote: async (filePath: string) => {
        try {
          await deps.createStickyNote(filePath)
        } catch (e) {
          console.error('plugin createStickyNote 失败', e)
          throw e
        }
      },
      exportCurrentToPdf: async (target: string) => {
        try {
          await deps.exportCurrentDocToPdf(target)
        } catch (e) {
          console.error('plugin exportCurrentToPdf 失败', e)
          throw e
        }
      },
      // 下载远程文件到当前文档所在目录（或库根目录）
      // 返回 { fullPath, relativePath }，relativePath 适合作为当前文档中的相对引用
      downloadFileToCurrentFolder: async (opt: {
        url: string
        fileName?: string
        subDir?: string
        onConflict?: 'overwrite' | 'renameAuto' | 'error'
      }): Promise<{ fullPath: string; relativePath: string }> => {
        try {
          const urlRaw = (opt && opt.url ? String(opt.url) : '').trim()
          if (!urlRaw) {
            throw new Error('url 不能为空')
          }

          if (!http || typeof http.fetch !== 'function') {
            throw new Error('当前环境不支持下载文件')
          }

          const resp = await http.fetch(urlRaw, {
            method: 'GET',
            responseType: http.ResponseType?.Binary,
          })

          if (
            !resp ||
            !(
              resp.ok === true ||
              (typeof resp.status === 'number' &&
                resp.status >= 200 &&
                resp.status < 300)
            )
          ) {
            const status =
              resp && typeof resp.status === 'number'
                ? resp.status
                : '未知'
            throw new Error(`下载失败（HTTP ${status}）`)
          }

          let data: Uint8Array
          if (resp.data instanceof Uint8Array) {
            data = resp.data
          } else if (Array.isArray(resp.data)) {
            data = new Uint8Array(resp.data as any)
          } else if (resp.arrayBuffer) {
            const buf = await resp.arrayBuffer()
            data = buf ? new Uint8Array(buf) : new Uint8Array()
          } else if (resp.data && typeof resp.data === 'string') {
            const bin = resp.data as string
            const arr = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) {
              arr[i] = bin.charCodeAt(i) & 0xff
            }
            data = arr
          } else {
            throw new Error('下载响应为空')
          }

          const root = await deps.getLibraryRoot()
          if (!root) {
            throw new Error('当前未打开任何库')
          }
          const rootNorm = String(root).replace(/[\\/]+$/, '')
          const current = deps.getCurrentFilePath()

          // 优先使用当前文件所在目录；否则退回库根目录
          let baseDir = rootNorm
          if (current && current.startsWith(rootNorm)) {
            baseDir = current.replace(/[\\/][^\\/]*$/, '')
          }

          const sep = baseDir.includes('\\') ? '\\' : '/'

          // 可选的子目录（例如 images），用于将资源统一归档在当前文档目录下的固定文件夹中
          let targetDir = baseDir
          let relDirForMd = ''
          const subDirRaw =
            opt && typeof opt.subDir === 'string'
              ? opt.subDir.trim()
              : ''
          if (subDirRaw) {
            const cleanSub = subDirRaw
              .replace(/[\\]+/g, '/')
              .replace(/^\/+|\/+$/g, '')
            if (cleanSub) {
              targetDir =
                baseDir + sep + cleanSub.replace(/\//g, sep)
              relDirForMd = cleanSub
            }
          }

          // 若目标子目录不存在，则尝试创建（忽略失败，后续写文件会自行报错）
          try {
            if (targetDir !== baseDir) {
              if (!(await exists(targetDir as any))) {
                await mkdir(targetDir as any, {
                  recursive: true,
                } as any)
              }
            }
          } catch {
            // 目录创建失败时保持静默，由后续写文件报错或回退
          }

          const inferNameFromUrl = () => {
            try {
              const u = new URL(urlRaw)
              const path = u.pathname || ''
              const parts = path.split('/').filter(Boolean)
              if (parts.length) return parts[parts.length - 1]
            } catch {
              // 忽略 URL 解析失败
            }
            const withoutQuery = urlRaw.split(/[?#]/)[0]
            const segs = withoutQuery.split('/').filter(Boolean)
            if (segs.length) return segs[segs.length - 1]
            return 'download'
          }

          const rawName =
            (opt && opt.fileName && String(opt.fileName).trim()) ||
            inferNameFromUrl()

          const safeName =
            String(rawName)
              .trim()
              .replace(/[\\/:*?"<>|]+/g, '_') || 'download'

          const makeFull = (name: string) => targetDir + sep + name

          const onConflict = (opt && opt.onConflict) || 'renameAuto'
          let finalName = safeName
          let fullPath = makeFull(finalName)

          if (onConflict === 'error') {
            if (await exists(fullPath as any)) {
              throw new Error('目标文件已存在：' + fullPath)
            }
          } else if (onConflict === 'renameAuto') {
            if (await exists(fullPath as any)) {
              const dot = safeName.lastIndexOf('.')
              const base =
                dot > 0 ? safeName.slice(0, dot) : safeName
              const ext = dot > 0 ? safeName.slice(dot) : ''
              let idx = 1
              while (idx < 10000) {
                const candidate = `${base}-${idx}${ext}`
                const candidateFull = makeFull(candidate)
                // eslint-disable-next-line no-await-in-loop
                if (!(await exists(candidateFull as any))) {
                  finalName = candidate
                  fullPath = candidateFull
                  break
                }
                idx += 1
              }
            }
          }
          // onConflict === 'overwrite' 时不做额外处理，直接写入覆盖

          await writeFile(fullPath as any, data as any)

          // 生成适合写入 Markdown 的相对路径：
          // - 若指定了子目录，则为 "subDir/fileName"
          // - 否则为裸文件名
          const finalNameNorm = finalName.replace(/\\/g, '/')
          const relativePath = relDirForMd
            ? `${relDirForMd.replace(/\\/g, '/')}/${finalNameNorm}`
            : finalNameNorm
          return { fullPath, relativePath }
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] downloadFileToCurrentFolder 失败:`,
            e,
          )
          throw e
        }
      },
      // 将二进制数据保存到当前文档所在目录（或库根目录）
      // 返回 { fullPath, relativePath }，relativePath 适合作为当前文档中的相对引用
      saveBinaryToCurrentFolder: async (opt: {
        fileName: string
        data: Uint8Array | ArrayBuffer | number[]
        subDir?: string
        onConflict?: 'overwrite' | 'renameAuto' | 'error'
      }): Promise<{ fullPath: string; relativePath: string }> => {
        try {
          if (!opt || !opt.fileName) {
            throw new Error('fileName 不能为空')
          }
          if (!opt.data) {
            throw new Error('data 不能为空')
          }
          const root = await deps.getLibraryRoot()
          if (!root) {
            throw new Error('当前未打开任何库')
          }
          const rootNorm = String(root).replace(/[\\/]+$/, '')
          const current = deps.getCurrentFilePath()

          // 优先使用当前文件所在目录；否则退回库根目录
          let baseDir = rootNorm
          if (current && current.startsWith(rootNorm)) {
            baseDir = current.replace(/[\\/][^\\/]*$/, '')
          }

          const sep = baseDir.includes('\\') ? '\\' : '/'

          let targetDir = baseDir
          let relDirForMd = ''
          const subDirRaw =
            opt && typeof opt.subDir === 'string'
              ? opt.subDir.trim()
              : ''
          if (subDirRaw) {
            const cleanSub = subDirRaw
              .replace(/[\\]+/g, '/')
              .replace(/^\/+|\/+$/g, '')
            if (cleanSub) {
              targetDir =
                baseDir + sep + cleanSub.replace(/\//g, sep)
              relDirForMd = cleanSub
            }
          }

          try {
            if (targetDir !== baseDir) {
              if (!(await exists(targetDir as any))) {
                await mkdir(targetDir as any, {
                  recursive: true,
                } as any)
              }
            }
          } catch {
            // 目录创建失败时保持静默，由后续写文件报错或回退
          }

          const safeName =
            String(opt.fileName)
              .trim()
              .replace(/[\\/:*?"<>|]+/g, '_') || 'file.bin'

          const makeFull = (name: string) => targetDir + sep + name

          const onConflict = opt.onConflict || 'renameAuto'
          let finalName = safeName
          let fullPath = makeFull(finalName)

          if (onConflict === 'error') {
            if (await exists(fullPath as any)) {
              throw new Error('目标文件已存在：' + fullPath)
            }
          } else if (onConflict === 'renameAuto') {
            if (await exists(fullPath as any)) {
              const dot = safeName.lastIndexOf('.')
              const base =
                dot > 0 ? safeName.slice(0, dot) : safeName
              const ext = dot > 0 ? safeName.slice(dot) : ''
              let idx = 1
              while (idx < 10000) {
                const candidate = `${base}-${idx}${ext}`
                const candidateFull = makeFull(candidate)
                // eslint-disable-next-line no-await-in-loop
                if (!(await exists(candidateFull as any))) {
                  finalName = candidate
                  fullPath = candidateFull
                  break
                }
                idx += 1
              }
            }
          }
          // onConflict === 'overwrite' 时不做额外处理，直接写入覆盖

          let bytes: Uint8Array
          if (opt.data instanceof Uint8Array) {
            bytes = opt.data
          } else if (opt.data instanceof ArrayBuffer) {
            bytes = new Uint8Array(opt.data)
          } else if (Array.isArray(opt.data)) {
            bytes = new Uint8Array(opt.data as any)
          } else {
            throw new Error('data 必须是 Uint8Array / ArrayBuffer / number[]')
          }

          await writeFile(fullPath as any, bytes as any)

          const finalNameNorm = finalName.replace(/\\/g, '/')
          const relativePath = relDirForMd
            ? `${relDirForMd.replace(/\\/g, '/')}/${finalNameNorm}`
            : finalNameNorm
          return { fullPath, relativePath }
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] saveBinaryToCurrentFolder 失败:`,
            e,
          )
          throw e
        }
      },
      saveMarkdownToCurrentFolder: async (opt: {
        fileName: string
        content: string
        onConflict?: 'overwrite' | 'renameAuto' | 'error'
      }) => {
        try {
          if (!opt || !opt.fileName) {
            throw new Error('fileName 不能为空')
          }
          const root = await deps.getLibraryRoot()
          if (!root) {
            throw new Error('当前未打开任何库')
          }
          const rootNorm = String(root).replace(/[\\/]+$/, '')
          const current = deps.getCurrentFilePath()

          // 优先使用当前文件所在目录；否则退回库根目录
          let baseDir = rootNorm
          if (current && current.startsWith(rootNorm)) {
            baseDir = current.replace(/[\\/][^\\/]*$/, '')
          }

          const sep = baseDir.includes('\\') ? '\\' : '/'
          const safeName =
            String(opt.fileName)
              .trim()
              .replace(/[\\/:*?"<>|]+/g, '_') || 'document.md'

          const makeFull = (name: string) =>
            baseDir + sep + name

          const onConflict = opt.onConflict || 'renameAuto'
          let finalName = safeName
          let fullPath = makeFull(finalName)

          if (onConflict === 'error') {
            if (await exists(fullPath as any)) {
              throw new Error('目标文件已存在：' + fullPath)
            }
          } else if (onConflict === 'renameAuto') {
            if (await exists(fullPath as any)) {
              const dot = safeName.lastIndexOf('.')
              const base =
                dot > 0 ? safeName.slice(0, dot) : safeName
              const ext = dot > 0 ? safeName.slice(dot) : ''
              let idx = 1
              while (idx < 10000) {
                const candidate = `${base}-${idx}${ext}`
                const candidateFull = makeFull(candidate)
                // eslint-disable-next-line no-await-in-loop
                if (!(await exists(candidateFull as any))) {
                  finalName = candidate
                  fullPath = candidateFull
                  break
                }
                idx += 1
              }
            }
          }
          // onConflict === 'overwrite' 时不做额外处理，直接写入覆盖

          const encoder = new TextEncoder()
          const data = encoder.encode(String(opt.content || ''))
          await writeFile(fullPath as any, data as any)
          return fullPath
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] saveMarkdownToCurrentFolder 失败:`,
            e,
          )
          throw e
        }
      },
      pickDirectory: async (opt?: { defaultPath?: string }) => {
        try {
          if (typeof open !== 'function') {
            alert('目录选择功能需要在桌面版中使用')
            return ''
          }
          const picked = await open({
            directory: true,
            defaultPath:
              opt && opt.defaultPath ? opt.defaultPath : undefined,
          } as any)
          const dir =
            typeof picked === 'string'
              ? picked
              : ((picked as any)?.path || '')
          return dir ? String(dir) : ''
        } catch (e) {
          console.error('plugin pickDirectory 失败', e)
          return ''
        }
      },
      pickDocFiles: async (opt?: { multiple?: boolean }) => {
        try {
          if (typeof open !== 'function') {
            alert('文件打开功能需要在 Tauri 应用中使用')
            return [] as string[]
          }
          const sel = await open({
            multiple: !!(opt && opt.multiple),
            filters: [
              {
                name: 'Markdown',
                extensions: ['md', 'markdown', 'txt'],
              },
            ],
          })
          if (!sel) return [] as string[]
          if (Array.isArray(sel)) {
            return sel.map((x) => String(x || ''))
          }
          return [String(sel)]
        } catch (e) {
          console.error('plugin pickDocFiles 失败', e)
          return [] as string[]
        }
      },
      addContextMenuItem: (config: ContextMenuItemConfig) => {
        try {
          state.pluginContextMenuItems.push({
            pluginId: p.id,
            config,
          })
          return () => {
            try {
              const index = state.pluginContextMenuItems.findIndex(
                (item) =>
                  item.pluginId === p.id &&
                  item.config === config,
              )
              if (index >= 0) {
                state.pluginContextMenuItems.splice(index, 1)
              }
            } catch {}
          }
        } catch {
          return () => {}
        }
      },
      registerAPI: (namespace: string, api: any) => {
        try {
          if (!namespace || typeof namespace !== 'string') {
            console.warn(
              `[Plugin ${p.id}] registerAPI: namespace 必须是非空字符串`,
            )
            return
          }
          const existing = state.pluginAPIRegistry.get(namespace)
          if (existing && existing.pluginId !== p.id) {
            console.warn(
              `[Plugin ${p.id}] registerAPI: 命名空间 "${namespace}" 已被插件 "${existing.pluginId}" 占用，` +
                `请使用不同的命名空间或卸载冲突的插件`,
            )
            return
          }
          state.pluginAPIRegistry.set(namespace, {
            pluginId: p.id,
            api,
          })
          console.log(
            `[Plugin ${p.id}] 已注册 API: ${namespace}`,
          )
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] registerAPI 失败:`,
            e,
          )
        }
      },
      getPluginAPI: (namespace: string) => {
        try {
          if (!namespace || typeof namespace !== 'string') {
            console.warn(
              `[Plugin ${p.id}] getPluginAPI: namespace 必须是非空字符串`,
            )
            return null
          }
          const record = state.pluginAPIRegistry.get(namespace)
          if (!record) return null
          return record.api
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] getPluginAPI 失败:`,
            e,
          )
          return null
        }
      },
      onSelectionChange: (
        listener: ((sel: {
          start: number
          end: number
          text: string
        }) => void) | null,
      ) => {
        try {
          if (!listener) {
            state.pluginSelectionHandlers.delete(p.id)
          } else {
            state.pluginSelectionHandlers.set(p.id, listener)
          }
        } catch {}
      },
      getPreviewElement: () => {
        try {
          const root = deps.getPreviewRoot()
          if (!root) return null
          return root.querySelector(
            '.preview-body',
          ) as HTMLElement | null
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] getPreviewElement 失败:`,
            e,
          )
          return null
        }
      },
      readImageAsDataUrl: async (absPath: string) => {
        try {
          if (typeof readFile !== 'function') {
            throw new Error(
              '读取图片功能需要在 Tauri 应用中使用',
            )
          }
          const abs = String(absPath || '').trim()
          if (!abs) {
            throw new Error('absPath 不能为空')
          }
          const bytes = await readFile(abs as any)
          const mime = (() => {
            const m = abs.toLowerCase().match(/\.([a-z0-9]+)$/)
            switch (m?.[1]) {
              case 'jpg':
              case 'jpeg':
                return 'image/jpeg'
              case 'png':
                return 'image/png'
              case 'gif':
                return 'image/gif'
              case 'webp':
                return 'image/webp'
              case 'bmp':
                return 'image/bmp'
              case 'avif':
                return 'image/avif'
              case 'ico':
                return 'image/x-icon'
              case 'svg':
                return 'image/svg+xml'
              default:
                return 'application/octet-stream'
            }
          })()
          const blob = new Blob([bytes], { type: mime })
          const dataUrl = await new Promise<string>(
            (resolve, reject) => {
              try {
                const fr = new FileReader()
                fr.onerror = () =>
                  reject(fr.error || new Error('读取图片失败'))
                fr.onload = () =>
                  resolve(String(fr.result || ''))
                fr.readAsDataURL(blob)
              } catch (e) {
                reject(e as any)
              }
            },
          )
          return dataUrl
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] readImageAsDataUrl 失败:`,
            e,
          )
          throw e
        }
      },
      saveFileWithDialog: async (opt: {
        filters?: Array<{ name: string; extensions: string[] }>
        data: Uint8Array
        defaultName?: string
      }) => {
        try {
          if (
            typeof save !== 'function' ||
            typeof writeFile !== 'function'
          ) {
            throw new Error(
              '文件保存功能需要在 Tauri 应用中使用',
            )
          }
          if (!opt || !opt.data) {
            throw new Error('缺少 data 参数')
          }
          const target = await save({
            filters:
              opt.filters || [
                { name: '所有文件', extensions: ['*'] },
              ],
            defaultPath: opt.defaultName,
          })
          if (!target) {
            return null
          }
          await writeFile(target as any, opt.data as any)
          return target as string
        } catch (e) {
          console.error(
            `[Plugin ${p.id}] saveFileWithDialog 失败:`,
            e,
          )
          throw e
        }
      },
      // WebDAV 辅助能力：供插件查询配置与订阅同步完成事件
      getWebdavAPI: () => {
        try {
          const anyWin = window as any
          const webdavApi = anyWin && anyWin.__webdavPluginApi
          return webdavApi || null
        } catch {
          return null
        }
      },
    }

    if (isolated) {
      try {
        const { startIsolatedPlugin } = await import('./isolatedPlugin')
        const instance = await startIsolatedPlugin(p, code, deps, ctx)
        state.activePlugins.set(p.id, instance)
        initPluginsMenu()
        return
      } catch (error) {
        deps.pluginNotice(t('ext.isolation.failed', { name: p.name || p.id }), 'err')
        throw error
      }
    }
    // 用 Blob URL 而不是 data: URL 执行插件代码：
    // 发行版 CSP 的 script-src 只放行 'self' 与 blob:（data: 会扩大注入面），
    // data: 模块导入会被 CSP 直接阻断，导致所有插件无法激活。
    // 模块求值完成后立即 revoke，URL 不再可达。
    const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
    let mod: any
    try {
      mod = await import(/* @vite-ignore */ blobUrl)
    } finally {
      try { URL.revokeObjectURL(blobUrl) } catch {}
    }
    try {
      ;(window as any).__pluginCtx__ =
        (window as any).__pluginCtx__ || {}
      ;(window as any).__pluginCtx__[p.id] = ctx
    } catch {}

    if (typeof mod?.activate === 'function') {
      await mod.activate(ctx)
    }
    state.activePlugins.set(p.id, mod)
    // 确保菜单系统已初始化（收纳到菜单或单独按钮）
    try {
      initPluginsMenu()
    } catch {}
  }

  async function deactivatePlugin(id: string): Promise<void> {
    const mod = state.activePlugins.get(id)
    if (!mod) return
    try {
      if (typeof mod?.deactivate === 'function') {
        await mod.deactivate()
      }
    } catch {}
    state.activePlugins.delete(id)
    try {
      state.pluginMenuAdded.delete(id)
      const disposers = state.pluginMenuDisposers.get(id)
      if (disposers && disposers.length) {
        for (const fn of disposers) {
          try { fn() } catch {}
        }
      }
      state.pluginMenuDisposers.delete(id)
    } catch {}
    try {
      const disposers = state.pluginWatchDisposers.get(id)
      if (disposers && disposers.length) {
        for (const fn of disposers) {
          try { fn() } catch {}
        }
      }
      state.pluginWatchDisposers.delete(id)
    } catch {}
    try {
      for (let i = state.pluginContextMenuItems.length - 1; i >= 0; i--) {
        if (state.pluginContextMenuItems[i]?.pluginId === id) {
          state.pluginContextMenuItems.splice(i, 1)
        }
      }
    } catch {}
    try {
      const keysToDelete: string[] = []
      for (const [key, panel] of state.pluginDockPanels.entries()) {
        if (panel.pluginId === id) {
          keysToDelete.push(key)
        }
      }
      for (const key of keysToDelete) {
        state.pluginDockPanels.delete(key)
      }
      deps.updatePluginDockGaps()
    } catch {}
    try {
      const namespacesToRemove: string[] = []
      for (const [namespace, record] of state.pluginAPIRegistry.entries()) {
        if (record.pluginId === id) {
          namespacesToRemove.push(namespace)
        }
      }
      for (const namespace of namespacesToRemove) {
        state.pluginAPIRegistry.delete(namespace)
        console.log(`[Plugin ${id}] 已移除 API: ${namespace}`)
      }
    } catch {}
    try {
      const extsToRemove: string[] = []
      for (const [ext, record] of state.additionalSuffixRegistry.entries()) {
        if (record.ownerPluginId === id) {
          extsToRemove.push(ext)
        }
      }
      for (const ext of extsToRemove) {
        state.additionalSuffixRegistry.delete(ext)
        console.log(`[Plugin ${id}] 已移除后缀: ${ext}`)
      }
    } catch {}
  }

  function getActivePluginModule(id: string): any {
    return state.activePlugins.get(id)
  }

  function getPluginAPI(namespace: string): any | null {
    if (!namespace || typeof namespace !== 'string') return null
    const record = state.pluginAPIRegistry.get(namespace)
    return record?.api ?? null
  }

  function getAdditionalSuffixRule(ext: string): AdditionalSuffixRuleRecord | null {
    try {
      let e = String(ext || '').trim().toLowerCase()
      if (e.startsWith('.')) e = e.slice(1)
      e = e.replace(/\s+/g, '').replace(/[^a-z0-9+_-]/g, '')
      if (!e) return null
      return state.additionalSuffixRegistry.get(e) || null
    } catch {
      return null
    }
  }

  function getAdditionalSuffixFileTreeMeta(): Record<string, AdditionalSuffixFileTreeRule> {
    const out: Record<string, AdditionalSuffixFileTreeRule> = {}
    try {
      for (const rec of state.additionalSuffixRegistry.values()) {
        out[rec.ext] = { show: rec.fileTree.show, icon: rec.fileTree.icon }
      }
    } catch {}
    return out
  }

  function getAdditionalSuffixDialogFilters(): Array<{ name: string; extensions: string[] }> {
    const groups = new Map<string, Set<string>>()
    try {
      for (const rec of state.additionalSuffixRegistry.values()) {
        const name = String(rec.displayName || `.${rec.ext}`) || `.${rec.ext}`
        const set = groups.get(name) || new Set<string>()
        set.add(rec.ext)
        groups.set(name, set)
      }
    } catch {}
    const list: Array<{ name: string; extensions: string[] }> = []
    for (const [name, set] of groups.entries()) {
      const exts = Array.from(set.values())
      if (!exts.length) continue
      list.push({ name, extensions: exts })
    }
    return list
  }

  function getContextMenuItems(): PluginContextMenuItem[] {
    return state.pluginContextMenuItems
  }

  async function openPluginSettings(p: InstalledPlugin): Promise<void> {
    try {
      const mod = state.activePlugins.get(p.id)
      const http = await getHttpClient()
      const ctx = {
        http,
        invoke: pluginInvoke,
        asp: {
          register: (spec: AdditionalSuffixRegisterSpec) => {
            try {
              registerSuffixRulesForOwner(p.id, spec, { log: false })
            } catch (e) {
              console.error(`[Plugin ${p.id}] asp.register 失败:`, e)
            }
          },
          unregister: (rawExt: string) => {
            try {
              let ext = String(rawExt || '').trim().toLowerCase()
              if (ext.startsWith('.')) ext = ext.slice(1)
              ext = ext.replace(/\s+/g, '').replace(/[^a-z0-9+_-]/g, '')
              if (!ext) return
              const record = state.additionalSuffixRegistry.get(ext)
              if (!record) return
              if (record.ownerPluginId !== p.id) return
              state.additionalSuffixRegistry.delete(ext)
            } catch (e) {
              console.error(`[Plugin ${p.id}] asp.unregister 失败:`, e)
            }
          },
          unregisterAll: () => {
            try {
              const toRemove: string[] = []
              for (const [ext, record] of state.additionalSuffixRegistry.entries()) {
                if (record && record.ownerPluginId === p.id) toRemove.push(ext)
              }
              for (const ext of toRemove) state.additionalSuffixRegistry.delete(ext)
            } catch (e) {
              console.error(`[Plugin ${p.id}] asp.unregisterAll 失败:`, e)
            }
          },
        },
        storage: {
          get: async (key: string) => {
            try {
              const store = deps.getStore()
              if (!store) return null
              const all =
                ((await store.get('plugin:' + p.id)) as any) || {}
              return await hydratePluginConfig(p.id, key, all[key])
            } catch {
              return null
            }
          },
          set: async (key: string, value: any) => {
            try {
              const store = deps.getStore()
              if (!store) return
              const all =
                ((await store.get('plugin:' + p.id)) as any) || {}
              all[key] = await stripPluginConfig(p.id, key, value)
              await store.set('plugin:' + p.id, all)
              await store.save()
            } catch {}
          },
        },
        ui: {
          notice: (
            msg: string,
            level?: 'ok' | 'err',
            ms?: number,
          ) => deps.pluginNotice(msg, level, ms),
          showNotification: (
            message: string,
            options?: {
              type?: 'success' | 'error' | 'info'
              duration?: number
              onClick?: () => void
            },
          ) => {
            try {
              const opt = options || {}
              let notifType: NotificationType = 'plugin-success'
              if (opt.type === 'error') notifType = 'plugin-error'
              else if (opt.type === 'info') notifType = 'extension'
              else notifType = 'plugin-success'
              return NotificationManager.show(
                notifType,
                message,
                opt.duration,
                opt.onClick,
              )
            } catch (err) {
              console.error(
                '[Plugin] showNotification 失败',
                err,
              )
              return ''
            }
          },
          hideNotification: (id: string) => {
            try {
              NotificationManager.hide(id)
            } catch (err) {
              console.error(
                '[Plugin] hideNotification 失败',
                err,
              )
            }
          },
          confirm: async (m: string) => {
            try {
              return await deps.confirmNative(m, '确认')
            } catch {
              return false
            }
          },
        },
        getEditorValue: () => {
          const ed = deps.getEditor()
          return ed?.value ?? ''
        },
        setEditorValue: (v: string) => {
          try {
            const ed = deps.getEditor()
            if (!ed) return
            applyTextEditToTextarea(
              ed,
              0,
              String(ed.value || '').length,
              v,
              { preserveSelection: true },
            )
            deps.markDirtyAndRefresh()
            if (deps.isPreviewMode()) {
              void deps.renderPreview()
            } else if (deps.isWysiwyg()) {
              deps.scheduleWysiwygRender()
            }
          } catch {}
        },
      }
      if (mod && typeof (mod as any).openSettings === 'function') {
        await (mod as any).openSettings(ctx)
      } else {
        deps.pluginNotice(
          t('ext.settings.notProvided') ||
            '此扩展未提供设置面板',
          'err',
          1600,
        )
      }
    } catch (err) {
      deps.pluginNotice(
        t('ext.settings.openFail') || '打开扩展设置失败',
        'err',
        2000,
      )
      console.error('[Extensions] 打开扩展设置失败', err)
    }
  }

  function registerBuiltinSuffixRules(
    ownerId: string,
    spec: AdditionalSuffixRegisterSpec,
  ): void {
    try {
      const id = String(ownerId || '').trim()
      if (!id) return
      registerSuffixRulesForOwner(id, spec, { log: true })
    } catch (e) {
      console.error('[ASP] registerBuiltinSuffixRules 失败:', e)
    }
  }

  function unregisterBuiltinSuffixRules(ownerId: string): void {
    try {
      const id = String(ownerId || '').trim()
      if (!id) return
      unregisterSuffixRulesByOwner(id)
    } catch (e) {
      console.error('[ASP] unregisterBuiltinSuffixRules 失败:', e)
    }
  }

  function registerBuiltinAPI(
    namespace: string,
    ownerId: string,
    api: any,
  ): void {
    try {
      const ns = String(namespace || '').trim()
      const id = String(ownerId || '').trim()
      if (!ns || !id || !api) return
      const existing = state.pluginAPIRegistry.get(ns)
      if (existing && existing.pluginId !== id) {
        console.warn(
          `[ASP] registerBuiltinAPI: 命名空间 "${ns}" 已被 "${existing.pluginId}" 占用，跳过`,
        )
        return
      }
      state.pluginAPIRegistry.set(ns, { pluginId: id, api })
    } catch (e) {
      console.error('[ASP] registerBuiltinAPI 失败:', e)
    }
  }

  return {
    activatePlugin,
    deactivatePlugin,
    getActivePluginModule,
    getPluginAPI,
    getAdditionalSuffixRule,
    getAdditionalSuffixFileTreeMeta,
    getAdditionalSuffixDialogFilters,
    getContextMenuItems,
    openPluginSettings,
    registerBuiltinSuffixRules,
    unregisterBuiltinSuffixRules,
    registerBuiltinAPI,
    notifySelectionChangeForPlugins: () => notifySelectionChangeForPluginsRef?.(),
  }
}
