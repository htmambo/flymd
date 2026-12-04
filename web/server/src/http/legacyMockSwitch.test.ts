// legacy-mock 端点环境开关回归测试。
//
// legacy-mock 含无鉴权 AI 代理与内置明文账号，默认必须关闭：
//   - ENABLE_LEGACY_MOCK 未设置/false → 27 个旧端点整体不注册，请求落 404
//   - ENABLE_LEGACY_MOCK=true → 正常注册，端点可达
// 用 Fastify app.inject() 发真实 HTTP 请求验证，不依赖端口监听。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let tmpDir: string

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flymd-legacy-mock-'))
  vi.resetModules()
  vi.stubEnv('NODE_ENV', 'test')
  vi.stubEnv('DATA_DIR', tmpDir)
  // 指向不存在的 dist：跳过静态资源，专注验证后端路由
  vi.stubEnv('WEB_DIST_PATH', path.join(tmpDir, 'nonexistent-dist'))
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

async function makeApp() {
  const { createApp } = await import('./app.js')
  return createApp()
}

/** 一个 legacy-mock 端点（ASR 登录）与一个新增的正规端点（health） */
const LEGACY_URL = '/asr/api/auth/login'
const HEALTH_URL = '/health'

describe('legacy-mock 环境开关', () => {
  it('默认关闭：legacy 端点返回 404，health 仍可用', async () => {
    vi.stubEnv('ENABLE_LEGACY_MOCK', 'false')
    const app = await makeApp()
    const legacy = await app.inject({ method: 'POST', url: LEGACY_URL, payload: {} })
    expect(legacy.statusCode).toBe(404)
    const health = await app.inject({ method: 'GET', url: HEALTH_URL })
    expect(health.statusCode).toBe(200)
    await app.close()
  })

  it('ENABLE_LEGACY_MOCK=true：legacy 端点可达（非 404）', async () => {
    vi.stubEnv('ENABLE_LEGACY_MOCK', 'true')
    const app = await makeApp()
    const legacy = await app.inject({ method: 'POST', url: LEGACY_URL, payload: {} })
    // 端点已注册：即使参数错误也应是 4xx/业务错误，绝不是 404 未注册
    expect(legacy.statusCode).not.toBe(404)
    await app.close()
  })

  it('ENABLE_LEGACY_MOCK=0：按 false 处理，legacy 端点返回 404', async () => {
    vi.stubEnv('ENABLE_LEGACY_MOCK', '0')
    const app = await makeApp()
    const legacy = await app.inject({ method: 'POST', url: LEGACY_URL, payload: {} })
    expect(legacy.statusCode).toBe(404)
    await app.close()
  })

  it('ENABLE_LEGACY_MOCK=非法值：回落到默认 false，legacy 端点返回 404', async () => {
    vi.stubEnv('ENABLE_LEGACY_MOCK', 'maybe')
    const app = await makeApp()
    const legacy = await app.inject({ method: 'POST', url: LEGACY_URL, payload: {} })
    expect(legacy.statusCode).toBe(404)
    await app.close()
  })
})
