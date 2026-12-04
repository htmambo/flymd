const http = require('http')
const crypto = require('crypto')
const WebSocket = require('ws')

const PORT = parseInt(process.env.COLLAB_OS_PORT || process.env.PORT || '3456', 10)
// 默认只监听回环地址。需要对外提供服务时请显式设置 COLLAB_OS_HOST（或 HOST），
// 并置于 TLS 反向代理之后；直接绑定 0.0.0.0 会把房间口令暴露在明文链路上。
const HOST = process.env.COLLAB_OS_HOST || process.env.HOST || '127.0.0.1'
// 无默认值：所有客户端必须用同一个盐，缺省盐等于所有部署共用一把公开的哈希字典。
// 未显式配置时拒绝启动（fail-closed），避免管理员在不知情时用弱默认盐上线。
const PASSWORD_SALT = process.env.COLLAB_OS_PASSWORD_SALT || ''

const MAX_WS_MESSAGE_BYTES = 256 * 1024
const MAX_WS_CONTENT_LENGTH = 1024 * 1024
const WS_UPDATE_WINDOW_MS = 10 * 1000
const MAX_WS_UPDATES_PER_WINDOW = 60
// 资源上限：房间数与每房间连接数都要有界，否则随机 room+password 可无限撑内存
const MAX_ROOMS = parseInt(process.env.COLLAB_OS_MAX_ROOMS || '200', 10)
const MAX_CLIENTS_PER_ROOM = parseInt(process.env.COLLAB_OS_MAX_CLIENTS_PER_ROOM || '20', 10)
// 口令失败限流（按 IP）：失败不计数时可被无限并发爆破
const AUTH_WINDOW_MS = 60 * 1000
const MAX_AUTH_FAILURES = 10
// 心跳：半开连接不会触发 close，其持有的锁会永久占用
const HEARTBEAT_MS = 30 * 1000
// 允许的浏览器来源（逗号分隔）。留空时只放行与请求 Host 同源的 Origin。
const ALLOWED_ORIGINS = String(process.env.COLLAB_OS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

function hashPassword(password) {
  const p = String(password || '')
  return crypto.createHash('sha256').update(PASSWORD_SALT + ':' + p, 'utf8').digest('hex')
}

// 口令哈希比较走定时安全比较，避免按字节比较带来的时序侧信道
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ba.length !== bb.length) return false
  try {
    return crypto.timingSafeEqual(ba, bb)
  } catch {
    return false
  }
}

const authFailures = new Map()

function authAllowed(ip) {
  const rec = authFailures.get(ip)
  if (!rec) return true
  if (Date.now() > rec.resetAt) {
    authFailures.delete(ip)
    return true
  }
  return rec.count < MAX_AUTH_FAILURES
}

function recordAuthFailure(ip) {
  const now = Date.now()
  const rec = authFailures.get(ip)
  if (!rec || now > rec.resetAt) {
    authFailures.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS })
  } else {
    rec.count++
  }
  if (authFailures.size > 5000) {
    for (const [k, v] of authFailures) {
      if (now > v.resetAt) authFailures.delete(k)
    }
  }
}

// 跨站 WebSocket 防护：无 Origin（非浏览器客户端）放行；
// 有 Origin 时必须与请求 Host 同源，或命中显式白名单。
function isOriginAllowed(origin, host) {
  if (!origin) return true
  if (ALLOWED_ORIGINS.length) return ALLOWED_ORIGINS.includes(String(origin))
  try {
    return new URL(String(origin)).host === String(host || '')
  } catch {
    return false
  }
}

const rooms = new Map()
const clientLocks = new Map()

function broadcastToRoom(roomCode, payload) {
  const state = rooms.get(roomCode)
  if (!state) return
  const data = JSON.stringify(payload)
  for (const client of state.clients) {
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(data)
      } catch {}
    }
  }
}

function broadcastPeers(roomCode) {
  const state = rooms.get(roomCode)
  if (!state) return
  const names = []
  try {
    for (const info of state.meta.values()) {
      const n = info && info.name ? String(info.name) : ''
      if (n && !names.includes(n)) names.push(n)
    }
  } catch {}
  broadcastToRoom(roomCode, { type: 'peers', peers: names })
}

function cleanupClient(roomCode, ws) {
  const state = rooms.get(roomCode)
  if (!state) return
  state.clients.delete(ws)
  state.meta.delete(ws)
  try {
    const cl = clientLocks.get(ws)
    if (cl) {
      clientLocks.delete(ws)
      if (cl.room === roomCode && cl.blocks && cl.blocks.size > 0) {
        const locksMap = state.locks
        if (locksMap && locksMap.size > 0) {
          let changed = false
          for (const blockId of cl.blocks) {
            const info = locksMap.get(blockId)
            if (info && info.ws === ws) {
              locksMap.delete(blockId)
              changed = true
            }
          }
          if (changed) {
            const locks = []
            for (const [id, v] of locksMap.entries()) {
              locks.push({ blockId: id, name: v.name, color: v.color, label: v.label || '' })
            }
            broadcastToRoom(roomCode, { type: 'locks_state', locks })
          }
        }
      }
    }
  } catch {}
  try {
    broadcastPeers(roomCode)
  } catch {}
}

function sendWs(ws, payload) {
  try {
    ws.send(JSON.stringify(payload))
  } catch {}
}

function closeWs(ws, code, reason) {
  try {
    ws.close(code, reason)
  } catch {}
}

async function handleWsConnection(ws, req, query) {
  const xfwd = (req.headers && req.headers['x-forwarded-for']) || ''
  const ip =
    (typeof xfwd === 'string' && xfwd.split(',')[0].trim()) ||
    (req.socket && req.socket.remoteAddress) ||
    'unknown'

  // 口令不再经 URL query 传递（会进反代访问日志与浏览器历史）。
  // 连接建立后必须首帧发送 {type:'auth', room, password, name}，认证通过才接受业务消息。
  // room/name 保留 query 兼容旧客户端读取，但口令只认 auth 帧。
  const urlName = String(query.name || '').trim()
  let roomCode = ''
  let name = urlName || '匿名'
  let state = null
  let authenticated = false
  let updateWindowStart = Date.now()
  let updateCountInWindow = 0

  // 认证超时：连上却不发 auth 的连接不应长期占用名额。
  const authTimer = setTimeout(() => {
    if (!authenticated) {
      sendWs(ws, { type: 'error', code: 'auth_timeout', message: '认证超时' })
      closeWs(ws, 4000, 'auth timeout')
    }
  }, 15000)
  if (typeof authTimer.unref === 'function') authTimer.unref()

  // 完成认证：校验房间口令、限流、创建/加入房间，并推送初始快照。
  // 返回 true 表示认证成功，false 表示已回错误并关闭连接。
  function doAuth(auth) {
    const room = String(auth.room || query.room || '').trim()
    const password = String(auth.password || '').trim()
    name = String(auth.name || urlName || '').trim() || '匿名'

    if (!room || !password) {
      sendWs(ws, { type: 'error', code: 'bad_request', message: 'room 和 password 必填' })
      closeWs(ws, 4000, 'room/password required')
      return false
    }

    if (!authAllowed(ip)) {
      sendWs(ws, { type: 'error', code: 'too_many_attempts', message: '口令尝试过于频繁，请稍后再试' })
      closeWs(ws, 4029, 'too many auth attempts')
      return false
    }

    let target = rooms.get(room)
    const pwdHash = hashPassword(password)
    if (!target) {
      if (rooms.size >= MAX_ROOMS) {
        sendWs(ws, { type: 'error', code: 'too_many_rooms', message: '房间数量已达上限' })
        closeWs(ws, 4029, 'too many rooms')
        return false
      }
      target = {
        passwordHash: pwdHash,
        content: '',
        clients: new Set(),
        meta: new Map(),
        locks: new Map()
      }
      rooms.set(room, target)
    } else if (!safeEqual(target.passwordHash, pwdHash)) {
      recordAuthFailure(ip)
      sendWs(ws, { type: 'error', code: 'bad_password', message: '房间密码错误' })
      closeWs(ws, 4001, 'invalid password')
      return false
    }

    if (target.clients.size >= MAX_CLIENTS_PER_ROOM) {
      sendWs(ws, { type: 'error', code: 'room_full', message: '房间人数已达上限' })
      closeWs(ws, 4029, 'room full')
      return false
    }

    roomCode = room
    state = target
    authenticated = true
    clearTimeout(authTimer)

    clientLocks.set(ws, { room: roomCode, blocks: new Set() })
    state.clients.add(ws)
    state.meta.set(ws, { name, ip })

    sendWs(ws, { type: 'auth_ok' })
    sendWs(ws, { type: 'snapshot', content: state.content || '' })

    try {
      const locksMap = state.locks
      if (locksMap && locksMap.size > 0) {
        const locks = []
        for (const [blockId, info] of locksMap.entries()) {
          locks.push({ blockId, name: info.name, color: info.color, label: info.label || '' })
        }
        if (locks.length > 0) sendWs(ws, { type: 'locks_state', locks })
      }
    } catch {}

    try {
      broadcastPeers(roomCode)
    } catch {}
    return true
  }

  ws.on('message', (data) => {
    try {
      const size =
        typeof data === 'string'
          ? Buffer.byteLength(data, 'utf8')
          : data && typeof data.length === 'number'
          ? data.length
          : 0
      if (size > MAX_WS_MESSAGE_BYTES) {
        try {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: 'message_too_large',
              message: '协同消息过大，连接已关闭'
            })
          )
        } catch {}
        try {
          ws.close()
        } catch {}
        return
      }
    } catch {}

    let msg
    try {
      msg = JSON.parse(data.toString())
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return

    // 认证门禁：未通过 auth 前，只接受首帧 auth 消息，其余一律忽略。
    if (!authenticated) {
      if (msg.type === 'auth') {
        doAuth(msg)
      }
      return
    }

    if (msg.type === 'join') {
      if (!state.content && typeof msg.content === 'string') {
        state.content = msg.content
        broadcastToRoom(roomCode, {
          type: 'update',
          content: state.content
        })
      }
      return
    }

    if (msg.type === 'lock') {
      const blockId = typeof msg.blockId === 'string' ? msg.blockId.trim() : ''
      if (!blockId) return
      const color = typeof msg.color === 'string' ? msg.color : ''
      const label = typeof msg.label === 'string' ? msg.label : ''
      let locksMap = state.locks
      if (!locksMap) {
        locksMap = new Map()
        state.locks = locksMap
      }
      try {
        const cl = clientLocks.get(ws)
        if (cl && cl.blocks && cl.blocks.size > 0) {
          for (const id of Array.from(cl.blocks)) {
            if (id === blockId) continue
            const info = locksMap.get(id)
            if (info && info.ws === ws) {
              locksMap.delete(id)
              cl.blocks.delete(id)
            }
          }
        }
      } catch {}
      const existing = locksMap.get(blockId)
      if (existing && existing.ws && existing.ws !== ws) {
        try {
          ws.send(
            JSON.stringify({
              type: 'lock_error',
              code: 'locked_by_other',
              blockId,
              name: existing.name || '他人'
            })
          )
        } catch {}
        return
      }
      locksMap.set(blockId, { name, color, label, ws })
      const cl = clientLocks.get(ws)
      if (cl && cl.blocks) {
        cl.blocks.add(blockId)
      }
      const locks = []
      for (const [id, info] of locksMap.entries()) {
        locks.push({ blockId: id, name: info.name, color: info.color, label: info.label || '' })
      }
      broadcastToRoom(roomCode, { type: 'locks_state', locks })
      return
    }

    if (msg.type === 'unlock') {
      const blockId = typeof msg.blockId === 'string' ? msg.blockId.trim() : ''
      if (!blockId) return
      const locksMap = state.locks
      if (!locksMap) return
      const info = locksMap.get(blockId)
      if (!info || (info.ws && info.ws !== ws)) return
      locksMap.delete(blockId)
      const cl = clientLocks.get(ws)
      if (cl && cl.blocks) cl.blocks.delete(blockId)
      const locks = []
      for (const [id, v] of locksMap.entries()) {
        locks.push({ blockId: id, name: v.name, color: v.color, label: v.label || '' })
      }
      broadcastToRoom(roomCode, { type: 'locks_state', locks })
      return
    }

    if (msg.type === 'update') {
      if (typeof msg.content !== 'string') return

      try {
        const now = Date.now()
        if (now - updateWindowStart > WS_UPDATE_WINDOW_MS) {
          updateWindowStart = now
          updateCountInWindow = 0
        }
        updateCountInWindow++
        if (updateCountInWindow > MAX_WS_UPDATES_PER_WINDOW) {
          try {
            ws.send(
              JSON.stringify({
                type: 'error',
                code: 'too_many_updates',
                message: '协同更新过于频繁，连接已关闭'
              })
            )
          } catch {}
          try {
            ws.close()
          } catch {}
          return
        }
      } catch {}

      try {
        if (typeof msg.content === 'string' && msg.content.length > MAX_WS_CONTENT_LENGTH) {
          try {
            ws.send(
              JSON.stringify({
                type: 'error',
                code: 'content_too_large',
                message: '协同内容过长，已被服务器拒绝'
              })
            )
          } catch {}
          return
        }
      } catch {}

      state.content = msg.content
      broadcastToRoom(roomCode, {
        type: 'update',
        content: state.content
      })
      return
    }

    if (msg.type === 'ping') {
      try {
        ws.send(JSON.stringify({ type: 'pong' }))
      } catch {}
      return
    }
  })

  ws.on('close', () => {
    clearTimeout(authTimer)
    cleanupClient(roomCode, ws)
  })

  ws.on('error', () => {
    clearTimeout(authTimer)
    cleanupClient(roomCode, ws)
  })
}

function handleHttp(req, res) {
  // WHATWG URL：req.url 通常是相对路径，需给一个 base（host 仅用于补全，不参与路由判断）
  const pathname = new URL(req.url || '/', 'http://localhost').pathname
  if (pathname === '/health') {
    const body = Buffer.from(JSON.stringify({ ok: true }), 'utf8')
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Content-Length', String(body.length))
    res.end(body)
    return
  }
  res.statusCode = 404
  res.end('Not Found')
}

// 可被测试调用：opts.port/host 覆盖监听地址；返回句柄供测试关闭。
// 盐检查保持 fail-closed（测试须在 require 本模块前设置 COLLAB_OS_PASSWORD_SALT）。
function main(opts = {}) {
  // fail-closed：未显式配置 salt 时拒绝启动，避免所有部署共用默认盐。
  if (!PASSWORD_SALT) {
    console.error('[os-collab] 必须设置环境变量 COLLAB_OS_PASSWORD_SALT（房间口令哈希盐值），服务器拒绝以默认盐启动。')
    process.exit(1)
  }
  const listenPort = opts.port != null ? opts.port : PORT
  const listenHost = opts.host != null ? opts.host : HOST
  const silent = opts.silent === true

  const server = http.createServer(handleHttp)
  // maxPayload：超限帧在协议层就被拒，不必先缓冲整帧再判断
  const wss = new WebSocket.Server({ noServer: true, maxPayload: MAX_WS_MESSAGE_BYTES })

  server.on('upgrade', (req, socket, head) => {
    // WHATWG URL：从相对 URL 解析 pathname 与 query，替代已废弃的 url.parse
    const parsed = new URL(req.url || '/', 'http://localhost')
    if (parsed.pathname !== '/ws') {
      socket.destroy()
      return
    }
    const headers = req.headers || {}
    if (!isOriginAllowed(headers.origin, headers.host)) {
      socket.destroy()
      return
    }
    // searchParams → 普通对象，保持 handleWsConnection 的 query.room/name 读取方式
    const query = Object.fromEntries(parsed.searchParams)
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, query)
    })
  })

  wss.on('connection', (ws, req, query) => {
    ws.isAlive = true
    ws.on('pong', () => {
      ws.isAlive = true
    })
    handleWsConnection(ws, req, query).catch((err) => {
      try {
        console.error('[os-collab] WS connection error:', err)
      } catch {}
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close()
      } catch {}
    })
  })

  // 心跳：清理半开连接（拔网线 / NAT 超时不会触发 close），避免其锁永久占用
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try {
          ws.terminate()
        } catch {}
        continue
      }
      ws.isAlive = false
      try {
        ws.ping()
      } catch {}
    }
  }, HEARTBEAT_MS)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  server.listen(listenPort, listenHost, () => {
    if (!silent) console.log('[os-collab] listening on ' + listenHost + ':' + listenPort)
  })

  return {
    server,
    wss,
    heartbeat,
    /** 关闭心跳、所有连接、wss 与 http server（测试用）。 */
    close() {
      clearInterval(heartbeat)
      try { for (const ws of wss.clients) ws.terminate() } catch {}
      return new Promise((resolve) => {
        try {
          wss.close(() => server.close(() => resolve()))
        } catch {
          try { server.close(() => resolve()) } catch { resolve() }
        }
      })
    },
  }
}

if (require.main === module) {
  main()
}

module.exports = { main }


