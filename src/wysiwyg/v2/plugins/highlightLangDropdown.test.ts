// @vitest-environment jsdom
// highlightLangDropdown.test.ts — 代码块语言下拉的用户输入不再拼 innerHTML（安全整改 F-1.5）
//
// 背景：src/wysiwyg/v2/plugins/highlight.ts 的语言下拉用 innerHTML 拼接，
// 而 filter 是用户在下拉框里输入的**原文**，同时进入：
//   - data-lang="${filter}" 属性
//   - `使用 "${filter}"` 文案
// 用户输入 <img onerror=...> 会被当成 HTML 解析 → XSS 入口。
//
// 修复：改用 DOM API 构建（textContent + dataset），赋值天然转义。
//
// 覆盖：
//   ① 含 <img onerror=...> 的输入不产生 img 节点
//   ② 不产生任何事件属性
//   ③ data-lang 原样保留用户输入（功能不回归）
//   ④ 正常语言列表仍然正常渲染

import { describe, it, expect, beforeEach } from 'vitest'
import { HighlightCodeBlockNodeView } from './highlight'

/** 造一个够用的最小 NodeView 环境（只用到 language attr 与 DOM 构造） */
function makeView() {
  return {
    state: { tr: { setNodeAttribute: () => ({}) }, doc: null, schema: null },
    dispatch: () => {},
  } as any
}

function makeNode(language = '') {
  return {
    type: { name: 'code_block' },
    attrs: { language },
    nodeSize: 2,
    textContent: '',
    childCount: 0,
    isText: false,
    isLeaf: false,
    isBlock: true,
    isInline: false,
    isAtom: false,
    isTextblock: false,
    marks: [],
    copy: (n: any) => n,
  } as any
}

function makeNodeView(language = '') {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const nv = new HighlightCodeBlockNodeView(makeNode(language), makeView(), () => 0)
  host.appendChild(nv.dom)
  return nv
}

/** 触发下拉过滤（模拟用户在输入框里打字） */
function typeFilter(nv: any, text: string) {
  const input = nv.langInput as HTMLInputElement
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('F-1.5 代码块语言下拉：用户输入不再拼 innerHTML', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('① 含 <img onerror=...> 的输入不产生 img 节点', () => {
    const nv = makeNodeView()
    typeFilter(nv, '<img src=x onerror=alert(1)>')
    const dropdown = (nv as any).langDropdown as HTMLElement
    // 关键断言：DOM 里**没有**因为用户输入而生成 img 元素
    expect(dropdown.querySelectorAll('img').length).toBe(0)
    expect(dropdown.querySelectorAll('*').length).toBe(3) // item + icon span + name span
    // 载荷只出现在属性值 / 文本节点里（属性值里的 "<" 不会开启新标签）
    const item = dropdown.querySelector('.code-lang-item') as HTMLElement
    expect(item.getAttribute('data-lang')).toBe('<img src=x onerror=alert(1)>')
    expect(item.querySelector('.code-lang-name')!.textContent).toContain('<img src=x onerror=alert(1)>')
    expect(item.querySelector('.code-lang-name')!.children.length).toBe(0)
  })

  it('② 不产生任何事件属性（属性名而非属性值）', () => {
    const nv = makeNodeView()
    typeFilter(nv, '"><svg onload=alert(1)>')
    const dropdown = (nv as any).langDropdown as HTMLElement
    // 没有被解析出来的 svg 元素
    expect(dropdown.querySelectorAll('svg').length).toBe(0)
    // 没有任何元素的**属性名**以 on 开头
    const all = Array.from(dropdown.querySelectorAll('*'))
    for (const el of all) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.toLowerCase().startsWith('on')).toBe(false)
      }
    }
  })

  it('③ data-lang 原样保留用户输入（自定义语言功能不回归）', () => {
    const nv = makeNodeView()
    const raw = '<b>weird</b>'
    typeFilter(nv, raw)
    const dropdown = (nv as any).langDropdown as HTMLElement
    const item = dropdown.querySelector('.code-lang-item') as HTMLElement
    expect(item).toBeTruthy()
    expect(item.dataset.lang).toBe(raw)
    // 文案里原样出现（作为文本，不是 HTML）
    expect(item.textContent).toContain(`使用 "${raw}"`)
    // 但文本节点里没有真的 <b> 元素
    expect(item.querySelectorAll('b').length).toBe(0)
  })

  it('④ 正常语言列表仍然正常渲染', () => {
    const nv = makeNodeView()
    typeFilter(nv, 'type')
    const dropdown = (nv as any).langDropdown as HTMLElement
    const items = Array.from(dropdown.querySelectorAll('.code-lang-item')) as HTMLElement[]
    expect(items.length).toBeGreaterThan(0)
    expect(items.some(i => i.dataset.lang === 'typescript')).toBe(true)
    expect(items.every(i => i.querySelector('.code-lang-name'))).toBe(true)
  })

  it('⑤ 无过滤词时列出全部常用语言', () => {
    const nv = makeNodeView()
    typeFilter(nv, '')
    const dropdown = (nv as any).langDropdown as HTMLElement
    const items = dropdown.querySelectorAll('.code-lang-item')
    expect(items.length).toBeGreaterThan(20)
  })
})
