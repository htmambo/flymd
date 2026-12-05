// 随包插件完整性回归测试：public/plugins/*/manifest.json 的 integrity 与
// index.json 的 install.sha256 必须与磁盘上的真实文件一致，并且能被安装核心接受。
//
// 覆盖的失效模式：
// - 改了插件文件却忘了重新生成摘要（摘要漂移）→ 真实用户会安装失败
// - 生成脚本与运行时摘要口径不一致（典型坑：UTF-8 BOM 被文本解码剥掉）
// - index.json 钉死的 sha256 与 manifest integrity 冲突 → 安装直接拒绝
//
// 重新生成：node scripts/gen-plugin-integrity.mjs

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mem = vi.hoisted(() => ({
  writes: [] as Array<{ path: string; data: unknown }>,
  renames: [] as Array<{ from: string; to: string }>,
}))

const net = vi.hoisted(() => ({
  routes: new Map<string, string | Uint8Array>(),
  calls: [] as string[],
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  BaseDirectory: { AppLocalData: 1 },
  mkdir: async () => {},
  writeTextFile: async (p: string, data: string) => {
    mem.writes.push({ path: p, data })
  },
  writeFile: async (p: string, data: unknown) => {
    mem.writes.push({ path: p, data })
  },
  readTextFile: async () => '',
  readFile: async () => new Uint8Array(),
  readDir: async () => [],
  remove: async () => {},
  // 安装链路用"暂存目录 → 改名切换"落盘，rename 必须存在（这里只做记账）
  rename: async (from: string, to: string) => {
    mem.renames.push({ from, to })
  },
  exists: async () => false,
}))

vi.mock('@tauri-apps/plugin-http', () => ({
  ResponseType: { Text: 1, Binary: 2 },
  Body: class {},
  fetch: async (url: string) => {
    net.calls.push(url)
    const body = net.routes.get(url)
    if (body === undefined) {
      return {
        ok: false,
        status: 404,
        text: async () => '',
        arrayBuffer: async () => new ArrayBuffer(0),
      }
    }
    const isBin = body instanceof Uint8Array
    return {
      ok: true,
      status: 200,
      text: async () => (isBin ? '' : String(body)),
      // 精确切片：Node Buffer 可能是共享池上的视图，直接用 .buffer 会带上多余字节
      arrayBuffer: async () =>
        isBin
          ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
          : new TextEncoder().encode(String(body)).buffer,
      data: body,
    }
  },
}))

vi.mock('../core/logger', () => ({ logInfo: () => {}, logDebug: () => {} }))

vi.mock('../core/libraryConfig', () => ({
  getLibraryScope: () => ({ id: null, root: null, persisted: false }),
  readLibraryConfig: async () => null,
  writeLibraryConfig: async () => true,
}))

import { installPluginFromGitCore } from './runtime'
import { sha256HexBytes, normalizeSha256Hex } from '../core/sha256'

// node:fs 用变量 specifier 动态导入：tsconfig 未引入 @types/node，直接写
// import 'node:fs' 会让 pnpm typecheck 失败。
const FS_SPEC = 'node:fs'
let fsMod: any = null
async function getFs(): Promise<any> {
  if (!fsMod) fsMod = await import(/* @vite-ignore */ FS_SPEC)
  return fsMod
}

const PLUGINS_BASE = new URL('../../public/plugins/', import.meta.url)
const INDEX_URL = new URL('../../index.json', import.meta.url)
const BASE = 'https://example.test/p/'
const APP_VERSION = '99.0.0'
const HEX64 = /^[0-9a-f]{64}$/

type Bundled = {
  dir: string
  id: string
  mainRel: string
  assets: string[]
  manifest: any
  manifestText: string
  mainBytes: Uint8Array
  assetBytes: Map<string, Uint8Array>
  integrity: Record<string, string>
}

function readBytes(url: URL): Uint8Array {
  // 复制成独立 Uint8Array：Node Buffer 可能是共享池上的视图
  return new Uint8Array(fsMod.readFileSync(url))
}

function readText(url: URL): string {
  return fsMod.readFileSync(url, 'utf8') as string
}

function loadBundled(): Bundled[] {
  const out: Bundled[] = []
  const entries = fsMod.readdirSync(PLUGINS_BASE, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = String(entry.name)
    const manifestUrl = new URL(dir + '/manifest.json', PLUGINS_BASE)
    if (!fsMod.existsSync(manifestUrl)) continue
    const manifestText = readText(manifestUrl)
    const manifest = JSON.parse(manifestText)
    const mainRel = String(manifest.main || 'main.js')
    const assets: string[] = Array.isArray(manifest.assets) ? manifest.assets.map(String) : []
    const assetBytes = new Map<string, Uint8Array>()
    for (const rel of assets) {
      assetBytes.set(rel, readBytes(new URL(dir + '/' + rel, PLUGINS_BASE)))
    }
    out.push({
      dir,
      id: String(manifest.id),
      mainRel,
      assets,
      manifest,
      manifestText,
      mainBytes: readBytes(new URL(dir + '/' + mainRel, PLUGINS_BASE)),
      assetBytes,
      integrity: manifest.integrity,
    })
  }
  return out.sort((a, b) => (a.dir < b.dir ? -1 : 1))
}

function loadIndexPins(): Map<string, string> {
  const json = JSON.parse(readText(INDEX_URL))
  const pins = new Map<string, string>()
  for (const item of json.items || []) {
    const ref = item?.install?.ref
    if (typeof ref !== 'string') continue
    const m = ref.match(/\/public\/plugins\/([^/]+)\/manifest\.json$/)
    if (!m) continue
    pins.set(m[1], item.install.sha256)
  }
  return pins
}

function makeStore() {
  const data = new Map<string, any>()
  return {
    get: async (k: string) => data.get(k),
    set: async (k: string, v: any) => {
      data.set(k, v)
    },
    save: async () => {},
  } as any
}

function routePlugin(p: Bundled, mainOverride?: Uint8Array, assetOverrides?: Map<string, Uint8Array>) {
  net.routes.set(BASE + 'manifest.json', p.manifestText)
  net.routes.set(BASE + p.mainRel, mainOverride || p.mainBytes)
  for (const rel of p.assets) {
    net.routes.set(BASE + rel, assetOverrides?.get(rel) || p.assetBytes.get(rel)!)
  }
}

let bundled: Bundled[] = []
let pins: Map<string, string>

beforeEach(async () => {
  const fs = await getFs()
  if (!fs) throw new Error('node:fs 不可用')
  mem.writes.length = 0
  mem.renames.length = 0
  net.routes.clear()
  net.calls.length = 0
  bundled = loadBundled()
  pins = loadIndexPins()
})

describe('随包插件 manifest.integrity', () => {
  it('存在随包插件（防止测试因目录缺失而空转）', () => {
    expect(bundled.length).toBeGreaterThan(20)
  })

  it('每个插件都声明了 integrity，且键集合恰好是 main + assets', () => {
    for (const p of bundled) {
      expect(p.integrity, p.dir).toBeTypeOf('object')
      const expectedKeys = [p.mainRel, ...p.assets].sort()
      expect(Object.keys(p.integrity || {}).sort(), p.dir).toEqual(expectedKeys)
    }
  })

  it('每个摘要与磁盘文件的原始字节 SHA-256 一致', () => {
    for (const p of bundled) {
      expect(sha256HexBytes(p.mainBytes), p.dir + '/' + p.mainRel).toBe(p.integrity[p.mainRel])
      for (const rel of p.assets) {
        expect(
          sha256HexBytes(p.assetBytes.get(rel)!),
          p.dir + '/' + rel,
        ).toBe(p.integrity[rel])
      }
    }
  })

  it('摘要格式为 64 位小写十六进制', () => {
    for (const p of bundled) {
      for (const [rel, hash] of Object.entries(p.integrity)) {
        expect(HEX64.test(String(hash)), p.dir + '/' + rel).toBe(true)
        expect(normalizeSha256Hex(hash), p.dir + '/' + rel).toBe(hash)
      }
    }
  })
})

describe('index.json install.sha256', () => {
  it('指向随包插件的条目都钉死了 sha256，且等于该插件主文件摘要', () => {
    for (const p of bundled) {
      if (!pins.has(p.dir)) continue
      expect(pins.get(p.dir), p.dir).toBe(p.integrity[p.mainRel])
    }
    // 索引里出现的随包插件必须真实存在
    for (const dir of pins.keys()) {
      expect(bundled.some((p) => p.dir === dir), dir).toBe(true)
    }
  })

  it('外部仓库条目也钉死了 sha256（跨来源信任锚）', () => {
    // 政策：索引里的**每一条**条目都必须钉死主文件摘要。
    // 外部仓库条目同样要钉——否则首次安装就没有任何跨来源校验，
    // 安装核心只能退化为 manifest 自声明的 integrity（与 main.js 同源，等于没校验）。
    const json = JSON.parse(readText(INDEX_URL))
    const missing = (json.items || [])
      .filter((item: any) => typeof item?.install?.sha256 !== 'string')
      .map((item: any) => item?.id)
    expect(missing).toEqual([])
  })

  it('索引中的 sha256 都是合法 64 位十六进制', () => {
    const json = JSON.parse(readText(INDEX_URL))
    for (const item of json.items || []) {
      expect(HEX64.test(String(item.install.sha256)), item.id).toBe(true)
    }
  })
})

describe('安装核心接受随包插件的完整性声明', () => {
  it('全部随包插件按真实文件安装成功，记录摘要与 manifest 一致', async () => {
    for (const p of bundled) {
      mem.writes.length = 0
      net.routes.clear()
      routePlugin(p)
      const pin = pins.get(p.dir)
      const rec = await installPluginFromGitCore(
        BASE,
        pin ? { expectedSha256: pin } : undefined,
        { appVersion: APP_VERSION, store: makeStore() },
      )
      expect(rec.id, p.dir).toBe(p.id)
      expect(rec.mainSha256, p.dir).toBe(p.integrity[p.mainRel])
      // 主文件按字节落盘（不是文本），保证"校验过的字节"就是"落盘的字节"
      const mainWrite = mem.writes.find((w) => w.path.endsWith('/' + p.mainRel))
      expect(mainWrite, p.dir).toBeTruthy()
      expect(mainWrite!.data, p.dir).toBeInstanceOf(Uint8Array)
    }
  })

  it('含 UTF-8 BOM 的主文件按原始字节校验通过（不剥 BOM）', async () => {
    const p = bundled.find((x) => x.mainBytes[0] === 0xef && x.mainBytes[1] === 0xbb)
    expect(p, '需要一个带 BOM 的随包插件作为回归样本').toBeTruthy()
    routePlugin(p!)
    const rec = await installPluginFromGitCore(BASE, undefined, {
      appVersion: APP_VERSION,
      store: makeStore(),
    })
    expect(rec.mainSha256).toBe(sha256HexBytes(p!.mainBytes))
  })

  it('主文件被改动一个字节即拒绝安装，且不写任何文件', async () => {
    const p = bundled.reduce((a, b) => (a.mainBytes.length <= b.mainBytes.length ? a : b))
    const tampered = new Uint8Array(p.mainBytes)
    tampered[tampered.length - 1] ^= 0xff
    routePlugin(p, tampered)
    await expect(
      installPluginFromGitCore(BASE, undefined, { appVersion: APP_VERSION, store: makeStore() }),
    ).rejects.toThrow(/主文件 SHA-256 校验失败/)
    expect(mem.writes).toHaveLength(0)
  })

  it('资源被改动一个字节即中止安装', async () => {
    const p = bundled.find((x) => x.assets.length > 0)
    expect(p, '需要一个带 assets 的随包插件作为回归样本').toBeTruthy()
    const rel = p!.assets[0]
    const tampered = new Uint8Array(p!.assetBytes.get(rel)!)
    tampered[0] ^= 0xff
    routePlugin(p!, undefined, new Map([[rel, tampered]]))
    await expect(
      installPluginFromGitCore(BASE, undefined, { appVersion: APP_VERSION, store: makeStore() }),
    ).rejects.toThrow(/资源 SHA-256 校验失败/)
    expect(mem.writes.map((w) => w.path).some((path) => path.endsWith('/' + rel))).toBe(false)
  })

  it('索引钉死的 sha256 与 manifest integrity 冲突时拒绝安装', async () => {
    const p = bundled.find((x) => pins.has(x.dir))!
    routePlugin(p)
    await expect(
      installPluginFromGitCore(
        BASE,
        { expectedSha256: 'b'.repeat(64) },
        { appVersion: APP_VERSION, store: makeStore() },
      ),
    ).rejects.toThrow(/摘要冲突/)
    expect(mem.writes).toHaveLength(0)
  })
})
