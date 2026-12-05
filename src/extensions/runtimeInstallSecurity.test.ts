// 插件安装安全回归测试：禁止明文 HTTP 下载 + SHA-256 完整性校验。
//
// 与 runtimeInstall.test.ts 用同一套内存 mock 思路（假文件系统 + 路由表 HTTP），
// 独立成文件，便于在安装链路改动时快速定位回归。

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

import {
  installPluginFromGitCore,
  parsePluginIntegrity,
  parseRepoInput,
  resolvePluginManifestUrl,
  isHttpsUrl,
  assertHttpsPluginUrl,
  MAX_PLUGIN_ASSETS,
  type InstalledPlugin,
} from './runtime'
import { sha256Hex } from '../core/sha256'

const APP_VERSION = '9.9.9'
const PLUGINS_PREFIX = 'flymd/plugins/'
// 安装链路先写暂存目录再改名切换（见 runtime.ts 的 promoteStagedDir）
const STAGING_PREFIX = 'flymd/plugins/.staging-'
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

describe('禁止明文 HTTP 下载', () => {
  it('parseRepoInput 拒绝 http 地址（大小写不敏感）', () => {
    expect(parseRepoInput('http://example.test/p/manifest.json')).toBeNull()
    expect(parseRepoInput('http://example.test/p/')).toBeNull()
    expect(parseRepoInput('HTTP://EXAMPLE.test/p/manifest.json')).toBeNull()
    expect(parseRepoInput('  http://example.test/p  ')).toBeNull()
  })

  it('parseRepoInput 仍接受 https URL 与 GitHub 简写', () => {
    expect(parseRepoInput('https://example.test/p/manifest.json')).toEqual({
      type: 'https',
      manifestUrl: 'https://example.test/p/manifest.json',
    })
    expect(parseRepoInput('https://example.test/p')).toEqual({
      type: 'https',
      manifestUrl: 'https://example.test/p/manifest.json',
    })
    expect(parseRepoInput('user/repo')).toEqual({
      type: 'github',
      manifestUrl: 'https://raw.githubusercontent.com/user/repo/main/manifest.json',
    })
    // GitHub 简写里的 @http 是分支名，不是协议，不能被误判为明文 HTTP
    expect(parseRepoInput('user/repo@http')?.manifestUrl).toBe(
      'https://raw.githubusercontent.com/user/repo/http/manifest.json',
    )
  })

  it('isHttpsUrl / assertHttpsPluginUrl', () => {
    expect(isHttpsUrl('https://a.test/x')).toBe(true)
    expect(isHttpsUrl('HTTPS://a.test/x')).toBe(true)
    expect(isHttpsUrl('http://a.test/x')).toBe(false)
    expect(isHttpsUrl('ftp://a.test/x')).toBe(false)
    expect(isHttpsUrl('//a.test/x')).toBe(false)
    expect(isHttpsUrl(undefined)).toBe(false)
    expect(() => assertHttpsPluginUrl('https://a.test/x', 'x')).not.toThrow()
    expect(() => assertHttpsPluginUrl('http://a.test/x', 'main.js')).toThrow(/仅支持 HTTPS/)
  })

  it('安装 http 来源时抛错，且不发起任何请求、不写任何文件', async () => {
    await expect(
      installPluginFromGitCore('http://example.test/p/', undefined, {
        appVersion: APP_VERSION,
        store: makeStore(),
      }),
    ).rejects.toThrow(/仅支持 HTTPS/)
    expect(net.calls).toEqual([])
    expect(mem.writes).toHaveLength(0)
  })

  it('resolvePluginManifestUrl 拒绝 http 记录与 http 市场条目', () => {
    const base: InstalledPlugin = { id: 'x', dir: PLUGINS_PREFIX + 'x', main: 'main.js' }
    expect(
      resolvePluginManifestUrl({ ...base, manifestUrl: 'http://example.test/p/manifest.json' }, []),
    ).toBeNull()
    expect(
      resolvePluginManifestUrl({ ...base, manifestUrl: BASE + 'manifest.json' }, []),
    ).toBe(BASE + 'manifest.json')
    expect(
      resolvePluginManifestUrl(base, [
        {
          id: 'x',
          name: 'x',
          install: { type: 'manifest', ref: 'http://example.test/p/manifest.json' },
        },
      ]),
    ).toBeNull()
  })
})

describe('parsePluginIntegrity', () => {
  it('未声明时返回空表（存量插件保持兼容）', () => {
    expect(parsePluginIntegrity(undefined).size).toBe(0)
    expect(parsePluginIntegrity(null).size).toBe(0)
  })

  it('归一化路径与摘要（大小写、sha256- 前缀、反斜杠）', () => {
    const hex = 'A'.repeat(64)
    const m = parsePluginIntegrity({ 'js\\main.js': 'sha256-' + hex })
    expect(m.get('js/main.js')).toBe(hex.toLowerCase())
  })

  it('摘要格式非法 / 路径非法 / 非对象 / 条目过多一律抛错', () => {
    expect(() => parsePluginIntegrity({ 'main.js': 'not-a-hash' })).toThrow(/摘要格式非法/)
    expect(() => parsePluginIntegrity({ 'main.js': 123 })).toThrow(/摘要格式非法/)
    expect(() => parsePluginIntegrity({ '../x.js': 'a'.repeat(64) })).toThrow(/非法路径/)
    expect(() => parsePluginIntegrity({ '': 'a'.repeat(64) })).toThrow(/空路径/)
    expect(() => parsePluginIntegrity(['main.js'])).toThrow(/必须是/)
    expect(() => parsePluginIntegrity('main.js')).toThrow(/必须是/)
    const many: Record<string, string> = {}
    for (let i = 0; i <= MAX_PLUGIN_ASSETS; i++) many['a' + i + '.js'] = 'a'.repeat(64)
    expect(() => parsePluginIntegrity(many)).toThrow(/条目过多/)
  })
})

describe('安装完整性校验（SHA-256）', () => {
  it('manifest integrity 匹配时安装成功，并记录主文件摘要', async () => {
    route({ id: 'ok-plugin', main: 'main.js', integrity: { 'main.js': MAIN_HASH } })
    const rec = await installPluginFromGitCore(BASE, undefined, {
      appVersion: APP_VERSION,
      store: makeStore(),
    })
    expect(rec.id).toBe('ok-plugin')
    expect(rec.mainSha256).toBe(MAIN_HASH)
    expect(mem.writes.map((w) => w.path)).toContain(STAGING_PREFIX + 'ok-plugin/main.js')
  })

  it('主文件被篡改（摘要不匹配）时拒绝，且不写任何文件', async () => {
    route(
      { id: 'tampered', main: 'main.js', integrity: { 'main.js': MAIN_HASH } },
      'console.log("evil")',
    )
    await expect(
      installPluginFromGitCore(BASE, undefined, { appVersion: APP_VERSION, store: makeStore() }),
    ).rejects.toThrow(/主文件 SHA-256 校验失败/)
    expect(mem.writes).toHaveLength(0)
  })

  it('声明了 integrity 但未覆盖主文件时拒绝（fail-closed）', async () => {
    route({ id: 'uncovered', main: 'main.js', integrity: { 'other.js': MAIN_HASH } })
    await expect(
      installPluginFromGitCore(BASE, undefined, { appVersion: APP_VERSION, store: makeStore() }),
    ).rejects.toThrow(/未覆盖主文件/)
    expect(mem.writes).toHaveLength(0)
  })

  it('integrity 格式非法时拒绝，且不下载主文件', async () => {
    route({ id: 'bad-hash', main: 'main.js', integrity: { 'main.js': 'zzz' } })
    await expect(
      installPluginFromGitCore(BASE, undefined, { appVersion: APP_VERSION, store: makeStore() }),
    ).rejects.toThrow(/摘要格式非法/)
    expect(net.calls).toEqual([BASE + 'manifest.json'])
    expect(mem.writes).toHaveLength(0)
  })

  it('资源摘要匹配时正常安装', async () => {
    const png = new Uint8Array([1, 2, 3])
    route({
      id: 'asset-ok',
      main: 'main.js',
      assets: ['logo.png'],
      integrity: { 'main.js': MAIN_HASH, 'logo.png': sha256Hex(png) },
    })
    net.routes.set(BASE + 'logo.png', png)
    const rec = await installPluginFromGitCore(BASE, undefined, {
      appVersion: APP_VERSION,
      store: makeStore(),
    })
    expect(rec.id).toBe('asset-ok')
    expect(mem.writes.map((w) => w.path)).toContain(STAGING_PREFIX + 'asset-ok/logo.png')
  })

  it('资源摘要不匹配时中止安装：资源不落盘、插件不登记', async () => {
    const png = new Uint8Array([1, 2, 3])
    route({
      id: 'asset-bad',
      main: 'main.js',
      assets: ['logo.png'],
      integrity: { 'main.js': MAIN_HASH, 'logo.png': sha256Hex(new Uint8Array([9, 9, 9])) },
    })
    net.routes.set(BASE + 'logo.png', png)
    const store = makeStore()
    await expect(
      installPluginFromGitCore(BASE, undefined, { appVersion: APP_VERSION, store }),
    ).rejects.toThrow(/资源 SHA-256 校验失败/)
    expect(mem.writes.map((w) => w.path)).not.toContain(STAGING_PREFIX + 'asset-bad/logo.png')
    // 未写入 Store → 插件不会被激活，残留目录是惰性的
    expect(await store.get('plugins')).toBeUndefined()
  })

  it('索引钉死的 expectedSha256 匹配时通过', async () => {
    route({ id: 'pinned-ok', main: 'main.js' })
    const rec = await installPluginFromGitCore(
      BASE,
      { expectedSha256: MAIN_HASH },
      { appVersion: APP_VERSION, store: makeStore() },
    )
    expect(rec.mainSha256).toBe(MAIN_HASH)
  })

  it('索引钉死的 expectedSha256 不匹配时拒绝，且不写任何文件', async () => {
    route({ id: 'pinned-bad', main: 'main.js' }, 'console.log("evil")')
    await expect(
      installPluginFromGitCore(
        BASE,
        { expectedSha256: MAIN_HASH },
        { appVersion: APP_VERSION, store: makeStore() },
      ),
    ).rejects.toThrow(/主文件 SHA-256 校验失败/)
    expect(mem.writes).toHaveLength(0)
  })

  it('expectedSha256 格式非法时拒绝', async () => {
    route({ id: 'pinned-malformed', main: 'main.js' })
    await expect(
      installPluginFromGitCore(
        BASE,
        { expectedSha256: 'deadbeef' },
        { appVersion: APP_VERSION, store: makeStore() },
      ),
    ).rejects.toThrow(/sha256 格式非法/)
    expect(mem.writes).toHaveLength(0)
  })

  it('expectedSha256 与 manifest integrity 冲突时拒绝', async () => {
    route({ id: 'conflict', main: 'main.js', integrity: { 'main.js': MAIN_HASH } })
    await expect(
      installPluginFromGitCore(
        BASE,
        { expectedSha256: 'b'.repeat(64) },
        { appVersion: APP_VERSION, store: makeStore() },
      ),
    ).rejects.toThrow(/摘要冲突/)
    expect(mem.writes).toHaveLength(0)
  })

  it('未声明 integrity 且未钉死摘要时拒绝安装（远端来源必须存在可校验摘要）', async () => {
    // 旧行为：expectedMain 为 null 时 `if (expectedMain && ...)` 不成立 → 完全不校验就放行。
    // 现在 fail-closed：远端来源一个摘要都没有时直接拒绝安装。
    route({ id: 'legacy', main: 'main.js' })
    await expect(
      installPluginFromGitCore(BASE, undefined, {
        appVersion: APP_VERSION,
        store: makeStore(),
      }),
    ).rejects.toThrow(/摘要/)
    expect(mem.writes).toHaveLength(0)
  })
})
