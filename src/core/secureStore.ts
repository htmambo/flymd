// 系统钥匙串凭据存储封装。
//
// 敏感凭据（S3 AK/SK、WebDAV 密码、图床 token、AI key）不再以明文写入
// flymd-settings.json / 库内 local.json。实际值存系统钥匙串（macOS Keychain /
// Windows Credential Manager / Linux Secret Service），配置文件里只留空间标识。
//
// 读取策略（向后兼容）：钥匙串优先；钥匙串没有时回退到传入的旧明文值，
// 并在迁移成功后把配置里的明文清空（下次不再落盘）。
//
// 本模块只依赖 @tauri-apps/api/core 的 invoke；在纯前端测试环境（无 Tauri）
// 下所有操作降级为 no-op，保证单测不崩。

import { invoke } from '@tauri-apps/api/core'

/** 生成带命名空间的钥匙串 key，避免不同库/不同用途的同名凭据互相覆盖。 */
export function credentialKey(namespace: string, field: string, id = ''): string {
  const parts = ['flymd', namespace, field]
  if (id) parts.push(id)
  return parts.join(':')
}

/** 是否运行在 Tauri 环境（invoke 真实可用）。 */
function canInvoke(): boolean {
  return typeof invoke === 'function' && !!(globalThis as any).__TAURI_INTERNALS__
}

/** 从钥匙串读取凭据；不存在或环境不支持时返回 null。 */
export async function getSecret(key: string): Promise<string | null> {
  if (!canInvoke()) return null
  try {
    const v = await invoke<string | null>('secret_get', { key })
    // 空串视为“无值”：钥匙串里存空串没有意义，且能避免测试/异常 mock 下
    // 误把空串当成有效凭据，导致上层把已配置的凭据判为空。
    return typeof v === 'string' && v.length > 0 ? v : null
  } catch {
    return null
  }
}

/** 写入凭据到钥匙串。失败时不抛错（调用方决定是否降级），返回是否成功。 */
export async function setSecret(key: string, value: string): Promise<boolean> {
  if (!canInvoke()) return false
  try {
    await invoke('secret_set', { key, value })
    return true
  } catch {
    return false
  }
}

/** 从钥匙串删除凭据。 */
export async function deleteSecret(key: string): Promise<void> {
  if (!canInvoke()) return
  try {
    await invoke('secret_delete', { key })
  } catch {}
}

/**
 * 读取一个凭据并按需迁移旧明文。
 *
 * @param key 钥匙串 key
 * @param legacyPlaintext 配置里存的旧明文值（可能为空）
 * @returns 实际凭据值（钥匙串值或旧明文）
 *
 * 语义：
 * - 钥匙串有值 → 返回它；若配置里还留着明文，调用方应清空（由 migrateCredential 完成）。
 * - 钥匙串无值且旧明文非空 → 尝试写入钥匙串；成功则返回明文（调用方随后清空配置），
 *   失败则仍返回明文（保留现有行为，避免用户因钥匙串不可用而丢失凭据）。
 */
export async function readCredential(key: string, legacyPlaintext: string): Promise<string> {
  const stored = await getSecret(key)
  if (stored !== null) return stored
  const plain = String(legacyPlaintext ?? '')
  if (!plain) return ''
  await setSecret(key, plain)
  return plain
}

/** 写入凭据：明文值写入钥匙串，返回是否成功。配置里不应再保存明文。 */
export async function writeCredential(key: string, value: string): Promise<boolean> {
  return setSecret(key, value)
}
