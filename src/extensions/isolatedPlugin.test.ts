// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import market from '../../index.json'
import { startIsolatedPlugin } from './isolatedPlugin'
import { bundledCode, grantKey } from './pluginTrust'
import type { InstalledPlugin } from './runtime'

const bridge = vi.hoisted(() => ({
  receive: (_message: { payload: unknown }) => {},
  unlisten: vi.fn(),
  emitTo: vi.fn(async (_label: string, _event: string, _payload: unknown) => {}),
  destroy: vi.fn(async () => {}),
  removeMenu: vi.fn(),
}))
vi.mock('./pluginMenu', () => ({ addToPluginsMenu: vi.fn(), removeFromPluginsMenu: bridge.removeMenu }))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: class {
    static getCurrent() {
      return {
        label: 'main',
        listen: async (_name: string, listener: typeof bridge.receive) => {
          bridge.receive = listener
          return bridge.unlisten
        },
        emitTo: bridge.emitTo,
      }
    }
    constructor() { bridge.receive({ payload: { type: 'ready' } }) }
    once() {}
    destroy = bridge.destroy
  },
}))

const plugin: InstalledPlugin = { id: 'test', main: 'main.js', dir: 'test', permissions: ['fs.read'] }

it('隔离扩展仅能使用已授权的桥方法，停用时释放监听、菜单和窗口', async () => {
  const editor = { getEditorValue: vi.fn(() => '正文'), setEditorValue: vi.fn() }
  const starting = startIsolatedPlugin(plugin, 'source', { pluginNotice: vi.fn() }, editor)
  await Promise.resolve()
  const [channel, event, payload] = bridge.emitTo.mock.calls[0]
  expect(channel).toMatch(/^extension-main--/)
  expect(event).toBe(channel)
  expect(payload).toEqual({ type: 'start', code: 'source' })
  bridge.receive({ payload: { type: 'active' } })
  const instance = await starting
  bridge.receive({ payload: { type: 'request', id: 1, method: 'read' } })
  expect(bridge.emitTo).toHaveBeenLastCalledWith(channel, channel, { type: 'response', id: 1, result: '正文' })
  bridge.receive({ payload: { type: 'request', id: 2, method: 'write', args: ['替换'] } })
  expect(bridge.emitTo).toHaveBeenLastCalledWith(channel, channel, { type: 'response', id: 2, error: expect.any(String) })
  expect(editor.setEditorValue).not.toHaveBeenCalled()
  const stopping = instance.deactivate()
  bridge.receive({ payload: { type: 'stopped' } })
  await stopping
  expect(bridge.unlisten).toHaveBeenCalledOnce()
  expect(bridge.destroy).toHaveBeenCalledOnce()
  expect(bridge.removeMenu).toHaveBeenCalledWith(plugin.id)
  bridge.receive({ payload: { type: 'request', id: 3, method: 'read' } })
  expect(editor.getEditorValue).toHaveBeenCalledOnce()
})

it('官方条目比对主文件摘要，兼容授权绑定代码与权限集合', () => {
  const item = market.items.find(entry => entry.id === 'ai-assistant')!
  const official = { ...plugin, id: item.id }
  expect(bundledCode(official, item.install.sha256)).toBe(true)
  expect(bundledCode(official, 'changed')).toBe(false)
  expect(bundledCode(plugin, item.install.sha256)).toBe(false)
  const key = grantKey(plugin, 'digest')
  expect(grantKey(plugin, 'other')).not.toBe(key)
  expect(grantKey({ ...plugin, permissions: ['fs.write'] }, 'digest')).not.toBe(key)
})
