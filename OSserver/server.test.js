// OSserver 端到端测试：用真实 ws 客户端连接真实启动的服务器，验证
//   1) Origin 校验（恶意 Origin 握手被拒、同源放行）
//   2) 口令失败限流（连续错误达上限后拒绝）
//   3) 首帧认证（未认证前忽略业务消息、正确口令 auth_ok、错误口令 bad_password）
//   4) 反向代理信任（XFF 默认忽略；轮换 XFF 仍被限流拦截）
//   5) 房间回收与同名防劫持（TTL 回收内容、口令哈希保留、重注册需口令匹配）
//   6) 字段长度上限（name / blockId / label 截断、非法 color 丢弃）
//   7) 房间级 update 预算
//
// 注意：server.js 的 PASSWORD_SALT、COLLAB_OS_TRUST_PROXY 等常量在模块加载时读取环境变量，
// 必须在 require 之前设置测试盐。node --test 每个测试文件独立进程，互不干扰。
// 需要不同配置的用例用 loadFreshServer() 清除 require.cache 后重新 require 模块来生效。

'use strict'

process.env.COLLAB_OS_PASSWORD_SALT = 'e2e-test-only-salt-not-a-real-secret'
// 默认实例开启反向代理信任：既有用例靠 X-Forwarded-For 模拟不同来源 IP，
// 只有把 127.0.0.1 列为受信代理时 XFF 才会被采信。
process.env.COLLAB_OS_TRUST_PROXY = '1'
process.env.COLLAB_OS_TRUSTED_PROXY_IPS = '127.0.0.1,::1'

const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const WebSocket = require('ws')
// 保留整个模块对象：除 main 外还需要 hashPassword / verifyPassword / __rooms 等可观测接口
const serverModule = require('./server.js')
const { main } = serverModule

const HOST = '127.0.0.1'

/**
 * 以指定环境变量重新加载 server.js 模块。
 * server.js 的所有可调参数都是模块级常量（加载时读取环境变量），
 * 因此换配置必须清掉 require.cache 后重新 require，才能拿到新的常量。
 */
function loadFreshServer(env) {
  const saved = {}
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key]
    if (env[key] === undefined) delete process.env[key]
    else process.env[key] = String(env[key])
  }
  delete require.cache[require.resolve('./server.js')]
  const mod = require('./server.js')
  for (const key of Object.keys(saved)) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  return mod
}

/** 启动一个监听随机端口的服务器，返回句柄与实际端口。 */
async function startServer(t) {
  const srv = main({ port: 0, host: HOST, silent: true })
  await once(srv.server, 'listening')
  const port = srv.server.address().port
  t.after(() => srv.close())
  return { srv, port }
}

/** 同上，但使用重新 require 得到的模块实例（用于不同配置）。 */
async function startFreshServer(t, env, mod) {
  const instance = mod || loadFreshServer(env)
  const srv = instance.main({ port: 0, host: HOST, silent: true })
  await once(srv.server, 'listening')
  const port = srv.server.address().port
  t.after(() => srv.close())
  return { srv, port }
}

function wsUrl(port, room, extra = '') {
  // 口令不进 URL：只带 room / name，验证首帧认证协议
  return `ws://${HOST}:${port}/ws?room=${encodeURIComponent(room)}&name=alice${extra}`
}

function openWs(url, opts = {}) {
  return new WebSocket(url, opts)
}

function waitOpen(ws, timeout = 2000) {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) return resolve()
    const timer = setTimeout(() => reject(new Error('open timeout')), timeout)
    ws.once('open', () => { clearTimeout(timer); resolve() })
    ws.once('error', (e) => { clearTimeout(timer); reject(e) })
  })
}

function waitClose(ws, timeout = 2000) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve()
    const timer = setTimeout(resolve, timeout)
    ws.once('close', () => { clearTimeout(timer); resolve() })
  })
}

function nextMessage(ws, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('message timeout')) }, timeout)
    const onMessage = (data) => { cleanup(); resolve(JSON.parse(data.toString())) }
    const onError = (e) => { cleanup(); reject(e) }
    function cleanup() {
      clearTimeout(timer)
      ws.off('message', onMessage)
      ws.off('error', onError)
    }
    ws.on('message', onMessage)
    ws.on('error', onError)
  })
}

function auth(room, password) {
  return JSON.stringify({ type: 'auth', room, password, name: 'alice' })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('Origin 校验：恶意 Origin 握手被拒，同源 Origin 放行', async (t) => {
  const { port } = await startServer(t)
  const room = 'origin-' + Date.now()

  // 恶意 Origin：握手阶段被 socket.destroy()，客户端不会 open
  const bad = openWs(wsUrl(port, room), { origin: 'https://evil.example' })
  const badResult = await new Promise((resolve) => {
    bad.once('open', () => resolve('open'))
    bad.once('error', (e) => resolve('error:' + e.message))
    setTimeout(() => resolve('timeout'), 1500)
  })
  assert.notEqual(badResult, 'open', '恶意 Origin 不应握手成功')
  try { bad.terminate() } catch {}

  // 合法同源 Origin：握手成功，且能完成首帧认证
  const good = openWs(wsUrl(port, room), { origin: `http://${HOST}:${port}` })
  await waitOpen(good)
  good.send(auth(room, 'pw'))
  const msg = await nextMessage(good)
  assert.equal(msg.type, 'auth_ok')
  try { good.close() } catch {}
  await waitClose(good)
})

test('首帧认证：未认证前忽略业务消息，auth_ok 后才同步', async (t) => {
  const { port } = await startServer(t)
  const room = 'auth-' + Date.now()
  const ws = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.10.1.1' } })
  t.after(() => { try { ws.terminate() } catch {} })

  // 持久消息缓冲：auth_ok 与 snapshot 几乎同时到达，逐条 await 会漏掉第二条
  const received = []
  ws.on('message', (d) => { try { received.push(JSON.parse(d.toString())) } catch {} })

  await waitOpen(ws)
  // 未认证直接发 join：不应收到任何房间消息
  ws.send(JSON.stringify({ type: 'join', content: 'hello' }))
  await sleep(300)
  assert.equal(received.length, 0, '未认证前不应收到 snapshot / update')

  // 发首帧 auth：稍等后缓冲里应包含 auth_ok 与 snapshot
  ws.send(auth(room, 'pw'))
  await sleep(300)
  const types = received.map((m) => m.type)
  assert.ok(types.includes('auth_ok'), '应收到 auth_ok，实际: ' + JSON.stringify(types))
  assert.ok(types.includes('snapshot'), '应收到 snapshot，实际: ' + JSON.stringify(types))
})

test('首帧认证：错误口令返回 bad_password 并关闭', async (t) => {
  const { port } = await startServer(t)
  const room = 'badpw-' + Date.now()
  // 先用正确口令创建房间，后续错误口令才会触发校验失败
  const setup = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.10.2.1' } })
  await waitOpen(setup)
  setup.send(auth(room, 'correct'))
  assert.equal((await nextMessage(setup)).type, 'auth_ok')
  setup.close()
  await waitClose(setup)

  const ws = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.10.2.2' } })
  t.after(() => { try { ws.terminate() } catch {} })
  await waitOpen(ws)
  ws.send(auth(room, 'wrong'))
  const msg = await nextMessage(ws)
  assert.equal(msg.type, 'error')
  assert.equal(msg.code, 'bad_password')
})

test('口令失败限流：同一 IP 连续错误达上限后拒绝', async (t) => {
  const { port } = await startServer(t)
  const room = 'limit-' + Date.now()
  const ip = '10.10.3.99'

  // 先用正确口令创建房间
  const setup = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': ip } })
  await waitOpen(setup)
  setup.send(auth(room, 'correct'))
  assert.equal((await nextMessage(setup)).type, 'auth_ok')
  setup.close()
  await waitClose(setup)

  // MAX_AUTH_FAILURES = 10：发 10 次错误口令，每次都返回 bad_password
  for (let i = 0; i < 10; i++) {
    const ws = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': ip } })
    await waitOpen(ws)
    ws.send(auth(room, 'wrong-' + i))
    const msg = await nextMessage(ws)
    assert.equal(msg.type, 'error', `第 ${i + 1} 次应返回 error`)
    assert.equal(msg.code, 'bad_password', `第 ${i + 1} 次应为 bad_password`)
    ws.close()
    await waitClose(ws)
  }

  // 第 11 次：被限流，返回 too_many_attempts
  const ws = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': ip } })
  t.after(() => { try { ws.terminate() } catch {} })
  await waitOpen(ws)
  ws.send(auth(room, 'wrong'))
  const msg = await nextMessage(ws)
  assert.equal(msg.type, 'error')
  assert.equal(msg.code, 'too_many_attempts')
})

test('反向代理信任：轮换 X-Forwarded-For 仍被房间级失败限流拦截', async (t) => {
  // 房间级失败计数与 IP 无关：即使攻击者轮换 XFF，也会被同一个房间的失败预算拦住。
  const { port } = await startFreshServer(t, {
    COLLAB_OS_TRUST_PROXY: '1',
    COLLAB_OS_TRUSTED_PROXY_IPS: '127.0.0.1,::1',
    COLLAB_OS_MAX_AUTH_FAILURES: '10',
    COLLAB_OS_MAX_ROOM_AUTH_FAILURES: '3'
  })
  const room = 'rotate-' + Date.now()

  // 先用正确口令创建房间
  const setup = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.0.0.1' } })
  await waitOpen(setup)
  setup.send(auth(room, 'correct'))
  assert.equal((await nextMessage(setup)).type, 'auth_ok')
  setup.close()
  await waitClose(setup)

  // 每次换一个 XFF（模拟 IP 轮换），连续错误口令
  for (let i = 0; i < 3; i++) {
    const ws = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': `10.0.0.${10 + i}` } })
    await waitOpen(ws)
    ws.send(auth(room, 'wrong-' + i))
    const msg = await nextMessage(ws)
    assert.equal(msg.code, 'bad_password', `第 ${i + 1} 次应返回 bad_password`)
    ws.close()
    await waitClose(ws)
  }

  // 第 4 次：房间级失败预算已耗尽，即便换了 IP 也要被拒
  const ws = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.0.0.99' } })
  t.after(() => { try { ws.terminate() } catch {} })
  await waitOpen(ws)
  ws.send(auth(room, 'wrong'))
  const msg = await nextMessage(ws)
  assert.equal(msg.type, 'error')
  assert.equal(msg.code, 'too_many_attempts')
})

test('反向代理信任：未开启 COLLAB_OS_TRUST_PROXY 时 X-Forwarded-For 被忽略', async (t) => {
  // 不开启信任代理：所有连接的来源都退化为 socket 地址，
  // 轮换 XFF 无法绕过按「真实 IP + 房间」的失败计数。
  const { port } = await startFreshServer(t, {
    COLLAB_OS_TRUST_PROXY: undefined,
    COLLAB_OS_TRUSTED_PROXY_IPS: undefined,
    COLLAB_OS_MAX_AUTH_FAILURES: '3',
    COLLAB_OS_MAX_ROOM_AUTH_FAILURES: '100'
  })
  const room = 'noxff-' + Date.now()

  const setup = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.1.0.1' } })
  await waitOpen(setup)
  setup.send(auth(room, 'correct'))
  assert.equal((await nextMessage(setup)).type, 'auth_ok')
  setup.close()
  await waitClose(setup)

  // 交替使用两个不同的 XFF：错误口令仍累计到同一个「真实 IP + 房间」计数上
  for (let i = 0; i < 3; i++) {
    const ws = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': i % 2 === 0 ? '10.1.0.2' : '10.1.0.3' } })
    await waitOpen(ws)
    ws.send(auth(room, 'wrong-' + i))
    const msg = await nextMessage(ws)
    assert.equal(msg.code, 'bad_password', `第 ${i + 1} 次应返回 bad_password`)
    ws.close()
    await waitClose(ws)
  }

  // 第 4 次：若 XFF 被采信则每个 IP 只有 1 次失败、不会被拦；被忽略则一定被拦
  const ws = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.1.0.4' } })
  t.after(() => { try { ws.terminate() } catch {} })
  await waitOpen(ws)
  ws.send(auth(room, 'wrong'))
  const msg = await nextMessage(ws)
  assert.equal(msg.type, 'error')
  assert.equal(msg.code, 'too_many_attempts')
})

test('反向代理信任：信任 CIDR 命中时采信 X-Forwarded-For，失败计数按来源 IP 分桶', async (t) => {
  // 受信代理名单用 CIDR 表达（127.0.0.0/8 覆盖测试用的回环来源）。
  // 采信 XFF 后，不同 XFF 落到不同的「真实 IP + 房间」计数桶里。
  const { port } = await startFreshServer(t, {
    COLLAB_OS_TRUST_PROXY: '1',
    COLLAB_OS_TRUSTED_PROXY_IPS: '127.0.0.0/8',
    COLLAB_OS_MAX_AUTH_FAILURES: '2',
    COLLAB_OS_MAX_ROOM_AUTH_FAILURES: '100'
  })
  const room = 'cidr-' + Date.now()

  const setup = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.2.0.1' } })
  await waitOpen(setup)
  setup.send(auth(room, 'correct'))
  assert.equal((await nextMessage(setup)).type, 'auth_ok')
  setup.close()
  await waitClose(setup)

  // 同一个 XFF 连续 2 次错误口令：用尽该来源 IP 的失败预算
  for (let i = 0; i < 2; i++) {
    const ws = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.2.0.2' } })
    await waitOpen(ws)
    ws.send(auth(room, 'wrong-' + i))
    const msg = await nextMessage(ws)
    assert.equal(msg.code, 'bad_password', `第 ${i + 1} 次应返回 bad_password`)
    ws.close()
    await waitClose(ws)
  }

  // 换一个 XFF（另一个来源 IP 桶）：不该被上一个桶的失败次数连累
  const other = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.2.0.3' } })
  t.after(() => { try { other.terminate() } catch {} })
  await waitOpen(other)
  other.send(auth(room, 'wrong'))
  const msg = await nextMessage(other)
  assert.equal(msg.type, 'error')
  assert.equal(msg.code, 'bad_password', '换 IP 后不应被其他 IP 的失败计数拦截')

  // 原来的 IP 桶已被用尽：同 IP 再试必须被拦
  const same = openWs(wsUrl(port, room), { headers: { 'X-Forwarded-For': '10.2.0.2' } })
  t.after(() => { try { same.terminate() } catch {} })
  await waitOpen(same)
  same.send(auth(room, 'wrong'))
  const sameMsg = await nextMessage(same)
  assert.equal(sameMsg.type, 'error')
  assert.equal(sameMsg.code, 'too_many_attempts')
})

test('房间回收：TTL 后内容被回收，口令哈希保留，重注册同名房间需口令匹配', async (t) => {
  const { port } = await startFreshServer(t, {
    COLLAB_OS_ROOM_TTL_MS: '200',
    COLLAB_OS_ROOM_NAME_RESERVE_MS: '600000'
  })
  const room = 'ttl-' + Date.now()

  // 写入内容后断开
  const ws = openWs(wsUrl(port, room))
  await waitOpen(ws)
  ws.send(auth(room, 'secret'))
  assert.equal((await nextMessage(ws)).type, 'auth_ok')
  ws.send(JSON.stringify({ type: 'update', content: 'PERSISTENT' }))
  await sleep(100)
  ws.close()
  await waitClose(ws)

  // 等待 TTL 过期 + 回收周期（ROOM_SWEEP_INTERVAL_MS 最小 200ms）
  await sleep(1000)

  // 名字仍在保留期内：用错误口令重新注册必须被拒（防止抢注同名房间）
  const attacker = openWs(wsUrl(port, room))
  await waitOpen(attacker)
  attacker.send(auth(room, 'hijack'))
  const attackerMsg = await nextMessage(attacker)
  assert.equal(attackerMsg.type, 'error')
  assert.equal(attackerMsg.code, 'bad_password')
  attacker.close()
  await waitClose(attacker)

  // 用原口令重新注册：可以进入，但内容已被回收（快照为空）
  const again = openWs(wsUrl(port, room))
  t.after(() => { try { again.terminate() } catch {} })
  await waitOpen(again)
  // auth_ok 与 snapshot 几乎同时到达，用持久缓冲收集，避免漏掉 snapshot
  const received = []
  again.on('message', (d) => { try { received.push(JSON.parse(d.toString())) } catch {} })
  again.send(auth(room, 'secret'))
  await sleep(300)
  const types = received.map((m) => m.type)
  assert.ok(types.includes('auth_ok'), '应收到 auth_ok，实际: ' + JSON.stringify(types))
  const snapshot = received.find((m) => m.type === 'snapshot')
  assert.ok(snapshot, '应收到 snapshot，实际: ' + JSON.stringify(types))
  assert.equal(snapshot.content, '', '房间内容应已在 TTL 后被回收')
})

test('字段长度：超长 name / blockId / label 被截断，非法 color 被丢弃', async (t) => {
  const { port } = await startServer(t)
  const room = 'fields-' + Date.now()

  const longName = 'N'.repeat(300)
  const ws = openWs(wsUrl(port, room))
  t.after(() => { try { ws.terminate() } catch {} })
  await waitOpen(ws)

  const received = []
  ws.on('message', (d) => { try { received.push(JSON.parse(d.toString())) } catch {} })

  ws.send(JSON.stringify({ type: 'auth', room, password: 'pw', name: longName }))
  await sleep(200)
  const peers = received.find((m) => m.type === 'peers')
  assert.ok(peers, '应收到 peers 广播')
  assert.ok(peers.peers.length > 0, 'peers 不应为空')
  assert.equal(peers.peers[0].length, 32, 'name 应被截断到 32 字符')

  received.length = 0
  const longBlockId = 'B'.repeat(300)
  const longLabel = 'L'.repeat(300)
  ws.send(JSON.stringify({ type: 'lock', blockId: longBlockId, label: longLabel, color: 'not-a-color' }))
  await sleep(200)
  const locksState = received.find((m) => m.type === 'locks_state')
  assert.ok(locksState, '应收到 locks_state 广播')
  const lock = locksState.locks[0]
  assert.equal(lock.blockId.length, 128, 'blockId 应被截断到 128 字符')
  assert.equal(lock.label.length, 64, 'label 应被截断到 64 字符')
  assert.equal(lock.color, '', '非法 color 应被丢弃')
})

test('房间级 update 预算：超出预算的更新被丢弃', async (t) => {
  const { port } = await startFreshServer(t, {
    COLLAB_OS_ROOM_UPDATES_PER_WINDOW: '3'
  })
  const room = 'budget-' + Date.now()

  const a = openWs(wsUrl(port, room))
  await waitOpen(a)
  a.send(auth(room, 'pw'))
  assert.equal((await nextMessage(a)).type, 'auth_ok')

  const b = openWs(wsUrl(port, room))
  await waitOpen(b)
  b.send(auth(room, 'pw'))
  assert.equal((await nextMessage(b)).type, 'auth_ok')

  const bUpdates = []
  b.on('message', (d) => {
    try {
      const m = JSON.parse(d.toString())
      if (m.type === 'update') bUpdates.push(m.content)
    } catch {}
  })

  const aErrors = []
  a.on('message', (d) => {
    try {
      const m = JSON.parse(d.toString())
      if (m.type === 'error') aErrors.push(m.code)
    } catch {}
  })

  // 发送 4 次更新：预算为 3，第 4 次应被丢弃
  for (let i = 0; i < 4; i++) {
    a.send(JSON.stringify({ type: 'update', content: 'c' + i }))
    await sleep(50)
  }
  await sleep(200)

  assert.equal(bUpdates.length, 3, '房间只应接受 3 次更新，实际: ' + bUpdates.length)
  assert.ok(
    aErrors.includes('room_update_budget_exceeded'),
    '第 4 次更新应返回 room_update_budget_exceeded，实际: ' + JSON.stringify(aErrors)
  )

  try { a.close(); b.close() } catch {}
})

test('未认证连接：同一来源 IP 的并发未认证连接数超限时直接断开', async (t) => {
  const { port } = await startFreshServer(t, {
    COLLAB_OS_MAX_UNAUTH_CONNS_PER_IP: '3',
    COLLAB_OS_MAX_CONN_RATE_PER_IP: '100'
  })
  const room = 'unauth-' + Date.now()

  // 同时建立 6 条未认证连接（连上后不发 auth）：前 3 条应成功握手，其余被服务器断开
  const socks = []
  const opened = []
  const closed = []
  for (let i = 0; i < 6; i++) {
    const ws = openWs(wsUrl(port, room))
    socks.push(ws)
    ws.on('open', () => opened.push(i))
    ws.on('close', () => closed.push(i))
    ws.on('error', () => {})
  }
  t.after(() => { for (const ws of socks) { try { ws.terminate() } catch {} } })
  await sleep(1200)

  assert.equal(opened.length, 3, '最多允许 3 条并发未认证连接，实际: ' + opened.length)
  assert.ok(closed.length >= 3, '超出上限的连接应被断开，实际关闭: ' + closed.length)
})

// —— 口令 KDF（scrypt）与广播背压 ————————————————————————————————————

test('口令哈希：scrypt 格式，同口令不同房间的盐与哈希都不同', async (t) => {
  const { port } = await startServer(t)
  const roomA = 'kdf-a-' + Date.now()
  const roomB = 'kdf-b-' + Date.now()
  const password = 'same-password'

  // 两个房间用同一个口令
  for (const room of [roomA, roomB]) {
    const ws = openWs(wsUrl(port, room))
    t.after(() => { try { ws.terminate() } catch {} })
    await waitOpen(ws)
    ws.send(auth(room, password))
    assert.equal((await nextMessage(ws)).type, 'auth_ok')
  }

  // 从服务端房间表取回两间房的盐与哈希（哈希里已内嵌盐，可直接解出比对）
  const rooms = serverModule.__rooms
  const a = rooms.get(roomA)
  const b = rooms.get(roomB)
  assert.ok(a && b, '两个房间都应存在')

  assert.match(a.passwordHash, /^scrypt\$/, '哈希应为 scrypt$ 前缀格式')
  assert.match(b.passwordHash, /^scrypt\$/, '哈希应为 scrypt$ 前缀格式')

  // 盐必须逐房间独立
  assert.notDeepEqual(a.passwordSalt, b.passwordSalt, '不同房间的盐不应相同')
  assert.equal(a.passwordSalt.length, 16, '盐应为 16 字节')
  assert.equal(b.passwordSalt.length, 16, '盐应为 16 字节')

  // 同一口令在不同房间产生不同哈希（否则可跨房间做彩虹表关联）
  assert.notEqual(a.passwordHash, b.passwordHash, '不同房间的哈希不应相同')

  // 哈希串内嵌的盐必须与房间状态里存的盐一致
  const saltFromHash = Buffer.from(a.passwordHash.split('$')[1], 'base64')
  assert.deepEqual(saltFromHash, a.passwordSalt, '哈希内嵌盐应与房间状态的盐一致')
})

test('口令哈希：旧格式（无 scrypt$ 前缀）的凭据仍可验证，错误口令被拒', async (t) => {
  const { port } = await startServer(t)
  const room = 'legacy-' + Date.now()
  const password = 'legacy-password'

  // 旧实现产出的是纯 64 位 hex（无 scrypt$ 前缀），且口令哈希只在内存里。
  // 这里模拟「同一进程运行期内仍存活的旧房间」：直接把旧格式哈希塞进房间表。
  const legacyHash = serverModule.legacyHashPassword(password)
  assert.equal(legacyHash.length, 64, '旧格式哈希应为 64 位 hex')
  assert.ok(!legacyHash.startsWith('scrypt$'), '旧格式哈希不应带 scrypt$ 前缀')

  const state = {
    passwordHash: legacyHash,
    content: '',
    clients: new Set(),
    meta: new Map(),
    locks: new Map(),
    emptySince: 0,
    updateWindowStart: Date.now(),
    updateCountInWindow: 0
  }
  serverModule.__rooms.set(room, state)
  t.after(() => { serverModule.__rooms.delete(room) })

  // 旧口令仍能通过验证
  const ok = openWs(wsUrl(port, room))
  t.after(() => { try { ok.terminate() } catch {} })
  await waitOpen(ok)
  ok.send(auth(room, password))
  assert.equal((await nextMessage(ok)).type, 'auth_ok', '旧格式口令应仍能登录')

  // 错误口令仍被拒
  const bad = openWs(wsUrl(port, room))
  t.after(() => { try { bad.terminate() } catch {} })
  await waitOpen(bad)
  bad.send(auth(room, 'wrong-password'))
  const msg = await nextMessage(bad)
  assert.equal(msg.type, 'error')
  assert.equal(msg.code, 'bad_password')
})

test('口令哈希：scrypt 口令可验证，错误口令被拒', async (t) => {
  const { port } = await startServer(t)
  const room = 'scrypt-' + Date.now()
  const password = 'scrypt-password'

  const ws = openWs(wsUrl(port, room))
  t.after(() => { try { ws.terminate() } catch {} })
  await waitOpen(ws)
  ws.send(auth(room, password))
  assert.equal((await nextMessage(ws)).type, 'auth_ok')

  // 房间状态里存的是 scrypt$ 格式，且可独立校验通过
  const stored = serverModule.__rooms.get(room).passwordHash
  assert.match(stored, /^scrypt\$/)
  assert.equal(await serverModule.verifyPassword(password, stored), true, '正确口令应校验通过')
  assert.equal(await serverModule.verifyPassword('wrong', stored), false, '错误口令应校验失败')

  // 错误口令连接被拒
  const bad = openWs(wsUrl(port, room))
  t.after(() => { try { bad.terminate() } catch {} })
  await waitOpen(bad)
  bad.send(auth(room, 'wrong-password'))
  const msg = await nextMessage(bad)
  assert.equal(msg.type, 'error')
  assert.equal(msg.code, 'bad_password')
})

test('口令哈希：并发加入同一新房间的客户端共享同一房间状态', async (t) => {
  // scrypt 是异步 KDF：口令校验期间会 await，若「查房间→建房间」不加锁，
  // 并发连接会各自建一份房间状态，后到的覆盖先到的，先到的客户端被孤立。
  const { port } = await startServer(t)
  const room = 'concurrent-' + Date.now()

  const join = (password) => new Promise((resolve, reject) => {
    const ws = openWs(wsUrl(port, room))
    const timer = setTimeout(() => reject(new Error('join timeout')), 5000)
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString())
      if (m.type === 'auth_ok') {
        clearTimeout(timer)
        resolve(ws)
      }
    })
    ws.on('open', () => ws.send(auth(room, password)))
    t.after(() => { try { ws.terminate() } catch {} })
  })

  const [a, b] = await Promise.all([join('pw'), join('pw')])
  assert.ok(a && b)

  const state = serverModule.__rooms.get(room)
  assert.ok(state, '房间应存在')
  assert.equal(state.clients.size, 2, '两个客户端应在同一房间状态里，实际: ' + state.clients.size)
  assert.equal(state.meta.size, 2, '两个客户端都应登记了 meta')

  // 内容必须互通（若状态分裂，B 收不到 A 的 update）
  const received = new Promise((resolve) => {
    b.on('message', (d) => {
      const m = JSON.parse(d.toString())
      if (m.type === 'update') resolve(m.content)
    })
  })
  a.send(JSON.stringify({ type: 'update', content: 'SHARED' }))
  const content = await Promise.race([
    received,
    sleep(2000).then(() => 'TIMEOUT')
  ])
  assert.equal(content, 'SHARED', '并发加入的客户端之间内容应互通')
})

test('广播背压：bufferedAmount 超过 4MB 的慢消费者被断开（1013 slow consumer）', async () => {
  const room = 'slow-' + Date.now()
  const { MAX_CLIENT_BUFFERED_BYTES, SLOW_CONSUMER_CLOSE_CODE } = serverModule.__constants
  assert.equal(MAX_CLIENT_BUFFERED_BYTES, 4 * 1024 * 1024, '阈值应为 4MB')
  assert.equal(SLOW_CONSUMER_CLOSE_CODE, 1013, '断开码应为 1013')

  const before = serverModule.getSlowConsumerDisconnects()

  // 假客户端：bufferedAmount 超过阈值，send/close 都被 stub 掉
  const closed = []
  let sendCalls = 0
  const slowClient = {
    readyState: 1, // WebSocket.OPEN
    get bufferedAmount() { return MAX_CLIENT_BUFFERED_BYTES + 1 },
    send() { sendCalls++ },
    close(code, reason) { closed.push({ code, reason }) }
  }
  // 正常客户端：bufferedAmount 为 0，不应被断开
  const normalClosed = []
  const normalClient = {
    readyState: 1,
    bufferedAmount: 0,
    send() { sendCalls++ },
    close(code, reason) { normalClosed.push({ code, reason }) }
  }

  const state = {
    passwordHash: '',
    content: '',
    clients: new Set([slowClient, normalClient]),
    meta: new Map(),
    locks: new Map(),
    emptySince: 0,
    updateWindowStart: Date.now(),
    updateCountInWindow: 0
  }
  serverModule.__rooms.set(room, state)
  try {
    serverModule.__broadcastToRoom(room, { type: 'update', content: 'x' })
  } finally {
    serverModule.__rooms.delete(room)
  }

  // 慢消费者被断开，close code 1013，reason 形如 "slow consumer"
  assert.equal(closed.length, 1, '慢消费者应被断开一次，实际: ' + closed.length)
  assert.equal(closed[0].code, 1013, '断开码应为 1013')
  assert.equal(closed[0].reason, 'slow consumer')

  // 正常客户端不受影响
  assert.equal(normalClosed.length, 0, '正常客户端不应被断开')

  // 计数器递增
  assert.equal(
    serverModule.getSlowConsumerDisconnects(),
    before + 1,
    'slowConsumerDisconnects 计数器应递增'
  )
})
