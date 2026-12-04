// 协同插件：移除硬编码官方服务器/房间/口令 + 首帧 auth 协议回归测试。
//
// 威胁模型：此前 main.js 顶部写死了官方 wss 地址、房间号与共享口令，
// 任一用户安装插件即获得该共享凭据；口令还随 URL 进入反代访问日志与浏览器历史。
// 这里做源码级守卫，防止硬编码或 URL 传口令回退。

import { describe, it, expect } from 'vitest'

const FS_SPEC = 'node:fs'
let fsMod: any = null
async function getFs(): Promise<any> {
  if (!fsMod) fsMod = await import(/* @vite-ignore */ FS_SPEC)
  return fsMod
}

const PLUGIN_URL = new URL('../../public/plugins/local-collab-os/main.js', import.meta.url)

async function loadSource(): Promise<string> {
  const fs = await getFs()
  return fs.readFileSync(PLUGIN_URL, 'utf8') as string
}

describe('local-collab-os 无硬编码凭据', () => {
  it('源码中不存在官方服务器地址 / 房间号 / 共享口令常量', async () => {
    const src = await loadSource()
    expect(src).not.toContain('OFFICIAL_SERVER_URL')
    expect(src).not.toContain('OFFICIAL_ROOM_CODE')
    expect(src).not.toContain('OFFICIAL_PASSWORD')
    expect(src).not.toContain('t.hast.one')
    expect(src).not.toContain('wss://')
  })

  it('连接面板不提供官方模式，三项均为必填', async () => {
    const src = await loadSource()
    expect(src).not.toContain('local-collab-mode-official')
    expect(src).not.toContain('officialText.textContent')
    expect(src).toContain('三项均为必填')
  })

  it('旧配置中的官方预设被 normalizeCfg 清空', async () => {
    const src = await loadSource()
    expect(src).toContain('function normalizeCfg(')
    expect(src).toContain("cfg.serverMode !== 'custom'")
    expect(src).toContain("cfg.serverUrl = String(cfg.customServerUrl || '').trim()")
  })
})

describe('local-collab-os 首帧 auth 协议', () => {
  it('WebSocket URL 只带 room 与 name，口令不进 URL', async () => {
    const src = await loadSource()
    const start = src.indexOf('async function startCollab(')
    expect(start).toBeGreaterThan(-1)
    const body = src.slice(start, start + 2500)
    expect(body).toContain("'?room='")
    expect(body).toContain("'&name='")
    expect(body).not.toContain("'&password='")
  })

  it('连接建立后首帧发送 auth，收到 auth_ok 才 join', async () => {
    const src = await loadSource()
    const start = src.indexOf('async function startCollab(')
    const body = src.slice(start, start + 4500)
    expect(body).toContain("type: 'auth'")
    expect(body).toContain('password: pwd')
    expect(body).toContain("msg.type === 'auth_ok'")
    expect(body).toContain("ws.send(JSON.stringify({ type: 'join', content: __COLLAB_LAST__ }))")
    expect(body).toContain('if (!authenticated) return')
  })
})
