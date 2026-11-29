// @vitest-environment node
// contextMenuTableI18n.test.ts — 表格右键菜单文案的中英文完整性
//
// 背景：表格右键菜单新增了 4 项插入操作 + 1 个禁用提示 + 2 个删除项 tooltip。
// 这些文案必须中英文一一对应，否则英文界面会出现「半中半英」的菜单。
//
// 用 tLocale 做断言：它是确定性的取词入口（不依赖 localStorage 的当前语言），
// 顺带验证取词链路本身可用。

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tLocale } from '../i18n'

const TABLE_KEYS = [
  'ctx.table.deleteRow',
  'ctx.table.deleteColumn',
  'ctx.table.deleteRow.tip',
  'ctx.table.deleteColumn.tip',
  'ctx.table.addRowAbove',
  'ctx.table.addRowBelow',
  'ctx.table.addColumnLeft',
  'ctx.table.addColumnRight',
  'ctx.table.addRowAboveDisabled',
] as const

describe('表格右键菜单 i18n', () => {
  it('所有表格菜单键在中英文下都能取到词', () => {
    for (const key of TABLE_KEYS) {
      const zh = tLocale('zh', key)
      const en = tLocale('en', key)
      expect(zh, `zh 缺少 ${key}`).toBeTruthy()
      expect(en, `en 缺少 ${key}`).toBeTruthy()
      // 取不到词时 tLocale 会回退成键名本身，据此可识别「键不存在」
      expect(zh, `zh 回退成键名: ${key}`).not.toBe(key)
      expect(en, `en 回退成键名: ${key}`).not.toBe(key)
    }
  })

  it('中英文文案互不相同（避免漏翻译直接复制中文）', () => {
    for (const key of TABLE_KEYS) {
      expect(tLocale('en', key), `en 未翻译 ${key}`).not.toBe(tLocale('zh', key))
    }
  })

  it('中文文案符合预期', () => {
    expect(tLocale('zh', 'ctx.table.addRowAbove')).toBe('添加行（上方）')
    expect(tLocale('zh', 'ctx.table.addRowBelow')).toBe('添加行（下方）')
    expect(tLocale('zh', 'ctx.table.addColumnLeft')).toBe('添加列（左侧）')
    expect(tLocale('zh', 'ctx.table.addColumnRight')).toBe('添加列（右侧）')
    expect(tLocale('zh', 'ctx.table.addRowAboveDisabled')).toBe('表头行上方无法添加行')
    expect(tLocale('zh', 'ctx.table.deleteRow.tip')).toBe('删除当前单元格所在行')
    expect(tLocale('zh', 'ctx.table.deleteColumn.tip')).toBe('删除当前单元格所在列')
  })

  it('英文文案符合预期', () => {
    expect(tLocale('en', 'ctx.table.addRowAbove')).toBe('Add Row Above')
    expect(tLocale('en', 'ctx.table.addRowBelow')).toBe('Add Row Below')
    expect(tLocale('en', 'ctx.table.addColumnLeft')).toBe('Add Column Left')
    expect(tLocale('en', 'ctx.table.addColumnRight')).toBe('Add Column Right')
    expect(tLocale('en', 'ctx.table.addRowAboveDisabled')).toBe('Cannot add a row above the header row')
    expect(tLocale('en', 'ctx.table.deleteRow.tip')).toBe('Delete the row containing the current cell')
    expect(tLocale('en', 'ctx.table.deleteColumn.tip')).toBe('Delete the column containing the current cell')
  })

  it('菜单源码中的兜底文案与 i18n 一致（防止切换语言后仍显示硬编码中文）', () => {
    const mainPath = fileURLToPath(new URL('../main.ts', import.meta.url))
    const src = readFileSync(mainPath, 'utf8')
    expect(src).toContain("t('ctx.table.addRowAbove') || '添加行（上方）'")
    expect(src).toContain("t('ctx.table.addRowBelow') || '添加行（下方）'")
    expect(src).toContain("t('ctx.table.addColumnLeft') || '添加列（左侧）'")
    expect(src).toContain("t('ctx.table.addColumnRight') || '添加列（右侧）'")
    expect(src).toContain("t('ctx.table.addRowAboveDisabled') || '表头行上方无法添加行'")
    // 删除项 tooltip 也必须走 i18n，不得残留硬编码中文
    expect(src).toContain("t('ctx.table.deleteRow.tip') || '删除当前单元格所在行'")
    expect(src).toContain("t('ctx.table.deleteColumn.tip') || '删除当前单元格所在列'")
  })
})
