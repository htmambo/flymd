#!/usr/bin/env node
// 为随包插件生成 manifest.integrity 与 index.json 的 install.sha256。
//
// 用法：
//   node scripts/gen-plugin-integrity.mjs           # 生成/更新（幂等）
//   node scripts/gen-plugin-integrity.mjs --check   # 只校验并报告，不写文件；有问题时退出码 1
//
// 摘要口径与 src/extensions/runtime.ts 的安装校验一致：主文件与资源都按二进制抓取，
// 对**原始字节**求 SHA-256，因此与 `shasum -a 256 <file>` 完全一致，
// BOM / 换行风格 / 编码都不影响摘要。
//
// index.json 只为"指向本仓库 public/plugins/<dir>/manifest.json"的条目钉死
// install.sha256（主文件摘要）；外部仓库条目无法在本地验证，一律不写。

import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGINS_DIR = join(ROOT, 'public', 'plugins')
const INDEX_PATH = join(ROOT, 'index.json')
const CHECK_ONLY = process.argv.includes('--check')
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
