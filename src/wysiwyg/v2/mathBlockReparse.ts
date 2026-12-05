// 所见模式块级公式的局部重解析（perf F-1.2）
//
// ## 背景：旧实现的问题
//
// 旧实现在每次 lm.updated（每个文档改动事务）后延迟 240ms 执行：
//   1) 全文 getMarkdown()
//   2) 若全文匹配 /\$\$[\s\S]*?\$\$/ → replaceAll(全文 Markdown)
// replaceAll 内部是 tr.replace(0, docSize) —— **重建整篇** ProseMirror 文档。
// 后果：
//   - 文档里只要有块级公式，编辑**任何**内容都会触发（含与公式无关的段落）
//   - 旧光标被映射到文档尾 → 用户看到"光标瞬间跳到底部"
//   - undo 粒度被放大成"整篇文档替换"（一次 Ctrl+Z 撤销掉整篇）
//   - 每次编辑都要付一次全文序列化 + 全文重新解析的成本
//
// ## 新实现：按事务 changed range 定位 → 只重解析被触及的 math 节点
//
//   1. 用 ProseMirror 插件捕获最近一次文档改动事务的 changed range
//   2. 找出与该 range 相交的 math 节点（math_block / math_inline）
//   3. 没有 → 直接跳过（绝大多数编辑走这条路径，零额外开销）
//   4. 有 → 只对这些 math 节点做**局部** dispatch（replaceWith，单步事务）
//
// 局部 dispatch 的三个好处：
//   - 不重建整篇文档 → 光标由 ProseMirror 正常映射，不会跳到文档尾
//   - undo 粒度是"一个公式节点"，不是"整篇文档"
//   - 成本与改动量成正比，而不是与文档长度成正比
//
// ## 局部重解析做什么
//
// math_block 的 latex 存在 **attrs.value** 里（schema 的 toMarkdown 读的就是它），
// 而 math_block 同时允许 text* 内容（用户可以直接在公式块里输入源码）。
// 二者可能失配：
//   - 输入规则创建的 math_block（`$$ ` 输入规则）value 默认为空
//   - 用户在公式块里输入后，内容变了而 attrs.value 没变
// 此时序列化走 attrs.value → **公式在保存时丢失**（KaTeX 画面上却是对的）。
//
// 局部重解析 = 把失配的 math_block 就地修正为"value 与内容一致"，
// 让序列化结果与画面对齐。这正是整篇往返原本想达到的效果，
// 但现在只作用于被触及的那一个节点。
//
// ## 不变量
//
//   - 只在事务确实触及 math 节点时才动作；触及别的区域 → 什么都不做
//   - math_inline 的 latex 就是它的内容，自身自洽 → 不需要重解析
//   - 浮层源码编辑期间（_mathEditingActive）由调用方禁止触发
//   - 旧实现里 _lastRawSerializedDoc / _lastRawSerializedMd 的"配对新鲜度"判定
//     依然保留：见 index.ts 中的说明与本模块 consumeMathReparseTarget 的用法

import type { Node as ProseNode } from '@milkdown/prose/model'
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@milkdown/prose/state'

/** 块级公式节点类型名 */
export const MATH_BLOCK_TYPE = 'math_block'
/** 行内公式节点类型名 */
export const MATH_INLINE_TYPE = 'math_inline'

/** 事务改动范围（ProseMirror 文档坐标） */
export interface ChangedRange {
  from: number
  to: number
}

/**
 * 从事务中提取改动范围（**最终文档坐标**）。
 *
 * tr.mapping.maps 里每一张 StepMap 给出的是"该 step 之后"的坐标，
 * 后续 step 还会继续平移位置，因此要用剩余映射把它折算到最终坐标。
 */
export function changedRangeOf(tr: Transaction): ChangedRange | null {
  try {
    if (!tr.docChanged) return null
    let from = Infinity
    let to = -Infinity
    tr.mapping.maps.forEach((map, index) => {
      map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        const rest = tr.mapping.slice(index + 1)
        const s = rest.map(newStart, 1)
        const e = rest.map(newEnd, -1)
        if (s < from) from = s
        if (e > to) to = e
      })
    })
    if (!isFinite(from) || !isFinite(to)) return null
    if (to <= from) {
      // 纯删除：范围为空，用选区兜底
      const sel = tr.selection
      from = sel.from
      to = sel.to
    }
    return { from: Math.max(0, from), to: Math.max(from, to) }
  } catch {
    return null
  }
}

/** 命中的公式节点位置信息 */
export interface MathNodeHit {
  /** 节点起始位置（其内容之前） */
  pos: number
  /** 节点结束位置 */
  end: number
  /** 节点类型名 */
  type: string
  /** 块级公式的 attrs.value */
  value: string
  /** 节点的文本内容 */
  text: string
}

/**
 * 找出与 [from, to) 相交的公式节点。
 *
 * math_block 是块级节点（文档顶层），math_inline 是行内节点（段落内），
 * 两者都要能命中：块级公式的 attrs.value 与行内公式的内容都可能因编辑而失配。
 */
export function findMathNodesInRange(doc: ProseNode, from: number, to: number): MathNodeHit[] {
  const hits: MathNodeHit[] = []
  try {
    const lo = Math.max(0, from)
    const hi = Math.max(lo, to)
    doc.nodesBetween(lo, hi, (node, pos) => {
      const name = node.type?.name
      if (name !== MATH_BLOCK_TYPE && name !== MATH_INLINE_TYPE) return true
      hits.push({
        pos,
        end: pos + node.nodeSize,
        type: name,
        value: name === MATH_BLOCK_TYPE ? String(node.attrs?.value ?? '') : '',
        text: node.textContent,
      })
      // 公式节点内部不再嵌套其它公式节点
      return false
    })
  } catch {}
  return hits
}

/**
 * 公式节点的"有效 latex"：与 MathBlockNodeView 的取值口径一致
 * （attrs.value 优先，为空时退回节点内容）。
 */
export function effectiveMathValue(node: ProseNode): string {
  const value = String(node.attrs?.value ?? '')
  return value || node.textContent
}

/**
 * 判断公式节点是否需要重解析。
 *
 * - math_inline：latex 就是内容，自身自洽 → 不需要
 * - math_block：attrs.value 与有效 latex 不一致 → 需要（序列化会丢内容）
 */
export function mathNodeNeedsReparse(node: ProseNode): boolean {
  const name = node.type?.name
  if (name === MATH_INLINE_TYPE) return false
  if (name !== MATH_BLOCK_TYPE) return false
  const value = String(node.attrs?.value ?? '')
  const effective = value || node.textContent
  return effective !== value
}

/**
 * 计算公式节点"重新解析"后的等价节点。
 *
 * math_block 的规范化形态 = attrs.value 与有效 latex 一致（内容保留，
 * 因为内容是用户正在编辑的源码缓冲，丢掉会打断输入）。
 * math_inline 自身即规范形态 → 返回 null。
 */
export function buildReparsedMathNode(node: ProseNode): ProseNode | null {
  const name = node.type?.name
  if (name === MATH_INLINE_TYPE) return null
  if (name !== MATH_BLOCK_TYPE) return null
  const effective = effectiveMathValue(node)
  try {
    const next = node.type.create({ ...node.attrs, value: effective }, node.content)
    return next
  } catch {
    return null
  }
}

/**
 * 在给定状态下，针对命中的公式节点构造一个**局部**替换事务。
 *
 * 与旧实现的差别：
 *   - 旧：tr.replace(0, docSize, 全文)  → 整篇重建
 *   - 新：只对命中的 math 节点逐个 replaceWith → 单步、局部
 *
 * 没有需要重建的节点时返回 null（调用方不应 dispatch 空事务）。
 */
export function buildLocalMathReparseTransaction(
  state: EditorState,
  hits: MathNodeHit[],
): Transaction | null {
  if (!hits.length) return null
  let tr: Transaction | null = null
  // 从后往前处理，避免前面节点的替换让后面的位置失效
  const ordered = [...hits].sort((a, b) => b.pos - a.pos)
  for (const hit of ordered) {
    const node = state.doc.nodeAt(hit.pos)
    if (!node) continue
    if (!mathNodeNeedsReparse(node)) continue
    const next = buildReparsedMathNode(node)
    if (!next) continue
    if (node.eq(next)) continue
    if (!tr) tr = state.tr
    tr.replaceWith(hit.pos, hit.pos + node.nodeSize, next)
  }
  if (!tr) return null
  // 自动重解析**不进 undo 栈**。
  //
  // 为什么：这是宿主在用户编辑之后自动补的一步"归一化"，不是用户的编辑动作。
  // 若它进入 undo 栈，用户按一次 Ctrl+Z 会撤销这次自动事务（而不是用户真正的
  // 输入），再按一次才撤销用户输入 —— 表现为"撤销失灵"。
  //
  // 项目内已有同类先例：docBoundaryEscape 追加末尾空段落的事务同样标记
  // addToHistory:false（见 plugins/docBoundaryEscape.ts）。
  tr.setMeta('addToHistory', false)
  return tr
}

/**
 * 局部重解析后修正选区（仅在映射后越界时兜底）。
 *
 * replaceWith 的常规映射已把选区映射到新文档的正确位置；
 * 只有当映射结果越界（理论上不该发生）才做一次就近修正。
 */
export function restoreSelectionAfterReparse(tr: Transaction): void {
  try {
    const size = tr.doc.content.size
    const sel = tr.selection
    if (sel.from < 0 || sel.to > size) {
      const from = Math.max(0, Math.min(sel.from, size))
      const to = Math.max(from, Math.min(sel.to, size))
      tr.setSelection(TextSelection.between(tr.doc.resolve(from), tr.doc.resolve(to)))
    }
  } catch {}
}

// ===== 改动范围捕获 =====

/** 捕获最近一次文档改动范围的插件键 */
export const mathChangedRangeKey = new PluginKey<ChangedRange | null>('flymd-math-changed-range')

/**
 * ProseMirror 插件：累积"自上次重解析以来被改动过的范围"。
 *
 * 为什么不用 lm.updated 的 (doc, prevDoc) 做 diff：
 *   Fragment.findDiffStart/findDiffEnd 是 O(文档) 的逐节点比较，
 *   大文档下每次击键都做一次不划算。事务自带的 mapping 已经是 O(改动量)。
 *
 * 为什么不用 markdownUpdated：
 *   markdownUpdated 只给序列化后的字符串，拿不到事务，同样需要 diff。
 *
 * 累积（而不是只记最后一次）的原因：
 *   用户可能先改公式、紧接着又改别处。若只记最后一次的范围，
 *   前一次对公式的改动就会被漏掉（公式的 attrs.value 得不到修正）。
 *
 * 累积范围在后续事务中会随 mapping 一起平移，保持指向正确位置。
 * 由于重解析是幂等的（修好之后 value 与内容一致 → 不再需要重解析），
 * 累积不会导致重复动作。
 */
export const mathChangedRangePlugin = new Plugin({
  key: mathChangedRangeKey,
  state: {
    init: (): ChangedRange | null => null,
    apply: (tr: Transaction, prev: ChangedRange | null): ChangedRange | null => {
      if (!tr.docChanged) return prev
      const cur = changedRangeOf(tr)
      if (!cur) return prev
      if (!prev) return cur
      // 把已有范围通过本次事务的 mapping 平移到新坐标，再与新范围求并集
      const mappedFrom = tr.mapping.map(prev.from, -1)
      const mappedTo = tr.mapping.map(prev.to, 1)
      return {
        from: Math.min(mappedFrom, cur.from),
        to: Math.max(mappedTo, cur.to),
      }
    },
  },
})
