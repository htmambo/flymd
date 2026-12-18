import { createMarkdownBlockModel, renderMarkdownBlock, type MarkdownBlockModelOptions } from './markdownBlocks'
import { previewHighlight } from './previewHighlight'
import { createPreviewMarkdownIt, ensureHljsForSource } from './previewRenderer'

// 在 Worker 内完成令牌渲染，避免跨线程传输时丢失 markdown-it 的原型方法。
self.onmessage = async ({ data }: MessageEvent<{ raw: string; options: MarkdownBlockModelOptions }>) => {
  try {
    const deps = { ...previewHighlight, debugRender: false }
    const [md] = await Promise.all([createPreviewMarkdownIt(deps), ensureHljsForSource(deps, data.raw)])
    const model = await createMarkdownBlockModel(data.raw, md, data.options)
    if (model.requiresLegacy) {
      model.blocks = []
    } else {
      for (const block of model.blocks) {
        if (!block.oversized) block.renderedHtml = renderMarkdownBlock(model, block, md)
        block.tokens = []
      }
    }
    model.tokens = []
    model.env = {}
    self.postMessage(model)
  } catch {
    self.postMessage(null)
  }
}
