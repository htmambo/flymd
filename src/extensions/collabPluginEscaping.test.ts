// 协同插件（public/plugins/local-collab-os）不可信输入转义回归测试。
//
// 威胁模型：协同服务器推送的 peers / locks 昵称与颜色会进入状态面板的 innerHTML。
// 插件与宿主同 realm 运行，一旦注入成功等同获得本机文件读写与网络权限。
// 这里既验证转义函数行为，也做源码级守卫：防止有人把插值改回未转义写法。

import { describe, it, expect } from 'vitest'

const FS_SPEC = 'node:fs'
let fsMod: any = null
async function getFs(): Promise<any> {
  if (!fsMod) fsMod = await import(/* @vite-ignore */ FS_SPEC)
  return fsMod
}

const PLUGIN_URL = new URL('../../public/plugins/local-collab-os/main.js', import.meta.url)

async function loadSource(): Promise<string> {
  const fs = await getFs()
  return fs.readFileSync(PLUGIN_URL, 'utf8') as string
}

function extractHelpers(src: string): {
  escapeHtml: (s: unknown) => string
  sanitizeCssColor: (c: unknown, fallback?: string) => string
} {
  const esc = src.match(/function escapeHtml\(s\) \{[\s\S]*?\n\}/)
  const san = src.match(
    /const SAFE_CSS_COLOR_RE[\s\S]*?\nfunction sanitizeCssColor\(color, fallback\) \{[\s\S]*?\n\}/,
  )
  expect(esc, 'escapeHtml 未找到').toBeTruthy()
  expect(san, 'sanitizeCssColor 未找到').toBeTruthy()
  return new Function(esc![0] + '\n' + san![0] + '\nreturn { escapeHtml, sanitizeCssColor };')()
}

describe('local-collab-os 转义函数', () => {
  it('escapeHtml 中和 HTML 标签与属性引号', async () => {
    const { escapeHtml } = extractHelpers(await loadSource())
    expect(escapeHtml('<img src=x onerror=alert(1)>')).toBe('&lt;img src=x onerror=alert(1)&gt;')
    expect(escapeHtml('a"b\'c&d')).toBe('a&quot;b&#39;c&amp;d')
    expect(escapeHtml('</script><script>')).toBe('&lt;/script&gt;&lt;script&gt;')
    expect(escapeHtml(null)).toBe('')
    expect(escapeHtml(undefined)).toBe('')
    expect(escapeHtml(42)).toBe('42')
  })

  it('sanitizeCssColor 只放行安全的 CSS 颜色写法', async () => {
    const { sanitizeCssColor } = extractHelpers(await loadSource())
    expect(sanitizeCssColor('#ff1744')).toBe('#ff1744')
    expect(sanitizeCssColor('#FFF')).toBe('#FFF')
    expect(sanitizeCssColor('rgba(1, 2, 3, 0.5)')).toBe('rgba(1, 2, 3, 0.5)')
    expect(sanitizeCssColor('hsl(120, 50%, 50%)')).toBe('hsl(120, 50%, 50%)')
    // 注入尝试一律回落到安全默认值
    expect(sanitizeCssColor('red;background:url(http://evil)')).toBe('#999')
    expect(sanitizeCssColor('url(javascript:alert(1))')).toBe('#999')
    expect(sanitizeCssColor('expression(alert(1))')).toBe('#999')
    expect(sanitizeCssColor('')).toBe('#999')
    expect(sanitizeCssColor(null)).toBe('#999')
    expect(sanitizeCssColor('red', '#123456')).toBe('#123456')
  })
})

describe('local-collab-os 面板渲染源码守卫', () => {
  it('innerHTML 插值全部经过转义 / 颜色白名单', async () => {
    const src = await loadSource()
    expect(src).toContain('peerNames.map(escapeHtml).join(')
    expect(src).toContain('sanitizeCssColor(it.color)')
    expect(src).toContain('escapeHtml(it.name)')
  })

  it('面板 HTML 构造中不存在未转义的昵称 / 颜色插值', async () => {
    const src = await loadSource()
    const start = src.indexOf('function renderLockPanel()')
    const end = src.indexOf('function clearLockPanel()')
    expect(start, 'renderLockPanel 未找到').toBeGreaterThan(-1)
    expect(end, 'clearLockPanel 未找到').toBeGreaterThan(start)
    const body = src.slice(start, end)
    // peersTitle 走 panel.title 属性赋值（纯文本，安全），不参与 HTML 构造，排除后再断言
    const htmlPart = body.replace(/const peersTitle = [^\n]*\n/, '')
    expect(htmlPart).not.toContain('${it.name}')
    expect(htmlPart).not.toContain('${it.color}')
    expect(htmlPart).not.toContain('peerNames.join(')
    expect(htmlPart).toContain('peerNames.map(escapeHtml).join(')
  })
})
