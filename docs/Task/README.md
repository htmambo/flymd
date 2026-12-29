# Task 文档约定

> 任务计划与执行档案的目录约定。CLAUDE.md 中已声明，本文件作为目录索引落地。

## 目录结构

```
docs/Task/
├── README.md              # 本文件（约定与索引）
├── Active/                # 进行中或待执行的任务计划
└── Archive/
    └── YYYY-MM/           # 按月归档已完成的任务
```

## 文件命名

- `YYYY-MM-DD-<kebab-title>.md`，例如 `2026-06-02-flymd-quality-baseline.md`
- 一份文件聚焦一条主线任务（可含多个子任务）

## 文档骨架

每个计划文件至少包含：

1. **元数据** — 创建日期、责任人、状态、范围
2. **目标（Goals）** — 必须可验证、可终止
3. **现状分析（Context）** — 引用文件路径与行号、引用提交哈希
4. **子任务清单（Subtasks）** — 每条带状态标记
5. **验收标准（Acceptance）** — 能否通过测试、构建、人工核查的条件
6. **风险与回滚（Risks & Rollback）** — 失败时如何回退
7. **工时估算（Estimate）** — 粗粒度（S / M / L / XL）

## 状态标记

| 标记 | 含义 |
|------|------|
| ⏳ | 待执行 |
| 🔄 | 进行中 |
| ✅ | 已完成 |
| ⏸ | 已暂停（写明原因） |
| ❌ | 已废弃（写明原因） |

## 归档规则

任务完成后，在文件顶部更新状态为 ✅，并整体移动到 `Archive/YYYY-MM/`（按完成日期）。在本 README 增补一行索引（如有显著产出）。

## 索引

### Active

- [2026-06-02-flymd-quality-baseline.md](Active/2026-06-02-flymd-quality-baseline.md) — FlyMD 质量基线与技术债清理（P0-P3 七项 + A.1）
  - **Task A ✅**（wysiwyg/v2 11 → 0；顺带修 1 处真实 bug：`docChanged → updated`）
  - **Task A.1 ⏳**（剩余 116 处 TS 错误，5 个 Batch）

- ✅ [2026-12-08-perf-security-optimization.md](Archive/2026-12/2026-12-08-perf-security-optimization.md) — WYSIWYG Mermaid SVG 缓存接入 + Rust unwrap 修复 + DEBUG 日志清理（2026-12-08，typecheck ✓, 1438 tests ✓, build ✓）

### Archive (新增 2026-06-26)

- ✅ [2026-12-29-split-worker-preview.md](Archive/2026-12/2026-12-29-split-worker-preview.md) — 分屏虚拟预览、Worker 按需补块、整篇导出快照与超大单块分页同步（2026-12-29）
- ✅ [2026-12-29-large-document-rendering.md](Archive/2026-12/2026-12-29-large-document-rendering.md) — 大文档渲染优化第一、二阶段，涵盖 CM6、虚拟查找、标题去重、隐藏行号与分屏调度（2026-12-29）
- ✅ [2026-12-29-markdown-performance-audit.md](Archive/2026-12/2026-12-29-markdown-performance-audit.md) — [桌面性能与长文档 Markdown 渲染评估](../Analysis/MARKDOWN_PERFORMANCE_2026-12-29.md)，含 WKWebView 实测、复现样本和优化优先级（2026-12-29）
- ✅ [2026-12-05-security-performance-remediation.md](Archive/2026-12/2026-12-05-security-performance-remediation.md) — 安全与性能整改**实施**（2026-12-06，计划经外审 7 轮至 APPROVED 后全自动落地，完成 2026-12-06）
  - **来源**：`docs/Analysis/ARCHITECTURE_SECURITY_PERFORMANCE_AUDIT_2026-12.md`（2026-12-05 全仓审计）的闭环对照表见该报告附录
  - **三条 P0 已复现并修复，PoC 复跑全部由 TRIGGERED 转为 BLOCKED**：① Git `core.attributesFile` filter 旁路 → `-c core.attributesFile=` 中和 + 该来源的 filter 名一并收集 + 删除并行的 `GitHardening::apply()` 命令构造路径；② MCP 排除目录被库内符号链接绕过（可读 `.git/config`、可写入 `.git/`）→ 改按 canonical 相对路径判定；③ 渲染层自选库根读凭据 → 敏感目录清单（单段 9 项 / 多段 2 项，两种模式都生效）+ 恢复时逐条复检；严格模式作为可选纵深防御（`FLYMD_STRICT_FS_SCOPE=1`，默认关闭以兼容存量用户）
  - **P1**：预览消毒禁 `<style>` 元素（文档级 CSS 注入面）；插件安装强制钉死摘要（兜底条目补摘要、手填远端 URL 需 `#sha256=`，本地安装豁免）；web 生产依赖公告 **15 → 3**（critical 清零）；CI 补齐 src-tauri / web-server / OSserver 三套测试 + 依赖审计 + 新增 Windows 路径语义 job，32 处 Actions 钉 commit SHA，修正 Android 发布条件与权限
  - **性能**：性能断言从宽达 60s 的"永远绿"改为基线×3（基线入库 `src/perf/baseline.json`），劣化后四条门禁全红；新增 `docs/perf/benchmark-protocol.md` 定义 GUI 基准协议
  - **P2**：AI provider 与通知出站统一走 `safeFetch`（IP 锁定 + 逐跳复验）；AI 缓存键补全影响输出的参数；`api_call_logs` 增加 30 天/10 万行保留；协作口令改 scrypt + per-room 盐，广播加 4MB 背压（1013 断开）
  - **顺带修掉 5 个既有缺陷**：`safeFetch` 的 `lookup all:true` 返回单对象（Node 要求数组，真实域名必崩）、204 空响应 `new Response(body)` 抛错、provider 默认 60s 空闲超时会误杀慢补全、异步 KDF 破坏房间创建原子性（并发加入同一新房间互相覆盖）、`@milkdown/plugin-math` 上游停更导致的重复 katex 依赖
  - **全量验证**：前端 **126 文件 / 1438 用例**、web/server **24 文件 / 246 用例**、src-tauri **121**、mcp-server **120**、OSserver **16** —— 合计 **1941 例全绿**（基线 1854）；桌面端与 Web 构建通过；两个门禁脚本 OK
  - **检查点**：`409b2c3`（A 批）、`6f34dfc`（B/C 批）、`2770795`（C3-C5 批），均为本地提交，**未 push**
  - **有意未落地**：插件市场索引签名（PKI）、插件进程级隔离、`@fastify/static@8`→11.x 破坏性升级（剩 3 条 high）、`source-map-js` 1.2.1（构建期传递依赖）、`openai.ts` SDK 重定向逐跳复验、MCP/provider 的 TOCTOU、Windows/macOS 折叠分支真机验证、GUI 基线数据采集、main.ts 拆分与 any 清理、新 lint/coverage 工具链

- ✅ [2026-12-05-security-performance-hardening.md](Archive/2026-12/2026-12-05-security-performance-hardening.md) — 安全与性能整改落地（2026-12-05 全仓审计后的 7 个批次，阻断 5 条提权链）
  - **威胁模型先行**：按「插件源被投毒 / 恶意共享库 / 恶意插件 / 渲染层被内容攻破 / 恶意协作客户端 / 本地恶意软件」六类对手建模，每条修复项声明所针对的对手
  - **阻断的提权链**：① 插件更新绕过钉死摘要 → 更新必须带摘要、缺失即拒、激活期复验落盘代码、市场索引 33 条全部钉摘要；② 删除命令可信根由调用方自供 → 可信根改由服务端维护（canonicalize + 组件级匹配）；③ 库目录 git 配置 RCE → `-c` 覆盖 + 空 config + **filter 四键中和（clean/smudge/process/required）** + plumbing 暂存；④ PicList SSRF + 任意文件外传；⑤ Tauri 能力面全盘通配 → 静态 `"**"` 全撤，库根改由原生对话框 + 运行时 `allow_directory` 授予
  - **实测证据**（非推断）：git filter 探针在加固前**确实被创建**（RCE 可复现）、加固后不再生成；OSserver 5 个原始攻击向量（XFF 轮换/房间抢注/200KB name 放大/房间级 update 放大/未认证连接）对抗实测全部被缓解；Mermaid CSS 注入 3 例原实现失败（可利用）→ 修复后全绿
  - **能力面门禁**：`scripts/check-tauri-scope.mjs` 接入 `pnpm build`，同时扫描 `tauri.conf.json` 内联 capability 与 `src-tauri/capabilities/*.json`（后者当前不存在但将来新增不能绕过）；用违规样本实测验证会变红
  - **性能**：所见模式块级 `$$` 的整篇 `replaceAll`（240ms 全文重建 + 光标跳尾）→ changed-range 局部 dispatch；虚拟预览逐块串行消毒 → 分批 `Promise.all`；`quickSearch` 防抖；全文搜索加库范围校验与字节预算；`download_file` 同步 IO 移出 async；MCP backlinks O(链接数×行数) → O(行数+链接数)
  - **全量验证**：前端 **125 文件 / 1414 用例**、src-tauri **86+15**、mcp-server **47+67**、web/server **20 文件 / 214 用例**、OSserver **11 例** —— 全部全绿；`pnpm audit` critical **2 → 0**
  - **外审**：需求轮 R1 + 计划轮 R2 + 代码轮 R3，`coding-bridge` 均返回 NEEDS_CHANGES 并逐条处置；R3 的 12 条 risk **采纳 3 条**（git filter process 通道、Mermaid CSS 注入面、undo 栈污染）**并已修复**，驳回 9 条（附代码/实测证据，如「math 局部重解析用过期 state」「changedRange 只记最后一次」「自触发无限循环」经核实均不成立）
  - **上线前必做**：① web/server 需配置 `FLYMD_MASTER_KEY`（缺失即拒绝启动，有意 fail-closed）；② 三个 `FLYMD_STRICT_*_SCOPE` 开关默认关闭，上线前应手动置 1（`FLYMD_STRICT_FS_SCOPE=1` 会要求库目录重新授权一次）
  - **有意未落地**：市场索引签名（PKI，另立任务，**本轮无法闭合的最大缺口**——钉死摘要的安全性依赖索引本身可信，而默认源是可变分支）、插件进程级隔离、`unsafe-headers` feature 移除（需实机回归）、明文 http 的 WebDAV 改走 Rust 代理、阅读模式的真正块级增量解析（降级为小收益，未留死代码）

- ✅ [2026-11-29-wysiwyg-table-context-add-row-column.md](Archive/2026-11/2026-11-29-wysiwyg-table-context-add-row-column.md) — 所见模式表格右键菜单新增「添加行（上/下）」「添加列（左/右）」（完成 2026-11-29）
  - **根因**：Milkdown 的 GFM 表格 schema 与 stock prosemirror-tables 不同 —— 表格内容为 `table_header_row table_row+`，且两种行类型共用 `tableRole: "row"`，导致 `tableNodeTypes(schema).row` 二义。**实测原生 `addRowBefore` 在表头行会清空表头单元格并丢失正文行**
  - **实现**：新建 `src/wysiwyg/v2/tableOps.ts` 纯逻辑模块 —— **整表节点重建 + 单步 `tr.replaceWith`**（规避逐格 insert 的位置算术与 mapping 漂移）；表头按**结构**判定（table 首个子节点即表头行），不依赖类型名，天然规避二义
  - **语义**：行插入恒产出 body 行（类型取自现存首条 body 行，绝不产生第二个表头行）；列插入按行分别取该行自己的单元格类型（表头行 → header 型，正文行 → body 型）；对齐继承「被点击列」（列插入）/「表头行对应列」（行插入）
  - **守卫**：表外位置 / 零宽度表头 / 参差表的列插入一律拒绝；参差表的行插入按表头宽度执行；表头上方插行被拒 → 菜单项置灰并给出解释文案（判定与命令守卫**同源**，不依赖 DOM `<th>` 假设）
  - **顺手修掉**：既有删除两项的硬编码中文 tooltip 迁 i18n（英文界面不再「半中半英」）
  - **验证**：新增 27 例单测（`tableOps.test.ts` 22 + `contextMenuTableI18n.test.ts` 5）；全量 vitest **107 文件 / 1268 用例**全绿；typecheck + build 通过；端到端用真实 preset-gfm schema 复刻验证结构/`doc.check()`/选区落点；真实 `EditorView` + `tableEditing`/`columnResizing` 插件共存无异常
  - **实施中修掉 2 个真实缺陷**：① `buildNewTable` 在 try/catch 外调用，抛错会逃逸出纯 API（契约违规）；② 参差表行插入时类型来源与对齐来源需分别回退
  - **外审**：需求轮 R1 `NEEDS_CHANGES`（11 条）、计划轮 R2 `NEEDS_CHANGES`（P0-1 + 5×P1 + 3×P2）全部处置；**代码轮 coding-bridge 连续 3 次超时、codex fallback 未配置 → 改由本地探针交叉验证**（位置语义 / 插件共存 / 参差表 / 属性处理四组探针）
- ✅ [2026-11-28-dynamic-fs-scope.md](Archive/2026-11/2026-11-28-dynamic-fs-scope.md) — 动态 fs scope（库根运行时授予 + 后端 any 命令约束；静态 `**` 暂保留）（完成 2026-11-28）
- ✅ [2026-11-28-plugin-permission-declaration.md](Archive/2026-11/2026-11-28-plugin-permission-declaration.md) — 插件 permissions 声明归一化（隔离方案 C 的过渡步骤，非安全边界）（完成 2026-11-28）
- ✅ [2026-11-28-tauri-any-path-guard.md](Archive/2026-11/2026-11-28-tauri-any-path-guard.md) — Tauri 任意路径命令参数校验（拒绝 NUL/控制字符/空路径；scope 收窄评估后不实施）（完成 2026-11-28）
- ✅ [2026-11-28-incremental-preview-render.md](Archive/2026-11/2026-11-28-incremental-preview-render.md) — 阅读模式增量预览更新（同文编辑复用 DOM，图表不闪不重载）（完成 2026-11-28）
- ✅ [2026-11-28-post-hardening-smoke-checklist.md](Archive/2026-11/2026-11-28-post-hardening-smoke-checklist.md) — 加固批次人工冒烟（9/9 通过；实测发现的 Mermaid 空尺寸属性已修）（完成 2026-11-28）
- ✅ [2026-11-28-entry-name-guard.md](Archive/2026-11/2026-11-28-entry-name-guard.md) — 新建/重命名单段名校验（模板与对话框输入不可信）（完成 2026-11-28）
- ✅ [2026-11-28-config-backup-path-guard.md](Archive/2026-11/2026-11-28-config-backup-path-guard.md) — 配置备份恢复路径校验（拒绝盘符/ADS/控制字符）（完成 2026-11-28）
- ✅ [2026-11-28-outline-collapse-lscache.md](Archive/2026-11/2026-11-28-outline-collapse-lscache.md) — 大纲折叠状态读写走内存缓存（完成 2026-11-28）
- ✅ [2026-11-28-mermaid-scale-lscache.md](Archive/2026-11/2026-11-28-mermaid-scale-lscache.md) — Mermaid 缩放读取走内存缓存并修复同窗口缓存陈旧（完成 2026-11-28）
- ✅ [2026-11-28-plugin-update-check-hardening.md](Archive/2026-11/2026-11-28-plugin-update-check-hardening.md) — 插件更新检查并发上限与 manifest 体积上限（完成 2026-11-28）
- ✅ [2026-11-28-plugin-install-size-caps.md](Archive/2026-11/2026-11-28-plugin-install-size-caps.md) — 插件安装 manifest/main/assets 体积上限（完成 2026-11-28）
- ✅ [2026-11-28-scan-result-observability.md](Archive/2026-11/2026-11-28-scan-result-observability.md) — 目录文档预扫描结果可观测性（truncated/errors 结构化返回）（完成 2026-11-28）
- ✅ [2026-11-28-webdav-path-traversal-guard.md](Archive/2026-11/2026-11-28-webdav-path-traversal-guard.md) — WebDAV 同步路径穿越防护（完成 2026-11-28）
- ✅ [2026-11-28-plugin-install-integration-tests.md](Archive/2026-11/2026-11-28-plugin-install-integration-tests.md) — 插件安装链路 hostile 输入集成测试（完成 2026-11-28）
- ✅ [2026-11-28-webhook-ssrf-guard.md](Archive/2026-11/2026-11-28-webhook-ssrf-guard.md) — 通知 webhook 出站 URL 校验（SSRF 防护）（完成 2026-11-28）
- ✅ [2026-11-28-plugin-install-hardening.md](Archive/2026-11/2026-11-28-plugin-install-hardening.md) — 插件安装路径净化、安装风险确认、图片压缩、插件隔离设计文档（完成 2026-11-28）
- ✅ [2026-11-28-sec-perf-round2.md](Archive/2026-11/2026-11-28-sec-perf-round2.md) — 安全与性能加固第二轮（插件命令边界与契约测试、Rust 参数校验、opener/CSP 收紧、PDF worker/favicon/WebDAV/Mermaid 优化）（完成 2026-11-28）
- ✅ [2026-11-27-security-perf-hardening.md](Archive/2026-11/2026-11-27-security-perf-hardening.md) — 安全与性能加固（预览 XSS 链、CSP、DOM 注入、更新链路、入口分包、web/server 默认配置）（完成 2026-11-27）
- ✅ [2026-11-20-linux-packaging-script-failure-fix.md](Archive/2026-11/2026-11-20-linux-packaging-script-failure-fix.md) — 修复 Linux 打包脚本 `package-manjaro.sh --install` 失败（完成 2026-11-20）
  - **报障现象**：脚本失败在**前端构建**而非打包阶段 —— `Error: [vite]: Rolldown failed to resolve import "@codemirror/state" from src/modes/cm6LivePreview.ts`
  - **根因一（主因）**：`node_modules/` 停留在 2026-10-09，而 `@codemirror/state` 等 6 个直接依赖直到 2026-10-30（commit `3eb6b34`）才进 package.json；旧脚本只看**目录是否存在**就复用，从不比对依赖 → 报错点离病因隔了 3 周和一次依赖新增
  - **根因二**：本机无全局 pnpm（只有 corepack + npm），`--npm-ci` 恢复路径也是死的（`command -v pnpm` 不满足 → 直接 exit 1）
  - **根因三（波及两个打包路径）**：附注标签在 `git ls-remote --tags` 里返回两行，`sort -V | tail -1` 取到剥离引用 → 版本号变成非法的 `2.2.1^{}`。Arch 能装但升级比较失真；**Debian 的 `dpkg-deb` 直接硬失败**（"版本号含无效字符"），Debian 打包路径当时完全不可用
  - **根因四**：`makepkg` 默认 `PACMAN_OPTS=()`，`--install` 未透传 `--noconfirm` → `pacman -U` 弹 `:: 进行安装吗？ [Y/n]`，非 TTY 下读到 EOF 放弃 → exit 14；`--syncdeps` 的 `pacman -S --asdeps` 同病
  - **修复**：新增共享 helper `scripts/_deps.sh`（缺失依赖检测 + 锁文件漂移检测 + corepack 回退），两个打包脚本统一接入；`get-version.sh` 改用 awk 字符类 `[{]` 过滤剥离引用（不依赖 `git ls-remote --refs` 的 git ≥2.13）；`--noconfirm` 提升为无条件；版本一致性告警改为「打包版本 vs package.json 版本」，不再解析 PKGBUILD
  - **验证**：4 脚本 `bash -n` 全过；helper 单测 5 项全过；移走 `@codemirror/state` 后 1.077s 自动重装修复；**`scripts/package-manjaro.sh --install` exit 0**，产出 `flymd-2.2.1-1-x86_64.pkg.tar.zst`（修前 `2.2.1^{}-1`），`pacman -Q flymd` → `flymd 2.2.1-1`；Debian 路径 `dpkg-deb` 接受版本号
  - **外审**：coding-bridge 两轮（Round 1 NEEDS_CHANGES 7 条 risk 全部处置；Round 2 APPROVED，4 条非阻断建议全部采纳）。其中 Round 2 建议的 `--config.confirmModulesPurge=false` 经隔离工程 A/B 实测**无效**（`CI=true` 才是唯一有效杠杆，也是 pnpm 报错信息自身给的建议）

- ✅ [2026-10-31-content-status-bar.md](Archive/2026-10/2026-10-31-content-status-bar.md) — 内容区底部**常驻状态栏**（左侧路径 / 中槽消息 / 右侧行·列·字数·未保存·缩放%）（完成 2026-10-31）
  - **锚点**：保留 `#status` 这个 DOM id，只把它从「整条状态栏」降级为「状态栏内的中槽消息元素」→ 10+ 个既有写入方（保存/导出/打印/同步/更新/错误）**一行都不用改**；常驻统计另开右侧槽，与消息互不覆盖
  - **挤压式占位零改动**：重定义 `--workspace-bottom-gap = calc(var(--dock-bottom-gap) + var(--statusbar-height))` → 内容区底边的 **8 个几何消费者**（editor.css 7 处 + cm6Editor.css 1 处）全部自动上移
  - **模式语义**：行/列**仅在源码编辑器可见时**显示（阅读 / 所见无光标语义），字数 / 未保存 / 缩放% 三种模式都在；模式切换必须刷新（`notifyModeChange` 追加 `refreshStatus`，浏览器实测复现并修掉了旧值残留）
  - **状态栏模块为槽位唯一写入方**（`src/ui/statusBar.ts`）：单一 timer 句柄消除竞态、MutationObserver 兜底外部写入、`lastWritten` 区分内外写入避免定时器被自触发重置、`dispose()` 释放观察器与定时器
  - **顺带修掉的既有缺陷**：① 字数文案硬编码中文（英文界面显示「字 N」）→ 补 `status.chars`；② 未保存 tooltip 用了 i18n 里**根本不存在**的键 `status.unsaved`（会显示字面量键名）→ 补齐中英；③ 消息「永不恢复」语义 → 中槽统一 TTL 自动清除
  - **窄窗降级**：600px 隐藏缩放%、460px 再隐藏字数、路径保留省略号（headless Chrome 实测 1280/600/440 三档）
  - **验证**：vitest **82 文件 / 1010 用例**全绿（新增 `statusBar.test.ts` 8 例）；typecheck + build + 入口闭包通过；浏览器实测三种模式显隐 + 未保存标记 + 窄窗降级
  - **外审**：需求轮 R1/R2 + 计划轮全采纳；代码轮 3 次送审，采纳 3 条、驳回 4 条（均有代码/协议层佐证）

- ✅ [2026-10-31-linux-window-resize-fix.md](Archive/2026-10/2026-10-31-linux-window-resize-fix.md) — 修复 Linux(Wayland)下**窗口完全无法调整大小**（完成 2026-10-31）
  - **根因一（协议层铁证）**：tao 的 `drag_resize_window` 走 `gdk_window_begin_resize_drag(..., GDK_CURRENT_TIME)` → Wayland 请求 serial 恒为 0；`WAYLAND_DEBUG` 抓到 `xdg_toplevel#34.resize(wl_seat#22, 0, 8)` 后 **KWin 不回任何 configure** → 原生路径在 Wayland 下**必然无效**（协议形式合法 ≠ 合成器会执行）
  - **根因二**：旧探针拿「收到 resize 事件」当「合成器接管」的证据，迟到事件污染判定 → 手动兜底被误关；正确判据只能是**尺寸值是否偏离基线**
  - **根因三（独立且同样致命）**：`body.window-maximized` 会把手柄整体 `pointer-events:none`，而该 class 只在启动时基线同步一次、应用自己的最大化按钮又只改图标不改 class → 「以最大化启动 → 点还原」后手柄永久失效
  - **方案**：双路径（原生/手动）+ 运行时探测**只用尺寸值比对**；指针位移改绝对差 + screen/client **双源自动择优**；按帧节流 + 串行落地 + 跳过重复目标；最大化状态显式同步 + Linux 去抖复核；手势世代校验 + 2s IPC 超时兜底
  - **平台限制如实记录**：Wayland 下 `setPosition` 是 no-op（实测请求后 `outerPosition` 不变），程序无权移动自己的 toplevel → 左/上边缘退化为「尺寸变化但锚定边不跟随」，属平台限制
  - **验证**：新增 31 例单测（双路径结局 / 探针判据 / 指针源择优 / 按帧合并 / 跨手势污染 / 串行落地 / 最大化同步 / 失败重试），全套 **82 文件 / 1023 用例**全绿；typecheck + build + 入口闭包通过；**用户三轮真实拖拽复验通过**（协议日志佐证尺寸随光标平滑跟随）
  - **外审**：代码轮 6 轮共 18 条，采纳 14 条（含 1 条阻断项），驳回 4 条并附代码/协议层证据

- ✅ [2026-10-31-theme-bg-unify-single-setting.md](Archive/2026-10/2026-10-31-theme-bg-unify-single-setting.md) — 主题背景统一为**单一设置**（取消「界面 / 阅读」分段）（完成 2026-10-31）
  - **背景**：上一轮把两块背景区合并成一块（但保留分段控件 + 两个取值域）。本轮按用户要求再进一步：**面板只留一个背景控件**，界面 / 源码编辑区 / 阅读纸面共用同一色
  - **锚点唯一化**：`readBg` / `readBgDark` 成为唯一事实源；`--bg` 与 `--preview-bg` 由同一值驱动 → **恒等**；`editBg` / `editBgDark` 降级为**镜像输出**（写入时同步，渲染不再读取），存储字段与 `plugin.md` 公开契约**零变更**、无迁移
  - **两个轴职责分离**：**明暗轴**（`body.dark-mode`）决定取 `readBg` 还是 `readBgDark`；**模式轴**（源码 / 阅读 / 所见）**不再影响**颜色。`updateChromeColorsForMode(mode)` 保留导出签名（`main.ts` 6 处调用）但 mode 不再影响派生色
  - **羊皮风格合并为一个开关**：新增 `parchment` 唯一事实源，同时挂 `parchment-edit` + `parchment-read` 两个类名（CSS 选择器分别命中 `.editor` / `.md-content`，**CSS 零改动**）；legacy 按**并集**归一（任一模式开启过就不算关闭）
  - **存量归一（方向：纸面色）**：锚点取 `readBg`，两个历史色必须归一（合并的固有成本）；分歧值备份进 `preUnifyBg`（同一存储键内，不新增键），**幂等**且**先于归一化生成**（存原始值，恢复语义不被破坏）
  - **顺带修掉的既有缺陷**：① 旧 `DEFAULT_PREFS.readBg` 用 `getCssVar('--preview-bg')` 取值 → 深色系统上误捕夜间值 `#12100d` 并被持久化，浅色模式纸面近黑（锚点化后会变成**整窗**近黑）→ 改静态默认 + 载入期检测该特征重置；② 持久化数据被污染成非字符串时 `.trim()` 抛异常会拖垮整个 `loadThemePrefs` → 新增 `readColorField()` 收口
  - **验证**：vitest **81 文件 / 994 用例**全绿（新增 `themeBgUnify.test.ts` 25 例、删 `themeBgSegment.test.ts` 24 例、`themeBackgroundTokens.test.ts` +3 例）；typecheck + build 通过；浏览器实测：面板无分段残留、点色板后 `--bg` 与 `--preview-bg` **同值**、羊皮双类名同步、源码/阅读模式整窗同色、点色板不误关面板
  - **外审**：需求轮 `8d7bd0b1…` REQS_CHANGES（8 条）、计划轮 `00c43cb1…` REQS_CHANGES（10 条）、代码轮 `48e4c9f1…` REQS_CHANGES（4 条）→ 复查 `a529c2ed…` **APPROVED**（驳回项均有代码证据）

- ✅ [2026-10-31-theme-bg-section-merge.md](Archive/2026-10/2026-10-31-theme-bg-section-merge.md) — 主题面板「编辑背景 / 阅读背景」合并为单一「背景」区（完成 2026-10-31）
  - **背景**：两块各含**完全相同的 9 色板**、两个羊皮风格、两个一样的自定义色输入框；且「编辑背景」实为**应用界面色**（`--bg` 覆盖 body/弹窗/菜单/扩展面板/通知/标签栏/库树/源码区共 55 处），「阅读背景」是**纸面色**（`--preview-bg` 仅 7 处）——作用域不同，**只能合并 UI、不能合并取值**
  - **改动**：面板合并为一个「背景」区 + 「界面/阅读」分段控件（隐藏 radio + 相邻 label，纯 CSS 兄弟选择器表达选中态，保留原生键盘分组）；色板/自定义色/应用/羊皮纸各一份，两个取值域（`editBg`/`readBg` 含暗色变体）**完整保留、不迁移**
  - **事实源分层**：radio 勾选态（用户意图）→ 容器 `data-bg-target`（**生效目标，唯一事实源**）→ 各控件 `data-target`（派生）；切换时只有 `syncBgControls()` 一个写入点
  - **不丢用户输入**：切段前把未应用的自定义色草稿**自动应用到它原本所在的目标**（归属读事实源而非已翻页的 radio —— 读 radio 会把草稿写进另一个取值域）
  - **顺带修 4 个既有缺陷**（均在本次改动路径上）：① `loadThemePrefs` 从不读回羊皮纸字段 → 勾选态每次复位、`.parchment-*` 类从未生效；② `.theme-apply-btn` 撞名 → 网络代理的「应用」会误触背景取色；③ 色板点击后 `innerHTML` 重建把被点节点摘出文档树 → **点一下颜色面板就自己关**（浏览器实测复现）；④ 自定义色输入框不跟随生效色
  - **验证**：vitest **81 文件 / 991 用例**全绿（新增 24 例）；typecheck + build（含入口闭包）通过；浏览器实测：点色板面板不再自关、切段后色板高亮/输入框/羊皮勾选态/网格禁用态全部跟随、`--bg` 与 `--preview-bg` 各自独立
  - **外审**：需求轮 `53565482…` Approve with Conditions、计划轮 `89b109fa…` REQS_CHANGES、代码轮 `76796e85…` REQS_CHANGES（驳回项均有代码/实测佐证）

- ✅ [2026-10-31-cm6-line-numbers-pref.md](Archive/2026-10/2026-10-31-cm6-line-numbers-pref.md) — 大文件 CM6 视图的行号跟随「源码行号」偏好（完成 2026-10-31）
  - **根因**：大文件走 CM6 引擎时对外仍是「所见模式」（`wysiwyg=true`、`mode='edit'`），于是两套行号列都管不到它——textarea 的 `.editor-gutter` 按设计不激活（`!wysiwyg` 条件），CM6 的 `.cm-gutters` 则**无条件**装载 `lineNumbers()`，与偏好毫无关联 → 开关**完全无效**（既关不掉也开不了）
  - **偏好收敛为唯一事实源**：新增 `src/core/sourceLineNumbersPref.ts`（key / 读取 / 写入 / 变更事件），主题面板、textarea 行号列、CM6 行号栏三处共用；旧两处实现语义逐字等价（仅 `'false'` 视为关闭，脏值与 key 缺失一律视为开启，**老用户行为零漂移**）
  - **实现**：`lineNumbers()` 由 `Compartment` 包裹，新增 `setLineNumbersEnabled()` 走官方 `compartment.reconfigure`（不用 CSS 藏 `.cm-gutters`——那样会留下 gutter 占位空白）；扩展实例缓存为模块级常量并按当前状态短路
  - **提示语义修正**：判定从「是否源码模式」改为「**当前视图是否存在源码行号列**」→ CM6 视图与 textarea 源码模式**不弹**提示，Milkdown 所见 / 阅读模式仍弹
  - **防漂移**：CM6 视图标记类抽成共享常量 `CM6_VIEW_CLASS`（`src/modes/editorEngine.ts`），单测锁定字面量只出现在常量定义处
  - **验证**：vitest 80 文件 / 967 用例全绿；typecheck + build（含入口闭包）通过；浏览器实测：关 → CM6 行号栏消失且**无 gutter 残留空白**，开 → 即时恢复且文档/滚动位置不变，CM6 视图内切开关不弹提示
  - **外审**：需求轮 `d0fa5b9b…` REQS_CHANGES（6 条已处置）、计划轮 `82c03581…` APPROVED、代码轮 `7e947db0…` APPROVED（3 条驳回均有代码/实测佐证）

- ✅ [2026-10-31-theme-background-unification.md](Archive/2026-10/2026-10-31-theme-background-unification.md) — 主题背景收敛：所见背景并入阅读背景，退役 `--wysiwyg-bg`（完成 2026-10-31）
  - **根因**：`applyThemePrefs` 日/夜分支写入的 CSS 变量集合不对称——夜间分支只写 `--bg`/`--preview-bg`，从不清理日间写入的浅色内联 `--wysiwyg-bg`，暗色下容器仍挂着 `#ffffff`（浏览器实测确认）→ 行号栏 / CM6 行号栏 / 所见容器全部变亮
  - **收敛**：背景语义收敛为两套——源码编辑区（textarea / CM6 / `.editor-gutter` / `.cm-gutters`）= `--bg`；阅读 + 所见 = `--preview-bg`；**变量本身删除**（不是打补丁式 `removeProperty`）
  - **面板**：删除独立「所见背景」设置项与「所见羊皮纸」开关；旧配置字段 `wysiwygBg` / `parchmentWysiwyg` 保留并原样回写（`git revert` 后用户设置不丢）
  - **附带**：修复「源码行号只能重启才生效」——行号列是源码编辑器专属 DOM（所见/阅读模式不渲染，易被误判为需重启）；加即时提示通知 + tooltip；安装改为有界重试 + `MutationObserver` 兜底；修正幂等标志置位时机（原本会在编辑器未挂载时永久吞掉安装机会）
  - **验证**：vitest 79 文件 / 953 用例全绿；typecheck + build（含入口闭包）通过；浏览器实测：夜间冷启动 `.container` 内联样式无 `--wysiwyg-bg`、源码模式行号栏与源码区同为深色、所见模式弹提示而源码模式不弹
  - **外审**：需求轮 `a6c183c0…`、计划轮 `e6298804…`、代码轮 3 轮（`3653f0b7…` REQS_CHANGES → `92c1b891…` REQS_CHANGES → `7cc712d4…` **APPROVED**）

- ✅ [2026-10-31-wysiwyg-style-unification.md](Archive/2026-10/2026-10-31-wysiwyg-style-unification.md) — 所见模式与阅读模式样式统一（md-content 共享排版层）（完成 2026-10-31）
  - **背景**：两套渲染器（markdown-it / ProseMirror）+ 两套手写 CSS 持续漂移，所见模式 h4–h6 退化为默认字号、列表无缩进、链接/分割线/引用/表格形态各异
  - **改动**：
    - 新增 `src/styles/markdown-content.css`（共享排版层：标题/段落两端对齐/列表/链接/图片/分割线/引用/表格单元格/行内代码）
    - 新增 `src/wysiwyg/v2/plugins/contentRootClass.ts`（ProseMirror 插件注入 `class=md-content`；走 `prosePluginsCtx` 而非 `editorViewOptionsCtx`，后者会被 `editLock.ts` 整体覆写）
    - 四处内容根挂 `md-content`：阅读 `main.ts`、虚拟化预览 `virtualPreview.ts`、导出 `pdfContextExport.ts`、所见模式插件
    - `theme-panel.css` / `dark-mode.css` / `code-rendering.css` / `preview.css` / `editor.css` / `sticky-note.css` / `code-block-decoration.css` / `base.css` 的 `.preview` ↔ `.ProseMirror` 成对规则合并为 `.md-content` 单条
  - **关键设计**：作用域用普通 `.md-content`（0,1,X）而非 `:where()`——兼容 Safari 13/14 WebView；主题层 (0,3,X) 与模式层 (0,3,X) 平级 → `index.css` 顺序被测试钉死
  - **顺带修复**：暗色表格边框 `--table-border` `#4b5563` → `#64748b`（对比度 2.4:1 → 4.2:1）；暗色代码块背景 `--code-bg` `#0f1114` → `#1a1f27`（与内容区背景 `#12100d` 明确区分）
  - **验证**：浏览器逐元素 parity（10 主题 × 明暗）**未知差异 = 0**；对照改造前基线阅读模式正文排版零变更；vitest 77 文件 / 935 用例全绿；typecheck + build（含入口闭包）通过
  - **防漂移**：新增 `styleScopeAudit.test.ts`（import 顺序 / 排版属性作用域 / 白名单防腐化）+ `markdownContentMount.test.ts`（四处挂载点）+ `scripts/style-parity/` 校验页（规则溯源 `?debug=`、基线捕获 `?capture=1`）
  - **外审**：需求轮 `243cf4a9…`、计划轮 `61774985…`、代码轮 `38a8d692…` VERDICT: APPROVED

- ✅ [2026-10-30-viewport-cm6-rendering.md](Archive/2026-10/2026-10-30-viewport-cm6-rendering.md) — 阅读模式视口渲染与 CM6 大文档编辑改造（完成 2026-10-30）
  - **Stage 1**：markdown-it 全文解析 + 顶层块视口挂载；真实文件 10,894 块仅挂载 34 块、255 DOM 元素，预览约 424–678ms
  - **Stage 2**：大文档默认 CM6，小文档保留 Milkdown；同步文本、撤销、IME、标签恢复、CRLF 映射、可见公式/Mermaid widget 与目录树边界
  - **验证**：925 前端测试 + 31 Rust 测试 + typecheck/build/入口闭包全绿；阅读虚拟化、CM6 生命周期、行尾映射和 Live Preview 均通过源码审查
- ✅ [2026-10-30-large-file-tab-restore-guard.md](Archive/2026-10/2026-10-30-large-file-tab-restore-guard.md) — 大文件标签恢复绕过所见模式守卫修复（完成 2026-10-30）
  - **真机缺口**：批次 I 的打开/启动守卫未覆盖标签恢复，旧会话的 `wysiwygEnabled:true` 仍触发 17 秒与 11 秒自动 `Editor.create`
  - **修复**：所有自动启用默认在唯一构建入口前检查大文件；仅真实菜单/快捷键/通知动作豁免；标签恢复按实际模式收敛，避免重复重试并保留等待期间手动操作
  - **验证**：883 前端测试 + 31 Rust 测试 + typecheck/build 全绿；两次真机启动均无大文件自动构建；整篇预览约 4.2–4.4 秒与启动二次渲染留作后续优化
- ✅ [2026-10-30-perf-round9-plan.md](Archive/2026-10/2026-10-30-perf-round9-plan.md) — 性能优化批次 I：大文件三症状根治（完成 2026-10-30）
  - **诊断**（真机日志）：预览渲染管线已修复（134,896 → 4,383-7,600ms）；剩余三处根因 = 所见模式 Editor.create 同步阻塞 11.9-24.0s + 插件远端 manifest 拉取 47,728ms 被 await 在启动链上（HTTP 超时用主线程 setTimeout，主线程被阻塞时预算失效）+ 3,352 代码块全量布局绘制
  - **修复**：F1 落地上一轮"声称已加实则从未落地"的 `.codebox{content-visibility:auto}`（阈值门控 >200 块、**测量后才打标**、占位高度按块实测、打印/PDF/DOCX 三处克隆体解除裁剪）；F2 超大文档（≥200KB UTF-8 或 ≥10,000 行）不自动启用所见模式（非阻断提示 + 手动入口，三处守卫 + 提交前二次校验）；F3 扩展更新检查脱离就绪关键路径 + 12s 总预算 + 状态锁 + 插件就绪门控；F4 清除 bisect 脚手架；F5 失焦暂停 caret 动画
  - **自查修正**：首版把 content-visibility 挂在容器类上会破坏 Pass B 的超高块测量（离屏子树跳过布局 → 读数为 0）→ 改为逐块、测量后才打标
  - **外部审查 11 轮**（需求/计划/9 轮代码）：review_code 间歇空响应的真因是**载荷参数名大小写写错**（`CODE`/`REQUIREMENTS`）；分片送审后 4 份复审确认核心修复有效，残留建议逐条处置（采纳 8 / 驳回 5 / 列下迭代 3）
  - **实测结论**：与 Obsidian 的差距是架构性的——FlyMD 整篇渲染（装饰后 ≈44,400 个 DOM 元素），Obsidian 块级虚拟化（离屏块不入 DOM），约 40 倍量级；本批把差距从"分钟级不可用"拉回"秒级可用"，彻底对齐需独立立项做预览块级虚拟化（文档含 5 项前置问题清单）
  - **Chrome 155 实测**：离屏裁剪布局成本 23.6ms vs 155.3ms（**快 6.6 倍**）；固定 120px 占位会让文档高度虚高 1.59 倍 → 改为按块实测后高度比回到 **1.0000**；并证实本应用用自有 TreeWalker 查找面板（非原生 find），查找命中不受裁剪影响
  - **验证**：五门禁全绿（tsc 0 错 / vitest 879/879 / build+闭包 8 文件 / cargo 31/31）；**真机复测待用户执行**
- ✅ [2026-10-30-perf-round8-plan.md](Archive/2026-10/2026-10-30-perf-round8-plan.md) — 真机回归修复：超大文件启动冻结（完成 2026-10-30）
  - **诊断**：应用日志定位冻结在 renderPreview DOM 层——35k 行行号测量 O(N) 强制布局 + 3352 代码块 decorateCodeBlocks 单任务（既有成本，1MB 文件跨过阈值）；管线实测 134ms 无罪；Gdk height>0 为窗口创建期噪音待观察
  - **修复**：decorateCodeBlocks 每 100 块分片让出主线程（data-codebox 幂等）；行号栏批量测量 measureLineHeightsBatched（O(N) 布局 → ⌈N/4096⌉ 次，测量值逐字等价）
  - **验证**：五门禁全绿（tsc 0 错 / vitest 808/808 / build+闭包 / cargo 31/31）；待真机确认
- ✅ [2026-10-30-perf-round7-plan.md](Archive/2026-10/2026-10-30-perf-round7-plan.md) — 性能优化批次 G：预览 DOM 增强段抽取（完成 2026-10-30）
  - **范围**：`core/previewDomEnhance`（enhancePreviewLinks 外链安全 / enhancePreviewImages 懒加载+资产 URL+两级失败回退，逐字自 main.ts 抽出，MIME 映射抽纯函数）；光标 nudging 经回调留在调用方；8 例 jsdom 测试锁定
  - **意义**：P0-7 路线第二步完成——两段 DOM 增强具备独立可测形态，块级缓存可按块粒度接入
  - **验证**：五门禁全绿（tsc 0 错 / vitest 802/802 / build+闭包 / cargo 31/31）
- ✅ [2026-10-30-perf-round6-plan.md](Archive/2026-10/2026-10-30-perf-round6-plan.md) — 性能优化批次 F：预览渲染管线抽取 + 快照锁定（完成 2026-10-30）
  - **范围**：`core/previewRenderer`（createPreviewMarkdownIt + renderMarkdownCore 纯字符串管线，逐字自 main.ts 抽出）；main.ts ensureRenderer/renderPreview 换薄壳；15 例快照+显式断言锁定 FR-2 输出
  - **意义**：P0-7 块级缓存/增量渲染的前置安全网就位；DOM 增强段抽取留后续批次
  - **验证**：五门禁全绿（tsc 0 错 / vitest 794/794 / build+闭包 / cargo 31/31）
- ✅ [2026-10-30-perf-round5-plan.md](Archive/2026-10/2026-10-30-perf-round5-plan.md) — 性能优化批次 E：fileTree 异步门面（完成 2026-10-30）
  - **范围**：fileTree 整体懒加载（入口静态闭包移出 ~36KB，闭包门禁固化约束）、newFileSafe/newFolderSafe 收敛到 libraryFileOps 单一来源、fileTreeFacade 单例门面 + 4 例单测
  - **关键发现**：原 manualChunks 强制命名会把共享依赖吸进 chunk 使懒加载失效（闭包门禁 FAIL 抓住），已删规则交 rolldown 自动拆分
  - **验证**：五门禁全绿（tsc 0 错 / vitest 779/779 / build+闭包不含 filetree / cargo 31/31）
- ✅ [2026-10-30-perf-round4-plan.md](Archive/2026-10/2026-10-30-perf-round4-plan.md) — 性能优化批次 D：缓存与持久化收尾 D1-D3（完成 2026-10-30）
  - **范围**：docPos 相同内容跳写（签名绑定库根 + 失败不记签）、mermaid SVG 缓存字节上限 16M units（LRU 淘汰）、状态栏行列回退免分配计数
  - **验证**：五门禁全绿（tsc 0 错 / vitest 775/775 / build+闭包 / cargo check / cargo test 31/31）
- ✅ [2026-10-30-perf-round3-plan.md](Archive/2026-10/2026-10-30-perf-round3-plan.md) — 性能优化批次 6 安全子集 C1-C4（完成 2026-10-30，509edd1）
  - **范围**：codeCopy 覆盖层两阶段读写分离（每帧 reflow N→1）、在线公告延后 1.5s、math reparse 原始序列化复用（文档引用新鲜度判定）、Windows 兜底 reveal 对齐 exactly-once CAS
  - **验证**：五门禁全绿（tsc 0 错 / vitest 768/768 / build+闭包 / cargo check / cargo test 31/31）
- ✅ [2026-10-30-perf-round2-plan.md](Archive/2026-10/2026-10-30-perf-round2-plan.md) — 性能优化第二轮：运行期效率 R1-R5（完成 2026-10-30，d9735bd）
  - **范围**：Rust `scan_dirs_doc_presence` 前缀过滤 + 前端合并/重排队（收敛上轮 T3 后台全扫债务）、所见模式 markdownUpdated 管线 includes 快跳 + onChange 去重、行号栏缩放 remeasure 防抖 + 同文本去重测量、会话自动保存 fragment 复用 + 相同 payload 跳写、windowsCompositorPoke Tauri 事件 unlisten 泄漏修复
  - **验证**：五门禁全绿（tsc 0 错 / vitest 768/768 / build+闭包校验 / cargo check / cargo test 31/31）
- ✅ [2026-10-18-perf-startup-runtime-plan.md](Archive/2026-10/2026-10-18-perf-startup-runtime-plan.md) — 性能优化实施：启动速度+运行效率 T1-T8（完成 2026-10-18，fullauto perf-2026-10）
  - **范围**：启动链路 Phase A/B 重排、入口静态闭包减负（js-yaml/diffMerge 动态化+构建门禁）、文件树 watch 增量失效（N=64）、渲染收敛（任务列表预检/mermaid 并发4+按序回填）、rAF 节流/dotBlink/outline 缓存上限、窗口 exactly-once reveal、reqwest 共享 client+S3 有界缓存
  - **验证**：三视角（功能/安全/质量）+ coding-bridge 外审全 APPROVED；五门禁全绿（tsc 0 错 / vitest 758/758 / build+闭包校验 / cargo check / cargo test 27/27）
  - **产物**：.omc/fullauto/perf-2026-10/{spec,validation}.md、.omc/plans/fullauto-perf-2026-10-impl.md（含全部 Runtime Decisions）
  - **已知债务**（低危，见 validation.md）：mermaid 渲染链无超时、T3 后台 root 全扫待 Rust prefix 参数、Windows 兜底 show 绕过 CAS（pre-existing）、S3 缓存可演进 LRU

- ✅ [2026-06-26-macos-remove-isMaximized-polling.md](Archive/2026-06/2026-06-26-macos-remove-isMaximized-polling.md) — macOS 彻底删除 isMaximized 实时同步(完成 2026-06-26)
  - **根因**(Tauri #5812 / #13199):macOS WKWebView 任何调 isMaximized() 触发 looped resize 死循环
  - **方案 B** 完全避开触发条件:删 onResized/listen 路径(全平台),Rust 端简化为 baseline-only
  - **用户实测确认**:"测试过了,正常" + "现在那个修改尺寸后的 bug 也没有了"
  - **测试**:5 用例新增(简化版 API),全量 607/607 通过
  - **trade-off**:键盘/系统菜单最大化时按钮图标不实时更新(可接受)
- ✅ [2026-06-26-macos-rust-emitter-abandoned.md](Archive/2026-06/2026-06-26-macos-rust-emitter-abandoned.md) — macOS Rust 端 emitter 方案失败(已放弃 2026-06-26)
  - **失败原因**:Rust `on_window_event` 在 macOS 上高频触发 + is_maximized() 调 macOS 死循环 = 比 42b39f3 慢循环更严重
  - **教训**:`on_window_event` 不能简单照搬前端的 setTimeout 50ms 模式(频率远超前端 onResized)
  - **保留**作为后续 macOS 死循环排查的参考
- ✅ [2026-06-26-macos-resize-deadlock-fix.md](Archive/2026-06/2026-06-26-macos-resize-deadlock-fix.md) — macOS 改变窗口尺寸后窗口无响应(完成 2026-06-26,部分修复)
  - **根因**(Tauri #5812 / #13199):macOS 上 onResized 回调里同步调 isMaximized() 触发 looped resize events,100% CPU + webview IPC 全部挂起
  - **修复**(commit `42b39f3`):maximizedState.ts 加 3 层防御 — 异步隔离(setTimeout 50ms) + scheduleSync debounce + re-entrancy guard
  - **用户实测确认**:"调整尺寸后可以使用 cmd+q 退出",主防线有效
  - **测试**:7 用例新增,全量 609/609;coding-bridge 复审,采纳 2 高 + 1 中,不采纳项经说明
  - **残留**:用户同时报告"拖拽后回弹到屏幕左侧",独立症状,留新任务
- ✅ [2026-06-26-macos-tabbar-drag-and-compact-titlebar-fix.md](Archive/2026-06/2026-06-26-macos-tabbar-drag-and-compact-titlebar-fix.md) — macOS 紧凑标题栏状态僵死 + tabbar-row 拖拽失效(完成 2026-06-26)
  - **根因**:`focusModeHost.ts` 3 个 setter 把 `compactTitlebar` 写死为 true;`window.css` macOS tabbar-row 设 no-drag 但 JS 兜底被 webkit 不冒泡吞掉
  - **修复**(commit `e0771c2`):setter 真实读写 + main.ts 启动序列同步从 store 加载 + 移除 macOS no-drag 覆盖
  - **测试**:14 用例全过,全量 602/602;coding-bridge 复审,采纳中风险 #4 #5,误判项经实测确认安全
  - **残留**:A 类(macOS 最大化顶部留白)未处理,需切到 `titleBarStyle: Overlay` 路径,留作独立任务

### Archive

#### 2026-06

- ✅ [2026-06-16-macos-exit-hardening.md](Archive/2026-06/2026-06-16-macos-exit-hardening.md) — macOS 退出/关闭流程加固(完成 2026-06-17,Codex 网关不可用,Claude 独立完成原型与验证)
  - **基线提交** c3a38c0/1cbd1df/2000095/40d8f07/d971884 (4 fix + 1 chore) 被 Claude+Codex 联合 review 后识别 6 个 P0-P2 问题
  - **T1 ✅** (8c88913) performExit first-wins 幂等锁 + exitNow 调 stopAutoSave
  - **T2 ✅** (8a03b23) Menu::default 第一项 App submenu 末尾 Quit 替换为 flymd.quit,消除 Cmd+Q 旁路 + 多窗口 fallback
  - **T3 ✅** (4c2b9cc) TabManager.exportState 加 includeDirtyContent opts,discard 路径不持久化 dirty 内容
  - **T4 ✅** (05e3606) 会话自动保存可终止 + storage key 按 window.label 隔离 + 老 key 一次性迁移
  - **T5 ✅** (dc2e0d7) SHUTDOWN_SYNC_TIMEOUT_MS 抽常量 + 文档化双层 timeout 语义
  - **T6 ✅** (2f6961f) x86 脚本: rustup 探针/brew 检测/sort | tail -1 取最新 DMG
  - **已知残留**(下一轮重构): I6 Promise.race 不取消底层 webdav / I8 setTimeout(0) 经验性手段
  - **验证**: npx tsc --noEmit 29 行 = 基线 + npm test 3 failed/572 passed = 基线 + cargo check exit 0
- ✅ [2026-06-13-math-and-mermaid-render-fix.md](Archive/2026-06/2026-06-13-math-and-mermaid-render-fix.md) — 修复 math/katex/latex 围栏代码块 + KaTeX 失败可观测性 + flow/seq 别名 + mermaid 错误兜底(完成 2026-06-13)
- ✅ [2026-06-13-wysiwyg-html-inline-tags.md](Archive/2026-06/2026-06-13-wysiwyg-html-inline-tags.md) — 所见模式 sub/sup/abbr HTML 内联标签渲染(完成 2026-06-14)
  - remark 插件合并配对 HTML 标签 + $markSchema mark 定义 + remark-stringify handlers
  - 610/610 测试通过(含新增 8 用例)
  - **T1 ✅** `main.ts` `highlight()`: math/katex/latex 三个 lang 统一输出 `<pre class="md-math-block">` 占位,走 `renderKatexPlaceholders` 二次渲染
  - **T2 ✅** `renderKatexPlaceholders` + `highlight()` 增加 `DEBUG_RENDER` 节点数日志
  - **T3 ✅** `highlight()` 新增 flow/seq 别名(走 mermaid 占位);`renderMermaidIn` 错误回填 DOM(`.mmd-figure.mmd-error`);`preview.css` 红色错误样式
  - **T4 ✅** 新增 `src/markdownItKatexBlocks.test.ts` 9 用例(含 XSS 转义 + flow/seq 别名)
  - **验证**:`npm run build` ✅(37.74s) + `npm test` 562/562 ✅
- ✅ [2026-06-13-wysiwyg-complex-block-edit.md](Archive/2026-06/2026-06-13-wysiwyg-complex-block-edit.md) — 所见模式复杂块(KaTeX/Mermaid/HTML Table)编辑稳定性改造(完成 2026-06-13)
  - **PR-1 ✅** (commit 961605c) 冻结锁 + 浮层源码编辑全改造
    - B1 ✅ editLock 工具(acquireEditLock / withEditLock / bindEditLockEditor)
    - B2 ✅ enterLatexSourceEdit 接入冻结锁
    - B3 ✅ focusout 替换全局 mousedown 捕获
    - B4 ✅ overlay 位置 ResizeObserver + scroll 实时跟随
    - B5 ✅ 反序列化改用 dataset.value,不再 regex 截断
    - B6 ✅ _mathEditingActive 节点标记替代 500ms 硬定时
    - B7 ✅ enterMermaidSourceEdit 浮层入口
    - B8 ✅ enterTableSourceEdit 浮层入口
    - B9 ✅ overlay 错误条(overlayError.ts)统一收口
    - B10 ✅ 10 用例(editLock acquire/release/重入/异常路径)
  - **PR-2 ✅** (commit 8b92130) 体验优化
    - A1 ✅ math NodeView 铅笔按钮(hover 显示,无 dblclick 提示)
    - A2 ✅ mermaid 节点右下角编辑按钮
    - A3 ✅ 块级↔行内公式互转(convertMathNodeType + 浮层按钮)
    - A4 ✅ math 节点内嵌 inline error(渲染失败显示)
    - A5 ✅ +7 用例(overlayError 行为 + window 桥契约)
  - **验证**:`npx tsc --noEmit` 改动文件 0 错误 + `npx vitest run` 594/594 ✅(587+7)
  - **新增依赖**:无
- ✅ [LIB_LIBRARY_ICON_STYLING_PLAN.md](Archive/2026-06/LIB_LIBRARY_ICON_STYLING_PLAN.md) — 根行 Home 图标补 scheme 配色(完成 2026-06-04)
  - **T1 ✅** style.css: 5 条 `.lib-ico-library` path 规则(scope `body.lib-color-depth`),沿用 `.lib-ico-folder` 模式
  - **T2 ✅** 验证: `npm run build` ✅(18.91s) + `npm test` 139/139 ✅
  - 提交:`b1e04d6`
- ✅ [LIB_COLOR_DEPTH_TOGGLE_PLAN.md](Archive/2026-06/LIB_COLOR_DEPTH_TOGGLE_PLAN.md) — 主题设置加"彩色库树"开关(完成 2026-06-04)
  - **T1 ✅** i18n: `theme.libColorDepth` zh + en
  - **T2 ✅** fileTree.ts: 算 scheme `(level%5)+1` 写入 `data-scheme`
  - **T3 ✅** style.css: 6 个 scheme 变量 + 5 阶 scheme 规则(scope `body.lib-color-depth`)+ 原配色兜底
  - **T4 ✅** theme.ts: `flymd:lib:colorDepth` localStorage + `body.lib-color-depth` class + 面板 toggle
  - **T5 ✅** 验证:`npm run build` ✅、`npm test` 139/139 ✅
  - 提交:`a5af81c`
- ✅ [LIB_TREE_DEPTH_STYLING_PLAN.md](Archive/2026-06/LIB_TREE_DEPTH_STYLING_PLAN.md) — 库树样式按层级彩虹循环 + 文件夹展开态更亮(完成 2026-06-04)
  - **T1 ✅** 6 色调色板(亮/暗模式 + body.light-mode)
  - **T2 ✅** 12 阶 `[data-depth="N"]` 规则(连接线 + 文件夹图标)
  - **T3 ✅** buildDir 加 level 参数,row 写 data-depth
  - **T4 ✅** 修复 WebKitGTK SVG currentColor 失效(v3 commit b1112ed — 仅切 stroke 到 CSS,但 color→currentColor 链仍断)
  - **T5 ✅** 彻底绕开 currentColor 链,直接对 path 写 stroke/fill var()(v4 commit 7c09a46)
  - **T6 ✅** build + test 验证:`npm run build` ✅、`npm test` 139/139 ✅
- ✅ [DIFF_DIALOG_FOLLOWUP_PLAN.md](Archive/2026-06/DIFF_DIALOG_FOLLOWUP_PLAN.md) — 文本对比框 3 缺陷修复(完成 2026-06-04)
  - **T1 ✅** i18n 加 `filewatch.diff.btn.applyAll` zh + en
  - **T2 ✅** `copyHunkToRight / copyHunkToLeft` 改 `hunk.rows.length === 0` 判空,修复空行丢失
  - **T3 ✅** diffMerge 2 个新增回归 case(中间空行新增 / 多空行减少)
  - **T4 ✅** `dialog.ts` 加"全部应用到右侧"按钮 + `applyAllHunksLeftToRight`(大文件降级模式禁用)
  - **T5 ✅** `applyHunkLeftToRight` 滚动保护:caret 行号推算 + 三 pane 同步 scrollTop
  - 验证:`npm run build` ✅、`npm test` 139/139 ✅、三视角(architect/security/code-quality)全 APPROVED
- ✅ [2026-06-02-open-file-external-change-watch.md](Archive/2026-06/2026-06-02-open-file-external-change-watch.md) — 打开文件外部更改监听（一期 MVP,完成 2026-06-03,⚠️ 未经 codex 复核）
  - **PR-1 ✅**（核心模块 + 主流程集成,1.1–1.12 子任务全部完成）
  - **PR-1.1 ✅**（codex review 修 7 个 P0/P1 阻断 bug,commit 371997b）
  - **PR-2 ✅**（模态抽离 + 偏好面板 3 开关 + 中英双文档,commit 27f3f8a）
  - **PR-2.1 ✅**（codex review 修 1 P1 阻断 + 2 P2,commit a0aa86e）
  - **PR-3 ✅**（≤1MB SHA-1 hash 优化,降 false positive,commit 62d6709）
  - 详见 [2026-06-04-external-watch-pr1-fixes.md](Archive/2026-06/2026-06-04-external-watch-pr1-fixes.md) / [2026-06-04-external-watch-pr2.md](Archive/2026-06/2026-06-04-external-watch-pr2.md) / [2026-06-04-external-watch-pr3-hash.md](Archive/2026-06/2026-06-04-external-watch-pr3-hash.md)
- ✅ [EXTERNAL_WATCHER_STAT_FALLBACK_PLAN.md](Archive/2026-06/EXTERNAL_WATCHER_STAT_FALLBACK_PLAN.md) — 库外文件外部变更 stat fallback 修复(完成 2026-06-04)
  - **T1 ✅** Rust `stat_any` command(`src-tauri/src/main.rs`)
  - **T2 ✅** 前端 `statFileAnySafe` 两跳包装(`src/core/fsSafe.ts`)
  - **T3 ✅** `createOpenFileWatcher` 注入 `stat: statFileAnySafe`(`src/main.ts`)
  - 验证:`npm run build` ✅、`cargo check` ✅、三视角(architect/security/code-quality)全 APPROVED
- ✅ [EXTERNAL_WATCHER_LIBFILE_EVENT_DELIVERY_PLAN.md](Archive/2026-06/EXTERNAL_WATCHER_LIBFILE_EVENT_DELIVERY_PLAN.md) — 库外文件 watch 事件轮询兜底(完成 2026-06-04)
  - **T1 ✅** 调研:plugin-fs `fs:allow-watch` 已是 `**`,scope 不阻塞;问题在 watch 在库外路径的事件投递不可靠
  - **T2 ✅** 决策:方案 C(轮询 fallback),0 新依赖 0 新 Rust,复用既有 `checkChange` + `statFileAnySafe`
  - **T3 ✅** `openFileWatcher` 新增 `pollingTimer` 字段 + `startPolling/stopPolling`,失败兜底 + 收到事件即停
  - **T4 ✅** `checkChange` 入口加 `cancelled` 早返,关闭已存在的 race
  - 验证:`npm run build` ✅、`npm test` 137/137 ✅、三视角(architect/security/code-quality)全 APPROVED
- ✅ [2026-06-05-lib-icon-depth-color-cascade-fix.md](Archive/2026-06/2026-06-05-lib-icon-depth-color-cascade-fix.md) — 库树图标深层(≥5级)配色钉死修复(完成 2026-06-05,经 codex 复核)
- ✅ [2026-06-07-lib-rail-uses-child-scheme.md](Archive/2026-06/2026-06-07-lib-rail-uses-child-scheme.md) — 库树 rail 颜色改用首子节点 scheme(完成 2026-06-07,经 codex R1 复审)
  - **T1 ✅** fileTree.ts: 移除 2 处 `kids.dataset.scheme` 写入(根容器 line 1238 + 递归 line 737)
  - **T2 ✅** style.css: rail 5 条规则改 `:has(> .lib-node[data-scheme=N])` 取首子 scheme
  - **T3 ✅** 注释更新,反映新策略
  - **T4 ✅** build 28.64s ✅ + test 139/139 ✅
  - **codex 2 轮**:R1 抓到根容器残留写点(已修),R2 误报 REJECT(我方判断:根行不连贯只发生在树最顶端,可接受)
  - **T1 ✅** 根因:旧 CSS 用后代选择器 `[data-scheme=N] .lib-ico path`,深层图标祖先链含多个 scheme 载体,5 条规则同特异性,源码末条(`[data-scheme=5]`)恒胜 → ≥5 级图标被钉死第 5 色
  - **T2 ✅** 修复:scheme 载体只设 `--lib-ico-stroke` 变量,path 走 `var(--lib-ico-stroke, currentColor)` 就近继承;40 → 20 行
  - **T3 ✅** 同步:5 色调色板 `--lib-color-2..5` 按绿-橙-蓝-黄重排(亮/暗/body.light-mode 三套)
  - **T4 ✅** 同步:`buildDir` 文件 scheme 计算统一为 `level`,与文件夹共用 `level%5+1`,文件图标与 rail 严格同步
  - **T5 ✅** 验证:`npx tsc --noEmit` ✅、codex 复审通过、用户 ≥6 级嵌套目录实测各级正确循环
- ✅ [PDF_EXPORT_COMPLETENESS_FIX_PLAN.md](Archive/2026-06/PDF_EXPORT_COMPLETENESS_FIX_PLAN.md) — PDF 右键导出完整性修复(完成 2026-06-07,经 codex 复核)
  - **T1 ✅** main.ts: 抽取 `renderMermaidIn` + 新增 `flymdRenderMarkdownToContainer`(复用主预览渲染管线)
  - **T2 ✅** pdfContextExport: 挂载后再渲染,透传 filePath
  - **T3 ✅** pdfContextExport: 错误/成功提示去重(移除双重 overlay.fail,区分"未提供"与"显式为空" content)
  - **T4 ✅** pdf.ts: 图片内联移至挂载后,真实布局下等待
  - **T5 ✅** progressOverlay: 遮罩弱化(`rgba(15,23,42,.28)`)+ 暗色主题适配
  - **T6 ✅** `npm run build` ✅
  - **T7 ✅** codex 复审追加 3 项:data-abs-path 安全(始终基于 src 重写)、移除多余 WebDAV remap、Tauri 兜底 URL 泄漏守卫
  - 验证:`npm run build` ✅(44.17s,exit 0)
- ✅ [PDF_EXPORT_ALWAYS_LIGHT_THEME_PLAN.md](Archive/2026-06/PDF_EXPORT_ALWAYS_LIGHT_THEME_PLAN.md) — PDF 始终白底 + Mermaid classDiagram 文字可见(完成 2026-06-07,经 3 轮 codex 复审最终 APPROVED)
  - **根因**:Mermaid cache key 不含 theme + mermaidReady 一次性初始化;`body.dark-mode .preview !important` 硬编码色值不读 CSS 变量;临时改 document.body 引发 UI 闪烁 + 中途切换被吞
  - **T1 ✅** pdf.ts: `resolvedBg='#ffffff'` 硬编码;`LIGHT_THEME_VARS` 22 个 CSS 变量 + `applyLightThemeVars(exportRoot)`
  - **T2 ✅** pdf.ts: 移除 `document.body.classList` 操作(零全局状态污染)
  - **T3 ✅** pdf.ts: offscreen `mount` 内追加 `<style>`,用 `.preview.flymd-export-preview` (0,2,0) + !important 覆盖 `body.dark-mode` 的 hardcoded 规则(链接/hljs token/table 斑马纹/blockquote/hr/pre)
  - **T4 ✅** main.ts: `flymdReRenderMermaidIn` 走 no-cache 路径——`invalidateMermaidSvgCache` + `mermaidReady=false` + `mermaid.initialize(lightCfg)`(theme='default',删 themeVariables)+ 仅成功时 `mermaidReady=true`
  - **T5 ✅** pdfContextExport.ts: 注释更新,反映新方案
  - **Codex 3 轮**:R1 REJECTED(2 阻断)、R2 REJECTED(1 阻断 dark-mode !important 漏)、R3 APPROVED(0 blocker/0 important/0 nit)
  - 验证:`npm run build` ✅(40.31s,exit 0)
- ✅ [2026-06-07-phase-f-tsignore-cleanup.md](Archive/2026-06/2026-06-07-phase-f-tsignore-cleanup.md) — Phase F 第一步:非 main.ts 范围 @ts-ignore 全部清零(完成 2026-06-07,经 codex 2 轮联合复审)
  - **Codex 2 轮**:R1 Claude 4/5 采纳+1/5 质疑(docx.ts:304 保留);R2 Codex 实测推翻 Claude 质疑,5/5 全采纳
  - **T1 ✅** `uploader/imgla.ts:25` 删 @ts-ignore(line 26 已是 `(window as any)`)
  - **T2 ✅** `uploader/s3.ts:12` 删 @ts-ignore(line 13 同样模式)
  - **T3 ✅** `core/logger.ts:65,77` 删 @ts-ignore + 去掉 `(BaseDirectory as any)` 包装(plugin-fs 已 re-export 真实枚举)
  - **T4 ✅** `exporters/docx.ts:304` 删 @ts-ignore(line 305 `const html2pdfMod: any` 已吸收属性类型)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 188/188 通过、@ts-ignore 30→23
  - 提交:`b1c75c6`(已推送 origin)
- ✅ [2026-06-07-phase-f-main-console-cleanup.md](Archive/2026-06/2026-06-07-phase-f-main-console-cleanup.md) — Phase F 第二步:main.ts console.log 降噪(完成 2026-06-07,经 codex 2 轮联合复审)
  - **Codex R1**:31 个 console.log 逐行判定 20 REMOVE/1 GUARD/10 KEEP
  - **Codex R2**:4/4 全部 APPROVED,采纳 5237 注释清理建议
  - **T1 ✅** 删 21 行:启动日志 3 条 + Mermaid 12 条 + WYSIWYG 2 条 + deleteFileSafe 内部 2 条 + 浏览器模式兜底 1 条 + 4321 周围 setTimeout 死代码
  - **T2 ✅** GUARD 1 条:11373 启动性能用 DEBUG_RENDER 守护(tsc 拒绝 import.meta.env.DEV,改用项目已有 DEBUG_RENDER 模式)
  - **T3 ✅** KEEP 10 条:5 DEBUG_RENDER 守护 + 2 deleteFileSafe 留痕 + 1 降级 + 1 插件市场 URL
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 188/188 通过、main.ts 净 -21 行
  - 提交:`aaa84b4`(已推送 origin)
- ✅ [2026-06-07-batch2-contextmenu-extract.md](Archive/2026-06/2026-06-07-batch2-contextmenu-extract.md) — Batch 2 修订:搬真无状态小工具(完成 2026-06-07,经 codex 联合复审)
  - **决策修订**:原计划搬 `buildBuiltinContextMenuItems`(162 行),因与 main.ts 12 个函数耦合过深放弃,改为搬真无状态工具
  - **T1 ✅** `src/utils/scheduling.ts` 新建:nowMs + scheduleAfterFirstPaint(34 行,纯函数)
  - **T2 ✅** `src/utils/libraryPrefs.ts` 新建:2 常量 + LibrarySide type + 4 localStorage 工具(37 行)
  - **T3 ✅** main.ts 移除对应定义,改 import 引用(净 -42 行)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 188/188 通过、Codex 复审 APPROVED(沙箱 EROFS 无法跑 test 但验证语义等价/类型一致/无耦合)
  - 提交:`4d8bdc1`(已推送 origin)
- ✅ [2026-06-07-phase-f-main-ts-ignore-removal.md](Archive/2026-06/2026-06-07-phase-f-main-ts-ignore-removal.md) — Phase F 第三步:main.ts 死代码删除 + @ts-ignore 清理(完成 2026-06-07,经 codex 2 轮联合复审)
  - **Codex R1**:发现 main.ts:557-701 嵌套 145 行死代码(3 个函数声明被包进 `hashMermaidCode` 循环块作用域,不可达)+ 2 个无效 listener 注册
  - **Codex R2**:APPROVED 0 blocker/0 important/0 nit,验证结构边界完整 + imePatch 行为覆盖
  - **T1 ✅** 删 main.ts:557-701 共 145 行死代码(Python 精确范围删除)
  - **T2 ✅** 删 main.ts:8606-8609 共 4 行(2 listener + 2 @ts-ignore)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 188/188 通过、@ts-ignore 21→10(-11)
  - 提交:`08b144c`(已推送 origin)
- ✅ [2026-06-07-batch3-main-ts-extract-3-modules.md](Archive/2026-06/2026-06-07-batch3-main-ts-extract-3-modules.md) — Batch 3:抽离 visualColumn/frontMatter/previewPath(完成 2026-06-07,经 codex R2 联合复审 APPROVED)
  - **T1 ✅** `src/utils/visualColumn.ts` 新建:advanceVisualColumn/calcVisualColumn/offsetForVisualColumn(35 行,纯函数,12 tests)
  - **T2 ✅** `src/core/frontMatter.ts` 新建:splitYamlFrontMatter/parseFrontMatterMeta(80 行,17 tests,plugin runtime 仍 re-export)
  - **T3 ✅** `src/utils/previewPath.ts` 新建:5 个预览路径工具 + 常量(132 行,32 tests);参数化改造(显式 second arg currentFilePath 替代闭包全局)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 249/249 通过(原 188 + 新增 61)、main.ts 净 -186 行(11692→11506)
  - 提交:`75ef51a`(已推送 origin)
- ✅ [2026-06-07-batch4-main-ts-extract-3-modules.md](Archive/2026-06/2026-06-07-batch4-main-ts-extract-3-modules.md) — Batch 4:抽离 taskList/outlineHeadsCache/recentFiles(完成 2026-06-07,经 codex R2 联合复审 APPROVED)
  - **T1 ✅** `src/plugins/markdownItTaskList.ts` 新建:scanTaskList/applyMdTaskListPlugin(95 行,16 tests)
  - **T2 ✅** `src/ui/outlineHeadsCache.ts` 新建:type + 4 函数(75 行,15 tests jsdom);模块级 `_outlineHeadsCache` 封闭
  - **T3 ✅** `src/core/recentFiles.ts` 新建:RECENT_MAX + 2 函数(38 行,10 tests);参数化 store 替代闭包全局,8 处 call site 补传
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 290/290 通过(原 249 + 新增 41)、main.ts 净 -147 行(11506→11359)
  - 提交:`e4309f8`(已推送 origin)
- ✅ [2026-06-07-batch5-main-ts-extract-2-modules.md](Archive/2026-06/2026-06-07-batch5-main-ts-extract-2-modules.md) — Batch 5:抽离 calloutPreviewEvents/contextMenuContext(完成 2026-06-07,经 codex R2 联合复审 APPROVED)
  - **T1 ✅** `src/plugins/calloutPreviewEvents.ts` 新建:onCalloutFoldClick/onCalloutCopyClick(54 行,8 tests jsdom)
  - **T2 ✅** `src/ui/contextMenuContext.ts` 新建:2 builder + ContextMenuDeps/Mode(85 行,10 tests jsdom)
  - **关键**:ContextMenuContext type 复用 contextMenus.ts(避免重复定义);deps 对象参数化替代 5 个闭包全局;mode 收窄到 'edit' | 'preview' | 'wysiwyg'
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 308/308 通过(原 290 + 新增 18)、main.ts 净 -91 行(11359→11268)
  - 提交:`6e8c495`(已推送 origin)
- ✅ [2026-06-07-batch6-main-ts-extract-2-modules.md](Archive/2026-06/2026-06-07-batch6-main-ts-extract-2-modules.md) — Batch 6:抽离 docPosition/previewMeta(完成 2026-06-07,经 codex R2 联合复审 2 轮 APPROVED)
  - **T1 ✅** `src/core/docPosition.ts` 新建:createDocPositionStore factory(110 行,10 tests);deps getter 模式封装 7 个闭包状态
  - **T2 ✅** `src/ui/previewMeta.ts` 新建:injectPreviewMeta + set/isPreviewMetaVisible(170 行,10 tests jsdom)
  - **关键修复**:R2 首轮抓 `window.flymdFetchPageTitle` 全局暴露被误删(wysiwyg/v2:800 仍引用),已回填 fetchPageTitle 定义后
  - **清理**:3 个未用 import(`resolveMetadataLabel` / `set/isPreviewMetaVisible` 已被新模块内化)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 328/328 通过(原 308 + 新增 20)、main.ts 净 -227 行(11279→11052)
  - 提交:`b737d88`(已推送 origin)
- ✅ [2026-06-07-batch7-main-ts-extract-2-modules.md](Archive/2026-06/2026-06-07-batch7-main-ts-extract-2-modules.md) — Batch 7:抽离 libraryFileOps/topMenu(完成 2026-06-07,经 codex R2 联合复审 2 轮 APPROVED)
- ✅ [2026-06-07-batch8-main-ts-extract-2-modules.md](Archive/2026-06/2026-06-07-batch8-main-ts-extract-2-modules.md) — Batch 8:抽离 codeCopyEvents/mainTopMenus(完成 2026-06-07,经 codex R2 复审 APPROVED)
  - **T1 ✅** `src/core/libraryFileOps.ts` 新建:deleteFileSafe + newFileSafe(85 行,8 tests);纯 FS 助手,无 main-local 闭包
  - **T2 ✅** `src/ui/topMenu.ts` 新建:showTopMenu + TopMenuItemSpec(120 行,10 tests jsdom);模块级 _topMenuDocHandler 状态封闭
  - **pre-existing 风险**:R2 抓 `deleteFileSafe` 非空目录兜底不可达(Tauri remove throw),属 pre-existing(HEAD 7159ea8 已存在),按 CLAUDE.md 不做范围外改动,降级为后续 batch 修复
  - **中间状态事故**:旧块删除与新 import 加入之间出现半残态,用户报告顶部 UI 缺失,立即修复并恢复
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 346/346 通过(原 328 + 新增 18)、main.ts 净 -181 行(11055→10874)
  - 提交:`13e05fb`(已推送 origin)
- ✅ [2026-06-07-batch8-main-ts-extract-2-modules.md](Archive/2026-06/2026-06-07-batch8-main-ts-extract-2-modules.md) — Batch 8:抽离 codeCopyEvents/mainTopMenus(完成 2026-06-07,经 codex R2 复审 APPROVED)
  - **T1 ✅** `src/ui/codeCopyEvents.ts` 新建:initCodeCopyEvents(82 行,9 tests);capture 阶段 DOM click 委托,纯文本/Alt 围栏/clipboard 兜底
  - **T2 ✅** `src/ui/mainTopMenus.ts` 新建:createMainTopMenus factory(162 行,14 tests);22-deps 参数化封装 file-level 状态
  - **T3 ✅** main.ts 接线:let/函数包装器模式,setMode 走 deps setter 保留原观察行为
  - **关键设计**:工厂 `let` 赋值在 `function` 包装器之后,函数声明 hoist 避免 TDZ;deps getter/setter 模式替代直接 `mode = ...` 闭包写入
  - **pre-existing 保留**:`ok = true` in finally(Codex R2 已确认非本批范围)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 369/369 通过(原 346 + 新增 23)、main.ts 净 -130 行(10874→10744)
  - 提交:`c757f9b`(已推送 origin)
- ✅ [2026-06-08-callout-copy-text-button.md](Archive/2026-06/2026-06-08-callout-copy-text-button.md) — callout 复制按钮改文字式 + 已复制/1.2s 还原(完成 2026-06-08,经 codex R2 复审 2 轮 APPROVED)
  - **T1 ✅** markdownItCallout.ts: 删除 getCopyIcon,line 279 改为"复制"文字
  - **T2 ✅** calloutPreviewEvents.ts: async IIFE,成功改"已复制"+ 1.2s 还原
  - **T3 ✅** wysiwyg/v2/plugins/callout.ts: 同步 WYSIWYG NodeView 路径(innerHTML → textContent)
  - **T4 ✅** callout-copy-icon.css: 适配文字按钮(去 svg 规则,加 padding/font-size)
  - **T5 ✅** 新增 2 测试(成功改文案+还原、失败不改文案)
  - **设计取舍**: callout 失败时静默(不写"复制失败"),与 codeCopyEvents 略有差异
  - **Codex R1 REJECTED**: P1 抓 WYSIWYG 路径未修(已修);R2 APPROVED
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 371/371 通过(原 369 + 新增 2)
  - 提交:`52a3eef`(已推送 origin)
- ✅ [2026-06-08-batch9-main-ts-extract-2-modules.md](Archive/2026-06/2026-06-08-batch9-main-ts-extract-2-modules.md) — Batch 9:抽离 networkProxyFetchShim/windowPlacement(完成 2026-06-08,经 codex R3 复审 3 轮 APPROVED)
  - **T1 ✅** `src/core/networkProxyFetchShim.ts` 新建:createNetworkProxyFetchShim factory(180 行,9 tests);fetch proxy 走 Tauri plugin-http
  - **T2 ✅** `src/windows/windowPlacement.ts` 新建:createWindowPlacement factory(140 行,10 tests);3 个 Tauri 窗口几何函数
  - **新建目录**: `src/windows/` 后续 Tauri 窗口工具归宿
  - **设计要点**: windowPlacement deps 必填(避免 Vite ESM 不支持 require);factory 内部不调 Tauri(只捕获引用),TDZ 安全
  - **R2 REJECTED** P0 修复: `require()` 改静态 import + 误删 `ensurePreviewLinkHandlingBound` 调用已回填
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 390/390 通过(原 371 + 新增 19)、main.ts 净 -269 行(10744→10475)
  - 提交:`c6e5b54`(已推送 origin)
- ✅ [2026-06-08-batch10-main-ts-extract-2-modules.md](Archive/2026-06/2026-06-08-batch10-main-ts-extract-2-modules.md) — Batch 10:抽离 windowsCompositorPoke/windowResize(完成 2026-06-08,经 codex R3 复审 3 轮 APPROVED)
  - **T1 ✅** `src/windows/windowsCompositorPoke.ts` 新建:createWindowsCompositorPoke factory(140 行,7 tests);Windows 透明无边框拖动残影/白条兜底
  - **T2 ✅** `src/windows/windowResize.ts` 新建:createWindowResize factory(240 行,10 tests);8 边/角 handle + DPI 感知 `computeResize` 纯函数
  - **T3 ✅** main.ts 接线:import + factory 实例化 + 调用站点替换
  - **Codex 3 轮**:R1 REJECTED(mock 嵌套层次不一致 + stop() 未清 listener)/R2 REJECTED(bind 返回 `{dispose}` 对象非函数)/R3 APPROVED
  - **关键修复**: type 签名 `Promise<{ dispose: () => void } | null>` + `maximizedBinding?.dispose()` 调清理
  - **pre-existing 保留**: computeResize 左/上拖动数学(负 delta 反而让窗口变宽,与原 main.ts 一致)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 407/407 通过(原 390 + 新增 17)、main.ts 净 -319 行(10475→10156)
  - 提交:`d011364`(已推送 origin)
- ✅ [2026-06-08-batch11-main-ts-extract-titlebar-status.md](Archive/2026-06/2026-06-08-batch11-main-ts-extract-titlebar-status.md) — Batch 11:抽离 titlebarStatus 状态镜像层(完成 2026-06-08,经 codex R2 复审 APPROVED)
- ✅ [2026-06-08-batch12-main-ts-extract-sticky-todo-actions.md](Archive/2026-06/2026-06-08-batch12-main-ts-extract-sticky-todo-actions.md) — Batch 12:抽离 stickyTodoActions 工厂(便签模式待办交互,完成 2026-06-08,经 codex 4 轮 R4 复审 APPROVED)
- ✅ [2026-06-08-batch13-main-ts-extract-wysiwyg-caret.md](Archive/2026-06/2026-06-08-batch13-main-ts-extract-wysiwyg-caret.md) — Batch 13:抽离 wysiwygCaret 工厂(WYSIWYG caret 反馈子系统,完成 2026-06-08,经 codex R2 复审 APPROVED)
  - **T1 ✅** `src/ui/titlebarStatus.ts` 新建:createTitlebarStatus factory(200 行,20 tests);8 个状态镜像函数聚类
    - refreshTitle / refreshStatus / syncToggleButton / setUpdateBadge
    - getScrollPercent / setScrollPercent / saveScrollPosition / restoreScrollPosition
  - **T2 ✅** main.ts 接线:工厂 `let ... | null` 延迟实例化,90+ 调用站点 `titlebarStatusApi?.xxx()` 可选链
  - **关键设计**:工厂先 let null,DOM 查询就绪后实例化(行 1710+);可选链统一 init 前静默跳过,无 null guard 噪声
  - **Codex R2**:APPROVED 0 blocker / 0 important,4 个 nit 已修(editor 类型 / scheduleOutlineUpdate 必填 / 1217 可选链 / 9857 注释 typo)
  - **pre-existing 保留**:fastInfo 优先 + slice 回退、setScrollPercent clamp [0,1]、restore 重试 50/100/200ms
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 427/427 通过(原 407 + 新增 20)、main.ts 净 -105 行(10050→9945)
  - 提交:`743ec6c`(已推送 origin)
- ✅ [2026-06-08-batch14-main-ts-extract-outline.md](Archive/2026-06/2026-06-08-batch14-main-ts-extract-outline.md) — Batch 14+15:抽离 outline 子系统(Markdown / WYSIWYG / PDF 大纲,完成 2026-06-08,经 codex R1 复审)
  - **T1 ✅** `src/modes/outline.ts` 新建:createOutline factory(570 行,14 tests);10 函数 + 10 状态闭包
    - renderOutlinePanel / getOutlineContext / bindOutlineScrollSync / onOutlineScroll / updateOutlineActive
    - renderPdfOutline / bindPdfOutlineClicks
    - scheduleOutlineUpdate(200ms 防抖) / scheduleOutlineUpdateFromSource / ensureOutlineObserverBound
  - **关键设计**:PDF 路径走 pdfjs 动态 import + 缓存 Map keyed by filePath;stat.mtime 兼容 `Date | null`;titlebarStatusApi 引用 outlineApi.scheduleOutlineUpdate(行 ~1714 先实例化,TDZ 安全)
  - **外部共享**:_outlineLastSignature 走 getter/setter pair 注入
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 475/475 通过(原 461 + 新增 14)、main.ts 净 -514 行(9753→9239)
  - 提交:`a9531f8`(已推送 origin)
- ✅ [2026-06-08-batch16-main-ts-extract-wysiwyg-auto-newlines.md](Archive/2026-06/2026-06-08-batch16-main-ts-extract-wysiwyg-auto-newlines.md) — Batch 16:抽离 wysiwygAutoNewlines 工厂(WYSIWYG 自动换行,完成 2026-06-08)
  - **T1 ✅** `src/modes/wysiwygAutoNewlines.ts` 新建:createWysiwygAutoNewlines factory(155 行,12 tests);2 函数
    - autoNewlineAfterBackticksInWysiwyg(围栏 ```/~~~ 闭合后换行)
    - autoNewlineAfterInlineDollarInWysiwyg(行内数学 $...$ 闭合后补 2 换行)
  - **T2 ✅** 2 hold 状态(wysiwygHoldFenceUntilEnter / wysiwygHoldInlineDollarUntilEnter)走 getter/setter pair;main.ts 4 个 reset 点保留
  - **pre-existing**:两个函数在 main.ts 中未直接调用(pre-existing 死代码),保留工厂实例化产物
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 487/487 通过(原 475 + 新增 12)、main.ts 净 -93 行(9239→9146)
  - 提交:`6859c02`(已推送 origin)
- ✅ [2026-06-08-batch17-main-ts-extract-platform-init.md](Archive/2026-06/2026-06-08-batch17-main-ts-extract-platform-init.md) — Batch 17:抽离 platformInit 工厂(平台 class + 窗口拖动,完成 2026-06-08,经 codex R1 复审 APPROVED)
  - **T1 ✅** `src/modes/platformInit.ts` 新建:createPlatformInit factory(60 行,9 tests);2 函数
    - initPlatformClass(添加 body.platform-{windows,mac,linux} class)
    - initWindowDrag(mac/linux 拖动支持,Windows 早返)
  - **T2 ✅** 工厂实例化挪到 705 行(stickyNote 状态声明后,call sites 前)— 可选链在 factory 未实例化时推断为 never
  - **T3 ✅** 5 get-only deps,无 setter(工厂仅读)
  - **Codex R1**:APPROVED 高置信度,行为 verbatim、TDZ 安全、scope 不溢出
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 496/496 通过(原 487 + 新增 9)、main.ts 净 -33 行(9146→9113)
  - 提交:`7db551f`(已推送 origin)
- ✅ [2026-06-08-batch18-main-ts-extract-editor-insert.md](Archive/2026-06/2026-06-08-batch18-main-ts-extract-editor-insert.md) — Batch 18:抽离 editorInsert 工具(编辑器文本插入/包装,完成 2026-06-08,经 codex R1 复审 APPROVED)
  - **T1 ✅** `src/core/editorInsert.ts` 新建:createEditorInsert factory(50 行,7 tests);2 纯函数
    - insertAtCursor(text):在选区处插入文本,光标到末尾
    - wrapSelection(before, after, placeholder?):包裹选区或占位符
  - **T2 ✅** 4 deps(getEditor + setDirty + refreshTitle + refreshStatus)— getEditor 每次调用时重读,因 selection 状态变化
  - **T3 ✅** 22 call site(insertAtCursor 20 + wrapSelection 2)用 Python regex 批量前缀 `editorInsertApi?.`
  - **Codex R1**:APPROVED 0 blocker,行为 verbatim 保留
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 503/503 通过(原 496 + 新增 7)、main.ts 净 -15 行(9113→9098)
  - 提交:`c9fed4d`(已推送 origin)
- ✅ [2026-06-08-batch19-main-ts-extract-image-utils.md](Archive/2026-06/2026-06-08-batch19-main-ts-extract-image-utils.md) — Batch 19:抽离 imageUtils 工具(图片扩展名/转 dataURL,完成 2026-06-08,经 codex R1 复审 APPROVED)
  - **T1 ✅** `src/core/imageUtils.ts` 新建:命名导出 2 纯函数(20 行,7 tests)— 无工厂无 deps
    - extIsImage(name):regex 检测图片扩展名(8 种)
    - fileToDataUrl(file):FileReader 包装 File → data URL
  - **T2 ✅** 7 call site(4 extIsImage + 3 fileToDataUrl)直接用 import 名称,无 prefix 改动
  - **关键设计**:命名导出而非工厂 — pure/stateless/0 deps,工厂会增加无意义包装
  - **Codex R1**:APPROVED 0 blocker,1 nit 修 test 名字(已修)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 510/510 通过(原 503 + 新增 7)、main.ts 净 -14 行(9098→9084)
  - 提交:`b74b17b`(已推送 origin)
- ✅ [2026-06-08-batch20-main-ts-extract-preview-anchor.md](Archive/2026-06/2026-06-08-batch20-main-ts-extract-preview-anchor.md) — Batch 20:抽离 previewAnchor 工具(预览锚点解析,完成 2026-06-08,经 codex R1 复审 APPROVED)
  - **T1 ✅** `src/core/previewAnchor.ts` 新建:命名导出 6 个 preview anchor 解析函数(78 行,19 tests)— 无工厂无 deps
    - normalizePreviewAnchorText / makePreviewHeadingId / ensurePreviewHeadingIds / isPreviewHashLink / findPreviewAnchorTarget / scrollPreviewAnchorIntoView
  - **T2 ✅** call site 改动: `scrollPreviewAnchorIntoView(href, preview)` 显式传 `previewEl`(原闭包引用 main-local `preview`);deps 对象加 `makePreviewHeadingId` 引用
  - **关键设计**:
    - 命名导出而非工厂 — 6 函数都是 stateless utility,与 imageUtils 同模式
    - `previewEl` 参数化替代闭包 — 唯一外部 call site 显式传 `preview`
    - `cssEscapeCompat` 从 `src/ui/outlineHeadsCache.ts:31` 复用(该函数本就在 outlineHeadsCache 中导出)
  - **Codex R1**:APPROVED 0 blocker,1 nit 补 previewEl fallback 测试(已补)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 528/528 通过(原 510 + 新增 19)、main.ts 净 -64 行(9084→9020)
  - 提交:`49a611b`(已推送 origin)
- ✅ [2026-06-08-batch21-main-ts-extract-katex-cache.md](Archive/2026-06/2026-06-08-batch21-main-ts-extract-katex-cache.md) — Batch 21:抽离 katexCache(KaTeX HTML 渲染缓存层,完成 2026-06-08,经 codex R1 复审 APPROVED)
  - **T1 ✅** `src/modes/katexCache.ts` 新建:工厂 `createKatexCache({ max, maxLen })` → `{ renderCached }`(37 行,7 tests)
    - 闭包持有 Map 状态(替代原 module-level `_katexHtmlCache`)
    - 1:1 保留 canCache / key 格式 / 命中检查 / render 选项 / clear-then-set 淘汰
  - **T2 ✅** 删除 main.ts 3 个 module-level 状态 (`_katexHtmlCache` / `KATEX_HTML_CACHE_MAX=1500` / `KATEX_HTML_CACHE_MAX_LATEX_LEN=512`)
  - **T3 ✅** 2 call site (L343, L374) 改用 `katexCacheApi!.renderCached(...)`,factory 在 platformInitApi 之后实例化
  - **关键设计**:
    - 工厂闭包替代 module-level singleton — 状态私有 + 可注入 max/maxLen
    - katex mod 仍由调用方注入(保留原 `_katexMod` 共享动态 import 缓存)
    - `katexCacheApi!` 非空断言合理 — factory 在任何 `renderKatexPlaceholders` 调用前已实例化
  - **Codex R1**:APPROVED 0 blocker,1 nit 修 test 名字(已修)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 536/536 通过(原 528 + 新增 7)、main.ts 净 -13 行(9020→9007)
  - 提交:`73b24c5`(已推送 origin)
- ✅ [2026-06-08-batch22-main-ts-extract-katex-critical-style.md](Archive/2026-06/2026-06-08-batch22-main-ts-extract-katex-critical-style.md) — Batch 22:抽离 katexCriticalStyle(KaTeX 兜底 CSS 注入,完成 2026-06-08,经 codex R1 复审初始 REJECTED 后修复 APPROVED)
  - **T1 ✅** `src/modes/katexCriticalStyle.ts` 新建:工厂 `createKatexCriticalStyle({ id })` → `{ ensure() }`(~85 行,5 tests)
    - 命名导出 `KATEX_CRITICAL_STYLE_ID` 常量,main.ts 直接 import 复用避免字面量重复
    - 整段 CSS 文本作模块内常量 `KATEX_CRITICAL_CSS`
  - **T2 ✅** 删除 main.ts 1 个 const + 1 个函数 (42 行);2 call site (L331, L1823) 改用 `katexCriticalStyleApi!.ensure()`
  - **Codex R1 踩坑**:
    - 初始 REJECTED 1 blocker: 抽出时 `.brace-center` 宽度误改 50% → 50.2%(已 revert)
    - Nit 1: 用 import 的 `KATEX_CRITICAL_STYLE_ID` 避免字面量重复(已采纳)
    - Nit 2: 加 brace-center width: 50% 回归断言(已采纳)
  - **关键设计**:
    - 工厂闭包无外部状态,ensure() 内部 idempotent
    - 大段 verbatim CSS 文本适合加 1-2 个最易错位置的回归断言
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 541/541 通过(原 536 + 新增 5)、main.ts 净 -35 行(9007→8972)
  - 提交:`157e94b`(已推送 origin)
- ✅ [2026-06-08-batch23-main-ts-extract-dot-blink.md](Archive/2026-06/2026-06-08-batch23-main-ts-extract-dot-blink.md) — Batch 23:抽离 dotBlink(所见模式光标点闪烁,完成 2026-06-08,经 codex R1 复审 APPROVED)
  - **T1 ✅** `src/modes/dotBlink.ts` 新建:工厂 `createDotBlink({ intervalMs })` → `{ start(), stop(), isOn() }`(44 行,6 tests)
    - 闭包持有 timer id + on boolean,800ms 周期从硬编码变 deps 注入
  - **T2 ✅** 删除 main.ts 2 module-level state + 2 函数 + 1 stale 注释 (22 行)
  - **T3 ✅** 3 call site (L2042, L2063, L2877) 改用 `dotBlinkApi!.start()` / `dotBlinkApi!.stop()`
  - **关键设计**:
    - 工厂闭包替代 module-level state — timer/on 私有
    - intervalMs 注入 + vi.useFakeTimers 测试 — 周期可调且可测
    - 闪烁由 CSS 驱动,本 timer 仅翻状态
  - **Codex R1**:APPROVED 0 blocker
    - Nit 1: 删 L609 stale 注释(已采纳)
    - Nit 2: stop() 测试加 clearInterval spy 验证 timer 实际清理(已采纳)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 547/547 通过(原 541 + 新增 6)、main.ts 净 -21 行(8972→8951)
  - 提交:`0e5ca4f`(已推送 origin)
- ✅ [2026-06-08-batch24-main-ts-extract-deferred-startup.md](Archive/2026-06/2026-06-08-batch24-main-ts-extract-deferred-startup.md) — Batch 24:抽离 deferredStartup(启动期非关键模块延迟加载调度,完成 2026-06-08,经 codex R1 复审 APPROVED)
  - **T1 ✅** `src/core/deferredStartup.ts` 新建:工厂 `createDeferredStartup(deps)` → `{ schedule() }`(~95 行,6 tests)
    - 6 个 task 作模块内 const `TASKS`:`{ delayMs, label, run(deps) }`
    - deps 注入:`scheduleAfterFirstPaint` / `applyI18nUi` / `loadAutoSave`
  - **T2 ✅** 删除 main.ts 1 个 let + 1 个函数 (26 行);1 call site (L8158) 改用 `deferredStartupApi!.schedule()`
  - **关键设计**:
    - 6 task 顺序 + delayMs (0/80/160/240/320/400) verbatim
    - 相对路径修正:`./tabs/...` → `../tabs/...`(新文件在 src/core/)
    - 启动期时序数据驱动,审计友好
  - **Codex R1**:APPROVED 0 blocker
    - Nit: 测试没观察 console.warn 字符串(已采纳,spy 测 + 字符串类型断言)
  - 验证:`npx tsc --noEmit` 0 错误、`npm test` 553/553 通过(原 547 + 5 + 1 nit 补)、main.ts 净 -20 行(8951→8931)
  - 提交:`aad5b13`(已推送 origin)

#### 2026-08

- ✅ [DEPS_MAJOR_UPDATE_PLAN.md](Archive/2026-08/DEPS_MAJOR_UPDATE_PLAN.md) - major 版本依赖升级 + TS7/Vite8 适配(完成 2026-08-12，coding-bridge 2 轮复审 APPROVED)
  - **依赖**:typescript 5.4->7.0、vite 5->8.2、vitest 2.1->4.1、markdown-it 13->15、katex 0.16->0.18、js-yaml 4->5、diff 7->9、pdfjs-dist 5->6、html2pdf 0.10->0.14、markdown-it-footnote 3->4、jsdom 27->30；移除未用 html-docx-js/markdown-it-katex；新增 esbuild
  - **源码适配**:门面改 namespace 导入(TS7)、webdavSync `Uint8Array<ArrayBuffer>`、`async () => scheduleRenderPreview()` 签名、`titlebarStatusApi?.syncToggleButton()` 一致性修复、tsconfig 移除 baseUrl、shims.d.ts 补 mermaid core 声明
  - **测试适配**:frontMatter 用例适配 js-yaml 5 严格解析；diffMerge 5000 行用例补 30s timeout
  - **验证**:`npx tsc --noEmit` EXIT=0、`npm test` 646/646 通过、`npm run build` 成功(5.83s,EXIT=0)
  - **未验证**:npm audit 漏洞清零；运行时 PDF/公式人工回归
  - **External Review**:coding-bridge 2 轮复审(R1 REJECTED 5 risks -> R2 逐项验证 APPROVED);codex/kimi 本会话不可用,先以 tsc+vitest+build 本地三重验证过渡

#### 2026-09

- ✅ [2026-09-11-library-private-v2-pr1-webdav-exclude.md](Archive/2026-09/2026-09-11-library-private-v2-pr1-webdav-exclude.md) — 库私有化 v2 第一个 PR: WebDAV 默认排除 `**/.flymd/local.json`(完成 2026-09-11)
  - **背景**: 库私有化 v2 路线图(`2026-09-05-library-private-config-roadmap.md`)首个落地 PR
  - **改动**: `webdavSync.ts` 提取 `DEFAULT_EXCLUDE_GLOBS` 常量,新增 `**/.flymd/local.json` 项;`shouldSyncRelativePath` 改为 `export` 供测试
  - **测试**: 新增 `src/extensions/webdavExclude.test.ts`,12 用例覆盖保留项 / 库内共享文件 / 路径清洗 / 大小写不敏感
  - **意外收获**: 跑测试时 `git stash` 验证确认 12 个 pre-existing 失败是新增测试覆盖到的,本 PR 净修复
  - **验证**: `npx tsc --noEmit` 0 错误 / `npm test` 12 新增通过(710/711 总过,1 个 pre-existing 与本 PR 无关) / `npm run build` 成功(5.43s)
  - **发现**: 当前 WebDAV 设置对话框**未暴露** include/exclude glob UI,只走默认值 → 后续 PR-7 加 UI 时需加"保留项不可删"锁死逻辑
  - **下一步**: PR-2 (Rust 原子写 + 跨进程文件锁)
- ✅ [2026-09-11-library-private-v2-pr2-rust-atomic-lock.md](Archive/2026-09/2026-09-11-library-private-v2-pr2-rust-atomic-lock.md) — 库私有化 v2 第二个 PR: Rust 原子写 + 跨进程文件锁基础设施(完成 2026-09-11)
  - **背景**: 为 PR-3/4 的 .flymd/local.json 提供原子写 + 跨进程文件锁
  - **改动**:
    - `Cargo.toml` 加 `fs2 = "0.4"` 依赖
    - `main.rs` 新增 6 个 Tauri 命令 + LOCK_REGISTRY 全局状态 + token 生成器
    - `fsSafe.ts` 新增 6 个 JS 包装(atomic / cleanup / lock / unlock / read-locked / write-locked)
  - **测试**: 新增 `src/core/fsSafe.test.ts` 15 用例
  - **修复的 Rust 错误**:
    - `unlock_file` 的 `let map` 缺 `mut` (HashMap::remove)
    - `cleanup_stale_tmp_files` 缺 `Ok(count)` 返回;改用 `?` 让 spawn_blocking 内层 Result 自动 flatten
  - **设计决策**:
    - 用 `std::thread::spawn` + `mpsc::recv_timeout` 代替 `tokio::time` 避免引入 `time` feature
    - LockToken = SystemTime nanos + atomic counter 碰撞概率极低
    - 用 `fs2::FileExt::lock_exclusive` 直接调 + `Drop` 自动释放(Rust RAII)
  - **验证**: `cargo check` 0 错 / `npx tsc --noEmit` 0 错 / `npm test` 15 新增通过(总 725/726,1 pre-existing 与本 PR 无关) / `npm run build` 成功(4.41s)
  - **下一步**: PR-3 (libraryPrivate 框架)
- ✅ [2026-09-11-library-private-v2-pr3-libraryprivate.md](Archive/2026-09/2026-09-11-library-private-v2-pr3-libraryprivate.md) — 库私有化 v2 第三个 PR: 通道 C 框架 `libraryPrivate.ts`(完成 2026-09-11)
  - **背景**: PR-3 = PR-2 基础设施的 JS 层集成。建 `.flymd/local.json` 读写框架
  - **改动**:
    - `src/core/libraryPrivate.ts` (新建 280 行): 类型 / 模块级状态 / 读 / 写 (immediate + debounced) / flush / 失效缓存 / 订阅 / mtime 轮询 / 备份滚动 / 与 `flymd:library:changed` 事件桥接
    - `src/core/libraryPrivate.test.ts` (新建 200 行, 15 测试)
  - **测试覆盖**: 路径 / 读 / 写(immediate + debounced) / flush / 失效缓存 / 事件常量
  - **修复的 bug**:
    - `_pendingPatch` 第一行 `...patch` 会替换嵌套 docPos → 改用字段级合并
    - `doWrite` 同问题:base.docPos + patch.docPos 需按 key 合并而非整体替换
    - test env 无 `window` → `setTimeout` 改用全局,事件 dispatch 加 `typeof window` guard
  - **设计亮点**:
    - 跨 PR 集成通过 `LIBRARY_CHANGED_EVENT` 订阅而非 main.ts 显式 hook (main.ts 改动 = 0)
    - 500ms 防抖 + immediate 模式
    - 滚动 3 个 .bak 备份
    - 3s mtime 轮询 + 派发 `flymd:libraryPrivate:changed`
  - **验证**: `npx tsc --noEmit` 0 错 / `npm test` 15 新增通过(总 740/741,1 pre-existing 与本 PR 无关) / `npm run build` 成功(5.63s)
  - **下一步**: PR-4 (消费方迁移到 local.json)
- ✅ [2026-09-11-library-private-v2-pr4-migration.md](Archive/2026-09/2026-09-11-library-private-v2-pr4-migration.md) — 库私有化 v2 第四个 PR: 数据迁移 + 消费方改读 local.json(完成 2026-09-11)
  - **背景**: 把通道 B Store/localStorage 存量数据迁入 local.json(PR-3 已建);消费方切到新通道
  - **改动**:
    - `src/core/libraryMigration.ts` (新建 180 行): 幂等迁移 / 字段独立 try/catch / 备份旧 key / 标记 / 通知 hook
    - `src/core/docPosition.ts` 改读 libraryPrivate.docPos,write 走 libraryPrivate(无库根短路)
    - `src/uploader/storeConfig.ts` 改读 libraryPrivate.uploader,write 走 libraryPrivate
    - `src/core/libraryPrivate.ts` 加 setStoreForMigration + runMigrationForScope 桥接
  - **测试**: 新增 `libraryMigration.test.ts` 13 用例 + `docPosition.test.ts` 11 用例(全部 PR-4 重写)
  - **设计修正**: v2.0 **不迁** asr / manualTranscribe / officePreview(全局偏好 → per-library 反而降级切库丢配置)
  - **修复的 bug**:
    - 测试 mock:`...actual` spread 不能 mock 内部引用原模块 export 的函数 → 必须显式 override `libraryScopedKey`
    - docPosition 无库根时仍调 writeLibraryPrivate → 加 `scope.root` 短路
    - tsc 类型:`mockResolvedValueOnce` 返回类型不完整 → `as any`
  - **关键设计**:
    - 字段独立 try/catch:单字段失败不阻塞其他(隔离)
    - 备份旧 key 保留 v2.0 兜底,v2.1 稳定后清理
    - 标记 `flymd:lib-local-migrated:<libId>` 实现幂等
    - 通知中心 hook 默认 noop,main.ts 注入可选
  - **验证**: `npx tsc --noEmit` 0 错 / `npm test` 24 新增通过(总 754/755,1 pre-existing 与本 PR 无关) / `npm run build` 成功(5.11s)
  - **下一步**: PR-5 (插件 library-scoped 存储 API)
- ✅ [2026-09-11-library-private-v2-pr5-plugin-scoped-api.md](Archive/2026-09/2026-09-11-library-private-v2-pr5-plugin-scoped-api.md) — 库私有化 v2 第五个 PR: 插件 library-scoped 存储 API(完成 2026-09-11)
  - **背景**: 让第三方插件可把数据写入 `<libRoot>/.flymd/local.json` 的 `prefs.<pluginId>` 段
  - **改动**:
    - `src/extensions/pluginHost.ts` 抽出 `createPluginScopedStorage(pluginId)` factory + storage.scoped 接入
    - `src/extensions/pluginHost.test.ts` (新建,17 测试)
    - `plugin.md` 加 "context.storage.scoped (库作用域存储,v2.0+)" 一节
  - **关键设计**:
    - 抽 factory 函数便于单测(类比 `createDocPositionStore` 模式)
    - 优雅降级:无库根 / 临时库时 get 返回 null,set/remove 返回 false (不抛错)
    - 旧 `storage` 保留(全局配置)与新 `storage.scoped`(per-library 数据)互补
    - WebDAV 同步被 PR-1 默认排除(凭据安全)
  - **验证**: `npx tsc --noEmit` 0 错 / `npm test` 17 新增通过(总 771/772,1 pre-existing 与本 PR 无关) / `npm run build` 成功(3.06s)
  - **下一步**: PR-6 (便携 / 备份)
- ✅ [2026-09-11-library-private-v2-pr6-portable-backup.md](Archive/2026-09/2026-09-11-library-private-v2-pr6-portable-backup.md) — 库私有化 v2 第六个 PR: 便携 / 备份语义重定义(完成 2026-09-11)
  - **背景**: 澄清便携模式 vs 库配置导出的边界
  - **改动**:
    - `src/core/configBackup.ts` 扩 `collectConfigBackupFiles(opts?: { includeLibraries?: LibraryBackupSpec[] })` —— 默认不打包任何库
    - `src/core/portable.ts` 注释更新:便携 = 全局 only,库私有跟库走
    - `src/core/libraryExport.ts` (新建 100 行): 库配置导出 helper(支持 noCredentials / withCredentials)
    - `src/core/libraryExport.test.ts` (新建 13 测试)
    - i18n 加 7 个 `lib.settings.exportConfig.*` 中英
  - **关键设计**:
    - 便携 ≠ 库导出(语义分离,避免误把库私凭据打包到便携备份)
    - 凭据导出需显式 opt-in + UI 二次确认(降低误操作风险)
    - `hasLibraryCredentials` 预探测:UI 可在导出前判断是否需要"含凭据"选项
  - **完成度**: 核心 helper 完成 100%,UI 集成(`librarySettingsDialog` 按钮 + 二次确认弹窗)留 PR-7 收尾
  - **验证**: `npx tsc --noEmit` 0 错 / `npm test` 13 新增通过(总 784/785,1 pre-existing 与本 PR 无关) / `npm run build` 成功(2.88s)
  - **下一步**: PR-7 (文档 + UI 收尾 + 审计)
- ✅ [2026-09-11-library-private-v2-pr7-finalize.md](Archive/2026-09/2026-09-11-library-private-v2-pr7-finalize.md) — 库私有化 v2 第七个 PR: 文档 + UI 收尾 + 审计(完成 2026-09-11)
  - **背景**: 整个库私有化 v2 系列的收尾 PR
  - **改动**:
    - `docs/Usage/LIBRARY_PRIVATE_CONFIG_GUIDE.md` (新, ~180 行: 用户角度主指南)
    - `docs/Usage/PLUGIN_PRIVATE_DATA_GUIDE.md` (新, ~90 行: 插件开发者)
    - `docs/Usage/EXTERNAL_FILE_WATCH_GUIDE.md` 加 .flymd 排除项说明
    - `src/ui/librarySettingsDialog.ts` 加"导出此库配置"按钮 + 凭据二次确认
    - `src/main.ts` 启动序列: 注册 store getter + 挂 library changed 桥接
    - `src/core/libraryConfig.ts` 顶部注释更新(三通道说明)
    - `src/i18n.ts` 加 `common.export` 中英
  - **关键设计**:
    - 导出流程简化:无凭据默认 → 探测凭据 → 询问是否含凭据重导
    - 通知用 `NotificationManager.show('announcement', ...)` 兼容 NotificationType enum
    - main.ts 启动序列是 PR-4/5 集成点,显式注册确保 PR-4 迁移正确触发
  - **系列总览**: 7 个 PR 全部完成,库私有化 v2 落地
  - **验证**: `npx tsc --noEmit` 0 错 / `npm test` 784/785(1 pre-existing 与本 PR 无关) / `npm run build` 成功(3.20s)
  - **后续**: 等待人工 Tauri 端到端冒烟 + codex/coding-bridge 复审
- ✅ [2026-10-17-commit-review-followup-plan.md](Archive/2026-10/2026-10-17-commit-review-followup-plan.md) — 最近5次提交外部审核与后续处置(完成 2026-10-17)
  - **审核**: 5 提交逐一过 coding-bridge(串行);570da66 APPROVED;35e1b44 / e06e2e0 NEEDS_CHANGES;ee98d1d / 58008b3 通过有保留
  - **实证反驳**: 35e1b44 两项阻塞质疑不成立(标题 contentEditable=false;预览态为容器级单一 capture 委托)
  - **修复**: callout.ts 三个 mousedown 处理器补 `e.button !== 0` 守卫(右键/中键不再误折叠/复制)
  - **复审**: Round 2/5 APPROVED,无阻塞残余;typecheck 干净,vitest 694/694
  - **遗留(未动工)**: web/server CI 恢复 SSRF 覆盖;root=None 后端化;终局 save 静默 catch 加 warn;callout 键盘可达性
  - **经验**: 外部审核 MCP 单次约 4-5 分钟逼近 300s 超时,必须串行;超时先精简 prompt 重试
