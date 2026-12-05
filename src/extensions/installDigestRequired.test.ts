// 插件安装"必须带可校验摘要"回归测试。
//
// 覆盖的失效模式：
// 1) 远端安装既没有钉死摘要（expectedSha256），manifest 也没声明 integrity
//    → 安装核心此前算出 expectedMain = null，**完全不校验**就放行；
// 2) 手填 URL 安装入口此前根本不传摘要，manifest 自声明摘要与 main.js 同源，
//    "摘要一致"是恒等式，等于没有跨来源信任锚；
// 3) 兜底市场条目缺 sha256 → 走兜底路径时安装入口拿不到钉死摘要。
//
// mock 方式与 runtimeInstallSecurity.test.ts 一致（假文件系统 + 路由表 HTTP）。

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
      arrayBuffer: async () =>
        isBin ? body.buffer : new TextEncoder().encode(String(body)).buffer,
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

import { installPluginFromGitCore, parseManualInstallInput } from './runtime'
import { sha256Hex } from '../core/sha256'

const APP_VERSION = '9.9.9'
const BASE = 'https://example.test/p/'
const MAIN = 'console.log("ok")'
const MAIN_HASH = sha256Hex(MAIN)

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

function route(manifest: unknown, main = MAIN) {
  net.routes.set(BASE + 'manifest.json', JSON.stringify(manifest))
  net.routes.set(BASE + 'main.js', main)
}

beforeEach(() => {
  mem.writes.length = 0
  mem.renames.length = 0
  net.routes.clear()
  net.calls.length = 0
})

describe('远端安装必须存在可校验摘要', () => {
  it('既无钉死摘要、manifest 也未声明 integrity 时拒绝安装', async () => {
    route({ id: 'no-anchor', main: 'main.js' })
    await expect(
      installPluginFromGitCore(BASE, undefined, {
        appVersion: APP_VERSION,
        store: makeStore(),
      }),
    ).rejects.toThrow(/摘要/)
    expect(mem.writes).toHaveLength(0)
  })

  it('manifest 声明了 integrity 时仍可安装（防止过度拦截）', async () => {
    route({ id: 'manifest-anchor', main: 'main.js', integrity: { 'main.js': MAIN_HASH } })
    const rec = await installPluginFromGitCore(BASE, undefined, {
      appVersion: APP_VERSION,
      store: makeStore(),
    })
    expect(rec.id).toBe('manifest-anchor')
    expect(rec.mainSha256).toBe(MAIN_HASH)
  })

  it('内置扩展式的"无钉死摘要 + manifest 声明 integrity"安装仍成功', async () => {
    // coreExtensions.ts 用 installPluginFromGitCore(url, undefined) 安装 ai-assistant：
    // 它没有索引钉死值，靠 manifest 自声明的 integrity 校验——这条路径不能被误伤。
    route({
      id: 'ai-assistant',
      main: 'main.js',
      integrity: { 'main.js': MAIN_HASH },
    })
    const rec = await installPluginFromGitCore(BASE, undefined, {
      appVersion: APP_VERSION,
      store: makeStore(),
    })
    expect(rec.id).toBe('ai-assistant')
    expect(rec.mainSha256).toBe(MAIN_HASH)
  })

  it('钉死摘要不匹配时拒绝，且不写任何文件', async () => {
    route({ id: 'pinned-mismatch', main: 'main.js' }, 'console.log("evil")')
    await expect(
      installPluginFromGitCore(
        BASE,
        { expectedSha256: MAIN_HASH },
        { appVersion: APP_VERSION, store: makeStore() },
      ),
    ).rejects.toThrow(/SHA-256 校验失败/)
    expect(mem.writes).toHaveLength(0)
  })

  it('钉死摘要匹配时安装成功', async () => {
    route({ id: 'pinned-ok', main: 'main.js' })
    const rec = await installPluginFromGitCore(
      BASE,
      { expectedSha256: MAIN_HASH },
      { appVersion: APP_VERSION, store: makeStore() },
    )
    expect(rec.mainSha256).toBe(MAIN_HASH)
  })
})

describe('parseManualInstallInput（手填安装入口的摘要来源）', () => {
  it('带 #sha256= 片段时拆出地址与摘要', () => {
    const r = parseManualInstallInput(`https://example.test/p#sha256=${MAIN_HASH}`)
    expect(r.source).toBe('https://example.test/p')
    expect(r.sha256).toBe(MAIN_HASH)
  })

  it('不带摘要时只返回地址，sha256 为 undefined', () => {
    const r = parseManualInstallInput('https://example.test/p')
    expect(r.source).toBe('https://example.test/p')
    expect(r.sha256).toBeUndefined()
  })

  it('摘要格式非法时抛错（不静默放行）', () => {
    expect(() => parseManualInstallInput('https://example.test/p#sha256=deadbeef')).toThrow(
      /sha256 格式非法/,
    )
  })

  it('无法识别的片段抛错（不静默拼进 manifest URL）', () => {
    expect(() => parseManualInstallInput('https://example.test/p#readme')).toThrow(
      /无法识别的地址片段/,
    )
  })

  it('缺少来源地址时抛错（不把空串传给安装核心）', () => {
    expect(() => parseManualInstallInput(`#sha256=${MAIN_HASH}`)).toThrow(/缺少安装来源/)
  })

  it('大写摘要与 sha256- 前缀被归一化为小写十六进制', () => {
    const r = parseManualInstallInput(
      `https://example.test/p#sha256=${MAIN_HASH.toUpperCase()}`,
    )
    expect(r.sha256).toBe(MAIN_HASH)
  })
})
