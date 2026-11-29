// 所见模式：表格插入行/列的纯逻辑
//
// 为什么自研而不用 prosemirror-tables 原生命令：
// Milkdown 的 GFM 表格 schema 与 stock prosemirror-tables 不同 ——
//   table content      = "table_header_row table_row+"（表头行必须是首行）
//   table_header_row   = "(table_header)*"
//   table_row          = "(table_cell)*"
//   table_header_row 与 table_row 的 tableRole 同为 "row"
// 因此 stock 的 tableNodeTypes(schema).row 存在二义，原生 addRowBefore/addRowAfter
// 在表头行上会插入类型错误的行节点（实测会清空表头并丢失正文行）。
//
// 这里改为「整表重建 + 单步 replaceWith」：
//   1. 结构化判定表头（table 的首个子节点即表头行），不依赖任何类型名；
//   2. 逐个构造新行/新列节点，全部是节点运算，不涉及文档位置；
//   3. 用单个 replaceWith 原子替换，杜绝逐格 insert 的位置算术与 mapping 漂移。
//
// 对齐继承规则：列插入取「被点击列」的对齐，行插入取「表头行对应列」的对齐。

import type { Node as ProseNode } from '@milkdown/prose/model'
import { TextSelection } from '@milkdown/prose/state'
import type { EditorState, Transaction } from '@milkdown/prose/state'

export type TableInsertKind = 'rowAbove' | 'rowBelow' | 'columnLeft' | 'columnRight'

/** 单元格所属表格的定位结果 */
export type TableContext = {
  /** 表格节点 */
  table: ProseNode
  /** 表格节点在文档中的起始位置（节点本身起点，非内容起点） */
  tableStart: number
  /** 表格节点结束位置（= tableStart + table.nodeSize） */
  tableEnd: number
  /** 命中单元格所在的行索引（0 = 表头行） */
  rowIndex: number
  /** 命中单元格在所在行内的列索引 */
  colIndex: number
  /** 命中单元格是否位于表头行 */
  isHeaderRow: boolean
}

const TABLE_ROLE = 'table'

function isTableNode(node: ProseNode): boolean {
  return node.type.spec.tableRole === TABLE_ROLE
}

/**
 * 定位 pos 所在的表格上下文。
 *
 * 判定完全基于结构：向上找到 tableRole 为 table 的祖先节点，
 * 其首个子节点即表头行（GFM 要求表头行为首行）。
 *
 * 返回 null 的情形：
 * - pos 不在表格内；
 * - 表头行没有任何单元格（宽度为 0，列语义无从谈起）。
 */
export function findTableContext(state: EditorState, pos: number): TableContext | null {
  try {
    const doc = state.doc
    if (pos < 0 || pos > doc.content.size) return null
    const $pos = doc.resolve(pos)

    // 向上找到表格节点
    let tableDepth = -1
    for (let d = $pos.depth; d > 0; d--) {
      if (isTableNode($pos.node(d))) {
        tableDepth = d
        break
      }
    }
    if (tableDepth < 0) return null

    const table = $pos.node(tableDepth)
    const headerRow = table.firstChild
    if (!headerRow) return null
    if (headerRow.childCount === 0) return null

    const tableStart = $pos.before(tableDepth)
    // 表格内容起点 = 表格节点起点 + 1（越过节点起始标记）
    const contentStart = tableStart + 1

    // 定位命中单元格所在行：在表格的直接子节点中按位置区间查找
    let rowIndex = -1
    let rowStart = contentStart
    for (let i = 0; i < table.childCount; i++) {
      const row = table.child(i)
      const rowEnd = rowStart + row.nodeSize
      if (pos >= rowStart && pos < rowEnd) {
        rowIndex = i
        break
      }
      rowStart = rowEnd
    }
    if (rowIndex < 0) return null

    const row = table.child(rowIndex)
    // 定位命中单元格在行内的列索引
    let colIndex = -1
    let cellStart = rowStart + 1
    for (let c = 0; c < row.childCount; c++) {
      const cell = row.child(c)
      const cellEnd = cellStart + cell.nodeSize
      if (pos >= cellStart && pos < cellEnd) {
        colIndex = c
        break
      }
      cellStart = cellEnd
    }
    if (colIndex < 0) return null

    return {
      table,
      tableStart,
      tableEnd: tableStart + table.nodeSize,
      rowIndex,
      colIndex,
      isHeaderRow: rowIndex === 0,
    }
  } catch {
    return null
  }
}

/** 读取单元格的 alignment 属性（不存在时返回 undefined） */
function alignmentOf(cell: ProseNode | undefined): string | undefined {
  const align = cell?.attrs?.alignment
  return typeof align === 'string' ? align : undefined
}

/**
 * 构造一个新单元格：沿用给定单元格的类型，内容为单个空段落。
 * createAndFill 会补齐内容约束所需的最少内容（cell 内容为 paragraph）。
 *
 * @param alignment 对齐值；不传时沿用 source 自身的 alignment
 */
function createCellLike(source: ProseNode, alignment?: string): ProseNode | null {
  const attrs: Record<string, unknown> = {}
  const align = alignment ?? alignmentOf(source)
  if (align !== undefined) attrs.alignment = align
  try {
    return source.type.createAndFill(attrs) ?? null
  } catch {
    return null
  }
}

/**
 * 计算新表格节点。
 *
 * @param kind  操作类型
 * @param ctx   表格上下文
 */
function buildNewTable(
  kind: TableInsertKind,
  ctx: TableContext,
): { table: ProseNode; targetRowIndex: number; targetColIndex: number } | null {
  const table = ctx.table
  const rows: ProseNode[] = []
  table.forEach((row) => rows.push(row))

  const headerRow = rows[0]
  const width = headerRow.childCount

  if (kind === 'rowAbove' || kind === 'rowBelow') {
    // 表头行上方无法插入：GFM 要求表头行为首行
    if (kind === 'rowAbove' && ctx.isHeaderRow) return null

    // 行插入恒为 body 行：类型取自现存第一条 body 行，
    // 绝不能沿用表头行类型（那会产生第二个 table_header_row，违反 schema）。
    const bodyRowTemplate = rows.find((_, i) => i > 0)
    if (!bodyRowTemplate) return null

    const cells: ProseNode[] = []
    for (let c = 0; c < width; c++) {
      // 单元格类型取自 body 行已有单元格（body 行的首列类型即 body 单元格类型）；
      // 参差表下 body 行可能比表头窄，此时该列没有对应单元格，回退到 body 行首列取类型。
      const typeSource =
        bodyRowTemplate.childCount > 0 ? bodyRowTemplate.child(c < bodyRowTemplate.childCount ? c : 0) : undefined
      if (!typeSource) return null
      // 对齐继承表头行对应列（GFM 的列对齐以表头为准）
      const headerAlign = alignmentOf(c < headerRow.childCount ? headerRow.child(c) : undefined)
      const cell = createCellLike(typeSource, headerAlign)
      if (!cell) return null
      cells.push(cell)
    }

    let newRow: ProseNode
    try {
      newRow = bodyRowTemplate.type.create(null, cells)
    } catch {
      return null
    }

    const insertAt = kind === 'rowAbove' ? ctx.rowIndex : ctx.rowIndex + 1
    const newRows = rows.slice()
    newRows.splice(insertAt, 0, newRow)
    const newTable = table.type.create(table.attrs, newRows)
    return { table: newTable, targetRowIndex: insertAt, targetColIndex: 0 }
  }

  // 列插入：要求矩形表，否则会产生非法 GFM 网格
  for (const row of rows) {
    if (row.childCount !== width) return null
  }

  const insertAt = kind === 'columnLeft' ? ctx.colIndex : ctx.colIndex + 1
  const newRows: ProseNode[] = []
  for (const row of rows) {
    const typeSource = row.childCount > 0 ? row.child(0) : undefined
    if (!typeSource) return null
    // 新单元格类型沿用该行既有单元格的类型（表头行 → header 型，正文行 → body 型）
    // 对齐继承「被点击列」
    const alignSource = ctx.colIndex < row.childCount ? row.child(ctx.colIndex) : typeSource
    const align = alignmentOf(alignSource)
    const attrs: Record<string, unknown> = {}
    if (align !== undefined) attrs.alignment = align
    let newCell: ProseNode | null
    try {
      newCell = typeSource.type.createAndFill(attrs) ?? null
    } catch {
      newCell = null
    }
    if (!newCell) return null

    const cells: ProseNode[] = []
    row.forEach((cell) => cells.push(cell))
    cells.splice(insertAt, 0, newCell)
    newRows.push(row.type.create(row.attrs, cells))
  }

  const newTable = table.type.create(table.attrs, newRows)
  return { table: newTable, targetRowIndex: 0, targetColIndex: insertAt }
}

/**
 * 计算新表格中目标单元格的文档位置（落在其空段落内）。
 */
function targetCellPos(tableStart: number, table: ProseNode, rowIndex: number, colIndex: number): number {
  let pos = tableStart + 1
  for (let i = 0; i < rowIndex; i++) pos += table.child(i).nodeSize
  const row = table.child(rowIndex)
  pos += 1 // 进入行内容
  for (let c = 0; c < colIndex; c++) pos += row.child(c).nodeSize
  pos += 1 // 进入单元格内容（段落起始）
  return pos
}

/**
 * 生成插入行/列的事务；不满足前置条件时返回 null。
 *
 * 该函数是纯逻辑：不触碰 DOM、不依赖编辑器实例，仅消费 EditorState。
 */
export function buildTableInsertTransaction(
  state: EditorState,
  pos: number,
  kind: TableInsertKind,
): Transaction | null {
  const ctx = findTableContext(state, pos)
  if (!ctx) return null

  try {
    const built = buildNewTable(kind, ctx)
    if (!built) return null

    const tr = state.tr.replaceWith(ctx.tableStart, ctx.tableEnd, built.table)
    const cellPos = targetCellPos(ctx.tableStart, built.table, built.targetRowIndex, built.targetColIndex)
    // 落点：新单元格的空段落内
    tr.setSelection(TextSelection.near(tr.doc.resolve(cellPos)))
    tr.scrollIntoView()
    return tr
  } catch {
    return null
  }
}

/** 命令式包装：直接派发事务 */
export function insertTableRow(
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
  pos: number,
  kind: 'rowAbove' | 'rowBelow',
): boolean {
  const tr = buildTableInsertTransaction(state, pos, kind)
  if (!tr) return false
  if (dispatch) dispatch(tr)
  return true
}

export function insertTableColumn(
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
  pos: number,
  kind: 'columnLeft' | 'columnRight',
): boolean {
  const tr = buildTableInsertTransaction(state, pos, kind)
  if (!tr) return false
  if (dispatch) dispatch(tr)
  return true
}

/** 判断某位置是否位于表头行（供菜单置灰使用，与命令守卫同源） */
export function isHeaderCellPos(state: EditorState, pos: number): boolean {
  const ctx = findTableContext(state, pos)
  return ctx ? ctx.isHeaderRow : false
}
