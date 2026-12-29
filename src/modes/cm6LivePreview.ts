import { EditorState, StateEffect, StateField, type Extension, type Text, type Transaction } from '@codemirror/state'
import { foldedRanges } from '@codemirror/language'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { RangeSetBuilder } from '@codemirror/state'

export type Cm6WidgetKind = 'math' | 'mermaid'

export interface Cm6Block {
  from: number
  to: number
  kind: Cm6WidgetKind
  source: string
}

interface ViewInfo {
  from: number
  to: number
  composing: boolean
}

export interface Cm6LivePreviewDeps {
  render: (element: HTMLElement, kind: Cm6WidgetKind, source: string) => void | Promise<void>
}

export function parseCm6Blocks(document: string): Cm6Block[] {
  const lines = document.split('\n')
  const blocks: Cm6Block[] = []
  let offset = 0
  let open: { from: number; marker: string; kind: Cm6WidgetKind; lines: string[] } | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const structural = line.replace(/^[\s>]+/, '').trim()
    if (open) {
      const isFenceClose = /^(`{3,}|~{3,})$/.test(structural) && structural[0] === open.marker[0] && structural.length >= open.marker.length
      const isMathClose = open.kind === 'math' && open.marker === '$$' && structural === '$$'
      if (isFenceClose || isMathClose) {
        blocks.push({
          from: open.from,
          to: offset + line.length,
          kind: open.kind,
          source: open.lines.join('\n'),
        })
        open = null
      } else {
        open.lines.push(line)
      }
    } else {
      const fence = line.match(/^[\s>]*(`{3,}|~{3,})(mermaid|math|katex|latex)(?:\s+.*)?$/i)
      if (fence) {
        open = { from: offset, marker: fence[1], kind: fence[2].toLowerCase() === 'mermaid' ? 'mermaid' : 'math', lines: [] }
      } else if (structural === '$$') {
        open = { from: offset, marker: '$$', kind: 'math', lines: [] }
      }
    }
    offset += line.length + 1
  }
  return blocks
}

const setViewInfo = StateEffect.define<ViewInfo>()

const viewInfoField = StateField.define<ViewInfo>({
  create: () => ({ from: 0, to: 0, composing: false }),
  update: (value, transaction) => {
    for (const effect of transaction.effects) {
      if (effect.is(setViewInfo)) return effect.value
    }
    // 文字变化到下一帧重测之间，候选范围也要随文档移动，避免文末组件短暂消失。
    if (transaction.docChanged) {
      const from = transaction.changes.mapPos(value.from)
      const to = transaction.changes.mapPos(value.to, 1)
      // 粘贴或全文替换可能让映射结果覆盖整篇。新增跨度超过原视口时等下一帧重测。
      if (to - from > 2 * (value.to - value.from)) return { from: 0, to: 0, composing: value.composing }
      return { from, to, composing: value.composing }
    }
    return value
  },
})

function touchesMarker(doc: Text, from: number, to: number): boolean {
  const start = doc.lineAt(from).from
  const end = doc.lineAt(to).to
  return /(`{3}|~{3}|\$\$)/.test(doc.sliceString(start, end))
}

export function updateCm6Blocks(blocks: Cm6Block[], transaction: Transaction): Cm6Block[] {
  if (!transaction.docChanged) return blocks
  const doc = transaction.newDoc
  let structural = false
  transaction.changes.iterChangedRanges((from, to, newFrom, newTo) => {
    structural ||= touchesMarker(transaction.startState.doc, from, to) || touchesMarker(doc, newFrom, newTo)
  })
  // 修改围栏可能影响后续任意块的开闭关系。普通编辑只需映射偏移与更新块内文本。
  if (structural) return parseCm6Blocks(doc.toString())
  return blocks.map(block => {
    const from = transaction.changes.mapPos(block.from)
    const to = transaction.changes.mapPos(block.to)
    if (!transaction.changes.touchesRange(block.from, block.to)) {
      return from === block.from && to === block.to ? block : { ...block, from, to }
    }
    const start = doc.lineAt(from).to + 1
    const end = doc.lineAt(to).from - 1
    return { ...block, from, to, source: doc.sliceString(start, Math.max(start, end)) }
  })
}

const blocksField = StateField.define<Cm6Block[]>({
  create: state => parseCm6Blocks(state.doc.toString()),
  update: updateCm6Blocks,
})

class Cm6BlockWidget extends WidgetType {
  constructor(
    private readonly kind: Cm6WidgetKind,
    private readonly source: string,
    private readonly deps: Cm6LivePreviewDeps,
  ) {
    super()
  }

  override eq(other: Cm6BlockWidget): boolean {
    return this.kind === other.kind && this.source === other.source
  }

  override toDOM(view: EditorView): HTMLElement {
    const element = document.createElement('div')
    element.className = `cm6-rendered-block cm6-rendered-${this.kind}`
    element.setAttribute('role', 'button')
    element.setAttribute('aria-label', `${this.kind === 'mermaid' ? '图表' : '公式'}渲染块，点击编辑源码`)
    element.tabIndex = 0
    const reveal = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
      // 前文增删后 CM6 会复用相同组件，点击时读取它在当前文档中的位置。
      view.dispatch({ selection: { anchor: view.posAtDOM(element) } })
      view.focus()
    }
    element.addEventListener('mousedown', reveal)
    element.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') reveal(event)
    })
    element.textContent = '正在渲染…'
    queueMicrotask(() => {
      if (!element.isConnected) return
      try {
        void Promise.resolve(this.deps.render(element, this.kind, this.source)).catch(() => {
          if (element.isConnected) element.textContent = this.source
        })
      } catch {
        element.textContent = this.source
      }
    })
    return element
  }

  override ignoreEvent(): boolean {
    return false
  }
}

function buildDecorations(state: EditorState, deps: Cm6LivePreviewDeps): DecorationSet {
  const info = state.field(viewInfoField)
  if (info.composing) return Decoration.none
  const selection = state.selection.main
  const folds = foldedRanges(state)
  const builder = new RangeSetBuilder<Decoration>()
  for (const block of state.field(blocksField)) {
    if (block.from > info.to) break
    if (block.from < info.from || block.to > info.to) continue
    const active = selection.from <= block.to && selection.to >= block.from
    if (active) continue
    let folded = false
    folds.between(block.from, block.to, (from, to) => {
      if (from < block.to && to > block.from) folded = true
    })
    if (folded) continue
    builder.add(block.from, block.to, Decoration.replace({ widget: new Cm6BlockWidget(block.kind, block.source, deps) }))
  }
  return builder.finish()
}

export function createCm6LivePreview(deps: Cm6LivePreviewDeps): Extension[] {
  const widgetsField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update: (_decorations, transaction) => buildDecorations(transaction.state, deps),
  })
  const viewportPlugin = ViewPlugin.fromClass(class {
    private frame = 0

    constructor(private readonly view: EditorView) {
      this.schedule()
    }

    update(update: ViewUpdate): void {
      if (update.docChanged || update.selectionSet || update.viewportChanged) this.schedule()
    }

    schedule(): void {
      if (this.frame) return
      this.frame = requestAnimationFrame(() => {
        this.frame = 0
        // visibleRanges 会排除组件自己替换的源码，反复用它决定是否替换会形成反馈循环。
        const { from, to } = this.view.viewport
        const composing = this.view.composing
        const previous = this.view.state.field(viewInfoField)
        if (previous.from === from && previous.to === to && previous.composing === composing) return
        this.view.dispatch({ effects: setViewInfo.of({ from, to, composing }) })
      })
    }

    destroy(): void {
      if (this.frame) cancelAnimationFrame(this.frame)
    }
  }, {
    eventObservers: {
      compositionend() { this.schedule() },
    },
  })
  return [viewInfoField, blocksField, widgetsField, EditorView.decorations.from(widgetsField), viewportPlugin]
}
