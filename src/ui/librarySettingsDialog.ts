// 库设置对话框：只做“库切换器显示/库顺序/WebDAV（启用+远端路径）”
// 关键点：不改库 id；不改已有 WebDAV 配置的默认兼容策略

import { t } from '../i18n'
import { getLibraries, getActiveLibraryId, applyLibrariesSettings, getLibSwitcherPosition, setLibSwitcherPosition, upsertLibrary, renameLibrary, removeLibrary, type LibSwitcherPosition } from '../utils/library'

import { getFolderTemplates, saveFolderTemplates, scanLibraryForFoldersAndTemplates, type FolderTemplateConfig } from '../core/folderTemplates'
import { DEFAULT_METADATA_LABELS, normalizeMetadataLabelMap, parseMetadataLabelMapText, stringifyMetadataLabelMap, type MetadataLabelMap } from '../core/metadataLabels'
import { openRenameDialog } from './linkDialogs'
import { ask } from '@tauri-apps/plugin-dialog'
import { normalizePath as normalizeFsPath } from '../core/fsSafe'
import { pickLibraryRoot as pickLibraryRootNative } from '../core/libraryScope'
import { exportLibraryConfig, hasLibraryCredentials } from '../core/libraryExport'
import { NotificationManager } from '../core/uiNotifications'

type Opts = {
  // 通知外部刷新 UI（例如库侧栏的库列表）
  onRefreshUi?: (opt?: { rebuildTree?: boolean }) => void | Promise<void>
  // 新增库后切换到该库（完整切库流程：关闭旧库文件、按新库自身配置打开现场）。
  // upsertLibrary 会把新库置为激活，但不管已打开的文件；必须由外部走完整切库流程，
  // 否则旧库的文件会一直挂在编辑器里（新库无 config.json 时也不会清场）。
  onActivateLibrary?: (id: string) => void | Promise<void>
}

function formatRootForDisplay(root: string): string {
  const s = String(root || '').trim()
  // 库路径在 store 内统一用 `/`，但 Windows 用户看到 `D:\` 更顺眼
  if (/^[A-Za-z]:\//.test(s) || s.startsWith('//')) return s.replace(/\//g, '\\')
  return s
}

function normalizeRootPathInput(input: string): string {
  const raw = String(input || '').trim()
  if (!raw) return ''
  let p = raw.replace(/\\/g, '/')
  if (!p.startsWith('/')) p = '/' + p
  p = p.replace(/\/+$/, '')
  return p || '/'
}

function showNotice(msg: string): void {
  try {
    const nm = (window as any).NotificationManager
    if (nm && typeof nm.show === 'function') {
      nm.show('extension', msg)
      return
    }
  } catch {}
  try { console.log('[库设置]', msg) } catch {}
}

async function confirmDialog(message: string, title: string): Promise<boolean> {
  try {
    if (typeof ask === 'function') {
      try { return !!(await ask(message, { title } as any)) } catch {}
    }
  } catch {}
  try { return typeof confirm === 'function' ? !!confirm(message) : false } catch { return false }
}

// 选库目录：走 Rust 侧的原生对话框（命令 pick_library_root）。
//
// 为什么不用前端 plugin-dialog 的 open({directory:true})：
// 前端选出的路径渲染层可以随意伪造，后端若照单全收就等于允许「自我授权
// 全盘读写」。改由 Rust 在内部弹原生对话框，用户意图由对话框证明。
async function pickLibraryRoot(): Promise<string | null> {
  try {
    const p = await pickLibraryRootNative()
    if (!p) return null
    const norm = String(normalizeFsPath(p) || '').trim()
    return norm || null
  } catch {
    return null
  }
}

export async function openLibrarySettingsDialog(opts: Opts = {}): Promise<void> {
  const existing = document.getElementById('lib-settings-overlay') as HTMLDivElement | null
  if (existing) {
    try { existing.classList.remove('hidden') } catch {}
    return
  }

  const overlay = document.createElement('div') as HTMLDivElement
  overlay.id = 'lib-settings-overlay'
  overlay.className = 'upl-overlay'
  overlay.innerHTML = `
    <div class="upl-dialog lib-settings-dialog" role="dialog" aria-modal="true">
      <div class="upl-header">
        <span>${t('lib.settings.title') || '库设置'}</span>
        <button id="lib-settings-close" title="${t('common.close') || '关闭'}">×</button>
      </div>
      <div class="upl-body">
        <div class="upl-grid">
          <label>${t('lib.settings.current') || '当前库'}</label>
          <div class="lib-settings-cur">
            <span id="lib-settings-cur-name"></span>
          </div>

          <label>${t('lib.settings.switcher') || '库切换位置'}</label>
          <div class="upl-inline-row">
            <select id="lib-settings-switcher-pos" class="lib-settings-select">
              <option value="ribbon">${t('lib.settings.switcher.ribbon') || '垂直标题栏'}</option>
              <option value="sidebar">${t('lib.settings.switcher.sidebar') || '侧栏内'}</option>
            </select>
            <span class="upl-hint">${t('lib.settings.switcher.hint') || '多库切换图标显示位置'}</span>
          </div>

          <label>WebDAV</label>
          <div class="upl-inline-row">
            <label class="switch" for="lib-settings-webdav-enabled">
              <input id="lib-settings-webdav-enabled" type="checkbox"/>
              <span class="slider"></span>
            </label>
            <span class="upl-hint">${t('lib.settings.webdav.hint') || '只配置当前库；账号/地址等详细项可在 WebDAV 设置中调整'}</span>
          </div>

          <label>${t('lib.settings.webdav.root') || '远端路径'}</label>
          <div>
            <input id="lib-settings-webdav-root" type="text" placeholder="/<库名>"/>
            <div class="lib-settings-webdav-actions">
              <button id="lib-settings-open-webdav" type="button" class="btn-secondary">${t('lib.settings.webdav.open') || '打开 WebDAV 详细设置…'}</button>
            </div>
          </div>
        </div>

        <div class="lib-settings-sep"></div>

        <div class="lib-settings-subtitle-row">
          <div class="lib-settings-subtitle">${t('lib.settings.metadataLabels') || '元数据字段显示名'}</div>
          <div class="lib-settings-metadata-actions">
            <button id="lib-settings-metadata-defaults" type="button" class="btn-secondary">${t('lib.settings.metadataLabels.defaults') || '填入默认'}</button>
            <button id="lib-settings-metadata-clear" type="button" class="btn-secondary">${t('common.clear') || '清空'}</button>
          </div>
        </div>
        <textarea id="lib-settings-metadata-labels" class="lib-settings-metadata-labels" rows="7" spellcheck="false" placeholder="tags = 标签&#10;author = 作者"></textarea>
        <div class="upl-hint lib-settings-metadata-hint">${t('lib.settings.metadataLabels.hint') || '每行一个映射：key = 显示名；空行和 # 注释会忽略。未配置的 key 使用内置默认显示名，仍未命中则显示原 key。'}</div>

        <div class="lib-settings-sep"></div>

        <div class="lib-settings-subtitle-row">
          <div class="lib-settings-subtitle">${t('lib.settings.exportConfig') || '导出此库配置…'}</div>
          <button id="lib-settings-export-config" type="button" class="btn-secondary">${t('common.export') || '导出…'}</button>
        </div>
        <div class="upl-hint">${t('lib.settings.exportConfig.desc') || '将当前库的 .flymd/config.json（共享段）打包为 .flymdconfig 文件。可选是否包含凭据。'}</div>

        <div class="lib-settings-sep"></div>

        <div class="lib-settings-subtitle-row">
          <div class="lib-settings-subtitle">文件夹模板</div>
          <span class="upl-hint">在指定文件夹内新建文件时，自动使用模板填充内容</span>
        </div>
        <div id="lib-settings-templates-list" class="lib-settings-templates-list"></div>
        <div class="lib-settings-templates-actions">
          <button id="lib-settings-templates-add" type="button" class="btn-secondary">+ 添加绑定</button>
        </div>

        <div class="lib-settings-sep"></div>

        <div class="lib-settings-subtitle-row">
          <div class="lib-settings-subtitle">${t('lib.settings.order') || '库顺序与侧栏显示'}</div>
          <button id="lib-settings-add" type="button" class="btn-secondary lib-settings-add-btn">${t('lib.settings.add') || '新增库…'}</button>
        </div>
        <div id="lib-settings-list" class="lib-settings-list"></div>

        <div class="upl-actions">
          <button id="lib-settings-cancel" type="button" class="btn-secondary">${t('common.cancel') || '取消'}</button>
          <button id="lib-settings-save" type="button" class="btn-primary">${t('common.save') || '保存'}</button>
        </div>
      </div>
    </div>
  `
  document.body.appendChild(overlay)

  const close = () => {
    try { overlay.remove() } catch {}
  }

  overlay.addEventListener('click', (e) => {
    try {
      if (e.target === overlay) close()
    } catch {}
  })
  overlay.querySelector('#lib-settings-close')?.addEventListener('click', close)
  overlay.querySelector('#lib-settings-cancel')?.addEventListener('click', close)

  const elCurName = overlay.querySelector('#lib-settings-cur-name') as HTMLSpanElement
  const elSwitcherPos = overlay.querySelector('#lib-settings-switcher-pos') as HTMLSelectElement
  const elWebdavEnabled = overlay.querySelector('#lib-settings-webdav-enabled') as HTMLInputElement
  const elWebdavRoot = overlay.querySelector('#lib-settings-webdav-root') as HTMLInputElement
  const elList = overlay.querySelector('#lib-settings-list') as HTMLDivElement
  const elOpenWebdav = overlay.querySelector('#lib-settings-open-webdav') as HTMLButtonElement | null
  const elTemplatesList = overlay.querySelector('#lib-settings-templates-list') as HTMLDivElement
  const elMetadataLabels = overlay.querySelector('#lib-settings-metadata-labels') as HTMLTextAreaElement
  const elMetadataDefaults = overlay.querySelector('#lib-settings-metadata-defaults') as HTMLButtonElement | null
  const elMetadataClear = overlay.querySelector('#lib-settings-metadata-clear') as HTMLButtonElement | null
  const elExportConfig = overlay.querySelector('#lib-settings-export-config') as HTMLButtonElement | null

  let libs0 = await getLibraries()
  let activeId = await getActiveLibraryId()
  let selectedLibId = (activeId || libs0[0]?.id || null) as string | null

  // 初始化库切换位置设置
  let draftSwitcherPos: LibSwitcherPosition = await getLibSwitcherPosition()
  if (elSwitcherPos) elSwitcherPos.value = draftSwitcherPos

  // 对话框内的草稿状态：取消不落盘
  let draftOrderIds = libs0.map(l => l.id)
  const draftSidebarVisible = new Map<string, boolean>()
  for (const l of libs0) draftSidebarVisible.set(l.id, l.sidebarVisible !== false)

  const draftWebdav = new Map<string, { enabled: boolean; rootPathInput: string }>()
  const dirtyWebdav = new Set<string>()

  const draftTemplates = new Map<string, FolderTemplateConfig[]>()
  const dirtyTemplates = new Set<string>()
  const scanCache = new Map<string, { folders: string[]; templates: string[] }>()

  const draftMetadataLabels = new Map<string, MetadataLabelMap>()
  const dirtyMetadataLabels = new Set<string>()

  async function ensureWebdavDraftLoaded(id: string): Promise<void> {
    if (!id) return
    if (draftWebdav.has(id)) return
    const lib = libs0.find(x => x.id === id)
    const cfg = await (async () => {
      try {
        const { getWebdavSyncConfigForLibrary } = await import('../extensions/webdavSync')
        return await getWebdavSyncConfigForLibrary({ id, name: lib?.name, root: lib?.root })
      } catch {
        return null as any
      }
    })()
    if (!cfg) {
      draftWebdav.set(id, { enabled: false, rootPathInput: '' })
      return
    }
    draftWebdav.set(id, { enabled: !!cfg.enabled, rootPathInput: String(cfg.rootPath || '').trim() })
  }

  async function ensureTemplatesDraftLoaded(id: string): Promise<void> {
    if (!id) return
    if (draftTemplates.has(id)) return
    const lib = libs0.find(x => x.id === id)
    if (!lib?.root) {
      draftTemplates.set(id, [])
      return
    }
    const configs = await getFolderTemplates(lib.root)
    draftTemplates.set(id, configs)
  }

  function ensureMetadataLabelsDraftLoaded(id: string): void {
    if (!id) return
    if (draftMetadataLabels.has(id)) return
    const lib = libs0.find(x => x.id === id)
    draftMetadataLabels.set(id, normalizeMetadataLabelMap((lib as any)?.metadataLabels))
  }

  function syncSelectedUiFromDraft(): void {
    try {
      if (!selectedLibId) {
        elCurName.textContent = t('lib.settings.empty') || '暂无库'
        try { elWebdavEnabled.checked = false } catch {}
        try { elWebdavEnabled.disabled = true } catch {}
        try { elWebdavRoot.value = '' } catch {}
        try { elWebdavRoot.disabled = true } catch {}
        if (elOpenWebdav) {
          elOpenWebdav.disabled = true
          elOpenWebdav.title = ''
        }
        try { elMetadataLabels.value = '' } catch {}
        try { elMetadataLabels.disabled = true } catch {}
        try { if (elMetadataDefaults) elMetadataDefaults.disabled = true } catch {}
        try { if (elMetadataClear) elMetadataClear.disabled = true } catch {}
        return
      }
      try { elWebdavEnabled.disabled = false } catch {}
      try { elWebdavRoot.disabled = false } catch {}
      try { elMetadataLabels.disabled = false } catch {}
      try { if (elMetadataDefaults) elMetadataDefaults.disabled = false } catch {}
      try { if (elMetadataClear) elMetadataClear.disabled = false } catch {}
      const lib = libs0.find(x => x.id === selectedLibId)
      elCurName.textContent = lib?.name || (t('lib.menu') || '库')
      const w = draftWebdav.get(selectedLibId)
      if (w) {
        elWebdavEnabled.checked = !!w.enabled
        elWebdavRoot.value = w.rootPathInput || ''
        if (!elWebdavRoot.value) elWebdavRoot.placeholder = '/<库名>'
      }
      if (elOpenWebdav) {
        const isActive = !!(activeId && selectedLibId === activeId)
        elOpenWebdav.disabled = !isActive
          elOpenWebdav.title = isActive ? '' : '请先切换到该库再打开 WebDAV 详细设置'
      }
      const labels = draftMetadataLabels.get(selectedLibId) || {}
      elMetadataLabels.value = stringifyMetadataLabelMap(labels)
    } catch {}
  }

  async function selectLibraryForEditing(id: string): Promise<void> {
    const nextId = String(id || '').trim()
    if (!nextId) return
    selectedLibId = nextId
    await ensureWebdavDraftLoaded(nextId)
    await ensureTemplatesDraftLoaded(nextId)
    ensureMetadataLabelsDraftLoaded(nextId)
    scanCache.delete(nextId) // 切换库时清除扫描缓存，确保重新加载
    syncSelectedUiFromDraft()
    renderList()
    renderTemplatesList()
  }

  if (selectedLibId) {
    await ensureWebdavDraftLoaded(selectedLibId)
    await ensureTemplatesDraftLoaded(selectedLibId)
    ensureMetadataLabelsDraftLoaded(selectedLibId)
    syncSelectedUiFromDraft()
    renderTemplatesList()
  }

  elWebdavEnabled.addEventListener('change', () => {
    try {
      if (!selectedLibId) return
      const cur = draftWebdav.get(selectedLibId) || { enabled: false, rootPathInput: '' }
      cur.enabled = !!elWebdavEnabled.checked
      draftWebdav.set(selectedLibId, cur)
      dirtyWebdav.add(selectedLibId)
    } catch {}
  })
  elWebdavRoot.addEventListener('input', () => {
    try {
      if (!selectedLibId) return
      const cur = draftWebdav.get(selectedLibId) || { enabled: false, rootPathInput: '' }
      cur.rootPathInput = String(elWebdavRoot.value || '')
      draftWebdav.set(selectedLibId, cur)
      dirtyWebdav.add(selectedLibId)
    } catch {}
  })

  elMetadataLabels.addEventListener('input', () => {
    try {
      if (!selectedLibId) return
      draftMetadataLabels.set(selectedLibId, parseMetadataLabelMapText(elMetadataLabels.value))
      dirtyMetadataLabels.add(selectedLibId)
    } catch {}
  })
  elMetadataDefaults?.addEventListener('click', () => {
    try {
      if (!selectedLibId) return
      const labels = normalizeMetadataLabelMap(DEFAULT_METADATA_LABELS)
      draftMetadataLabels.set(selectedLibId, labels)
      dirtyMetadataLabels.add(selectedLibId)
      elMetadataLabels.value = stringifyMetadataLabelMap(labels)
    } catch {}
  })
  elMetadataClear?.addEventListener('click', () => {
    try {
      if (!selectedLibId) return
      draftMetadataLabels.set(selectedLibId, {})
      dirtyMetadataLabels.add(selectedLibId)
      elMetadataLabels.value = ''
    } catch {}
  })
  // PR-7: 导出此库配置按钮(关联 PR-6 libraryExport helper)
  // 简化流程:先无凭据导出(安全),如库有凭据再询问是否含凭据重新导出
  elExportConfig?.addEventListener('click', async () => {
    try {
      if (!selectedLibId) return
      const lib = libs0.find((l) => l.id === selectedLibId)
      if (!lib) return
      // 第一步:无凭据导出
      const result = await exportLibraryConfig({
        libId: lib.id,
        libRoot: lib.root,
        mode: 'noCredentials',
      })
      if (!result) {
        try { NotificationManager.show('announcement', t('lib.settings.exportConfig.cancelled') || '已取消', 2000) } catch {}
        return
      }
      try { NotificationManager.show('announcement', t('lib.settings.exportConfig.success').replace('{path}', result.path), 3000) } catch {}
      // 第二步:探测凭据,询问是否含凭据重导
      const hasCreds = await hasLibraryCredentials(lib.root)
      if (!hasCreds) return
      const includeCreds = await confirmDialog(
        t('lib.settings.exportConfig.confirmCreds') ||
          '将包含图床/S3 凭据与加密密钥等敏感数据。请妥善保管，不要分享给他人。是否含凭据重导？',
        t('lib.settings.exportConfig.title') || '导出库配置',
      )
      if (!includeCreds) return
      const result2 = await exportLibraryConfig({
        libId: lib.id,
        libRoot: lib.root,
        mode: 'withCredentials',
      })
      if (result2) {
        try { NotificationManager.show('announcement', t('lib.settings.exportConfig.success').replace('{path}', result2.path), 3000) } catch {}
      }
    } catch (e) {
      try { console.warn('[librarySettingsDialog] export config failed', e) } catch {}
    }
  })

  function getDraftLibraries(): Array<{ id: string; name: string; root: string }> {
    const byId = new Map(libs0.map(l => [l.id, l] as const))
    const out: Array<{ id: string; name: string; root: string }> = []
    for (const id of draftOrderIds) {
      const l = byId.get(id)
      if (!l) continue
      out.push({ id: l.id, name: l.name, root: l.root })
    }
    // 补齐：避免草稿顺序丢库
    for (const l of libs0) {
      if (out.find(x => x.id === l.id)) continue
      out.push({ id: l.id, name: l.name, root: l.root })
    }
    return out
  }

  function renderList(): void {
    try {
      elList.innerHTML = ''
      const libs = getDraftLibraries()
      if (!libs || libs.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'pmm-empty'
        empty.textContent = t('lib.settings.empty') || '暂无库'
        elList.appendChild(empty)
        return
      }

      for (let i = 0; i < libs.length; i++) {
        const lib = libs[i]
        const row = document.createElement('div')
        row.className = 'lib-settings-row' + (lib.id === activeId ? ' active' : '') + (lib.id === selectedLibId ? ' selected' : '')

        const left = document.createElement('div')
        left.className = 'lib-settings-left'
        left.addEventListener('click', () => { void selectLibraryForEditing(lib.id) })

        const nameText = document.createElement('div')
        nameText.className = 'lib-settings-name-text'
        nameText.textContent = lib.name || lib.id

        const pathText = document.createElement('div')
        pathText.className = 'lib-settings-path'
        pathText.textContent = formatRootForDisplay(lib.root)
        pathText.title = lib.root

        left.appendChild(nameText)
        left.appendChild(pathText)

        const right = document.createElement('div')
        right.className = 'lib-settings-right'

        const btnRename = document.createElement('button')
        btnRename.type = 'button'
        btnRename.className = 'lib-settings-order-btn'
        btnRename.textContent = t('lib.settings.rename') || '重命名'
        btnRename.addEventListener('click', async (ev) => {
          try {
            ev.preventDefault()
            ev.stopPropagation()
            const oldName = String(lib.name || '').trim()
            const nextName = await openRenameDialog(oldName, '')
            if (!nextName || nextName === oldName) return
            await renameLibrary(lib.id, nextName)
            const idx = libs0.findIndex(x => x.id === lib.id)
            if (idx >= 0) libs0[idx] = { ...libs0[idx], name: nextName }
            if (opts.onRefreshUi) await opts.onRefreshUi({ rebuildTree: false })
            syncSelectedUiFromDraft()
            renderList()
            showNotice(t('lib.settings.renamed') || '已重命名')
          } catch {}
        })

        const btnRemove = document.createElement('button')
        btnRemove.type = 'button'
        btnRemove.className = 'lib-settings-order-btn danger'
        btnRemove.textContent = t('lib.settings.remove') || '删除'
        btnRemove.addEventListener('click', async (ev) => {
          try {
            ev.preventDefault()
            ev.stopPropagation()
            const name = String(lib.name || lib.id || '').trim() || lib.id
            const msg = t('lib.settings.remove.confirm', { name }) || `确认删除库“${name}”？此操作只会从列表移除，不会删除磁盘文件。`
            const ok = await confirmDialog(msg, t('lib.settings.remove') || '删除')
            if (!ok) return

            await removeLibrary(lib.id)

            libs0 = libs0.filter(x => x.id !== lib.id)
            draftOrderIds = draftOrderIds.filter(x => x !== lib.id)
            draftSidebarVisible.delete(lib.id)
            dirtyWebdav.delete(lib.id)
            draftWebdav.delete(lib.id)
            dirtyTemplates.delete(lib.id)
            draftTemplates.delete(lib.id)
            dirtyMetadataLabels.delete(lib.id)
            draftMetadataLabels.delete(lib.id)

            activeId = await getActiveLibraryId()
            if (selectedLibId === lib.id) selectedLibId = activeId || libs0[0]?.id || null
            if (selectedLibId) await ensureWebdavDraftLoaded(selectedLibId)
            if (selectedLibId) ensureMetadataLabelsDraftLoaded(selectedLibId)

            if (opts.onRefreshUi) await opts.onRefreshUi({ rebuildTree: true })
            syncSelectedUiFromDraft()
            renderList()
            showNotice(t('lib.settings.removed') || '已删除')
          } catch {}
        })

        const cbWrap = document.createElement('label')
        cbWrap.className = 'lib-settings-cb'
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.checked = draftSidebarVisible.get(lib.id) !== false
        cb.addEventListener('change', () => {
          try {
            draftSidebarVisible.set(lib.id, !!cb.checked)
          } catch {}
        })
        const cbText = document.createElement('span')
        cbText.textContent = t('lib.settings.sidebar.short') || '显示'
        cbWrap.appendChild(cb)
        cbWrap.appendChild(cbText)

        const btnUp = document.createElement('button')
        btnUp.type = 'button'
        btnUp.className = 'lib-settings-order-btn'
        btnUp.textContent = '↑'
        btnUp.disabled = i === 0
        btnUp.title = t('lib.settings.order.up') || '上移'
        btnUp.addEventListener('click', () => {
          try {
            if (i <= 0) return
            const ids = getDraftLibraries().map(x => x.id)
            ;[ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]
            draftOrderIds = ids
            renderList()
          } catch {}
        })

        const btnDown = document.createElement('button')
        btnDown.type = 'button'
        btnDown.className = 'lib-settings-order-btn'
        btnDown.textContent = '↓'
        btnDown.disabled = i === libs.length - 1
        btnDown.title = t('lib.settings.order.down') || '下移'
        btnDown.addEventListener('click', () => {
          try {
            if (i >= libs.length - 1) return
            const ids = getDraftLibraries().map(x => x.id)
            ;[ids[i + 1], ids[i]] = [ids[i], ids[i + 1]]
            draftOrderIds = ids
            renderList()
          } catch {}
        })

        right.appendChild(cbWrap)
        right.appendChild(btnRename)
        right.appendChild(btnRemove)
        right.appendChild(btnUp)
        right.appendChild(btnDown)

        row.appendChild(left)
        row.appendChild(right)
        elList.appendChild(row)
      }
    } catch {}
  }
  renderList()

  function renderTemplatesList(): void {
    try {
      elTemplatesList.innerHTML = ''
      if (!selectedLibId) {
        const empty = document.createElement('div')
        empty.className = 'pmm-empty'
        empty.textContent = '请先选择一个库'
        elTemplatesList.appendChild(empty)
        return
      }
      const configs = draftTemplates.get(selectedLibId) || []
      if (configs.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'pmm-empty'
        empty.textContent = '暂无绑定，点击下方按钮添加'
        elTemplatesList.appendChild(empty)
        return
      }

      const cached = scanCache.get(selectedLibId)
      if (!cached) {
        // 异步加载库目录扫描结果
        const loading = document.createElement('div')
        loading.className = 'pmm-empty'
        loading.textContent = '正在加载目录列表…'
        elTemplatesList.appendChild(loading)

        const lib = libs0.find(x => x.id === selectedLibId)
        if (lib?.root) {
          scanLibraryForFoldersAndTemplates(lib.root)
            .then((result) => {
              scanCache.set(selectedLibId!, result)
              renderTemplatesList()
            })
            .catch(() => {
              loading.textContent = '加载目录列表失败，请手动输入'
            })
        }
        return
      }

      const { folders, templates } = cached

      const mkSearchableSelect = (
        options: string[],
        value: string,
        placeholder: string,
        onChange: (v: string) => void,
      ) => {
        const wrap = document.createElement('div')
        wrap.style.display = 'flex'
        wrap.style.flexDirection = 'column'
        wrap.style.gap = '4px'
        wrap.style.flex = '1'
        wrap.style.minWidth = '0'
        wrap.style.position = 'relative'

        const input = document.createElement('input')
        input.type = 'text'
        input.placeholder = placeholder
        input.value = value
        input.className = 'lib-settings-select'
        input.style.width = '100%'
        input.style.boxSizing = 'border-box'

        const dropdown = document.createElement('div')
        dropdown.className = 'searchable-dropdown'
        dropdown.style.display = 'none'

        const searchBox = document.createElement('input')
        searchBox.type = 'text'
        searchBox.placeholder = '搜索…'
        searchBox.className = 'searchable-dropdown-search'

        const list = document.createElement('div')
        list.className = 'searchable-dropdown-list'

        let filtered = options
        let activeIndex = -1

        function renderOptions() {
          list.innerHTML = ''
          if (filtered.length === 0) {
            const empty = document.createElement('div')
            empty.className = 'searchable-dropdown-empty'
            empty.textContent = '无匹配项'
            list.appendChild(empty)
            return
          }
          for (let i = 0; i < filtered.length; i++) {
            const opt = filtered[i]
            if (!opt) continue
            const item = document.createElement('div')
            item.className = 'searchable-dropdown-item'
            item.textContent = opt
            if (i === activeIndex) item.classList.add('active')
            item.addEventListener('mouseenter', () => {
              activeIndex = i
              renderOptions()
            })
            item.addEventListener('mousedown', (e) => {
              e.preventDefault()
              selectOption(opt)
            })
            list.appendChild(item)
          }
        }

        function selectOption(opt: string) {
          input.value = opt
          onChange(opt)
          dropdown.style.display = 'none'
          if (selectedLibId) dirtyTemplates.add(selectedLibId)
        }

        function showDropdown() {
          dropdown.style.display = 'block'
          searchBox.value = ''
          filtered = [...options]
          activeIndex = filtered.indexOf(input.value)
          if (activeIndex < 0) activeIndex = 0
          renderOptions()
          searchBox.focus()
        }

        function hideDropdown() {
          dropdown.style.display = 'none'
        }

        input.addEventListener('focus', showDropdown)
        input.addEventListener('input', () => {
          try {
            onChange(input.value)
            if (selectedLibId) dirtyTemplates.add(selectedLibId)
          } catch {}
          showDropdown()
        })

        input.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            showDropdown()
            activeIndex = Math.min(activeIndex + 1, filtered.length - 1)
            renderOptions()
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            showDropdown()
            activeIndex = Math.max(activeIndex - 1, 0)
            renderOptions()
          } else if (e.key === 'Enter') {
            if (dropdown.style.display === 'block' && activeIndex >= 0 && activeIndex < filtered.length) {
              selectOption(filtered[activeIndex])
            }
          } else if (e.key === 'Escape') {
            hideDropdown()
          }
        })

        searchBox.addEventListener('input', () => {
          const q = searchBox.value.toLowerCase()
          filtered = options.filter((o) => o.toLowerCase().includes(q))
          activeIndex = 0
          renderOptions()
        })

        searchBox.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            activeIndex = Math.min(activeIndex + 1, filtered.length - 1)
            renderOptions()
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            activeIndex = Math.max(activeIndex - 1, 0)
            renderOptions()
          } else if (e.key === 'Enter') {
            if (activeIndex >= 0 && activeIndex < filtered.length) {
              selectOption(filtered[activeIndex])
            }
          } else if (e.key === 'Escape') {
            hideDropdown()
            input.focus()
          }
        })

        // 点击外部关闭
        const onDocClick = (e: MouseEvent) => {
          if (!wrap.contains(e.target as Node)) {
            hideDropdown()
          }
        }
        document.addEventListener('click', onDocClick)

        dropdown.appendChild(searchBox)
        dropdown.appendChild(list)
        wrap.appendChild(input)
        wrap.appendChild(dropdown)
        return wrap
      }

      for (let i = 0; i < configs.length; i++) {
        const cfg = configs[i]
        const row = document.createElement('div')
        row.className = 'lib-settings-template-row'

        const folderSelect = mkSearchableSelect(
          folders,
          cfg.folderPath,
          '选择文件夹…',
          (v) => { cfg.folderPath = v },
        )

        const templateSelect = mkSearchableSelect(
          templates,
          cfg.templatePath,
          '选择模板文件…',
          (v) => { cfg.templatePath = v },
        )

        const btnRemove = document.createElement('button')
        btnRemove.type = 'button'
        btnRemove.className = 'lib-settings-order-btn danger'
        btnRemove.textContent = '删除'
        btnRemove.addEventListener('click', () => {
          try {
            const next = (draftTemplates.get(selectedLibId!) || []).filter((_, idx) => idx !== i)
            draftTemplates.set(selectedLibId!, next)
            dirtyTemplates.add(selectedLibId!)
            renderTemplatesList()
          } catch {}
        })

        row.appendChild(folderSelect)
        row.appendChild(templateSelect)
        row.appendChild(btnRemove)
        elTemplatesList.appendChild(row)
      }
    } catch {}
  }

  overlay.querySelector('#lib-settings-templates-add')?.addEventListener('click', () => {
    try {
      if (!selectedLibId) return
      const next = [...(draftTemplates.get(selectedLibId) || []), { folderPath: '', templatePath: '' }]
      draftTemplates.set(selectedLibId, next)
      dirtyTemplates.add(selectedLibId)
      renderTemplatesList()
    } catch {}
  })

  overlay.querySelector('#lib-settings-add')?.addEventListener('click', async () => {
    try {
      const root = await pickLibraryRoot()
      if (!root) return
      const lib = await upsertLibrary({ root })
      const idx = libs0.findIndex(x => x.id === lib.id)
      if (idx >= 0) libs0[idx] = { ...libs0[idx], ...lib }
      else libs0 = [...libs0, lib]

      if (!draftOrderIds.includes(lib.id)) draftOrderIds = [...draftOrderIds, lib.id]
      if (!draftSidebarVisible.has(lib.id)) draftSidebarVisible.set(lib.id, true)
      if (!draftMetadataLabels.has(lib.id)) draftMetadataLabels.set(lib.id, {})

      activeId = await getActiveLibraryId()
      selectedLibId = lib.id
      await ensureWebdavDraftLoaded(lib.id)
      ensureMetadataLabelsDraftLoaded(lib.id)

      // upsertLibrary 已把新库置为激活；这里补完整切库流程（关闭旧库文件、
      // 按新库自身配置打开现场），否则旧库文件会一直挂着
      if (opts.onActivateLibrary) await opts.onActivateLibrary(lib.id)

      if (opts.onRefreshUi) await opts.onRefreshUi({ rebuildTree: true })
      syncSelectedUiFromDraft()
      renderList()
      showNotice(t('lib.settings.added') || '已新增')
    } catch (e) {
      console.warn('[库设置] 新增库失败', e)
      showNotice('新增失败：请查看控制台日志')
    }
  })

  overlay.querySelector('#lib-settings-open-webdav')?.addEventListener('click', async () => {
    try {
      close()
      const { openWebdavSyncDialog } = await import('../extensions/webdavSync')
      await openWebdavSyncDialog()
    } catch {}
  })

  overlay.querySelector('#lib-settings-save')?.addEventListener('click', async () => {
    try {
      const vis: Record<string, boolean> = {}
      for (const [k, v] of draftSidebarVisible.entries()) vis[k] = !!v
      if (selectedLibId) {
        draftMetadataLabels.set(selectedLibId, parseMetadataLabelMapText(elMetadataLabels.value))
        dirtyMetadataLabels.add(selectedLibId)
      }
      const metadataLabelsById: Record<string, MetadataLabelMap> = {}
      for (const libId of dirtyMetadataLabels) metadataLabelsById[libId] = normalizeMetadataLabelMap(draftMetadataLabels.get(libId))
      await applyLibrariesSettings({ orderIds: draftOrderIds, sidebarVisibleById: vis, metadataLabelsById })

      // 保存库切换位置设置并立即更新 UI
      const newSwitcherPos = (elSwitcherPos?.value || draftSwitcherPos) as LibSwitcherPosition
      if (newSwitcherPos !== draftSwitcherPos) {
        await setLibSwitcherPosition(newSwitcherPos)
        // UI 刷新交给外部回调（避免这里到处写 DOM 特殊情况）
      }

      // WebDAV：按"用户真的改过"的库落盘
      for (const libId of dirtyWebdav) {
        const draft = draftWebdav.get(libId)
        if (!draft) continue
        const next: any = { enabled: !!draft.enabled }
        const rawInput = String(draft.rootPathInput || '').trim()
        if (rawInput.length === 0) {
          // 显式清空：移除自定义 rootPath，让读取端回退到默认策略
          next.rootPath = ''
        } else {
          next.rootPath = normalizeRootPathInput(rawInput)
        }
        const { setWebdavSyncConfigForLibrary } = await import('../extensions/webdavSync')
        await setWebdavSyncConfigForLibrary(libId, next)
      }

      // 文件夹模板：按 dirty 落盘到库根目录（独立 try-catch，避免影响其他设置保存）
      let templateSaveError = ''
      for (const libId of dirtyTemplates) {
        const lib = libs0.find(x => x.id === libId)
        if (!lib?.root) continue
        const configs = draftTemplates.get(libId) || []
        try {
          await saveFolderTemplates(lib.root, configs)
        } catch (e: any) {
          console.warn(`[库设置] 保存库“${lib.name || libId}”的模板配置失败:`, e)
          templateSaveError = String(e?.message || e)
        }
      }

      if (opts.onRefreshUi) await opts.onRefreshUi({ rebuildTree: false })

      if (templateSaveError) {
        // 使用 alert 弹窗显示完整错误，阻塞等待用户确认
        alert((t('common.saved') || '其他设置已保存') + '，但模板配置保存失败：\n\n' + templateSaveError + '\n\n请检查库目录权限或路径是否正确。')
        showNotice(t('common.saved') || '已保存')
        // 不关闭对话框，方便用户修改后重试
      } else {
        showNotice(t('common.saved') || '已保存')
        close()
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.warn('[库设置] 保存失败', e)
      alert((t('common.saveFailed') || '保存失败') + '：\n\n' + msg)
    }
  })
}
