// 插件供应链加固回归测试（P-1.1 / P-1.2 / P-1.5 / P-1.4）。
//
// 覆盖的失效模式：
// 1) 更新链路退回"manifest 自声明摘要" → 断言缺钉死摘要时**拒绝更新**，不降级放行；
// 2) 安装后 main.js 被替换 → 断言激活期摘要复验失败时**拒绝激活**；
// 3) force_remove_path 回到公开 API → 断言它在 denylist 且不在 public API；
// 4) 市场索引出现无摘要条目 → 断言 index.json 每条都钉死了 SHA-256。

import { describe, it, expect, vi, beforeEach } from 'vitest'

// ===== 文件系统 mock =====
// 用内存 map 模拟 AppLocalData 下的插件目录，支持读/写/改名。
const mem = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  dirs: new Set<string>(),
  renames: [] as Array<{ from: string; to: string }>,
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  BaseDirectory: { AppLocalData: 1 },
  mkdir: async (p: string) => {
    mem.dirs.add(p)
  },
  writeTextFile: async (p: string, data: string) => {
    mem.files.set(p, new TextEncoder().encode(data))
  },
  writeFile: async (p: string, data: unknown) => {
    mem.files.set(p, data instanceof Uint8Array ? data : new Uint8Array(data as any))
  },
  readTextFile: async (p: string) => {
    const v = mem.files.get(p)
    if (!v) throw new Error('ENOENT ' + p)
    return new TextDecoder().decode(v)
  },
  readFile: async (p: string) => {
    const v = mem.files.get(p)
    if (!v) throw new Error('ENOENT ' + p)
    return v
  },
  readDir: async () => [],
  remove: async (p: string) => {
    mem.files.delete(p)
    mem.dirs.delete(p)
  },
  rename: async (from: string, to: string) => {
    mem.renames.push({ from, to })
    mem.dirs.delete(from)
    mem.dirs.add(to)
  },
  exists: async (p: string) => mem.files.has(p) || mem.dirs.has(p),
}))

vi.mock('@tauri-apps/plugin-http', () => ({
  ResponseType: { Text: 1, Binary: 2 },
  Body: class {},
  fetch: async () => ({
    ok: false,
    status: 404,
    text: async () => '',
    arrayBuffer: async () => new ArrayBuffer(0),
  }),
}))

vi.mock('../core/logger', () => ({ logInfo: () => {}, logDebug: () => {} }))

vi.mock('../core/libraryConfig', () => ({
  getLibraryScope: () => ({ id: null, root: null, persisted: false }),
  readLibraryConfig: async () => null,
  writeLibraryConfig: async () => true,
  LIBRARY_CHANGED_EVENT: 'flymd:library-changed',
  LIBRARY_CONFIG_CHANGED_EVENT: 'flymd:library-config-changed',
}))

// ===== 运行时 mock =====
// 只替换安装核心：更新链路是否带钉死摘要、缺摘要时是否拒绝，都由它断言。
const net = vi.hoisted(() => ({
  installCalls: [] as Array<{ input: string; opt: any }>,
  installImpl: null as null | ((input: string, opt: any) => Promise<any>),
}))

vi.mock('./runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime')>()
  return {
    ...actual,
    installPluginFromGitCore: async (input: string, opt: any) => {
      net.installCalls.push({ input, opt })
      if (net.installImpl) return await net.installImpl(input, opt)
      return {
        id: 'demo',
        dir: 'flymd/plugins/demo',
        main: 'main.js',
        enabled: true,
        showInMenuBar: false,
      }
    },
  }
})

// 市场索引 mock：条目内容由用例控制
const market = vi.hoisted(() => ({
  items: [] as any[],
}))

vi.mock('./market', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./market')>()
  return {
    ...actual,
    createPluginMarket: () => ({
      getMarketUrl: async () => 'https://example.test/index.json',
      getMarketChannel: async () => 'github',
      setMarketChannel: async () => {},
      hasValidMarketCache: async () => false,
      loadInstallablePlugins: async () => market.items,
    }),
  }
})

import { resolvePinnedUpdateSha256 } from './runtime'
import { initPluginRuntime } from './pluginRuntimeHost'
import {
  PLUGIN_INVOKE_DENYLIST,
  PLUGIN_INVOKE_PUBLIC_API,
  readPluginMainCode,
} from './pluginHost'

const PINNED = 'a'.repeat(64)

function makeRuntime() {
  return initPluginRuntime({
    getStore: () => null,
    getEditor: () => null,
    getPreviewRoot: () => null,
    getCurrentFilePath: () => null,
    getLibraryRoot: async () => null,
    isPreviewMode: () => false,
    isWysiwyg: () => false,
    renderPreview: () => {},
    scheduleWysiwygRender: () => {},
    markDirtyAndRefresh: () => {},
    splitYamlFrontMatter: () => ({ frontMatter: null, body: '' }),
    yamlLoad: () => ({}),
    pluginNotice: () => {},
    confirmNative: async () => true,
    exportCurrentDocToPdf: async () => {},
    openFileByPath: async () => {},
    createStickyNote: async () => {},
    openUploaderSettings: () => {},
    openWebdavSettings: () => {},
  })
}

const PLUGIN = {
  id: 'demo',
  name: 'Demo',
  version: '1.0.0',
  dir: 'flymd/plugins/demo',
  main: 'main.js',
  enabled: true,
  showInMenuBar: false,
}

const UPDATE_INFO = {
  manifestUrl: 'https://example.test/p/manifest.json',
  remoteVersion: '2.0.0',
}

beforeEach(() => {
  mem.files.clear()
  mem.dirs.clear()
  mem.renames.length = 0
  net.installCalls.length = 0
  net.installImpl = null
  market.items = []
})

describe('P-1.1 更新链路必须携带钉死摘要', () => {
  it('索引里没有该插件（下架/改名）时拒绝更新，且不发起安装', async () => {
    market.items = [{ id: 'other', name: 'Other', install: { type: 'manifest', ref: 'https://example.test/o/manifest.json', sha256: PINNED } }]
    const rt = makeRuntime()
    await expect(rt.updateInstalledPlugin(PLUGIN as any, UPDATE_INFO as any)).rejects.toThrow(
      /已不在扩展市场索引中/,
    )
    expect(net.installCalls).toHaveLength(0)
  })

  it('索引条目缺少钉死摘要时拒绝更新，且不降级为 manifest 自声明摘要', async () => {
    market.items = [{ id: 'demo', name: 'Demo', install: { type: 'manifest', ref: 'https://example.test/p/manifest.json' } }]
    const rt = makeRuntime()
    await expect(rt.updateInstalledPlugin(PLUGIN as any, UPDATE_INFO as any)).rejects.toThrow(
      /未钉死 .* 的 SHA-256/,
    )
    expect(net.installCalls).toHaveLength(0)
  })

  it('索引条目的钉死摘要格式非法时同样拒绝更新', async () => {
    market.items = [{ id: 'demo', name: 'Demo', install: { type: 'manifest', ref: 'https://example.test/p/manifest.json', sha256: 'not-a-hash' } }]
    const rt = makeRuntime()
    await expect(rt.updateInstalledPlugin(PLUGIN as any, UPDATE_INFO as any)).rejects.toThrow(
      /未钉死 .* 的 SHA-256/,
    )
    expect(net.installCalls).toHaveLength(0)
  })

  it('取到钉死摘要时把它透传给安装核心（更新不再无校验安装）', async () => {
    market.items = [{ id: 'demo', name: 'Demo', install: { type: 'manifest', ref: 'https://example.test/p/manifest.json', sha256: PINNED } }]
    const rt = makeRuntime()
    await rt.updateInstalledPlugin(PLUGIN as any, UPDATE_INFO as any)
    expect(net.installCalls).toHaveLength(1)
    expect(net.installCalls[0].opt.expectedSha256).toBe(PINNED)
  })

  it('resolvePinnedUpdateSha256 直接抛出可读错误（不返回 null 静默放行）', () => {
    expect(() => resolvePinnedUpdateSha256({ id: 'x' }, [])).toThrow(/已不在扩展市场索引中/)
    expect(() =>
      resolvePinnedUpdateSha256(
        { id: 'x' },
        [{ id: 'x', name: 'x', install: { type: 'manifest', ref: 'https://a.test/m.json' } } as any],
      ),
    ).toThrow(/未钉死/)
    expect(
      resolvePinnedUpdateSha256(
        { id: 'x' },
        [{ id: 'x', name: 'x', install: { type: 'manifest', ref: 'https://a.test/m.json', sha256: PINNED } } as any],
      ),
    ).toBe(PINNED)
  })
})

describe('P-1.2 激活期复验落盘摘要', () => {
  const MAIN_PATH = 'flymd/plugins/demo/main.js'

  it('落盘字节与安装记录一致时正常返回源码', async () => {
    const bytes = new TextEncoder().encode('export default 1')
    mem.files.set(MAIN_PATH, bytes)
    const { sha256HexBytes } = await import('../core/sha256')
    const code = await readPluginMainCode({
      id: 'demo',
      dir: 'flymd/plugins/demo',
      main: 'main.js',
      mainSha256: sha256HexBytes(bytes),
    } as any)
    expect(code).toBe('export default 1')
  })

  it('落盘字节被替换（摘要不符）时拒绝激活', async () => {
    mem.files.set(MAIN_PATH, new TextEncoder().encode('export default 1'))
    await expect(
      readPluginMainCode({
        id: 'demo',
        dir: 'flymd/plugins/demo',
        main: 'main.js',
        mainSha256: 'b'.repeat(64),
      } as any),
    ).rejects.toThrow(/SHA-256 校验失败，已拒绝激活/)
  })

  it('没有钉死摘要时走"未校验"分支：允许加载但必须告警', async () => {
    mem.files.set(MAIN_PATH, new TextEncoder().encode('export default 1'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const code = await readPluginMainCode({
        id: 'demo',
        dir: 'flymd/plugins/demo',
        main: 'main.js',
      } as any)
      expect(code).toBe('export default 1')
      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n')
      expect(warned).toMatch(/未校验/)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('P-1.5 force_remove_path 归入 denylist', () => {
  it('在 denylist 且不在 public API', () => {
    expect(PLUGIN_INVOKE_DENYLIST.has('force_remove_path')).toBe(true)
    expect(PLUGIN_INVOKE_PUBLIC_API.has('force_remove_path')).toBe(false)
  })

  it('两份名单互斥', () => {
    const overlap = [...PLUGIN_INVOKE_DENYLIST].filter((c) =>
      PLUGIN_INVOKE_PUBLIC_API.has(c),
    )
    expect(overlap).toEqual([])
  })
})

describe('P-1.4 市场索引摘要必填', () => {
  const FS_SPEC = 'node:fs'
  const INDEX_URL = new URL('../../index.json', import.meta.url)

  it('index.json 里每一条条目都钉死了合法 SHA-256', async () => {
    const fs = await import(/* @vite-ignore */ FS_SPEC)
    const json = JSON.parse(fs.readFileSync(INDEX_URL, 'utf8') as string)
    const items = Array.isArray(json.items) ? json.items : []
    expect(items.length).toBeGreaterThan(0)
    const missing = items
      .filter((it: any) => typeof it?.install?.sha256 !== 'string')
      .map((it: any) => it?.id)
    expect(missing).toEqual([])
    for (const it of items) {
      expect(String(it.install.sha256)).toMatch(/^[0-9a-f]{64}$/)
    }
  })
})
