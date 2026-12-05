// 预览消毒策略与开关（从 main.ts 拆分）

// 消毒配置：只保留 HTML profile（预览不需要 SVG/MathML；KaTeX 与 Mermaid 都是
// 消毒之后才由各自渲染器写入 DOM），并剥离：
// - 所有事件属性与 javascript: URL（DOMPurify 默认行为）
// - style 属性：可构造 `position:fixed;inset:0;z-index:99999` 的全屏伪 UI 覆盖层
// - style 元素：文档级 CSS 注入（同样的覆盖层/视觉欺骗，但作用域是整个预览文档）
// - form/input(非 checkbox)/button/dialog 等可伪装登录/确认框的节点
// data-* 保留给 KaTeX 占位符（data-math）与 Mermaid 占位（class 即可）。
export const PREVIEW_SANITIZE_CONFIG = {
  ADD_ATTR: ['target'],
  ALLOW_DATA_ATTR: true,
  ALLOW_ARIA_ATTR: true,
  // 允许 SVG：markdown-it-callout 的图标/折叠/复制按钮是内联 SVG，
  // 只开 html profile 会把它们全部剥掉。DOMPurify 的 SVG profile 仍会
  // 剥离 script/foreignObject/事件属性，风险可控。
  USE_PROFILES: { html: true, svg: true },
  FORBID_ATTR: ['style'],
  FORBID_TAGS: [
    'iframe', 'object', 'embed', 'form', 'base', 'link', 'meta',
    'dialog', 'template', 'slot', 'marquee', 'select', 'textarea', 'button',
    // SVG 只用于 callout 图标；image/use/foreignObject 可被用来加载外部资源或嵌套 HTML
    'image', 'use', 'foreignObject',
    // 禁止 <style> **元素**（FORBID_ATTR:['style'] 只管行内 style 属性）：
    // DOMPurify 的 html profile 默认允许 <style>，而 markdown-it 以 html:true 渲染
    // （core/previewRenderer.ts），恶意 .md 因此能注入**文档级 CSS**：样式作用于整个
    // 预览文档，而不是单个元素。结果是预览面板内的视觉欺骗与内容遮蔽 ——
    // 例如 `*{position:fixed;inset:0;z-index:99999;background:#fff}` 构造全屏固定
    // 定位遮罩盖住原文，`:root{opacity:.05}` 让正文几乎不可见，伪造成按钮诱导点击。
    // 这不构成脚本执行（Tauri CSP 的 style-src 为 'self' 'unsafe-inline' blob:，
    // 不含 http/https，@import 外部样式表会被 CSP 拦截），但足以欺骗阅读者。
    //
    // Mermaid 例外：mermaid 走独立配置 MERMAID_SVG_SANITIZE_CONFIG（core/mermaidSanitize.ts），
    // 那里**允许** <style>，不受本配置影响 —— 因为 mermaid 的主题 CSS（节点填充色、
    // 字体、边样式）就写在自己的 <style> 里，剥掉后图表会彻底失去配色；且那份 CSS
    // 由 mermaid 自身生成，不是用户可控内容，另有 scrubSvgCss 清洗 url()/@import。
    // KaTeX 输出是元素 + 类名，不依赖 <style> 元素。
    'style',
  ],
} as const

/**
 * 复制消毒配置（浅拷贝 + 数组字段逐个复制）。
 *
 * 为什么必须复制：DOMPurify 3.5.1 的 `_parseConfig` 先 `clone(cfg)`（浅拷贝），
 * 随后 `addToSet(set, cfg.FORBID_TAGS, transformCaseFunc)` 会**原地改写数组元素**
 * （把 'foreignObject' 改成 'foreignobject'）。浅拷贝让数组引用仍指向原对象，
 * 于是模块级共享的 PREVIEW_SANITIZE_CONFIG.FORBID_TAGS 会被第三方库悄悄改写：
 *   - 配置声明的内容与实际生效的内容不再一致（读源码/写断言都会对不上）
 *   - 顺序相关：谁先调用 sanitize 谁看到被改写后的配置
 * 复制数组后 DOMPurify 只能改写副本，共享配置保持声明原样。
 */
function cloneSanitizeConfig(config: any): any {
  const out: any = { ...config }
  for (const key of Object.keys(out)) {
    const value = out[key]
    if (Array.isArray(value)) out[key] = value.slice()
  }
  return out
}

/**
 * 通用消毒入口：用指定配置走一遍 DOMPurify。
 *
 * 与 sanitizePreviewWith 的区别：不做 HTML 专属的后处理（checkbox 保留、
 * target=_blank 补 rel），只做"按配置剥离"。SVG 场景走这里 ——
 * 预览配置的 FORBID_ATTR:['style'] 会剥掉 mermaid 依赖的行内 fill/stroke，
 * SVG 需要自己的配置（见 core/mermaidSanitize.ts）。
 */
export function sanitizeWithConfig(dompurify: any, html: string, config: any): string {
  return String(dompurify.sanitize(String(html || ''), cloneSanitizeConfig(config)) || '')
}

/**
 * 统一的预览消毒入口。
 * 额外策略在**每次调用**的 DOM 上执行，而不是给 DOMPurify 单例挂全局 hook：
 * 同一份 DOMPurify 实例还被剪贴板粘贴、所见模式、更新弹窗复用，全局 hook 会让
 * 这些路径的行为依赖“预览是否先跑过”，产生顺序相关副作用。
 * - 任务列表保留 checkbox；其它 input（尤其 password）移除，防止钓鱼表单
 * - target=_blank 自动补 rel=noopener noreferrer
 * 调用方负责在异常时 fail-closed（见 main.ts 的 sanitizePreviewHtml）。
 */
export function sanitizePreviewWith(dompurify: any, html: string): string {
  // 传副本：DOMPurify 会原地改写配置里的数组元素（见 cloneSanitizeConfig 注释）
  const clean = dompurify.sanitize(html, cloneSanitizeConfig(PREVIEW_SANITIZE_CONFIG))
  try {
    const tpl = document.createElement('template')
    tpl.innerHTML = clean
    const root = tpl.content
    root.querySelectorAll('input').forEach((node: Element) => {
      const type = String(node.getAttribute('type') || '').toLowerCase()
      if (type !== 'checkbox') node.remove()
    })
    root.querySelectorAll('a[target="_blank"]').forEach((node: Element) => {
      node.setAttribute('rel', 'noopener noreferrer')
    })
    return tpl.innerHTML
  } catch {
    // DOM 后处理失败时仍返回已消毒内容（DOMPurify 已剥离事件属性）
    return clean
  }
}

// 预览消毒开关：默认**开启**，发行版不可关闭。
// 历史上发行版默认关闭过（为了定位渲染差异），但那会让 markdown 里的原始 HTML
// 直接进入 webview：`<img onerror>` 一类属性在 html:true + 无 CSP 下可执行任意 JS。
// 排障用的 localStorage 逃生开关仅在开发环境生效（导入的恶意内容/插件可写
// localStorage，发行版保留开关等于保留一个持久化的关闭入口）。
export function shouldSanitizePreview(): boolean {
  try {
    const isDev = !!((import.meta as any).env?.DEV)
    if (!isDev) return true
    const v = localStorage.getItem('flymd:sanitizePreview')
    if (v != null) {
      const s = String(v).toLowerCase()
      if (s === '0' || s === 'false' || s === 'off' || s === 'no') return false
      if (s === '1' || s === 'true' || s === 'on' || s === 'yes') return true
    }
  } catch {}
  return true
}
