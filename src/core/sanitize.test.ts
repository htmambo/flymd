// @vitest-environment jsdom
// 预览消毒默认值与配置的回归测试：
// 1) 默认必须开启（发行版关闭曾导致 html:true 预览直接执行事件属性）
// 2) 配置必须保留 KaTeX/Mermaid/任务列表占位结构，同时剥离事件属性与高危标签
import { describe, it, expect, afterEach } from 'vitest'
import DOMPurify from 'dompurify'
import { sanitizePreviewWith, shouldSanitizePreview, PREVIEW_SANITIZE_CONFIG } from './sanitize'

const sanitize = (html: string) => sanitizePreviewWith(DOMPurify, html)

afterEach(() => {
  try { localStorage.removeItem('flymd:sanitizePreview') } catch {}
})

describe('shouldSanitizePreview', () => {
  it('默认开启', () => {
    expect(shouldSanitizePreview()).toBe(true)
  })

  it('localStorage 显式关闭时返回 false', () => {
    localStorage.setItem('flymd:sanitizePreview', '0')
    expect(shouldSanitizePreview()).toBe(false)
  })

  it('localStorage 显式开启时返回 true', () => {
    localStorage.setItem('flymd:sanitizePreview', '1')
    expect(shouldSanitizePreview()).toBe(true)
  })

  it('无法识别的值回落到默认开启', () => {
    localStorage.setItem('flymd:sanitizePreview', 'maybe')
    expect(shouldSanitizePreview()).toBe(true)
  })
})

describe('PREVIEW_SANITIZE_CONFIG', () => {
  it('剥离事件属性与 javascript: URL', () => {
    const out = sanitize('<img src="x" onerror="alert(1)"><a href="javascript:alert(2)">x</a>')
    expect(out).not.toContain('onerror')
    expect(out).not.toContain('javascript:')
  })

  it('保留 Mermaid 占位 <pre class="mermaid">', () => {
    const out = sanitize('<pre class="mermaid">graph TD;A--&gt;B</pre>')
    expect(out).toContain('<pre class="mermaid">')
    expect(out).toContain('graph TD;A--&gt;B')
  })

  it('保留 KaTeX 占位符的 data-math 属性', () => {
    const out = sanitize('<span class="katex-placeholder" data-math="x^2"></span>')
    expect(out).toContain('data-math="x^2"')
    expect(out).toContain('class="katex-placeholder"')
  })

  it('保留任务列表复选框', () => {
    const out = sanitize('<input type="checkbox" class="task-list-item-checkbox" disabled checked>')
    expect(out).toContain('type="checkbox"')
    expect(out).toContain('task-list-item-checkbox')
  })

  it('移除 iframe/object/embed/form', () => {
    const out = sanitize('<iframe src="https://example.test"></iframe><object data="x"></object><embed src="x"><form action="https://example.test"></form>')
    expect(out).not.toContain('<iframe')
    expect(out).not.toContain('<object')
    expect(out).not.toContain('<embed')
    expect(out).not.toContain('<form')
  })

  it('保留外链 target 属性并自动补 rel', () => {
    const out = sanitize('<a href="https://example.test" target="_blank">x</a>')
    expect(out).toContain('target="_blank"')
    expect(out).toContain('rel="noopener noreferrer"')
  })

  it('剥离 style 属性（防全屏伪 UI 覆盖层）', () => {
    const out = sanitize('<div style="position:fixed;inset:0;z-index:99999;background:url(https://example.test/x)">x</div>')
    expect(out).not.toContain('position:fixed')
    expect(out).not.toContain('style=')
  })

  it('移除非 checkbox 的 input（防伪装登录框）', () => {
    const out = sanitize('<input type="password" placeholder="密码"><input type="checkbox" class="task">')
    expect(out).not.toContain('type="password"')
    expect(out).toContain('type="checkbox"')
  })

  it('移除 dialog/button/select/textarea 等伪 UI 节点', () => {
    const out = sanitize('<dialog open>x</dialog><button>继续</button><select><option>a</option></select><textarea>x</textarea>')
    expect(out).not.toContain('<dialog')
    expect(out).not.toContain('<button')
    expect(out).not.toContain('<select')
    expect(out).not.toContain('<textarea')
  })

  it('保留 callout 图标 SVG，但剥离脚本与外部 image', () => {
    const out = sanitize('<div class="callout-icon"><svg viewBox="0 0 24 24"><path d="M14 2H6"/><script>alert(1)</script><image href="https://example.test/x"/></svg></div>')
    expect(out).toContain('<svg')
    expect(out).toContain('<path')
    expect(out).not.toContain('<script')
    expect(out).not.toContain('<image')
  })

  it('折叠状态靠 class 表达（内联 style 仍被剥离）', () => {
    const out = sanitize('<div class="callout folded" data-callout="note"><div class="callout-content" style="display:none">x</div></div>')
    expect(out).toContain('class="callout folded"')
    expect(out).toContain('data-callout="note"')
    expect(out).not.toContain('display:none')
  })

  // DOMPurify 升级（>=3.4.18）后的默认行为回归：
  // 项目自己的 FORBID_TAGS / FORBID_ATTR 必须仍然生效，且不与新版本默认剥离行为冲突。
  it('剥离 foreignObject（SVG 嵌套 HTML）', () => {
    const out = sanitize('<svg><foreignObject><div>x</div></foreignObject></svg>')
    expect(out).not.toContain('foreignObject')
    expect(out).not.toContain('<div>x</div>')
  })

  it('保留 aria-* 与 data-* 属性', () => {
    const out = sanitize('<div aria-hidden="true" aria-label="提示" data-callout="note" data-math="x^2">x</div>')
    expect(out).toContain('aria-hidden="true"')
    expect(out).toContain('aria-label="提示"')
    expect(out).toContain('data-callout="note"')
    expect(out).toContain('data-math="x^2"')
  })

  it('剥离 <script> 与 onerror 事件属性', () => {
    const out = sanitize('<script>alert(1)</script><img src="x" onerror="alert(2)">')
    expect(out).not.toContain('<script')
    expect(out).not.toContain('onerror')
  })
})

// <style> 元素注入防护（文档级 CSS 注入 → 预览内视觉欺骗）
//
// 背景：FORBID_ATTR:['style'] 只禁**行内 style 属性**，而 FORBID_TAGS 原本不含
// 'style'，DOMPurify 的 html profile 默认允许 <style> 元素。markdown-it 以
// html:true 渲染（core/previewRenderer.ts），恶意 .md 因此可以注入文档级 CSS：
//   <div><style>*{position:fixed;inset:0;z-index:99999;background:#fff}</style>…
// 可以在预览面板内构造全屏固定定位遮罩、伪装按钮、隐藏原文 —— 属于视觉欺骗，
// 不构成脚本执行（Tauri CSP 的 style-src 不含 http/https，外部样式表被拦截）。
//
// 兼容性：Mermaid 走独立配置 MERMAID_SVG_SANITIZE_CONFIG（core/mermaidSanitize.ts），
// 那里**允许** <style>（mermaid 主题 CSS 的载体）且对 <style> 内容另有 CSS 清洗，
// 不受本次改动影响；KaTeX 输出是元素 + 类名，不依赖 <style> 元素。
describe('<style> 元素注入防护', () => {
  it('剥离嵌套在普通元素里的 <style>（文档级 CSS 注入）', () => {
    const out = sanitize('<div><style>body{background:red}</style></div>')
    expect(out).not.toContain('<style')
    expect(out).not.toContain('background:red')
    // 外层容器保留（只剥离 style 元素本身，不连带删除正常内容）
    expect(out).toContain('<div>')
  })

  it('剥离可构造全屏覆盖层的 <style>（保留正文文本）', () => {
    const out = sanitize('<div><style>*{position:fixed;inset:0;z-index:99999;background:#fff}</style>内容</div>')
    expect(out).not.toContain('<style')
    expect(out).not.toContain('position:fixed')
    expect(out).toContain('内容')
  })

  it('剥离 SVG 内的 <style>（含 @import 外部样式表）', () => {
    const out = sanitize('<svg><style>@import url(//evil/x.css)</style></svg>')
    expect(out).not.toContain('<style')
    expect(out).not.toContain('@import')
    expect(out).toContain('<svg')
  })

  it('剥离嵌套在 SVG 子元素里的 <style>', () => {
    const out = sanitize('<svg><g><style>body{color:red}</style></g></svg>')
    expect(out).not.toContain('<style')
    expect(out).toContain('<g>')
  })

  it('剥离大小写变体 <STYLE> / <Style>', () => {
    const upper = sanitize('<div><STYLE>body{color:red}</STYLE></div>')
    expect(upper).not.toContain('<style')
    expect(upper).not.toContain('color:red')
    const mixed = sanitize('<div><Style>body{color:red}</Style></div>')
    expect(mixed).not.toContain('<style')
    expect(mixed).not.toContain('color:red')
  })

  it('剥离命名空间混淆变体（math / svg foreignObject 内的 <style>）', () => {
    const math = sanitize('<math><style>body{color:red}</style></math>')
    expect(math).not.toContain('<style')
    expect(math).not.toContain('color:red')
    const fo = sanitize('<svg><foreignObject><style>body{color:red}</style></foreignObject></svg>')
    expect(fo).not.toContain('<style')
    expect(fo).not.toContain('color:red')
  })

  it('配置层面显式禁止 style 元素', () => {
    const tags = PREVIEW_SANITIZE_CONFIG.FORBID_TAGS as readonly string[]
    expect(tags.map((t) => String(t).toLowerCase())).toContain('style')
  })

  it('正常内容不受影响（p / strong / code）', () => {
    const out = sanitize('<p>文本</p><strong>粗体</strong><code>代码</code>')
    expect(out).toContain('<p>文本</p>')
    expect(out).toContain('<strong>粗体</strong>')
    expect(out).toContain('<code>代码</code>')
  })

  it('行内 style 属性的既有剥离行为未变', () => {
    const out = sanitize('<div style="position:fixed;inset:0;z-index:99999;background:#fff">x</div>')
    expect(out).not.toContain('style=')
    expect(out).not.toContain('position:fixed')
    expect(out).toContain('<div>x</div>')
  })

  it('sanitizePreviewWith 的后处理行为不变（input 移除 / target=_blank 补 rel）', () => {
    const out = sanitize('<input type="password" placeholder="密码"><input type="checkbox" class="task"><a href="https://example.test" target="_blank">x</a>')
    expect(out).not.toContain('type="password"')
    expect(out).toContain('type="checkbox"')
    expect(out).toContain('target="_blank"')
    expect(out).toContain('rel="noopener noreferrer"')
  })

  it('共享配置不会被 DOMPurify 原地改写（cloneSanitizeConfig 语义保持）', () => {
    const before = JSON.stringify(PREVIEW_SANITIZE_CONFIG.FORBID_TAGS)
    sanitize('<div><style>body{color:red}</style></div>')
    sanitize('<svg><style>@import url(//evil/x.css)</style></svg>')
    expect(JSON.stringify(PREVIEW_SANITIZE_CONFIG.FORBID_TAGS)).toBe(before)
    // DOMPurify 3.5.1 的 addToSet 会把 'foreignObject' 小写化；共享配置必须保持原样
    expect(PREVIEW_SANITIZE_CONFIG.FORBID_TAGS as readonly string[]).toContain('foreignObject')
    expect(PREVIEW_SANITIZE_CONFIG.FORBID_TAGS as readonly string[]).toContain('style')
  })
})
