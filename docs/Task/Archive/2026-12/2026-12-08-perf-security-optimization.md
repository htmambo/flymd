# flymd 性能与安全优化实施计划

**Status**: ✅ Completed (completion time: 2026-12-08)
**Author**: 果农

---

## 任务背景

依据 2026-12-08 全量分析审计，对以下四类问题实施修复：

1. WYSIWYG 两条 Mermaid 渲染路径绕过了全局 SVG 缓存（`getCachedMermaidSvg / cacheMermaidSvg`），每次编辑都重新调用 6.3 MB 库渲染。
2. Rust 生产路径存在 3 处 `unwrap()`，panic 会导致应用崩溃而非返回结构化错误。
3. `wysiwyg/v2/index.ts` 遗留 11 条 `[DEBUG]` console.log，混淆开发时日志。
4. （保留）`pluginMenu` innerHTML 拼接改 DOM API —— 本次不做（涉及大量 HTML 结构重写，单独 PR）。

---

## 子任务列表

### ST-1：WYSIWYG Mermaid SVG 缓存接入 ✅

**目标文件**
- `src/wysiwyg/v2/plugins/mermaid.ts` — `renderMermaid(container, code)`
- `src/wysiwyg/v2/index.ts` — `renderMermaidInto(el, code)`

**变更描述**
- 在 `mermaid.render()` 调用前，先查全局缓存 `getCachedMermaidSvg(code, id)`；命中则跳过 loadMermaid + render
- render 成功后，将原始 SVG 写入缓存 `cacheMermaidSvg(code, svg, id)`
- 缓存已实现 LRU + 字节上限（≤16MB），主题切换时 `invalidateMermaidSvgCache()` 已在 main.ts 调用，无需额外逻辑

**预期收益**
- 重复编辑同一图表：跳过 6.3 MB 模块初始化与渲染，降低主线程阻塞

---

### ST-2：Rust unwrap() 修复 ✅

| 位置 | 类型 | 修复方案 |
|------|------|---------|
| `main.rs:918` HMAC 内联闭包 | `unwrap()` | 改 `.expect("HMAC-SHA256 accepts any key length")`；调用方只在内部，不影响返回类型 |
| `main.rs:2038` retry 循环 | `unwrap()` | 改 `.expect("last_err set by prior failed send")`；逻辑上 last_err 此时一定 Some |
| `main.rs:4307` git_commit_snapshot | `unwrap()` | 改 `let Some(fp) = ... else { return Err(...) }`；类型系统无法推断但逻辑安全 |

---

### ST-3：清理 DEBUG console.log ✅

**目标文件**: `src/wysiwyg/v2/index.ts`

移除 11 条 `console.log('[DEBUG]...')` / `console.error('[DEBUG]...')`。
生产构建 esbuild 会 drop console，但这些日志在开发模式下制造噪音，干扰真实错误定位。

---

## 验收标准

- `pnpm typecheck` 无新增错误
- `pnpm test` 全部通过
- `pnpm build` 成功，mermaid chunk 体积无回归
- Rust 侧无新增 clippy 警告

---

## 实施顺序

ST-3 → ST-1（plugins/mermaid.ts）→ ST-1（index.ts）→ ST-2 → 验证
