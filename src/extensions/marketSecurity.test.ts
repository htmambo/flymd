// 扩展市场来源安全：索引地址与安装条目只允许 HTTPS，且透传索引钉死的 sha256。

import { describe, it, expect, vi } from 'vitest'

vi.mock('../core/logger', () => ({ logInfo: () => {}, logDebug: () => {} }))

import { createPluginMarket, FALLBACK_INSTALLABLES } from './market'

function makeStore(initial: Record<string, any> = {}) {
  const data = new Map<string, any>(Object.entries(initial))
  return {
    get: async (k: string) => data.get(k),
    set: async (k: string, v: any) => {
      data.set(k, v)
    },
    save: async () => {},
  }
}

const DEFAULT_INDEX = 'https://raw.githubusercontent.com/htmambo/flymd/main/index.json'

describe('市场索引地址仅允许 HTTPS', () => {
  it('Store 中的 http 地址被忽略，回落默认 HTTPS 索引', async () => {
    const m = createPluginMarket({
      getStore: () => makeStore({ 'pluginMarket:url': 'http://evil.test/index.json' }),
      fetchTextSmart: async () => '',
    })
    expect(await m.getMarketUrl()).toBe(DEFAULT_INDEX)
  })

  it('Store 中的 https 地址生效（去除首尾空白）', async () => {
    const m = createPluginMarket({
      getStore: () => makeStore({ 'pluginMarket:url': '  https://ok.test/index.json  ' }),
      fetchTextSmart: async () => '',
    })
    expect(await m.getMarketUrl()).toBe('https://ok.test/index.json')
  })

  it('Store 值为非字符串 / 非 URL 时回落默认索引', async () => {
    for (const v of [123, null, 'index.json', 'ftp://evil.test/i.json']) {
      const m = createPluginMarket({
        getStore: () => makeStore({ 'pluginMarket:url': v }),
        fetchTextSmart: async () => '',
      })
      expect(await m.getMarketUrl(), String(v)).toBe(DEFAULT_INDEX)
    }
  })
})

describe('loadInstallablePlugins 过滤明文 HTTP 条目', () => {
  it('http ref 条目被丢弃，https 条目保留并保留 sha256', async () => {
    const index = JSON.stringify({
      ttlSeconds: 3600,
      items: [
        { id: 'bad', name: 'Bad', install: { type: 'manifest', ref: 'http://evil.test/p/manifest.json' } },
        {
          id: 'good',
          name: 'Good',
          install: { type: 'manifest', ref: 'https://ok.test/p/manifest.json', sha256: 'a'.repeat(64) },
        },
        {
          id: 'gh',
          name: 'Github',
          install: { type: 'github', ref: 'user/repo@http' },
        },
      ],
    })
    const m = createPluginMarket({
      getStore: () => makeStore(),
      fetchTextSmart: async () => index,
    })
    const items = await m.loadInstallablePlugins(true)
    const ids = items.map((i) => i.id).sort()
    // GitHub 简写里的 @http 是分支名，不能被误杀
    expect(ids).toEqual(['gh', 'good'])
    expect(items.find((i) => i.id === 'good')?.install.sha256).toBe('a'.repeat(64))
  })
})

describe('兜底市场条目钉死了摘要', () => {
  it('FALLBACK_INSTALLABLES 里每条都带合法 SHA-256', () => {
    expect(FALLBACK_INSTALLABLES.length).toBeGreaterThan(0)
    for (const it of FALLBACK_INSTALLABLES) {
      expect(String(it.install.sha256), it.id).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('兜底条目的摘要与 index.json 同条目完全一致', async () => {
    // node:fs 用变量 specifier 动态导入：tsconfig 未引入 @types/node
    const FS_SPEC = 'node:fs'
    const fs = await import(/* @vite-ignore */ FS_SPEC)
    const url = new URL('../../index.json', import.meta.url)
    const json = JSON.parse(fs.readFileSync(url, 'utf8') as string)
    const items = Array.isArray(json.items) ? json.items : []
    for (const fb of FALLBACK_INSTALLABLES) {
      const match = items.find((x: any) => x?.id === fb.id)
      expect(match, fb.id).toBeTruthy()
      expect(fb.install.sha256, fb.id).toBe(match.install.sha256)
    }
  })
})
