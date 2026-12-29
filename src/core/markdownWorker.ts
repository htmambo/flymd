import { createMarkdownBlockModel, renderMarkdownBlock, type MarkdownBlockModel, type MarkdownBlockModelOptions } from './markdownBlocks'
import { previewHighlight } from './previewHighlight'
import { createPreviewMarkdownIt, ensureHljsForSource } from './previewRenderer'
import type MarkdownIt from 'markdown-it'

export type PreviewRequest =
  | { type: 'open'; raw: string; options: MarkdownBlockModelOptions }
  | { type: 'blocks'; requestId: number; indexes: number[] }
export type PreviewResponse =
  | { type: 'model'; model: MarkdownBlockModel }
  | { type: 'blocks'; requestId: number; html: string[] }
  | { type: 'error' }

const INITIAL_BLOCK_COUNT = 80
let session: { model: MarkdownBlockModel; md: MarkdownIt } | undefined

function reply(message: PreviewResponse) {
  self.postMessage(message)
}

// 一个 Worker 对应一个文档版本。保留整篇 token 和 env，使后续块共享引用和脚注定义。
self.onmessage = async ({ data }: MessageEvent<PreviewRequest>) => {
  try {
    if (data.type === 'blocks') {
      if (!session) return reply({ type: 'error' })
      const { model, md } = session
      const html = data.indexes.map(index => renderMarkdownBlock(model, model.blocks[index], md))
      reply({ type: 'blocks', requestId: data.requestId, html })
      return
    }

    const deps = { ...previewHighlight, debugRender: false }
    const [md] = await Promise.all([createPreviewMarkdownIt(deps), ensureHljsForSource(deps, data.raw)])
    const model = await createMarkdownBlockModel(data.raw, md, data.options)
    session = { model, md }
    const blocks = model.requiresLegacy ? [] : model.blocks.map(block => {
      const copy = { ...block, tokens: [] }
      if (!block.oversized && (block.index < INITIAL_BLOCK_COUNT || block.footnoteTail)) {
        copy.renderedHtml = renderMarkdownBlock(model, block, md)
      }
      return copy
    })
    reply({ type: 'model', model: { ...model, blocks, tokens: [], env: {} } })
  } catch {
    reply({ type: 'error' })
  }
}
