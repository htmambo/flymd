import { expect, it, vi } from 'vitest'
import { createOpenFileWatcher } from './openFileWatcher'

it('原子写入失败时复检被抑制的变更，保留外部写入通知', async () => {
  let mtimeMs = 1
  const changed = vi.fn()
  const size = 4 * 1024 * 1024
  const watcher = createOpenFileWatcher({
    stat: async () => ({ mtimeMs, size }),
    watchPathsAbs: async () => () => {},
    logger: { debug: vi.fn(), warn: vi.fn() },
  })
  const path = '/library/note.md'
  watcher.register(path, changed)
  await Promise.resolve()
  await Promise.resolve()
  watcher.beginSelfWrite(path)
  mtimeMs++
  watcher.abortSelfWrite(path)
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(path, 'modified', { mtimeMs, size }))
  expect(await watcher.revalidate(path)).toBe('unchanged')
  watcher.dispose()
})
