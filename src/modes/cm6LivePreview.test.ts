import { describe, expect, it } from 'vitest'
import { EditorState, type ChangeSpec } from '@codemirror/state'
import { parseCm6Blocks, updateCm6Blocks } from './cm6LivePreview'

describe('cm6LivePreview.parseCm6Blocks', () => {
  it('连续编辑、合并行、切换围栏和多区替换与完整解析一致', () => {
    let state = EditorState.create({ doc: '标题\n段落\n~~~mermaid\nA-->B\n~~~\n$$\nx\n$$' })
    let blocks = parseCm6Blocks(state.doc.toString())
    function edit(changes: ChangeSpec) {
      const transaction = state.update({ changes })
      blocks = updateCm6Blocks(blocks, transaction)
      state = transaction.state
      expect(blocks).toEqual(parseCm6Blocks(state.doc.toString()))
    }
    edit({ from: 0, insert: '新' })
    edit({ from: state.doc.line(4).to, insert: '\nB-->C' })
    edit({ from: state.doc.line(4).to, to: state.doc.line(5).from })
    edit([{ from: 1, insert: '行\n' }, { from: state.doc.line(7).from, insert: '4+' }])
    const opening = state.doc.line(4).from
    edit({ from: opening, to: opening + 1 })
    edit({ from: opening, insert: '~' })
    edit({ from: state.doc.length - 1, to: state.doc.length })
    edit({ from: state.doc.length, insert: '$' })
  })

  it('识别 mermaid、数学围栏和 $$ 块并保留源码', () => {
    const source = '前导\n\n```mermaid\nA-->B\n```\n\n$$\nx^2\n$$\n\n```katex\ny=1\n```'
    const blocks = parseCm6Blocks(source)
    expect(blocks.map(block => block.kind)).toEqual(['mermaid', 'math', 'math'])
    expect(blocks.map(block => block.source)).toEqual(['A-->B', 'x^2', 'y=1'])
    for (const block of blocks) expect(source.slice(block.from, block.to)).toContain(block.source)
  })

  it('未闭合块不进入替换装饰', () => {
    expect(parseCm6Blocks('```mermaid\nA-->B')).toEqual([])
    expect(parseCm6Blocks('$$\nx^2')).toEqual([])
  })

  it('普通代码围栏不参与 Live Preview widget', () => {
    expect(parseCm6Blocks('```ts\nconst x = 1\n```')).toEqual([])
  })

  it('支持引用、缩进、~~~ 围栏与带参数 info string', () => {
    const source = '> ~~~mermaid theme=dark\n> A-->B\n> ~~~\n\n  ```math\n  y=2\n  ```'
    const blocks = parseCm6Blocks(source)
    expect(blocks.map(block => block.kind)).toEqual(['mermaid', 'math'])
    expect(blocks[0].source).toBe('> A-->B')
    expect(blocks[1].source).toBe('  y=2')
  })
})
