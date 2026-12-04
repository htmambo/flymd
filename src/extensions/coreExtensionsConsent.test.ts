// 核心扩展（AI 助手）首次安装同意机制回归测试。
//
// 此前 ensureAiAssistantAutoInstall 在启动时无条件从 GitHub 下载安装 AI 助手，
// 用户从未被询问。现在必须先取得明确同意；拒绝/未给回调一律不安装并记住状态。

import { describe, it, expect, vi, beforeEach } from 'vitest'

// 拦截真实安装逻辑：绝不触网 / 绝不写盘。
const installMock = vi.fn(async (_a?: any, _b?: any, _c?: any) => ({ id: 'ai-assistant' } as any))
const activateMock = vi.fn(async () => {})
vi.mock('./runtime', () => ({
  loadInstalledPlugins: vi.fn(async () => ({})),
  installPluginFromGitCore: (a: any, b: any, c: any) => installMock(a, b, c),
}))

import {
  ensureAiAssistantAutoInstall,
  markCoreExtensionBlocked,
  resetCoreExtensionConsent,
  CORE_AI_EXTENSION_ID,
} from './coreExtensions'

const STATE_KEY = 'coreExtensions:autoInstall'

function makeStore(initial: Record<string, any> = {}) {
  const data = new Map<string, any>(Object.entries(initial))
  return {
    get: vi.fn(async (k: string) => data.get(k)),
    set: vi.fn(async (k: string, v: any) => { data.set(k, v) }),
    save: vi.fn(async () => {}),
    _data: data,
  } as any
}

describe('AI 助手首次安装同意', () => {
  beforeEach(() => {
    installMock.mockClear()
    activateMock.mockClear()
  })

  it('用户明确同意后才安装', async () => {
    const store = makeStore()
    await ensureAiAssistantAutoInstall(store, '1.0', activateMock, async () => true)
    expect(installMock).toHaveBeenCalledTimes(1)
    expect(activateMock).toHaveBeenCalledTimes(1)
    expect(store._data.get(STATE_KEY)[CORE_AI_EXTENSION_ID]).toBe('installed')
  })

  it('用户拒绝时不安装并记住 blocked', async () => {
    const store = makeStore()
    await ensureAiAssistantAutoInstall(store, '1.0', activateMock, async () => false)
    expect(installMock).not.toHaveBeenCalled()
    expect(activateMock).not.toHaveBeenCalled()
    expect(store._data.get(STATE_KEY)[CORE_AI_EXTENSION_ID]).toBe('blocked')
  })

  it('未提供同意回调时 fail-closed 不安装', async () => {
    const store = makeStore()
    await ensureAiAssistantAutoInstall(store, '1.0', activateMock)
    expect(installMock).not.toHaveBeenCalled()
    expect(store._data.get(STATE_KEY)[CORE_AI_EXTENSION_ID]).toBe('blocked')
  })

  it('同意回调抛异常时按拒绝处理', async () => {
    const store = makeStore()
    await ensureAiAssistantAutoInstall(store, '1.0', activateMock, async () => {
      throw new Error('dialog failed')
    })
    expect(installMock).not.toHaveBeenCalled()
    expect(store._data.get(STATE_KEY)[CORE_AI_EXTENSION_ID]).toBe('blocked')
  })

  it('已 blocked 时永不再询问、不再安装', async () => {
    const consent = vi.fn(async () => true)
    const store = makeStore({ [STATE_KEY]: { [CORE_AI_EXTENSION_ID]: 'blocked' } })
    await ensureAiAssistantAutoInstall(store, '1.0', activateMock, consent)
    expect(consent).not.toHaveBeenCalled()
    expect(installMock).not.toHaveBeenCalled()
  })

  it('已 approved 时直接安装、不再询问', async () => {
    const consent = vi.fn(async () => true)
    const store = makeStore({ [STATE_KEY]: { [CORE_AI_EXTENSION_ID]: 'approved' } })
    await ensureAiAssistantAutoInstall(store, '1.0', activateMock, consent)
    expect(consent).not.toHaveBeenCalled()
    expect(installMock).toHaveBeenCalledTimes(1)
  })

  it('markCoreExtensionBlocked 可预先禁用', async () => {
    const store = makeStore()
    await markCoreExtensionBlocked(store, CORE_AI_EXTENSION_ID)
    expect(store._data.get(STATE_KEY)[CORE_AI_EXTENSION_ID]).toBe('blocked')
    const consent = vi.fn(async () => true)
    await ensureAiAssistantAutoInstall(store, '1.0', activateMock, consent)
    expect(installMock).not.toHaveBeenCalled()
  })

  it('resetCoreExtensionConsent 恢复为 pending 可重新询问', async () => {
    const store = makeStore({ [STATE_KEY]: { [CORE_AI_EXTENSION_ID]: 'blocked' } })
    await resetCoreExtensionConsent(store, CORE_AI_EXTENSION_ID)
    expect(store._data.get(STATE_KEY)[CORE_AI_EXTENSION_ID]).toBe('pending')
    await ensureAiAssistantAutoInstall(store, '1.0', activateMock, async () => true)
    expect(installMock).toHaveBeenCalledTimes(1)
  })
})
