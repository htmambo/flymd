// OSserver 口令安全回归测试（源码级守卫）。
//
// OSserver 目录没有 package.json/lockfile，且仓库未安装 ws，无法启动服务做运行时测试。
// 这里用源码断言守住两条已落实的安全约束：
//   1) 口令哈希盐必须显式配置，缺失即 fail-closed 退出；
//   2) 口令不再经 URL query 传递，改为首帧 auth 消息。

import { describe, it, expect } from 'vitest'

const FS_SPEC = 'node:fs'
let fsMod: any = null
async function getFs(): Promise<any> {
  if (!fsMod) fsMod = await import(/* @vite-ignore */ FS_SPEC)
  return fsMod
}

const SERVER_URL = new URL('../../OSserver/server.js', import.meta.url)

async function loadSource(): Promise<string> {
  const fs = await getFs()
  return fs.readFileSync(SERVER_URL, 'utf8') as string
}

describe('OSserver 口令哈希盐 fail-closed', () => {
  it('无硬编码默认盐', async () => {
    const src = await loadSource()
    expect(src).not.toContain("'flymd-os-collab'")
  })

  it('未配置 COLLAB_OS_PASSWORD_SALT 时拒绝启动', async () => {
    const src = await loadSource()
    expect(src).toContain('COLLAB_OS_PASSWORD_SALT')
    expect(src).toContain('if (!PASSWORD_SALT)')
    expect(src).toContain('process.exit(1)')
  })
})

describe('OSserver 口令首帧认证', () => {
  it('口令不进 URL query', async () => {
    const src = await loadSource()
    expect(src).not.toContain('query.password')
    expect(src).not.toContain('String(query.password')
  })

  it('接受首帧 auth、返回 auth_ok、认证超时关闭', async () => {
    const src = await loadSource()
    expect(src).toContain("msg.type === 'auth'")
    expect(src).toContain("type: 'auth_ok'")
    expect(src).toContain("code: 'auth_timeout'")
    expect(src).toContain('if (!authenticated)')
  })

  it('认证通过前忽略业务消息', async () => {
    const src = await loadSource()
    // 有两处 !authenticated：authTimer 回调与消息门禁，取后者
    const start = src.lastIndexOf("if (!authenticated) {")
    expect(start).toBeGreaterThan(-1)
    const body = src.slice(start, start + 200)
    expect(body).toContain("msg.type === 'auth'")
    expect(body).toContain('return')
  })
})
