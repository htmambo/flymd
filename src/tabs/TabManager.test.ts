import { describe, it, expect, beforeAll, vi } from 'vitest'
import { queueSave } from '../core/saveCoordinator'
import { TabManager } from './TabManager'
import type { TabManagerHooks } from './TabManager'

// importState → restoreTabState 会调度 requestAnimationFrame，Node 测试环境没有该 API
beforeAll(() => {
  if (typeof globalThis.requestAnimationFrame !== 'function') {
    vi.stubGlobal('requestAnimationFrame', () => 0)
  }
})

/**
 * 构造一组最小可控的 hooks：只关心 dirty / content，其余给无副作用默认值。
 * init() 会据此创建初始活跃标签，exportState() 内部的 saveCurrentTabState()
 * 也会再次从 hooks 读取，因而能精确驱动 dirty tab 的导出行为。
 */
function makeHooks(over: { dirty?: boolean; content?: string } = {}): TabManagerHooks {
  let dirty = over.dirty ?? false
  let content = over.content ?? ''
  let filePath: string | null = null
  return {
    getEditorContent: () => content,
    setEditorContent: (c) => {
      content = c
    },
    getCurrentFilePath: () => filePath,
    setCurrentFilePath: (p) => {
      filePath = p
    },
    getDirty: () => dirty,
    setDirty: (d) => {
      dirty = d
    },
    getMode: () => 'edit',
    setMode: () => {},
    getWysiwygEnabled: () => false,
    setWysiwygEnabled: async () => {},
    getScrollTop: () => 0,
    setScrollTop: () => {},
    getCursorPos: () => ({ line: 1, col: 1 }),
    setCursorPos: () => {},
    refreshTitle: () => {},
    refreshPreview: () => {},
    reloadFile: async () => {},
  }
}

describe('非活动标签按需恢复', () => {
  it('恢复顺序，在首次激活时只读取一次', async () => {
    const tm = new TabManager()
    const hooks = makeHooks({ content: '原文' })
    hooks.setCurrentFilePath('b.md')
    tm.init(hooks)
    const load = vi.fn(async (path: string) => path + ' content')
    for (const [index, path] of ['a.md', 'b.md', 'c.md'].entries()) tm.restoreInactive(path, index, load)
    expect(tm.getTabs().map(tab => tab.filePath)).toEqual(['a.md', 'b.md', 'c.md'])
    expect(load).not.toHaveBeenCalled()
    const [a, b] = tm.getTabs()
    await tm.switchToTab(a.id)
    expect(hooks.getEditorContent()).toBe('a.md content')
    await tm.switchToTab(b.id)
    expect(hooks.getEditorContent()).toBe('原文')
    await tm.switchToTab(a.id)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('延迟读取期间打开其他文件，保留先前标签上的空白草稿', async () => {
    const tm = new TabManager()
    const hooks = makeHooks()
    tm.init(hooks)
    let resolve!: (value: string) => void
    tm.restoreInactive('a.md', 1, () => new Promise<string>(done => { resolve = done }))
    const a = tm.getTabs()[1]
    const switching = tm.switchToTab(a.id)
    const { tab } = tm.openFile('b.md')
    await tm.applyTabState(a.id, { content: '', dirty: true })
    resolve('disk')
    expect(await switching).toBe(false)
    expect(tm.getActiveTab()).toBe(tab)
    await tm.switchToTab(a.id)
    expect(hooks.getEditorContent()).toBe('')
    expect(hooks.getDirty()).toBe(true)
  })

  it('关闭当前标签等待相邻文件时保护新增输入', async () => {
    const tm = new TabManager()
    const hooks = makeHooks()
    tm.init(hooks)
    tm.restoreInactive('b.md', 1, async () => 'B')
    const a = tm.getActiveTab()!
    const closing = tm.closeTab(a.id)
    hooks.setEditorContent('等待期间的编辑')
    hooks.setDirty(true)
    expect(await closing).toBe(false)
    expect(tm.getActiveTab()).toBe(a)
    expect(hooks.getEditorContent()).toBe('等待期间的编辑')
  })
})

describe('异步保存快照', () => {
  it('写入期间继续编辑时保留未保存标记，另存为仍更新路径', async () => {
    const tm = new TabManager()
    const hooks = makeHooks({ dirty: true, content: 'first' })
    tm.init(hooks)
    const writing = queueSave(tm.getActiveTab(), null, 'a.md', 'first', async snapshot => {
      tm.finishSave(snapshot)
    })
    hooks.setEditorContent('second')
    await writing
    expect(hooks.getDirty()).toBe(true)
    expect(tm.getActiveTab()).toMatchObject({ dirty: true, filePath: 'a.md', content: 'second' })
  })

  it('切换标签后只更新原标签', async () => {
    const tm = new TabManager()
    const hooks = makeHooks({ dirty: true, content: 'A' })
    tm.init(hooks)
    const owner = tm.getActiveTab()
    const writing = queueSave(owner, null, 'a.md', 'A', async snapshot => {
      tm.finishSave(snapshot)
    })
    tm.createNewTab()
    hooks.setEditorContent('B')
    hooks.setDirty(true)
    await writing
    expect(owner).toMatchObject({ dirty: false, filePath: 'a.md' })
    expect(hooks.getDirty()).toBe(true)
    expect(hooks.getCurrentFilePath()).toBeNull()
  })

  it('同路径串行写入，失败后可以重试', async () => {
    const events: string[] = []
    const first = queueSave(null, 'a', 'a', '1', async () => {
      await Promise.resolve()
      events.push('fail')
      throw new Error('disk full')
    })
    const next = queueSave(null, 'a', 'a', '2', async () => { events.push('done') })
    await expect(first).rejects.toThrow('disk full')
    await next
    expect(events).toEqual(['fail', 'done'])
  })
})

describe('TabManager.exportState — discard 语义', () => {
  it('默认（向后兼容）：dirty tab 的 content 与 dirty 标记一并导出', () => {
    const tm = new TabManager()
    tm.init(makeHooks({ dirty: true, content: '未保存内容' }))

    const state = tm.exportState()

    expect(state.tabs).toHaveLength(1)
    expect(state.tabs[0].dirty).toBe(true)
    expect(state.tabs[0].content).toBe('未保存内容')
  })

  it('includeDirtyContent:false：dirty tab 的 content 写空、dirty 重置为 false', () => {
    const tm = new TabManager()
    tm.init(makeHooks({ dirty: true, content: '未保存内容' }))

    const state = tm.exportState({ includeDirtyContent: false })

    // 这是修复"放弃更改后下次启动仍恢复内容"语义 bug 的核心保证
    expect(state.tabs[0].content).toBe('')
    expect(state.tabs[0].dirty).toBe(false)
  })

  it('includeDirtyContent:true 显式传入与默认行为一致', () => {
    const tm = new TabManager()
    tm.init(makeHooks({ dirty: true, content: 'X' }))

    const state = tm.exportState({ includeDirtyContent: true })

    expect(state.tabs[0].content).toBe('X')
    expect(state.tabs[0].dirty).toBe(true)
  })

  it('非 dirty tab：两种模式都不持久化 content（已保存文件下次从磁盘加载）', () => {
    const tm = new TabManager()
    tm.init(makeHooks({ dirty: false, content: '已保存内容' }))

    expect(tm.exportState().tabs[0].content).toBe('')
    expect(tm.exportState({ includeDirtyContent: false }).tabs[0].content).toBe('')
  })
})

describe('TabManager.exportStateJSON — 与 exportState 字节等价', () => {
  it('未初始化（空标签）时输出与 JSON.stringify(exportState()) 一致', () => {
    const tm = new TabManager()
    expect(tm.exportStateJSON()).toBe(JSON.stringify(tm.exportState()))
  })

  it('混合标签形态（脏草稿/干净文件/无路径）下逐字节一致', () => {
    const tm = new TabManager()
    const hooks = makeHooks({ dirty: true, content: '未保存草稿'.repeat(200) })
    tm.init(hooks)
    hooks.setDirty(false)
    hooks.setCurrentFilePath('/tmp/a.md')
    tm.openFile('/tmp/a.md')
    hooks.setCurrentFilePath('/tmp/b.md')
    tm.openFile('/tmp/b.md')
    hooks.setCurrentFilePath(null)
    tm.createNewTab()
    hooks.setDirty(true)
    hooks.setEditorContent('无路径草稿')

    expect(tm.exportStateJSON()).toBe(JSON.stringify(tm.exportState()))
    expect(tm.exportStateJSON({ includeDirtyContent: false }))
      .toBe(JSON.stringify(tm.exportState({ includeDirtyContent: false })))
  })

  it('状态无变化时重复调用输出稳定；内容变化后输出随之更新', () => {
    const tm = new TabManager()
    const hooks = makeHooks({ dirty: true, content: 'v1' })
    tm.init(hooks)

    const first = tm.exportStateJSON()
    expect(tm.exportStateJSON()).toBe(first)

    hooks.setEditorContent('v2')
    const second = tm.exportStateJSON()
    expect(second).not.toBe(first)
    expect(JSON.parse(second).tabs[0].content).toBe('v2')
  })
})

describe('TabManager.importState — 活跃标签恢复', () => {
  it('恢复会话后激活的是导出时的活跃标签（tab id 跨会话复用）', async () => {
    // 第一段会话：打开 a/b 两个文件，最终 b 处于激活状态
    const tm1 = new TabManager()
    const hooks1 = makeHooks()
    tm1.init(hooks1)
    hooks1.setCurrentFilePath('/tmp/a.md')
    tm1.openFile('/tmp/a.md')
    hooks1.setCurrentFilePath('/tmp/b.md')
    tm1.openFile('/tmp/b.md')
    expect(tm1.getActiveTab()?.filePath).toBe('/tmp/b.md')

    const state = tm1.exportState()

    // 第二段会话（应用重启）：从持久化快照恢复
    const tm2 = new TabManager()
    tm2.init(makeHooks())
    await tm2.importState(state, async () => '磁盘内容')

    // 修复前：快照中的 tab 没有 id，importState 重新生成 id，
    // activeTabId 永远匹配不上而回落到第一个标签
    expect(tm2.getActiveTabId()).toBe(state.activeTabId)
    expect(tm2.getActiveTab()?.filePath).toBe('/tmp/b.md')
  })

  it('老快照（无 id 字段）兼容：不报错并回落激活第一个标签', async () => {
    const legacy = {
      tabs: [
        { filePath: '/tmp/a.md', content: '', dirty: false, mode: 'edit', wysiwygEnabled: false },
        { filePath: '/tmp/b.md', content: '', dirty: false, mode: 'edit', wysiwygEnabled: false },
      ],
      activeTabId: 'tab_legacy_stale',
    } as any

    const tm = new TabManager()
    tm.init(makeHooks())
    await tm.importState(legacy, async () => '磁盘内容')

    expect(tm.getTabs()).toHaveLength(2)
    expect(tm.getActiveTab()?.filePath).toBe('/tmp/a.md')
  })
})

describe('TabManager.restoreTabState — 所见模式实际状态收敛', () => {
  function savedWysiwygTab() {
    return {
      tabs: [{
        id: 'tab-large',
        filePath: '/tmp/large.md',
        content: '大文档内容',
        dirty: true,
        mode: 'edit',
        wysiwygEnabled: true,
      }],
      activeTabId: 'tab-large',
    } as any
  }

  it('自动启用被守卫拒绝后收敛为 false，重复恢复不再尝试且文档状态不变', async () => {
    const tm = new TabManager()
    const hooks = makeHooks()
    const setWysiwygEnabled = vi.fn(async () => {})
    hooks.setWysiwygEnabled = setWysiwygEnabled
    tm.init(hooks)

    await tm.importState(savedWysiwygTab(), async () => '')

    const tab = tm.getActiveTab()!
    expect(tab.wysiwygEnabled).toBe(false)
    expect(tab.content).toBe('大文档内容')
    expect(tab.filePath).toBe('/tmp/large.md')
    expect(tab.dirty).toBe(true)
    expect(hooks.getEditorContent()).toBe('大文档内容')
    expect(hooks.getDirty()).toBe(true)
    expect(setWysiwygEnabled).toHaveBeenCalledTimes(1)

    await tm.applyTabState(tab.id)
    expect(setWysiwygEnabled).toHaveBeenCalledTimes(1)
  })

  it('小文档自动启用成功后保持 true', async () => {
    const tm = new TabManager()
    const hooks = makeHooks()
    let actual = false
    hooks.getWysiwygEnabled = () => actual
    hooks.setWysiwygEnabled = vi.fn(async (enabled: boolean) => { actual = enabled })
    tm.init(hooks)

    await tm.importState(savedWysiwygTab(), async () => '')

    expect(tm.getActiveTab()?.wysiwygEnabled).toBe(true)
    expect(hooks.setWysiwygEnabled).toHaveBeenCalledWith(true)
  })

  it('恢复等待期间的用户手动开启不被迟到的旧状态覆盖', async () => {
    const tm = new TabManager()
    const hooks = makeHooks()
    let actual = false
    let releaseEnable = () => {}
    const pending = new Promise<void>((resolve) => { releaseEnable = resolve })
    hooks.getWysiwygEnabled = () => actual
    hooks.setWysiwygEnabled = vi.fn(async () => { await pending })
    tm.init(hooks)

    const restoring = tm.importState(savedWysiwygTab(), async () => '')
    expect(hooks.setWysiwygEnabled).toHaveBeenCalledWith(true)
    actual = true
    releaseEnable()
    await restoring

    expect(tm.getActiveTab()?.wysiwygEnabled).toBe(true)
  })
})
