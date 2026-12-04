// 系统钥匙串封装测试：纯前端环境（无 Tauri）下必须安全降级，不崩、不误报成功。

import { describe, it, expect } from 'vitest'
import { credentialKey, getSecret, setSecret, deleteSecret, readCredential, writeCredential } from './secureStore'

describe('credentialKey 命名空间', () => {
  it('生成带 flymd 前缀的分层 key', () => {
    expect(credentialKey('s3', 'secretAccessKey', 'lib-1')).toBe('flymd:s3:secretAccessKey:lib-1')
    expect(credentialKey('webdav', 'password')).toBe('flymd:webdav:password')
  })

  it('不同库/用途的 key 互不冲突', () => {
    expect(credentialKey('s3', 'secretAccessKey', 'a')).not.toBe(credentialKey('s3', 'secretAccessKey', 'b'))
    expect(credentialKey('s3', 'secretAccessKey')).not.toBe(credentialKey('webdav', 'secretAccessKey'))
  })
})

describe('无 Tauri 环境安全降级', () => {
  it('getSecret 返回 null', async () => {
    expect(await getSecret('flymd:s3:ak')).toBeNull()
  })

  it('setSecret 返回 false 且不抛错', async () => {
    expect(await setSecret('flymd:s3:ak', 'secret')).toBe(false)
  })

  it('deleteSecret 不抛错', async () => {
    await expect(deleteSecret('flymd:s3:ak')).resolves.toBeUndefined()
  })

  it('readCredential 回退到传入的旧明文', async () => {
    expect(await readCredential('flymd:s3:ak', 'legacy-plaintext')).toBe('legacy-plaintext')
  })

  it('readCredential 空明文返回空串', async () => {
    expect(await readCredential('flymd:s3:ak', '')).toBe('')
  })

  it('writeCredential 返回 false（无钥匙串）', async () => {
    expect(await writeCredential('flymd:s3:ak', 'secret')).toBe(false)
  })
})
