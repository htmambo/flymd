import PluginWorker from './pluginWorker.ts?worker&inline'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'

// 仅可信中继页拥有事件权限。插件在无 DOM、无 Tauri API 的独立 Worker 中运行。
const view = getCurrentWebviewWindow()
const owner = new URLSearchParams(location.search).get('owner')
const channel = view.label
if (!owner || !/^main(?:-.*)?$/.test(owner) || !channel.startsWith('extension-')) throw new Error('Invalid extension host')
const send = (message: unknown) => view.emitTo(owner, channel, message)
let worker: Worker | undefined
await view.listen<{ type: string; code?: string }>(channel, ({ payload }) => {
  if (payload.type === 'start' && typeof payload.code === 'string' && !worker) {
    const url = URL.createObjectURL(new Blob([payload.code], { type: 'text/javascript' }))
    worker = new PluginWorker()
    worker.onmessage = event => {
      if (event.data?.type === 'active') URL.revokeObjectURL(url)
      void send(event.data)
    }
    worker.onerror = event => { void send({ type: 'error', message: event.message }) }
    worker.postMessage({ type: 'start', url })
  } else worker?.postMessage(payload)
})
await send({ type: 'ready' })
