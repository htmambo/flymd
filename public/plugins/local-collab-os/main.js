// 协同编辑插件
// 说明：
// - 功能与本地闭源协同插件保持一致：整篇同步 + 行/段落级锁 + 协同状态面板
// - 不内置任何服务器地址、房间号或口令：三项都由用户在连接面板中填写
// - 口令不放进 WebSocket URL（会进反代访问日志与浏览器历史），
//   连接建立后用首帧 auth 消息提交，服务器返回 auth_ok 才算认证成功

const CFG_KEY = 'local-collab-os.config'

const DEFAULT_CFG = {
  serverUrl: '',
  roomCode: '',
  password: '',
  displayName: '',
  syncIntervalMs: 1000,
  boundDocId: '',
  boundDocTitle: '',
  // 以下三个字段是旧版本为“官方/自定义双模式”保留的别名，现在只用于迁移读取
  serverMode: 'custom',
  customServerUrl: '',
  customRoomCode: '',
  customPassword: ''
}

// 旧版本会把内置的官方预设写进 serverUrl/roomCode/password。
// 现在这些预设已删除：一律回落到用户自己填写的 custom* 字段，没有就留空，
// 让用户重新填写，绝不静默连到任何内置服务器。
function normalizeCfg(raw) {
  const cfg = { ...DEFAULT_CFG, ...(raw || {}) }
  if (cfg.serverMode !== 'custom') {
    cfg.serverMode = 'custom'
    cfg.serverUrl = String(cfg.customServerUrl || '').trim()
    cfg.roomCode = String(cfg.customRoomCode || '').trim()
    cfg.password = String(cfg.customPassword || '').trim()
  }
  return cfg
}

let __COLLAB_CTX__ = null
let __COLLAB_WS__ = null
let __COLLAB_TIMER__ = null
let __COLLAB_LAST__ = ''
let __COLLAB_APPLYING_REMOTE__ = false
let __COLLAB_STATUS_ID__ = null
let __COLLAB_BOUND_DOC_ID__ = ''
let __COLLAB_BOUND_DOC_TITLE__ = ''
let __COLLAB_DOC_ACTIVE__ = false
let __COLLAB_CFG__ = null
let __COLLAB_PANEL_EL__ = null
let __COLLAB_PANEL_VISIBLE__ = false
let __COLLAB_LOCKS__ = Object.create(null)
let __COLLAB_MY_LOCKS__ = new Set()
let __COLLAB_CURRENT_BLOCK_ID__ = ''
let __COLLAB_MY_NAME__ = ''
let __COLLAB_MY_COLOR__ = ''
let __COLLAB_LOCK_PANEL_EL__ = null
let __COLLAB_PEERS__ = []
let __COLLAB_LOCK_IDLE_TIMER__ = null
const LOCK_IDLE_TIMEOUT_MS = 2000
const REMOTE_APPLY_QUIET_MS = 800
let __COLLAB_LAST_TYPED_AT__ = 0
let __COLLAB_EDITOR_PREV_CARET_COLOR__ = ''
let __COLLAB_LOCAL_CARET_EL__ = null
let __COLLAB_LOCAL_CARET_CHAR_WIDTH__ = 0
let __COLLAB_LOCAL_CARET_LINE_HEIGHT__ = 0

function getEditorElement() {
  try {
    return document.getElementById('editor')
  } catch {
    return null
  }
}

function applyEditorCaretColor(enabled) {
  const el = getEditorElement()
  if (!el) return
  if (enabled) {
    try {
      if (!__COLLAB_EDITOR_PREV_CARET_COLOR__) {
        __COLLAB_EDITOR_PREV_CARET_COLOR__ = el.style.caretColor || ''
      }
    } catch {}
    try {
      // 协同模式下仍保留本地原生光标，作为兜底
      el.style.caretColor = __COLLAB_MY_COLOR__ || el.style.caretColor || ''
    } catch {}
  } else {
    try {
      el.style.caretColor = __COLLAB_EDITOR_PREV_CARET_COLOR__ || ''
    } catch {}
  }
}

function collabUpdateLocalCaretVisual() {
  const editorEl = getEditorElement()
  if (!editorEl || typeof editorEl.selectionStart !== 'number') {
    hideLocalCaret()
    return
  }
  if (!isConnected() || !__COLLAB_CFG__ || !__COLLAB_DOC_ACTIVE__) {
    hideLocalCaret()
    return
  }
  try {
    const cs = window.getComputedStyle(editorEl)
    if (cs.display === 'none' || cs.visibility === 'hidden') {
      hideLocalCaret()
      return
    }
  } catch {
    // 忽略样式计算失败
  }

  ensureLocalCaretMetrics(editorEl)
  if (!__COLLAB_LOCAL_CARET_LINE_HEIGHT__) {
    hideLocalCaret()
    return
  }

  let text = ''
  try {
    text = String(editorEl.value || '')
  } catch {
    hideLocalCaret()
    return
  }
  let pos = editorEl.selectionStart >>> 0
  if (pos < 0) pos = 0
  if (pos > text.length) pos = text.length

  // 计算当前所在行号（从 0 开始）
  let line = 0
  for (let i = 0; i < pos; i++) {
    if (text.charCodeAt(i) === 10) line++
  }

  let rect
  let padLeft = 0
  let padRight = 0
  let padTop = 0
  try {
    rect = editorEl.getBoundingClientRect()
    const cs = window.getComputedStyle(editorEl)
    padLeft = parseFloat(cs.paddingLeft) || 0
    padRight = parseFloat(cs.paddingRight) || 0
    padTop = parseFloat(cs.paddingTop) || 0
  } catch {
    hideLocalCaret()
    return
  }

  const scrollY = window.scrollY || window.pageYOffset || 0
  const scrollX = window.scrollX || window.pageXOffset || 0
  const lineH = __COLLAB_LOCAL_CARET_LINE_HEIGHT__
  const top =
    rect.top +
    scrollY +
    padTop +
    line * lineH -
    editorEl.scrollTop

  const left = rect.left + scrollX + padLeft
  let width = rect.width - padLeft - padRight
  if (!(width > 0)) width = editorEl.clientWidth || 16

  const caretEl = ensureLocalCaretEl()
  if (!caretEl) return
  try {
    // 使用整行高度，与文字同高，弱透明作为“当前行”提示
    const stripeH = lineH
    const stripeTop = top
    caretEl.style.height = stripeH + 'px'
    caretEl.style.left = left + 'px'
    caretEl.style.top = stripeTop + 'px'
    caretEl.style.width = width + 'px'
    const base = __COLLAB_MY_COLOR__ || '#ff1744'
    caretEl.style.background = collabColorWithAlpha(base, 0.05)
    caretEl.style.display = 'block'
  } catch {}
}

function ensureLocalCaretEl() {
  const doc = (typeof document !== 'undefined' && document) || null
  if (!doc) return null
  if (__COLLAB_LOCAL_CARET_EL__) return __COLLAB_LOCAL_CARET_EL__
  const el = doc.createElement('div')
  el.id = 'local-collab-caret'
  el.style.position = 'absolute'
  el.style.pointerEvents = 'none'
  el.style.zIndex = '1200'
  el.style.width = '2px'
  el.style.borderRadius = '0'
  el.style.background = collabColorWithAlpha(__COLLAB_MY_COLOR__ || '#ff1744', 0.05)
  el.style.display = 'none'
  el.style.boxShadow = '0 0 0 0 rgba(0,0,0,0)'
  el.style.animation = 'none'
  doc.body.appendChild(el)
  __COLLAB_LOCAL_CARET_EL__ = el
  return el
}

function hideLocalCaret() {
  const el = __COLLAB_LOCAL_CARET_EL__
  if (!el) return
  try {
    el.style.display = 'none'
  } catch {}
}

function ensureLocalCaretMetrics(editorEl) {
  if (!editorEl) return
  try {
      const cs = window.getComputedStyle(editorEl)
      if (!__COLLAB_LOCAL_CARET_CHAR_WIDTH__ || !__COLLAB_LOCAL_CARET_LINE_HEIGHT__) {
      const doc = editorEl.ownerDocument || document
      const span = doc.createElement('span')
      span.textContent = 'Ｍ'
      span.style.position = 'absolute'
      span.style.visibility = 'hidden'
      span.style.whiteSpace = 'pre'
      span.style.fontFamily = cs.fontFamily
      span.style.fontSize = cs.fontSize
      doc.body.appendChild(span)
      const rect = span.getBoundingClientRect()
      __COLLAB_LOCAL_CARET_CHAR_WIDTH__ = rect.width || 8
      const lh = parseFloat(cs.lineHeight)
      __COLLAB_LOCAL_CARET_LINE_HEIGHT__ = lh || rect.height || 18
      doc.body.removeChild(span)
    }
  } catch {}
}
// 协同服务器推送的昵称/颜色是不可信输入：状态面板用 innerHTML 渲染，必须转义。
// 否则恶意（或被劫持的）协同服务器可推送 <img onerror=...> 昵称，在主窗口执行任意 JS——
// 插件与宿主同 realm 运行，等同获得本机文件读写与网络权限。
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// 颜色只允许安全的 CSS 颜色写法，避免通过 style 属性注入 url() / expression 之类。
const SAFE_CSS_COLOR_RE =
  /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(,\s*[\d.]+\s*)?\)|hsla?\(\s*[\d.]+\s*,\s*[\d.]+%\s*,\s*[\d.]+%\s*(,\s*[\d.]+\s*)?\))$/
function sanitizeCssColor(color, fallback) {
  const c = String(color == null ? '' : color).trim()
  return SAFE_CSS_COLOR_RE.test(c) ? c : fallback || '#999'
}

function colorFromName(name) {
  // 使用更高对比度的调色板，提升可见度（尤其是浅色背景下）
  const palette = ['#ff1744', '#d500f9', '#651fff', '#2962ff', '#00c853', '#ffd600', '#ff9100', '#00bfa5']
  const s = String(name || 'user')
  let h = 0
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) >>> 0
  }
  return palette[h % palette.length]
}

function collabColorWithAlpha(color, alpha) {
  try {
    const c = String(color || '').trim()
    if (!c || c[0] !== '#' || (c.length !== 7 && c.length !== 4)) return c
    let r, g, b
    if (c.length === 7) {
      r = parseInt(c.slice(1, 3), 16)
      g = parseInt(c.slice(3, 5), 16)
      b = parseInt(c.slice(5, 7), 16)
    } else {
      r = parseInt(c[1] + c[1], 16)
      g = parseInt(c[2] + c[2], 16)
      b = parseInt(c[3] + c[3], 16)
    }
    const a = Math.max(0, Math.min(1, Number(alpha) || 0))
    return `rgba(${r},${g},${b},${a})`
  } catch {
    return String(color || '')
  }
}

function getBlockInfo(content, pos) {
  const text = String(content || '')
  const len = text.length
  const p = Math.max(0, Math.min(len, pos >>> 0))
  let start = 0
  let blockIndex = 0
  const hasDouble = text.indexOf('\n\n') !== -1
  if (hasDouble) {
    for (let i = 0; i < len && i < p; i++) {
      const ch = text[i]
      const next = text[i + 1]
      if (ch === '\n' && next === '\n') {
        blockIndex++
        start = i + 2
        i++
      }
    }
  } else {
    for (let i = 0; i < len && i < p; i++) {
      const ch = text[i]
      if (ch === '\n') {
        blockIndex++
        start = i + 1
      }
    }
  }
  let end
  if (hasDouble) {
    end = text.indexOf('\n\n', start)
  } else {
    end = text.indexOf('\n', start)
  }
  if (end === -1) end = len
  const blockText = text.slice(start, end)
  const firstLine = blockText.split(/\r?\n/)[0] || ''
  const labelBase = firstLine.trim() || blockText.trim().slice(0, 30) || `第${blockIndex + 1}段`
  const id = 'b_' + String(blockIndex >>> 0)
  return { id, label: labelBase.slice(0, 32), start, end }
}

function getBlockRangeByIndex(content, blockIndex) {
  const text = String(content || '')
  const len = text.length
  if (!len) return { start: 0, end: 0 }
  const idx = blockIndex >>> 0
  const hasDouble = text.indexOf('\n\n') !== -1
  let start = 0
  let current = 0
  while (current < idx && start <= len) {
    let endInner
    if (hasDouble) {
      const i2 = text.indexOf('\n\n', start)
      endInner = i2 === -1 ? len : i2
    } else {
      const i2 = text.indexOf('\n', start)
      endInner = i2 === -1 ? len : i2
    }
    start = endInner >= len ? len : endInner + (hasDouble ? 2 : 1)
    current++
  }
  if (start > len) return { start: len, end: len }
  let end
  if (hasDouble) {
    const idx2 = text.indexOf('\n\n', start)
    end = idx2 === -1 ? len : idx2
  } else {
    const idx2 = text.indexOf('\n', start)
    end = idx2 === -1 ? len : idx2
  }
  if (end < start) end = start
  return { start, end }
}

function ensureLockPanel() {
  if (__COLLAB_LOCK_PANEL_EL__) return __COLLAB_LOCK_PANEL_EL__
  const doc = (typeof document !== 'undefined' && document) || null
  if (!doc) return null
  const el = doc.createElement('div')
  el.id = 'local-collab-lock-panel'
  el.style.position = 'fixed'
  el.style.right = '12px'
  el.style.bottom = '64px'
  el.style.zIndex = '1000'
  el.style.minWidth = '150px'
  el.style.maxWidth = '220px'
  el.style.maxHeight = '140px'
  el.style.overflow = 'hidden'
  el.style.borderRadius = '6px'
  el.style.background = 'rgba(20,20,20,0.92)'
  el.style.border = '1px solid rgba(120,120,120,0.6)'
  el.style.fontSize = '12px'
  el.style.color = '#eee'
  el.style.padding = '6px 8px 4px 8px'
  el.style.boxShadow = '0 8px 24px rgba(0,0,0,0.45)'
  el.style.display = 'none'
  doc.body.appendChild(el)
  __COLLAB_LOCK_PANEL_EL__ = el
  return el
}

function renderLockPanel() {
  const panel = ensureLockPanel()
  if (!panel) return
  const byName = new Map()
  for (const id in __COLLAB_LOCKS__) {
    if (!Object.prototype.hasOwnProperty.call(__COLLAB_LOCKS__, id)) continue
    const info = __COLLAB_LOCKS__[id]
    if (!info || !info.name) continue
    const item = { id, name: info.name, color: info.color || '#999', label: info.label || '' }
    const existing = byName.get(info.name)
    if (!existing || id === __COLLAB_CURRENT_BLOCK_ID__) {
      byName.set(info.name, item)
    }
  }
  const entries = Array.from(byName.values())
  panel.style.display = 'block'
  const peerNames = Array.from(new Set(__COLLAB_PEERS__.map((n) => String(n || '').trim()).filter(Boolean)))
  const peersCount = peerNames.length || 1
  const peersTitle = peerNames.length ? peerNames.join('、') : (__COLLAB_MY_NAME__ || '')
  panel.title = peersTitle || '协同状态'

  if (!entries.length) {
    const base = '<div style="font-size:12px;opacity:0.9;white-space:nowrap;">协同状态：空闲</div>'
    const namesLine =
      peerNames.length > 0
        ? `<div style="margin-top:2px;font-size:11px;opacity:0.85;white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis;">在线：${peerNames.map(escapeHtml).join('、')}</div>`
        : ''
    const countLine =
      `<div style="margin-top:3px;border-top:1px solid rgba(255,255,255,0.12);padding-top:2px;font-size:11px;opacity:0.8;">协同人数：${peersCount}</div>`
    panel.innerHTML = base + namesLine + countLine
    return
  }

  let html = '<div style="margin-bottom:2px;opacity:0.9;">协同状态：</div>'
  for (const it of entries) {
    const active = it.id === __COLLAB_CURRENT_BLOCK_ID__
    const dot = `<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${sanitizeCssColor(it.color)};margin-right:6px;"></span>`
    const meMark = it.name === __COLLAB_MY_NAME__ ? '（我）' : ''
    const text = `${escapeHtml(it.name)}${meMark} 正在编辑，请稍后`
    html += `<div style="display:flex;align-items:center;margin:1px 0;padding:1px 0;${active ? 'font-weight:600;' : ''}">${dot}<div style="flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${text}</div></div>`
  }
  html += `<div style="margin-top:3px;border-top:1px solid rgba(255,255,255,0.12);padding-top:2px;font-size:11px;opacity:0.8;">协同人数：${peersCount}</div>`
  panel.innerHTML = html
}

function clearLockPanel() {
  __COLLAB_LOCKS__ = Object.create(null)
  __COLLAB_MY_LOCKS__.clear()
  __COLLAB_CURRENT_BLOCK_ID__ = ''
  __COLLAB_PEERS__ = []
  if (__COLLAB_LOCK_IDLE_TIMER__) {
    clearTimeout(__COLLAB_LOCK_IDLE_TIMER__)
    __COLLAB_LOCK_IDLE_TIMER__ = null
  }
  const panel = __COLLAB_LOCK_PANEL_EL__
  if (panel) {
    panel.style.display = 'none'
    panel.innerHTML = ''
    panel.title = ''
  }
}

function scheduleLockAutoRelease(blockId, context) {
  if (__COLLAB_LOCK_IDLE_TIMER__) {
    clearTimeout(__COLLAB_LOCK_IDLE_TIMER__)
    __COLLAB_LOCK_IDLE_TIMER__ = null
  }
  __COLLAB_LOCK_IDLE_TIMER__ = setTimeout(() => {
    try {
      if (!isConnected() || !__COLLAB_CFG__ || !__COLLAB_DOC_ACTIVE__) return
      if (!__COLLAB_MY_LOCKS__ || __COLLAB_MY_LOCKS__.size === 0) return
      if (__COLLAB_WS__ && __COLLAB_WS__.readyState === WebSocket.OPEN) {
        for (const id of Array.from(__COLLAB_MY_LOCKS__)) {
          try {
            __COLLAB_WS__.send(JSON.stringify({ type: 'unlock', blockId: id }))
          } catch {}
        }
      }
      __COLLAB_MY_LOCKS__.clear()
      __COLLAB_CURRENT_BLOCK_ID__ = ''
    } catch {}
  }, LOCK_IDLE_TIMEOUT_MS)
}

function applyRemoteContent(context, content) {
  const editorEl = getEditorElement()
  let oldSelStart = null
  let oldSelEnd = null
  let oldContent = ''
  let oldBlockStart = -1
  let oldOffsetInBlock = 0
  const currentBlockId = __COLLAB_CURRENT_BLOCK_ID__ || ''

  if (editorEl) {
    try {
      oldSelStart = editorEl.selectionStart >>> 0
      oldSelEnd = editorEl.selectionEnd >>> 0
    } catch {}
  }

  try {
    oldContent = String(context.getEditorValue() || '')
  } catch {
    oldContent = ''
  }

  if (oldContent && typeof oldSelStart === 'number' && currentBlockId && currentBlockId.startsWith('b_')) {
    const idx = parseInt(currentBlockId.slice(2), 10)
    if (!Number.isNaN(idx) && idx >= 0) {
      const range = getBlockRangeByIndex(oldContent, idx)
      if (range && oldSelStart >= range.start && oldSelStart <= range.end) {
        oldBlockStart = range.start >>> 0
        oldOffsetInBlock = (oldSelStart >>> 0) - oldBlockStart
      }
    }
  }

  __COLLAB_APPLYING_REMOTE__ = true
  try {
    context.setEditorValue(content)
  } catch {
  } finally {
    __COLLAB_APPLYING_REMOTE__ = false
  }

  const ed = getEditorElement()
  if (!ed || typeof oldSelStart !== 'number' || typeof oldSelEnd !== 'number') return

  const textNow = String(ed.value || '')
  let s = oldSelStart >>> 0
  let e = oldSelEnd >>> 0

  if (currentBlockId && currentBlockId.startsWith('b_') && oldBlockStart >= 0) {
    const idxNow = parseInt(currentBlockId.slice(2), 10)
    if (!Number.isNaN(idxNow) && idxNow >= 0) {
      const rangeNow = getBlockRangeByIndex(textNow, idxNow)
      if (rangeNow) {
        const blockLen = Math.max(0, (rangeNow.end >>> 0) - (rangeNow.start >>> 0))
        const off = Math.max(0, Math.min(blockLen, oldOffsetInBlock >>> 0))
        s = (rangeNow.start >>> 0) + off
        e = s
      }
    }
  }

  const max = textNow.length
  if (s > max) s = max
  if (e > max) e = max
  if (s < 0) s = 0
  if (e < 0) e = 0
  try {
    ed.selectionStart = s
    ed.selectionEnd = e
  } catch {}
}

async function loadCfg(context) {
  try {
    const stored = await context.storage.get(CFG_KEY)
    return normalizeCfg(stored)
  } catch {
    return normalizeCfg(null)
  }
}

async function saveCfg(context, cfg) {
  try {
    await context.storage.set(CFG_KEY, cfg)
  } catch {}
}

function getDocMeta() {
  const doc = (typeof document !== 'undefined' && document) || null
  let fullPath = ''
  let display = ''
  if (doc) {
    try {
      const el = doc.getElementById('filename')
      if (el) {
        fullPath = String(el.getAttribute('title') || '').trim()
        const label = String(el.textContent || '').replace(/\s*\*\s*$/, '').trim()
        if (label && label !== '未命名') display = label
      }
    } catch {}
  }
  if (!display) display = fullPath ? fullPath.split(/[/\\]/).pop() || '未命名' : '未命名'
  const key = fullPath || display || 'untitled'
  return { id: key, title: display, path: fullPath }
}

  function showStatus(context, type, roomCode, message, docTitle) {
  const ui = context && context.ui
  const hasBubble = ui && typeof ui.showNotification === 'function' && typeof ui.hideNotification === 'function'
  let text = ''
  let level = 'ok'

  if (type === 'connecting') {
    text = '正在连接协同...'
    level = 'info'
  } else if (type === 'connected') {
    const docLabel = docTitle ? `（文档：${docTitle}）` : ''
    text = roomCode ? `已连接协同：${roomCode}${docLabel}` : `已连接协同${docLabel}`
    level = 'success'
  } else if (type === 'paused') {
    const docLabel = docTitle ? `（绑定文档：${docTitle}）` : ''
    text = roomCode ? `协同已暂停：当前非绑定文档${docLabel}` : '协同已暂停：当前非绑定文档'
    level = 'success'
  } else if (type === 'error') {
    text = message || '协同连接错误'
    level = 'error'
  } else {
    text = '协同未连接'
    level = 'info'
  }

  if (hasBubble) {
    try {
      if (__COLLAB_STATUS_ID__) {
        ui.hideNotification(__COLLAB_STATUS_ID__)
        __COLLAB_STATUS_ID__ = null
      }
    } catch {}
    try {
      __COLLAB_STATUS_ID__ = ui.showNotification(text, {
        type: level === 'error' ? 'error' : level === 'success' ? 'success' : 'info',
        duration: type === 'connecting' || type === 'connected' ? 0 : 2000
      })
    } catch {
      // 忽略气泡错误，退回到底部状态栏
    }
  }

    if (ui && typeof ui.notice === 'function') {
      try {
        ui.notice(text, level === 'error' ? 'err' : 'ok', type === 'connecting' || type === 'connected' ? 1600 : 2000)
      } catch {}
    }
  }

function isConnected() {
  return __COLLAB_WS__ && __COLLAB_WS__.readyState === WebSocket.OPEN
}

function stopCollab() {
  if (__COLLAB_TIMER__) {
    clearInterval(__COLLAB_TIMER__)
    __COLLAB_TIMER__ = null
  }
  if (__COLLAB_WS__) {
    try {
      __COLLAB_WS__.close()
    } catch {}
    __COLLAB_WS__ = null
  }
  if (__COLLAB_CTX__) {
    showStatus(__COLLAB_CTX__, 'idle')
  }
  clearLockPanel()
  hideLocalCaret()
  applyEditorCaretColor(false)
}

function startSyncLoop(context, cfg) {
  if (__COLLAB_TIMER__) clearInterval(__COLLAB_TIMER__)
  __COLLAB_TIMER__ = setInterval(() => {
    if (!isConnected()) return
    if (!__COLLAB_CTX__) return
    const meta = getDocMeta()
    const active = cfg.boundDocId && meta.id === cfg.boundDocId

    if (active && !__COLLAB_DOC_ACTIVE__) {
      __COLLAB_DOC_ACTIVE__ = true
      if (typeof __COLLAB_LAST__ === 'string' && __COLLAB_LAST__) {
        __COLLAB_APPLYING_REMOTE__ = true
        try {
          context.setEditorValue(__COLLAB_LAST__)
        } catch {}
        __COLLAB_APPLYING_REMOTE__ = false
      }
      showStatus(context, 'connected', cfg.roomCode, null, cfg.boundDocTitle)
      applyEditorCaretColor(true)
      try { collabUpdateLocalCaretVisual() } catch {}
    } else if (!active && __COLLAB_DOC_ACTIVE__) {
      __COLLAB_DOC_ACTIVE__ = false
      showStatus(context, 'paused', cfg.roomCode, null, cfg.boundDocTitle)
      applyEditorCaretColor(false)
      hideLocalCaret()
    }

    if (!active) return
    let current = ''
    try {
      current = String(__COLLAB_CTX__.getEditorValue() || '')
    } catch {
      return
    }
    if (__COLLAB_APPLYING_REMOTE__) return
    if (current === __COLLAB_LAST__) return
    __COLLAB_LAST__ = current
    try {
      __COLLAB_WS__.send(JSON.stringify({ type: 'update', content: current }))
    } catch {
      // 忽略发送失败，等待重连
    }
  }, cfg.syncIntervalMs || DEFAULT_CFG.syncIntervalMs)
}

async function startCollab(context, cfg) {
  stopCollab()

  const wsUrl = String(cfg.serverUrl || '').trim()
  const room = String(cfg.roomCode || '').trim()
  const pwd = String(cfg.password || '').trim()
  const name = String(cfg.displayName || '').trim()

  if (!wsUrl || !room || !pwd) {
    context.ui.notice('服务器地址、房间号和密码不能为空', 'err', 2200)
    return
  }

  // 口令不进 URL（会进反代访问日志与浏览器历史）：URL 只带 room 与 name，
  // password 在连接建立后用首帧 auth 消息提交。
  const url =
    wsUrl +
    '?room=' +
    encodeURIComponent(room) +
    '&name=' +
    encodeURIComponent(name || '')

  let ws
  try {
    ws = new WebSocket(url)
  } catch (e) {
    context.ui.notice('无法创建 WebSocket 连接', 'err', 2500)
    showStatus(context, 'error', null, '无法创建 WebSocket 连接')
    return
  }

  __COLLAB_WS__ = ws
  __COLLAB_CFG__ = cfg
  __COLLAB_MY_NAME__ = name || '匿名'
  __COLLAB_MY_COLOR__ = colorFromName(__COLLAB_MY_NAME__)
  applyEditorCaretColor(true)

  showStatus(context, 'connecting', room, null, cfg.boundDocTitle)

  // 必须收到 auth_ok 后才允许加入房间 / 启动同步，避免未认证就把文档内容发出去。
  let authenticated = false

  ws.onopen = () => {
    try {
      ws.send(JSON.stringify({ type: 'auth', room, password: pwd, name: name || '' }))
    } catch (e) {
      context.ui.notice('协同认证失败', 'err', 2500)
      showStatus(context, 'error', room, '协同认证失败', cfg.boundDocTitle)
    }
  }

  ws.onmessage = (ev) => {
    let msg
    try {
      msg = JSON.parse(String(ev.data || ''))
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'error') {
      const m = msg.message || msg.code || '协同服务器错误'
      context.ui.notice(String(m), 'err', 3000)
      showStatus(context, 'error', null, String(m), __COLLAB_BOUND_DOC_TITLE__)
      return
    }

    if (msg.type === 'auth_ok') {
      if (authenticated) return
      authenticated = true
      try {
        __COLLAB_LAST__ = String(context.getEditorValue() || '')
        ws.send(JSON.stringify({ type: 'join', content: __COLLAB_LAST__ }))
        startSyncLoop(context, cfg)
        context.ui.notice('协同连接成功', 'ok', 2000)
        __COLLAB_DOC_ACTIVE__ = true
        showStatus(context, 'connected', room, null, cfg.boundDocTitle)
        try { collabUpdateLocalCaretVisual() } catch {}
      } catch (e) {
        context.ui.notice('协同初始化失败', 'err', 2500)
        showStatus(context, 'error', room, '协同初始化失败', cfg.boundDocTitle)
      }
      return
    }

    // 认证完成前忽略一切房间消息（snapshot / update / locks_state / peers 等）。
    if (!authenticated) return

    if (msg.type === 'locks_state') {
      const next = Object.create(null)
      if (Array.isArray(msg.locks)) {
        for (const it of msg.locks) {
          if (!it || typeof it.blockId !== 'string') continue
          const id = String(it.blockId)
          next[id] = {
            name: typeof it.name === 'string' ? it.name : '',
            color: typeof it.color === 'string' ? it.color : '',
            label: typeof it.label === 'string' ? it.label : ''
          }
        }
      }
      __COLLAB_LOCKS__ = next
      renderLockPanel()
      return
    }

    if (msg.type === 'peers') {
      if (Array.isArray(msg.peers)) {
        __COLLAB_PEERS__ = msg.peers.map((x) => String(x || '')).filter(Boolean)
      } else {
        __COLLAB_PEERS__ = []
      }
      renderLockPanel()
      return
    }

    if (msg.type === 'lock_error') {
      const owner = msg.name || '其他协作者'
      const blockId = msg.blockId || ''
      if (blockId && __COLLAB_CURRENT_BLOCK_ID__ === blockId) {
        context.ui.notice(`该段已被 ${owner} 锁定协同编辑`, 'err', 2600)
      }
      return
    }

    if (msg.type === 'snapshot' || msg.type === 'update') {
      if (typeof msg.content !== 'string') return
      const cfgNow = __COLLAB_CFG__
      const meta = getDocMeta()
      const active = cfgNow && cfgNow.boundDocId && meta.id === cfgNow.boundDocId
      if (!active) return
      let current = ''
      try {
        current = String(context.getEditorValue() || '')
      } catch {}
      if (msg.type === 'snapshot') {
        if (current === msg.content) {
          __COLLAB_LAST__ = msg.content
          return
        }
        applyRemoteContent(context, msg.content)
        __COLLAB_LAST__ = msg.content
        return
      }
      // update：避免覆盖本地未同步编辑
      if (current === msg.content) {
        __COLLAB_LAST__ = msg.content
        return
      }
      if (current !== __COLLAB_LAST__) {
        // 本地已有新内容尚未同步，跳过这次远程更新
        return
      }
      const now = Date.now()
      if (__COLLAB_LAST_TYPED_AT__ && now - __COLLAB_LAST_TYPED_AT__ < REMOTE_APPLY_QUIET_MS) {
        // 本地刚刚有输入，暂缓应用远程更新以避免抢走光标
        return
      }
      applyRemoteContent(context, msg.content)
      __COLLAB_LAST__ = msg.content
      return
    }
  }

  ws.onerror = () => {
    context.ui.notice('协同连接异常', 'err', 2500)
    showStatus(context, 'error', null, '协同连接异常', __COLLAB_BOUND_DOC_TITLE__)
  }

  ws.onclose = () => {
    stopCollab()
    context.ui.notice('协同连接已关闭', 'ok', 2000)
    showStatus(context, 'idle')
  }
}

function ensurePanel(context) {
  if (__COLLAB_PANEL_EL__) return __COLLAB_PANEL_EL__
  const doc = (typeof document !== 'undefined' && document) || null
  if (!doc) return null
  const overlay = doc.createElement('div')
  overlay.id = 'local-collab-overlay-os'
  overlay.style.position = 'fixed'
  overlay.style.left = '0'
  overlay.style.top = '0'
  overlay.style.right = '0'
  overlay.style.bottom = '0'
  overlay.style.background = 'rgba(0,0,0,0.35)'
  overlay.style.display = 'flex'
  overlay.style.alignItems = 'center'
  overlay.style.justifyContent = 'center'
  overlay.style.zIndex = '999999'

  const panel = doc.createElement('div')
  panel.style.minWidth = '360px'
  panel.style.maxWidth = '420px'
  panel.style.background = '#1f1f1f'
  panel.style.borderRadius = '8px'
  panel.style.boxShadow = '0 12px 40px rgba(0,0,0,0.45)'
  panel.style.padding = '16px 18px 14px'
  panel.style.color = '#f5f5f5'
  panel.style.fontFamily = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  panel.style.fontSize = '13px'

  const title = doc.createElement('div')
  title.textContent = '协同编辑连接'
  title.style.fontSize = '15px'
  title.style.fontWeight = '600'
  title.style.marginBottom = '10px'

  const hint = doc.createElement('div')
  hint.textContent = '填写协同服务器地址、房间号和密码。'
  hint.style.opacity = '0.75'
  hint.style.marginBottom = '12px'

  const mkField = (labelText, id, type, placeholder) => {
    const wrap = doc.createElement('div')
    wrap.style.marginBottom = '8px'
    const label = doc.createElement('div')
    label.textContent = labelText
    label.style.marginBottom = '4px'
    label.style.opacity = '0.8'
    const input = doc.createElement('input')
    input.id = id
    input.type = type || 'text'
    if (placeholder) input.placeholder = placeholder
    input.style.width = '100%'
    input.style.boxSizing = 'border-box'
    input.style.borderRadius = '4px'
    input.style.border = '1px solid #3a3a3a'
    input.style.padding = '5px 8px'
    input.style.background = '#121212'
    input.style.color = '#f5f5f5'
    input.style.outline = 'none'
    input.addEventListener('focus', () => {
      input.style.borderColor = '#409eff'
    })
    input.addEventListener('blur', () => {
      input.style.borderColor = '#3a3a3a'
    })
    wrap.appendChild(label)
    wrap.appendChild(input)
    return { wrap, input }
  }

  const serverField = mkField(
    '协同服务器地址（必填）',
    'local-collab-server',
    'text',
    '例如：ws://127.0.0.1:3456/ws'
  )
  const roomField = mkField('协同房间号（协同号）', 'local-collab-room', 'text')
  const passField = mkField('协同密码', 'local-collab-pass', 'password')
  const nameField = mkField('显示名称（可选，用于协同中标识你）', 'local-collab-name', 'text')

  // 服务器地址、房间号、密码全部由用户填写，不再提供任何内置/官方服务器预设。
  const status = doc.createElement('div')
  status.id = 'local-collab-panel-status'
  status.style.marginTop = '2px'
  status.style.marginBottom = '6px'
  status.style.fontSize = '12px'
  status.style.opacity = '0.8'

  const btnRow = doc.createElement('div')
  btnRow.style.display = 'flex'
  btnRow.style.justifyContent = 'flex-end'
  btnRow.style.marginTop = '8px'
  btnRow.style.gap = '8px'

  const btnCancel = doc.createElement('button')
  btnCancel.textContent = '取消'
  btnCancel.style.padding = '4px 10px'
  btnCancel.style.borderRadius = '4px'
  btnCancel.style.border = '1px solid #555'
  btnCancel.style.background = 'transparent'
  btnCancel.style.color = '#eee'
  btnCancel.style.cursor = 'pointer'

  const btnConnect = doc.createElement('button')
  btnConnect.textContent = '连接'
  btnConnect.style.padding = '4px 12px'
  btnConnect.style.borderRadius = '4px'
  btnConnect.style.border = '1px solid #409eff'
  btnConnect.style.background = '#409eff'
  btnConnect.style.color = '#fff'
  btnConnect.style.cursor = 'pointer'

  btnRow.appendChild(btnCancel)
  btnRow.appendChild(btnConnect)

  hint.textContent = '填写协同服务器地址、房间号和密码，三项均为必填。'

  panel.appendChild(title)
  panel.appendChild(hint)
  panel.appendChild(serverField.wrap)
  panel.appendChild(roomField.wrap)
  panel.appendChild(passField.wrap)
  panel.appendChild(nameField.wrap)
  panel.appendChild(status)
  panel.appendChild(btnRow)
  overlay.appendChild(panel)
  doc.body.appendChild(overlay)

  const hide = () => {
    overlay.style.display = 'none'
    __COLLAB_PANEL_VISIBLE__ = false
  }

  btnCancel.addEventListener('click', () => {
    hide()
  })

  btnConnect.addEventListener('click', async () => {
    const ctx = __COLLAB_CTX__ || context
    if (!ctx) return
    const serverUrl = String(serverField.input.value || '').trim()
    const roomCode = String(roomField.input.value || '').trim()
    const password = String(passField.input.value || '').trim()
    const displayName = String(nameField.input.value || '').trim()

    if (!serverUrl) {
      ctx.ui.notice('服务器地址不能为空', 'err', 2000)
      return
    }
    if (!roomCode) {
      ctx.ui.notice('房间号不能为空', 'err', 2000)
      return
    }
    if (!password) {
      ctx.ui.notice('密码不能为空', 'err', 2000)
      return
    }

    const cfg = await loadCfg(ctx)
    const meta = getDocMeta()
    const nextCfg = {
      ...cfg,
      serverMode: 'custom',
      serverUrl,
      roomCode,
      password,
      displayName,
      boundDocId: meta.id,
      boundDocTitle: meta.title
    }
    __COLLAB_BOUND_DOC_ID__ = meta.id
    __COLLAB_BOUND_DOC_TITLE__ = meta.title
    await saveCfg(ctx, nextCfg)
    hide()
    await startCollab(ctx, nextCfg)
  })

  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) hide()
  })

  __COLLAB_PANEL_EL__ = overlay
  return overlay
}

async function openCollab(context) {
  const cfg = await loadCfg(context)
  const overlay = ensurePanel(context)
  if (!overlay) {
    context.ui.notice('协同配置窗口创建失败', 'err', 2200)
    return
  }
  const doc = overlay.ownerDocument
  const serverInput = doc.getElementById('local-collab-server')
  const roomInput = doc.getElementById('local-collab-room')
  const passInput = doc.getElementById('local-collab-pass')
  const nameInput = doc.getElementById('local-collab-name')

  // 旧版本可能把内置官方预设写进 cfg；normalizeCfg 已将其清空，这里只读用户填过的字段。
  const cfgNow = normalizeCfg(cfg)
  if (serverInput) serverInput.value = cfgNow.serverUrl || ''
  if (roomInput) roomInput.value = cfgNow.roomCode || ''
  if (passInput) passInput.value = cfgNow.password || ''
  if (nameInput) nameInput.value = cfgNow.displayName || ''

  const meta = getDocMeta()
  const statusEl = doc.getElementById('local-collab-panel-status')
  if (statusEl) {
    const bound = cfg.boundDocId && cfg.boundDocId === meta.id
    if (isConnected() && bound) {
      statusEl.textContent = `当前已连接房间：${cfg.roomCode || ''}（文档：${cfg.boundDocTitle || meta.title}）`
    } else if (isConnected()) {
      statusEl.textContent = `当前有协同连接，但绑定的是其他文档：${cfg.boundDocTitle || ''}`
    } else {
      statusEl.textContent = `绑定文档：${meta.title}`
    }
  }
  overlay.style.display = 'flex'
  __COLLAB_PANEL_VISIBLE__ = true
  if (serverInput) {
    serverInput.focus()
    serverInput.select()
  }
}

function bindLockGuards(context) {
  const editorEl = getEditorElement()
  if (!editorEl || typeof editorEl.addEventListener !== 'function') return
  const handler = (e) => {
    try {
      if (!isConnected() || !__COLLAB_CFG__ || !__COLLAB_DOC_ACTIVE__) return
      const ta = e.target
        if (!ta || ta !== editorEl) return
        __COLLAB_LAST_TYPED_AT__ = Date.now()
      const content = String(context.getEditorValue() || '')
      const pos = ta.selectionStart >>> 0
      const info = getBlockInfo(content, pos)
      __COLLAB_CURRENT_BLOCK_ID__ = info.id
      const lock = __COLLAB_LOCKS__[info.id]
      if (lock && lock.name && lock.name !== __COLLAB_MY_NAME__) {
        e.preventDefault()
        context.ui.notice(`该段已被 ${lock.name} 锁定协同编辑`, 'err', 2200)
        return
      }
      if (!lock || !lock.name || lock.name === __COLLAB_MY_NAME__) {
        if (!__COLLAB_MY_LOCKS__.has(info.id) && __COLLAB_WS__ && __COLLAB_WS__.readyState === WebSocket.OPEN) {
          try {
            __COLLAB_WS__.send(
              JSON.stringify({
                type: 'lock',
                blockId: info.id,
                label: info.label,
                color: __COLLAB_MY_COLOR__ || undefined
              })
            )
            __COLLAB_MY_LOCKS__.add(info.id)
          } catch {}
        }
          if (__COLLAB_MY_LOCKS__.has(info.id)) {
            scheduleLockAutoRelease(info.id, context)
          }
        }
        try {
          collabUpdateLocalCaretVisual()
        } catch {}
      } catch {}
  }
  editorEl.addEventListener('beforeinput', handler, true)
  try {
      editorEl.addEventListener('keyup', () => {
        try {
          collabUpdateLocalCaretVisual()
        } catch {}
      })
      editorEl.addEventListener('click', () => {
        try {
          collabUpdateLocalCaretVisual()
        } catch {}
      })
      editorEl.addEventListener('scroll', () => {
        try {
          collabUpdateLocalCaretVisual()
        } catch {}
      })
  } catch {}
}

export async function activate(context) {
  __COLLAB_CTX__ = context

    if (typeof context.onSelectionChange === 'function') {
      try {
        context.onSelectionChange((sel) => {
          try {
            if (!isConnected() || !__COLLAB_CFG__ || !__COLLAB_DOC_ACTIVE__) return
          const content = String(context.getEditorValue() || '')
          const info = getBlockInfo(content, sel.start >>> 0)
          const prevId = __COLLAB_CURRENT_BLOCK_ID__
            __COLLAB_CURRENT_BLOCK_ID__ = info.id
            if (prevId && prevId !== info.id && __COLLAB_MY_LOCKS__.has(prevId) && __COLLAB_WS__ && __COLLAB_WS__.readyState === WebSocket.OPEN) {
              try {
                __COLLAB_WS__.send(JSON.stringify({ type: 'unlock', blockId: prevId }))
              } catch {}
              __COLLAB_MY_LOCKS__.delete(prevId)
            }
            if (__COLLAB_MY_LOCKS__.has(info.id)) {
              scheduleLockAutoRelease(info.id, context)
            }
            try {
              collabUpdateLocalCaretVisual()
            } catch {}
          } catch {}
        })
      } catch {}
  }

  bindLockGuards(context)

  context.addMenuItem({
    label: '协同编辑',
    title: '连接协同服务器（服务器地址 + 房间号 + 密码）',
    children: [
      {
        label: '连接 / 切换房间',
        onClick: async () => {
          await openCollab(context)
        }
      },
      {
        label: '断开协同',
        onClick: async () => {
          if (!isConnected()) {
            context.ui.notice('当前未连接协同', 'err', 2000)
            return
          }
          stopCollab()
          context.ui.notice('已断开协同连接', 'ok', 2000)
        }
      },
      {
        label: '重新连接',
        onClick: async () => {
          const cfg = await loadCfg(context)
          if (!cfg.serverUrl || !cfg.roomCode || !cfg.password) {
            context.ui.notice('尚未配置服务器地址、房间号和密码', 'err', 2200)
            return
          }
          await startCollab(context, cfg)
        }
      }
    ]
  })

  context.ui.notice('协同编辑插件已激活', 'ok', 2000)
}

export function deactivate() {
  stopCollab()
  __COLLAB_CTX__ = null
}

export async function openSettings(context) {
  const cfg = await loadCfg(context)
  const syncIntervalStr =
    prompt('同步间隔（毫秒，建议 >= 500）:', String(cfg.syncIntervalMs || DEFAULT_CFG.syncIntervalMs)) ||
    String(cfg.syncIntervalMs || DEFAULT_CFG.syncIntervalMs)

  const syncIntervalMs = Math.max(300, parseInt(syncIntervalStr || '1000', 10) || 1000)

  const nextCfg = {
    ...cfg,
    syncIntervalMs
  }
  await saveCfg(context, nextCfg)
  context.ui.notice('协同插件配置已保存', 'ok', 2000)
}
