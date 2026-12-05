// 性能基线 fixture：固定规模的文档与文件列表
//
// 目的：让性能 harness（src/perf/bench.ts）在 CI / node 下无头运行，
// 用同一份输入反复测量，得到可比较的基线数字（改动前 vs 改动后）。
//
// 规模取值：
// - 50000 行 Markdown（约 1.4MB）：接近仓库里 "大文档" 阈值之上的真实文档
// - 5000 条文件列表：库侧栏一次全量递归的典型规模

/** 生成一份 5 万行、混合段落/标题/列表/代码块/表格/公式的 Markdown 文档 */
export function makeLargeMarkdown(lines = 50000): string {
  const out: string[] = []
  let i = 0
  // 真实 Markdown 文档里块之间是空行分隔的；这里保持一致，
  // 否则测出来的是"没有块边界的极端输入"，不代表真实负载。
  while (out.length < lines) {
    const kind = i % 10
    if (kind === 0) {
      out.push(`## 第 ${i} 节标题`)
      out.push('')
    } else if (kind === 1) {
      out.push(`这是第 ${i} 段普通正文，包含一些 **加粗** 与 *斜体* 文本，以及 \`inline code\`。`)
      out.push('')
    } else if (kind === 2) {
      out.push(`- 列表项 ${i} 的第一项`)
      out.push(`- 列表项 ${i} 的第二项`)
      out.push('')
    } else if (kind === 3) {
      out.push('```ts')
      out.push(`const value${i}: number = ${i}`)
      out.push('```')
      out.push('')
    } else if (kind === 4) {
      out.push(`> 引用块 ${i} 的内容`)
      out.push('')
    } else if (kind === 5) {
      out.push(`| 列 A | 列 B |`)
      out.push(`| - | - |`)
      out.push(`| ${i} | ${i * 2} |`)
      out.push('')
    } else if (kind === 6) {
      out.push('$$')
      out.push(`x^{${i}} + y^{${i}}`)
      out.push('$$')
      out.push('')
    } else if (kind === 7) {
      out.push(`链接段落 ${i}：[示例](https://example.test/${i})`)
      out.push('')
    } else if (kind === 8) {
      out.push(`![图片 ${i}](images/pic-${i}.png)`)
      out.push('')
    } else {
      out.push(`普通行 ${i}`)
      out.push('')
    }
    i++
  }
  return out.slice(0, lines).join('\n')
}

/** 生成 5000 条文件条目（库侧栏快速搜索的典型规模） */
export function makeFileList(count = 5000): Array<{ name: string; path: string; isDir: boolean }> {
  const out: Array<{ name: string; path: string; isDir: boolean }> = []
  for (let i = 0; i < count; i++) {
    const dir = `dir-${i % 50}`
    const name = `文档-${i}-${'x'.repeat(i % 17)}.md`
    out.push({ name, path: `/library/${dir}/${name}`, isDir: false })
  }
  return out
}
