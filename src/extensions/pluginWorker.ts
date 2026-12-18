// 仅传送结构化数据，主窗口逐项核对方法与授权。
const pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void }>()
let nextId = 0
function call(method: string, ...args: unknown[]) {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    self.postMessage({ type: 'request', id, method, args })
  })
}
let click: (() => void) | undefined
const context = {
  getEditorValue: () => call('read'),
  setEditorValue: (text: string) => call('write', text),
  ui: { notice: (text: string) => call('notice', text) },
  addMenuItem: ({ label, onClick }: { label: string; onClick?: () => void }) => {
    click = onClick
    return call('menu', label)
  },
}
let plugin: { activate?(ctx: typeof context): unknown; openSettings?(ctx: typeof context): unknown; deactivate?(): unknown }
self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'start') {
      plugin = await import(/* @vite-ignore */ data.url)
      await plugin.activate?.(context)
      self.postMessage({ type: 'active' })
    } else if (data.type === 'response') {
      const request = pending.get(data.id)
      pending.delete(data.id)
      if (data.error) request?.reject(new Error(data.error))
      else request?.resolve(data.result)
    } else if (data.type === 'click') await click?.()
    else if (data.type === 'settings') await plugin.openSettings?.(context)
    else if (data.type === 'stop') {
      await plugin.deactivate?.()
      self.postMessage({ type: 'stopped' })
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err) })
  }
}
export {}
