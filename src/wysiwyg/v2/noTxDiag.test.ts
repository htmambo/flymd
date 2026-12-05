// @vitest-environment node
// wysiwygNoTxDiag.test.ts — 所见模式源码中不得残留每事务执行的调试代码（perf F-1.1）
//
// 背景：src/wysiwyg/v2/index.ts 的 lm.updated 回调里曾有一段"临时诊断（perf 批次 H4）"：
//   console.error('[tx-diag] updated', ...) + window.__flymdTxDiag 累加
// 生产构建会 drop console，但**全局计数器仍在** —— 每个事务都写一次
// window.__flymdTxDiag，属于纯开销与噪声。
//
// 用源码扫描断言（而不是运行时断言）：这段代码如果被移除，
// 运行时自然测不出差别；只有"源码里不出现这些标识符"才是有效回归防线。
// 顺带防止有人把它挪到别的文件里继续跑。

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const wysiwygDir = here

/** 递归列出目录下的所有 .ts 文件 */
function listTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) out.push(...listTsFiles(p))
    else if (name.endsWith('.ts')) out.push(p)
  }
  return out
}

describe('F-1.1 所见模式调试残留已清理', () => {
  // 排除 *.test.ts：本文件自身为了断言必须提到这些标识符
  const files = listTsFiles(wysiwygDir).filter(f => !f.endsWith('.test.ts'))

  it('目录内存在待检查的源文件（避免扫描路径写错导致空跑通过）', () => {
    expect(files.length).toBeGreaterThan(0)
    expect(files.some(f => f.endsWith('index.ts'))).toBe(true)
  })

  it('src/wysiwyg/v2/ 源码中不再出现 tx-diag', () => {
    const offenders = files.filter(f => readFileSync(f, 'utf8').includes('tx-diag'))
    expect(offenders.map(f => f.replace(here, ''))).toEqual([])
  })

  it('src/wysiwyg/v2/ 源码中不再出现 __flymdTxDiag', () => {
    const offenders = files.filter(f => readFileSync(f, 'utf8').includes('__flymdTxDiag'))
    expect(offenders.map(f => f.replace(here, ''))).toEqual([])
  })

  it('index.ts 中 lm.updated 回调不再写 window 全局计数器', () => {
    const src = readFileSync(join(wysiwygDir, 'index.ts'), 'utf8')
    expect(src).not.toMatch(/__flymdTxDiag/)
    expect(src).not.toMatch(/\[tx-diag\]/)
  })
})
