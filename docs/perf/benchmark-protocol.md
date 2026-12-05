# GUI 性能基准协议（flymd）

**版本**：1.0
**建立日期**：2026-12-06
**适用范围**：flymd 桌面端（Tauri + WebView）的 GUI 侧性能度量

本协议与 `src/perf/baseline.json`（无头基线）**是两套独立的东西**，不可混用，详见
[§5 无头基线与 GUI 基线的区别](#5-无头基线与-gui-基线的区别)。

---

## 1. 背景与目标

`src/perf/bench.test.ts` 覆盖的是**纯 JS 计算成本**（块模型构建、预览预处理、虚拟预览消毒、
快速搜索过滤）。但用户真正感知的性能大多发生在 **WebView 布局、绘制、事件循环调度**这些
无头环境无法覆盖的环节：

- 首屏什么时候可见；
- 敲一个键之后光标什么时候跟上；
- 大库变更后文件树多久稳定；
- 导出 PDF / DOCX 要等多久；
- 全文搜索多久出结果。

本协议定义这些指标的**测量方法、fixture 集、环境要求、归一化规则与对比流程**，
使不同版本、不同机器之间采到的数字具备可比性。

**非目标**：本协议不做自动化 CI 门禁（GUI 指标必须在真实 WebView 中采集，无法在
CI 的无头 runner 上稳定复现）。CI 门禁由 `src/perf/baseline.json` 承担。

---

## 2. 指标定义

通用要求：

- 所有指标都取**墙钟时间**（`performance.now()`），单位毫秒（ms）。
- 每个指标连续采集 **3 轮**，取**中位数**作为该指标的报告值。
- 每次采集前必须先"冷启动"应用（见 §4.3），不允许在热会话里混采。
- 报告中同时记录 p50 / p95 / max 三个分位数（若只有 3 轮，p50 = 中位数，p95 取最大值）。

### 2.1 `T_first_paint` —— 首屏可见时间

**定义**：从应用进程启动，到窗口第一个**可见帧**被绘制出来。

**计时起点**：进程启动。取以下两种方式之一：

- 方式 A（推荐，可自动化）：在 `src/main.ts` 的 `revealMainWindowOnce()` 之前（窗口
  `visible: false` 状态下）记录 `performance.timeOrigin`，再在
  `performance.mark('flymd-window-reveal')`（`src/main.ts:9211`，紧跟
  `await revealMainWindowOnce()` 之后）之后取**下一个 `requestAnimationFrame` 回调**
  触发时刻，与 `timeOrigin` 的差值即为首帧时间。
  - 参考：`revealMainWindowOnce()` 内部已经是"两连 `requestAnimationFrame` 后再
    `win.show()`"（`src/main.ts:3623-3641`），因此 `flymd-window-reveal` 打在 reveal
    完成之后；若要更贴近"第一帧真正上屏"，应在 `win.show()` 之后再取一帧 rAF 时刻。
- 方式 B（手工）：DevTools Performance 面板录制冷启动，读取
  "first paint" / "first meaningful paint" 标记。

**计时终点**：第一个可见帧完成。

**硬性要求**：**必须用 release 构建测量**。

- `pnpm tauri:build` 产出的安装包/二进制，或 `pnpm build` + 打包后的前端资源。
- **禁止**在 `pnpm tauri:dev` 下测：dev 模式有 sourcemap、模块未 tree-shake、
  Vite HMR 客户端常驻、动态 import 变成未预打包的模块请求，这几项都会把
  `T_first_paint` 抬高到数倍，数字没有可比性。
- 同理，不要用 `pnpm dev` + 浏览器打开的方式代替桌面端。

**补充记录**：从 Performance 面板同时读出 long task 数量与最长 long task 时长
（>50ms 的任务），以及首屏期间是否有 `scan_dirs_doc_presence` 整树预扫描在跑。

### 2.2 `T_edit_p50` / `T_edit_p95` —— 输入响应延迟

**定义**：从一次按键的 `keydown` 事件开始，到**编辑器内容已经提交到 DOM**、
且下一帧已经绘制完成的耗时。

**测量方法**：

1. 打开文档 A（见 §3），光标置于文档中部。
2. 分 **20 组**，每组连续输入 **10 个字符**（模拟真实连续打字，而非单字符孤立输入）。
3. 每组只取**第 10 个字符**的耗时作为该组样本（前面的字符视为预热）。
4. 记录方式：在编辑器上挂 `keydown` 监听器记录 `t0`；在**该次输入引起的
   视图更新之后**的 `requestAnimationFrame` 回调里取 `t1`，耗时 = `t1 - t0`。
   - 所见模式（Milkdown）下建议用 ProseMirror 的 `view` 的 `update` 事件对齐，
     或用 MutationObserver 观察编辑区 DOM 变更。
5. 20 个样本算 p50 / p95。

**必须同时记录**：文档长度、所见模式开/关（两种都测）、是否有分屏预览。

**注意**：编辑期间的下游开销（textarea 同步、行号 diff、预览重渲染）是这条指标的
主要成本来源，见 §6.1 所列的已知未修复项。

### 2.3 `T_tree_refresh` —— 大库文件树刷新

**定义**：从文件系统 watch 事件触发，到**文件树 DOM 稳定**（连续两帧无 DOM 变更）
的耗时。

**测量方法**：

1. 用库 E（见 §3）作为打开的库根目录。
2. 在库内**新增或修改**一个文件（推荐：`touch` 一个已存在的 `.md` 文件）。
3. 计时起点：watch 事件到达的时刻。推荐做法：在应用内为
   `scheduleRefreshTreeFromWatch` 的入口打一个 `performance.mark`，或在
   DevTools 里用 Event Listener Breakpoints 断在 watch 回调上。
4. 计时终点：文件树 DOM 稳定。用 `MutationObserver` 观察树容器，记录最后一次
   mutation 之后再等**两个** `requestAnimationFrame`，确认期间无新增 mutation，
   此时的时刻即终点。
5. 至少测 3 个场景：
   - 单文件修改（**增量路径**，`refreshTree` 走前缀失效，≤64 路径）。
   - 一次性修改 >64 个文件（**触发全树扫描**路径）。
   - 新建目录并批量写入文件（标脏路径）。

**必须记录**：走的是增量路径还是全扫路径（当前实现在 `src/fileTree.ts:1719-1732`
按"路径数 ≤64 / 标脏"分流，见 §6.3）。

### 2.4 `T_export_pdf` / `T_export_docx` —— 导出耗时

**定义**：从用户点击"导出"到导出完成提示出现的**墙钟时间**（含文件写盘）。

**测量方法**：

1. 打开含 KaTeX 公式与代码高亮的文档（文档 B + 文档 D 合并使用，见 §3）。
2. 点菜单"导出为 PDF"（`ctx.exportPdf`）→ 在保存对话框选好路径 → 确认。
3. 计时起点：点击导出的瞬间；计时终点：状态栏出现"导出完成"提示
   （`src/main.ts:4487-4489` 设置 `overlay.setTitle('导出完成')`）。
4. DOCX 同理，走 `ctx.exportDocx`（`src/main.ts:4564-4566`）。

**必须记录**：

- 导出耗时天然包含 `renderPreview({ forPrint: true })` 的整篇渲染
  （`src/main.ts:4459`），所以 `T_export_*` 天然大于纯预览渲染耗时。
- 记录 KaTeX 公式数量、代码块数量、图片数量（图片要内联，是明显的耗时来源）。
- 分开记录"渲染阶段"与"编码/写盘阶段"，否则定位不到瓶颈。

### 2.5 `T_search` —— 库侧全文搜索

**定义**：从发出搜索请求，到**搜索结果呈现出来**（结果面板 DOM 已渲染）。

**测量方法**：

1. 在库 E 中搜索一个常见词（如 `the`、`文档`）。
2. 计时起点：输入最后一个字符触发搜索的时刻。
3. 计时终点：结果列表完成渲染的第一个 rAF 之后一帧。
4. 记录命中数、是否命中上限（Rust 侧 `flymd_search_files_content` 有 `max_hits`
   参数，见 `src-tauri/src/main.rs:2676`）。

**说明**：库侧快速搜索（文件名过滤，`src/ui/quickSearch.ts`）走的是**前端内存索引**，
与这里的**库侧全文搜索**（Rust 侧扫盘 + 读文件）不是同一条路径，不要混为一谈。

---

## 3. 固定场景集（fixture）

每次采集必须使用**同样的内容**，否则数字不可比。所有 fixture 都应提前生成到固定目录，
采集期间不再改动。

### 3.1 文档 A —— 8 万字纯文本

- 用途：编辑响应（`T_edit_p50/p95`）、基础渲染。
- 要求：连续段落 + 少量标题 + 行内 `**加粗**` / `*斜体*`，**不含**代码块、公式、图片。
- 生成要点（伪代码）：

  ```text
  lines = []
  for i in 0..20000:
      lines.push("这是第 {i} 段普通正文，包含一些 **加粗** 与 *斜体* 文本。")
      lines.push("")
  write("doc-a.md", lines.join("\n"))
  ```

  目标：约 8 万字（中文按字符计），约 2 万行。

### 3.2 文档 B —— 30 个代码块

- 用途：`T_export_pdf` / `T_export_docx`（代码高亮路径）。
- 要求：30 个 ```` ```ts ```` 围栏代码块，每块约 20~40 行，**内容各不相同**
  （不要用同一段代码重复填充，否则 hljs 缓存/去重会让耗时失真）。
- 生成要点：每块用不同变量名与不同结构（if / for / class / async / 泛型 / 注释），
  确保 hljs 的每种语言路径都被走到。

### 3.3 文档 C —— 20 张 Mermaid 图

- 用途：预览渲染、Mermaid 渲染耗时。
- 要求：20 个 ```` ```mermaid ```` 围栏，图形类型各不相同
  （`flowchart` / `sequenceDiagram` / `classDiagram` / `gantt` / `pie` 等），
  每张图 10~30 个节点。
- 注意：Mermaid 是懒加载 chunk（vite 单独分包），**首次**渲染会比后续慢很多；
  采集时要么预热一次再测，要么明确标注"冷/热"。

### 3.4 文档 D —— 含块级 `$$` 公式

- 用途：`T_export_pdf` / `T_export_docx`（KaTeX 路径）。
- 要求：**块级** `$$ ... $$` 公式（不是行内 `$...$`），约 50 条，
  公式里包含分式、根号、积分、求和、矩阵等（触发 KaTeX 的多分支排版代码）。
- 注意：块级公式是本项目已知的重渲染热点，见 §6.1。

### 3.5 库 E —— 大库

- 规格：**1,200 顶层目录 × 12 文件 + 50 嵌套目录**，其中：

  - 约 **3,378** 个 `.md` / `.markdown` 文件；
  - 约 **1,305** 个目录（含子目录）；
  - 必须包含 `node_modules/` 与 `.git/`（验证 skip 名单生效，
    见 `src-tauri/src/scan_dirs_doc_presence.rs`）。

- 生成要点（伪代码，不要求本轮实现生成器）：

  ```text
  root = TEST_ROOT
  for d in 0..1200:
      dir = root / f"dir-{d:04d}"
      mkdir(dir)
      for f in 0..12:
          write(dir / f"doc-{f}.md", small_text)
  for n in 0..50:
      nest = root / "dir-0000" / "nested" / ... (depth n)
      mkdir(nest); write(nest/"x.md", ...)
  mkdir(root/"node_modules"/"pkg"); write(root/"node_modules"/"pkg"/"index.js", ...)
  mkdir(root/".git"); write(root/".git"/"HEAD", "ref: refs/heads/main")
  ```

- 历史参考：同规格 fixture 曾用于 2026-09 的大库启动基准，见
  `docs/perf/startup-bench-2026-09.md`。

---

## 4. 环境要求与归一化

### 4.1 硬件与系统

- **同一台机器**：跨机器的数字不可比（CPU 单核性能差异可达 3 倍以上）。
- **同一电源模式**：笔记本必须**接通电源**，禁用节能模式
  （Linux: `performance governor` 设为 `performance`；Windows: 电源计划设为"卓越性能"）。
- **关闭其它重负载**：构建任务、IDE 索引、Docker、`cargo` 编译等
  —— 实测教训：后台一个 `rustc` 编译（16 核机器 load 28）能把无头基线抬高 3 倍。

### 4.2 需要记录的环境信息

每次采集都要记录（写进报告头部）：

- OS 与版本（如 `Manjaro Linux 7.3.4-3`）
- CPU 型号、核心数（记录**单核**性能更有意义）
- 内存总量
- WebView / 浏览器内核版本
  （Windows: WebView2 Runtime 版本；macOS: WKWebView / Safari 版本；
  Linux: WebKitGTK 版本）
- 应用版本与 commit SHA
- Node 版本（仅对无头基线有意义）

### 4.3 采集流程（每次测量都要完整走一遍）

1. 机器接通电源，关闭其它重负载，确认 `uptime` 的 load average 接近 0。
2. 用 **release 构建**启动应用（不是 dev）。
3. 冷启动 → 采集 `T_first_paint` → 完全退出应用。
4. 再次冷启动 → 打开文档 A → 采集 `T_edit_p50/p95` → 退出。
5. 再次冷启动 → 打开库 E → 采集 `T_tree_refresh` → 退出。
6. 再次冷启动 → 打开文档 B+D → 采集 `T_export_pdf` / `T_export_docx` → 退出。
7. 再次冷启动 → 打开库 E → 采集 `T_search` → 退出。
8. 全流程重复 **3 轮**，每指标取中位数。

---

## 5. 基线文件格式与对比流程

### 5.1 两套基线分开存放

| | 无头基线 | GUI 基线 |
|---|---|---|
| 文件 | `src/perf/baseline.json` | `docs/perf/gui-baseline.json`（待首次采集后建立） |
| 环境 | Node + jsdom（vitest） | 真实 WebView（release 构建） |
| 采集方式 | `pnpm vitest run src/perf/bench.test.ts` 自动 | 按本协议手工采集 |
| 统计量 | best-of-N（取多轮最小值） | 中位数（3 轮） |
| 用途 | **CI 硬断言** | **版本间人工对比** |
| 覆盖 | 纯 JS 计算成本 | 布局 / 绘制 / 事件循环 / IO |

> **不要混用**：把 GUI 数字填进 `src/perf/baseline.json`，会让 CI 在不同机器上频繁误报；
> 把无头数字当成 GUI 指标，会掩盖真实的交互卡顿。

> **为什么无头基线用 best-of-N 而 GUI 基线用中位数**：无头基线在 CI 里与其它
> 125 个测试文件**并行**运行，墙钟会被 CPU 争用单边抬高（实测某个 1.2ms 的指标
> 在全量并发下涨到 5.5ms）。争用只会让测量变慢、不会让它变快，因此取多轮
> **最小值**才是"实现本身成本"的稳健估计。真正的回退会让**每一轮**都变慢，
> best-of-N 同样会变红，门禁区分力不受影响。GUI 基线是人工串行采集、没有
> 这类争用，用中位数更能反映真实体感分布。

### 5.2 GUI 基线文件格式

与 `src/perf/baseline.json` 对齐，但字段名加 `gui` 前缀以避免误用：

```json
{
  "_comment": "GUI 侧性能基线。按 docs/perf/benchmark-protocol.md 采集，release 构建，真实 WebView。",
  "recordedAt": "YYYY-MM-DD",
  "commit": "<git sha>",
  "platform": "linux-x64",
  "webview": "WebKitGTK-2.42.2",
  "environment": {
    "os": "Manjaro Linux 7.3.4-3",
    "cpu": "<CPU 型号>",
    "cores": 16,
    "memoryGb": 16,
    "powerMode": "AC / performance governor"
  },
  "metrics": {
    "firstPaint": 0.0,
    "editP50": 0.0,
    "editP95": 0.0,
    "treeRefresh": 0.0,
    "exportPdf": 0.0,
    "exportDocx": 0.0,
    "search": 0.0
  },
  "tolerancePct": 20
}
```

`0.0` 表示"尚未采集"——首次采集前请保持 0，不要填猜测值。

### 5.3 对比流程

1. 在**同一个 commit** 上按 §4.3 采集 3 轮，得到一组数字。
2. 与上一版 GUI 基线逐指标对比，计算相对差异 `(new - old) / old`。
3. 差异在 **±20% 以内**视为噪声，不需说明。
4. 差异 **超过 20%**（变快或变慢都算），**必须在 PR 描述里说明原因**：
   - 变慢：说明是回退还是环境差异，并给出定位证据（Performance 面板录制）。
   - 变快：说明改了什么、为什么这个改动应该带来这个量级的收益。
5. 基线更新与代码改动**分开提交**，避免"改了基线顺便把代码改了"导致无法二分。

---

## 6. 当前已知未修复的性能项

以下三项是**已定位但未修复**的性能问题，是后续基准采集需要重点关注的靶子。
每项在采集对应指标时都要额外记录一次对照数据，便于将来验证修复效果。

### 6.1 所见模式每键全量管线

**位置**：`src/wysiwyg/v2/index.ts:948-1010` 的 `markdownUpdated` 回调。

**现状**：每次按键触发事务后，回调对**全文**做 5~6 趟扫描（图片路径重写、
Markdown 转义反转义、零宽空格剥离、`$` 转义还原、Tab 归一），最后再做一次**全串比较**
（`md4 !== _lastNotifiedMd`）。虽然内层加了若干"快跳"（例如 `!md0.includes('](')`
直接跳过正则），但整体仍是**每事务 O(n)**，n 为全文长度。

**影响指标**：`T_edit_p50` / `T_edit_p95`（文档 A 上最明显）。

**靶子方向**：把逐键的全量文本搬运改成增量 / 局部更新，或让比较基于结构化 diff
而非全串相等。

### 6.2 预览整篇渲染

**位置**：`src/main.ts:3189` `renderPreview`。

**现状**：编辑模式且未开分屏预览时已跳过整篇渲染（`src/main.ts:3203`），
但**阅读模式仍是整篇渲染**，不做虚拟化。

**影响指标**：`T_first_paint`（阅读模式打开大文档）、导出前的
`renderPreview({ forPrint: true })`（`src/main.ts:4459`，导出必然整篇渲染）。

**靶子方向**：阅读模式复用 `VirtualPreview` 的分块渲染路径。

### 6.3 watch 事件在全树扫描路径

**位置**：`src/fileTree.ts:1719-1732`。

**现状**：增量路径已实现（`resolveDocPresenceRefresh` 按路径前缀做增量失效），
但当**受影响路径 >64 条**（写放大防护）或**缓存被标脏**
（`_dirDocPresenceScanDirty`）时，回落到**全清 + root 全扫**，并预取整树文档存在性
（`prefetchDirDocPresence`）。全扫在 1,300 目录 / 3,378 文件的库上是秒级操作。

**影响指标**：`T_tree_refresh`（尤其"批量修改 >64 文件"与"新建目录"两个场景）。

**靶子方向**：把全扫拆成可分片的后台任务，或让 >64 路径时也走增量失效。

---

## 7. 已知局限

- 本协议全部指标依赖**真实 WebView**，无法在 CI 上自动采集，因此 GUI 侧只能是
  人工对比门禁。
- GUI 基线对**机器状态**极度敏感：电源模式、后台负载、WebView 版本变化都会造成
  两位数百分比波动。这也是把 20% 作为说明门槛的原因。
- 测量动作本身（DevTools 打开、Performance 面板录制）会显著影响数据，
  所以 `T_edit_*` 这类细粒度指标建议用程序打点而非面板录制。
- 无头基线（`src/perf/baseline.json`）的绝对数值同样依赖机器，
  但它的**相对变化**（同一台机器上改动前后）比 GUI 基线更稳定，
  因此回归门禁放在无头侧更划算。
