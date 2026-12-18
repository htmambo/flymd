// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { checkRequest, networkAllowed, requestLog, setNetworkOption } from './networkPolicy'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => {}) }))

describe('网络设置', () => {
  it('仅在启用记录时保留最近 100 条请求来源，关闭即清空', () => {
    checkRequest('https://example.com/path')
    expect(requestLog()).toBe('')
    setNetworkOption('logRequests', true)
    for (let i = 0; i < 101; i++) checkRequest('https://example.com/private?query=' + i)
    expect(requestLog().split('\n')).toHaveLength(100)
    expect(requestLog()).not.toContain('private')
    setNetworkOption('logRequests', false)
    expect(requestLog()).toBe('')
  })

  it('单项开关互相独立，离线策略保留 IPC 并持续到重启', () => {
    setNetworkOption('onlineAI', false)
    expect(networkAllowed('announcements')).toBe(true)
    expect(networkAllowed('onlineAI')).toBe(false)
    setNetworkOption('offline', true)
    expect(networkAllowed('announcements')).toBe(false)
    expect(() => checkRequest('http://ipc.localhost/cmd')).not.toThrow()
    expect(() => checkRequest('https://example.org/')).toThrow('离线模式')
    setNetworkOption('offline', false)
    expect(networkAllowed()).toBe(false)
    expect(document.querySelectorAll('#flymd-offline-csp')).toHaveLength(1)
    expect(invoke).toHaveBeenLastCalledWith('set_network_policy', { offline: true, onlineAi: false })
  })
})
