// 全局模块/资源声明 shim
// 解决 TS 在 strict 模式下对“第三方未带类型/资源文件”导入的隐式 any 报错。
// 任何对项目运行无影响的“声明即满足”型模块都可以集中放这里。

// 第三方插件模块（katex 官方未暴露子路径类型，katex 的 CSS 资源同理）
declare module 'katex/contrib/mhchem'
declare module 'katex/dist/katex.min.css'
declare module 'html2pdf.js/dist/html2pdf.bundle.min.js'

// markdown-it 生态（未在项目装 @types/markdown-it 也不打算引入 ——
// 这里把 MarkdownIt 暴露为类型 + 构造器，足以满足插件注册的回调签名）
declare module 'markdown-it' {
  // markdown-it 实际是 cjs：module.exports = MarkdownIt
  // 这里提供一个 minimal interface，含一个索引签名让任意方法访问通过
  interface MarkdownIt {
    use(plugin: any, options?: any): MarkdownIt
    render(src: string, env?: any): string
    renderInline(src: string, env?: any): string
    renderer: { rules: Record<string, any> }
    [key: string]: any
  }
  // cjs 兼容：让 `import MarkdownIt from 'markdown-it'` 既可作值又可作类型
  // 通过 const 重导出（运行时仍按 cjs 默认导出）
  const MarkdownIt: { new (options?: any): MarkdownIt }
  export = MarkdownIt
}
declare module 'markdown-it-footnote'

// js-yaml（项目只用了 load，minimal interface 够用）
declare module 'js-yaml' {
  export function load(s: string): any
  export function dump(obj: any): string
}

// mermaid 的 ESM 备用路径（动态 import，仅做类型透传）
declare module 'mermaid/dist/mermaid.esm.mjs' {
  const mermaid: any
  export default mermaid
}

// mermaid 的 core 路径（动态 import，仅做类型透传）
declare module 'mermaid/dist/mermaid.core.mjs' {
  const mermaid: any
  export default mermaid
}

// 通用 CSS / 资源模块声明（与 vite 静态资源加载约定一致）
declare module '*.css'

// Vite 静态资源加载（?url / ?raw / ?inline / ?worker 等查询后缀）声明
declare module '*?url'
declare module '*?raw'
declare module '*?inline'
declare module '*?worker'
declare module '*?worker&inline' {
  const WorkerConstructor: new (options?: WorkerOptions) => Worker
  export default WorkerConstructor
}

// Node 内置模块的最小声明（测试用；项目未安装 @types/node）
declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function readdirSync(path: string): string[]
  export function statSync(path: string): { isDirectory(): boolean; isFile(): boolean }
  // 写侧（recipes 的真实文件系统测试用：建临时目录、落盘、清理）
  export function writeFileSync(path: string, content: string, encoding?: 'utf8'): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function mkdtempSync(prefix: string): string
  export function existsSync(path: string): boolean
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}
declare module 'node:os' {
  export function tmpdir(): string
}
declare module 'node:path' {
  export function join(...parts: string[]): string
  export function dirname(path: string): string
  export function resolve(...parts: string[]): string
  export function relative(from: string, to: string): string
}
declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}
