// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('大文档源码编辑器', () => {
  let editor: HTMLTextAreaElement
  let mode: 'preview' | 'edit'
  let wysiwyg: boolean

  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = '<div class="container"><textarea class="editor" id="editor"></textarea><div id="preview"></div></div>'
    editor = document.querySelector('textarea')!
    mode = 'preview'
    wysiwyg = false
    vi.stubGlobal('flymdGetMode', () => mode)
    vi.stubGlobal('flymdGetWysiwygEnabled', () => wysiwyg)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    document.body.replaceChildren()
  })

  it('阅读和 CM6 仅更新文本索引，切回源码后测量行高并响应组合输入', async () => {
    const heights = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
    await import('./sourceLineNumbers')
    vi.advanceTimersByTime(900)
    const api = window as any
    const text = '甲\n'.repeat(149999) + '末尾'
    editor.value = text
    vi.advanceTimersByTime(32)
    const snapshot = api.flymdGetSourceEditorLinesSnapshot()
    expect(snapshot.lines).toHaveLength(150000)
    expect(api.flymdGetSourceViewportLine()).toBeNull()
    expect(snapshot.lineStarts[149999]).toBe(text.length - 2)
    expect(api.flymdGetSourceEditorPositionInfo(text.length)).toEqual({ row: 150000, col: 3, chars: text.length })
    mode = 'edit'
    wysiwyg = true
    editor.value = '一\n二\n三'
    window.dispatchEvent(new Event('flymd:mode:changed'))
    vi.advanceTimersByTime(32)
    expect(api.flymdGetSourceEditorLineText(3)).toBe('三')
    expect(heights).not.toHaveBeenCalled()
    expect(document.querySelector('.editor-line-number')).toBeNull()

    wysiwyg = false
    window.dispatchEvent(new Event('flymd:mode:changed'))
    vi.advanceTimersByTime(32)
    expect(heights).toHaveBeenCalled()
    expect(document.querySelectorAll('.editor-line-number')).toHaveLength(3)
    expect(api.flymdGetSourceViewportLine()).toBe(0)
    editor.dispatchEvent(new Event('compositionstart'))
    editor.value += '四'
    editor.dispatchEvent(new Event('input'))
    vi.advanceTimersByTime(32)
    expect(api.flymdGetSourceEditorLineText(3)).toBe('三')
    editor.dispatchEvent(new Event('compositionend'))
    vi.advanceTimersByTime(32)
    expect(api.flymdGetSourceEditorLineText(3)).toBe('三四')
  })

  it('分屏输入即时交给全局防抖，关闭后不再排入预览', async () => {
    mode = 'edit'
    const refresh = vi.fn()
    const cancel = vi.fn()
    const jump = vi.fn(() => true)
    vi.stubGlobal('flymdCancelSplitPreview', cancel)
    vi.stubGlobal('flymdIsVirtualPreview', () => true)
    vi.stubGlobal('flymdVirtualPreviewScrollToLine', jump)
    vi.stubGlobal('flymdGetSourceViewportLine', () => 708.25)
    vi.stubGlobal('innerWidth', 1280)
    vi.stubGlobal('flymdRefreshPreview', refresh)
    await import('./sourcePreviewSplit')
    vi.advanceTimersByTime(900)
    const api = window as any
    api.flymdSetSplitPreviewEnabled(true)
    const preview = document.querySelector<HTMLElement>('#preview')!
    Object.defineProperty(editor, 'scrollHeight', { value: 1000 })
    // 仅有一个超大块时，只有块内分页器可以滚动。
    editor.scrollTop = 1000
    api.flymdSyncSplitPreview()
    expect(jump).toHaveBeenLastCalledWith('end')
    Object.defineProperty(preview, 'scrollHeight', { value: 5000 })
    editor.scrollTop = 500
    api.flymdSyncSplitPreview()
    expect(jump).toHaveBeenLastCalledWith(708.25)
    editor.scrollTop = 1000
    api.flymdSyncSplitPreview()
    expect(jump).toHaveBeenLastCalledWith('end')
    editor.scrollTop = 250
    vi.stubGlobal('flymdGetSourceViewportLine', () => null)
    api.flymdSyncSplitPreview()
    expect(preview.scrollTop).toBe(1250)
    refresh.mockClear()
    editor.dispatchEvent(new Event('input'))
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledTimes(1)
    api.flymdSetSplitPreviewEnabled(false)
    expect(cancel).toHaveBeenCalledTimes(2)
    editor.dispatchEvent(new Event('input'))
    vi.advanceTimersByTime(500)
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
