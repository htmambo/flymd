// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Cm6ModeHost } from './cm6ModeHost'
import { SOURCE_LINE_NUMBERS_CHANGED_EVENT } from '../core/sourceLineNumbersPref'

let container: HTMLDivElement
let textarea: HTMLTextAreaElement

beforeEach(() => {
  document.body.innerHTML = ''
  container = document.createElement('div')
  textarea = document.createElement('textarea')
  document.body.append(container, textarea)
})

describe('Cm6ModeHost', () => {
  it('初始化失败时移除临时宿主，源码和选区仍可用', async () => {
    textarea.value = '测试文档'
    textarea.setSelectionRange(1, 3)
    await expect(Cm6ModeHost.create({ container, editor: textarea, extensions: [{} as any] })).rejects.toThrow()
    expect(container.childElementCount).toBe(0)
    expect(textarea.value).toBe('测试文档')
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 3])
  })

  it('切换标签时保留先写入的目标文本', async () => {
    textarea.value = 'A'
    const host = await Cm6ModeHost.create({ container, editor: textarea })
    textarea.value = 'B'
    expect(host.destroy().text).toBe('B')
    expect(textarea.value).toBe('B')
  })

  it('用户编辑同步到 textarea 并复用现有 input 副作用', async () => {
    textarea.value = 'before'
    const host = await Cm6ModeHost.create({ container, editor: textarea })
    const onInput = vi.fn()
    textarea.addEventListener('input', onInput)
    ;(host as any).engine.view.dispatch({ changes: { from: 6, insert: ' after' } })
    expect(textarea.value).toBe('before after')
    expect(onInput).toHaveBeenCalledTimes(1)
    host.destroy()
  })

  it('外部写入不派发 input，销毁保留文本与选区', async () => {
    textarea.value = 'old'
    const host = await Cm6ModeHost.create({ container, editor: textarea })
    const onInput = vi.fn()
    textarea.addEventListener('input', onInput)
    textarea.value = 'external'
    textarea.selectionStart = textarea.selectionEnd = 3
    host.syncFromTextarea()
    expect(host.getDoc()).toBe('external')
    expect(onInput).not.toHaveBeenCalled()
    const snapshot = host.destroy()
    expect(snapshot.text).toBe('external')
    expect(textarea.value).toBe('external')
    expect(textarea.selectionStart).toBe(3)
    expect(container.childElementCount).toBe(0)
  })

  it('相同文本不做全量替换', async () => {
    textarea.value = 'same'
    const host = await Cm6ModeHost.create({ container, editor: textarea })
    const replace = vi.spyOn((host as any).engine, 'replaceDocument')
    host.syncFromTextarea()
    expect(replace).not.toHaveBeenCalled()
    host.destroy()
  })

  it('组合输入期间延迟外部替换到 compositionend', async () => {
    textarea.value = 'old'
    const host = await Cm6ModeHost.create({ container, editor: textarea })
    Object.defineProperty((host as any).engine.view, 'composing', { configurable: true, value: true })
    textarea.value = 'external'
    host.syncFromTextarea()
    expect(host.getDoc()).toBe('old')
    Object.defineProperty((host as any).engine.view, 'composing', { configurable: true, value: false })
    host.root.dispatchEvent(new Event('compositionend'))
    expect(host.getDoc()).toBe('external')
    host.destroy()
  })

  it('销毁异常仍保留最新同步镜像', async () => {
    textarea.value = 'before'
    const host = await Cm6ModeHost.create({ container, editor: textarea })
    ;(host as any).engine.view.dispatch({ changes: { from: 6, insert: ' after' } })
    vi.spyOn((host as any).engine, 'destroy').mockImplementation(() => { throw new Error('injected') })
    const snapshot = host.destroy()
    expect(snapshot.text).toBe('before after')
    expect(textarea.value).toBe('before after')
    expect(container.childElementCount).toBe(0)
  })

  it('组合期间待同步的外部新文本不被旧引擎快照覆盖，销毁幂等且隔离迟到事件', async () => {
    textarea.value = 'old'
    const host = await Cm6ModeHost.create({ container, editor: textarea })
    Object.defineProperty((host as any).engine.view, 'composing', { configurable: true, value: true })
    textarea.value = 'new external'
    host.syncFromTextarea()
    const engineDestroy = vi.spyOn((host as any).engine, 'destroy')
    const replaceDocument = vi.spyOn((host as any).engine, 'replaceDocument')
    const snapshot = host.destroy()
    expect(snapshot.text).toBe('new external')
    expect(textarea.value).toBe('new external')
    expect(engineDestroy).toHaveBeenCalledTimes(1)
    expect(host.destroy()).toBe(snapshot)
    expect(engineDestroy).toHaveBeenCalledTimes(1)
    host.root.dispatchEvent(new Event('compositionend'))
    host.syncFromTextarea()
    expect(replaceDocument).not.toHaveBeenCalled()
  })

  // 「源码行号」开关必须能实时驱动大文件 CM6 视图的行号栏
  it('「源码行号」偏好变更即时显隐 CM6 行号栏', async () => {
    const host = await Cm6ModeHost.create({ container, editor: textarea })
    expect(container.querySelector('.cm-gutters')).not.toBeNull()
    window.dispatchEvent(new CustomEvent(SOURCE_LINE_NUMBERS_CHANGED_EVENT, { detail: { enabled: false } }))
    expect(container.querySelector('.cm-gutters')).toBeNull()
    window.dispatchEvent(new CustomEvent(SOURCE_LINE_NUMBERS_CHANGED_EVENT, { detail: { enabled: true } }))
    expect(container.querySelector('.cm-gutters')).not.toBeNull()
    host.destroy()
  })

  it('销毁后不再响应偏好变更（不残留监听、不抛错）', async () => {
    const host = await Cm6ModeHost.create({ container, editor: textarea })
    const setLineNumbersEnabled = vi.spyOn((host as any).engine, 'setLineNumbersEnabled')
    host.destroy()
    window.dispatchEvent(new CustomEvent(SOURCE_LINE_NUMBERS_CHANGED_EVENT, { detail: { enabled: false } }))
    expect(setLineNumbersEnabled).not.toHaveBeenCalled()
    expect(host.root.querySelector('.cm-gutters')).toBeNull()
  })
})
