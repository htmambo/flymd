import type MarkdownIt from 'markdown-it'
import { createMarkdownBlockModel, type MarkdownBlockModel, type MarkdownBlockModelOptions } from './markdownBlocks'
import { previewHighlight } from './previewHighlight'
import { ensureHljsForSource } from './previewRenderer'

let cancel: (() => void) | undefined
export function cancelPendingPreview(): void {
  cancel?.()
}

export async function parsePreview(raw: string, md: MarkdownIt, options: MarkdownBlockModelOptions) {
  cancelPendingPreview()
  if (raw.length >= 200_000 && typeof Worker !== 'undefined') {
    try {
      const result = await new Promise<MarkdownBlockModel | null | undefined>((resolve, reject) => {
        const worker = new Worker(new URL('./markdownWorker.ts', import.meta.url), { type: 'module' })
        let settled = false
        const finish = (model?: MarkdownBlockModel | null) => {
          if (settled) return
          settled = true
          worker.terminate()
          cancel = undefined
          resolve(model)
        }
        cancel = () => finish()
        worker.onmessage = event => finish(event.data)
        worker.onerror = worker.onmessageerror = () => finish(null)
        try { worker.postMessage({ raw, options }) } catch (err) {
          settled = true
          worker.terminate()
          cancel = undefined
          reject(err)
        }
      })
      if (result !== null) return result
    } catch (err) {
      console.warn('[preview] Worker 初始化失败，使用本地解析', err)
    }
  }
  await ensureHljsForSource(previewHighlight, raw).catch(() => {})
  return createMarkdownBlockModel(raw, md, options)
}
