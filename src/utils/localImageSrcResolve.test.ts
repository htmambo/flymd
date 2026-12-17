import { describe, expect, it } from 'vitest'
import { resolveLibraryRootImageAbsPath } from './localImageSrcResolve'

const libraryRoot = '/Volumes/Workarea/我的文档/笔记/obsidian/笔记'
const currentFilePath = libraryRoot + '/工作/开发任务/短剧收支/数据更新问题及限制2.0.md'

describe('resolveLibraryRootImageAbsPath', () => {
  it.each([
    '/media/tips_unchange_bonus.png',
    'media/tips_unchange_bonus.png',
  ])('按库根解析 Obsidian 图片路径：%s', (src) => {
    expect(resolveLibraryRootImageAbsPath(src, currentFilePath, libraryRoot))
      .toBe(libraryRoot + '/media/tips_unchange_bonus.png')
  })

  it('保留显式文档相对路径的语义', () => {
    expect(resolveLibraryRootImageAbsPath('./media/a.png', currentFilePath, libraryRoot)).toBeNull()
    expect(resolveLibraryRootImageAbsPath('../media/a.png', currentFilePath, libraryRoot)).toBeNull()
  })

  it('当前文档不在库内时不套用库根', () => {
    expect(resolveLibraryRootImageAbsPath('media/a.png', '/tmp/note.md', libraryRoot)).toBeNull()
  })

  it('支持 Windows 库路径并限制 .. 不越出库根', () => {
    expect(resolveLibraryRootImageAbsPath('media\\a.png', 'C:\\Notes\\work\\doc.md', 'C:\\Notes'))
      .toBe('C:\\Notes\\media\\a.png')
    expect(resolveLibraryRootImageAbsPath('/../../media/a.png', currentFilePath, libraryRoot))
      .toBe(libraryRoot + '/media/a.png')
  })
})
