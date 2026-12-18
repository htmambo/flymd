// 快速搜索（库侧栏搜索）：支持
// 设计目标：不破坏旧行为，默认仍是文件名搜索
// - 默认：文件名/路径过滤（输入即时刷新，回车打开）
// - `:`/`：` 前缀：全文检索（走 Rust 命令 flymd_search_files_content 整库扫描；
//   空格分隔多个关键词=AND（文件级），引号包裹=短语；
//   回车先取前 20 条命中，可点“继续深度搜索”提高到 80 条）
// - `::`/`：：` 前缀：语义检索（接入 flymd-RAG）

import { invoke } from '@tauri-apps/api/core'
import { listAllFiles, type LibEntry } from '../core/libraryFs'

export type QuickSearchMode = 'file' | 'fulltext' | 'semantic'

export type QuickSearchDeps = {
  getLibraryRoot: () => Promise<string | null>
  openFile: (path: string) => Promise<void>
  showError: (msg: string, err?: any) => void
  getPluginAPI?: (namespace: string) => any | null
  openPluginSettings?: (pluginId: string) => Promise<void>
}

type QuickSearchItem = {
  kind: QuickSearchMode
  name: string
  path: string
  relPath: string
  snippet?: string
  score?: number
  line?: number
}

type ParsedInput = { mode: QuickSearchMode; query: string }

function escapeHtml(s: string): string {
  const x = String(s || '')
  return x
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function normalizeSlashPath(p: string): string {
  return String(p || '').replace(/\\/g, '/')
}

function relPathFromRoot(absPath: string, root: string): string {
  const p = normalizeSlashPath(absPath)
  const r0 = normalizeSlashPath(root)
  const r = r0.endsWith('/') ? r0 : r0 + '/'
  if (!r) return p
  const pl = p.toLowerCase()
  const rl = r.toLowerCase()
  if (pl.startsWith(rl)) return p.slice(r.length)
  return p
}

function parseQuickSearchInput(raw: string): ParsedInput {
  const s = String(raw || '').trimStart()
  if (s.startsWith('::') || s.startsWith('：：')) {
    return { mode: 'semantic', query: s.slice(2).trim() }
  }
  if (s.startsWith(':') || s.startsWith('：')) {
    return { mode: 'fulltext', query: s.slice(1).trim() }
  }
  return { mode: 'file', query: s.trim() }
}

// 文件名/路径过滤索引（perf F-1.7）
//
// 原实现每次击键都对全量 files 做 `name.toLowerCase().includes(q) || path.toLowerCase().includes(q)`：
// 5000 个文件就是 10000 次 toLowerCase() 分配 + 10000 次 includes，
// 而击键是无防抖的（每个按键都跑一遍）。
//
// 改为：文件清单加载时一次性预计算小写副本，击键时只做 includes（零分配），
// 再叠加 100ms 防抖把"连续打字"合并成一次过滤。
export interface FileSearchIndexEntry {
  entry: LibEntry
  nameLower: string
  pathLower: string
}

export function buildFileSearchIndex(files: LibEntry[]): FileSearchIndexEntry[] {
  const out: FileSearchIndexEntry[] = new Array(files.length)
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    out[i] = {
      entry: f,
      nameLower: String(f?.name || '').toLowerCase(),
      pathLower: String(f?.path || '').toLowerCase(),
    }
  }
  return out
}

/**
 * 按查询串过滤文件清单（双向匹配：文件名或路径）。
 * 索引由 buildFileSearchIndex 预计算小写副本，本函数不做任何字符串分配。
 */
export function filterFileIndex(index: FileSearchIndexEntry[], query: string): LibEntry[] {
  const q = String(query || '').toLowerCase().trim()
  if (!q) return index.map(item => item.entry)
  const out: LibEntry[] = []
  for (let i = 0; i < index.length; i++) {
    const item = index[i]
    if (item.nameLower.includes(q) || item.pathLower.includes(q)) out.push(item.entry)
  }
  return out
}

// Rust 全文搜索命令的返回项
type RustSearchHit = { path: string; line: number; snippet: string }

// 文件清单缓存：同一库 30 秒内复用，避免每次打开面板都重新递归目录
let filesCache: { root: string; at: number; files: LibEntry[] } | null = null

export function createQuickSearch(deps: QuickSearchDeps) {
  // DOM 与状态
  let panel: HTMLDivElement | null = null
  let inputEl: HTMLInputElement | null = null
  let cloudBtn: HTMLButtonElement | null = null
  let resultsEl: HTMLDivElement | null = null
  let statusEl: HTMLDivElement | null = null
  let statusTextEl: HTMLSpanElement | null = null
  let deepBtn: HTMLButtonElement | null = null
  let cancelBtn: HTMLButtonElement | null = null

  let files: LibEntry[] = []
  // 文件名小写索引（perf F-1.7）：加载清单时构建一次，击键时零分配过滤
  let fileIndex: FileSearchIndexEntry[] = []
  let rootAbs = ''
  let items: QuickSearchItem[] = []
  let selected = 0

  let searching = false
  let token = 0
  let listRequest = 0
  let lastMode: QuickSearchMode = 'file'
  let lastQuery = ''

  // 输入防抖定时器（perf F-1.7）：连续击键只跑最后一次过滤
  let filterTimer: number | null = null

  // 全文检索：两段式状态
  let fulltextHitPaths = new Set<string>() // absPath
  let fulltextFastStopped = false

  let requestId: string | null = null
  function cancelSearch() {
    if (requestId) {
      void invoke('cancel_content_search', { requestId }).catch(() => {})
      requestId = null
    }
    token++
    searching = false
    try { cancelBtn?.classList.add('hidden') } catch {}
  }

  function showStatus(
    text: string,
    opt?: { showDeep?: boolean; deepLabel?: string; showCancel?: boolean },
  ) {
    if (!statusEl || !statusTextEl) return
    statusEl.classList.remove('hidden')
    statusTextEl.textContent = text
    try {
      if (deepBtn) {
        if (opt?.deepLabel) deepBtn.textContent = opt.deepLabel
        deepBtn.classList.toggle('hidden', !opt?.showDeep)
      }
      if (cancelBtn) {
        cancelBtn.classList.toggle('hidden', !opt?.showCancel)
      }
    } catch {}
  }

  function hideStatus() {
    try { statusEl?.classList.add('hidden') } catch {}
  }

  // 防抖过滤器立即结算（perf F-1.7）：
  // 回车/方向键依赖当前已渲染的结果列表，若防抖尚未触发就必须先补一次渲染，
  // 否则会出现"刚打完字立刻回车打开的是上一版结果"。
  function flushPendingFilter() {
    try { if (filterTimer != null) { clearTimeout(filterTimer); filterTimer = null } } catch {}
    try { render() } catch {}
  }

  function syncCloudBtn(mode: QuickSearchMode) {
    if (!cloudBtn) return
    const enable = mode === 'semantic'
    try {
      cloudBtn.disabled = !enable
      // 现在它只是“知识库”标签：语义模式下点亮，表示当前在走知识库检索
      cloudBtn.classList.toggle('active', enable)
    } catch {}
  }

  function render() {
    if (!resultsEl || !inputEl) return
    const parsed = parseQuickSearchInput(inputEl.value)
    syncCloudBtn(parsed.mode)

    // 文件名/路径过滤：实时（内部有 100ms 防抖，见 bindOnce 的 input 监听）
    if (parsed.mode === 'file') {
      hideStatus()
      const q = parsed.query.toLowerCase().trim()
      let filtered = filterFileIndex(fileIndex, q)
      filtered = filtered.slice(0, 20)
      items = filtered.map((f) => ({
        kind: 'file',
        name: f.name,
        path: f.path,
        relPath: relPathFromRoot(f.path, rootAbs),
      }))
      lastMode = 'file'
      lastQuery = q
    } else {
      // 全文/语义：回车触发
      if (!parsed.query) {
        items = []
        resultsEl.innerHTML = '<div class="quick-search-loading">输入关键词，按 Enter 开始检索…</div>'
        showStatus(
          parsed.mode === 'fulltext'
            ? '全文检索：输入 :关键词（空格分隔=同时包含，引号=短语），回车开始扫描'
            : '知识库搜索：输入 ::关键词，回车开始搜索',
          { showDeep: false, showCancel: false },
        )
        return
      }
      if (parsed.mode !== lastMode || parsed.query !== lastQuery) {
        items = []
        resultsEl.innerHTML = `<div class="quick-search-loading">按 Enter 开始${parsed.mode === 'fulltext' ? '全文' : '语义'}检索…</div>`
        showStatus(
          parsed.mode === 'fulltext'
            ? '全文检索：回车=扫描全文（前 20 条）；可点“继续深度搜索”找更多'
            : '知识库搜索：回车开始（需要 flymd-RAG 索引）',
          { showDeep: false, showCancel: false },
        )
        return
      }
    }

    const view = items.slice(0, 50)
    resultsEl.innerHTML = view
      .map((it, i) => {
        const sel = i === selected ? 'selected' : ''
        const lineHint = typeof it.line === 'number' && it.line > 0 ? `:${it.line}` : ''
        const titlePrefix =
          it.kind === 'semantic' && typeof it.score === 'number'
            ? `${it.score.toFixed(3)} `
            : ''
        const subtitle = escapeHtml(it.relPath + lineHint)
        const snippet = it.snippet
          ? `<span class="quick-search-snippet">${escapeHtml(it.snippet)}</span>`
          : ''
        return `<div class="quick-search-item ${sel}" data-path="${escapeHtml(it.path)}">
          <span class="quick-search-name">${escapeHtml(titlePrefix + it.name)}</span>
          <span class="quick-search-path">${subtitle}</span>
          ${snippet}
        </div>`
      })
      .join('')

    // 点击打开文件（先不做跳行，避免破坏 openFile 行为；后续可扩展）
    resultsEl.querySelectorAll('.quick-search-item').forEach((el) => {
      el.addEventListener('click', async () => {
        const p = (el as HTMLElement).dataset.path
        if (!p) return
        hide()
        await deps.openFile(p)
      })
    })
  }

  function hitToItem(h: RustSearchHit): QuickSearchItem {
    const name = String(h.path || '').split(/[\\/]+/).pop() || String(h.path || '')
    return {
      kind: 'fulltext',
      name,
      path: h.path,
      relPath: relPathFromRoot(h.path, rootAbs),
      snippet: h.snippet,
      line: h.line,
    }
  }

  async function runFulltextFast(q: string) {
    if (searching) return
    if (!rootAbs) return
    const query = String(q || '').trim()
    if (!query) return

    cancelSearch()
    const curToken = token
    searching = true
    lastMode = 'fulltext'
    lastQuery = query
    items = []
    selected = 0
    fulltextHitPaths = new Set()
    fulltextFastStopped = false

    showStatus('全文检索：扫描中…', { showDeep: false, showCancel: true })
    if (resultsEl) resultsEl.innerHTML = '<div class="quick-search-loading">全文扫描中…</div>'

    requestId = crypto.getRandomValues(new Uint32Array(4)).join('-')
    const hitLimit = 20
    const t0 = Date.now()
    try {
      const { hits, truncated } = await invoke<{ hits: RustSearchHit[]; truncated: boolean }>('flymd_search_files_content', {
        requestId,
        root: rootAbs,
        query,
        maxHits: hitLimit,
      })
      if (curToken !== token) return
      for (const h of hits || []) fulltextHitPaths.add(h.path)
      items = (hits || []).map(hitToItem)
      fulltextFastStopped = truncated
      const ms = Date.now() - t0
      const tail = fulltextFastStopped ? '（结果已截断，可继续深度搜索）' : ''
      showStatus(`全文检索：命中 ${items.length}（${ms}ms）${tail}`, {
        showDeep: fulltextFastStopped,
        showCancel: false,
      })
      render()
    } catch (e) {
      if (curToken !== token) return
      deps.showError('全文检索失败', e)
      showStatus('全文检索失败', { showDeep: false, showCancel: false })
    } finally {
      if (curToken === token) searching = false
    }
  }

  async function runFulltextDeep(q: string) {
    if (searching) return
    if (!rootAbs) return
    const query = String(q || '').trim()
    if (!query) return
    if (lastMode !== 'fulltext' || lastQuery !== query) {
      void runFulltextFast(query)
      return
    }

    if (!requestId) return runFulltextFast(query)
    const curToken = ++token
    searching = true

    const maxHits = 80
    const remaining = Math.max(1, maxHits - items.length)

    showStatus('全文检索：深度搜索中…', { showDeep: false, showCancel: true })

    try {
      const { hits, truncated } = await invoke<{ hits: RustSearchHit[]; truncated: boolean }>('flymd_search_files_content', {
        requestId,
        root: rootAbs,
        query,
        maxHits: remaining,
        skipPaths: [...fulltextHitPaths],
      })
      if (curToken !== token) return
      for (const h of hits || []) {
        if (fulltextHitPaths.has(h.path)) continue
        fulltextHitPaths.add(h.path)
        items.push(hitToItem(h))
      }
      const stopHint = truncated ? '（达到扫描或命中上限，结果已截断）' : ''
      showStatus(`全文检索：深度搜索完成，命中 ${items.length}${stopHint}`, {
        showDeep: false,
        showCancel: false,
      })
      render()
    } catch (e) {
      if (curToken !== token) return
      deps.showError('深度搜索失败', e)
      showStatus('深度搜索失败', { showDeep: false, showCancel: false })
    } finally {
      if (curToken === token) searching = false
    }
  }

  async function runSemantic(q: string) {
    if (searching) return
    if (!rootAbs) return
    const query = String(q || '').trim()
    if (!query) return
    if (!deps.getPluginAPI) {
      deps.showError('当前环境不支持插件 API')
      return
    }

    const api = deps.getPluginAPI('flymdRAG') || deps.getPluginAPI('flySmart')
    if (!api || typeof api.search !== 'function') {
      showStatus('未找到 flymd-RAG 插件（需要安装并启用 flymd-RAG 扩展）', { showDeep: false, showCancel: false })
      return
    }

    const preflight = token
    // 先读一下配置/状态，给出更靠谱的失败提示（否则用户只看到“0 条”，以为功能坏了）
    try {
      if (typeof api.getConfig === 'function') {
        const cfg = await api.getConfig()
        if (preflight !== token) return
        if (cfg && cfg.enabled === false) {
          showStatus('知识库索引未启用：请到 flymd-RAG 设置开启 enabled，并重建索引', { showDeep: false, showCancel: false })
          return
        }
      }
      if (typeof api.getStatus === 'function') {
        const st = await api.getStatus()
        if (preflight !== token) return
        if (st && typeof st.lastIndexedAt === 'number' && st.lastIndexedAt <= 0) {
          showStatus('知识库索引尚未构建：请到 flymd-RAG 设置执行“重建索引”', { showDeep: false, showCancel: false })
          return
        }
        if (st && typeof st.state === 'string' && st.state !== 'idle') {
          showStatus('知识库正在索引中：请稍后再试', { showDeep: false, showCancel: false })
          return
        }
      }
    } catch {}

    if (preflight !== token) return
    cancelSearch()
    const curToken = token
    searching = true
    lastMode = 'semantic'
    lastQuery = query
    items = []
    selected = 0
    showStatus('知识库搜索：搜索中…', { showDeep: false, showCancel: true })
    if (resultsEl) resultsEl.innerHTML = '<div class="quick-search-loading">知识库搜索中…</div>'

    try {
      const hits = await api.search(query, { topK: 20, contextMaxChars: 240 })
      if (curToken !== token) return
      const arr = Array.isArray(hits) ? hits : []
      items = arr.map((h: any) => {
        const filePath = String(h && h.filePath ? h.filePath : '')
        const rel = filePath ? relPathFromRoot(filePath, rootAbs) : String(h && h.relative ? h.relative : '')
        const name = rel ? (rel.split('/').pop() || rel) : (filePath.split(/[\\/]+/).pop() || filePath)
        return {
          kind: 'semantic',
          name,
          path: filePath,
          relPath: rel,
          snippet: String(h && h.snippet ? h.snippet : ''),
          score: h && typeof h.score === 'number' ? h.score : undefined,
          line: h && typeof h.startLine === 'number' ? h.startLine : undefined,
        }
      })
      showStatus(`知识库搜索：完成（${items.length} 条）`, { showDeep: false, showCancel: false })
      render()
    } catch (e) {
      if (curToken !== token) return
      deps.showError('知识库搜索失败', e)
      showStatus('知识库搜索失败（可能未启用/未构建索引）', { showDeep: false, showCancel: false })
      render()
    } finally {
      if (curToken === token) searching = false
    }
  }

  function bindOnce() {
    if (!panel) return
    if ((panel as any)._bound) return
    ;(panel as any)._bound = true
    for (const event of ['flymd-file-renamed', 'flymd-file-saved', 'flymd:library:changed']) {
      window.addEventListener(event, () => { filesCache = null })
    }
    window.addEventListener('flymd:library:changed', hide)

    // 点击遮罩关闭
    panel.addEventListener('click', (e) => {
      if (e.target === panel) hide()
    })

    // 输入过滤（只影响文件名模式；全文/语义只展示提示）
    inputEl?.addEventListener('input', () => {
      selected = 0
      // 只要用户改了输入，就立刻取消正在进行的扫描/检索，避免后台白跑
      cancelSearch()
      // perf F-1.7：文件名过滤走 100ms 防抖 + 预计算小写索引。
      // 击键频率远高于人眼阅读速度，无防抖时每个按键都要全量过滤一次文件表。
      // 模式切换（file → :fulltext 等）需要立即反映提示文案，这里同步跑一次 render。
      try { if (filterTimer != null) { clearTimeout(filterTimer); filterTimer = null } } catch {}
      const mode = parseQuickSearchInput(inputEl?.value || '').mode
      if (mode !== 'file') {
        render()
        return
      }
      filterTimer = window.setTimeout(() => {
        filterTimer = null
        render()
      }, 100)
    })

    // “知识库”按钮不做开关：它只是语义模式的标签（避免“能开能关”制造假复杂度）

    // 深度搜索按钮
    deepBtn?.addEventListener('click', () => {
      const parsed = parseQuickSearchInput(inputEl?.value || '')
      if (parsed.mode !== 'fulltext') return
      if (!parsed.query) return
      void runFulltextDeep(parsed.query)
    })

    // 取消按钮
    cancelBtn?.addEventListener('click', () => {
      cancelSearch()
      showStatus('已取消', { showDeep: false, showCancel: false })
    })

    // 键盘导航
    inputEl?.addEventListener('keydown', (e) => {
      // perf F-1.7：防抖可能尚未结算，先把待处理的过滤跑掉，
      // 保证方向键/回车作用在"当前输入对应的结果"上。
      if (filterTimer != null) {
        flushPendingFilter()
      }
      const nodes = resultsEl?.querySelectorAll('.quick-search-item') || []
      const parsed = parseQuickSearchInput(inputEl?.value || '')

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        selected = Math.min(selected + 1, nodes.length - 1)
        render()
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        selected = Math.max(selected - 1, 0)
        render()
        return
      }
      if (e.key === 'Escape') {
        hide()
        return
      }
      if (e.key !== 'Enter') return

      e.preventDefault()
      // 默认：回车打开
      if (parsed.mode === 'file') {
        const selectedEl = nodes[selected] as HTMLElement
        selectedEl?.click()
        return
      }

      // 全文/语义：第一次回车=执行检索；结果出来后再次回车=打开
      if (!parsed.query) return
      const isSame = parsed.mode === lastMode && parsed.query === lastQuery
      const hasResults = (items || []).length > 0
      if (isSame && hasResults && !searching) {
        const selectedEl = nodes[selected] as HTMLElement
        selectedEl?.click()
        return
      }
      if (parsed.mode === 'fulltext') {
        void runFulltextFast(parsed.query)
      } else {
        void runSemantic(parsed.query)
      }
    })
  }

  async function show() {
    if (!panel) {
      panel = document.createElement('div')
      panel.className = 'quick-search-overlay'
      panel.innerHTML = `
        <div class="quick-search-dialog">
          <div class="quick-search-bar">
            <input type="text" class="quick-search-input" placeholder="搜索文件名…（:全文，空格分隔多词  ::知识库搜索）" />
            <button type="button" class="quick-search-cloud-btn">知识库</button>
          </div>
          <div class="quick-search-status hidden">
            <span class="quick-search-status-text"></span>
            <button type="button" class="quick-search-action-btn quick-search-deep-btn hidden">继续深度搜索</button>
            <button type="button" class="quick-search-action-btn quick-search-cancel-btn hidden">取消</button>
          </div>
          <div class="quick-search-results"></div>
        </div>
      `
      document.body.appendChild(panel)
      inputEl = panel.querySelector('.quick-search-input') as HTMLInputElement
      resultsEl = panel.querySelector('.quick-search-results') as HTMLDivElement
      cloudBtn = panel.querySelector('.quick-search-cloud-btn') as HTMLButtonElement
      statusEl = panel.querySelector('.quick-search-status') as HTMLDivElement
      statusTextEl = panel.querySelector('.quick-search-status-text') as HTMLSpanElement
      deepBtn = panel.querySelector('.quick-search-deep-btn') as HTMLButtonElement
      cancelBtn = panel.querySelector('.quick-search-cancel-btn') as HTMLButtonElement
      bindOnce()
    }

    cancelSearch()
    files = []
    fileIndex = []
    rootAbs = ''
    items = []
    selected = 0
    lastMode = 'file'
    lastQuery = ''
    fulltextHitPaths = new Set()
    fulltextFastStopped = false
    try { if (filterTimer != null) { clearTimeout(filterTimer); filterTimer = null } } catch {}

    if (inputEl) inputEl.value = ''
    if (resultsEl) resultsEl.innerHTML = '<div class="quick-search-loading">加载中...</div>'
    hideStatus()
    panel.classList.add('show')
    setTimeout(() => inputEl?.focus(), 50)

    const request = ++listRequest
    const root = await deps.getLibraryRoot()
    if (request !== listRequest) return
    if (!root) {
      hide()
      deps.showError('请先选择库目录')
      return
    }
    rootAbs = root
    if (filesCache && filesCache.root === root && Date.now() - filesCache.at < 30_000) {
      files = filesCache.files
    } else {
      const loaded = await listAllFiles(root)
      if (request !== listRequest) return
      files = loaded
      filesCache = { root, at: Date.now(), files }
    }
    // 预计算小写索引（perf F-1.7）：只在清单加载时做一次
    fileIndex = buildFileSearchIndex(files)
    render()
  }

  function hide() {
    listRequest++
    cancelSearch()
    try { if (filterTimer != null) { clearTimeout(filterTimer); filterTimer = null } } catch {}
    panel?.classList.remove('show')
  }

  return {
    show,
    hide,
  }
}
