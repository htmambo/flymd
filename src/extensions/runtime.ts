import {
  mkdir,
  readDir,
  readFile,
  writeFile,
  readTextFile,
  writeTextFile,
  remove,
  rename,
  exists,
  BaseDirectory,
} from '@tauri-apps/plugin-fs'
import type { Store } from '@tauri-apps/plugin-store'
import type { InstallableItem } from './market'
import { PLUGINS_DIR } from '../core/configBackup'
import { getLibraryScope, readLibraryConfig, writeLibraryConfig } from '../core/libraryConfig'
import { logInfo, logDebug } from '../core/logger'
import { raceWithHardBudget } from '../core/hardBudget'
import { runWithConcurrency } from '../core/concurrency'
import {
  sanitizePluginEntryName,
  sanitizePluginId,
  sanitizePluginRelPath,
} from './pluginPath'
import { normalizeSha256Hex, sha256Hex } from '../core/sha256'

// 插件运行时基础：类型 + 目录保证 + 仓库输入解析 + 版本比较 + HTTP 工具 + 更新检测
// 尽量保持无副作用，方便 main.ts 以及其他扩展模块复用

// 插件相关类型
export type PluginPermission = 'fs.read' | 'fs.write' | 'net' | 'ui'

export const PLUGIN_PERMISSIONS: readonly PluginPermission[] = ['fs.read', 'fs.write', 'net', 'ui']

export type PluginManifest = {
  id: string
  name?: string
  version?: string
  author?: string
  description?: string
  main?: string
  minHostVersion?: string
  assets?: string[]
  permissions?: unknown
  // 完整性声明：{ "<插件内相对路径>": "<sha256 十六进制>" }。
  // 声明后安装时逐文件校验，不匹配即中止安装（fail-closed）。
  integrity?: unknown
}

/**
 * 归一化 manifest 的 permissions 声明：只保留已知枚举，拒绝非数组/超长项。
 *
 * 目的不是权限隔离（JS 层可绕过），而是给安装确认与后续的权限审计提供
 * 一个可信的数据源——确认框绝不能使用 manifest 的原始字符串。
 */
export function normalizePluginPermissions(raw: unknown): PluginPermission[] {
  if (!Array.isArray(raw)) return []
  const out = new Set<PluginPermission>()
  for (const item of raw.slice(0, PLUGIN_PERMISSIONS.length)) {
    if (typeof item !== 'string') continue
    if ((PLUGIN_PERMISSIONS as readonly string[]).includes(item)) out.add(item as PluginPermission)
  }
  return Array.from(out)
}

export type InstalledPlugin = {
  id: string
  name?: string
  version?: string
  author?: string
  enabled?: boolean
  showInMenuBar?: boolean
  dir: string
  main: string
  builtin?: boolean
  description?: string
  manifestUrl?: string
  permissions?: PluginPermission[]
  // 安装时实际落盘的主文件摘要（审计用；未校验时为空）
  mainSha256?: string
}

export type InstallPluginOptions = {
  enabled?: boolean
  showInMenuBar?: boolean
  // 安装来源（市场索引）钉死的主文件摘要；与实际下载内容不一致则拒绝安装
  expectedSha256?: string
}

export type PluginUpdateState = {
  manifestUrl: string
  remoteVersion: string
}

// 确保插件根目录存在
export async function ensurePluginsDir(): Promise<void> {
  try {
    await mkdir(PLUGINS_DIR as any, {
      baseDir: BaseDirectory.AppLocalData,
      recursive: true,
    } as any)
  } catch {
    // 目录创建失败时静默忽略，由后续文件操作自行报错
  }
}

// ===== 安装的"先装后切"机制（P-1.3） =====
//
// 为什么需要：旧实现是"先删旧目录 → 再安装"。更新途中网络中断或摘要校验失败时，
// 目录已经被删掉，而 Store 仍指向那个不存在的 dir —— 下次启动激活静默失败，
// 插件进入"装了但永远不工作"的坏状态，而且没有可回滚的旧版本。
//
// 现在的流程：装到暂存目录 → 摘要校验通过 → 切换到正式目录 → 写 Store。
// 任何一步失败，旧版本原地保留，Store 记录也不变。
//
// POSIX 下单个 rename 无法原子替换非空目录（Windows 更复杂），因此切换用
// "旧目录改名 → 新目录改名 → 删旧目录"三步；第二步失败时回滚第一步的改名。

// 暂存/备份目录名带前导点：sanitizePluginId 要求 id 以字母或数字开头，
// 因此 ".staging-<id>" 不可能是任何合法插件 id 的目录名，不会与真实插件撞名。
const PLUGIN_STAGING_PREFIX = '.staging-'
const PLUGIN_BACKUP_PREFIX = '.backup-'

/** 暂存目录：插件的新版本先落在这里。 */
export function pluginStagingDir(pluginId: string): string {
  return `${PLUGINS_DIR}/${PLUGIN_STAGING_PREFIX}${pluginId}`
}

/** 备份目录：切换过程中旧版本临时改名停在这里。 */
export function pluginBackupDir(pluginId: string): string {
  return `${PLUGINS_DIR}/${PLUGIN_BACKUP_PREFIX}${pluginId}`
}

/** 递归删除目录（不存在时静默忽略）。 */
async function removeDirRecursive(dir: string): Promise<void> {
  try {
    const entries = await readDir(dir as any, {
      baseDir: BaseDirectory.AppLocalData,
    } as any)
    for (const e of entries as any[]) {
      const child = `${dir}/${e.name}`
      if (e.isDir) {
        await removeDirRecursive(child)
      } else {
        try {
          await remove(child as any, {
            baseDir: BaseDirectory.AppLocalData,
          } as any)
        } catch {}
      }
    }
  } catch {}
  try {
    await remove(dir as any, {
      baseDir: BaseDirectory.AppLocalData,
    } as any)
  } catch {}
}

/**
 * 把暂存目录切换为正式目录。
 * - 正式目录已存在：先改名为备份目录，再把暂存目录改名过来；
 * - 改名失败：把备份目录改回原名，旧版本完整保留；
 * - 成功后**不删**备份目录：备份要留到 Store 登记成功之后才能清理，
 *   否则"磁盘已切换、记录没写进去"时就没有可回滚的旧版本了。
 *   调用方负责在成功后调用 cleanupPluginBackupDir。
 */
async function promoteStagedDir(
  pluginId: string,
  stagingDir: string,
  finalDir: string,
): Promise<void> {
  const backupDir = pluginBackupDir(pluginId)
  // 清理上次可能残留的备份目录（崩溃恢复）
  await removeDirRecursive(backupDir)

  let hadOld = false
  try {
    hadOld = await exists(finalDir as any, {
      baseDir: BaseDirectory.AppLocalData,
    } as any)
  } catch {
    hadOld = false
  }

  if (hadOld) {
    await rename(finalDir as any, backupDir as any, {
      baseDir: BaseDirectory.AppLocalData,
    } as any)
  }
  try {
    await rename(stagingDir as any, finalDir as any, {
      baseDir: BaseDirectory.AppLocalData,
    } as any)
  } catch (e) {
    // 回滚：旧目录改名回去，保证失败后旧版本仍然可用
    if (hadOld) {
      try {
        await rename(backupDir as any, finalDir as any, {
          baseDir: BaseDirectory.AppLocalData,
        } as any)
      } catch {}
    }
    throw e
  }
}

/** Store 登记成功后清理备份目录（切换已定型，旧版本可以丢弃）。 */
async function cleanupPluginBackupDir(pluginId: string): Promise<void> {
  await removeDirRecursive(pluginBackupDir(pluginId))
}

/**
 * Store 登记失败时的回滚：删掉刚切换上去的新目录，把旧目录改名回来。
 * 失败也不抛错——回滚本身出错时只能靠激活期的摘要复验兜底（fail-closed）。
 */
async function rollbackPromotedDir(
  pluginId: string,
  finalDir: string,
): Promise<void> {
  try {
    await removeDirRecursive(finalDir)
    await rename(pluginBackupDir(pluginId) as any, finalDir as any, {
      baseDir: BaseDirectory.AppLocalData,
    } as any)
  } catch {}
}

// ===== 已安装插件状态管理（仅处理数据结构与持久化，不关心 UI） =====

// 从 Store 中读取已安装插件映射
export async function loadInstalledPlugins(
  store: Store | null,
): Promise<Record<string, InstalledPlugin>> {
  try {
    if (!store) return {}
    const p = await store.get('plugins')
    const obj = p && typeof p === 'object' ? (p as any) : {}
    const map =
      obj?.installed && typeof obj.installed === 'object'
        ? obj.installed
        : {}
    return map as Record<string, InstalledPlugin>
  } catch {
    return {}
  }
}

// 将已安装插件映射写回 Store
export async function saveInstalledPlugins(
  store: Store | null,
  map: Record<string, InstalledPlugin>,
): Promise<void> {
  try {
    if (!store) return
    const old = ((await store.get('plugins')) as any) || {}
    old.installed = map
    await store.set('plugins', old)
    await store.save()
  } catch {
    // 持久化失败时静默忽略，由上层决定是否提示
  }
}

/**
 * 写入 Store 并**把失败抛出来**。
 *
 * 与 saveInstalledPlugins 的区别：后者吞掉异常（老行为，供 UI 层使用）；
 * 安装链路需要知道"登记失败"——磁盘上的新版本已经就位，但记录没写进去，
 * 两者不一致时激活期的摘要复验会拒绝加载，用户看到的是"插件装了却用不了"。
 * 因此安装链路用这个严格版本，失败时回滚目录切换。
 */
async function saveInstalledPluginsStrict(
  store: Store | null,
  map: Record<string, InstalledPlugin>,
): Promise<void> {
  if (!store) return
  const old = ((await store.get('plugins')) as any) || {}
  old.installed = map
  await store.set('plugins', old)
  await store.save()
}

// ===== 扩展启用状态按库隔离 =====
// 持久化库激活时，启用状态覆盖存库内 .flymd/config.json 的 pluginEnable 字段；
// 有效启用 = 库覆盖值 ?? 全局 installed[id].enabled。临时库/无库读写全局（旧行为）。

// 计算每个已安装插件的有效启用状态（库覆盖优先，回落全局）
export async function getEffectivePluginEnableMap(
  map: Record<string, InstalledPlugin>,
): Promise<Record<string, boolean>> {
  const eff: Record<string, boolean> = {}
  let overrides: Record<string, boolean> | null = null
  try {
    const scope = getLibraryScope()
    if (scope.persisted) {
      const cfg = await readLibraryConfig()
      if (cfg?.pluginEnable && typeof cfg.pluginEnable === 'object') {
        overrides = cfg.pluginEnable
      }
    }
  } catch {}
  for (const [id, p] of Object.entries(map || {})) {
    eff[id] = overrides && typeof overrides[id] === 'boolean' ? overrides[id] : !!p?.enabled
  }
  return eff
}

/**
 * 切换插件启用状态（按库语义）：
 * 持久化库 → 写库内 pluginEnable 覆盖（首次以当前全局状态播种全量快照，保证可预期）；
 * 临时库/无库 → 写全局 Store（旧行为）。返回 true 表示已处理。
 */
export async function setPluginEnabledScoped(
  store: Store | null,
  installedMap: Record<string, InstalledPlugin>,
  id: string,
  enabled: boolean,
): Promise<void> {
  try {
    const scope = getLibraryScope()
    if (scope.persisted) {
      const cfg = (await readLibraryConfig()) || {}
      let map = cfg.pluginEnable
      if (!map || typeof map !== 'object') {
        map = {}
        for (const [pid, p] of Object.entries(installedMap || {})) map[pid] = !!p?.enabled
      }
      map = { ...map, [id]: enabled }
      if (await writeLibraryConfig({ pluginEnable: map })) return
    }
  } catch {}
  // 全局回落
  try {
    const p = installedMap[id]
    if (p) {
      p.enabled = enabled
      await saveInstalledPlugins(store, installedMap)
    }
  } catch {}
}

/** 是否为 HTTPS 绝对地址（插件下载只允许 HTTPS）。 */
export function isHttpsUrl(url: unknown): boolean {
  return /^https:\/\//i.test(String(url ?? '').trim())
}

/**
 * 插件下载 URL 的统一守卫：明文 HTTP 一律拒绝。
 *
 * 插件代码安装后以应用权限运行（可读写本机文件、访问网络），明文 HTTP 下载
 * 意味着局域网/运营商劫持即可替换 main.js，属于可直接利用的代码注入面。
 * 抛错而非静默降级：安装失败必须是显式错误。
 */
export function assertHttpsPluginUrl(url: string, what: string): void {
  if (!isHttpsUrl(url)) {
    throw new Error(`扩展安装仅支持 HTTPS 地址（已拒绝明文 HTTP）: ${what}`)
  }
}

/**
 * 解析 manifest 的 integrity 声明：{ "<插件内相对路径>": "<sha256 十六进制>" }。
 * - 路径与 main/assets 走同一套净化；
 * - 摘要格式非法直接抛错：声明了却不可用，等于没有校验；
 * - 条目数受 MAX_PLUGIN_ASSETS 约束，避免超大对象拖慢解析。
 */
export function parsePluginIntegrity(raw: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (raw == null) return out
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest integrity 必须是 { 路径: sha256 } 对象')
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > MAX_PLUGIN_ASSETS) {
    throw new Error(`manifest integrity 条目过多（>${MAX_PLUGIN_ASSETS}）`)
  }
  for (const [rawPath, rawHash] of entries) {
    let rel: string
    try {
      rel = sanitizePluginRelPath(rawPath, '')
    } catch {
      throw new Error(`manifest integrity 含非法路径: ${String(rawPath)}`)
    }
    if (!rel) throw new Error(`manifest integrity 含空路径: ${String(rawPath)}`)
    const hex = normalizeSha256Hex(rawHash)
    if (!hex) {
      throw new Error(
        `manifest integrity 摘要格式非法（需 64 位十六进制）: ${String(rawPath)}`,
      )
    }
    out.set(rel, hex)
  }
  return out
}

// 支持两种输入（均只接受 HTTPS，明文 HTTP 视为无法识别）：
// 1) 直接 HTTPS URL（自动补全 manifest.json）
// 2) GitHub 简写：user/repo[@branch]
export function parseRepoInput(inputRaw: string): {
  type: 'github' | 'https'
  manifestUrl: string
  mainUrl?: string
} | null {
  const input = (inputRaw || '').trim()
  if (!input) return null

  // 直接 HTTPS URL；http:// 落到下面的 null，由调用方给出明确的拒绝原因
  if (isHttpsUrl(input)) {
    let u = input
    if (!/manifest\.json$/i.test(u)) {
      if (!u.endsWith('/')) u += '/'
      u += 'manifest.json'
    }
    return { type: 'https', manifestUrl: u }
  }

  // GitHub 仓库简写：user/repo[@branch]
  const m = input.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.\/-]+))?$/)
  if (m) {
    const user = m[1]
    const repo = m[2]
    const branch = m[3] || 'main'
    const base = `https://raw.githubusercontent.com/${user}/${repo}/${branch}/`
    return { type: 'github', manifestUrl: base + 'manifest.json' }
  }
  return null
}

// 解析手填安装输入：把 "#sha256=<64位十六进制>" 片段从来源地址里摘出来。
//
// 为什么手填入口也要带摘要：
// manifest 与 main.js 是同源同次下载的，manifest 自声明的 integrity 只是"下载内容
// 与自己的声明一致"，攻击者控制来源后两者可同时替换，恒等式恒成立 → 没有跨来源
// 信任锚。用户手填 URL 时同样没有索引钉死值可用，只能由用户自己把期望摘要带上。
//
// 摘要格式非法一律抛错（fail-closed）：宁可让用户改对，也不要猜摘要格式。
export function parseManualInstallInput(inputRaw: string): {
  source: string
  sha256?: string
} {
  const input = String(inputRaw || '').trim()
  const hashIdx = input.indexOf('#')
  if (hashIdx < 0) return { source: input }
  const source = input.slice(0, hashIdx).trim()
  const fragment = input.slice(hashIdx + 1).trim()
  if (!/^sha256=/i.test(fragment)) {
    // 只支持 "#sha256=<64位十六进制>" 一种片段：其余片段会被原样拼进
    // manifest URL 得到一个必然 404 的地址，不如直接说清楚。
    throw new Error('无法识别的地址片段，仅支持 "#sha256=<64位十六进制>"（用于指定期望摘要）')
  }
  const raw = fragment.slice('sha256='.length).trim()
  const hex = normalizeSha256Hex(raw)
  if (!hex) {
    throw new Error('sha256 格式非法（需 64 位十六进制）')
  }
  if (!source) {
    throw new Error('缺少安装来源（"#sha256=…" 之前必须是扩展地址）')
  }
  return { source, sha256: hex }
}

// 安装版本比较：只认数字和点，不做乱七八糟的 semver 扩展
export function compareVersions(a?: string, b?: string): number {
  if (!a || !b) return 0
  const as = String(a).split('.')
  const bs = String(b).split('.')
  const len = Math.max(as.length, bs.length)

  for (let i = 0; i < len; i++) {
    const av = parseInt(as[i] || '0', 10)
    const bv = parseInt(bs[i] || '0', 10)

    if (!Number.isFinite(av) || !Number.isFinite(bv)) {
      const sa = as[i] || ''
      const sb = bs[i] || ''
      if (sa === sb) continue
      return sa > sb ? 1 : -1
    }

    if (av === bv) continue
    return av > bv ? 1 : -1
  }
  return 0
}

// HTTP 客户端封装：统一走 tauri http 插件，可选回退到 fetch 由上层处理
export async function getHttpClient(): Promise<{
  fetch?: any
  Body?: any
  ResponseType?: any
  available?: () => Promise<boolean>
} | null> {
  try {
    const mod: any = await import('@tauri-apps/plugin-http')
    const http = {
      fetch: mod?.fetch,
      Body: mod?.Body,
      ResponseType: mod?.ResponseType,
      // 标记可用：存在 fetch 即视为可用，避免因网络失败误报不可用
      available: async () => true,
    }
    if (typeof http.fetch === 'function') return http
    return null
  } catch {
    return null
  }
}

const HTTP_TEXT_TIMEOUT_MS = 8000
const HTTP_BINARY_TIMEOUT_MS = 30000

/**
 * 插件安装体积上限（网络来源不可信：恶意 manifest 可以指向几百 MB 的 main/assets，
 * 下载会把内存打满、把插件目录写爆）。
 * - manifest 文本按 UTF-16 码元计，1M 字符足够任何真实 manifest；
 * - main 代码 8M 字节（按二进制抓取，见 installPluginFromGitCore）：正常插件远低于此；
 * - 单个资源 8MB；条目数 500（防止 assets 数组刷屏式下载）。
 */
export const MAX_PLUGIN_MANIFEST_CHARS = 1 * 1024 * 1024
export const MAX_PLUGIN_MAIN_CHARS = 8 * 1024 * 1024
export const MAX_PLUGIN_ASSET_BYTES = 8 * 1024 * 1024
export const MAX_PLUGIN_ASSETS = 500
/**
 * 文本抓取的总预算（perf 批次 I）：覆盖 tauri http 主路径 + 浏览器 fetch 回退路径。
 * 真机实测：raw.githubusercontent.com 的 manifest 请求耗时 47,728ms，而单路径预算是
 * 8s —— 两次路径叠加 + 主线程阻塞导致远超预算。改为"一条请求、总预算封顶"。
 */
const HTTP_TEXT_TOTAL_BUDGET_MS = 12000

async function httpFetchWithTimeout(fetcher: any, url: string, init: any, timeoutMs: number): Promise<any> {
  return raceWithHardBudget(Promise.resolve().then(() => fetcher(url, init)), timeoutMs)
}

// 文本抓取：优先 tauri http，失败回退到浏览器 fetch
export async function fetchTextSmart(url: string): Promise<string> {
  const _t0 = Date.now()
  try {
    return await raceWithHardBudget(fetchTextSmartInner(url), HTTP_TEXT_TOTAL_BUDGET_MS)
  } finally {
    const cost = Date.now() - _t0
    if (cost >= 1000) {
      try {
        logInfo('[诊断] fetchTextSmart 慢请求', { url: String(url).slice(0, 120), 耗时ms: cost })
      } catch {}
    }
  }
}

async function fetchTextSmartInner(url: string): Promise<string> {
  const _t0 = Date.now()
  const _mark = (at: string) => {
    try { logDebug('[诊断] fetchTextSmart 分段', { url: String(url).slice(0, 120), 阶段: at, 累计ms: Date.now() - _t0 }) } catch {}
  }
  try {
    const http = await getHttpClient()
    _mark('httpClient就绪')
    if (http && http.fetch) {
      const resp = await httpFetchWithTimeout(http.fetch, url, {
        method: 'GET',
        responseType: http.ResponseType?.Text,
      }, HTTP_TEXT_TIMEOUT_MS)
      _mark('tauri http 返回')
      if (
        resp &&
        (resp.ok === true ||
          (typeof resp.status === 'number' &&
            resp.status >= 200 &&
            resp.status < 300))
      ) {
        const text =
          typeof resp.text === 'function'
            ? await resp.text()
            : (resp.data || '')
        return String(text || '')
      }
    }
  } catch {
    // 回退到原始 fetch
    _mark('tauri http 失败')
  }
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = ctl ? window.setTimeout(() => ctl.abort(), HTTP_TEXT_TIMEOUT_MS) : undefined
  try {
    const r2 = await fetch(url, { signal: ctl?.signal } as any)
    if (!r2.ok) throw new Error(`HTTP ${r2.status}`)
    return await r2.text()
  } finally {
    if (timer != null) window.clearTimeout(timer)
  }
}

// 二进制抓取：同样优先 tauri http，再回退到 fetch
export async function fetchBinarySmart(url: string): Promise<Uint8Array> {
  try {
    const http = await getHttpClient()
    if (http && http.fetch) {
      const resp = await httpFetchWithTimeout(http.fetch, url, {
        method: 'GET',
        responseType: http.ResponseType?.Binary,
      }, HTTP_BINARY_TIMEOUT_MS)
      if (
        resp &&
        (resp.ok === true ||
          (typeof resp.status === 'number' &&
            resp.status >= 200 &&
            resp.status < 300))
      ) {
        if (resp.data instanceof Uint8Array) return resp.data
        if (Array.isArray(resp.data)) return new Uint8Array(resp.data)
        if (resp.arrayBuffer) {
          const buf = await resp.arrayBuffer()
          if (buf) return new Uint8Array(buf)
        }
        if (resp.data && typeof resp.data === 'string') {
          const binaryString = resp.data as string
          const arr = new Uint8Array(binaryString.length)
          for (let i = 0; i < binaryString.length; i++) {
            arr[i] = binaryString.charCodeAt(i) & 0xff
          }
          return arr
        }
      }
    }
  } catch {
    // 回退到原始 fetch
  }
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = ctl ? window.setTimeout(() => ctl.abort(), HTTP_BINARY_TIMEOUT_MS) : undefined
  try {
    const r2 = await fetch(url, { signal: ctl?.signal } as any)
    if (!r2.ok) throw new Error(`HTTP ${r2.status}`)
    const buf = await r2.arrayBuffer()
    return new Uint8Array(buf)
  } finally {
    if (timer != null) window.clearTimeout(timer)
  }
}

// 解析已安装扩展对应的 manifest URL：
// 1) 优先使用存储在插件记录中的 manifestUrl
// 2) 否则尝试在市场列表中找到对应条目并还原出 manifest.json 地址
export function resolvePluginManifestUrl(
  p: InstalledPlugin,
  market: InstallableItem[],
): string | null {
  // 历史记录里可能存着 http:// 的 manifestUrl：更新检查同样拒绝明文来源
  if (p.manifestUrl && isHttpsUrl(p.manifestUrl)) return p.manifestUrl
  if (!market.length) return null
  for (const it of market) {
    if (!it || it.id !== p.id) continue
    const ref =
      it.install && typeof it.install.ref === 'string'
        ? it.install.ref
        : ''
    if (!ref) return null
    const parsed = parseRepoInput(ref)
    return parsed?.manifestUrl || null
  }
  return null
}

// 从市场索引中取出某个已安装插件的**钉死摘要**（跨来源信任锚）。
//
// 为什么更新链路必须走这里：
// - 首次安装由扩展面板把索引里的 install.sha256 传给安装核心；
// - 更新链路过去**没有**传，导致安装核心只能退化为 manifest 自声明的 integrity。
//   但 manifest 与 main.js 是同源同次下载的：攻击者控制仓库/CDN 后两者可同时替换，
//   "摘要一致"的恒等式恒成立，等于没有校验。
//
// 因此：索引里取不到钉死摘要时**必须抛错拒绝更新**，不允许回退到 manifest 自声明值。
// 插件已被下架/改名（索引里查不到）同样拒绝——无校验地安装是更坏的结果。
export function resolvePinnedUpdateSha256(
  p: { id: string },
  market: InstallableItem[],
): string {
  const item = (market || []).find((it) => it && it.id === p.id)
  if (!item) {
    throw new Error(
      `插件 "${p.id}" 已不在扩展市场索引中，已拒绝更新（无法取得钉死摘要，不做无校验安装）`,
    )
  }
  const pinned = normalizeSha256Hex(item.install?.sha256)
  if (!pinned) {
    throw new Error(
      `扩展市场索引未钉死 "${p.id}" 的 SHA-256，已拒绝更新（不提供"无摘要也放行"的降级路径）`,
    )
  }
  return pinned
}

// 拉取远端 manifest 并读出 version 字段
export async function fetchRemoteManifestVersion(
  url: string,
): Promise<string | null> {
  try {
    const text = await fetchTextSmart(url)
    // 更新检查同样来自网络：超限直接当作"无更新"，避免内存被单次响应打满
    if (text.length > MAX_PLUGIN_MANIFEST_CHARS) return null
    const json = JSON.parse(text) as PluginManifest
    const v =
      json && typeof json.version === 'string' ? json.version : null
    return v || null
  } catch {
    return null
  }
}

/**
 * 更新检查的并发上限：安装插件较多时，一次性打出几十个 manifest 请求会同时
 * 占满连接与主线程回调。限制在 4 路，总耗时与载荷都不受影响。
 */
export const PLUGIN_UPDATE_CHECK_CONCURRENCY = 4

// 读取已安装扩展的“可更新”状态（只返回有新版本的）
export async function getPluginUpdateStates(
  list: InstalledPlugin[],
  market: InstallableItem[],
): Promise<Record<string, PluginUpdateState>> {
  const res: Record<string, PluginUpdateState> = {}
  const targets = list.filter((p) => !!p.version)
  if (!targets.length) return res
  await runWithConcurrency(targets, PLUGIN_UPDATE_CHECK_CONCURRENCY, async (p) => {
    const url = resolvePluginManifestUrl(p, market)
    if (!url) return
    const remote = await fetchRemoteManifestVersion(url)
    if (!remote) return
    if (compareVersions(remote, p.version) <= 0) return
    res[p.id] = { manifestUrl: url, remoteVersion: remote }
  })
  return res
}

// ===== 插件安装核心逻辑（下载 / 复制文件 + 更新安装映射） =====

// 从远程 Git 仓库 / URL 安装扩展（不处理 UI，仅做 IO 与状态更新）
export async function installPluginFromGitCore(
  inputRaw: string,
  opt: InstallPluginOptions | undefined,
  ctx: {
    appVersion: string
    store: Store | null
  },
): Promise<InstalledPlugin> {
  await ensurePluginsDir()
  // 明文 HTTP 在解析前就给出明确拒绝原因（parseRepoInput 对 http:// 返回 null）
  if (/^http:\/\//i.test(String(inputRaw || '').trim())) {
    throw new Error('扩展安装仅支持 HTTPS 地址（已拒绝明文 HTTP）')
  }
  const parsed = parseRepoInput(inputRaw)
  if (!parsed) {
    throw new Error('无法识别的输入，请输入 HTTPS URL 或 username/repo[@branch]')
  }
  assertHttpsPluginUrl(parsed.manifestUrl, 'manifest.json')
  const manifestText = await fetchTextSmart(parsed.manifestUrl)
  if (manifestText.length > MAX_PLUGIN_MANIFEST_CHARS) {
    throw new Error(`manifest.json 过大（>${MAX_PLUGIN_MANIFEST_CHARS} 字符）`)
  }
  let manifest: PluginManifest
  try {
    manifest = JSON.parse(manifestText) as PluginManifest
  } catch {
    throw new Error('manifest.json 解析失败')
  }
  if (!manifest?.id) throw new Error('manifest.json 缺少 id')
  // id 进入目录路径与 Store key，必须先净化（拒绝 ../、分隔符等）。
  const pluginId = sanitizePluginId(manifest.id)

  // 宿主版本兼容性检查
  if (manifest.minHostVersion) {
    const currentVersion = ctx.appVersion
    const requiredVersion = manifest.minHostVersion
    if (compareVersions(currentVersion, requiredVersion) < 0) {
      throw new Error(
        `此扩展需要 flyMD ${requiredVersion} 或更高版本，当前版本为 ${currentVersion}。\n` +
          `请先升级 flyMD 再安装此扩展。`,
      )
    }
  }

  // 资源清单在下载前先做结构校验：条目过多直接拒绝，避免逐个下载放大攻击面。
  const assetList = Array.isArray(manifest.assets) ? manifest.assets : []
  if (assetList.length > MAX_PLUGIN_ASSETS) {
    throw new Error(`扩展资源条目过多（>${MAX_PLUGIN_ASSETS}）`)
  }

  // 完整性声明同样在下载前解析：格式非法直接拒绝，不做"部分校验"。
  const integrity = parsePluginIntegrity(manifest.integrity)

  async function ensurePluginPath(
    dirPath: string,
    relPath: string,
  ): Promise<void> {
    const parts = relPath.split('/').filter((p) => !!p)
    if (parts.length <= 1) return
    let cur = dirPath
    for (let i = 0; i < parts.length - 1; i++) {
      cur += '/' + parts[i]
      try {
        await mkdir(cur as any, {
          baseDir: BaseDirectory.AppLocalData,
          recursive: true,
        } as any)
      } catch {}
    }
  }

  const mainRel = sanitizePluginRelPath(manifest.main, 'main.js')
  const mainUrl = parsed.manifestUrl.replace(/manifest\.json$/i, '') + mainRel
  assertHttpsPluginUrl(mainUrl, mainRel)
  // 主文件按二进制抓取：摘要必须针对"落盘的原始字节"。文本抓取会剥掉 UTF-8 BOM
  // （Fetch 规范的 TextDecoder 行为），导致摘要与 shasum 对不上，也使浏览器 fetch
  // 与 tauri http 两条回退路径的字节不一致。
  const mainBytes = await fetchBinarySmart(mainUrl)
  if (mainBytes.byteLength > MAX_PLUGIN_MAIN_CHARS) {
    throw new Error(`扩展主文件过大（>${MAX_PLUGIN_MAIN_CHARS} 字节）: ${mainRel}`)
  }

  // ===== 完整性校验（fail-closed）：全部在写盘之前完成 =====
  // 摘要针对"下载内容的原始字节"计算，与 `shasum -a 256 <file>` 一致：
  // 主文件与资源都按二进制抓取，因此 BOM、换行风格、编码都不会影响摘要。
  // 期望值来源有二，冲突即拒绝（两个来源不该给出不同答案）：
  //   1) 市场索引钉死的 expectedSha256（跨来源信任锚）
  //   2) manifest 自身声明的 integrity（覆盖 main 与 assets）
  const pinned = normalizeSha256Hex(opt?.expectedSha256)
  if (opt?.expectedSha256 != null && !pinned) {
    throw new Error('安装来源声明的 sha256 格式非法（需 64 位十六进制）')
  }
  const declaredMain = integrity.get(mainRel)
  if (integrity.size > 0 && !declaredMain) {
    throw new Error(`manifest integrity 未覆盖主文件: ${mainRel}`)
  }
  if (pinned && declaredMain && pinned !== declaredMain) {
    throw new Error('主文件摘要冲突：manifest integrity 与安装来源声明的 sha256 不一致')
  }
  // ===== 兜底：远端来源一个摘要都没有 → 拒绝安装 =====
  // 没有钉死摘要、manifest 也没声明 integrity 时，此前 expectedMain 为 null，
  // 下面的 `if (expectedMain && ...)` 直接不成立 → **完全不校验**就放行。
  //
  // 注意这只针对远端安装（本函数）：本地安装走 installPluginFromLocalCore，
  // 本地目录没有跨来源信任锚是设计如此，其"落盘后自算 mainSha256"的语义不变。
  const expectedMain = pinned || declaredMain || null
  if (!expectedMain) {
    throw new Error(
      '安装来源未提供可校验的 SHA-256 摘要，已拒绝安装（远端安装必须带钉死摘要，或由 manifest 声明完整性）',
    )
  }
  const mainSha256 = sha256Hex(mainBytes)
  if (mainSha256 !== expectedMain) {
    throw new Error(
      `扩展主文件 SHA-256 校验失败: ${mainRel}（期望 ${expectedMain}，实际 ${mainSha256}）`,
    )
  }

  // ===== 落盘：先写暂存目录，校验通过后再切换到正式目录 =====
  // 目录切换前不碰正式目录：失败时旧版本原地保留，不会出现
  // "目录已删、Store 仍指向不存在的 dir"的坏状态（见 promoteStagedDir 注释）。
  const dir = `${PLUGINS_DIR}/${pluginId}`
  const stagingDir = pluginStagingDir(pluginId)
  // 清理上次崩溃残留的暂存目录
  await removeDirRecursive(stagingDir)
  await mkdir(stagingDir as any, {
    baseDir: BaseDirectory.AppLocalData,
    recursive: true,
  } as any)
  try {
    await writeTextFile(
      `${stagingDir}/manifest.json` as any,
      JSON.stringify(manifest, null, 2),
      { baseDir: BaseDirectory.AppLocalData } as any,
    )
    // 按字节落盘，保证"校验过的字节"与"落盘的字节"完全一致
    await writeFile(`${stagingDir}/${mainRel}` as any, mainBytes, {
      baseDir: BaseDirectory.AppLocalData,
    } as any)

    // 下载资源文件。
    // 下载失败沿用旧行为（告警后跳过）；但摘要不匹配必须中止整个安装：
    // 已落盘的文件不会被登记进 Store，因此不会被激活，残留目录是惰性的。
    const assetBase = parsed.manifestUrl.replace(/manifest\.json$/i, '')
    for (const raw of assetList) {
      let rel: string
      try {
        rel = sanitizePluginRelPath(raw, '')
      } catch (e) {
        console.warn(`[Extensions] 跳过非法资源路径: ${String(raw)}`, e)
        continue
      }
      if (!rel) continue
      const assetUrl = assetBase + rel
      assertHttpsPluginUrl(assetUrl, rel)
      let data: Uint8Array
      try {
        await ensurePluginPath(stagingDir, rel)
        data = await fetchBinarySmart(assetUrl)
      } catch (e) {
        console.warn(`[Extensions] 资源下载失败: ${rel}`, e)
        continue
      }
      if (data.byteLength > MAX_PLUGIN_ASSET_BYTES) {
        console.warn(`[Extensions] 跳过超限资源: ${rel} (${data.byteLength} bytes)`)
        continue
      }
      const expectedAsset = integrity.get(rel)
      if (expectedAsset) {
        const actual = sha256Hex(data)
        if (actual !== expectedAsset) {
          throw new Error(
            `扩展资源 SHA-256 校验失败: ${rel}（期望 ${expectedAsset}，实际 ${actual}）`,
          )
        }
      }
      try {
        await writeFile(`${stagingDir}/${rel}` as any, data, {
          baseDir: BaseDirectory.AppLocalData,
        } as any)
      } catch (e) {
        console.warn(`[Extensions] 资源写入失败: ${rel}`, e)
      }
    }
  } catch (e) {
    // 暂存目录里的半成品没有意义，直接清掉；正式目录未被动过。
    await removeDirRecursive(stagingDir)
    throw e
  }

  const enabled =
    opt && typeof opt.enabled === 'boolean' ? opt.enabled : true
  const showInMenuBar =
    opt && typeof opt.showInMenuBar === 'boolean' ? opt.showInMenuBar : false

  const record: InstalledPlugin = {
    id: pluginId,
    name: manifest.name,
    version: manifest.version,
    author: manifest.author,
    enabled,
    showInMenuBar, // 新安装默认收纳到"插件"菜单，更新时由上层传入保持用户配置
    dir,
    main: mainRel,
    description: manifest.description,
    manifestUrl: parsed.manifestUrl,
    permissions: normalizePluginPermissions(manifest.permissions),
    mainSha256,
  }

  // 切换目录：只有校验全部通过、且切换成功后，才登记到 Store。
  // Store 登记失败（抛错）时把旧目录改名回去，保证磁盘与记录一致。
  await promoteStagedDir(pluginId, stagingDir, dir)
  try {
    const map = await loadInstalledPlugins(ctx.store)
    map[pluginId] = record
    await saveInstalledPluginsStrict(ctx.store, map)
  } catch (e) {
    console.warn('[Extensions] 安装后写入 Store 失败，回滚目录切换', e)
    await rollbackPromotedDir(pluginId, dir)
    throw e
  }
  // 记录已就位，旧版本备份可以丢弃
  await cleanupPluginBackupDir(pluginId)
  return record
}

// 从本地文件夹安装扩展（源目录在外部文件系统，目标写入 AppLocalData）
export async function installPluginFromLocalCore(
  sourcePath: string,
  opt: InstallPluginOptions | undefined,
  ctx: {
    appVersion: string
    store: Store | null
  },
): Promise<InstalledPlugin> {
  await ensurePluginsDir()

  // 读取 manifest.json
  const manifestPath = `${sourcePath}/manifest.json`
  let manifestText: string
  try {
    manifestText = await readTextFile(manifestPath)
  } catch {
    throw new Error('未找到 manifest.json 文件')
  }

  let manifest: PluginManifest
  try {
    manifest = JSON.parse(manifestText) as PluginManifest
  } catch {
    throw new Error('manifest.json 解析失败')
  }

  if (!manifest?.id) throw new Error('manifest.json 缺少 id')
  // id 进入目录路径与 Store key，必须先净化（拒绝 ../、分隔符等）。
  const pluginId = sanitizePluginId(manifest.id)

  // 宿主版本兼容性检查
  if (manifest.minHostVersion) {
    const currentVersion = ctx.appVersion
    const requiredVersion = manifest.minHostVersion
    if (compareVersions(currentVersion, requiredVersion) < 0) {
      throw new Error(
        `此扩展需要 flyMD ${requiredVersion} 或更高版本，当前版本为 ${currentVersion}。\n` +
          `请先升级 flyMD 再安装此扩展。`,
      )
    }
  }

  // 递归复制源目录到 AppLocalData 下的插件目录
  async function copyDirRecursive(
    src: string,
    dest: string,
    depth = 0,
  ): Promise<void> {
    if (depth > 20) {
      console.warn(`[Extensions] 本地安装目录层级过深，已跳过: ${src}`)
      return
    }
    try {
      await mkdir(dest as any, {
        baseDir: BaseDirectory.AppLocalData,
        recursive: true,
      } as any)
    } catch {}

    const entries = await readDir(src)
    for (const entry of entries as any[]) {
      let name: string
      try {
        name = sanitizePluginEntryName(entry?.name)
      } catch (e) {
        console.warn(`[Extensions] 跳过非法目录条目: ${String(entry?.name)}`, e)
        continue
      }
      if (entry.isSymlink) {
        console.warn(`[Extensions] 跳过符号链接条目: ${src}/${name}`)
        continue
      }
      const srcPath = `${src}/${name}`
      const destPath = `${dest}/${name}`

      if (entry.isDirectory) {
        await copyDirRecursive(srcPath, destPath, depth + 1)
      } else {
        try {
          const content = await readFile(srcPath)
          if (content.byteLength > MAX_PLUGIN_ASSET_BYTES) {
            console.warn(`[Extensions] 跳过超限文件: ${srcPath} (${content.byteLength} bytes)`)
            continue
          }
          await writeFile(destPath as any, content, {
            baseDir: BaseDirectory.AppLocalData,
          } as any)
        } catch (e) {
          console.warn(`复制文件失败: ${srcPath}`, e)
        }
      }
    }
  }

  // 本地安装同样走"先装后切"：复制到暂存目录后再切换，
  // 避免复制中途失败把已有版本覆盖成半成品。
  const dir = `${PLUGINS_DIR}/${pluginId}`
  const stagingDir = pluginStagingDir(pluginId)
  await removeDirRecursive(stagingDir)
  try {
    await copyDirRecursive(sourcePath, stagingDir)
  } catch (e) {
    await removeDirRecursive(stagingDir)
    throw e
  }

  const mainRel = sanitizePluginRelPath(manifest.main, 'main.js')
  // 本地安装没有跨来源信任锚，但仍记录落盘主文件的摘要：
  // 激活期复验据此发现"装完之后被替换"的 main.js（见 pluginHost.readPluginMainCode）。
  let mainSha256: string | undefined
  try {
    const bytes = await readFile(`${stagingDir}/${mainRel}` as any, {
      baseDir: BaseDirectory.AppLocalData,
    } as any)
    mainSha256 = sha256Hex(bytes)
  } catch {
    // 主文件读不到：留空，激活期按"未校验"分支处理
  }

  const enabled =
    opt && typeof opt.enabled === 'boolean' ? opt.enabled : true
  const showInMenuBar =
    opt && typeof opt.showInMenuBar === 'boolean' ? opt.showInMenuBar : false

  const record: InstalledPlugin = {
    id: pluginId,
    name: manifest.name,
    version: manifest.version,
    author: manifest.author,
    enabled,
    showInMenuBar,
    dir,
    main: mainRel,
    description: manifest.description,
    manifestUrl: '', // 本地安装没有 URL
    permissions: normalizePluginPermissions(manifest.permissions),
    mainSha256,
  }

  await promoteStagedDir(pluginId, stagingDir, dir)
  try {
    const map = await loadInstalledPlugins(ctx.store)
    map[pluginId] = record
    await saveInstalledPluginsStrict(ctx.store, map)
  } catch (e) {
    console.warn('[Extensions] 本地安装后写入 Store 失败，回滚目录切换', e)
    await rollbackPromotedDir(pluginId, dir)
    throw e
  }
  await cleanupPluginBackupDir(pluginId)
  return record
}
