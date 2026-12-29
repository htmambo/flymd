import type MarkdownIt from 'markdown-it'
import { createMarkdownBlockModel, renderMarkdownBlock, type MarkdownBlock, type MarkdownBlockModel, type MarkdownBlockModelOptions } from './markdownBlocks'
import type { PreviewRequest, PreviewResponse } from './markdownWorker'
import { previewHighlight } from './previewHighlight'
import { ensureHljsForSource } from './previewRenderer'

let active: ReturnType<typeof openWorker> | undefined

export function cancelPendingPreview(): void {
  active?.cancel()
  active = undefined
}

async function parseLocally(raw: string, md: MarkdownIt, options: MarkdownBlockModelOptions) {
  await ensureHljsForSource(previewHighlight, raw).catch(() => {})
  return createMarkdownBlockModel(raw, md, options)
}

// 仅保留最近访问的 HTML。单次视口本身超过预算时，至少留到下一次换区间。
function createHtmlCache(model: MarkdownBlockModel) {
  const recent = new Set<MarkdownBlock>()
  let chars = 0
  function touch(blocks: MarkdownBlock[]) {
    let count = 0
    for (const block of blocks) {
      if (block.renderedHtml === undefined) continue
      if (!recent.delete(block)) chars += block.renderedHtml.length
      recent.add(block)
      count++
    }
    for (const block of recent) {
      if (recent.size <= count || (recent.size <= 800 && chars <= 2 * 1024 * 1024)) break
      chars -= block.renderedHtml!.length
      delete block.renderedHtml
      recent.delete(block)
    }
  }
  touch(model.blocks)
  return touch
}

function openWorker(raw: string, md: MarkdownIt, options: MarkdownBlockModelOptions) {
  let worker: Worker | undefined = new Worker(new URL('./markdownWorker.ts', import.meta.url), { type: 'module' })
  let cancelled = false
  let requestId = 0
  let fallback: Promise<MarkdownBlockModel> | undefined
  const pending = new Map<number, (html?: string[]) => void>()
  let finishOpen: ((model?: MarkdownBlockModel) => void) | undefined
  const initial = new Promise<MarkdownBlockModel | undefined>(resolve => { finishOpen = resolve })

  function stop() {
    worker?.terminate()
    worker = undefined
    finishOpen?.()
    finishOpen = undefined
    for (const finish of pending.values()) finish()
    pending.clear()
  }

  function send(message: PreviewRequest) {
    try { worker?.postMessage(message) } catch { stop() }
  }

  async function loadMissing(blocks: MarkdownBlock[], id: number) {
    if (worker) {
      const html = await new Promise<string[] | undefined>(resolve => {
        pending.set(id, resolve)
        send({ type: 'blocks', requestId: id, indexes: blocks.map(block => block.index) })
      })
      if (cancelled || id !== requestId) return
      if (Array.isArray(html) && html.length === blocks.length && html.every(value => typeof value === 'string')) return html
      stop()
    }
    // 线程在首屏之后失败时只重建一次整篇上下文。取消的旧版本禁止启动回退。
    fallback ??= parseLocally(raw, md, options)
    const local = await fallback
    if (cancelled || id !== requestId) return
    return blocks.map(block => {
      const source = local.blocks[block.index]
      if (source?.key !== block.key) throw new Error('预览块索引不一致')
      return renderMarkdownBlock(local, source, md)
    })
  }

  function attachLoader(model: MarkdownBlockModel) {
    const touch = createHtmlCache(model)
    model.loadBlocks = async blocks => {
      if (cancelled) return false
      // 单个会话只有一个活跃视口。迟到的补块不能挤掉新视口即将使用的缓存。
      const id = ++requestId
      const missing = blocks.filter(block => !block.oversized && block.renderedHtml === undefined)
      if (missing.length) {
        const html = await loadMissing(missing, id)
        if (!html || cancelled || id !== requestId) return false
        for (let i = 0; i < missing.length; i++) missing[i].renderedHtml = html[i]
      }
      touch(blocks)
      return true
    }
  }

  worker.onerror = worker.onmessageerror = stop
  worker.onmessage = ({ data }: MessageEvent<PreviewResponse>) => {
    if (!worker) return
    if (data?.type === 'model' && finishOpen && Array.isArray(data.model?.blocks)) {
      if (!data.model.requiresLegacy) attachLoader(data.model)
      finishOpen(data.model)
      finishOpen = undefined
      if (data.model.requiresLegacy) stop()
    } else if (data?.type === 'blocks' && pending.has(data.requestId)) {
      pending.get(data.requestId)?.(data.html)
      pending.delete(data.requestId)
    } else {
      stop()
    }
  }
  send({ type: 'open', raw, options })
  const result = initial.then(async model => {
    if (cancelled) return
    if (model) return model
    const local = await parseLocally(raw, md, options)
    if (!cancelled) return local
  })
  function cancel() {
    cancelled = true
    stop()
  }
  return { raw, md, options, result, cancel }
}

export async function parsePreview(raw: string, md: MarkdownIt, options: MarkdownBlockModelOptions) {
  if (active && active.md === md && active.raw === raw && active.options.originalSource === options.originalSource &&
      active.options.originalLineOffset === options.originalLineOffset) return active.result
  cancelPendingPreview()
  if (raw.length >= 200_000 && typeof Worker !== 'undefined') {
    try {
      active = openWorker(raw, md, options)
      return active.result
    } catch (err) {
      console.warn('[preview] Worker 初始化失败，使用本地解析', err)
    }
  }
  return parseLocally(raw, md, options)
}
