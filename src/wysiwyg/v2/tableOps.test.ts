// @vitest-environment node
// tableOps.test.ts — 所见模式表格插入行/列的纯逻辑测试
//
// 覆盖：
//   1. 行插入：正文行上/下方、表头行下方、表头行上方（拒绝）
//   2. 列插入：左/右侧，全行同步，矩形性守卫
//   3. 单元格类型：行插入恒为 body 型（不产生第二个表头行）
//   4. 对齐继承：列插入继承被点击列，行插入继承表头行对应列
//   5. 选区落点：落在新单元格的空段落内
//   6. 守卫：表外位置、零宽度表头、非矩形表
//   7. 漂移守卫：真实 @milkdown/preset-gfm 的表格 content 表达式未变

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Schema } from '@milkdown/prose/model'
import { EditorState, TextSelection } from '@milkdown/prose/state'
import { tableNodes } from '@milkdown/prose/tables'
import {
  findTableContext,
  buildTableInsertTransaction,
  insertTableRow,
  insertTableColumn,
  isHeaderCellPos,
} from './tableOps'

// ---------------------------------------------------------------------------
// 与 Milkdown GFM preset 一致的 schema（复刻 @milkdown/preset-gfm 的表格定义）
// ---------------------------------------------------------------------------

const originalSchema = tableNodes({
  tableGroup: 'block',
  cellContent: 'paragraph',
  cellAttributes: {
    alignment: {
      default: 'left',
      getFromDOM: (dom: HTMLElement) => dom.style.textAlign || 'left',
      setDOMAttr: (value: unknown, attrs: Record<string, unknown>) => {
        attrs.style = `text-align: ${typeof value === 'string' ? value : 'left'}`
      },
    },
  },
})

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'inline*', group: 'block', toDOM: () => ['p', 0] },
    text: { group: 'inline' },
    table: { ...originalSchema.table, content: 'table_header_row table_row+' },
    table_header_row: { ...originalSchema.table_row, content: '(table_header)*' },
    table_row: { ...originalSchema.table_row, content: '(table_cell)*' },
    table_cell: { ...originalSchema.table_cell, content: 'paragraph' },
    table_header: { ...originalSchema.table_header, content: 'paragraph' },
  },
})

const para = (text?: string) => schema.node('paragraph', null, text ? [schema.text(text)] : [])

type RowSpec = { header: boolean; cells: { text: string; align: string }[] }

function buildDoc(rows: RowSpec[]) {
  const tableRows = rows.map((r) =>
    r.header
      ? schema.node('table_header_row', null, r.cells.map((c) => schema.node('table_header', { alignment: c.align }, [para(c.text)])))
      : schema.node('table_row', null, r.cells.map((c) => schema.node('table_cell', { alignment: c.align }, [para(c.text)]))),
  )
  return schema.node('doc', null, [schema.node('table', null, tableRows)])
}

/** 标准测试表：表头 + 2 行正文，2 列 */
function standardDoc() {
  return buildDoc([
    { header: true, cells: [{ text: 'H1', align: 'center' }, { text: 'H2', align: 'right' }] },
    { header: false, cells: [{ text: 'a', align: 'center' }, { text: 'b', align: 'right' }] },
    { header: false, cells: [{ text: 'c', align: 'center' }, { text: 'd', align: 'right' }] },
  ])
}

/** 计算某个单元格的绝对位置 */
function cellPos(doc: any, rowIndex: number, colIndex: number): number {
  const table = doc.firstChild
  let pos = 1 // 表格内容起点
  for (let i = 0; i < rowIndex; i++) pos += table.child(i).nodeSize
  const row = table.child(rowIndex)
  pos += 1
  for (let c = 0; c < colIndex; c++) pos += row.child(c).nodeSize
  return pos + 1 // 进入单元格内容
}

function stateAt(doc: any, pos: number) {
  return EditorState.create({ doc, selection: TextSelection.create(doc, pos) })
}

/** 取文档首个表格节点（测试构造保证存在） */
function firstTable(doc: any) {
  const t = doc.firstChild
  if (!t) throw new Error('文档缺少表格节点')
  return t
}

/** 以表格结构的可读形式描述文档 */
function describeTable(doc: any): string[] {
  const out: string[] = []
  doc.firstChild.forEach((row: any, ri: number) => {
    const cells: string[] = []
    row.forEach((cell: any) => {
      cells.push(`${cell.type.name}:${cell.attrs.alignment}:"${cell.textContent}"`)
    })
    out.push(`row${ri} [${row.type.name}] ${cells.join(' | ')}`)
  })
  return out
}

function applyOp(state: EditorState, pos: number, kind: Parameters<typeof buildTableInsertTransaction>[2]) {
  const tr = buildTableInsertTransaction(state, pos, kind)
  if (!tr) return null
  return state.apply(tr)
}

// ---------------------------------------------------------------------------

describe('wysiwyg/v2/tableOps — 行插入', () => {
  it('正文行下方插入新行，新行为 body 类型且位于正确位置', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 1, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'rowBelow')
    expect(next).not.toBeNull()
    const rows = describeTable(next!.doc)
    expect(rows).toHaveLength(4)
    expect(rows[0]).toContain('table_header_row')
    expect(rows[1]).toContain('"a"')
    expect(rows[2]).toContain('table_row')
    expect(rows[2]).toContain('""')
    expect(rows[3]).toContain('"c"')
  })

  it('正文行上方插入新行', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 2, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'rowAbove')
    expect(next).not.toBeNull()
    const rows = describeTable(next!.doc)
    expect(rows).toHaveLength(4)
    expect(rows[2]).toContain('""')
    expect(rows[3]).toContain('"c"')
  })

  it('表头行下方插入新行，新行是 body 行（不产生第二个表头行）', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 0, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'rowBelow')
    expect(next).not.toBeNull()
    const rows = describeTable(next!.doc)
    expect(rows).toHaveLength(4)
    expect(rows[0]).toContain('table_header_row')
    expect(rows[1]).toContain('table_row')
    expect(rows[1]).toContain('""')
    // 关键：表头行仍然只有一行，且新行使用 table_cell 而非 table_header
    expect(rows[1]).not.toContain('table_header')
    expect(next!.doc.check()).toBeUndefined()
  })

  it('表头行上方插入被拒绝（GFM 要求表头行为首行）', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 0, 0)
    expect(buildTableInsertTransaction(stateAt(doc, pos), pos, 'rowAbove')).toBeNull()
  })

  it('新行单元格继承表头行对应列的对齐', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 1, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'rowBelow')
    expect(next).not.toBeNull()
    const newRow = firstTable(next!.doc).child(2)
    expect(newRow.child(0).attrs.alignment).toBe('center')
    expect(newRow.child(1).attrs.alignment).toBe('right')
  })

  it('新行单元格内容为单个空段落', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 1, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'rowBelow')
    const newRow = firstTable(next!.doc).child(2)
    const cell = newRow.child(0)
    expect(cell.childCount).toBe(1)
    expect(cell.child(0).type.name).toBe('paragraph')
    expect(cell.child(0).childCount).toBe(0)
  })
})

describe('wysiwyg/v2/tableOps — 列插入', () => {
  it('右侧插入新列，所有行同步增列', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 1, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'columnRight')
    expect(next).not.toBeNull()
    const table = firstTable(next!.doc)
    expect(table.childCount).toBe(3)
    for (let i = 0; i < table.childCount; i++) {
      expect(table.child(i).childCount).toBe(3)
    }
    // 新列插在被点击列（第 0 列）右侧 → 索引 1
    const header = table.child(0)
    expect(header.child(0).textContent).toBe('H1')
    expect(header.child(1).textContent).toBe('')
    expect(header.child(2).textContent).toBe('H2')
    expect(header.child(1).type.name).toBe('table_header')
  })

  it('左侧插入新列，新列位于被点击列之前', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 1, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'columnLeft')
    expect(next).not.toBeNull()
    const header = firstTable(next!.doc).child(0)
    expect(header.child(0).textContent).toBe('')
    expect(header.child(1).textContent).toBe('H1')
    expect(header.child(2).textContent).toBe('H2')
  })

  it('列插入继承被点击列的对齐（表头行与正文行各自的对齐）', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 1, 0) // 正文行第 0 列，对齐 center
    const next = applyOp(stateAt(doc, pos), pos, 'columnRight')
    const table = firstTable(next!.doc)
    // 新列位于索引 1，继承被点击列（第 0 列）的对齐
    expect(table.child(0).child(1).attrs.alignment).toBe('center')
    expect(table.child(1).child(1).attrs.alignment).toBe('center')
    expect(table.child(2).child(1).attrs.alignment).toBe('center')
  })

  it('列插入时表头行插 header 型单元格、正文行插 body 型单元格', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 1, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'columnRight')
    const table = firstTable(next!.doc)
    expect(table.child(0).child(2).type.name).toBe('table_header')
    expect(table.child(1).child(2).type.name).toBe('table_cell')
    expect(next!.doc.check()).toBeUndefined()
  })

  it('非矩形表拒绝列插入', () => {
    const doc = buildDoc([
      { header: true, cells: [{ text: 'H1', align: 'left' }, { text: 'H2', align: 'left' }] },
      { header: false, cells: [{ text: 'a', align: 'left' }] },
    ])
    const pos = cellPos(doc, 0, 0)
    expect(buildTableInsertTransaction(stateAt(doc, pos), pos, 'columnRight')).toBeNull()
  })

  it('参差表（正文比表头窄）仍允许行插入，新行按表头宽度生成且类型为 body 型', () => {
    const doc = buildDoc([
      { header: true, cells: [{ text: 'H1', align: 'center' }, { text: 'H2', align: 'right' }, { text: 'H3', align: 'left' }] },
      { header: false, cells: [{ text: 'a', align: 'center' }] },
    ])
    const pos = cellPos(doc, 1, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'rowBelow')
    expect(next).not.toBeNull()
    const table = firstTable(next!.doc)
    // 新行按表头宽度（3）生成，类型为 body，插入在被点击行之后
    const newRow = table.child(2)
    expect(newRow.type.name).toBe('table_row')
    expect(newRow.childCount).toBe(3)
    expect(newRow.child(0).type.name).toBe('table_cell')
    // 对齐继承表头行对应列
    expect(newRow.child(0).attrs.alignment).toBe('center')
    expect(newRow.child(1).attrs.alignment).toBe('right')
    expect(newRow.child(2).attrs.alignment).toBe('left')
    expect(next!.doc.check()).toBeUndefined()
  })
})

describe('wysiwyg/v2/tableOps — 守卫与上下文', () => {
  it('表格外的位置返回 null', () => {
    const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('hello')])])
    const state = EditorState.create({ doc })
    expect(findTableContext(state, 1)).toBeNull()
    expect(buildTableInsertTransaction(state, 1, 'rowBelow')).toBeNull()
  })

  it('零宽度表头行返回 null', () => {
    const doc = schema.node('doc', null, [
      schema.node('table', null, [
        schema.node('table_header_row', null, []),
        schema.node('table_row', null, [schema.node('table_cell', null, [para('a')])]),
      ]),
    ])
    const pos = cellPos(doc, 1, 0)
    expect(findTableContext(stateAt(doc, pos), pos)).toBeNull()
  })

  it('表头行判定与命令守卫同源', () => {
    const doc = standardDoc()
    const headerPos = cellPos(doc, 0, 0)
    const bodyPos = cellPos(doc, 1, 0)
    expect(isHeaderCellPos(stateAt(doc, headerPos), headerPos)).toBe(true)
    expect(isHeaderCellPos(stateAt(doc, bodyPos), bodyPos)).toBe(false)
  })

  it('上下文包含表格起止位置与行列索引', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 2, 1)
    const ctx = findTableContext(stateAt(doc, pos), pos)
    expect(ctx).not.toBeNull()
    expect(ctx!.rowIndex).toBe(2)
    expect(ctx!.colIndex).toBe(1)
    expect(ctx!.isHeaderRow).toBe(false)
    expect(ctx!.tableEnd - ctx!.tableStart).toBe(ctx!.table.nodeSize)
  })

  it('导出的纯 API 不抛异常，异常输入一律返回 null', () => {
    const doc = standardDoc()
    const state = stateAt(doc, 0)
    // 越界位置、空文档位置均应安全返回 null，而非抛错
    expect(buildTableInsertTransaction(state, -1, 'rowBelow')).toBeNull()
    expect(buildTableInsertTransaction(state, doc.content.size + 100, 'rowBelow')).toBeNull()
    expect(findTableContext(state, -5)).toBeNull()
  })

  it('命令式接口返回 true/false 且未派发时不改变文档', () => {
    const doc = standardDoc()
    const bodyPos = cellPos(doc, 1, 0)
    const headerPos = cellPos(doc, 0, 0)
    const state = stateAt(doc, bodyPos)
    expect(insertTableRow(state, undefined, bodyPos, 'rowBelow')).toBe(true)
    expect(insertTableColumn(state, undefined, bodyPos, 'columnRight')).toBe(true)
    // 表头行上方插入被拒绝
    expect(insertTableRow(state, undefined, headerPos, 'rowAbove')).toBe(false)
    expect(state.doc).toBe(doc)
  })
})

describe('wysiwyg/v2/tableOps — 选区落点', () => {
  it('行插入后光标落在新行首个单元格内', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 1, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'rowBelow')
    const sel = next!.selection
    // 落点应在新行（第 2 行）的第 0 个单元格内
    const newRowStart = 1 + firstTable(next!.doc).child(0).nodeSize + firstTable(next!.doc).child(1).nodeSize
    expect(sel.$head.pos).toBeGreaterThan(newRowStart)
    expect(sel.$head.pos).toBeLessThan(newRowStart + firstTable(next!.doc).child(2).nodeSize)
  })

  it('列插入后光标落在新列的表头单元格内', () => {
    const doc = standardDoc()
    const pos = cellPos(doc, 1, 0)
    const next = applyOp(stateAt(doc, pos), pos, 'columnRight')
    const sel = next!.selection
    const header = firstTable(next!.doc).child(0)
    const headerStart = 1
    expect(sel.$head.pos).toBeGreaterThan(headerStart)
    expect(sel.$head.pos).toBeLessThan(headerStart + header.nodeSize)
  })
})

describe('wysiwyg/v2/tableOps — 真实依赖漂移守卫', () => {
  it('@milkdown/preset-gfm 的表格 content 表达式未变更', () => {
    // 通过 import.meta.resolve 定位已安装的真实依赖（pnpm 下 package.json 子路径不可导出）
    const resolved = (import.meta as any).resolve('@milkdown/preset-gfm') as string
    const libPath = fileURLToPath(resolved)
    const src = readFileSync(libPath, 'utf8')
    expect(src).toContain('content: "table_header_row table_row+"')
    expect(src).toContain('content: "(table_header)*"')
    expect(src).toContain('content: "(table_cell)*"')
  })

  it('测试用 schema 的 content 表达式与真实 preset 一致', () => {
    expect(schema.nodes.table.spec.content).toBe('table_header_row table_row+')
    expect(schema.nodes.table_header_row.spec.content).toBe('(table_header)*')
    expect(schema.nodes.table_row.spec.content).toBe('(table_cell)*')
  })
})
