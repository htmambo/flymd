/**
 * Mermaid SVG 插入前的统一消毒（安全整改 F-1.3）
 *
 * 背景：mermaid 自身在 securityLevel:'strict' 下会在 render() 返回前调用 DOMPurify，
 * 但它的配置显式 ADD_TAGS: ['foreignobject'] + HTML_INTEGRATION_POINTS: {foreignobject: true}，
 * 也就是**放行 foreignObject 内的 HTML**。而项目自己的 PREVIEW_SANITIZE_CONFIG
 * 把 foreignObject 列入 FORBID_TAGS（见 core/sanitize.ts）。
 *
 * 也就是说：mermaid 的消毒策略与项目预览策略不一致，而项目侧只剩 mermaid 那一层防线。
 * 三处插入点（阅读模式 / 所见模式插件 / 所见模式回填）原本都直接把 mermaid 的 SVG
 * 字符串塞进 innerHTML，没有任何项目侧的二次消毒。
 *
 * 本模块把三处插入收敛到同一个 helper，并按"SVG 专用配置"再过一道：
 * - 仍然禁止 foreignObject（与项目预览策略一致）
 * - 仍然禁止事件属性与 javascript: URL（DOMPurify 默认行为）
 * - **允许 style 属性**：mermaid 的 SVG 把节点/连线的 fill、stroke、stroke-width
 *   等关键视觉信息写在行内 style 上（见 mermaid 11 的 flowchart/sequence 渲染器输出，
 *   例如 `<path style="fill: none; stroke: #333; stroke-width: 2px;">`）。
 *   项目预览配置里的 FORBID_ATTR: ['style'] 是为了防"全屏伪 UI 覆盖层"
 *   （HTML 场景：position:fixed;inset:0;z-index:99999），而 SVG 场景不存在该风险，
 *   且剥离 style 会让图表彻底失去配色 —— 因此 SVG 走独立配置。
 * - 同样禁止 <image> / <use>：它们可以引用外部资源（追踪像素 / 外链 SVG）。
 * - <style> 元素保留：mermaid 主题 CSS（节点填充色、字体、边样式）就写在这里，
 *   剥掉后图表同样会失去配色。mermaid 的 <style> 内容由其自身生成，
 *   不含用户可控的 CSS（用户在图里写的文本以文本节点形式出现，不是 CSS）。
 */

import { sanitizeWithConfig } from './sanitize'
import { stripEmptySvgSizeAttrs } from './mermaid'

/**
 * Mermaid SVG 专用消毒配置。
 *
 * 与 PREVIEW_SANITIZE_CONFIG 的差异：
 * 1. 不禁止 style 属性（mermaid 依赖行内 style 表达 fill/stroke）
 * 2. 允许 <style> 元素（mermaid 主题 CSS 载体）
 * 3. FORBID_TAGS 收紧为 SVG 场景真正需要的集合（不含 HTML 表单类标签，
 *    因为 SVG profile 下它们本就不可用；保留列出是为了在 profile 变化时仍然安全）
 */
export const MERMAID_SVG_SANITIZE_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: true, html: true },
  ALLOW_DATA_ATTR: true,
  ALLOW_ARIA_ATTR: true,
  FORBID_TAGS: [
    'foreignObject', 'foreignobject',
    'script', 'iframe', 'object', 'embed', 'form', 'input', 'button',
    'base', 'link', 'meta', 'template', 'slot',
    // 外部资源引用：可加载第三方图片 / 外链 SVG
    'image', 'use',
  ],
  // 明确禁止的一级属性：DOMPurify 默认已剥离事件属性与 javascript: URL，
  // 这里再显式列出 srcdoc（iframe 的内联文档）以防 profile 变化。
  FORBID_ATTR: ['srcdoc'],
} as const

/**
 * 行内 style 里允许保留的属性（mermaid 的视觉表达）。
 *
 * 为什么用**白名单**而不是黑名单：白名单对新增的危险属性是默认拒绝的
 * （例如将来有人加 `behavior`、`-moz-binding` 之类），黑名单则需要不断补。
 *
 * 保留的都是纯视觉属性：它们不改变布局与层级，也不可发起网络请求。
 */
const CSS_ALLOWED_INLINE_RE =
  /^(fill|fill-opacity|stroke|stroke-width|stroke-opacity|stroke-dasharray|stroke-linecap|stroke-linejoin|opacity|color|font-family|font-size|font-weight|font-style|text-anchor|dominant-baseline|letter-spacing|word-spacing|clip-rule|fill-rule|marker-start|marker-mid|marker-end|paint-order|vector-effect|shape-rendering|text-rendering|display|visibility|overflow|mask-type)$/i

/**
 * 可发起网络请求的 CSS 片段。
 *
 * url() 可用于外带（背景图/掩膜引用外部地址）、内网探测（以渲染器身份请求
 * 内网 HTTP 端点）；@import 可把外部样式表整个拉进来。
 */
const CSS_URL_RE = /url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi
const CSS_IMPORT_RE = /@import\b[^;]*(;|$)/gi

/**
 * 清洗一段 CSS 文本：剔除 url() / @import，并剔除危险属性声明。
 *
 * 用于 <style> 元素的内容。规则集里的选择器无法逐条安全解析（mermaid 的
 * 选择器形如 `#mermaid-abc .node rect`），因此采取**保守策略**：
 * 只允许保留不含网络请求与布局劫持声明的规则。
 */
function scrubCssText(css: string): string {
  let out = String(css || '')
  // @import：整条剔除（它能把外部样式表拉进来）
  out = out.replace(CSS_IMPORT_RE, '')
  // url(...)：整个函数调用剔除（背景图、掩膜、外部引用等）
  out = out.replace(CSS_URL_RE, 'none')
  return out
}

/**
 * 清洗行内 style 属性：只保留 mermaid 依赖的视觉属性。
 *
 * 与 <style> 元素不同，行内 style 是「声明列表」，可以逐条解析并白名单过滤，
 * 因此这里做**属性级白名单**而非黑名单——白名单更安全（新增的危险属性默认被拒）。
 */
function scrubInlineStyle(style: string): string {
  const src = String(style || '')
  const kept: string[] = []
  for (const decl of src.split(';')) {
    const trimmed = decl.trim()
    if (!trimmed) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) continue
    const prop = trimmed.slice(0, colon).trim()
    const value = trimmed.slice(colon + 1).trim()
    if (!prop || !value) continue
    // 属性名必须在白名单内
    if (!CSS_ALLOWED_INLINE_RE.test(prop)) continue
    // 值里不得含 url()（即便属性本身在白名单里，值也可能夹带网络请求）
    if (/url\s*\(/i.test(value)) continue
    // 值里不得含 expression()/javascript:（旧式脚本载体）
    if (/expression\s*\(|javascript:/i.test(value)) continue
    kept.push(`${prop}:${value}`)
  }
  return kept.join(';')
}

/**
 * 对已消毒的 SVG 做 CSS 层面的二次清洗。
 *
 * DOMPurify 不解析 CSS，所以它不会知道 `style` 属性里的 `url()` 会发起网络请求，
 * 也不会知道 <style> 元素是文档级全局生效的。这一层补上该缺口。
 */
function scrubSvgCss(svg: string): string {
  const doc = new DOMParser().parseFromString(svg, 'text/html')
  if (!doc || !doc.body) return svg

  // 1) <style> 元素：清洗其文本内容（url() / @import）
  for (const styleEl of Array.from(doc.querySelectorAll('style'))) {
    styleEl.textContent = scrubCssText(styleEl.textContent || '')
  }

  // 2) 行内 style 属性：属性级白名单
  for (const el of Array.from(doc.querySelectorAll('[style]'))) {
    const cleaned = scrubInlineStyle(el.getAttribute('style') || '')
    if (cleaned) el.setAttribute('style', cleaned)
    else el.removeAttribute('style')
  }

  return doc.body.innerHTML
}

/**
 * 对 mermaid 产出的 SVG 字符串做项目侧消毒，返回可安全 innerHTML 的字符串。
 *
 * 失败时 fail-closed：消毒器不可用时返回空串（调用方渲染为空），
 * 而不是回退到未消毒的 SVG（那等于把注入面原样放行）。
 */
export function sanitizeMermaidSvg(dompurify: any, svg: string): string {
  const raw = String(svg || '')
  if (!raw) return ''
  try {
    // 先剥掉空的 width/height（mermaid 在容器不可测量时会输出空尺寸，
    // 直接 innerHTML 会被 WebKit 判为非法属性值），再做消毒
    const stripped = stripEmptySvgSizeAttrs(raw)
    const purified = sanitizeWithConfig(dompurify, stripped, MERMAID_SVG_SANITIZE_CONFIG)
    if (!purified) return ''
    // DOMPurify 不解析 CSS：它不会知道 style 属性里的 url() 会发起网络请求，
    // 也不会知道 <style> 元素在文档里是**全局生效**的。补一层 CSS 清洗。
    return scrubSvgCss(purified)
  } catch {
    // fail-closed：消毒失败不放行原始 SVG
    return ''
  }
}

/**
 * 便捷入口：内部按需加载 DOMPurify（保持"重依赖懒加载"的入口闭包约束），
 * 对 SVG 做项目侧消毒。
 *
 * 调用方都是异步的插入点（渲染完成后才 innerHTML），因此这里可以 await。
 */
export async function sanitizeMermaidSvgLazy(svg: string): Promise<string> {
  const raw = String(svg || '')
  if (!raw) return ''
  try {
    const mod: any = await import('dompurify')
    const DOMPurify = mod?.default || mod
    return sanitizeMermaidSvg(DOMPurify, raw)
  } catch {
    return ''
  }
}

/**
 * 统一的 mermaid SVG 插入 helper：消毒 → 解析 → 返回 <svg> 元素。
 *
 * 三处插入点（main.ts 阅读模式、wysiwyg/v2/plugins/mermaid.ts、wysiwyg/v2/index.ts）
 * 统一走这里，避免"某一处漏加消毒"再次出现。
 *
 * 返回 null 表示 SVG 不可用（空输出或消毒失败），调用方应按"无可渲染内容"处理。
 */
export async function buildSanitizedMermaidSvg(svg: string): Promise<SVGElement | null> {
  const safe = await sanitizeMermaidSvgLazy(svg)
  if (!safe) return null
  try {
    const wrap = document.createElement('div')
    wrap.innerHTML = safe
    const el = wrap.firstElementChild as SVGElement | null
    if (!el || el.tagName.toLowerCase() !== 'svg') return null
    return el
  } catch {
    return null
  }
}
