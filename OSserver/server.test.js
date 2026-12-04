// OSserver 端到端测试：用真实 ws 客户端连接真实启动的服务器，验证
//   1) Origin 校验（恶意 Origin 握手被拒、同源放行）
//   2) 口令失败限流（连续错误达上限后拒绝）
//   3) 首帧认证（未认证前忽略业务消息、正确口令 auth_ok、错误口令 bad_password）
//
// 注意：server.js 的 PASSWORD_SALT 等常量在模块加载时读取环境变量，
// 必须在 require 之前设置测试盐。node --test 每个测试文件独立进程，互不干扰。

'use strict'

process.env.COLLAB_OS_PASSWORD_SALT = 'e2e-test-only-salt-not-a-real-secret'

const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const WebSocket = require('ws')
const { main } = require('./server.js')

const HOST = '127.0.0.1'

/** 启动一个监听随机端口的服务器，返回句柄与实际端口。 */
async function startServer(t) {
  const srv = main({ port: 0, host: HOST, silent: true })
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
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(received.length, 0, '未认证前不应收到 snapshot / update')

  // 发首帧 auth：稍等后缓冲里应包含 auth_ok 与 snapshot
  ws.send(auth(room, 'pw'))
  await new Promise((r) => setTimeout(r, 300))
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
