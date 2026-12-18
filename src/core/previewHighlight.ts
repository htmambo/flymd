// highlight.js 按需加载：核心 + 语言模块
let hljsCore: any = null

// 常见语言别名 -> highlight.js 模块名（模块文件名与注册名一致）
// 解决用户写 `js`、`ts`、`py` 等别名时无法命中模块的问题
const HLJS_LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python', python3: 'python',
  rb: 'ruby',
  'c++': 'cpp', cpp: 'cpp', hpp: 'cpp',
  'c#': 'csharp', cs: 'csharp',
  go: 'go', golang: 'go',
  rs: 'rust', rustlang: 'rust',
  sh: 'bash', shell: 'bash', zsh: 'bash', bash: 'bash',
  ps1: 'powershell', ps: 'powershell', powershell: 'powershell',
  yml: 'yaml', yaml: 'yaml',
  md: 'markdown', mkd: 'markdown', markdown: 'markdown',
  jsonc: 'json',
  html: 'xml', htm: 'xml', xhtml: 'xml', svg: 'xml',
  php: 'php',
  sql: 'sql', mysql: 'sql', mariadb: 'sql',
  postgresql: 'pgsql', postgres: 'pgsql', pgsql: 'pgsql',
  lua: 'lua',
  kt: 'kotlin', kts: 'kotlin', kotlin: 'kotlin',
  swift: 'swift',
  objc: 'objectivec', objcpp: 'objectivec', objectivec: 'objectivec',
  scala: 'scala',
  r: 'r',
  matlab: 'matlab',
  dart: 'dart', flutter: 'dart',
  elixir: 'elixir', ex: 'elixir', exs: 'elixir',
  erlang: 'erlang', erl: 'erlang',
  haskell: 'haskell', hs: 'haskell',
  clojure: 'clojure', cljs: 'clojure', clj: 'clojure',
  groovy: 'groovy',
  perl: 'perl', pl: 'perl',
  latex: 'latex', tex: 'latex',
  docker: 'dockerfile', dockerfile: 'dockerfile',
  nginx: 'nginx',
  apache: 'apache', httpd: 'apache',
  vim: 'vim', viml: 'vim',
  diff: 'diff', patch: 'diff',
  ini: 'ini', toml: 'ini', cfg: 'ini',
  makefile: 'makefile', make: 'makefile', mk: 'makefile',
  cmake: 'cmake'
}

function normalizeHljsLang(lang: string): string {
  const normalized = lang.trim().toLowerCase()
  return HLJS_LANGUAGE_ALIASES[normalized] || normalized
}

async function ensureHljsCore(): Promise<any> {
  if (hljsCore) return hljsCore
  // 使用 highlight.js/lib/common 一次性加载常用语言包，
  // 避免动态 import 语言模块在生产环境分包/路径问题导致应用白屏或高亮失效。
  const mod = await import('highlight.js/lib/common')
  hljsCore = mod.default || mod
  return hljsCore
}

export const previewHighlight = {
  getHljsCore: () => hljsCore,
  normalizeHljsLang,
  ensureHljsCore,
}
