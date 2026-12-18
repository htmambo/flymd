import { afterEach, describe, expect, it, vi } from 'vitest'
import MarkdownIt from 'markdown-it'
import { cancelPendingPreview, parsePreview } from './previewScheduler'

const raw = 'x'.repeat(200_000)
const md = new MarkdownIt()
afterEach(() => {
  cancelPendingPreview()
  vi.unstubAllGlobals()
})

describe('预览调度', () => {
  it('新请求终止旧线程，迟到的响应不影响当前任务', async () => {
    const workers: FakeWorker[] = []
    class FakeWorker {
      constructor() { workers.push(this) }
      onmessage!: (event: { data: unknown }) => void
      postMessage() {}
      terminate = vi.fn()
    }
    vi.stubGlobal('Worker', FakeWorker)
    const old = parsePreview(raw, md, {})
    const current = parsePreview(raw, md, {})
    expect(await old).toBeUndefined()
    workers[0].onmessage({ data: {} })
    cancelPendingPreview()
    expect(await current).toBeUndefined()
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('线程加载失败回退到主线程解析', async () => {
    vi.stubGlobal('Worker', class {
      onerror!: () => void
      postMessage() { this.onerror() }
      terminate() {}
    })
    expect((await parsePreview(raw, md, {}))?.source).toBe(raw)
  })
})
