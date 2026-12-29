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
    const current = parsePreview(raw + '新', md, {})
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

  it('真实 Worker 首批保留脚注，后续只取缺块，缓存有界且取消时释放等待者', async () => {
    const scope = { postMessage: (data: unknown) => worker.onmessage({ data: structuredClone(data) }), onmessage: null as any }
    vi.stubGlobal('self', scope)
    await import('./markdownWorker')
    const worker = {
      onmessage: (_event: { data: unknown }) => {},
      postMessage: vi.fn(message => { void scope.onmessage({ data: message }) }),
      terminate: vi.fn(),
    }
    vi.stubGlobal('Worker', class { constructor() { return worker } })
    const source = ['首屏[^a]', ...Array(1000).fill('字'.repeat(210)), '[后续][ref]', '[ref]: https://example.test/', '[^a]: 脚注'].join('\n\n')
    const model = (await parsePreview(source, md, {}))!
    expect(await parsePreview(source, md, {})).toBe(model)
    expect(worker.terminate).not.toHaveBeenCalled()
    expect(model.blocks[0].renderedHtml).toContain('首屏')
    expect(model.blocks[model.blocks.length - 1].renderedHtml).toContain('脚注')
    expect(model.blocks[80].renderedHtml).toBeUndefined()
    const target = model.blocks[1001]
    await model.loadBlocks!([model.blocks[0], target])
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'blocks', requestId: 1, indexes: [1001] })
    expect(target.renderedHtml).toContain('href="https://example.test/"')
    await model.loadBlocks!([target])
    expect(worker.postMessage).toHaveBeenCalledTimes(2)
    const obsolete = model.loadBlocks!([model.blocks[82]])
    const current = model.loadBlocks!([model.blocks[83]])
    expect(await obsolete).toBe(false)
    expect(await current).toBe(true)
    expect(model.blocks[82].renderedHtml).toBeUndefined()
    expect(model.blocks[83].renderedHtml).toContain('字')
    for (let i = 100; i < 1000; i += 100) await model.loadBlocks!(model.blocks.slice(i, i + 100))
    expect(model.blocks.filter(block => block.renderedHtml !== undefined).length).toBeLessThanOrEqual(800)
    expect(model.blocks[0].renderedHtml).toBeUndefined()
    worker.postMessage.mockImplementationOnce(() => {})
    const pending = model.loadBlocks!([model.blocks[0]])
    cancelPendingPreview()
    expect(await pending).toBe(false)
    expect(await model.loadBlocks!([model.blocks[0]])).toBe(false)
    expect(worker.terminate).toHaveBeenCalledTimes(1)
    expect(model.blocks[0].renderedHtml).toBeUndefined()
  })

  it('首批之后消息缺块时复用单次本地解析和原文引用', async () => {
    const source = [raw, '[链接][id]', '尾部', '[id]: https://example.test/'].join('\n\n')
    const { createMarkdownBlockModel } = await import('./markdownBlocks')
    const model = await createMarkdownBlockModel(source, md)
    for (const block of model.blocks) block.tokens = []
    const parse = vi.spyOn(md, 'parse')
    vi.stubGlobal('Worker', class {
      onmessage!: (event: { data: unknown }) => void
      postMessage(message: { type: string; requestId: number }) {
        this.onmessage({ data: message.type === 'open' ? { type: 'model', model } : { ...message, html: [] } })
      }
      terminate() {}
    })
    const result = (await parsePreview(source, md, {}))!
    await result.loadBlocks!([model.blocks[1]])
    await result.loadBlocks!([model.blocks[2]])
    expect(model.blocks[1].renderedHtml).toContain('href="https://example.test/"')
    expect(model.blocks[2].renderedHtml).toContain('尾部')
    expect(parse).toHaveBeenCalledTimes(1)
    parse.mockRestore()
  })
})
