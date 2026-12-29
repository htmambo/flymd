// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { codeFolding, foldEffect, unfoldEffect } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { Cm6Editor } from './cm6Editor'
import { createCm6LivePreview } from './cm6LivePreview'

let parent: HTMLDivElement
beforeEach(() => {
  document.body.innerHTML = ''
  parent = document.createElement('div')
  document.body.appendChild(parent)
})

function waitForWidgets(): Promise<void> {
  return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
}

describe('cm6LivePreview interaction', () => {
  it('粘贴大量公式时等待真实视口，避免为全文创建替换组件', async () => {
    const view = new EditorView({
      parent,
      doc: '开头\n',
      extensions: createCm6LivePreview({ render: el => { el.textContent = '公式' } }),
    })
    try {
      await waitForWidgets()
      view.dispatch({ changes: { from: view.state.doc.length, insert: '$$\nx\n$$\n\n'.repeat(1000) } })
      const decorations = view.state.facet(EditorView.decorations)
      expect(decorations.every(set => typeof set === 'function' || set.size === 0)).toBe(true)
      await waitForWidgets()
      expect(parent.querySelector('.cm6-rendered-block')).not.toBeNull()
    } finally {
      view.destroy()
    }
  })

  it('长公式替换后保持挂载，折叠和展开仍生效', async () => {
    const source = 'before\n\n$$\n' + 'x+'.repeat(20) + '1\n$$\n\nafter'
    const editor = new Cm6Editor({
      parent,
      document: source,
      onChange: () => {},
      extensions: [codeFolding(), ...createCm6LivePreview({ render: el => { el.textContent = '公式' } })],
    })
    const view = EditorView.findFromDOM(editor.dom)!
    try {
      await waitForWidgets()
      const widget = parent.querySelector('.cm6-rendered-block')
      expect(widget).not.toBeNull()
      expect(view.visibleRanges.length).toBeGreaterThan(1)
      await waitForWidgets()
      expect(parent.querySelector('.cm6-rendered-block')).toBe(widget)
      const fold = { from: source.indexOf('$$'), to: source.lastIndexOf('$$') + 2 }
      view.dispatch({ effects: foldEffect.of(fold) })
      expect(parent.querySelector('.cm6-rendered-block')).toBeNull()
      view.dispatch({ effects: unfoldEffect.of(fold) })
      expect(parent.querySelector('.cm6-rendered-block')).not.toBeNull()
    } finally {
      editor.destroy()
    }
  })

  it('前文插入后点击复用的渲染块，光标落在更新后的源码位置', async () => {
    const source = 'before\n\n$$\nx^2\n$$\n\nafter'
    const editor = new Cm6Editor({
      parent,
      document: source,
      onChange: () => {},
      extensions: createCm6LivePreview({
        render: element => { element.textContent = '渲染完成' },
      }),
    })
    await waitForWidgets()
    const widget = parent.querySelector('.cm6-rendered-block') as HTMLElement | null
    expect(widget?.textContent).toBe('渲染完成')
    const view = EditorView.findFromDOM(editor.dom)!
    view.dispatch({ changes: { from: 2, insert: '前文' } })
    expect(parent.querySelector('.cm6-rendered-block')).toBe(widget)
    widget?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(parent.querySelector('.cm6-rendered-block')).toBeNull()
    expect(view.state.selection.main.anchor).toBe(source.indexOf('$$') + 2)
    editor.destroy()
  })

  it('异步渲染失败时显示完整源码', async () => {
    const editor = new Cm6Editor({
      parent,
      document: 'before\n\n```mermaid\nA-->B\n```',
      onChange: () => {},
      extensions: createCm6LivePreview({
        render: async () => { throw new Error('invalid diagram') },
      }),
    })
    await waitForWidgets()
    expect(parent.querySelector('.cm6-rendered-block')?.textContent).toBe('A-->B')
    editor.destroy()
  })
})
