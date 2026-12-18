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
// 断言门禁（重要）：
//   阈值不再使用拍脑袋的常量（如历史的 60_000ms），而是从 src/perf/baseline.json
//   读取实测基线并乘以 multiplier（当前为 3）。这样任何现实可感的回退
//   （例如把 O(n) 扫描换成多趟全量比较、把虚拟化渲染退化成整篇渲染）
//   都会让本测试变红。
//   基线来源：2026-12-05 实测，commit 409b2c3，Linux x64 / Node 24.15.0 / jsdom。
//   基线只反映 JS 计算成本，不含 WebView 布局与绘制；GUI 侧指标请用
//   docs/perf/benchmark-protocol.md 定义的协议单独采集，两套基线不可混用。
//
// 统计量：best-of-N（多轮取最小值）+ 超标复测一次，原因见 bestOfMsAsync 注释。
//   真正的实现回退会让每一轮都变慢，因此门禁区分力与"取中位数"一致；
//   取最小值只是剔除全量并发测试时的 CPU 争用噪声（噪声单边，只会让测量变慢）。
//
// 运行方式：
//   pnpm vitest run src/perf/bench.test.ts
// 输出会打印每个关键路径的实测耗时（见下方 console.log）。

import { describe, it, expect, vi } from 'vitest'
import type MarkdownIt from 'markdown-it'
import { createPreviewMarkdownIt, documentHasFencedCode, preprocessMarkdownCore } from '../core/previewRenderer'
import { createMarkdownBlockModel } from '../core/markdownBlocks'
import DOMPurify from 'dompurify'
import { sanitizePreviewWith } from '../core/sanitize'
import { VirtualPreview } from '../core/virtualPreview'
import { buildFileSearchIndex, filterFileIndex } from '../ui/quickSearch'
import { makeFileList, makeLargeMarkdown } from './fixtures'
import baseline from './baseline.json'

// 5 万行文档的块模型构建本身就是秒级操作（这正是被测量的对象），
// 按文件放宽超时，只影响超时判定，不放宽断言。
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

/** 基线倍数：允许基线 3 倍以内的波动仍视为通过（见 baseline.json） */
const MULTIPLIER = baseline.multiplier

/** 取某个指标的阈值（基线 × 倍数） */
function thresholdOf(key: keyof typeof baseline.metrics): number {
  return baseline.metrics[key] * MULTIPLIER
}

/** 生成统一的失败消息：实测值 / 阈值 / 基线，便于定位回退点 */
function perfMessage(label: string, ms: number, key: keyof typeof baseline.metrics): string {
  const base = baseline.metrics[key]
  const threshold = thresholdOf(key)
  return `${label} 实测 ${ms.toFixed(1)}ms 超过阈值 ${threshold.toFixed(1)}ms（基线 ${base}ms × ${MULTIPLIER}）`
}

const deps = {
  getHljsCore: () => null,
  normalizeHljsLang: (lang: string) => lang.trim().toLowerCase(),
  ensureHljsCore: async () => null,
  debugRender: false,
}

/**
 * 计时辅助：跑 n 轮取**最小值**（best-of-N），不用中位数。
 *
 * 为什么不用中位数：全量测试时 vitest 并行跑 126 个测试文件，本文件的墙钟耗时
 * 会被其它 worker 的 CPU 争用抬高（实测 quickSearch 从 1.2ms 涨到 5.5ms，
 * 约 4.5 倍）。这种噪声是**单边**的——争用只会让测量变慢，不会让它变快，
 * 因此"最小值"是唯一能代表"实现本身的成本"的稳健统计量，中位数则会被
 * 调度噪声污染。
 *
 * 判据方向保持不变：实现回退会让**每一轮**都变慢，best-of-N 同样会变红，
 * 所以门禁的区分力不受影响。
 */
async function bestOfMsAsync(fn: () => Promise<void>, rounds = 9): Promise<number> {
  const samples: number[] = []
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now()
    await fn()
    samples.push(performance.now() - t0)
  }
  return Math.min(...samples)
}

/** 争用确认重试之间的等待（ms）：让并行的其它 worker 先跑完一小段 */
const CONTENTION_SETTLE_MS = 250

/**
 * 抗争用的测量：先测一次；只有当**超标**时才等待并复测一次，取两次里更小的值。
 *
 * 这样做的理由：全量 `pnpm test` 会并行跑 126 个测试文件，本文件可能撞上
 * 其它 worker 的 CPU 争用峰值，墙钟被单边抬高（实测 preprocessMarkdownCore
 * 从 27ms 抖到 97ms，而阈值是 94.8ms）。争用是**瞬时**的，等一下复测通常
 * 就能拿到干净样本。
 *
 * 门禁区分力不受影响：真正的实现回退会让**每一次**测量都超标（劣化验证里
 * 指标超标 8~30 倍），复测同样超标 → 依然变红；而争用噪声复测一次即回落。
 */
async function measureContentionTolerant(
  fn: () => Promise<void>,
  threshold: number,
  rounds = 9,
): Promise<number> {
  const first = await bestOfMsAsync(fn, rounds)
  if (first < threshold) return first
  await new Promise<void>(resolve => setTimeout(resolve, CONTENTION_SETTLE_MS))
  const second = await bestOfMsAsync(fn, rounds)
  return Math.min(first, second)
}

describe('性能基线 harness（F-1.9）', () => {
  it('markdown 块模型构建（5 万行文档）', async () => {
    const md: MarkdownIt = await createPreviewMarkdownIt(deps)
    const source = makeLargeMarkdown(50000)
    // 预热：首次调用包含模块懒加载与 JIT 预热，不计入基线
    await createMarkdownBlockModel(source, md)
    const threshold = thresholdOf('markdownBlockModel50k')
    const ms = await measureContentionTolerant(async () => {
      const model = await createMarkdownBlockModel(source, md)
      expect(model.blocks.length).toBeGreaterThan(1000)
    }, threshold, 5)
    console.log(`[perf] markdownBlockModel (50k lines): ${ms.toFixed(1)}ms`)
    expect(ms, perfMessage('markdownBlockModel(50k)', ms, 'markdownBlockModel50k')).toBeLessThan(threshold)
  })

  it('预览预处理 preprocessMarkdownCore（5 万行文档）', async () => {
    const source = makeLargeMarkdown(50000)
    await preprocessMarkdownCore(source)
    const threshold = thresholdOf('preprocessMarkdownCore50k')
    const ms = await measureContentionTolerant(async () => {
      await preprocessMarkdownCore(source)
    }, threshold, 9)
    console.log(`[perf] preprocessMarkdownCore (50k lines): ${ms.toFixed(1)}ms`)
    expect(ms, perfMessage('preprocessMarkdownCore(50k)', ms, 'preprocessMarkdownCore50k')).toBeLessThan(threshold)
  })

  it.each([
    { height: 4000, metric: 'virtualPreviewSanitize300', real: false },
    { height: 800, metric: 'virtualPreviewDOMPurify800', real: true },
  ] as const)('虚拟预览 $metric（$height px 视口）', async ({ height, metric, real }) => {
    const md: MarkdownIt = await createPreviewMarkdownIt(deps)
    const source = makeLargeMarkdown(4000)
    const model = await createMarkdownBlockModel(source, md)

    let lastCalls = 0
    // 每轮都用**全新**的 renderer：否则第二轮起 lastRange 未变 → 复用已挂载块 → 不再消毒
    const runOnce = async (): Promise<number> => {
      const scroller = document.createElement('div')
      const host = document.createElement('div')
      scroller.appendChild(host)
      document.body.appendChild(scroller)
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: height })
      let sanitizeCalls = 0
      const sanitize = async (html: string) => {
        sanitizeCalls++
        if (real) return sanitizePreviewWith(DOMPurify, html)
        // 保留旧基线的异步边界和逐字符计算，供历史版本对照。
        await Promise.resolve()
        let acc = 0
        for (let i = 0; i < html.length; i++) acc = (acc * 31 + html.charCodeAt(i)) | 0
        return acc === 0 ? html : html
      }
      const renderer = new VirtualPreview(scroller, host, { md, sanitize })
      const t0 = performance.now()
      await renderer.setDocument(model)
      const elapsed = performance.now() - t0
      lastCalls = sanitizeCalls
      renderer.destroy()
      document.body.removeChild(scroller)
      return elapsed
    }

    const threshold = thresholdOf(metric)
    // best-of-N：取最小值，理由同 bestOfMs（争用噪声单边，只会让测量变慢）
    const ms = await measureContentionTolerant(async () => {
      await runOnce()
    }, threshold, 9)
    console.log(`[perf] ${metric}: ${ms.toFixed(1)}ms, sanitize calls=${lastCalls}`)
    expect(lastCalls).toBeGreaterThan(0)
    expect(ms, perfMessage(metric, ms, metric)).toBeLessThan(threshold)
  })

  it('5 万行文档在文首插入空行后复用可见节点', async () => {
    const md = await createPreviewMarkdownIt(deps)
    const source = makeLargeMarkdown(50000)
    const scroller = document.createElement('div')
    const host = document.createElement('div')
    scroller.appendChild(host)
    document.body.appendChild(scroller)
    Object.defineProperty(scroller, 'clientHeight', { value: 800 })
    const renderer = new VirtualPreview(scroller, host, { md, sanitize: html => sanitizePreviewWith(DOMPurify, html) })
    try {
      await renderer.setDocument(await createMarkdownBlockModel(source, md))
      const visible = Array.from(host.querySelectorAll('.virtual-block'))
      await renderer.setDocument(await createMarkdownBlockModel('\n' + source, md))
      const reused = visible.filter(node => host.contains(node)).length
      console.log('[perf] 50k reused', reused, '/', visible.length)
      expect(visible.length).toBeGreaterThan(10)
      expect(reused / visible.length).toBeGreaterThanOrEqual(0.9)
    } finally {
      renderer.destroy()
      scroller.remove()
    }
  })

  it('快速搜索过滤（5000 条文件）', async () => {
    const files = makeFileList(5000)
    const index = buildFileSearchIndex(files)
    const queries = ['文档-12', 'dir-3', 'xyz', 'nomatch-xyz']
    const threshold = thresholdOf('quickSearch5000x4')
    const ms = await measureContentionTolerant(async () => {
      for (const q of queries) filterFileIndex(index, q)
    }, threshold, 9)
    console.log(`[perf] quickSearch filter (5000 files x ${queries.length} queries): ${ms.toFixed(1)}ms`)
    expect(ms, perfMessage('quickSearch(5000 文件 × 4 查询)', ms, 'quickSearch5000x4')).toBeLessThan(threshold)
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
