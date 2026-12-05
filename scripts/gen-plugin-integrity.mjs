#!/usr/bin/env node
// 为随包插件生成 manifest.integrity 与 index.json 的 install.sha256。
//
// 用法：
//   node scripts/gen-plugin-integrity.mjs                       # 生成/更新（幂等）
//   node scripts/gen-plugin-integrity.mjs --check               # 只校验并报告，不写文件；有问题时退出码 1
//   node scripts/gen-plugin-integrity.mjs --fetch-external      # 额外抓取"外部仓库条目"的主文件摘要并写回 index.json
//
// 摘要口径与 src/extensions/runtime.ts 的安装校验一致：主文件与资源都按二进制抓取，
// 对**原始字节**求 SHA-256，因此与 `shasum -a 256 <file>` 完全一致，
// BOM / 换行风格 / 编码都不影响摘要。
//
// index.json 为"指向本仓库 public/plugins/<dir>/manifest.json"的条目钉死
// install.sha256（主文件摘要）；外部仓库条目的摘要用 --fetch-external 抓取当前上游
// 字节计算并写回（推导规则与 runtime.ts 的 installPluginFromGit 完全一致）。
//
// ⚠️ 安全前提：**索引尚未签名**（PKI 签名不在当前范围）。
// 因此"钉死摘要"的安全性完全依赖 **索引本身可信**——谁能让用户拿到这份索引，
// 谁就能改掉摘要。把索引放到可被篡改的渠道（如可变分支）上，等于放弃这层校验。
// 上游内容变更属于**预期的失败**：需要索引维护者更新摘要后才能放行，
// 绝不允许回退到"无摘要也放行"。
//
// 外部条目摘要会随上游内容漂移：运行 --fetch-external 重新抓取并更新，
// 更新后请一并 review 摘要变化（内容变了就是变了）。

import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGINS_DIR = join(ROOT, 'public', 'plugins')
const INDEX_PATH = join(ROOT, 'index.json')
const CHECK_ONLY = process.argv.includes('--check')
const FETCH_EXTERNAL = process.argv.includes('--fetch-external')
const TODAY = new Date().toISOString().slice(0, 10) + 'T00:00:00Z'

const problems = []
const notes = []
const changes = []

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function sameIntegrity(a, b) {
  if (!isPlainObject(a) || !isPlainObject(b)) return false
  const ka = Object.keys(a).sort()
  const kb = Object.keys(b).sort()
  if (ka.length !== kb.length) return false
  return ka.every((k, i) => k === kb[i] && String(a[k]) === String(b[k]))
}

// ===== 与 src/extensions/runtime.ts / pluginPath.ts 保持一致的推导规则 =====
//
// 这里刻意复制而不是 import：脚本是纯 Node（.mjs），不能直接吃 TS 源码。
// 规则一旦漂移，钉死摘要就会对不上实际下载的字节，安装会在校验步骤失败。

/** 对应 runtime.ts 的 parseRepoInput：ref → manifestUrl。 */
function parseRepoInput(inputRaw) {
  const input = String(inputRaw || '').trim()
  if (!input) return null
  if (/^https:\/\//i.test(input)) {
    let u = input
    if (!/manifest\.json$/i.test(u)) {
      if (!u.endsWith('/')) u += '/'
      u += 'manifest.json'
    }
    return { type: 'https', manifestUrl: u }
  }
  const m = input.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.\/-]+))?$/)
  if (m) {
    const branch = m[3] || 'main'
    const base = `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${branch}/`
    return { type: 'github', manifestUrl: base + 'manifest.json' }
  }
  return null
}

/** 对应 pluginPath.ts 的 sanitizePluginRelPath：只做路径段净化，不做 id 校验。 */
function sanitizeRelPath(raw, fallback = 'main.js') {
  const input = String(raw ?? '').trim().replace(/\\/g, '/')
  if (!input) return fallback
  const parts = input.split('/').filter((p) => p.length > 0)
  if (!parts.length) return fallback
  for (const part of parts) {
    if (
      part === '.' ||
      part === '..' ||
      part.includes(':') ||
      part.includes('\0') ||
      /[\x00-\x1f<>"|?*#]/.test(part) ||
      /%2e|%2f/i.test(part)
    ) {
      throw new Error(`非法相对路径: ${input}`)
    }
  }
  return parts.join('/')
}

/**
 * 在保持原格式的前提下，把 "integrity" 作为最后一个顶层键插入 manifest 文本。
 * 不做整体重排，避免 26 个文件出现与本任务无关的格式 diff。
 */
function insertIntegrityKey(text, integrity) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const closeIdx = text.lastIndexOf('}')
  if (closeIdx < 0) throw new Error('manifest 不是 JSON 对象')
  const head = text.slice(0, closeIdx)
  const tail = text.slice(closeIdx)
  const trimmedHead = head.replace(/\s+$/, '')
  const indentMatch = trimmedHead.match(/\n([ \t]+)\S/)
  const keyIndent = indentMatch ? indentMatch[1] : '  '
  const body = JSON.stringify(integrity, null, 2)
    .split('\n')
    .map((line, i) => (i === 0 ? line : keyIndent + line))
    .join(eol)
  const needsComma = !trimmedHead.endsWith('{')
  return trimmedHead + (needsComma ? ',' : '') + eol + keyIndent + '"integrity": ' + body + eol + tail
}

const pluginDirs = readdirSync(PLUGINS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort()

const plugins = new Map()

for (const dirName of pluginDirs) {
  const dir = join(PLUGINS_DIR, dirName)
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    notes.push(`跳过（无 manifest.json）: ${dirName}`)
    continue
  }
  const manifestText = readFileSync(manifestPath, 'utf8')
  let manifest
  try {
    manifest = JSON.parse(manifestText)
  } catch (e) {
    problems.push(`manifest 解析失败: ${dirName}: ${e.message}`)
    continue
  }
  const id = String(manifest.id || '')
  if (!id) {
    problems.push(`manifest 缺少 id: ${dirName}`)
    continue
  }
  if (id !== dirName) notes.push(`目录名与 id 不一致（按目录名映射索引）: dir=${dirName} id=${id}`)

  const mainRel = String(manifest.main || 'main.js')
  const assetList = Array.isArray(manifest.assets) ? manifest.assets.map(String) : []

  const integrity = {}
  const mainPath = join(dir, mainRel)
  if (!existsSync(mainPath) || !statSync(mainPath).isFile()) {
    problems.push(`主文件缺失: ${dirName}/${mainRel}`)
    continue
  }
  integrity[mainRel] = sha256Hex(readFileSync(mainPath))

  for (const rel of assetList) {
    const p = join(dir, rel)
    if (!existsSync(p) || !statSync(p).isFile()) {
      problems.push(`资源文件缺失: ${dirName}/${rel}`)
      continue
    }
    integrity[rel] = sha256Hex(readFileSync(p))
  }

  plugins.set(dirName, {
    dirName,
    id,
    manifestPath,
    manifestText,
    manifest,
    mainRel,
    assetList,
    integrity,
  })
}

// ===== 写 manifest =====
for (const p of plugins.values()) {
  const current = p.manifest.integrity
  if (current != null && sameIntegrity(current, p.integrity)) continue
  let next
  if (current == null) {
    next = insertIntegrityKey(p.manifestText, p.integrity)
  } else {
    // 已存在但不一致（漂移）：整体重写，字段顺序保持不变
    const obj = { ...p.manifest, integrity: p.integrity }
    next = JSON.stringify(obj, null, 2) + '\n'
    notes.push(`integrity 与文件不一致，已整体重写: ${p.dirName}`)
  }
  changes.push({ file: `public/plugins/${p.dirName}/manifest.json`, kind: current == null ? 'insert' : 'rewrite' })
  if (!CHECK_ONLY) writeFileSync(p.manifestPath, next)
}

// ===== index.json =====
let indexText = ''
let indexJson = null
if (existsSync(INDEX_PATH)) {
  indexText = readFileSync(INDEX_PATH, 'utf8')
  try {
    indexJson = JSON.parse(indexText)
  } catch (e) {
    problems.push(`index.json 解析失败: ${e.message}`)
  }
}

if (indexJson && Array.isArray(indexJson.items)) {
  let touched = false
  for (const item of indexJson.items) {
    const install = item && item.install
    const ref = install && typeof install.ref === 'string' ? install.ref : ''
    const m = ref.match(/\/public\/plugins\/([^/]+)\/manifest\.json$/)
    if (!m) {
      if (install && install.sha256 != null) {
        notes.push(`外部条目带 sha256（无法本地验证，保留原样）: ${item.id}`)
      }
      continue
    }
    const p = plugins.get(m[1])
    if (!p) {
      problems.push(`index.json 指向不存在的随包插件: ${item.id} -> ${m[1]}`)
      continue
    }
    const expected = p.integrity[p.mainRel]
    if (install.sha256 === expected) continue
    if (install.sha256 != null) notes.push(`索引 sha256 与文件不一致，已更新: ${item.id}`)
    install.sha256 = expected
    touched = true
    changes.push({ file: 'index.json', kind: `sha256:${item.id}` })
  }
  if (touched) {
    indexJson.updatedAt = TODAY
    const next = JSON.stringify(indexJson, null, 2) + '\n'
    if (next !== indexText) {
      if (!CHECK_ONLY) writeFileSync(INDEX_PATH, next)
    }
  }
}

// ===== 外部仓库条目：抓取当前上游主文件并钉死摘要 =====
//
// 推导规则必须与 src/extensions/runtime.ts 的 installPluginFromGitCore 完全一致：
//   1) parseRepoInput(ref) → manifestUrl
//   2) mainRel = sanitizePluginRelPath(manifest.main, 'main.js')
//   3) mainUrl = manifestUrl.replace(/manifest\.json$/i, '') + mainRel
// 自造 URL 规则会让钉死摘要对不上实际下载的字节，安装直接失败。
//
// 抓取失败时**保留原样并报告**，绝不写猜测的摘要。
if (FETCH_EXTERNAL && indexJson && Array.isArray(indexJson.items)) {
  let touched = false
  for (const item of indexJson.items) {
    const install = item && item.install
    const ref = install && typeof install.ref === 'string' ? install.ref : ''
    if (!ref) continue
    // 随包插件条目由上面的本地流程处理
    if (/\/public\/plugins\/[^/]+\/manifest\.json$/.test(ref)) continue

    try {
      const parsed = parseRepoInput(ref)
      if (!parsed) {
        problems.push(`外部条目 ref 无法解析（保持原样）: ${item.id} -> ${ref}`)
        continue
      }
      const manifestRes = await fetch(parsed.manifestUrl)
      if (!manifestRes.ok) {
        problems.push(`外部条目 manifest 抓取失败 HTTP ${manifestRes.status}（保持原样）: ${item.id}`)
        continue
      }
      const manifestText = await manifestRes.text()
      let manifest
      try {
        manifest = JSON.parse(manifestText)
      } catch (e) {
        problems.push(`外部条目 manifest 解析失败（保持原样）: ${item.id}: ${e.message}`)
        continue
      }
      const mainRel = sanitizeRelPath(manifest && manifest.main, 'main.js')
      const mainUrl = parsed.manifestUrl.replace(/manifest\.json$/i, '') + mainRel
      if (!/^https:\/\//i.test(mainUrl)) {
        problems.push(`外部条目主文件地址非 HTTPS（保持原样）: ${item.id} -> ${mainUrl}`)
        continue
      }
      const mainRes = await fetch(mainUrl)
      if (!mainRes.ok) {
        problems.push(`外部条目主文件抓取失败 HTTP ${mainRes.status}（保持原样）: ${item.id} -> ${mainUrl}`)
        continue
      }
      const bytes = new Uint8Array(await mainRes.arrayBuffer())
      const digest = sha256Hex(bytes)
      if (install.sha256 !== digest) {
        if (install.sha256 != null) {
          notes.push(`外部条目 sha256 与当前上游不一致，已更新: ${item.id} (${mainUrl})`)
        }
        install.sha256 = digest
        touched = true
        changes.push({ file: 'index.json', kind: `external-sha256:${item.id}` })
      }
      // 与 manifest 自声明的 integrity 交叉核对：两者不一致说明上游自身有问题，
      // 钉死值必须以**实际字节**为准（安装时 runtime 会拒绝冲突的组合）。
      const declared = manifest && manifest.integrity ? manifest.integrity[mainRel] : null
      if (typeof declared === 'string' && declared.toLowerCase() !== digest) {
        notes.push(`外部条目 manifest 自声明 integrity 与实际字节不一致（以实际字节为准）: ${item.id}`)
      }
      console.error(`[external] ${item.id} ${mainUrl} ${digest}`)
    } catch (e) {
      problems.push(`外部条目抓取异常（保持原样）: ${item.id}: ${e && e.message ? e.message : e}`)
    }
  }
  if (touched) {
    indexJson.updatedAt = TODAY
    const next = JSON.stringify(indexJson, null, 2) + '\n'
    if (next !== indexText) {
      if (!CHECK_ONLY) writeFileSync(INDEX_PATH, next)
    }
  }
}

// ===== 报告 =====
const report = {
  mode: CHECK_ONLY ? 'check' : 'write',
  pluginCount: plugins.size,
  indexItems: indexJson && Array.isArray(indexJson.items) ? indexJson.items.length : 0,
  changes,
  problems,
  notes,
}
console.log(JSON.stringify(report, null, 2))
if (problems.length > 0) process.exitCode = 1
