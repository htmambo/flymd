// 核心扩展管理：自动安装等（无 UI 依赖）
// 从 main.ts 拆分，负责：
// - 核心扩展状态持久化（如 AI 助手）
// - 启动后自动安装/激活核心扩展

import type { Store } from '@tauri-apps/plugin-store'
import {
  loadInstalledPlugins,
  installPluginFromGitCore,
  type InstalledPlugin,
} from './runtime'
import { logInfo } from '../core/logger'
import market from '../../index.json'

// pending  = 从未询问过用户是否同意安装（首次启动态）
// approved = 用户已明确同意，可以自动安装
// installed= 已安装
// blocked  = 用户拒绝 / 预先禁用，永不再询问
type CoreExtensionState = 'pending' | 'approved' | 'installed' | 'blocked'

const CORE_EXT_STATE_KEY = 'coreExtensions:autoInstall'
export const CORE_AI_EXTENSION_ID = 'ai-assistant'
const CORE_AI_MANIFEST_URL =
  'https://raw.githubusercontent.com/htmambo/flymd/main/public/plugins/ai-assistant/manifest.json'

async function getCoreExtensionStateMap(
  store: Store | null,
): Promise<Record<string, CoreExtensionState>> {
  try {
    if (!store) return {}
    const raw = await store.get(CORE_EXT_STATE_KEY)
    if (raw && typeof raw === 'object') {
      const next: Record<string, CoreExtensionState> = {}
      for (const [key, val] of Object.entries(
        raw as Record<string, unknown>,
      )) {
        if (
          val === 'blocked' ||
          val === 'installed' ||
          val === 'pending' ||
          val === 'approved'
        ) {
          next[key] = val
        }
      }
      return next
    }
  } catch {}
  return {}
}

async function setCoreExtensionStateMap(
  store: Store | null,
  map: Record<string, CoreExtensionState>,
): Promise<void> {
  try {
    if (!store) return
    await store.set(CORE_EXT_STATE_KEY, map)
    await store.save()
  } catch {}
}

async function getCoreExtensionState(
  store: Store | null,
  id: string,
): Promise<CoreExtensionState> {
  const map = await getCoreExtensionStateMap(store)
  return map[id] ?? 'pending'
}

async function setCoreExtensionState(
  store: Store | null,
  id: string,
  state: CoreExtensionState,
): Promise<void> {
  try {
    if (!store) return
    const map = await getCoreExtensionStateMap(store)
    if (map[id] === state) return
    map[id] = state
    await setCoreExtensionStateMap(store, map)
  } catch {}
}

export async function markCoreExtensionBlocked(
  store: Store | null,
  id: string,
): Promise<void> {
  await setCoreExtensionState(store, id, 'blocked')
}

/**
 * 首次启动不再静默安装 AI 助手：必须先取得用户明确同意。
 * - pending 且未安装：调用 requestConsent 弹窗询问；拒绝则写入 blocked，永不再问。
 * - approved：用户已同意，执行安装。
 * - blocked：预先禁用或已拒绝，直接返回。
 * - 已安装：只同步状态。
 *
 * requestConsent 缺省时视为拒绝（fail-closed），避免任何路径绕过同意。
 */
export async function ensureAiAssistantAutoInstall(
  store: Store | null,
  appVersion: string,
  activatePlugin: (p: InstalledPlugin) => Promise<void>,
  requestConsent?: () => Promise<boolean>,
): Promise<void> {
  try {
    if (!store) return
    const state = await getCoreExtensionState(store, CORE_AI_EXTENSION_ID)
    if (state === 'blocked') return

    const installed = await loadInstalledPlugins(store)
    if (installed[CORE_AI_EXTENSION_ID]) {
      if (state !== 'installed') {
        await setCoreExtensionState(store, CORE_AI_EXTENSION_ID, 'installed')
      }
      return
    }

    if (state === 'pending') {
      let consent = false
      try {
        consent = requestConsent ? await requestConsent() : false
      } catch {
        consent = false
      }
      if (!consent) {
        await setCoreExtensionState(store, CORE_AI_EXTENSION_ID, 'blocked')
        try {
          logInfo('用户拒绝安装 AI 助手，已记住选择，不再询问')
        } catch {}
        return
      }
      await setCoreExtensionState(store, CORE_AI_EXTENSION_ID, 'approved')
    }

    const expectedSha256 = market.items.find(item => item.id === CORE_AI_EXTENSION_ID)?.install.sha256
    if (!expectedSha256) throw new Error('缺少 AI 助手扩展摘要')
    const rec = await installPluginFromGitCore(
      CORE_AI_MANIFEST_URL,
      { expectedSha256 },
      { appVersion, store },
    )
    await activatePlugin(rec)
    await setCoreExtensionState(store, CORE_AI_EXTENSION_ID, 'installed')
    try {
      logInfo('AI 助手扩展已安装（用户已同意）')
    } catch {}
  } catch (error) {
    console.warn('[CoreExt] 自动安装 AI 助手失败', error)
  }
}

/** 重新询问并启用 AI 助手自动安装（供设置面板“恢复核心扩展”入口使用）。 */
export async function resetCoreExtensionConsent(
  store: Store | null,
  id: string,
): Promise<void> {
  await setCoreExtensionState(store, id, 'pending')
}

export async function ensureCoreExtensionsAfterStartup(
  store: Store | null,
  appVersion: string,
  activatePlugin: (p: InstalledPlugin) => Promise<void>,
  requestConsent?: () => Promise<boolean>,
): Promise<void> {
  await ensureAiAssistantAutoInstall(store, appVersion, activatePlugin, requestConsent)
}

