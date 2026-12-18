import type { TabDocument } from '../tabs/types'

export interface SaveSnapshot {
  tab: TabDocument | null
  originalPath: string | null
  path: string
  content: string
  revision: number
}

let revision = 0
const pending = new Map<string, Promise<void>>()

// 同一文档的另存为、自动保存和手动保存按请求顺序提交。失败只影响本次请求。
export async function queueSave(
  tab: TabDocument | null,
  originalPath: string | null,
  path: string,
  content: string,
  commit: (snapshot: SaveSnapshot) => Promise<void>,
): Promise<void> {
  const snapshot = { tab, originalPath, path, content, revision: ++revision }
  const keys = ['path:' + path.replace(/\\/g, '/'), 'tab:' + (tab?.id ?? 'startup')]
  const previous = keys.map(key => pending.get(key))
  const job = Promise.allSettled(previous).then(() => commit(snapshot))
  for (const key of keys) pending.set(key, job)
  try {
    await job
  } finally {
    for (const key of keys) {
      if (pending.get(key) === job) pending.delete(key)
    }
  }
}
