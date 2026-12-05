// @vitest-environment jsdom
// 性能基线 harness（评审要求 F-1.9）
//
// 目的：F-1.6 / F-1.7 / F-1.8 都是性能项，"测试通过"不等于"变快且没坏"。
// 本 harness 用固定规模 fixture 测量关键路径耗时，可在 CI / node 下无头运行
// （vitest + jsdom，不依赖 GUI/真实浏览器）。
//
// 覆盖的关键路径：
//   1) markdown 块模型构建（src/core/markdownBlocks.ts）
//   2) 虚拟预览块消毒批处理（src/core/virtualPreview.ts）
//   3) 快速搜索过滤（src/ui/quickSearch.ts）
//   4) 预览预处理（src/core/previewRenderer.ts）
//
// 运行方式：
//   pnpm vitest run src/perf/bench.test.ts
// 输出会打印每个关键路径的实测耗时（见下方 console.log）。

import { describe, it, expect, vi } from 'vitest'
import type MarkdownIt from 'markdown-it'
import { createPreviewMarkdownIt, documentHasFencedCode, preprocessMarkdownCore } from '../core/previewRenderer'
import { createMarkdownBlockModel } from '../core/markdownBlocks'
import { VirtualPreview } from '../core/virtualPreview'
import { buildFileSearchIndex, filterFileIndex } from '../ui/quickSearch'
import { makeFileList, makeLargeMarkdown } from './fixtures'

// 5 万行文档的块模型构建本身就是秒级操作（这正是被测量的对象），
// 按文件放宽超时，只影响超时判定，不放宽断言。
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const deps = {
  getHljsCore: () => null,
  normalizeHljsLang: (lang: string) => lang.trim().toLowerCase(),
  ensureHljsCore: async () => null,
  debugRender: false,
}

/** 计时辅助：跑 n 轮取中位数 */
function medianMs(fn: () => void | Promise<void>, rounds = 3): number {
  const samples: number[] = []
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now()
    void fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]
}

async function medianMsAsync(fn: () => Promise<void>, rounds = 3): Promise<number> {
  const samples: number[] = []
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now()
    await fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]
}

describe('性能基线 harness（F-1.9）', () => {
  it('markdown 块模型构建（5 万行文档）', async () => {
    const md: MarkdownIt = await createPreviewMarkdownIt(deps)
    const source = makeLargeMarkdown(50000)
    // 预热：首次调用包含模块懒加载与 JIT 预热，不计入基线
    await createMarkdownBlockModel(source, md)
    const ms = await medianMsAsync(async () => {
      const model = await createMarkdownBlockModel(source, md)
      expect(model.blocks.length).toBeGreaterThan(1000)
    }, 5)
    console.log(`[perf] markdownBlockModel (50k lines): ${ms.toFixed(1)}ms`)
    expect(ms).toBeLessThan(60_000)
  })

  it('预览预处理 preprocessMarkdownCore（5 万行文档）', async () => {
    const source = makeLargeMarkdown(50000)
    await preprocessMarkdownCore(source)
    const ms = await medianMsAsync(async () => {
      await preprocessMarkdownCore(source)
    }, 5)
    console.log(`[perf] preprocessMarkdownCore (50k lines): ${ms.toFixed(1)}ms`)
    expect(ms).toBeLessThan(60_000)
  })

  it('虚拟预览块消毒批处理（挂载 300 块）', async () => {
    const md: MarkdownIt = await createPreviewMarkdownIt(deps)
    const source = makeLargeMarkdown(4000)
    const model = await createMarkdownBlockModel(source, md)

    const samples: number[] = []
    let lastCalls = 0
    // 每轮都用**全新**的 renderer：否则第二轮起 lastRange 未变 → 复用已挂载块 → 不再消毒
    for (let i = 0; i < 3; i++) {
      const scroller = document.createElement('div')
      const host = document.createElement('div')
      scroller.appendChild(host)
      document.body.appendChild(scroller)
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 4000 })

      let sanitizeCalls = 0
      // 模拟真实的消毒器：一次 async 边界（sanitizePreviewHtml 是 async）
      // + 一次与块大小成比例的 CPU 工作（DOMPurify 的解析+白名单匹配）
      const sanitize = async (html: string) => {
        sanitizeCalls++
        await Promise.resolve()
        let acc = 0
        for (let i = 0; i < html.length; i++) acc = (acc * 31 + html.charCodeAt(i)) | 0
        return acc === 0 ? html : html
      }
      const renderer = new VirtualPreview(scroller, host, { md, sanitize })
      const t0 = performance.now()
      await renderer.setDocument(model)
      samples.push(performance.now() - t0)
      lastCalls = sanitizeCalls
      renderer.destroy()
      document.body.removeChild(scroller)
    }
    samples.sort((a, b) => a - b)
    const ms = samples[Math.floor(samples.length / 2)]
    console.log(`[perf] virtualPreview sanitize: ${ms.toFixed(1)}ms, sanitize calls=${lastCalls}`)
    expect(lastCalls).toBeGreaterThan(0)
  })

  it('快速搜索过滤（5000 条文件）', () => {
    const files = makeFileList(5000)
    const index = buildFileSearchIndex(files)
    const queries = ['文档-12', 'dir-3', 'xyz', 'nomatch-xyz']
    const ms = medianMs(() => {
      for (const q of queries) filterFileIndex(index, q)
    }, 5)
    console.log(`[perf] quickSearch filter (5000 files x ${queries.length} queries): ${ms.toFixed(1)}ms`)
    expect(ms).toBeLessThan(60_000)
  })

  it('结构改动确实生效（批量消毒的批次次数可断言）', async () => {
    const md: MarkdownIt = await createPreviewMarkdownIt(deps)
    const source = makeLargeMarkdown(4000)
    const model = await createMarkdownBlockModel(source, md)
    const scroller = document.createElement('div')
    const host = document.createElement('div')
    scroller.appendChild(host)
    document.body.appendChild(scroller)
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 4000 })
    // 记录"同一时刻并发在飞的消毒数"：批处理后应大于 1（逐块串行时恒为 1）
    let inFlight = 0
    let maxInFlight = 0
    const sanitize = async (html: string) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await Promise.resolve()
      await Promise.resolve()
      inFlight--
      return html
    }
    const renderer = new VirtualPreview(scroller, host, { md, sanitize })
    await renderer.setDocument(model)
    console.log(`[perf] virtualPreview max concurrent sanitize: ${maxInFlight}`)
    // 批量并发：并发度必须 > 1（逐块串行时恒为 1）
    expect(maxInFlight).toBeGreaterThan(1)
    renderer.destroy()
  })

  it('结构改动确实生效（hljs 仅在文档含围栏代码块时加载）', () => {
    // 判定"文档是否含围栏代码块"是 hljs 按需加载的开关
    expect(documentHasFencedCode('正文\n\n```js\nconst a = 1\n```\n')).toBe(true)
    expect(documentHasFencedCode('正文\n\n```\nplain\n```\n')).toBe(true)
    expect(documentHasFencedCode('正文里提到 ``` 但不是围栏')).toBe(false)
    expect(documentHasFencedCode('没有代码块的纯文本文档')).toBe(false)
    expect(documentHasFencedCode('')).toBe(false)
    // 行首最多允许 3 个空格缩进的围栏
    expect(documentHasFencedCode('   ```\nx\n   ```\n')).toBe(true)
    // 4 个空格缩进不是围栏
    expect(documentHasFencedCode('    ```\nx\n    ```\n')).toBe(false)
  })
})
