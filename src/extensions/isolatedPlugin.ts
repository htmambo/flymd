import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { addToPluginsMenu, removeFromPluginsMenu } from './pluginMenu'
import type { InstalledPlugin } from './runtime'
import type { PluginHostDeps } from './pluginHost'

interface EditorBridge {
  getEditorValue(): string
  setEditorValue(text: string): void
}

type Message = { type: string; message?: string; id?: number; method?: string; args?: unknown[] }
export async function startIsolatedPlugin(p: InstalledPlugin, code: string, deps: Pick<PluginHostDeps, 'pluginNotice'>, editor: EditorBridge) {
  const owner = WebviewWindow.getCurrent()
  const channel = 'extension-' + owner.label + '--' + crypto.getRandomValues(new Uint32Array(4)).join('-')
  const send = (message: unknown) => owner.emitTo(channel, channel, message)
  let child: WebviewWindow | undefined
  let unlisten: (() => void) | undefined
  let active = false
  let disposed = false
  let stopped: (() => void) | undefined
  const dispose = () => {
    if (disposed) return
    disposed = true
    unlisten?.()
    window.removeEventListener('pagehide', dispose)
    removeFromPluginsMenu(p.id)
    void child?.destroy().catch(() => {})
  }
  function handleRequest({ method, args }: Message) {
    const text = args?.[0]
    if (method === 'read' && p.permissions?.includes('fs.read')) return editor.getEditorValue()
    if (typeof text !== 'string') throw new Error('无效扩展参数')
    if (method === 'write' && p.permissions?.includes('fs.write')) {
      editor.setEditorValue(text)
      return
    }
    if (!p.permissions?.includes('ui')) throw new Error('扩展缺少所需权限')
    if (method === 'notice') return deps.pluginNotice(text.slice(0, 500))
    if (method === 'menu') {
      addToPluginsMenu(p.id, { label: text.slice(0, 100), onClick: () => void send({ type: 'click' }) })
      return
    }
    throw new Error('未授权的扩展调用')
  }
  try {
    let ready!: () => void
    let fail!: (error: Error) => void
    const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject })
    unlisten = await owner.listen<Message>(channel, ({ payload }) => {
      if (disposed || !payload || typeof payload !== 'object') return
      if (payload.type === 'ready') void send({ type: 'start', code }).catch(fail)
      if (payload.type === 'active') { active = true; ready() }
      if (payload.type === 'stopped') stopped?.()
      if (payload.type === 'error') {
        if (active) deps.pluginNotice(String(payload.message).slice(0, 500), 'err')
        else fail(new Error(payload.message))
      }
      if (payload.type === 'request') {
        const response = { type: 'response', id: payload.id }
        try { void send({ ...response, result: handleRequest(payload) }).catch(() => {}) }
        catch (err) { void send({ ...response, error: String(err) }).catch(() => {}) }
      }
    })
    child = new WebviewWindow(channel, {
      url: 'plugin-runner.html?owner=' + encodeURIComponent(owner.label),
      visible: false, focus: false, skipTaskbar: true,
    })
    window.addEventListener('pagehide', dispose)
    void child.once('tauri://error', event => fail(new Error(String(event.payload))))
    const timer = setTimeout(() => fail(new Error('扩展启动超时')), 15000)
    try { await started } finally { clearTimeout(timer) }
  } catch (err) {
    dispose()
    throw err
  }
  return {
    openSettings: () => send({ type: 'settings' }),
    async deactivate() {
      try {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 500)
          stopped = () => { clearTimeout(timer); resolve() }
          void send({ type: 'stop' }).catch(stopped)
        })
      } finally { dispose() }
    },
  }
}
