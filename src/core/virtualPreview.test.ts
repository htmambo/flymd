// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type MarkdownIt from 'markdown-it'
import { createPreviewMarkdownIt } from './previewRenderer'
import { createMarkdownBlockModel } from './markdownBlocks'
import { VirtualPreview } from './virtualPreview'

const deps = {
  getHljsCore: () => null,
  normalizeHljsLang: (lang: string) => lang.trim().toLowerCase(),
  ensureHljsCore: async () => null,
  debugRender: false,
}

let md: MarkdownIt
beforeAll(async () => {
  md = await createPreviewMarkdownIt(deps)
})

let scroller: HTMLDivElement
let host: HTMLDivElement
let renderer: VirtualPreview

beforeEach(() => {
  document.body.innerHTML = ''
  scroller = document.createElement('div')
  host = document.createElement('div')
  scroller.appendChild(host)
  document.body.appendChild(scroller)
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
  renderer = new VirtualPreview(scroller, host, { md, sanitize: html => html })
})

describe('VirtualPreview', () => {
  it('文首插入空行复用可见节点，重复标题保留独立锚点，改动引用后链接更新', async () => {
    const source = ['# 章节', '# 章节', '[文档][doc]', '[doc]: https://example.org/old',
      ...Array.from({ length: 100 }, (_, i) => '正文 ' + i)].join('\n\n')
    await renderer.setDocument(await createMarkdownBlockModel(source, md), 'a.md')
    const before = Array.from(host.querySelectorAll('.virtual-block'))
    await renderer.setDocument(await createMarkdownBlockModel('\n' + source, md), 'a.md')
    expect(before.length).toBeGreaterThan(10)
    expect(before.every(node => host.contains(node))).toBe(true)
    expect(new Set(Array.from(host.querySelectorAll('h1'), node => node.id)).size).toBe(2)
    expect(before[0].getAttribute('data-original-start')).toBe('1')
    const revised = await createMarkdownBlockModel(source.replace('/old', '/new'), md)
    await renderer.setDocument(revised, 'a.md')
    expect(host.querySelector('a')?.href).toBe('https://example.org/new')
    await renderer.setDocument(revised, 'b.md')
    expect(before.some(node => host.contains(node))).toBe(false)
  })

  it('只挂载视口附近块，重复同文渲染不重建内容', async () => {
    const source = Array.from({ length: 100 }, (_, i) => `段落 ${i}`).join('\n\n')
    const model = await createMarkdownBlockModel(source, md)
    await renderer.setDocument(model)
    const content = host.querySelector('.virtual-preview-content')
    expect(renderer.stats.blocks).toBe(100)
    expect(renderer.stats.mounted).toBeLessThan(100)
    expect(host.querySelectorAll('.virtual-preview-spacer')).toHaveLength(2)

    const firstContent = host.querySelector('.virtual-preview-content')
    await renderer.setDocument(model)
    expect(host.querySelector('.virtual-preview-content')).toBe(firstContent)
    expect(content).toBe(firstContent)
  })

  it('同一块区间内重复渲染不重建已挂载内容', async () => {
    const source = Array.from({ length: 100 }, (_, i) => `段落 ${i}`).join('\n\n')
    await renderer.setDocument(await createMarkdownBlockModel(source, md))
    const first = Array.from(host.querySelectorAll<HTMLElement>('[data-block-key]'))
    await (renderer as any).render()
    const second = Array.from(host.querySelectorAll<HTMLElement>('[data-block-key]'))
    expect(second.length).toBe(first.length)
    expect(second[0]).toBe(first[0])
  })

  it('滚动换区间时复用仍在区间内的块，不重建 DOM', async () => {
    const source = Array.from({ length: 400 }, (_, i) => `段落 ${i}`).join('\n\n')
    await renderer.setDocument(await createMarkdownBlockModel(source, md))
    const first = new Map<string, HTMLElement>()
    for (const el of Array.from(host.querySelectorAll<HTMLElement>('[data-block-key]'))) first.set(el.dataset.blockKey!, el)
    const r1 = (renderer as any).lastRange as { start: number; end: number }

    scroller.scrollTop = 1600
    await (renderer as any).render()
    const r2 = (renderer as any).lastRange as { start: number; end: number }
    expect(r2.start).toBeGreaterThan(r1.start)

    const reused = Array.from(host.querySelectorAll<HTMLElement>('[data-block-key]')).filter(el => first.has(el.dataset.blockKey!))
    expect(reused.length).toBeGreaterThan(0)
    for (const el of reused) expect(first.get(el.dataset.blockKey!)).toBe(el)
  })

  it('同文编辑保留 shell 并复用未变块的 DOM', async () => {
    const source = Array.from({ length: 30 }, (_, i) => `段落 ${i}`).join('\n\n')
    await renderer.setDocument(await createMarkdownBlockModel(source, md))
    const shell = host.querySelector('.virtual-preview-body')
    const content = host.querySelector('.virtual-preview-content')
    const first = Array.from(host.querySelectorAll<HTMLElement>('[data-block-key]'))
    const firstMap = new Map(first.map(el => [el.dataset.blockKey!, el]))

    // 改动末尾一个块：其余块的 key/内容不变
    const nextSource = source.replace('段落 29', '段落 29 已改')
    await renderer.setDocument(await createMarkdownBlockModel(nextSource, md))
    expect(host.querySelector('.virtual-preview-body')).toBe(shell)
    expect(host.querySelector('.virtual-preview-content')).toBe(content)

    const reused = Array.from(host.querySelectorAll<HTMLElement>('[data-block-key]'))
      .filter(el => firstMap.has(el.dataset.blockKey!))
    expect(reused.length).toBeGreaterThan(0)
    for (const el of reused) expect(firstMap.get(el.dataset.blockKey!)).toBe(el)
  })

  it('换文档时重建 shell', async () => {
    await renderer.setDocument(await createMarkdownBlockModel('文档甲内容', md))
    const shell = host.querySelector('.virtual-preview-body')
    await renderer.setDocument(await createMarkdownBlockModel('完全不同的文档乙', md))
    expect(host.querySelector('.virtual-preview-body')).not.toBe(shell)
  })

  it('快速跳转和源码查找会挂载目标块', async () => {
    const source = Array.from({ length: 100 }, (_, i) => `段落 ${i}`).join('\n\n')
    await renderer.setDocument(await createMarkdownBlockModel(source, md))
    const target = await renderer.scrollToBlock(80)
    expect(target?.textContent).toContain('段落 80')

    const result = await renderer.find('段落 81', false, true)
    expect(result.found).toBe(true)
    expect(result.total).toBe(1)
    expect(host.querySelector('.virtual-preview-content')?.textContent).toContain('段落 81')
  })

  it('跨块复制使用原始 Markdown，全选复制保持全文', async () => {
    const source = '第一块\n\n第二块\n\n第三块'
    await renderer.setDocument(await createMarkdownBlockModel(source, md))
    const blocks = Array.from(host.querySelectorAll<HTMLElement>('[data-block-key]'))
    expect(blocks.length).toBeGreaterThan(1)
    const selection = window.getSelection()!
    const range = document.createRange()
    range.setStart(blocks[0], 0)
    range.setEnd(blocks[1], blocks[1].childNodes.length)
    selection.removeAllRanges()
    selection.addRange(range)
    const copied: string[] = []
    const event = {
      clipboardData: { setData: (_type: string, text: string) => copied.push(text) },
      preventDefault: () => {},
    } as any
    expect(renderer.copySelection(event)).toBe(true)
    expect(copied[0]).toContain('第一块')
    expect(copied[0]).toContain('第二块')

    range.selectNodeContents(host.querySelector('.virtual-preview-body')!)
    selection.removeAllRanges()
    selection.addRange(range)
    copied.length = 0
    expect(renderer.copySelection(event)).toBe(true)
    expect(copied[0]).toBe(source)
  })

  it('超大块使用只读分段源码查看器', async () => {
    const source = 'x'.repeat(257 * 1024)
    await renderer.setDocument(await createMarkdownBlockModel(source, md))
    const viewer = host.querySelector('.virtual-block-oversized')
    expect(viewer).not.toBeNull()
    expect(viewer?.querySelector('pre')?.textContent?.length).toBe(64 * 1024)
    expect(viewer?.querySelectorAll('button')).toHaveLength(2)
  })

  it('部分跨块选区只复制精确渲染文本', async () => {
    await renderer.setDocument(await createMarkdownBlockModel('第一块\n\n第二块\n\n第三块', md))
    const blocks = Array.from(host.querySelectorAll<HTMLElement>('[data-block-key]'))
    const startNode = blocks[0].querySelector('p')!.firstChild!
    const endNode = blocks[1].querySelector('p')!.firstChild!
    const selection = window.getSelection()!
    const range = document.createRange()
    range.setStart(startNode, 1)
    range.setEnd(endNode, 2)
    selection.removeAllRanges()
    selection.addRange(range)
    const copied: string[] = []
    const event = { clipboardData: { setData: (_type: string, text: string) => copied.push(text) }, preventDefault: () => {} } as any
    expect(renderer.copySelection(event)).toBe(true)
    expect(copied[0]).toBe(selection.toString())
    expect(copied[0]).not.toBe('第一块\n\n第二块')
  })

  it('超大块查找会切换到命中所在 chunk', async () => {
    const source = `${'x'.repeat(257 * 1024)}needle`
    await renderer.setDocument(await createMarkdownBlockModel(source, md))
    const result = await renderer.find('needle', false, true)
    expect(result.found).toBe(true)
    expect(host.querySelector('.virtual-block-oversized')).not.toBeNull()
    expect(host.textContent).toContain('5/5')
  })

  it('滚动定位计入 meta 高度', async () => {
    const source = Array.from({ length: 80 }, (_, i) => `段落 ${i}`).join('\n\n')
    await renderer.setDocument(await createMarkdownBlockModel(source, md))
    Object.defineProperty(renderer.currentMetaHost!, 'offsetHeight', { configurable: true, value: 100 })
    await renderer.scrollToBlock(50)
    const prefix = (renderer as any).prefix
    expect(scroller.scrollTop).toBe(100 + prefix[50])
  })

  it('脚注尾块提供独立映射根，不要求它位于视口内', async () => {
    await renderer.setDocument(await createMarkdownBlockModel('脚注[^a]\n\n[^a]: 内容', md))
    expect(renderer.currentFootnoteRoot?.querySelector('.footnotes')).not.toBeNull()
  })

  it('销毁后使异步代次失效并移除 DOM', async () => {
    await renderer.setDocument(await createMarkdownBlockModel('内容', md))
    renderer.destroy()
    expect(renderer.isActive).toBe(false)
    expect(host.childElementCount).toBe(0)
  })
})
