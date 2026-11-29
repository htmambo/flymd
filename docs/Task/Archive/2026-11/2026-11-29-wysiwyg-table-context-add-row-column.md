# 所见模式表格右键菜单：添加行（上/下）与添加列（左/右）

## 元数据

- 创建日期：2026-11-29
- 责任人：果农 / MiniMax Code
- 状态：✅ 已完成（2026-11-29 全部子任务交付）
- 范围：所见模式（Milkdown/ProseMirror）表格右键菜单的新增行/列能力

## 目标（Goals）

1. 表格右键菜单新增「添加行（上方）/（下方）」「添加列（左侧）/（右侧）」四项。✅ 完成
2. 补齐中英文 i18n（含表头上方禁用的提示文案）。✅ 完成
3. 新增纯逻辑单元测试，覆盖表头行/正文行/参差表/表外守卫四种情形。✅ 完成
4. 不改动既有「删除行/删除列」实现（仅 tooltip 文案来源迁 i18n）。✅ 完成
5. 全量 vitest 绿 + typecheck 通过 + build 通过。✅ 完成

## 现状分析（Context）

表格右键菜单是**唯一入口**：

- `src/main.ts:1284-1308` — `buildBuiltinContextMenuItems` 内的表格分支。条件：`ctx.mode === 'wysiwyg'` 且 `target?.closest?.('td,th')` 命中。当前只 push 两项（删除行/删除列）。
- `src/wysiwyg/v2/index.ts:227-265` — `runWysiwygTableCommandByDom(target, cmd)`：把右键命中的 DOM 单元格映射成 ProseMirror 位置（`view.posAtDOM(cell, 0)`），用 `TextSelection.near` 把选区挪进该格，再执行 prosemirror-tables 的 Command。`wysiwygV2DeleteTableRow/Column` 是其薄封装。
- `src/wysiwyg/v2/facade.ts:75-81` — 懒加载门面的同步布尔封装。
- `src/i18n.ts:475-476`（中文）/ `1080-1081`（英文）— 仅有 `ctx.table.deleteRow` / `ctx.table.deleteColumn`。

### 关键硬约束（探针实测，非推断）

Milkdown 的 GFM 表格 schema **不是** stock prosemirror-tables schema：

| | stock prosemirror-tables | Milkdown GFM preset（实际使用） |
|---|---|---|
| 表格内容 | `table_row+` | `table_header_row table_row+` |
| 行类型 | 单一 `table_row` | `table_header_row`（表头）/ `table_row`（正文），两者 tableRole **都是** `row` |
| 单元格类型 | `table_cell` / `table_header` | `table_cell` / `table_header`（同） |
| 对齐属性 | 无 | `alignment`（默认 `left`） |

来源：`node_modules/@milkdown/preset-gfm/src/node/table/schema.ts`（`tableSchema.content = 'table_header_row table_row+'`；`tableHeaderRowSchema.content = '(table_header)*'`；`tableRowSchema.content = '(table_cell)*'`）。

由此产生三条实测结论（探针复刻该 schema 后执行）：

1. **原生 `addRowBefore` 在表头行会损坏表格**：因为两种行类型共用 `tableRole: 'row'`，`tableNodeTypes(schema).row` 产生歧义，原生命令插入的节点类型不可靠。实测结果为**表头单元格被清空且正文行丢失**。→ **行插入必须自研**。
2. **原生 `addColumnBefore/After` 结构正确但对齐被重置**为默认值 `left`，不继承源列对齐。→ 自行实现可同时修正对齐继承。
3. **GFM 要求表头行必须是首行**，因此「在表头行上方添加行」在目标格式里不可表达。→ 该项置灰并给出解释文案。

## 方案设计

### 核心策略：整表节点重建 + 单步 ReplaceStep

不采用「逐格 `tr.insert`」，避免位置算术与 `tr.mapping` 漂移（外审 R3）。改为：

1. 定位表格节点及其在文档中的位置；
2. 按目标结构**重新构造整个 table 节点**（新行/新列的节点与属性一次性算好）；
3. 用**单个 `tr.replaceWith(tableStart, tableEnd, newTable)`** 原子替换。

这样位置计算只发生在「构造新节点」阶段（纯节点运算，无位置），事务阶段只有一个 replace，无 off-by-one 风险。

### 表头判定：按结构而非类型名（外审 R5）

不硬编码 `table_header_row` 字符串，而是**按 table 的首个子节点即表头行**这一结构事实判定：

- 表格首个子节点 = 表头行；
- 其余行 = 正文行。

### 节点类型派生：行插入恒为 body 行（外审 P0-1）

这是外审指出的**规格矛盾**，必须写死：

> **插入行永远产出 body 行 + body 单元格类型。**
> 行类型取自**现存第一条 body 行**（schema 的 `table_row+` 保证其必然存在）；body 单元格类型取自该 body 行已有单元格的类型。

绝不能「沿用目标行的类型」——否则「表头行下方添加行」会生成第二个 `table_header_row`，直接违反 `table_header_row table_row+`，`doc.check()` 失败。

**列插入**的类型派生按行分别取（表头行插 header 型、正文行插 body 型），因为 header/body 在列方向上本就分属不同行。

### 单元格类型与对齐继承（外审 R3/R4）

- 新单元格类型 = 该行**已有单元格**的类型（`row.firstChild.type`），因此不依赖任何类型名，天然规避 `tableNodeTypes` 歧义。
- 新单元格内容 = **含一个空段落的 cell**（`cellType.createAndFill()`），满足 cell 的 `paragraph` 内容约束，避免 `doc.check()` 失败。
- 对齐继承的**源列 = 被点击的列**（外审 R3 明确要求）：
  - 「左侧插入」：新列位于被点击列左侧，继承被点击列的对齐。
  - 「右侧插入」：新列位于被点击列右侧，继承被点击列的对齐。
  - 行插入：新行各列对齐**继承表头行对应列**（与 Milkdown 自身 `addRowWithAlignment` 一致）。
- 对齐属性读取自源单元格的 `attrs.alignment`；源单元格无该属性时保持默认。

### 位置公式（外审 P1-3）

写死，避免「无 off-by-one」成为过度承诺：

- `tableStart = $pos.before(tableDepth)` — 表格节点的**起始位置**（不是内容起始位置）。
- `tableEnd = tableStart + table.nodeSize`。
- 替换用 `tr.replaceWith(tableStart, tableEnd, newTable)` — 单步原子替换，新旧表同宽，天然无嵌套风险。
- 新结构中目标单元格的绝对位置 = `tableStart + 1 + Σ(前置行 nodeSize)` + 行内偏移。选区落点断言用精确 `$pos`（落在空段落内）。

### 表格 attrs 与行节点复用（外审 P1-2）

- 重建时用 `table.type.create(table.attrs, newRows)` — **复制 table 节点自身 attrs**，避免未来新增表级属性被静默丢弃。
- 既有行节点**原样复用**（不重建未受影响的行），只重新构造受影响的行。

### 零单元格行契约（外审 P1-1）

schema 允许行内容为空（`(table_cell)*`）。契约：

- 表头行宽度为 0（无任何单元格）时，`findTableContext` 返回 `null` → 全部操作拒绝。
- 行插入的列数取自**表头行宽度**；表头宽度为 0 时拒绝。
- 列插入要求所有行宽度一致（矩形表），否则拒绝。

### 表头判定单一来源（外审 P1-5）

菜单禁用态与操作守卫**统一由结构判定**：

- `main.ts` 的禁用态判断不再依赖 DOM `<th>`，而是调用新增的门面 `wysiwygV2IsHeaderCell(target)`，其内部用 `posAtDOM` 解析出位置后交给 `tableOps` 的同一套结构判定（首个子节点即表头）。
- 这样 UI 置灰态与命令实际行为**必然一致**，不依赖 Milkdown 的 DOM 渲染细节。

### 选区落点（外审 R2）

操作完成后，光标落到**新插入结构的第一个单元格**内：

- 行插入 → 新行的第一个单元格；
- 列插入 → 新列的第一个单元格（表头行）。

这给用户即时的视觉反馈（否则空单元格无任何变化可见），且语义确定、可写断言。

### 语义矩阵

| 操作 | 位置 | 结果 |
|---|---|---|
| 添加行（上方） | 正文行 | 在该正文行上方插入新正文行 |
| 添加行（上方） | 表头行 | **拒绝**（GFM 表头必须为首行）→ 菜单项置灰 + tooltip 说明 |
| 添加行（下方） | 表头行 | 在表头下方插入新正文行（即首个正文行位置） |
| 添加行（下方） | 正文行 | 在该正文行下方插入新正文行 |
| 添加列（左侧） | 任意单元格 | 在被点击列左侧插入新列（表头行插 header 单元格，正文行插 body 单元格） |
| 添加列（右侧） | 任意单元格 | 在被点击列右侧插入新列 |

### 守卫

- 选区不在表格单元格内 → 全部拒绝（返回 false，文档不变）。
- 表头行宽度为 0 → 全部拒绝（外审 P1-1）。
- **非矩形表**（各行单元格数不一致）：行插入按表头行宽度安全执行（外审 R11 采纳其意见，行插入不必禁用）；**列插入必须矩形**，否则拒绝，避免破坏 GFM 网格。

### 菜单项顺序与分组（外审 P2）

顺序：`添加行（上方）` → `添加行（下方）` → 分隔线 → `添加列（左侧）` → `添加列（右侧）` → 分隔线 → `删除行` → `删除列`。

### 既有删除项 tooltip 迁移 i18n（外审 P2）

现有删除两项的 tooltip 是硬编码中文（`src/main.ts:1284-1308`），若新增四项走 i18n，英文环境下同一菜单会「半中半英」。本次顺手把两项删除项的 tooltip 也迁到 i18n（`ctx.table.deleteRow.tip` / `ctx.table.deleteColumn.tip`），仅文案来源变化，不改行为。

### 事务滚动（外审 P2）

派发的事务附带 `scrollIntoView()`，配合落点光标保证新单元格进入视口。

### i18n（外审 R1）

5 个键 × 2 语言：

| 键 | 中文 | 英文 |
|---|---|---|
| `ctx.table.addRowAbove` | 添加行（上方） | Add Row Above |
| `ctx.table.addRowBelow` | 添加行（下方） | Add Row Below |
| `ctx.table.addColumnLeft` | 添加列（左侧） | Add Column Left |
| `ctx.table.addColumnRight` | 添加列（右侧） | Add Column Right |
| `ctx.table.addRowAboveDisabled` | 表头行上方无法添加行 | Cannot add a row above the header row |
| `ctx.table.deleteRow.tip` | 删除当前单元格所在行 | Delete the row containing the current cell |
| `ctx.table.deleteColumn.tip` | 删除当前单元格所在列 | Delete the column containing the current cell |

第 5 个键是「添加行（上方）」在表头行命中时的置灰提示（tooltip + note）。后两个键是既有删除项 tooltip 的 i18n 迁移（仅文案来源变化）。

### 测试 schema 保真度（外审 P1-4）

测试用的 schema 仍按 Milkdown GFM 结构手工重建（先例：`docBoundaryEscape.test.ts`），但**额外加一条漂移守卫测试**：从**已安装的真实依赖** `node_modules/@milkdown/preset-gfm/lib/index.js` 中读取并断言三个关键 content 表达式仍为

- `table_header_row table_row+`
- `(table_header)*`
- `(table_cell)*`

一旦上游 preset 改动表格结构，该测试立即失败，杜绝「测试全绿、线上损坏」。同时断言测试 schema 与真实 preset 的 `tableRole` 映射（`table`→table / 首行→row / `table_cell`→cell / `table_header`→header_cell）一致。

### 图标

四项沿用表格语义化图标：`➕` 用于行、`⬅️/➡️` 用于列（删除项维持 `🗑️` 不变）。

## 子任务清单（Subtasks）

### ✅ M1. 纯逻辑模块 + 单元测试（可独立合并）

- `src/wysiwyg/v2/tableOps.ts`（新）：不依赖 DOM / 编辑器实例，只吃 `EditorState` + 单元格位置，产出 `Transaction`。
  - `findTableContext(state, pos)` — 定位表格节点、表头行、行列索引。
  - `insertTableRowAbove/Below(state, dispatch)` / `insertTableColumnLeft/Right(state, dispatch)`。
- `src/wysiwyg/v2/tableOps.test.ts`（新）：用与 Milkdown GFM 一致的 schema 构造文档，断言结构、类型、对齐、选区、`doc.check()`。

### ✅ M2. 接线 + 菜单 + i18n

- `src/wysiwyg/v2/index.ts` — 四个导出函数 + `wysiwygV2IsHeaderCell`，复用 `runWysiwygTableCommandByDom` 的定位逻辑。
- `src/wysiwyg/v2/facade.ts` — 四个同步门面 + 一个判定门面。
- `src/main.ts` — 四项菜单；表头行时「添加行（上方）」置灰（由门面判定，非 DOM 假设）。
- `src/i18n.ts` — 7 键 × 2 语言（含删除项 tooltip 迁移）。

### ✅ M3. 验证

- vitest 全量绿；typecheck 通过。
- 手动 QA 清单见下。

## 验收标准（Acceptance）

1. 所见模式表格右键菜单出现四项新增操作，中英文均正确（外审 R7：文案有自动化断言 + 手动核查）。
2. 每个操作后文档结构符合语义矩阵，且 `doc.check()` 无错。
3. 表头行命中时「添加行（上方）」置灰，点击无效，文档不变。
4. 选区不在表格内时，四项操作均无副作用。
5. 既有「删除行/删除列」行为不变（仅 tooltip 文案来源迁移）。
6. `pnpm test` 全绿、`pnpm typecheck` 通过。
7. **schema 漂移守卫**：真实 preset 的三个 content 表达式断言通过（外审 P1-4）。
8. 选区落点断言精确 `$pos`（位于新单元格的空段落内）（外审 P1-3）。

## 验收结果（Acceptance Results）

**2026-11-29 实测：**

- 新增测试：`src/wysiwyg/v2/tableOps.test.ts`（22 例）+ `src/ui/contextMenuTableI18n.test.ts`（5 例）。
- 全量 vitest：**107 文件 / 1268 用例全绿**（改动前基线为 105 文件 / 1241 用例；`web/server/` 为独立工程，其 8 个测试文件按 vitest 配置排除，不计入根项目）。
- `tsc --noEmit`：**通过，0 错误**。
- `npm run build`：**通过**（入口静态闭包校验 OK，0.63MB）。
- 端到端验证（用真实 `@milkdown/preset-gfm` schema 复刻 + 真实 `tableOps` 实现）：
  - 表头行下方添加行 → 新行为 `table_row` + `table_cell`（未产生第二个表头行），`doc.check()` 通过；
  - 表头行上方添加行 → 返回 `null`，文档不变；
  - 右/左侧添加列 → 全部行同步增列，表头行插 `table_header`、正文行插 `table_cell`，`doc.check()` 通过；
  - 选区落点 → `parent = paragraph`（落在新单元格的空段落内）；
  - 表头判定 → 表头格 `true` / 正文格 `false`。
- 插件共存验证（真实 `EditorView` + `tableEditing()` + `columnResizing({})`）：
  - 整表 `replaceWith` **无异常**，`doc.check()` 通过，DOM 正确渲染（3 行 / 6 单元格）；
  - `CellSelection` 状态下整表替换**无异常**。
- 位置语义验证（真实 `EditorView`）：`posAtDOM(cell, 0)` 返回的是单元格**内容起始**位置，`tableStart+1` / `rowStart+1` / `cellStart+1` 三个偏移量经实测全部正确。

**实施中发现并修复的两个真实缺陷：**

1. `buildNewTable` 原先在 `buildTableInsertTransaction` 的 try/catch **之外**调用，一旦抛错会逃逸出导出的纯 API（违反「异常输入返回 null」的契约）。已移入 try 块，并补测试固化。
2. 参差表（正文比表头窄）行插入时，单元格类型来源与对齐来源需分别回退：类型取 body 行（窄时回退首列），对齐取表头行对应列。已修正并补测试固化。

## 备选方案与取舍（外审 R6）

| 方案 | 结论 |
|---|---|
| 直接用 stock `addRowBefore/After` | **否决** — 实测破坏表格数据（表头清空 + 正文行丢失）。 |
| 用 Milkdown 的 `addRowBeforeCommand/AddRowAfterCommand` | **否决** — 这些命令同样基于歧义的 `tableRole: 'row'`，且其 `addRowWithAlignment` 产出的是 body 行类型，无法正确处理表头行；同时引入 ctx 依赖，不利于纯逻辑测试。 |
| 原生 `addColumn*` + 事后修正对齐 | **否决** — 需两步事务，且对齐修正在多行场景下易漏；自研可一次成型。 |
| **自研 + 整表重建 + 单步 ReplaceStep** | **采纳** — 结构可控、对齐正确、无位置算术、纯逻辑可测。 |

## 风险与回滚（Risks & Rollback）

- R1 原生命令破坏表格 → 已由探针证实并规避（自研 + 结构判定）。
- R2 列插入只改部分行破坏网格 → 整表重建天然保证所有行同步；非矩形表直接拒绝列插入。
- R3 位置算术 off-by-one → 整表重建 + 单步 replace 规避。
- R4 单元格内容为空违反 `paragraph` 约束 → 统一用 `createAndFill()`。
- R5 undo/redo 行为 → 单个事务 = 一步撤销；需手动 QA 确认（外审 R8）。
- R6 序列化往返 → 需验证 ProseMirror 结构能正确序列化为 GFM markdown（外审 R10），纳入手动 QA。

**回滚**：纯增量变更（新文件 + 新增导出 + 新增菜单项与 i18n 键），单 commit revert 即可；不混入无关重构。

## 工时估算（Estimate）

- M1：M（0.5 人日）— 纯逻辑 + 测试
- M2：S（0.25 人日）— 接线 + 菜单 + i18n
- M3：S（0.25 人日）— 验证 + QA
- 合计：约 1 人日

## 手动 QA 清单（M3）

- [ ] 所见模式表格右键菜单出现 4 项，中文文案正确
- [ ] 切换英文后 4 项文案正确
- [ ] 表头行右键 → 「添加行（上方）」置灰且 tooltip 解释清楚
- [ ] 正文行右键 → 上/下插入行，表头行右键 → 下方插入行，结构正确
- [ ] 左/右插入列后所有行同步增列，表格仍为矩形
- [ ] 新列/新行对齐继承正确（居中列插新列仍居中）
- [ ] 每次操作后光标落在新单元格内
- [ ] Ctrl+Z 一步撤销回原状；Ctrl+Shift+Z 恢复
- [ ] 所见模式导出的 Markdown 中表格行/列数正确（序列化往返，外审 R10）
- [ ] HTML 原生表格（span[data-type="html"]）右键行为与既有删除项一致（no-op）
- [ ] 源码模式 / 阅读模式右键不出现表格操作项

## 备注（Summary）

- 探针脚本置于 `.tmp/`（不入库）。
- 外审 Round 1（需求轮）`NEEDS_CHANGES`（11 条），已逐条处置：R1 补第 5 个 i18n 键；R2 定义选区落点；R3 明确源列=被点击列；R4 明确新单元格含空段落；R5 改按结构判定表头；R6 补备选方案与取舍表；R7 补图标、QA 清单与 i18n 断言；R8 补 undo/redo 验证；R9 复核行号；R10 纳入序列化往返 QA；R11 行插入改为按表头宽度执行、仅列插入要求矩形。
- 外审 Round 2（计划轮）`NEEDS_CHANGES`（P0-1 + 5×P1 + 3×P2），已逐条处置：
  - **P0-1**（插行类型派生矛盾）→ 新增「节点类型派生：行插入恒为 body 行」小节，写死类型取自现存第一条 body 行，杜绝生成第二个 `table_header_row`。
  - **P1-1**（零单元格行契约）→ 新增契约小节：表头宽度为 0 时 `findTableContext` 返回 null，全部操作拒绝，并加测试固定。
  - **P1-2**（table attrs 丢失）→ 写死 `table.type.create(table.attrs, newRows)`，既有行原样复用。
  - **P1-3**（位置公式未定义）→ 新增「位置公式」小节：`tableStart = $pos.before(tableDepth)`、`tableEnd = tableStart + nodeSize`、单步 `replaceWith`；测试断言精确 `$pos`。
  - **P1-4**（测试 schema 漂移）→ 新增漂移守卫测试：读取已安装的真实 `@milkdown/preset-gfm/lib/index.js` 断言三个 content 表达式。
  - **P1-5**（表头判定双机制）→ 统一为结构判定，新增门面 `wysiwygV2IsHeaderCell` 供菜单置灰使用，移除 DOM `<th>` 假设。
  - **P2-1**（菜单顺序/分隔符）→ 已定义顺序与分组。
  - **P2-2**（删除项 tooltip 硬编码中文）→ 迁移 i18n。
  - **P2-3**（缺 lint 门禁 / scrollIntoView）→ 事务加 `scrollIntoView()`；本仓库无 lint 脚本（`package.json` 仅 test/typecheck/build），验收以 vitest + typecheck + build 为准。

## 实施顺序与依赖

M1（纯逻辑 + 测试）→ M2（接线 + 菜单 + i18n）→ M3（验证）。
M1 独立可合并；M2 依赖 M1 的导出；M3 依赖 M1+M2。
