// @vitest-environment jsdom
// mathBlockReparse.test.ts — 所见模式块级公式**局部**重解析（perf F-1.2）
//
// 背景：旧实现每次文档改动后延迟 240ms 执行
//   getMarkdown() → 若全文含 `$$...$$` → replaceAll(全文)
// replaceAll 内部 tr.replace(0, docSize) 重建整篇文档：
//   - 含公式的文档里编辑任何内容都触发
//   - 光标被映射到文档尾（"光标瞬间跳到底部"）
//   - undo 粒度被放大成"整篇文档替换"
//
// 本测试覆盖验收要求的四点：
//   ① 文档内容等价        —— 局部重解析后文档结构与预期一致
//   ② 选区位置保持        —— 重解析不把光标甩到文档尾
//   ③ 未发生整篇 replaceAll —— 非公式区域的内容节点保持同一对象身份
//   ④ 编辑非 math 区域时不触发 math 重解析
//
// 测试层级：editor-state 级（构造真实 Milkdown editor → dispatch 事务 → 断言 doc/selection）。
// 为什么不用纯字符串快照：需要真实 ProseMirror 文档与事务映射才能验证
// "局部 dispatch" 与 "选区保持" 这两条只能在 editor state 层断言的语义。

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Editor, rootCtx, defaultValueCtx, editorViewCtx, prosePluginsCtx } from '@milkdown/core'
import { commonmark } from '@milkdown/preset-commonmark'
import { remarkMathPlugin, mathInlineSchema, mathBlockSchema, katexOptionsCtx } from '@milkdown/plugin-math'
import { getMarkdown } from '@milkdown/utils'
import {
  buildLocalMathReparseTransaction,
  changedRangeOf,
  effectiveMathValue,
  findMathNodesInRange,
  mathChangedRangeKey,
  mathChangedRangePlugin,
  mathNodeNeedsReparse,
  restoreSelectionAfterReparse,
} from './mathBlockReparse'

let editor: any = null
let root: HTMLElement | null = null

async function makeEditor(md: string) {
  root = document.createElement('div')
  document.body.appendChild(root)
  editor = await Editor.make()
    .config((ctx: any) => {
      ctx.set(rootCtx, root)
      ctx.set(defaultValueCtx, md)
      // 注入改动范围捕获插件（与 index.ts 的接线保持一致）
      ctx.update(prosePluginsCtx, (ps: any) => [...ps, mathChangedRangePlugin])
    })
    .use(commonmark)
    .use(remarkMathPlugin)
    .use(katexOptionsCtx)
    .use(mathInlineSchema)
    .use(mathBlockSchema)
    .create()
  return editor
}

function view() {
  return editor.ctx.get(editorViewCtx)
}

/** 找到文档中第一个 math_block 节点的起始位置 */
function firstMathBlockPos(doc: any): number {
  let pos = -1
  doc.forEach((node: any, offset: number) => {
    if (pos < 0 && node.type.name === 'math_block') pos = offset
  })
  return pos
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(async () => {
  try { if (editor) await editor.destroy() } catch {}
  editor = null
  root = null
})

describe('changedRangeOf', () => {
  it('纯选区事务没有改动范围', async () => {
    await makeEditor('hello world')
    const v = view()
    const tr = v.state.tr.setSelection(v.state.selection)
    expect(changedRangeOf(tr)).toBe(null)
  })

  it('文本插入事务给出改动范围', async () => {
    await makeEditor('hello world')
    const v = view()
    const tr = v.state.tr.insertText('X', 1)
    const range = changedRangeOf(tr)
    expect(range).not.toBe(null)
    expect(range!.from).toBeGreaterThanOrEqual(0)
    expect(range!.to).toBeGreaterThan(range!.from)
  })
})

describe('findMathNodesInRange', () => {
  it('命中块级公式节点', async () => {
    await makeEditor('intro\n\n$$\nx^2\n$$\n\ntail')
    const doc = view().state.doc
    const pos = firstMathBlockPos(doc)
    expect(pos).toBeGreaterThanOrEqual(0)
    const hits = findMathNodesInRange(doc, pos, pos + 1)
    expect(hits.length).toBe(1)
    expect(hits[0].type).toBe('math_block')
    expect(hits[0].value).toBe('x^2')
  })

  it('范围之外的公式节点不命中', async () => {
    await makeEditor('intro\n\n$$\nx^2\n$$\n\ntail')
    const doc = view().state.doc
    const pos = firstMathBlockPos(doc)
    // 段落 "intro" 在公式之前，取它的范围
    const hits = findMathNodesInRange(doc, 0, 1)
    expect(hits.length).toBe(0)
    expect(pos).toBeGreaterThan(0)
  })

  it('行内公式节点也能命中', async () => {
    await makeEditor('text $a+b$ more')
    const doc = view().state.doc
    const hits = findMathNodesInRange(doc, 0, doc.content.size)
    expect(hits.length).toBe(1)
    expect(hits[0].type).toBe('math_inline')
    expect(hits[0].text).toBe('a+b')
  })
})

describe('局部重解析（perf F-1.2）', () => {
  it('① 文档内容等价：公式节点的 attrs.value 与内容对齐', async () => {
    await makeEditor('intro\n\n$$\nx^2\n$$\n\ntail')
    const v = view()
    const doc = v.state.doc
    const pos = firstMathBlockPos(doc)
    const node = doc.nodeAt(pos)
    expect(node.type.name).toBe('math_block')
    // 构造"内容被改过、attrs.value 过期"的节点（模拟用户在公式块里输入）
    const stale = node.type.create({ ...node.attrs, value: '' }, node.type.schema.text('x^3'))
    const tr = v.state.tr.replaceWith(pos, pos + node.nodeSize, stale)
    v.dispatch(tr)

    const doc2 = v.state.doc
    const pos2 = firstMathBlockPos(doc2)
    const node2 = doc2.nodeAt(pos2)
    expect(mathNodeNeedsReparse(node2)).toBe(true)

    const hits = findMathNodesInRange(doc2, pos2, pos2 + node2.nodeSize)
    const reparseTr = buildLocalMathReparseTransaction(v.state, hits)
    expect(reparseTr).not.toBe(null)
    v.dispatch(reparseTr!)

    const doc3 = v.state.doc
    const pos3 = firstMathBlockPos(doc3)
    const node3 = doc3.nodeAt(pos3)
    // attrs.value 已与内容对齐 → 序列化不再丢内容
    expect(node3.attrs.value).toBe('x^3')
    expect(effectiveMathValue(node3)).toBe('x^3')
    expect(mathNodeNeedsReparse(node3)).toBe(false)
    const md = await editor.action(getMarkdown())
    expect(md).toContain('x^3')
  })

  it('② 选区位置保持：重解析不把光标甩到文档尾', async () => {
    await makeEditor('intro\n\n$$\nx^2\n$$\n\ntail')
    const v = view()
    const doc = v.state.doc
    const pos = firstMathBlockPos(doc)
    const node = doc.nodeAt(pos)
    const stale = node.type.create({ ...node.attrs, value: '' }, node.type.schema.text('x^3'))
    // 把光标放在文档末尾段落里
    const tailPos = doc.content.size - 1
    let tr = v.state.tr.replaceWith(pos, pos + node.nodeSize, stale)
    tr = tr.setSelection(tr.selection.constructor.near(tr.doc.resolve(tailPos)))
    v.dispatch(tr)

    const selBefore = v.state.selection.from
    const hits = findMathNodesInRange(v.state.doc, pos, pos + node.nodeSize)
    const reparseTr = buildLocalMathReparseTransaction(v.state, hits)
    expect(reparseTr).not.toBe(null)
    restoreSelectionAfterReparse(reparseTr!)
    v.dispatch(reparseTr!)

    // 选区仍在文档尾部附近，没有被映射到文档最末尾之外
    const selAfter = v.state.selection.from
    expect(Math.abs(selAfter - selBefore)).toBeLessThanOrEqual(2)
    expect(selAfter).toBeLessThan(v.state.doc.content.size)
  })

  it('③ 未发生整篇 replaceAll：非公式区域的内容节点保持同一对象身份', async () => {
    await makeEditor('intro\n\n$$\nx^2\n$$\n\ntail')
    const v = view()
    const doc = v.state.doc
    const pos = firstMathBlockPos(doc)
    const node = doc.nodeAt(pos)
    const stale = node.type.create({ ...node.attrs, value: '' }, node.type.schema.text('x^3'))
    // 记录重解析前各顶层节点的对象身份
    const before: any[] = []
    doc.forEach((n: any) => before.push(n))
    v.dispatch(v.state.tr.replaceWith(pos, pos + node.nodeSize, stale))

    const doc2 = v.state.doc
    const hits = findMathNodesInRange(doc2, pos, pos + node.nodeSize)
    const reparseTr = buildLocalMathReparseTransaction(v.state, hits)
    expect(reparseTr).not.toBe(null)
    v.dispatch(reparseTr!)

    const doc3 = v.state.doc
    const after: any[] = []
    doc3.forEach((n: any) => after.push(n))
    expect(after.length).toBe(before.length)
    // 公式节点被替换了（对象身份变化），其余节点必须保持同一对象
    // —— 若是整篇 replaceAll，所有节点都会被重建，身份全部变化。
    expect(after[0]).toBe(before[0])
    expect(after[after.length - 1]).toBe(before[before.length - 1])
    expect(after[1]).not.toBe(before[1])
  })

  it('④ 编辑非 math 区域时不触发 math 重解析', async () => {
    await makeEditor('intro\n\n$$\nx^2\n$$\n\ntail')
    const v = view()
    const doc = v.state.doc
    const pos = firstMathBlockPos(doc)
    const node = doc.nodeAt(pos)

    // 在**第一个段落**（公式之前）里输入：改动范围不与公式节点相交
    const tr = v.state.tr.insertText('XY', 1)
    v.dispatch(tr)

    const doc2 = v.state.doc
    const range = mathChangedRangeKey.getState(v.state)
    expect(range).not.toBe(null)
    const hits = findMathNodesInRange(doc2, range!.from, range!.to)
    expect(hits.length).toBe(0)
    // 没有命中 → 不构造事务 → 不派发任何东西
    expect(buildLocalMathReparseTransaction(v.state, hits)).toBe(null)
    // 公式节点原封不动
    const pos2 = firstMathBlockPos(doc2)
    expect(doc2.nodeAt(pos2).attrs.value).toBe('x^2')
    expect(doc2.nodeAt(pos2).nodeSize).toBe(node.nodeSize)
  })

  it('行内公式不需要重解析（latex 就是内容）', async () => {
    await makeEditor('text $a+b$ more')
    const v = view()
    const doc = v.state.doc
    const hits = findMathNodesInRange(doc, 0, doc.content.size)
    expect(hits.length).toBe(1)
    const node = doc.nodeAt(hits[0].pos)
    expect(mathNodeNeedsReparse(node)).toBe(false)
    expect(buildLocalMathReparseTransaction(v.state, hits)).toBe(null)
  })

  it('无改动范围时不产生重解析事务', async () => {
    await makeEditor('plain text')
    const v = view()
    expect(buildLocalMathReparseTransaction(v.state, [])).toBe(null)
  })

  it('自动重解析事务不进 undo 栈（addToHistory:false）', async () => {
    await makeEditor('intro\n\n$$\nx^2\n$$\n\ntail')
    const v = view()
    const doc = v.state.doc
    const pos = firstMathBlockPos(doc)
    const node = doc.nodeAt(pos)
    const stale = node.type.create({ ...node.attrs, value: '' }, node.type.schema.text('x^3'))
    v.dispatch(v.state.tr.replaceWith(pos, pos + node.nodeSize, stale))

    const doc2 = v.state.doc
    const pos2 = firstMathBlockPos(doc2)
    const node2 = doc2.nodeAt(pos2)
    const hits = findMathNodesInRange(doc2, pos2, pos2 + node2.nodeSize)
    const reparseTr = buildLocalMathReparseTransaction(v.state, hits)
    expect(reparseTr).not.toBe(null)
    // 自动归一化不是用户编辑动作：进 undo 栈会让「撤销」先撤销它，
    // 表现为撤销失灵（项目内同类先例见 plugins/docBoundaryEscape.ts）。
    expect(reparseTr!.getMeta('addToHistory')).toBe(false)
  })

  it('无需重建时返回 null（不产生空事务）', async () => {
    await makeEditor('intro\n\n$$\nx^2\n$$\n\ntail')
    const v = view()
    const doc = v.state.doc
    const pos = firstMathBlockPos(doc)
    const node = doc.nodeAt(pos)
    // 已是规范形态 → 不需要重解析
    expect(mathNodeNeedsReparse(node)).toBe(false)
    const hits = findMathNodesInRange(doc, pos, pos + node.nodeSize)
    expect(buildLocalMathReparseTransaction(v.state, hits)).toBe(null)
  })
})
