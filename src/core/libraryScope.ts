// 库根选择与动态 fs scope 授权（2026-12 安全审计 R-1.3）
//
// 背景：库的「根目录」决定了 Rust 侧 ensure_path_in_library_scope 的校验范围，
// 也决定了 Tauri fs 插件（@tauri-apps/plugin-fs）的动态授权范围。
// 过去前端用 plugin-dialog 的 open({directory:true}) 选目录，再把路径交给
// grant_fs_scope —— 这意味着**渲染层可以指定任意目录当库根**，
// 于是整套范围校验形同虚设（自我授权全盘读写）。
//
// 现在改成：目录选择发生在 **Rust 侧**（命令 pick_library_root 内部弹原生对话框），
// Rust 侧只把「用户确实选过的路径」登记进已授权集合；
// grant_fs_scope 只接受已登记的路径。
//
// 本模块只做三件事：
//   1. 调 Rust 命令 pick_library_root（弹原生对话框 → 返回库根路径）；
//   2. 维护本地缓存（供 UI 立即显示，不等 Rust 往返）；
//   3. 把选中的库根交给调用方，由调用方完成「切库」流程。
//
// 注意：不要在这里直接调 grant_fs_scope —— 切库时 libraryConfig.setLibraryScopeCache
// 会统一调用它（那是「从已授权集合回填当前库根」的正确时机）。

import { invoke } from '@tauri-apps/api/core'

/** pick_library_root 的返回：用户选定的库根绝对路径；取消为 null。 */
export type PickedLibraryRoot = string | null

/** Rust 命令返回的形状（snake_case → camelCase 由 serde 处理）。 */
interface PickLibraryRootResult {
  root?: string | null
}

/**
 * 打开原生目录选择框选定库根。
 *
 * 返回用户选定的库根绝对路径；用户取消对话框时返回 null。
 * 失败（命令不存在 / Rust 侧拒绝）时抛出错误，由调用方决定如何提示。
 *
 * @param suggested 对话框的初始目录（可选）。它**不构成授权**——
 *   真正的授权来自用户在原生对话框里的确认动作；这里只是方便用户
 *   「重新授权同一个库」时不用重新翻目录。
 */
export async function pickLibraryRoot(suggested?: string | null): Promise<PickedLibraryRoot> {
  try {
    const res = await invoke<PickLibraryRootResult | string | null>('pick_library_root', {
      suggested: suggested ? String(suggested) : null,
    })
    if (res == null) return null
    if (typeof res === 'string') return res.trim() || null
    const root = typeof res.root === 'string' ? res.root.trim() : ''
    return root || null
  } catch (e) {
    // 原生对话框被取消时 Rust 返回 Ok(None)，不会走到这里；
    // 走到这里说明是真错误（权限 / 后端异常），交给调用方处理。
    throw e
  }
}

/**
 * 把已选定的库根登记到 Rust 的已授权集合并切换当前库根。
 *
 * 说明：pick_library_root 内部已经完成了登记 + 当前库根切换；
 * 这个函数用于「用户此前已选过、现在只是要切回去」的路径
 * —— 例如 store 里恢复的库根。
 *
 * 失败（目录未经原生对话框授权）时返回 false，不抛异常：
 * 调用方通常只是想确保 scope 是通的，失败时静默降级即可。
 */
export async function ensureLibraryRootAuthorized(root: string | null | undefined): Promise<boolean> {
  const p = String(root || '').trim()
  if (!p) return false
  try {
    await invoke('grant_fs_scope', { path: p })
    return true
  } catch {
    return false
  }
}

/** 库根未被授权时派发的 DOM 事件（detail = { root }）。 */
export const LIBRARY_SCOPE_DENIED_EVENT = 'flymd:libraryScope:denied'
