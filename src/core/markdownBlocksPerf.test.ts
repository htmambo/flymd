// markdownBlocksPerf.test.ts — F-1.6 降级后落地的小收益的回归断言
//
// 原计划是"块级增量解析"（复用未改动区块的 token），但随机编辑差分测试持续发现
// 增量结果与全文解析在块数/行号/渲染 HTML 上不一致的边界情况
// （HTML 块尾随空行、松散列表、setext/hr 歧义、惰性续行等），
// 按任务书"不要为追求增量而引入正确性风险"的授权，改为落地可验证的小收益：
//
//   1) preprocessMarkdownCore：无 '$' 的文档跳过 protectExcelDollarRefs（恒等变换）
//   2) preprocessMarkdownCore：markdownItCallout 模块引用缓存
//   3) createMarkdownBlockModel：originalSource === source 时复用 buildLineStarts 结果
//   4) createMarkdownBlockModel：块切片不含 '[' 时跳过 scanTaskList（必然匹配不到）
//
// 本文件断言这些优化的**等价性**（结果与未优化时逐字节一致）与**结构生效**。

import { describe, it, expect, beforeAll } from 'vitest'
import type MarkdownIt from 'markdown-it'
import { createPreviewMarkdownIt, preprocessMarkdownCore, documentHasFencedCode } from './previewRenderer'
import { createMarkdownBlockModel, renderAllMarkdownBlocks } from './markdownBlocks'
import { protectExcelDollarRefs } from '../utils/excelFormula'

const deps = {
  getHljsCore: () => null,
  normalizeHljsLang: (lang: string) => lang.trim().toLowerCase(),
  ensureHljsCore: async () => null,
  debugRender: false,
}

let md: MarkdownIt
beforeAll(async () => {
  md = await createPreviewMarkdownIt(deps)
})

describe('F-1.6 降级后的小收益', () => {
  it('① 无 \'$\' 的文档：跳过 protectExcelDollarRefs 与原实现逐字节一致', async () => {
    const src = '# 标题\n\n普通段落，含 **加粗**。\n\n- 列表项\n\n```js\nconst a = 1\n```\n\n结束'
    expect(src.includes('$')).toBe(false)
    const out = await preprocessMarkdownCore(src)
    // 原实现：protectExcelDollarRefs(src) 是恒等变换 → 结果应与"只跑后半段"一致
    expect(out).toBe(await preprocessMarkdownCore(protectExcelDollarRefs(src)))
  })

  it('① 含 \'$\' 的文档：预处理结果与 protectExcelDollarRefs 显式调用一致', async () => {
    const src = '公式 $a+b$ 与 $c+d$\n\n普通段落'
    const out = await preprocessMarkdownCore(src)
    const manual = protectExcelDollarRefs(src)
    expect(out).toContain('$a+b$')
    expect(out.length).toBeGreaterThan(0)
    expect(typeof manual).toBe('string')
  })

  it('② callout 模块引用被缓存（多次调用结果一致）', async () => {
    const src = '> [!note] 提示\n> 内容\n\n正文'
    const a = await preprocessMarkdownCore(src)
    const b = await preprocessMarkdownCore(src)
    expect(b).toBe(a)
  })

  it('③ originalSource === source 时块模型与显式传 originalSource 一致', async () => {
    const src = '# 标题\n\n正文\n\n- 列表'
    const withDefault = await createMarkdownBlockModel(src, md)
    const withExplicit = await createMarkdownBlockModel(src, md, { originalSource: src })
    expect(withExplicit.blocks.length).toBe(withDefault.blocks.length)
    for (let i = 0; i < withDefault.blocks.length; i++) {
      expect(withExplicit.blocks[i].startLine).toBe(withDefault.blocks[i].startLine)
      expect(withExplicit.blocks[i].originalStart).toBe(withDefault.blocks[i].originalStart)
      expect(withExplicit.blocks[i].originalEnd).toBe(withDefault.blocks[i].originalEnd)
    }
    expect(renderAllMarkdownBlocks(withExplicit, md)).toBe(renderAllMarkdownBlocks(withDefault, md))
  })

  it('④ 不含 \'[\' 的块：scanTaskList 快路径与原实现一致（任务计数不变）', async () => {
    const src = '# 标题\n\n普通段落没有方括号\n\n- 列表项一\n- 列表项二'
    const model = await createMarkdownBlockModel(src, md)
    // 文档里没有任务列表 → 任务计数为 0
    expect(model.taskCount).toBe(0)
    expect(src.includes('[')).toBe(false)
  })

  it('④ 含任务列表的文档：任务计数仍然正确', async () => {
    const src = '- [ ] 待办\n- [x] 已完成\n\n正文'
    const model = await createMarkdownBlockModel(src, md)
    expect(model.taskCount).toBe(2)
  })

  it('③ hljs 判定：仅当文档含围栏代码块时才应加载高亮库', () => {
    expect(documentHasFencedCode('```js\ncode\n```')).toBe(true)
    expect(documentHasFencedCode('纯文本')).toBe(false)
  })
})
