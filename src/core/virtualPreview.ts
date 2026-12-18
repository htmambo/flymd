import type MarkdownIt from 'markdown-it'
import type { MarkdownBlock, MarkdownBlockModel } from './markdownBlocks'
import { renderMarkdownBlock } from './markdownBlocks'

const MIN_OVERSCAN_PX = 1200
const MAX_MOUNTED_BLOCKS = 400
const OVERSIZED_CHUNK_CHARS = 64 * 1024
// perf F-1.8：批量消毒的批大小。
// 逐块 await 时每个块都要过一遍 microtask 队列（sanitizePreviewHtml 是 async），
// 一次挂载上百块时排队开销可观。分批 Promise.all 把等待合并成一轮。
const SANITIZE_BATCH_SIZE = 20

export interface VirtualPreviewDeps {
  md: MarkdownIt
  sanitize: (html: string) => string | Promise<string>
  enhance?: (root: HTMLElement, model: MarkdownBlockModel, generation: number) => void | Promise<void>
}

export interface VirtualFindResult {
  found: boolean
  total: number
  index: number
}

function closestBlockElement(node: Node | null, root: HTMLElement): HTMLElement | null {
  const element = node instanceof HTMLElement ? node : node?.parentElement
  return element?.closest<HTMLElement>('[data-block-key]') ?? null
}

export class VirtualPreview {
  private model: MarkdownBlockModel | null = null
  private root: HTMLElement | null = null
  private metaHost: HTMLElement | null = null
  private topSpacer: HTMLElement | null = null
  private content: HTMLElement | null = null
  private bottomSpacer: HTMLElement | null = null
  private footnoteRoot: HTMLElement | null = null
  private heights: number[] = []
  private prefix: number[] = [0]
  private readonly rendered = new WeakMap<HTMLElement, { generation: number; html: string }>()
  // 已提交到 DOM 的块区间；滚动未跨越块边界时据此跳过整段重建
  private lastRange: { start: number; end: number } | null = null
  private generation = 0
  private renderSeq = 0
  private raf = 0
  private measureRaf = 0
  private resizeObserver: ResizeObserver | null = null
  private findTerm = ''
  private findIndex = -1
  private findOffsets: number[] = []
  // perf F-1.8：整篇小写副本缓存（仅在 source 变化时重算）
  private lowerSource = ''
  private lowerSourceFor = ''
  private lastScrollAt = 0
  private readonly onScroll = () => {
    this.lastScrollAt = performance.now()
    this.scheduleRender()
  }
  private readonly onCopy = (event: ClipboardEvent) => { this.copySelection(event) }

  constructor(
    private readonly scroller: HTMLElement,
    private readonly host: HTMLElement,
    private readonly deps: VirtualPreviewDeps,
  ) {
    this.scroller.style.overflowAnchor = 'none'
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true })
    this.scroller.addEventListener('copy', this.onCopy)
    try {
      this.resizeObserver = new ResizeObserver(() => this.scheduleMeasure())
    } catch {}
  }

  get isActive(): boolean {
    return !!(this.root?.isConnected && this.model)
  }

  get currentModel(): MarkdownBlockModel | null {
    return this.model
  }

  get currentRoot(): HTMLElement | null {
    return this.root
  }

  get currentMetaHost(): HTMLElement | null {
    return this.metaHost
  }

  get currentFootnoteRoot(): HTMLElement | null {
    return this.footnoteRoot
  }

  get stats(): { blocks: number; mounted: number; domElements: number; generation: number } {
    return {
      blocks: this.model?.blocks.length ?? 0,
      mounted: this.content?.querySelectorAll('[data-block-key]').length ?? 0,
      domElements: this.root?.querySelectorAll('*').length ?? 0,
      generation: this.generation,
    }
  }

  private documentId = ''

  async setDocument(model: MarkdownBlockModel, documentId = ''): Promise<boolean> {
    const sameFile = this.documentId === documentId
    this.documentId = documentId
    // 完全同文（例如重复渲染请求）：沿用原快速路径，render 会因 lastRange 相同而跳过
    if (sameFile && this.model?.source === model.source && this.model.originalSource === model.originalSource && this.root?.isConnected) {
      await this.render()
      return true
    }
    const generation = ++this.generation
    this.footnoteRoot = null
    const prev = sameFile ? this.model : null
    // 同一文档的小编辑：保留 shell 与已挂载 DOM，让 render() 按 block key
    // 只重建变化的块。销毁 shell 会让 mermaid/KaTeX/图片全部重新加载。
    const sameDoc = !!prev && this.root?.isConnected === true && this.hasOverlappingKeys(prev, model)
    const prevHeights = sameDoc && prev
      ? new Map(prev.blocks.map((block, i) => [block.key, this.heights[i] || block.estimatedHeight]))
      : null
    this.model = model
    this.lowerSource = ''
    this.lowerSourceFor = ''
    // 复用块保留已测得的高度（比 estimatedHeight 精确），避免编辑时前缀和跳变
    this.heights = model.blocks.map(block => prevHeights?.get(block.key) ?? block.estimatedHeight)
    this.rebuildPrefix()
    this.findTerm = ''
    this.findIndex = -1
    this.findOffsets = []
    if (sameDoc) {
      // 强制 render 重新协调：lastRange 相同也会因 block 集合变化而需要更新元数据
      this.lastRange = null
    } else {
      this.mountShell()
    }
    await this.render()
    return generation === this.generation
  }

  private hasOverlappingKeys(prev: MarkdownBlockModel, next: MarkdownBlockModel): boolean {
    if (!prev.blocks.length || !next.blocks.length) return false
    const prevKeys = new Set(prev.blocks.map(block => block.key))
    let shared = 0
    for (const block of next.blocks) {
      if (prevKeys.has(block.key)) shared++
      if (shared >= 2) return true
    }
    return false
  }

  private mountShell(): void {
    this.resizeObserver?.disconnect()
    const root = document.createElement('div')
    root.className = 'preview-body virtual-preview-body md-content'
    const meta = document.createElement('div')
    meta.className = 'virtual-preview-meta'
    const top = document.createElement('div')
    top.className = 'virtual-preview-spacer virtual-preview-spacer-top'
    top.setAttribute('aria-hidden', 'true')
    const content = document.createElement('div')
    content.className = 'virtual-preview-content'
    const bottom = document.createElement('div')
    bottom.className = 'virtual-preview-spacer virtual-preview-spacer-bottom'
    bottom.setAttribute('aria-hidden', 'true')
    root.append(meta, top, content, bottom)
    this.host.replaceChildren(root)
    this.root = root
    this.metaHost = meta
    this.topSpacer = top
    this.content = content
    this.bottomSpacer = bottom
    this.footnoteRoot = null
    this.lastRange = null
    try { this.resizeObserver?.observe(content) } catch {}
    try { this.resizeObserver?.observe(meta) } catch {}
  }

  private rebuildPrefix(): void {
    const next = new Array<number>(this.heights.length + 1)
    next[0] = 0
    for (let i = 0; i < this.heights.length; i++) next[i + 1] = next[i] + Math.max(1, this.heights[i] || 1)
    this.prefix = next
  }

  private blockAt(offset: number): number {
    const last = this.prefix.length - 1
    if (last <= 0) return 0
    const target = Math.max(0, Math.min(offset, Math.max(0, this.prefix[last] - 1)))
    let low = 0
    let high = last - 1
    while (low <= high) {
      const mid = (low + high) >> 1
      if (this.prefix[mid] <= target) low = mid + 1
      else high = mid - 1
    }
    return Math.max(0, Math.min(last - 1, high))
  }

  private visibleRange(): { start: number; end: number } {
    const count = this.model?.blocks.length ?? 0
    if (!count) return { start: 0, end: 0 }
    const viewport = Math.max(200, this.scroller.clientHeight || 600)
    const overscan = Math.max(MIN_OVERSCAN_PX, viewport * 2)
    const leading = this.metaHost?.offsetHeight || 0
    const top = Math.max(0, this.scroller.scrollTop - leading)
    let start = this.blockAt(top - overscan)
    let end = Math.min(count, this.blockAt(top + viewport + overscan) + 1)
    if (end - start > MAX_MOUNTED_BLOCKS) {
      const center = this.blockAt(top + viewport / 2)
      start = Math.max(0, Math.min(center - MAX_MOUNTED_BLOCKS / 2, count - MAX_MOUNTED_BLOCKS))
      end = Math.min(count, start + MAX_MOUNTED_BLOCKS)
    }
    return { start, end }
  }

  private scheduleRender(): void {
    if (this.raf || !this.model) return
    const generation = this.generation
    this.raf = requestAnimationFrame(() => {
      this.raf = 0
      if (generation === this.generation) void this.render()
    })
  }

  private scheduleMeasure(): void {
    if (this.measureRaf || !this.model) return
    const generation = this.generation
    this.measureRaf = requestAnimationFrame(() => {
      this.measureRaf = 0
      if (generation === this.generation) this.measureMounted()
    })
  }

  private async render(): Promise<void> {
    const model = this.model
    const content = this.content
    if (!model || !content) return
    const range = this.visibleRange()
    // 滚动未跨越块边界时，DOM 里已挂载的内容就是目标区间：
    // 再 replaceChildren 整段重建会让 mermaid 等异步增强从头重来，
    // 测高在"占位高度 → 图表最终高度"之间反复跳变，锚点校正会把滚动拉回原处。
    if (this.lastRange && this.lastRange.start === range.start && this.lastRange.end === range.end) return
    const generation = this.generation
    const seq = ++this.renderSeq
    const anchorIndex = Math.max(0, Math.min(model.blocks.length - 1, range.start))
    const anchorKey = model.blocks[anchorIndex]?.key
    const leading = this.metaHost?.offsetHeight || 0
    const anchorOffset = this.scroller.scrollTop - leading - (this.prefix[anchorIndex] ?? 0)
    const headingByBlock = new Map(model.headings.map(heading => [heading.blockIndex, heading]))
    // 区间平移时复用仍在新区间内的块：重建 <img>/<svg> 会让图片与图表重新加载/渲染，
    // 先按占位尺寸排布、加载完再撑高，滚动中就会出现高度跳变（所见模式没有这个问题，
    // 因为它的 DOM 不重建）。复用后只有新进入区间的块需要首次加载。
    const existing = new Map<string, HTMLElement>()
    for (const el of Array.from(content.children) as HTMLElement[]) {
      const key = el.dataset?.blockKey
      if (key && !existing.has(key)) existing.set(key, el)
    }
    const wrappers: HTMLElement[] = []
    // perf F-1.8：需要消毒的块先收集，再分批并发消毒后统一回填。
    // 原来每块一次 await，N 块就是 N 轮 microtask 排队。
    const pending: Array<{ wrapper: HTMLElement; block: MarkdownBlock }> = []

    for (let i = range.start; i < range.end; i++) {
      const block = model.blocks[i]
      const reused = existing.get(block.key)
      const previous = reused && this.rendered.get(reused)
      // 跨版本复用前只比较挂载区的 HTML，覆盖块哈希碰撞及跨块引用变化。
      if (reused && previous && (previous.generation === generation ||
        (!block.oversized && previous.html === renderMarkdownBlock(model, block, this.deps.md)))) {
        previous.generation = generation
        // 复用块时同步新模型的元数据：索引可能随插入/删除变化，
        // measureMounted / 滚动定位 / 任务勾选都依赖这些 dataset。
        reused.dataset.blockIndex = String(block.index)
        reused.dataset.originalStart = String(block.originalStart)
        reused.dataset.originalEnd = String(block.originalEnd)
        const heading = headingByBlock.get(block.index)
        if (heading) reused.querySelector('h1,h2,h3,h4,h5,h6')?.setAttribute('id', heading.id)
        const boxes = Array.from(reused.querySelectorAll<HTMLInputElement>('input.task-list-item-checkbox'))
        boxes.forEach((box, i) => { box.dataset.taskId = String(block.taskStart + i) })
        wrappers.push(reused)
        continue
      }
      const wrapper = document.createElement('div')
      wrapper.className = 'virtual-block'
      wrapper.dataset.blockKey = block.key
      wrapper.dataset.blockIndex = String(block.index)
      wrapper.dataset.originalStart = String(block.originalStart)
      wrapper.dataset.originalEnd = String(block.originalEnd)
      if (block.oversized) {
        this.mountOversizedBlock(wrapper, block, model)
      } else {
        pending.push({ wrapper, block })
      }
      wrappers.push(wrapper)
    }

    // 分批并发消毒：每批 SANITIZE_BATCH_SIZE 块
    for (let start = 0; start < pending.length; start += SANITIZE_BATCH_SIZE) {
      const batch = pending.slice(start, start + SANITIZE_BATCH_SIZE)
      const htmls = await Promise.all(
        batch.map(({ wrapper, block }) => {
          const html = renderMarkdownBlock(model, block, this.deps.md)
          this.rendered.set(wrapper, { generation, html })
          return this.deps.sanitize(html)
        }),
      )
      if (generation !== this.generation || seq !== this.renderSeq) return
      for (let k = 0; k < batch.length; k++) {
        const { wrapper, block } = batch[k]
        wrapper.innerHTML = htmls[k]
        const heading = headingByBlock.get(block.index)
        if (heading) wrapper.querySelector('h1,h2,h3,h4,h5,h6')?.setAttribute('id', heading.id)
        const boxes = Array.from(wrapper.querySelectorAll<HTMLInputElement>('input.task-list-item-checkbox'))
        boxes.forEach((box, index) => {
          box.type = 'checkbox'
          box.dataset.taskId = String(block.taskStart + index)
        })
      }
    }

    if (generation !== this.generation || seq !== this.renderSeq) return
    const keep = new Set(wrappers)
    for (const wrapper of existing.values()) {
      if (!keep.has(wrapper)) this.resizeObserver?.unobserve(wrapper)
    }
    content.replaceChildren(...wrappers)
    this.lastRange = range
    this.topSpacer!.style.height = `${this.prefix[range.start] || 0}px`
    this.bottomSpacer!.style.height = `${Math.max(0, this.prefix[model.blocks.length] - this.prefix[range.end])}px`
    for (const wrapper of wrappers) {
      try { this.resizeObserver?.observe(wrapper) } catch {}
    }
    await this.prepareFootnoteRoot(model, generation)
    this.measureMounted(anchorKey, anchorOffset)

    if (this.deps.enhance) await this.deps.enhance(content, model, generation)
    if (generation !== this.generation || seq !== this.renderSeq) return
    this.measureMounted(anchorKey, anchorOffset)
  }

  private async prepareFootnoteRoot(model: MarkdownBlockModel, generation: number): Promise<void> {
    if (this.footnoteRoot) return
    const tail = model.blocks.find(block => block.footnoteTail)
    if (!tail) {
      this.footnoteRoot = null
      return
    }
    const html = await this.deps.sanitize(renderMarkdownBlock(model, tail, this.deps.md))
    if (generation !== this.generation) return
    const root = document.createElement('div')
    root.innerHTML = html
    this.footnoteRoot = root
  }

  private measureMounted(anchorKey?: string, anchorOffset = 0): void {
    if (!this.content || !this.model) return
    let changed = false
    const wrappers = Array.from(this.content.querySelectorAll<HTMLElement>('[data-block-index]'))
    for (const wrapper of wrappers) {
      const index = Number(wrapper.dataset.blockIndex)
      const measured = wrapper.offsetHeight || 0
      if (measured > 0 && Math.abs((this.heights[index] || 0) - measured) > 1) {
        this.heights[index] = measured
        changed = true
      }
    }
    if (!changed) return
    this.rebuildPrefix()
    const range = this.visibleRange()
    if (this.topSpacer) this.topSpacer.style.height = `${this.prefix[range.start] || 0}px`
    if (this.bottomSpacer) this.bottomSpacer.style.height = `${Math.max(0, this.prefix[this.model.blocks.length] - this.prefix[range.end])}px`
    if (anchorKey && performance.now() - this.lastScrollAt >= 100) {
      const nextIndex = this.model.blocks.findIndex(block => block.key === anchorKey)
      if (nextIndex >= 0) {
        const nextTop = Math.max(0, (this.metaHost?.offsetHeight || 0) + (this.prefix[nextIndex] || 0) + anchorOffset)
        if (Math.abs(this.scroller.scrollTop - nextTop) > 1) this.scroller.scrollTop = nextTop
      }
    }
  }

  private mountOversizedBlock(wrapper: HTMLElement, block: MarkdownBlock, model: MarkdownBlockModel): void {
    const source = model.originalSource.slice(block.originalStart, block.originalEnd)
    const chunkCount = Math.max(1, Math.ceil(source.length / OVERSIZED_CHUNK_CHARS))
    let chunkIndex = 0
    wrapper.classList.add('virtual-block-oversized')
    const label = document.createElement('div')
    label.className = 'virtual-block-oversized-label'
    const pre = document.createElement('pre')
    pre.className = 'virtual-block-oversized-source'
    pre.setAttribute('aria-label', '超大块只读源码')
    const controls = document.createElement('div')
    controls.className = 'virtual-block-oversized-controls'
    const prev = document.createElement('button')
    prev.type = 'button'
    prev.textContent = '上一段'
    const next = document.createElement('button')
    next.type = 'button'
    next.textContent = '下一段'
    controls.append(prev, next)
    const update = () => {
      const start = chunkIndex * OVERSIZED_CHUNK_CHARS
      pre.textContent = source.slice(start, start + OVERSIZED_CHUNK_CHARS)
      label.textContent = `超大块只读查看 · ${chunkIndex + 1}/${chunkCount} · 编辑请使用源码或流畅编辑模式`
      prev.disabled = chunkIndex <= 0
      next.disabled = chunkIndex >= chunkCount - 1
    }
    prev.addEventListener('click', () => { if (chunkIndex > 0) { chunkIndex--; update() } })
    next.addEventListener('click', () => { if (chunkIndex < chunkCount - 1) { chunkIndex++; update() } })
    ;(wrapper as any).showChunk = (index: number) => {
      chunkIndex = Math.max(0, Math.min(chunkCount - 1, Math.trunc(index) || 0))
      update()
    }
    wrapper.append(label, controls, pre)
    update()
  }

  async scrollToBlock(index: number, withinBlock = 0): Promise<HTMLElement | null> {
    const model = this.model
    if (!model || !model.blocks.length) return null
    const safe = Math.max(0, Math.min(model.blocks.length - 1, index))
    const leading = this.metaHost?.offsetHeight || 0
    this.scroller.scrollTop = Math.max(0, leading + (this.prefix[safe] || 0) + withinBlock)
    await this.render()
    const key = model.blocks[safe].key
    const element = this.content?.querySelector<HTMLElement>(`[data-block-key="${CSS.escape(key)}"]`) ?? null
    if (element) {
      const block = model.blocks[safe]
      if (block.oversized) {
        const sourceLength = Math.max(1, block.originalEnd - block.originalStart)
        const ratio = Math.max(0, Math.min(1, withinBlock / Math.max(1, block.estimatedHeight)))
        ;(element as any).showChunk?.(Math.floor(sourceLength * ratio / OVERSIZED_CHUNK_CHARS))
      }
      const top = Math.max(0, leading + (this.prefix[safe] || 0) + withinBlock)
      if (Math.abs(this.scroller.scrollTop - top) > 1) this.scroller.scrollTop = top
    }
    return element
  }

  async scrollToHeading(id: string): Promise<HTMLElement | null> {
    const heading = this.model?.headings.find(item => item.id === id)
    return heading ? this.scrollToBlock(heading.blockIndex) : null
  }

  async scrollToAnchor(id: string): Promise<HTMLElement | null> {
    const heading = await this.scrollToHeading(id)
    if (heading) return heading
    const tail = this.model?.blocks.find(block => block.footnoteTail)
    if (!tail) return null
    const root = await this.scrollToBlock(tail.index)
    return root?.querySelector<HTMLElement>(`#${CSS.escape(id)}`) ?? null
  }

  async scrollToSourceLine(line: number): Promise<HTMLElement | null> {
    const blocks = this.model?.blocks || []
    const block = blocks.find(item => line >= item.startLine && line < item.endLine)
      || blocks.find(item => item.startLine >= line)
      || blocks[blocks.length - 1]
    return block ? this.scrollToBlock(block.index) : null
  }

  private collectFindOffsets(term: string, caseSensitive: boolean): number[] {
    const source = this.model?.source || ''
    // perf F-1.8：非大小写敏感时缓存整篇的小写副本，
    // 避免每次查找都分配一份与全文等长的小写字符串。
    let haystack: string
    if (caseSensitive) {
      haystack = source
    } else {
      if (this.lowerSourceFor !== source) {
        this.lowerSource = source.toLowerCase()
        this.lowerSourceFor = source
      }
      haystack = this.lowerSource
    }
    const needle = caseSensitive ? term : term.toLowerCase()
    const offsets: number[] = []
    let index = 0
    while (needle && (index = haystack.indexOf(needle, index)) >= 0) {
      offsets.push(index)
      index += needle.length
    }
    return offsets
  }

  /**
   * 按 sourceStart 二分查找命中偏移所属的块（perf F-1.8）。
   *
   * blocks 的 sourceStart 按文档顺序单调递增（markdownBlocks 按 token 顺序切块），
   * 因此可以二分定位，而不必对全量 blocks 做 findIndex 线性扫描。
   * 命中位置落在块区间 [sourceStart, sourceEnd) 内即认为属于该块；
   * 找不到时回退到最后一个块（与原 findIndex 返回 -1 时的行为保持一致的兜底）。
   */
  private findBlockIndexByOffset(offset: number): number {
    const blocks = this.model?.blocks
    if (!blocks || !blocks.length) return -1
    let low = 0
    let high = blocks.length - 1
    let candidate = -1
    while (low <= high) {
      const mid = (low + high) >> 1
      if (blocks[mid].sourceStart <= offset) {
        candidate = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    if (candidate < 0) return -1
    const block = blocks[candidate]
    if (offset >= block.sourceStart && offset < block.sourceEnd) return candidate
    // 命中位置可能落在块间隙（块边界之间不属于任何块），继续向前找
    for (let i = candidate - 1; i >= 0; i--) {
      const prev = blocks[i]
      if (offset >= prev.sourceStart && offset < prev.sourceEnd) return i
    }
    return -1
  }

  async find(term: string, caseSensitive: boolean, forward: boolean): Promise<VirtualFindResult> {
    const model = this.model
    if (!model || !term) return { found: false, total: 0, index: -1 }
    if (this.findTerm !== term) {
      this.findTerm = term
      this.findOffsets = this.collectFindOffsets(term, caseSensitive)
      this.findIndex = forward ? -1 : this.findOffsets.length
    }
    const total = this.findOffsets.length
    if (!total) return { found: false, total: 0, index: -1 }
    let next = this.findIndex + (forward ? 1 : -1)
    if (next < 0) next = total - 1
    if (next >= total) next = 0

    for (let attempts = 0; attempts < total; attempts++) {
      this.findIndex = next
      const offset = this.findOffsets[next]
      const blockIndex = this.findBlockIndexByOffset(offset)
      if (blockIndex >= 0) {
        const block = model.blocks[blockIndex]
        const ratio = Math.max(0, Math.min(1, (offset - block.sourceStart) / Math.max(1, block.sourceEnd - block.sourceStart)))
        const element = await this.scrollToBlock(blockIndex, ratio * block.estimatedHeight)
        const range = element ? this.rangeForTerm(element, term, caseSensitive) : null
        if (range) {
          const selection = window.getSelection()
          selection?.removeAllRanges()
          selection?.addRange(range)
          return { found: true, total, index: next }
        }
      }
      next += forward ? 1 : -1
      if (next < 0) next = total - 1
      if (next >= total) next = 0
    }
    return { found: false, total: 0, index: -1 }
  }

  private rangeForTerm(root: HTMLElement, term: string, caseSensitive: boolean): Range | null {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const needle = caseSensitive ? term : term.toLowerCase()
    let node: Node | null
    while ((node = walker.nextNode())) {
      const text = node.textContent || ''
      const haystack = caseSensitive ? text : text.toLowerCase()
      const index = haystack.indexOf(needle)
      if (index < 0) continue
      const range = document.createRange()
      range.setStart(node, index)
      range.setEnd(node, index + term.length)
      return range
    }
    return null
  }

  copySelection(event: ClipboardEvent): boolean {
    const model = this.model
    const root = this.root
    const selection = window.getSelection()
    if (!model || !root || !selection || selection.rangeCount === 0 || selection.isCollapsed || !event.clipboardData) return false
    const range = selection.getRangeAt(0)
    const startElement = closestBlockElement(range.startContainer, root)
    const endElement = closestBlockElement(range.endContainer, root)
    if (!startElement && !endElement && range.commonAncestorContainer === root) {
      event.clipboardData.setData('text/plain', model.originalSource)
      event.preventDefault()
      return true
    }
    if (!startElement || !endElement || startElement === endElement) return false
    event.clipboardData.setData('text/plain', selection.toString())
    event.preventDefault()
    return true
  }

  destroy(): void {
    this.generation++
    if (this.raf) cancelAnimationFrame(this.raf)
    if (this.measureRaf) cancelAnimationFrame(this.measureRaf)
    this.raf = 0
    this.measureRaf = 0
    this.resizeObserver?.disconnect()
    this.scroller.removeEventListener('scroll', this.onScroll)
    this.scroller.removeEventListener('copy', this.onCopy)
    this.root?.remove()
    this.root = null
    this.model = null
    this.content = null
    this.metaHost = null
    this.topSpacer = null
    this.bottomSpacer = null
    this.footnoteRoot = null
  }
}
