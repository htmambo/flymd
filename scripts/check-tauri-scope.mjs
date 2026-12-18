// Tauri 能力面门禁:断言 src-tauri/tauri.conf.json 的内联 capability 中
// 不存在「全盘通配」授权。
//
// 背景(2026-12 安全审计):本仓库**没有** src-tauri/capabilities/ 目录——Tauri 2 的
// fs/http 授权内联在 tauri.conf.json 的 app.security.capabilities(唯一一处),
// 所以本门禁只需检查该文件。
//
// 曾经的静态通配授权:
//   - fs:allow-* 的 scope 为 ["**"]  → 渲染层(以及与宿主同 realm 的插件代码)
//     可通过 @tauri-apps/plugin-fs 读写任意路径;这使 Rust 侧
//     ensure_path_in_library_scope 的库范围校验形同虚设
//     (src/core/fsSafe.ts 首选 plugin-fs,失败才回退到受校验的 Rust 命令)。
//   - fs:allow-home-read-recursive / fs:allow-home-write-recursive /
//     fs:allow-desktop-* / fs:allow-document-* → 递归授权整棵用户目录。
//   - assetProtocol.scope.allow 含 "**" → 任意绝对路径可经 asset: 协议读取。
//
// 收敛后的授权模型(见 docs/Task/Active/2026-12-05-security-performance-hardening.md
// 的 R-1.3 / R-1.12):
//   - 库根由 Rust 侧 pick_library_root 命令用原生对话框选定,并在运行时
//     allow_directory 动态授予(tauri::fs::Scope 内部为 Arc<ScopeInner>,
//     allow_directory 对克隆生效,已实测确认)。
//   - 对话框返回的文件路径按需 allow_file 授予。
//   - 静态 scope 只保留应用自身数据目录与常见用户目录的**浅层**条目。
//
// 本脚本无第三方依赖,在 vite build 后由 package.json build 脚本调用。
// 校验失败打印违规项并以 exit 1 退出。

import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const confPath = path.join(projectRoot, 'src-tauri', 'tauri.conf.json')

function fail(msg) {
  console.error(`[check-tauri-scope] FAIL: ${msg}`)
  process.exit(1)
}

// 递归遍历 capability 的 permission 数组,找出所有对象形式的权限项。
// 形如 { identifier: 'fs:allow-read', allow: ['**'] }
function collectPermissionEntries(permissions) {
  const out = []
  if (!Array.isArray(permissions)) return out
  for (const p of permissions) {
    if (p && typeof p === 'object' && typeof p.identifier === 'string') out.push(p)
  }
  return out
}

// 单条 scope 项可能是字符串,也可能带 deny 字段的对象({ path, deny: true })
function scopePathsOf(entry) {
  const list = Array.isArray(entry.allow) ? entry.allow : []
  const paths = []
  for (const item of list) {
    if (typeof item === 'string') {
      paths.push({ path: item, deny: false })
    } else if (item && typeof item === 'object') {
      if (typeof item.url === 'string') paths.push({ path: item.url, deny: false })
      else if (typeof item.path === 'string') paths.push({ path: item.path, deny: !!item.deny })
    }
  }
  return paths
}

// 「全盘通配」判定:
//   - "**"            → 任意深度任意路径
//   - "/**" 或 "C:\**"→ 根下任意路径
//   - 形如 "$HOME/**"  → 整棵用户目录(递归)
const WILDCARD_PATTERNS = [
  { re: /^\*\*$/, label: '"**"（全盘通配）' },
  { re: /^([A-Za-z]:)?[\\/]\*\*$/, label: '根目录通配（"/**"）' },
  { re: /^\$HOME[\\/]\*\*$/i, label: '"$HOME/**"（整棵用户目录）' },
]

// assetProtocol 只需禁掉「全盘」——图片所在的常见目录($DOCUMENT/$PICTURE/$DOWNLOAD)
// 递归授权是 Markdown 编辑器的正当需求;但整棵 $HOME 与 "**" 不可接受。
const ASSET_WILDCARD_PATTERNS = [
  { re: /^\*\*$/, label: '"**"（全盘通配）' },
  { re: /^([A-Za-z]:)?[\\/]\*\*$/, label: '根目录通配（"/**"）' },
  { re: /^\$HOME[\\/]\*\*$/i, label: '"$HOME/**"（整棵用户目录）' },
]

function isWildcard(p, table) {
  return (table || WILDCARD_PATTERNS).find((w) => w.re.test(p))
}

// 完全禁止的递归权限(即便 scope 收窄,这些权限本身也授权了整棵目录)
const FORBIDDEN_RECURSIVE_PERMISSIONS = [
  'fs:allow-home-read-recursive',
  'fs:allow-home-write-recursive',
  'fs:allow-desktop-read-recursive',
  'fs:allow-desktop-write-recursive',
  'fs:allow-document-read-recursive',
  'fs:allow-document-write-recursive',
  'fs:allow-download-read-recursive',
  'fs:allow-download-write-recursive',
]

const RECURSIVE_TEMP_PATTERNS = [
  { re: /^\$TEMP[\\/]\*\*$/i, label: '"$TEMP/**"（整棵临时目录）' },
]

function isRecursiveTemp(p) {
  return RECURSIVE_TEMP_PATTERNS.find((w) => w.re.test(p))
}

let conf
try {
  conf = JSON.parse(readFileSync(confPath, 'utf8'))
} catch (e) {
  fail(`无法解析 ${confPath}:${e}`)
}

const security = conf?.app?.security
if (!security) fail('tauri.conf.json 缺少 app.security')

const violations = []


// ---- 0. 收集所有需要检查的 capability 来源 ----
// 本仓库当前**没有** src-tauri/capabilities/ 目录（授权内联在 tauri.conf.json），
// 但 Tauri 2 的标准位置就是那个目录——将来有人新增 capability 文件时，
// 必须同样被门禁覆盖，否则会出现"门禁绿着、实际授权却放宽了"的情况。
const capabilitySources = []
{
  capabilitySources.push({ label: 'tauri.conf.json 内联', capabilities: Array.isArray(security.capabilities) ? security.capabilities : [] })
  const capabilitiesDir = path.join(projectRoot, 'src-tauri', 'capabilities')
  let entries = []
  try {
    entries = readdirSync(capabilitiesDir).filter((f) => f.endsWith('.json'))
  } catch {
    entries = []
  }
  for (const file of entries) {
    const full = path.join(capabilitiesDir, file)
    let parsed
    try {
      parsed = JSON.parse(readFileSync(full, 'utf8'))
    } catch (e) {
      fail(`无法解析 capability 文件 ${full}:${e}`)
    }
    // capability 文件可能是单个 capability 对象，也可能是 capability 数组
    const list = Array.isArray(parsed) ? parsed : (parsed?.capabilities ? parsed.capabilities : [parsed])
    capabilitySources.push({ label: `src-tauri/capabilities/${file}`, capabilities: list })
  }
}

const extensionEvents = new Set(['core:event:allow-listen', 'core:event:allow-unlisten', 'core:event:allow-emit-to'])

// ---- 1. 各来源的 capability:fs/http 权限不得带全盘通配 scope ----
for (const source of capabilitySources) {
  for (const cap of source.capabilities) {
    const targets = [...(cap.windows ?? []), ...(cap.webviews ?? [])]
    if (targets.some(label => label === '*' || label.startsWith('extension-'))) {
      for (const permission of cap.permissions ?? []) {
        if (!extensionEvents.has(permission)) {
          violations.push(source.label + ' 扩展中继窗口仅允许事件桥权限 ' + cap.identifier)
        }
      }
    }
    const entries = collectPermissionEntries(cap?.permissions)
    for (const entry of entries) {
      if (FORBIDDEN_RECURSIVE_PERMISSIONS.includes(entry.identifier)) {
        violations.push(
          `${source.label} capability "${cap.identifier || '(未命名)'}": 仍授予递归权限 ${entry.identifier}`,
        )
      }
      for (const { path: p, deny } of scopePathsOf(entry)) {
        if (deny) continue
        const w = isWildcard(p)
        if (w) {
          violations.push(
            `${source.label} capability "${cap.identifier || '(未命名)'}": ${entry.identifier} 的 scope 含通配 ${w.label}（${p}）`,
          )
          continue
        }
        if (isRecursiveTemp(p)) violations.push(entry.identifier + ' 禁止授权整个临时目录 ' + p)
      }
    }
  }
}

// ---- 2. assetProtocol.scope 不得含通配 ----
const assetAllow = security?.assetProtocol?.scope?.allow
if (Array.isArray(assetAllow)) {
  for (const item of assetAllow) {
    const p = typeof item === 'string' ? item : (item && typeof item.path === 'string' ? item.path : null)
    if (!p) continue
    const w = isWildcard(p, ASSET_WILDCARD_PATTERNS)
    if (w) {
      violations.push(`assetProtocol.scope.allow 含通配 ${w.label}（${p}）`)
    }
  }
}

// ---- 3. http:default 不得放行明文 http ----
for (const source of capabilitySources) {
  for (const cap of source.capabilities) {
    for (const entry of collectPermissionEntries(cap?.permissions)) {
      if (entry.identifier !== 'http:default') continue
      for (const { path: p, deny } of scopePathsOf(entry)) {
        if (deny) continue
        // http://*:* 形式(去掉 scheme 后仍含 :*)
        if (/^http:\/\//i.test(p)) {
          violations.push(
            `${source.label} capability "${cap.identifier || '(未命名)'}": http:default 放行明文 ${p}`,
          )
        }
      }
    }
  }
}

if (violations.length > 0) {
  console.error('[check-tauri-scope] 检测到能力面过度授权:')
  for (const v of violations) console.error(`  - ${v}`)
  console.error(
    '[check-tauri-scope] 库根等动态授权应通过 Rust 侧 allow_directory 运行时授予,'
      + '不要退回静态 "**" scope(见 docs/Task/Active/2026-12-05-security-performance-hardening.md R-1.12)。',
  )
  process.exit(1)
}

console.log('[check-tauri-scope] OK: tauri.conf.json 内联 capability 无全盘通配授权')
