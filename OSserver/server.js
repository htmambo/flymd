const http = require('http')
const crypto = require('crypto')
const net = require('net')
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
// 口令失败限流：按「真实 IP + 房间」计数，另加一个与 IP 无关的房间级计数。
// 房间级计数用于防 IP 轮换：攻击者轮换来源 IP 时仍会被同一个房间的失败预算拦住。
const AUTH_WINDOW_MS = 60 * 1000
const MAX_AUTH_FAILURES = parseInt(process.env.COLLAB_OS_MAX_AUTH_FAILURES || '10', 10)
const MAX_ROOM_AUTH_FAILURES = parseInt(process.env.COLLAB_OS_MAX_ROOM_AUTH_FAILURES || '30', 10)
// 心跳：半开连接不会触发 close，其持有的锁会永久占用
const HEARTBEAT_MS = 30 * 1000
// 允许的浏览器来源（逗号分隔）。留空时只放行与请求 Host 同源的 Origin。
const ALLOWED_ORIGINS = String(process.env.COLLAB_OS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

// —— 反向代理信任 ————————————————————————————————————————————————
// 默认不采信 X-Forwarded-For：该头完全由客户端可控，一旦无条件采信，
// 攻击者只要轮换 XFF 就能让「按 IP 的口令失败限流」彻底失效。
// 只有显式设置 COLLAB_OS_TRUST_PROXY=1，且 TCP 来源地址命中
// COLLAB_OS_TRUSTED_PROXY_IPS（IP 或 CIDR 列表，'*' 表示全信任）时才采信。
const TRUST_PROXY = isTruthy(process.env.COLLAB_OS_TRUST_PROXY)
const TRUSTED_PROXY_IPS = String(process.env.COLLAB_OS_TRUSTED_PROXY_IPS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

// —— 字段长度与载荷上限 ———————————————————————————————————————————
// 这些字段会被广播给全房间，不限制长度时一个 200KB 的 name 就能放大成 200KB 的 peers 消息。
const MAX_NAME_LENGTH = parseInt(process.env.COLLAB_OS_MAX_NAME_LENGTH || '32', 10)
const MAX_BLOCK_ID_LENGTH = parseInt(process.env.COLLAB_OS_MAX_BLOCK_ID_LENGTH || '128', 10)
const MAX_LABEL_LENGTH = parseInt(process.env.COLLAB_OS_MAX_LABEL_LENGTH || '64', 10)
const MAX_LOCKS_PER_ROOM = parseInt(process.env.COLLAB_OS_MAX_LOCKS_PER_ROOM || '200', 10)
const MAX_LOCKS_STATE_BYTES = parseInt(process.env.COLLAB_OS_MAX_LOCKS_STATE_BYTES || String(64 * 1024), 10)
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

// —— 房间生命周期 ————————————————————————————————————————————————
// 房间内容与锁在最后一个客户端离开后经 TTL 回收，释放内存；
// 口令哈希单独保留更久（有界 LRU），防止「等房间回收后抢注同名」夺走老用户的房间。
const ROOM_TTL_MS = parseInt(process.env.COLLAB_OS_ROOM_TTL_MS || '60000', 10)
const ROOM_NAME_RESERVE_MS = parseInt(process.env.COLLAB_OS_ROOM_NAME_RESERVE_MS || String(24 * 3600 * 1000), 10)
const MAX_RESERVED_ROOMS = parseInt(process.env.COLLAB_OS_MAX_RESERVED_ROOMS || '1000', 10)
const ROOM_SWEEP_INTERVAL_MS = Math.max(200, Math.min(30000, Math.floor(ROOM_TTL_MS / 2)))

// —— 房间级 update 预算 ————————————————————————————————————————————
// 每连接 60 次/10s 的限制挡不住「20 个客户端一起刷」的场景：
// 每次 update 都把全文广播给全房间，20×60×1MB×20 接收者 = 数十 GB/10s。
const ROOM_UPDATES_PER_WINDOW = parseInt(process.env.COLLAB_OS_ROOM_UPDATES_PER_WINDOW || '100', 10)

// —— 口令哈希（scrypt）———————————————————————————————————————————
// 房间口令改用 scrypt（慢 KDF）+ 每房间独立随机盐：
// 单轮 SHA-256 可被 GPU 秒级穷举，且同一部署共用一把盐会让不同部署的哈希可被彩虹表关联。
// 参数固定写死，不从环境变量读取，避免部署方误配成弱参数。
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const SCRYPT_SALT_BYTES = 16
const SCRYPT_MAXMEM = 64 * 1024 * 1024
const SCRYPT_PREFIX = 'scrypt$'
// 并发 scrypt 上限：libuv 线程池默认 4 个线程，超出的请求只会排队并占住连接
const HASH_CONCURRENCY = parseInt(process.env.COLLAB_OS_HASH_CONCURRENCY || '4', 10)

// —— 广播背压 ————————————————————————————————————————————————
// 慢消费者（不读 socket）会让服务端发送缓冲单调增长直至内存耗尽；
// 静默丢弃 update 会让协同状态失步，因此超过阈值直接断开该连接（1013 Try Again Later），
// 客户端重连后会重新拉取快照，语义明确。
const MAX_CLIENT_BUFFERED_BYTES = 4 * 1024 * 1024
const SLOW_CONSUMER_CLOSE_CODE = 1013

// —— 连接数上限 ————————————————————————————————————————————————
// 未认证连接也会占资源（socket、握手缓冲、定时器），必须有全局与 per-IP 上限。
const MAX_CONNECTIONS = parseInt(process.env.COLLAB_OS_MAX_CONNECTIONS || '1000', 10)
const MAX_UNAUTH_CONNS_PER_IP = parseInt(process.env.COLLAB_OS_MAX_UNAUTH_CONNS_PER_IP || '10', 10)
const MAX_CONN_RATE_PER_IP = parseInt(process.env.COLLAB_OS_MAX_CONN_RATE_PER_IP || '120', 10)
const CONN_RATE_WINDOW_MS = parseInt(process.env.COLLAB_OS_CONN_RATE_WINDOW_MS || '10000', 10)

function isTruthy(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase()
  return s === '1' || s === 'true' || s === 'yes' || s === 'on'
}

// 轻量信号量：限制并发 scrypt 数量。
// libuv 线程池默认 4 个线程；并发哈希超过该值只会排队并占住请求，
// 这里显式限流，保证登录高峰时事件循环仍然可响应（与 web/server 的做法一致）。
class HashSemaphore {
  constructor(limit) {
    this.limit = limit
    this.active = 0
    this.waiters = []
  }

  async acquire() {
    if (this.active >= this.limit) {
      await new Promise((resolve) => this.waiters.push(resolve))
    }
    this.active++
    let released = false
    return () => {
      if (released) return
      released = true
      this.active--
      const next = this.waiters.shift()
      if (next) next()
    }
  }
}

const hashSemaphore = new HashSemaphore(HASH_CONCURRENCY)

// 口令哈希：scrypt（慢 KDF）+ 每房间独立随机盐。
// 旧实现是单轮 SHA-256 + 全局盐：可被 GPU 秒级穷举，且多个部署复用同一
// COLLAB_OS_PASSWORD_SALT 时同一口令产生同一哈希，可跨部署做彩虹表关联。
// 新格式：scrypt$<saltB64>$<hashB64>（标准 base64），盐随房间生成、只存在内存。
// 用异步 API（libuv 线程池）而非同步版：同步版会阻塞事件循环。
function scryptDerive(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      String(password || ''),
      salt,
      SCRYPT_KEYLEN,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM },
      (err, key) => {
        if (err) reject(err)
        else resolve(key)
      }
    )
  })
}

// 旧格式哈希（单轮 SHA-256 + 全局盐，无前缀）。
// 只用于校验历史格式的凭据：同一进程运行期内仍存活的旧房间必须继续能用旧口令登录。
function legacyHashPassword(password) {
  const p = String(password || '')
  return crypto.createHash('sha256').update(PASSWORD_SALT + ':' + p, 'utf8').digest('hex')
}

// 生成房间口令哈希：scrypt$<saltB64>$<hashB64>
// salt 由调用方生成并随房间保存，保证每个房间一把独立随机盐；
// 省略 salt 时自行生成一把随机盐。
async function hashPassword(password, salt) {
  const s = Buffer.isBuffer(salt) && salt.length > 0 ? salt : crypto.randomBytes(SCRYPT_SALT_BYTES)
  const release = await hashSemaphore.acquire()
  try {
    const key = await scryptDerive(password, s)
    return SCRYPT_PREFIX + s.toString('base64') + '$' + key.toString('base64')
  } finally {
    release()
  }
}

// 校验口令：按哈希格式前缀分派。
//   scrypt$ 前缀 → scrypt 校验（盐从哈希串中取出）
//   无前缀（旧格式）→ 单轮 SHA-256 校验
async function verifyPassword(password, storedHash) {
  const stored = String(storedHash || '')
  if (stored.startsWith(SCRYPT_PREFIX)) {
    const parts = stored.split('$')
    if (parts.length !== 3) return false
    const salt = Buffer.from(parts[1], 'base64')
    const expected = Buffer.from(parts[2], 'base64')
    if (salt.length !== SCRYPT_SALT_BYTES || expected.length !== SCRYPT_KEYLEN) return false
    let key
    try {
      const release = await hashSemaphore.acquire()
      try {
        key = await scryptDerive(password, salt)
      } finally {
        release()
      }
    } catch {
      return false
    }
    if (key.length !== expected.length) return false
    try {
      return crypto.timingSafeEqual(key, expected)
    } catch {
      return false
    }
  }
  // 旧格式：单轮 SHA-256 + 全局盐
  return safeEqual(legacyHashPassword(password), stored)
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

// 截断而非拒绝：老客户端可能发送超长字段，直接拒绝会破坏兼容性；
// 但截断后的值仍然有界，不会被用来放大广播流量。
function truncateText(value, max) {
  const s = typeof value === 'string' ? value : ''
  if (s.length <= max) return s
  return s.slice(0, max)
}

// 颜色是枚举式字段：格式非法时丢弃该字段（置空），而不是塞进任意字符串
function sanitizeColor(value) {
  const s = typeof value === 'string' ? value.trim() : ''
  return COLOR_PATTERN.test(s) ? s : ''
}

// —— IP 归一化与信任判定 ————————————————————————————————————————————
// IPv4-mapped IPv6（::ffff:1.2.3.4）是 Node 在 IPv4 监听上的常见 remoteAddress 形式，
// 统一还原成 IPv4 才能与配置里的 IPv4 CIDR 正确比对。
function normalizeIp(ip) {
  let s = String(ip == null ? '' : ip).trim()
  if (!s) return ''
  const zone = s.indexOf('%')
  if (zone !== -1) s = s.slice(0, zone)
  const lower = s.toLowerCase()
  if (lower.startsWith('::ffff:') && net.isIP(s.slice(7)) === 4) return s.slice(7)
  return s
}

const trustedProxyList = new net.BlockList()
let trustAllProxies = false
for (const entry of TRUSTED_PROXY_IPS) {
  if (entry === '*') {
    trustAllProxies = true
    continue
  }
  const slash = entry.indexOf('/')
  if (slash !== -1) {
    const addr = entry.slice(0, slash).trim()
    const prefix = parseInt(entry.slice(slash + 1), 10)
    const family = net.isIP(addr)
    if (!family || Number.isNaN(prefix)) continue
    trustedProxyList.addSubnet(addr, prefix, family === 4 ? 'ipv4' : 'ipv6')
  } else {
    const family = net.isIP(entry)
    if (!family) continue
    trustedProxyList.addAddress(entry, family === 4 ? 'ipv4' : 'ipv6')
  }
}

function isTrustedProxy(ip) {
  if (!ip) return false
  if (trustAllProxies) return true
  const family = net.isIP(ip)
  if (!family) return false
  try {
    return trustedProxyList.check(ip, family === 4 ? 'ipv4' : 'ipv6')
  } catch {
    return false
  }
}

// 解析真实来源 IP：
//   - 未开启 TRUST_PROXY：一律用 TCP 来源地址，XFF 完全忽略；
//   - 开启但来源不在信任列表：一律用 TCP 来源地址；
//   - 开启且来源可信：沿 XFF 链从右往左跳过受信代理，取第一个非受信地址，
//     这样客户端自己伪造的左侧 XFF 段不会被采信（反代通常追加而非覆盖该头）。
function resolveClientIp(req) {
  const socketIp = normalizeIp(req && req.socket && req.socket.remoteAddress)
  if (!TRUST_PROXY) return socketIp || 'unknown'
  if (!isTrustedProxy(socketIp)) return socketIp || 'unknown'
  const headers = (req && req.headers) || {}
  const raw = headers['x-forwarded-for']
  const rawText = Array.isArray(raw) ? raw.join(',') : String(raw || '')
  const chain = rawText
    .split(',')
    .map((p) => normalizeIp(p))
    .filter((p) => net.isIP(p) > 0)
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!isTrustedProxy(chain[i])) return chain[i]
  }
  // 整条链都是受信代理：取最右侧一项。反代通常是把真实来源追加到 XFF 末尾
  // （nginx 的 $proxy_add_x_forwarded_for），最右侧才是可信来源，
  // 客户端自己塞在头部的伪造值必须被忽略。
  if (chain.length) return chain[chain.length - 1]
  return socketIp || 'unknown'
}

// 口令失败计数：key 为「真实 IP + 房间」
const authFailures = new Map()
// 与 IP 无关的房间级失败计数：防 IP 轮换爆破
const roomAuthFailures = new Map()

function authAllowed(ip, room) {
  const now = Date.now()
  const key = ip + '|' + room
  const rec = authFailures.get(key)
  if (rec && now > rec.resetAt) {
    authFailures.delete(key)
  } else if (rec && rec.count >= MAX_AUTH_FAILURES) {
    return false
  }
  const roomRec = roomAuthFailures.get(room)
  if (roomRec && now > roomRec.resetAt) {
    roomAuthFailures.delete(room)
  } else if (roomRec && roomRec.count >= MAX_ROOM_AUTH_FAILURES) {
    return false
  }
  return true
}

function recordAuthFailure(ip, room) {
  const now = Date.now()
  const key = ip + '|' + room
  const rec = authFailures.get(key)
  if (!rec || now > rec.resetAt) {
    authFailures.set(key, { count: 1, resetAt: now + AUTH_WINDOW_MS })
  } else {
    rec.count++
  }
  const roomRec = roomAuthFailures.get(room)
  if (!roomRec || now > roomRec.resetAt) {
    roomAuthFailures.set(room, { count: 1, resetAt: now + AUTH_WINDOW_MS })
  } else {
    roomRec.count++
  }
  // 定期清理过期条目，避免 Map 无限增长
  if (authFailures.size > 5000) {
    for (const [k, v] of authFailures) {
      if (now > v.resetAt) authFailures.delete(k)
    }
  }
  if (roomAuthFailures.size > 5000) {
    for (const [k, v] of roomAuthFailures) {
      if (now > v.resetAt) roomAuthFailures.delete(k)
    }
  }
}

// 认证成功即清零该房间的失败预算，避免正常用户被此前的爆破永久锁在门外
function clearRoomAuthFailures(room) {
  roomAuthFailures.delete(room)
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
// 房间名保留表（有界 LRU）：房间被回收后仍保留口令哈希一段时间，防止同名抢注
const reservedRooms = new Map()

// 慢消费者断开计数：暴露给测试与运维观测
let slowConsumerDisconnects = 0

// —— 房间解析互斥 ————————————————————————————————————————————
// 原实现里「查房间 → 校验口令 → 建房间」全程同步，天然原子。
// scrypt 是异步 KDF：await 期间另一个连接可能已建好同名房间，
// 此时直接 rooms.set 会覆盖它，先到的客户端被孤立在自己的状态副本里
// （内容不互通、锁也分裂）。因此同名房间的解析必须串行化。
// 锁按房间名分片：不同房间互不阻塞。
const roomLocks = new Map()

function withRoomLock(room, fn) {
  const prev = roomLocks.get(room) || Promise.resolve()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  roomLocks.set(room, gate)
  return prev.then(() => fn(), () => fn()).finally(() => {
    release()
    if (roomLocks.get(room) === gate) roomLocks.delete(room)
  })
}

// 解析目标房间并校验口令。
// 返回 { ok: true, target } 或 { ok: false, reason }。
// 调用方必须持有同名房间锁（withRoomLock）。
async function resolveRoomTarget(room, password, ws) {
  let target = rooms.get(room)
  if (!target) {
    // 房间已回收但名字仍在保留期内：必须用原口令重新注册，
    // 否则攻击者可以在房间回收后抢注同名、夺走老用户的房间。
    const reserved = reservedRooms.get(room)
    let reclaim = false
    if (reserved) {
      if (Date.now() >= reserved.expiresAt) {
        // 保留期已过：名字可以重新注册
        reservedRooms.delete(room)
      } else {
        // 兼容旧格式凭据：哈希按前缀分派校验（scrypt$ 新格式 / 旧 sha256 格式）
        const ok = await verifyPassword(password, reserved.passwordHash)
        if (!ok) return { ok: false, reason: 'invalid_password' }
        // 口令匹配：稍后认领该房间名（必须等房间真正建好再删保留记录）
        reclaim = true
      }
    }
    if (rooms.size >= MAX_ROOMS) return { ok: false, reason: 'too_many_rooms' }
    // 新房间：每个房间一把独立的 16 字节随机盐
    const passwordSalt = crypto.randomBytes(SCRYPT_SALT_BYTES)
    const passwordHash = await hashPassword(password, passwordSalt)
    // scrypt 期间连接可能已断开：此时不建房间，避免留下无主房间
    if (ws.readyState !== WebSocket.OPEN) return { ok: false, reason: 'closed' }
    target = {      passwordHash,
      passwordSalt,
      content: '',
      clients: new Set(),
      meta: new Map(),
      locks: new Map(),
      emptySince: 0,
      updateWindowStart: Date.now(),
      updateCountInWindow: 0
    }
    rooms.set(room, target)
    // 房间建成后才移除保留记录，避免因 MAX_ROOMS 等失败路径丢掉保留期
    if (reclaim) reservedRooms.delete(room)
  } else {
    // 已有房间：按哈希前缀分派校验（新 scrypt$ 格式 / 旧 sha256 格式）
    const ok = await verifyPassword(password, target.passwordHash)
    if (!ok) return { ok: false, reason: 'invalid_password' }
  }
  return { ok: true, target }
}

function broadcastToRoom(roomCode, payload) {
  const state = rooms.get(roomCode)
  if (!state) return
  const data = JSON.stringify(payload)
  for (const client of state.clients) {
    if (client.readyState === WebSocket.OPEN) {
      // 背压：客户端读得比广播慢时，服务端发送缓冲会单调增长直到内存耗尽。
      // 超过阈值直接断开该连接（1013 Try Again Later），让客户端重连并重新同步；
      // 静默丢弃 update 会让协同状态失步（客户端以为同步了，实际没有）。
      const buffered = typeof client.bufferedAmount === 'number' ? client.bufferedAmount : 0
      if (buffered > MAX_CLIENT_BUFFERED_BYTES) {
        slowConsumerDisconnects++
        console.warn(
          '[os-collab] slow consumer disconnected: room=' + roomCode + ' buffered=' + buffered
        )
        closeWs(client, SLOW_CONSUMER_CLOSE_CODE, 'slow consumer')
        continue
      }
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

// locks_state 广播总量设上限：锁数量与序列化字节数都要有界，
// 否则恶意客户端可以申请大量锁，把每个接收者的带宽耗尽。
function buildLocksPayload(state) {
  const locks = []
  const locksMap = state && state.locks
  if (!locksMap) return locks
  let bytes = 0
  try {
    for (const [blockId, info] of locksMap.entries()) {
      if (locks.length >= MAX_LOCKS_PER_ROOM) break
      const entry = {
        blockId: truncateText(blockId, MAX_BLOCK_ID_LENGTH),
        name: truncateText(info && info.name ? info.name : '', MAX_NAME_LENGTH),
        color: sanitizeColor(info && info.color ? info.color : ''),
        label: truncateText(info && info.label ? info.label : '', MAX_LABEL_LENGTH)
      }
      const size = Buffer.byteLength(JSON.stringify(entry), 'utf8')
      if (locks.length > 0 && bytes + size > MAX_LOCKS_STATE_BYTES) break
      bytes += size
      locks.push(entry)
    }
  } catch {}
  return locks
}

function broadcastLocks(roomCode) {
  const state = rooms.get(roomCode)
  if (!state) return
  broadcastToRoom(roomCode, { type: 'locks_state', locks: buildLocksPayload(state) })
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
            broadcastLocks(roomCode)
          }
        }
      }
    }
  } catch {}
  try {
    broadcastPeers(roomCode)
  } catch {}
  // 最后一个客户端离开后开始计时，TTL 到期由 sweepRooms 回收房间内容与锁
  try {
    if (state.clients.size === 0 && !state.emptySince) state.emptySince = Date.now()
  } catch {}
}

// 房间名保留：LRU 容量上限防止哈希表无限增长
function reserveRoomName(roomCode, passwordHash, now) {
  reservedRooms.delete(roomCode)
  reservedRooms.set(roomCode, { passwordHash, expiresAt: now + ROOM_NAME_RESERVE_MS })
  while (reservedRooms.size > MAX_RESERVED_ROOMS) {
    const oldest = reservedRooms.keys().next()
    if (oldest.done) break
    reservedRooms.delete(oldest.value)
  }
}

// 回收：内容与锁立即释放（内存回收），口令哈希转入保留表
function sweepRooms() {
  const now = Date.now()
  try {
    for (const [roomCode, state] of rooms) {
      if (state.clients.size > 0) continue
      if (!state.emptySince) continue
      if (now - state.emptySince < ROOM_TTL_MS) continue
      rooms.delete(roomCode)
      reserveRoomName(roomCode, state.passwordHash, now)
    }
  } catch {}
  try {
    for (const [roomCode, rec] of reservedRooms) {
      if (now >= rec.expiresAt) reservedRooms.delete(roomCode)
    }
  } catch {}
  // 建连速率表同样需要清理过期条目，避免按 IP 无限增长
  try {
    for (const [ip, rec] of connRate) {
      if (now > rec.resetAt) connRate.delete(ip)
    }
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

// —— 未认证连接计数 ————————————————————————————————————————————————
// 认证前的连接同样占用 socket 与定时器，必须有 per-IP 并发与建连速率上限。
// 注意：这里按「TCP 来源地址」计数，而不是按解析出的客户端 IP——
// 连接资源上限要防的是同一条链路的攻击者，用可被伪造的 XFF 分桶等于没有上限。
const preAuthConns = new Map()
const connRate = new Map()

function allowNewConnection(ip) {
  const now = Date.now()
  const rate = connRate.get(ip)
  if (!rate || now > rate.resetAt) {
    connRate.set(ip, { count: 1, resetAt: now + CONN_RATE_WINDOW_MS })
  } else {
    rate.count++
    if (rate.count > MAX_CONN_RATE_PER_IP) return false
  }
  const cur = preAuthConns.get(ip) || 0
  if (cur >= MAX_UNAUTH_CONNS_PER_IP) return false
  preAuthConns.set(ip, cur + 1)
  return true
}

function releasePreAuthConnection(ip) {
  if (!ip) return
  const cur = preAuthConns.get(ip) || 0
  if (cur <= 1) preAuthConns.delete(ip)
  else preAuthConns.set(ip, cur - 1)
}

// 未认证名额的持有凭证：release 幂等，握手失败与正常关闭都能归还名额
function acquirePreAuthSlot(ip) {
  if (!allowNewConnection(ip)) return null
  let released = false
  return {
    ip,
    release() {
      if (released) return
      released = true
      releasePreAuthConnection(ip)
    }
  }
}

async function handleWsConnection(ws, req, query, clientIp, slot) {
  // 真实来源 IP：默认只认 TCP 来源地址，XFF 需显式信任后才采信
  const ip = clientIp || resolveClientIp(req)

  // 口令不再经 URL query 传递（会进反代访问日志与浏览器历史）。
  // 连接建立后必须首帧发送 {type:'auth', room, password, name}，认证通过才接受业务消息。
  // room/name 保留 query 兼容旧客户端读取，但口令只认 auth 帧。
  const urlName = String(query.name || '').trim()
  let roomCode = ''
  let name = truncateText(urlName || '匿名', MAX_NAME_LENGTH)
  let state = null
  let authenticated = false
  let updateWindowStart = Date.now()
  let updateCountInWindow = 0
  // 认证前连接计数：认证成功或连接关闭时归还
  const preAuthSlot = slot || null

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
  // 口令校验走 scrypt（异步 KDF），因此本函数是 async：
  // 同一连接的消息由 messageChain 串行化，保证 auth 之后的业务消息不会被抢跑丢弃。
  async function doAuth(auth) {
    const room = String(auth.room || query.room || '').trim()
    const password = String(auth.password || '').trim()
    name = truncateText(String(auth.name || urlName || '').trim() || '匿名', MAX_NAME_LENGTH)

    if (!room || !password) {
      sendWs(ws, { type: 'error', code: 'bad_request', message: 'room 和 password 必填' })
      closeWs(ws, 4000, 'room/password required')
      return false
    }

    if (!authAllowed(ip, room)) {
      sendWs(ws, { type: 'error', code: 'too_many_attempts', message: '口令尝试过于频繁，请稍后再试' })
      closeWs(ws, 4029, 'too many auth attempts')
      return false
    }

    // 房间解析、口令校验与客户端登记在同名房间锁内串行执行：
    // scrypt 是异步 KDF，不加锁会让并发连接的检查-创建序列交错，
    // 后到的连接覆盖先到的房间状态，把先到的客户端孤立出去。
    const resolved = await withRoomLock(room, async () => {
      const r = await resolveRoomTarget(room, password, ws)
      if (!r.ok) return r
      const target = r.target
      // scrypt 校验期间连接可能已断开：此时不能再把客户端登记进房间，
      // 否则会留下一个永远不会被 cleanupClient 回收的幽灵客户端。
      if (ws.readyState !== WebSocket.OPEN) return { ok: false, reason: 'closed' }
      if (target.clients.size >= MAX_CLIENTS_PER_ROOM) return { ok: false, reason: 'room_full' }

      roomCode = room
      state = target
      authenticated = true
      clearTimeout(authTimer)
      // 已认证的连接不再占用「认证前」并发名额
      if (preAuthSlot) preAuthSlot.release()
      clearRoomAuthFailures(room)

      clientLocks.set(ws, { room: roomCode, blocks: new Set() })
      state.clients.add(ws)
      state.meta.set(ws, { name, ip })
      state.emptySince = 0
      return { ok: true, target }
    })

    if (!resolved.ok) {
      if (resolved.reason === 'invalid_password') {
        recordAuthFailure(ip, room)
        sendWs(ws, { type: 'error', code: 'bad_password', message: '房间密码错误' })
        closeWs(ws, 4001, 'invalid password')
        return false
      }
      if (resolved.reason === 'too_many_rooms') {
        sendWs(ws, { type: 'error', code: 'too_many_rooms', message: '房间数量已达上限' })
        closeWs(ws, 4029, 'too many rooms')
        return false
      }
      if (resolved.reason === 'room_full') {
        sendWs(ws, { type: 'error', code: 'room_full', message: '房间人数已达上限' })
        closeWs(ws, 4029, 'room full')
        return false
      }
      // 连接在 KDF 期间已断开：静默收尾
      return false
    }
    const target = resolved.target

    sendWs(ws, { type: 'auth_ok' })
    sendWs(ws, { type: 'snapshot', content: state.content || '' })

    try {
      const locks = buildLocksPayload(state)
      if (locks.length > 0) sendWs(ws, { type: 'locks_state', locks })
    } catch {}

    try {
      broadcastPeers(roomCode)
    } catch {}
    return true
  }

  // 消息按到达顺序串行处理。
  // 口令校验走异步 scrypt，若并发处理，auth 之后紧跟的业务消息可能在
  // 认证完成前被当作「未认证」丢弃；串行化保证认证先于后续业务消息生效。
  let messageChain = Promise.resolve()

  ws.on('message', (data) => {
    messageChain = messageChain
      .then(() => handleMessage(data))
      .catch(() => {})
  })

  async function handleMessage(data) {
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
        await doAuth(msg)
      }
      return
    }

    if (msg.type === 'join') {
      if (!state.content && typeof msg.content === 'string') {
        // 与 update 相同的载荷上限，避免超大 join 内容占满内存并放大广播
        if (msg.content.length > MAX_WS_CONTENT_LENGTH) {
          sendWs(ws, { type: 'error', code: 'content_too_large', message: '协同内容过长，已被服务器拒绝' })
          return
        }
        state.content = msg.content
        broadcastToRoom(roomCode, {
          type: 'update',
          content: state.content
        })
      }
      return
    }

    if (msg.type === 'lock') {
      const blockId = truncateText(typeof msg.blockId === 'string' ? msg.blockId.trim() : '', MAX_BLOCK_ID_LENGTH)
      if (!blockId) return
      const color = sanitizeColor(msg.color)
      const label = truncateText(typeof msg.label === 'string' ? msg.label : '', MAX_LABEL_LENGTH)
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
      // 房间锁数量有界：超限时拒绝新锁，避免 locks_state 无限膨胀
      if (!existing && locksMap.size >= MAX_LOCKS_PER_ROOM) {
        sendWs(ws, { type: 'lock_error', code: 'lock_limit_reached', blockId, name: '' })
        return
      }
      locksMap.set(blockId, { name, color, label, ws })
      const cl = clientLocks.get(ws)
      if (cl && cl.blocks) {
        cl.blocks.add(blockId)
      }
      broadcastLocks(roomCode)
      return
    }

    if (msg.type === 'unlock') {
      const blockId = truncateText(typeof msg.blockId === 'string' ? msg.blockId.trim() : '', MAX_BLOCK_ID_LENGTH)
      if (!blockId) return
      const locksMap = state.locks
      if (!locksMap) return
      const info = locksMap.get(blockId)
      if (!info || (info.ws && info.ws !== ws)) return
      locksMap.delete(blockId)
      const cl = clientLocks.get(ws)
      if (cl && cl.blocks) cl.blocks.delete(blockId)
      broadcastLocks(roomCode)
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

      // 房间级 update 预算：与每连接限制叠加生效。
      // 只有被接受的更新才计入预算，被丢弃的刷屏不会挤占正常用户的额度。
      try {
        const now = Date.now()
        if (now - state.updateWindowStart > WS_UPDATE_WINDOW_MS) {
          state.updateWindowStart = now
          state.updateCountInWindow = 0
        }
        if (state.updateCountInWindow + 1 > ROOM_UPDATES_PER_WINDOW) {
          sendWs(ws, {
            type: 'error',
            code: 'room_update_budget_exceeded',
            message: '房间协同更新预算已用尽，本次更新被丢弃'
          })
          return
        }
        state.updateCountInWindow++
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
  }

  const releaseCounted = () => {
    if (preAuthSlot) preAuthSlot.release()
  }

  ws.on('close', () => {
    clearTimeout(authTimer)
    releaseCounted()
    cleanupClient(roomCode, ws)
  })

  ws.on('error', () => {
    clearTimeout(authTimer)
    releaseCounted()
    cleanupClient(roomCode, ws)
  })
}

function handleHttp(req, res) {
  // WHATWG URL：req.url 通常是相对路径，需给一个 base（host 仅用于补全，不参与路由判断）
  const pathname = new URL(req.url || '/', 'http://localhost').pathname
  if (pathname === '/health') {
    const body = Buffer.from(
      JSON.stringify({ ok: true, slowConsumerDisconnects }),
      'utf8'
    )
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

  if (!silent) {
    if (TRUST_PROXY && !TRUSTED_PROXY_IPS.length) {
      console.warn('[os-collab] 已开启 COLLAB_OS_TRUST_PROXY，但未配置 COLLAB_OS_TRUSTED_PROXY_IPS：X-Forwarded-For 仍不会被采信。')
    }
    if (!TRUST_PROXY && TRUSTED_PROXY_IPS.length) {
      console.warn('[os-collab] 已配置 COLLAB_OS_TRUSTED_PROXY_IPS，但未开启 COLLAB_OS_TRUST_PROXY：代理白名单不会生效。')
    }
  }

  const server = http.createServer(handleHttp)
  // 未认证连接也会占用 socket 与握手缓冲，全局连接数必须有上限
  server.maxConnections = MAX_CONNECTIONS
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
    // 认证前的 per-IP 并发与建连速率限制：超限直接断开，不进入握手流程。
    // 分桶用 TCP 来源地址（不可伪造），口令失败限流才用解析出的客户端 IP。
    const peerIp = normalizeIp(req.socket && req.socket.remoteAddress) || 'unknown'
    const slot = acquirePreAuthSlot(peerIp)
    if (!slot) {
      try {
        socket.destroy()
      } catch {}
      return
    }
    // 握手失败（协议错误 / 客户端提前断开）也要归还名额，否则会一直占着并发额度
    socket.once('close', () => slot.release())
    // searchParams → 普通对象，保持 handleWsConnection 的 query.room/name 读取方式
    const query = Object.fromEntries(parsed.searchParams)
    const clientIp = resolveClientIp(req)
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, query, clientIp, slot)
    })
  })

  wss.on('connection', (ws, req, query, clientIp, slot) => {
    ws.isAlive = true
    ws.on('pong', () => {
      ws.isAlive = true
    })
    handleWsConnection(ws, req, query, clientIp, slot).catch((err) => {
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

  // 房间回收：内容与锁在最后一个客户端离开后经 TTL 释放，口令哈希转入保留表
  const roomSweep = setInterval(() => {
    sweepRooms()
  }, ROOM_SWEEP_INTERVAL_MS)
  if (typeof roomSweep.unref === 'function') roomSweep.unref()

  server.listen(listenPort, listenHost, () => {
    if (!silent) console.log('[os-collab] listening on ' + listenHost + ':' + listenPort)
  })

  return {
    server,
    wss,
    heartbeat,
    roomSweep,
    /** 关闭心跳、房间回收定时器、所有连接、wss 与 http server（测试用）。 */
    close() {
      clearInterval(heartbeat)
      clearInterval(roomSweep)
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

module.exports = {
  main,
  // —— 测试可观测接口 ——
  // 口令哈希：hashPassword 生成 / verifyPassword 按前缀分派校验
  hashPassword,
  verifyPassword,
  legacyHashPassword,
  // 慢消费者断开计数（广播背压）
  getSlowConsumerDisconnects: () => slowConsumerDisconnects,
  // 房间表与广播函数（测试用：注入假客户端验证背压断开）
  __rooms: rooms,
  __broadcastToRoom: broadcastToRoom,
  __constants: {
    MAX_CLIENT_BUFFERED_BYTES,
    SLOW_CONSUMER_CLOSE_CODE,
    SCRYPT_SALT_BYTES,
    SCRYPT_KEYLEN
  }
}
