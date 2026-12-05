// @vitest-environment jsdom
// pasteSanitize.test.ts — 粘贴路径的消毒策略与预览侧对齐（安全整改 F-1.4）
//
// 背景：粘贴 HTML 走的是 DOMPurify **默认配置**：
//   - src/main.ts 的源码编辑器粘贴（Ctrl+V → HTML → Markdown）
//   - src/wysiwyg/v2/index.ts 的所见模式粘贴（远程图片下载分支）
// 默认配置放行 style 属性与 form/input/button 等，与项目自己的
// PREVIEW_SANITIZE_CONFIG 不一致。虽然下游会转 Markdown 或按 PM schema 解析
// （属性基本被丢弃），但在这之前它仍是一段"活的 HTML"，一旦某条分支把它
// 直接塞进 DOM 就会出问题。
//
// 本测试锁定两条策略：
//   ① 粘贴路径使用项目自己的 PREVIEW_SANITIZE_CONFIG（拒绝 style 属性）
//   ② 粘贴路径拒绝 form/input 等伪 UI 节点
// 并用源码扫描确认两条粘贴路径都不再直接调用 DOMPurify 默认配置。

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import DOMPurify from 'dompurify'
import { PREVIEW_SANITIZE_CONFIG, sanitizePreviewWith } from './sanitize'

const repoFile = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))

/** 与粘贴路径一致：sanitizePreviewWith(DOMPurify, html) */
const sanitizePaste = (html: string) => sanitizePreviewWith(DOMPurify, html)

describe('F-1.4 粘贴路径使用项目消毒配置', () => {
  it('① 拒绝 style 属性', () => {
    const out = sanitizePaste('<div style="position:fixed;inset:0;z-index:99999">x</div>')
    expect(out).not.toContain('style=')
    expect(out).not.toContain('position:fixed')
  })

  it('② 拒绝 form / input / button 等伪 UI 节点', () => {
    const out = sanitizePaste(
      '<form action="https://example.test"><input type="password" name="pwd"><button>登录</button></form>',
    )
    expect(out).not.toContain('<form')
    expect(out).not.toContain('type="password"')
    expect(out).not.toContain('<button')
  })

  it('仍然剥离事件属性与 javascript: URL', () => {
    const out = sanitizePaste('<img src="x" onerror="alert(1)"><a href="javascript:alert(2)">x</a>')
    expect(out).not.toContain('onerror')
    expect(out).not.toContain('javascript:')
  })

  it('保留正常的富文本结构（不能把粘贴内容清空）', () => {
    const out = sanitizePaste('<p><strong>粗体</strong>与 <em>斜体</em></p><ul><li>项</li></ul>')
    expect(out).toContain('<strong>')
    expect(out).toContain('<em>')
    expect(out).toContain('<li>')
  })

  it('DOMPurify 默认配置确实会放行 style 与 form（证明本项不是空改）', () => {
    const raw = '<div style="color:red">x</div><form><input type="text"></form>'
    const def = String(DOMPurify.sanitize(raw))
    expect(def).toContain('style=')
    expect(def).toContain('<form')
    // 项目配置则拒绝
    const ours = sanitizePaste(raw)
    expect(ours).not.toContain('style=')
    expect(ours).not.toContain('<form')
  })

  it('源码编辑器粘贴路径不再直接用 DOMPurify 默认配置', () => {
    const src = readFileSync(repoFile('../main.ts'), 'utf8')
    // 粘贴路径的 sanitizeHtml 包装必须走 sanitizePreviewWith
    expect(src).toContain('sanitizeHtml = (h: string, cfg?: any) => sanitizePreviewWith(DOMPurify, h)')
    // 不再有 "DOMPurify.sanitize(h, cfg)" 这种默认配置直调
    expect(src).not.toMatch(/sanitizeHtml\s*=\s*\(h: string, cfg\?: any\)\s*=>\s*DOMPurify\.sanitize/)
  })

  it('所见模式粘贴路径不再直接用 DOMPurify 默认配置', () => {
    const src = readFileSync(repoFile('../wysiwyg/v2/index.ts'), 'utf8')
    expect(src).toContain('sanitizePreviewWith(DOMPurify, html)')
    expect(src).not.toMatch(/safe\s*=\s*DOMPurify\.sanitize\(html\)/)
  })

  it('PREVIEW_SANITIZE_CONFIG 仍含原有的高危标签禁列表（未被削弱）', () => {
    const tags = PREVIEW_SANITIZE_CONFIG.FORBID_TAGS as readonly string[]
    expect(tags).toContain('iframe')
    expect(tags).toContain('form')
    expect(tags).toContain('foreignObject')
    expect(tags).toContain('image')
    expect(tags).toContain('use')
  })

  it('共享配置不会被 DOMPurify 原地改写（DOMPurify 3.5.1 的 addToSet 会改数组元素）', () => {
    // DOMPurify 的 _parseConfig 先对 cfg 做浅拷贝，随后 addToSet 会把
    // FORBID_TAGS 里的元素原地小写化（'foreignObject' → 'foreignobject'）。
    // 若把共享配置对象直接传进去，模块级常量会被第三方库悄悄改写。
    const before = JSON.stringify(PREVIEW_SANITIZE_CONFIG.FORBID_TAGS)
    sanitizePaste('<div>x</div>')
    sanitizePaste('<p>y</p>')
    expect(JSON.stringify(PREVIEW_SANITIZE_CONFIG.FORBID_TAGS)).toBe(before)
    expect(PREVIEW_SANITIZE_CONFIG.FORBID_TAGS as readonly string[]).toContain('foreignObject')
  })
})
