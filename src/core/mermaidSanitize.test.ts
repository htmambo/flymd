// @vitest-environment jsdom
// mermaidSanitize.test.ts — Mermaid SVG 插入前的统一消毒（安全整改 F-1.3）
//
// 背景：mermaid 自身在 securityLevel:'strict' 下会在 render() 返回前调用 DOMPurify，
// 但它的配置显式 ADD_TAGS:['foreignobject'] + HTML_INTEGRATION_POINTS:{foreignobject:true}
// —— 放行 foreignObject 内的 HTML。而项目自己的 PREVIEW_SANITIZE_CONFIG 把
// foreignObject 列入 FORBID_TAGS（见 core/sanitize.ts）。策略不一致，
// 且三处插入点（阅读模式 / 所见模式插件 / 所见模式回填）原本都直接把
// mermaid 的 SVG 字符串塞进 innerHTML，没有任何项目侧的二次消毒。
//
// 覆盖：
//   ① 源码扫描：三处插入点全部经过同一个 helper
//   ② 含 foreignObject 的 SVG 输入被剔除
//   ③ 独立 SVG 配置仍禁 foreignObject 与事件属性，但**保留** style
//      （mermaid 11 把节点/连线的 fill、stroke 写在行内 style 上，
//        剥掉 style 会让图表彻底失去配色 —— 这是本项的硬要求）
//   ④ 失败时 fail-closed（消毒器异常 → 返回空串，不放行原始 SVG）

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import DOMPurify from 'dompurify'
import {
  MERMAID_SVG_SANITIZE_CONFIG,
  buildSanitizedMermaidSvg,
  sanitizeMermaidSvg,
} from './mermaidSanitize'

const repoFile = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))

describe('F-1.3 Mermaid SVG 插入点统一消毒', () => {
  it('① 三处插入点全部经过同一个 helper（源码扫描）', () => {
    const mainSrc = readFileSync(repoFile('../main.ts'), 'utf8')
    const pluginSrc = readFileSync(repoFile('../wysiwyg/v2/plugins/mermaid.ts'), 'utf8')
    const wysiwygSrc = readFileSync(repoFile('../wysiwyg/v2/index.ts'), 'utf8')

    // 阅读模式 + PDF 导出回填
    expect(mainSrc).toContain('buildSanitizedMermaidSvg')
    // 所见模式插件
    expect(pluginSrc).toContain('buildSanitizedMermaidSvg')
    // 所见模式回填
    expect(wysiwygSrc).toContain('buildSanitizedMermaidSvg')

    // 三处插入点都不再直接 innerHTML 塞 mermaid 的 SVG
    expect(mainSrc).not.toMatch(/innerHTML\s*=\s*stripEmptySvgSizeAttrs\(svg/)
    expect(pluginSrc).not.toMatch(/innerHTML\s*=\s*stripEmptySvgSizeAttrs\(svg/)
    expect(wysiwygSrc).not.toMatch(/innerHTML\s*=\s*stripEmptySvgSizeAttrs\(svg/)
  })

  it('② 含 foreignObject 的 SVG 被剔除', () => {
    const svg = '<svg viewBox="0 0 10 10"><foreignObject width="10" height="10"><div onclick="x()">html</div></foreignObject><rect width="4" height="4"/></svg>'
    const out = sanitizeMermaidSvg(DOMPurify, svg)
    expect(out).not.toContain('foreignObject')
    expect(out).not.toContain('foreignobject')
    expect(out).not.toContain('onclick')
    // 其余 SVG 结构保留
    expect(out).toContain('<svg')
    expect(out).toContain('rect')
  })

  it('③ 独立 SVG 配置仍禁 foreignObject 与事件属性，但保留 style', () => {
    const svg = '<svg viewBox="0 0 10 10"><style>#a .node{fill:#eee;}</style><g class="node" style="fill:#f00;stroke-width:2px"><rect width="4" height="4"/></g></svg>'
    const out = sanitizeMermaidSvg(DOMPurify, svg)
    // style 属性必须保留 —— mermaid 11 的 fill/stroke 靠它表达
    expect(out).toContain('style="fill:#f00')
    // <style> 元素必须保留 —— mermaid 主题 CSS 靠它
    expect(out).toContain('<style>')
    expect(out).toContain('#a .node')
  })

  it('③ 事件属性与脚本一律剥离', () => {
    const svg = '<svg onload="alert(1)"><rect onclick="alert(2)" width="1" height="1"/><script>alert(3)</script></svg>'
    const out = sanitizeMermaidSvg(DOMPurify, svg)
    expect(out).not.toContain('onload')
    expect(out).not.toContain('onclick')
    expect(out).not.toContain('<script')
  })

  it('③ 外部资源引用（image/use）被剔除', () => {
    const svg = '<svg><image href="https://example.test/x.png"/><use href="#x"/><rect width="1" height="1"/></svg>'
    const out = sanitizeMermaidSvg(DOMPurify, svg)
    expect(out).not.toContain('<image')
    expect(out).not.toContain('<use')
  })

  it('③ 配置本身显式禁 foreignObject 与 srcdoc', () => {
    const tags = MERMAID_SVG_SANITIZE_CONFIG.FORBID_TAGS as readonly string[]
    expect(tags.map(t => t.toLowerCase())).toContain('foreignobject')
    expect(MERMAID_SVG_SANITIZE_CONFIG.FORBID_ATTR as readonly string[]).toContain('srcdoc')
    // SVG 配置**不**禁止 style 属性（与预览的 HTML 配置刻意不同）
    expect(MERMAID_SVG_SANITIZE_CONFIG.FORBID_ATTR as readonly string[]).not.toContain('style')
  })

  it('④ 消毒器异常时 fail-closed（不放行原始 SVG）', () => {
    const broken = {
      sanitize: () => { throw new Error('boom') },
    }
    const out = sanitizeMermaidSvg(broken, '<svg onload="alert(1)"></svg>')
    expect(out).toBe('')
  })

  it('buildSanitizedMermaidSvg 返回 SVG 元素；非法输入返回 null', async () => {
    const el = await buildSanitizedMermaidSvg('<svg viewBox="0 0 4 4"><rect width="2" height="2"/></svg>')
    expect(el).not.toBe(null)
    expect(el!.tagName.toLowerCase()).toBe('svg')
    expect(await buildSanitizedMermaidSvg('')).toBe(null)
    expect(await buildSanitizedMermaidSvg('not svg at all')).toBe(null)
  })

  it('空尺寸属性被剥除（避免 WebKit 报 Invalid value）', async () => {
    const el = await buildSanitizedMermaidSvg('<svg width="" height="" viewBox="0 0 4 4"><rect width="2" height="2"/></svg>')
    expect(el).not.toBe(null)
    expect(el!.hasAttribute('width')).toBe(false)
    expect(el!.hasAttribute('height')).toBe(false)
  })
})
