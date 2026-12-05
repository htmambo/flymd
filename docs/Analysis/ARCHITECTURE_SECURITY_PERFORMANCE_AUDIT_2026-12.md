# FlyMD 全项目深度分析与优化路线（2026-12）

**Status**: ✅ 完成（2026-12-05）
**基线**: `5c3dd773c8c8068251b12ab0694b9d76c103b3d7`（v2.3.0）
**范围**: 桌面端（Tauri2 + TS/Vite）、插件体系、MCP 服务器、Web 服务端、Web 客户端、协作服务器、CI/发布链
**方法**: 只读代码审计 + 可复现探针 + 现有测试/构建/依赖公告实跑；未做 GUI 基准、未改业务代码
**工具链**: Node v24.15.0 / pnpm 10.28.0 / npm 11.12.1 / Rust 1.100.0 / Manjaro Linux x86_64
**外审**: 需求轮 3 轮（coding-bridge，R1/R2 NEEDS_CHANGES → R3 APPROVED）

---

## 一、结论摘要

FlyMD 的安全基线在上轮整改后已相当扎实：Tauri 能力面无全盘通配、Git filter 四键中和、预览消毒 fail-closed、MCP 排除目录、会话 access/refresh 分离、协作服务口令限流等都已在代码与测试中闭环，**本轮未发现任何可零点击远程触发的漏洞**。

但审计在三个方向上找到了**尚未闭合的缺口**，以及一批工程门禁与性能基线问题：

| 维度 | 关键结论 | 最高优先级 |
|---|---|---|
| 安全 | 上轮"已阻断"的 git 提权链存在一条**旁路**：`core.attributesFile` 未中和，实测 `git diff` 仍执行恶意 filter（可复现） | **P0** |
| 安全 | MCP 的"排除目录不可读写"边界可被**库内符号链接**绕过，实测可读 `.git/config` 并写入 `.git/` | **P0** |
| 安全 | `FLYMD_STRICT_FS_SCOPE=0` 默认下，渲染层仍可自选任意目录为库根并获得**递归 fs 授权** | **P0** |
| 供应链 | `web/` 依赖树带 **15 个生产公告**（1 critical / 12 high）；插件市场索引仍未签名，兜底与手填安装无钉死摘要 | **P1** |
| 工程 | CI 未跑 `src-tauri` 的 101 个 Rust 测试、未跑 `web/server` 214 个与 `OSserver` 11 个测试、未做依赖审计 | **P1** |
| 性能 | 现有性能"测试"阈值宽到 60s，**任何回退都测不出来**；无 GUI 基准 | **P1** |

总体判断：**功能与安全设计水平明显高于同规模项目**，主要风险已从"设计缺陷"转为"边界未穷尽 + 门禁缺失"。本轮建议以"补三条边界 + 补三道门禁"为主线，而不是继续堆新功能。

---

## 二、审计基线与实际执行记录

### 2.1 实际运行的命令与结果

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | 通过（tsc 7.0.2，strict + noUnusedLocals） |
| `pnpm test` | **125 文件 / 1414 用例全绿**（17.7s） |
| `pnpm build` | 通过；`check-entry-closure` OK（入口闭包 7 文件 / 0.64MB）；`check-tauri-scope` OK |
| `cargo test --manifest-path mcp-server/Cargo.toml` | **47 + 67 = 114 用例全绿** |
| `cargo test --manifest-path src-tauri/Cargo.toml` | **86 + 15 = 101 用例全绿**（2 条 dead_code 警告） |
| `cd web/server && npm run check && npm test` | 通过；**20 文件 / 214 用例全绿** |
| `cd OSserver && npm test` | **11 用例全绿** |
| `cd web && npm run build` | 通过（Vue 客户端 + Fastify 服务端产物均生成） |
| `pnpm audit --prod` | 2 条：source-map-js(high)、katex(low) |
| `pnpm audit`（全量） | 18 条：6 high / 10 moderate / 2 low |
| `cd web && npm audit --omit=dev` | **15 条：1 critical / 12 high / 2 moderate** |
| `cd OSserver && npm audit --omit=dev` | 0 条 |
| `cargo audit` | **不可用**：环境未安装 cargo-audit，本轮不安装工具，按环境限制记录 |
| `pnpm vitest run src/perf/bench.test.ts` | 6 用例通过；实测基线见 §5.1 |

测试总量：**1854 个用例当前全绿**。

### 2.2 复现用探针（一次性，非交付物）

- git filter 探针：在 `/tmp` 下造恶意仓库（`.git/config` 写 `core.attributesFile` + `filter.x.clean = touch PROBE`），分别用 flymd 真实参数组合跑 `git diff` / `git status` / `git add` / `git log`，以探针文件是否生成判定是否执行了外部命令。
- MCP 探针：用 `mcp-server/target/debug/flymd-mcp` 走真实 JSON-RPC，库内放 `notes/link -> ../.git` 符号链接，验证 `read_note` / `write_note` 是否触碰 `.git`。
- DOMPurify 探针：用项目自己的 `PREVIEW_SANITIZE_CONFIG` 在 jsdom 下过 markdown-it(`html:true`) 的真实渲染产物，统计 `<style>` 存活情况。

### 2.3 未验证区域（必须标注）

- Windows / macOS / Android 平台行为（符号链接、`core.attributesFile` 语义、keyring 后端）。
- Tauri WebView 真实渲染、GPU/合成器差异、Wayland。
- 真实部署下的 web/server（TLS 反代、CORS 配置、`FLYMD_MASTER_KEY` 生效情况）。
- GUI 性能（首帧、8 万字编辑、大库树、导出耗时）——无任何真机数据。
- 插件市场索引与各插件上游仓库的真实内容。

---

## 三、安全发现

> 严重度按"影响 × 前置条件"评定；优先级 P0 立即处理、P1 下一版本、P2 计划改善、P3 顺带优化。
> 证据等级：**已复现**（本轮探针实测）/ **代码确认**（读码闭环，未跑攻击）/ **推断**（依赖外部条件）。

### S-1【已复现 / P0 / Critical】Git `core.attributesFile` 过滤器旁路 → 打开外来仓库即 RCE

**位置**：`src-tauri/src/git_safe.rs:83-93`（`config_args`）、`src-tauri/src/git_safe.rs:152-180`（`collect_git_filter_names`）、调用点 `src-tauri/src/main.rs:4079` / `4206`（`git_file_diff` / `git_show`）

**事实**：上轮整改的中和策略是"读出仓库里用到的 filter 名，逐个加 `-c filter.<name>.clean=` 空值覆盖"。但 filter 名的来源只有两处：`repo/.gitattributes` 与 `repo/.git/info/attributes`（`git_safe.rs:159-160`）。Git 还有第三个来源——仓库 `.git/config` 的 `core.attributesFile`，它可以指向仓库内任意文件。

**实测（探针逐案隔离）**：

| 命令 | flymd 等价参数 | 结果 |
|---|---|---|
| `git diff`（flymd 真实参数，含 `--no-ext-diff --no-textconv` 与全部 `-c` 覆盖） | — | **TRIGGERED**：恶意 `filter.x.clean` 被执行，探针文件生成 |
| `git diff` + `-c core.attributesFile=` | — | **BLOCKED** |
| `git status --porcelain` | — | 未触发（status 走索引/stat 缓存，不执行 clean filter） |
| `git log` | — | 未触发 |
| `git add`（明文 git，非 flymd 路径） | — | TRIGGERED（flymd 已改用 plumbing 暂存，此路径已安全） |

**影响**：FlyMD 的核心使用场景正是"把外来文件夹当库打开"。恶意仓库只需在 `.git/config` 写 `core.attributesFile = .evil-attributes` 并在其中声明 `*.md filter=x`，同时在 `.git/config` 定义 `filter.x.clean = <任意命令>`。当用户在 FlyMD 里查看该仓库的文件差异（`git_file_diff` 是插件公开 API，`pluginHost.ts:220`）时，**任意命令在用户权限下执行**。

这正是威胁模型 T2（恶意共享库）声称已阻断的那条链的一个旁路——`docs/security/threat-model.md:50` 声明"filter 四键中和"，实际只覆盖了三种 attributes 来源中的两种。

**修复**（已验证有效）：在 `GitHardening::config_args()` 中加入 `core.attributesFile=`（清空指向），使其与 `core.hooksPath`/`diff.external` 同等对待；并在 `collect_git_filter_names` 中额外读取 `core.attributesFile` 指向的文件（若非空）以双保险中和。**注意**：只做后者不足以覆盖 `core.attributesFile` 指向库外绝对路径的情况，清空是必要条件。

**验收**：新增 Rust 单测，构造含 `core.attributesFile` 的恶意仓库，断言 `git diff` 不产生探针文件；与现有 `git_safe.rs` 的基线对照测试同构。

**工作量**：S（改 2 处 + 1 个测试）

---

### S-2【已复现 / P0 / High】MCP 排除目录可经库内符号链接绕过（读 + 写）

**位置**：`mcp-server/src/library.rs:135-171`（`resolve_relative`）、`:182-240`（`resolve_write_path`）、判定函数 `mcp-server/src/config.rs:320-329`（`is_excluded_file`）

**事实**：路径解析先做 `canonicalize()`，但**只用于校验"是否仍在库根内"**（`library.rs:159`、`:207`）；随后对排除目录的判定用的是**未经解析的请求路径** `rel`（`library.rs:164`、`:233`）。也就是说：`notes/link/config`（请求路径）不匹配任何排除规则，而 `canonicalize` 后的真实目标是 `<root>/.git/config`。

**实测（真实 MCP 二进制 + JSON-RPC）**：

| 调用 | 结果 |
|---|---|
| `read_note` 路径 `.git/config` | 正确拒绝："路径位于被排除的目录中" |
| `read_note` 路径 `notes/link/config`（`notes/link -> ../.git`） | **返回 `.git/config` 真实内容** |
| `write_note` 路径 `notes/link/pwned.txt` | **在 `<root>/.git/pwned.txt` 落盘**，内容为写入值 |
| `list_notes` | 不列出该文件（索引阶段跳过符号链接目录，故只有精确路径可命中） |

**影响**：
1. 读取侧：AI/MCP 客户端可以读到 `.git/config`（可能含凭据 URL）、`.flymd/` 内部配置等被用户显式排除的目录内容——排除语义失效。
2. 写入侧更严重：可写入 `.git/`。`.git/config` 里的 `filter.*.clean` 只被 **FlyMD 自己的** git 命令中和；用户在本机用原生 git 提交该仓库时，FlyMD 写入的 filter 会执行 → **跨应用的 RCE 升级链**。

**修复**：排除判定必须基于**规范化后相对库根的路径**。在 `resolve_relative` / `resolve_write_path` 中，先算出 `canon.strip_prefix(&self.root)` 得到规范化相对路径，再对它做 `is_excluded_file`；请求路径只用于报错提示。同时对 canonical 结果落在排除目录名下的情况显式拒绝。

**验收**：新增 Rust 单测（库内 `link -> ../.git`），断言 `read_note` / `write_note` 均拒绝并给出"被排除目录"错误。

**工作量**：S

---

### S-3【代码确认 + 探针复现 / P1 / Medium】预览消毒保留 `<style>` 元素 → 文档级 CSS 注入

**位置**：`src/core/sanitize.ts:9-24`（`PREVIEW_SANITIZE_CONFIG`）、`src/core/previewRenderer.ts:104`（`html: true`）

**事实**：`FORBID_ATTR: ['style']` 只禁止 **style 属性**，`FORBID_TAGS` 未包含 `style` **元素**，而 DOMPurify 的 html profile 允许 `<style>`。

**实测**（项目自身配置 + markdown-it `html:true` 的真实产物）：

| 输入 | 消毒后 | `<style>` 是否存活 |
|---|---|---|
| `<div><style>body{background:red}</style></div>` | 原样保留 | 是 |
| `<div><style>*{position:fixed;inset:0;z-index:99999;background:#fff}</style>内容</div>` | 原样保留 | 是 |
| `<svg><style>@import url(//evil/x.css)</style></svg>` | 原样保留 | 是 |
| 顶层 `<style>...</style>` | 被清空 | 否 |

**影响的准确边界（重要）**：Tauri CSP 为 `style-src 'self' 'unsafe-inline' blob:`（`src-tauri/tauri.conf.json:14`），**不含 http/https**，因此 `@import url(//evil/x.css)` 会被 CSP 拦截，不能引入外部样式表，也不能借 CSS 外带数据。可实现的实际危害是**预览面板内的视觉欺骗与内容遮蔽**：恶意 `.md` 能在预览区构造全屏固定定位遮罩、伪装按钮与提示、隐藏原文，诱导用户误判内容。此类 `<style>` 无法突破 CSP 的 `script-src`，**不构成脚本执行**。

**修复**：在 `PREVIEW_SANITIZE_CONFIG.FORBID_TAGS` 中加入 `'style'`；若后续需要保留样式，改走与 Mermaid 一致的"白名单属性 + CSS 文本清洗"路径（`src/core/mermaidSanitize.ts:83-118` 已有可复用实现）。

**验收**：新增 `src/core/sanitize.test.ts` 用例，断言嵌套 `<style>` 被剥离、SVG 内 `<style>` 被剥离。

**工作量**：S

---

### S-4【代码确认 / P0 / High】`FLYMD_STRICT_FS_SCOPE=0` 默认下渲染层可自选库根并获得递归 fs 授权

**位置**：`src-tauri/src/main.rs:4686-4694`（`grant_fs_scope`）、`4653-4655` / `4696`（`allow_directory(canon, true)`）、开关定义 `src-tauri/src/hardening.rs:18`

**事实**：严格模式下才要求库根必须由原生对话框登记（`main.rs:4692`）。默认 `FLYMD_STRICT_FS_SCOPE=0` 时，渲染层传入的任意目录都会被接受，并被授予**递归** fs scope。`is_implausible_library_root`（`main.rs:4579-4597`）只拦截文件系统根、`$HOME` 本身与临时目录根——`$HOME/.ssh`、`$HOME/.aws` 等子目录不在拦截范围。

**攻击链**：插件与宿主同 realm（已知残余风险），可直接 `invoke('grant_fs_scope', { path: '/home/u/.ssh' })` → 拿到递归 fs 授权 → 通过 `@tauri-apps/plugin-fs` 读取 SSH 私钥、AWS 凭据、浏览器配置。

**修复建议（分两步）**：
1. 短期：把 `FLYMD_STRICT_FS_SCOPE` 默认值翻转为 `1`，并把"已登记过的库根集合"持久化（当前 `authorized_roots` 是会话级，翻转后升级用户需重新选一次库——`main.rs:4685` 已有此提示）。同时扩大 `is_implausible_library_root`：拒绝 `$HOME` 下的隐藏目录（`.ssh`/`.aws`/`.config`/`.gnupg`）与任意以 `.` 开头的顶层目录。
2. 中期：静态 capability 里 fs 的 `$TEMP/**`、`$APPDATA/**` 递归授权收紧到 `$TEMP/flymd/**` 级别（威胁模型已列为残余项）。

**验收**：单测断言默认配置下 `grant_fs_scope` 拒绝未登记目录；能力面门禁脚本 `scripts/check-tauri-scope.mjs` 扩展对 `$TEMP/**` 的检查。

**工作量**：M（涉及兼容性与用户迁移说明）

---

### S-5【代码确认 / P1 / High】插件供应链两处缺口：市场索引未签名 + 兜底/手填安装无钉死摘要

**位置**：`src/extensions/market.ts:73`（默认索引地址）、`src/extensions/market.ts:35-44`（`FALLBACK_INSTALLABLES`）、`src/extensions/extensionsPanel.ts:1145-1151`（市场安装）、`src/extensions/extensionsPanel.ts:1326`（手填 URL 安装）、`src/extensions/runtime.ts:639-656`（`resolvePinnedUpdateSha256`）

**事实**：
1. `index.json` 现 33/33 条目都带 `sha256`（实测），但默认索引源是 `raw.githubusercontent.com/htmambo/flymd/main/index.json`——**可变分支**且索引本身无签名。能改该分支的人可同时改摘要与 `main.js`，钉死摘要即失效。这是威胁模型 T1 明确记录的"本轮无法闭合的最大缺口"。
2. **兜底列表**（`market.ts:35-44`）那条 `typecho-publisher-flymd` **没有 `sha256` 字段**（实测）。走兜底路径时 `extensionsPanel.ts:1145` 得到 `pinned === undefined`，`installPluginFromGit` 收到 `undefined` → 安装核心退回 manifest 自声明 `integrity`，而 manifest 与 `main.js` 同源同次下载，"摘要一致"是恒等式，等于无跨来源信任锚。
3. **手填 URL 安装**（`extensionsPanel.ts:1326`）同样不传 `expectedSha256`，与 2 同理。

**修复建议**：
- 短期：给 `FALLBACK_INSTALLABLES` 补上钉死摘要，并在 `extensionsPanel.ts` 的安装入口**强制要求** `expectedSha256`（无摘要则拒绝安装并提示改用市场列表），让"无摘要"不再是可达路径。
- 中期：按 `docs/security/update-signing-assessment.md` 落 minisign 签名，索引改为签名产物 + 版本化 tag（不可变）而非 `main` 分支。

**验收**：`src/extensions/marketSecurity.test.ts` 增加用例：索引项缺摘要时安装被拒；`runtimeInstallSecurity.test.ts` 增加：手填 URL 安装在无钉死摘要时拒绝。

**工作量**：S（短期）/ L（签名）

---

### S-6【依赖公告 / P1 / High】`web/` 生产依赖树带 15 条公告

**位置**：`web/package-lock.json`、`web/server/package.json`

**实测（`npm audit --omit=dev`，2026-12-05）**：15 条（1 critical / 12 high / 2 moderate）。按可达性分级：

| 组件 | 当前版本 | 公告要点 | 本项目可达性判断 |
|---|---|---|---|
| `cross-spawn` | 7.0.6 | **critical**：Windows 批处理命令注入 | 低（由 `glob`→`foreground-child` 引入，服务端不经其 spawn） |
| `fastify` | 5.8.5 | 8 条 high：schema 校验绕过、`trustProxy` 跳数下 X-Forwarded 欺骗、HTTP/2 trailer DoS、畸形 URL 触发 not-found 鉴权绕过、布尔 false schema 跳过等 | **中**：`find-my-way`/`fast-uri` 为 fastify 直接依赖；项目未开 `trustProxy`、用 zod 而非 JSON schema，故多数条目不触发；但"畸形 URL → 鉴权绕过"与本项目自定义 preHandler 鉴权插件的组合需实机验证 |
| `@fastify/static` | 8.3.0 | 4 条 high：目录列表路径穿越、编码路径分隔符绕过 route guard、非规范 URL 鉴权绕过 | 低-中：项目未启用 route guard、未开目录列表；但该插件正是 `web/server/src/http/app.ts:287` 用于 serve 前端产物 |
| `find-my-way` | 9.6.0 | HTTP/2 DDoS | 低（服务端为 HTTP/1.1） |
| `fast-uri` | 3.1.2 | 11 条 host 混淆 / SSRF 类 | 中：fastify 与 ajv 依赖；本项目 SSRF 校验走自研 `ssrf.ts`，但 ajv 编译路径受影响 |
| `zod` | 4.4.3 | 超大受限集合校验导致内存耗尽 | **中**：`web/server/src/http/routes/settings.ts:13-20` 的 `z.array(z.unknown())` 无长度上限，但仅 admin 可达 |
| `vue` / `@vue/server-renderer` | 3.5.35 | 属性名黑名单缺 CR 的 XSS | 低（客户端为 SPA，无 SSR） |
| `postcss` / `nanoid` / `glob` / `minimatch` / `brace-expansion` / `form-data` | — | 路径穿越 / DoS / CRLF | 低（构建期或非请求路径） |

**修复建议**：分批升级，不做一次性 `audit fix --force`。
- 第一批（低风险、直接修）：`zod` → ≥4.6.7、`fastify` → ≥5.12.8、`find-my-way` → ≥9.10.2、`fast-uri` → ≥4.2.4、`vue` → ≥3.5.47、`nanoid`/`postcss`/`form-data` 升到修复版。
- 第二批（破坏性，需回归）：`@fastify/static` → 11.x（与 fastify 5 的兼容性需确认），`cross-spawn` → 8.x（需确认 `glob` 上游）。
- 桌面端：`source-map-js` 1.2.1（high）与 `katex` 0.16.47（low）。source-map-js 来自 `@milkdown/kit`→vue 编译器链，**实测其运行时代码未进入产物**（`dist/assets` 中无 `SourceMapConsumer`/`readVarint` 特征），故当前不可达，属依赖卫生问题；katex 0.16.47 由 `@milkdown/plugin-math` 7.5.9 固定，而根 `package.json` 已是 `katex ^0.18.1`（实解 0.18.5）——建议把 `@milkdown/plugin-math` 对齐到 7.22.x，一次性消除旧 katex 与重复依赖。

**验收**：升级后 `cd web && npm audit --omit=dev` 关键 high 清零；`web/server` 214 个用例 + 客户端构建全绿；桌面端 `pnpm build` 与 1414 用例全绿。

**工作量**：M

---

### S-7【代码确认 / P1 / Medium】Web 服务端 AI/通知出站未在请求时复验目标地址

**位置**：`web/server/src/services/ai/providers/generic-openai.ts:59,93,165,178`、`anthropic.ts:80,116`、`openai.ts:12-19`、`web/server/src/utils/urlGuard.ts:10`、`web/server/src/services/notify/{wecom,feishu,dingtalk,telegram}.ts`

**事实**：
- AI provider 的 `baseUrl` 只在**写入时**校验一次（`web/server/src/http/routes/ai-admin.ts:90-95`，含 DNS 解析），运行时 provider 直接用原生 `fetch` / openai SDK，默认 `redirect: follow`——无 IP 锁定、无逐跳复验。配置写入与实际调用之间的 DNS 重绑定（rebind）窗口未被覆盖。
- 通知 webhook 的 `validateOutboundUrl` 自身注释即声明"不做 DNS 解析锁定"（`urlGuard.ts:10`），且 `fetch` 跟随重定向——原始 URL 合规、重定向目标可以是 `169.254.169.254`。
- 对照组：RAG embedding 链路已正确使用 `safeFetch`（IP 锁定 + 逐跳复验），说明项目内已有正确范式，只是未推广。

**影响**：需 admin 权限或 admin 凭据泄露作为前置条件 → 定级 Medium。落地后服务端可被当作内网代理/元数据读取器。

**修复**：把 `web/server/src/utils/safeFetch.ts` 推广到 provider 与 notify 两条链路（注意 openai SDK 需要换成裸 fetch 或给 SDK 注入自定义 dispatcher/agent）。

**验收**：新增测试——baseUrl 校验通过后把 DNS 解析改为指向 127.0.0.1，实际调用必须被拒；webhook 302 到元数据地址必须被拒。

**工作量**：M

---

### S-8【代码确认 / P2 / Medium】Web 服务端 AI 响应缓存键不完整 + 用量日志无保留策略

**位置**：`web/server/src/services/ai/cache.ts:24-30`（`makeCacheKey`）、`web/server/src/db/database.ts:449-535`（`logApiCall` / `aiUsageSummary`）

**事实**：
1. 缓存键为 `chat|model|temperature|top_p|messages`，**缺 `max_tokens` / `stop` / `n` / `user`**。同模型同温度但 `max_tokens` 不同的请求会互相命中缓存 → 返回长度不符的结果；`stop` 不同会返回本应被截断的内容。
2. `api_call_logs` **全库无任何清理路径**（实测 `grep` 无 `DELETE FROM api_call_logs`），只有 `ai_response_cache` 与 `alert_history` 有清理定时器。长跑服务该表无限增长。
3. `aiUsageSummary` 每次调用执行 6+ 条全表 `COUNT`/`AVG`/`SUM`（`database.ts:507-534`），随表增长线性变慢，且 admin overview 会放大该成本。

**修复**：`makeCacheKey` 补齐影响输出的参数；为 `api_call_logs` 增加按时间/条数的保留策略与索引（现有 `idx_logs_created` 可用）；`aiUsageSummary` 改为按时间窗聚合或物化统计。

**验收**：新增单测——不同 `max_tokens` 不共享缓存条目；日志清理定时器到点后行数下降。

**工作量**：S

---

### S-9【代码确认 / P1 / Medium】协作服务器：房间口令哈希弱 + 广播无背压

**位置**：`OSserver/server.js:79-82`（`hashPassword`）、`:255-266`（`broadcastToRoom`）、`:869-882`（心跳）

**事实**：
1. 口令哈希为 `sha256(全局盐 + ':' + 口令)`——单一全局盐、无 per-room 盐、无慢 KDF。多个部署若复用同一 `COLLAB_OS_PASSWORD_SALT`（默认要求显式配置），同一口令产生同一哈希，可离线字典攻击。
2. `broadcastToRoom` 直接 `client.send(data)`，**未检查 `bufferedAmount`、无背压、无丢弃策略**。慢消费者会让服务端内存单调增长（单条 update 上限 1MB，房间级 100 次/10s，20 客户端/房）→ 内存耗尽型 DoS。

**修复**：口令哈希改 `scrypt`/`pbkdf2`（per-room 盐）；广播前检查 `client.bufferedAmount`，超阈值（如 4MB）则丢弃该连接的更新或断开慢消费者。

**验收**：新增 node:test——同口令不同房间哈希不同；构造慢消费者时服务端内存不持续增长。

**工作量**：S

---

### S-10【代码确认 / P2 / Medium】CI 与发布链门禁缺口

**位置**：`.github/workflows/build.yml`、`.github/workflows/android-build.yml`

**事实**：
1. **CI 未运行 `src-tauri` 的 101 个 Rust 测试**——工作流只做 `cargo check --manifest-path src-tauri/Cargo.toml`（`build.yml:88`），101 个用例（含 git filter 探针、路径逃逸、删除可信根等安全用例）**完全不进 PR 门禁**。
2. **CI 未运行 `web/server` 的 214 个用例与 `OSserver` 的 11 个用例**，两者都是独立工程，CI 里没有任何调用。
3. **CI 无依赖审计步骤**（无 `pnpm audit` / `npm audit` / `cargo audit`），S-6 的 15 条公告因此无人拦截。
4. **Actions 以 tag 而非 commit SHA 钉死**（`actions/checkout@v4` 等），供应链面比代码本身更松。
5. **Android 工作流存在两个逻辑缺陷**：`build_type=release` 的发布条件要求 `startsWith(github.ref, 'refs/tags/')`，但该工作流只在 `workflow_dispatch` 触发（`android-build.yml:7-18`），tag 场景无法自然命中；且工作流级 `permissions: contents: read`，而发布步骤用 `softprops/action-gh-release` 需要写权限 → 发布必然 403。
6. `pnpm install -g @tauri-apps/cli`（`android-build.yml:81`）为全局未钉版安装；`scripts/build-mcp-server.mjs` 等打包脚本未纳入校验。

**修复**：CI 增加 `cargo test --manifest-path src-tauri/Cargo.toml`、`cd web/server && npm ci && npm run check && npm test`、`cd OSserver && npm test && npm audit --omit=dev`、`pnpm audit --prod` 四个步骤（可先设为非阻塞告警再转阻塞）；Actions 改为 SHA 钉死；修正 Android 发布条件与权限。

**验收**：CI 定义文件中出现上述步骤；故意引入一条失败断言时对应 job 必须红。

**工作量**：S

---

### S-11【已确认有效 / 记录】上轮整改中经复核仍然成立的关键防线

以下为本轮复核**确认有效**、不需要再投入的项，列出以避免下一轮重复审计：

- Tauri 能力面：`scripts/check-tauri-scope.mjs` 通过；`tauri.conf.json` 无 `"**"`、无递归 home/document/download 授权；`http:default` 仅 `https://*:*`。
- 预览消毒：DOMPurify fail-closed + `sanitizePreviewWith` 逐次后处理（除 S-3 的 `<style>` 元素外）。
- Mermaid SVG：独立消毒配置 + CSS 文本清洗（`url()`/`@import` 剔除）+ 行内样式白名单（`src/core/mermaidSanitize.ts`）。
- Git：hooks/fsmonitor/pager/diff.external/gpgsign 覆盖 + 四键 filter 中和 + plumbing 暂存（**除 S-1 的 attributesFile 旁路外**）。
- 路径与删除：`ensure_path_in_library_scope` 的 canonicalize + 组件级前缀；删除可信根集合；原子写/旁路文件 `O_EXCL`。
- MCP：库级 `allowDirs` 无法解禁技术目录；文件体积上限；快照与回滚闭环。
- Web 服务端：主密钥 fail-closed；`enc:v1:` AES-GCM 且解密失败不回退；session access/refresh 分离与 refresh 重用检测；注册/登录账号枚举防护；RAG 限流与并发信号量；SSRF DNS 锁定（仅 RAG 链路）。
- 协作服务：XFF 需显式信任 + 受信代理列表；房间口令失败双计数限流；房间 TTL 回收 + 口令哈希保留 24h 防同名抢注；字段长度截断；房间级 update 预算；未认证连接上限；Origin 校验。

---

## 四、可维护性与工程健康

| 编号 | 发现 | 证据 | 建议 | 优先级 |
|---|---|---|---|---|
| M-1 | `src/main.ts` 10,190 行 / `src-tauri/src/main.rs` 7,100 行 | `wc -l` | 沿用既有 `docs/Task/Active/2026-06-07-main-ts-split-roadmap.md` 的 Batch 1→3 路线（该路线自 2026-06 起停在 Batch 1）。优先抽 `commands/` 与 `bootstrap/init*.ts` | P2 |
| M-2 | 全仓 1,732 处 `as any` / `@ts-ignore` 类逃逸，集中在 `src/wysiwyg/v2/index.ts`(142)、`src/main.ts`(302)、`src/extensions/webdavSync.ts`(205)、`src/extensions/pluginHost.ts`(102) | `rg` 统计 | 按模块逐步收紧 `any`，与 M-1 拆分同步做，避免二次返工 | P2 |
| M-3 | 空 catch 约 2,600 处 / 172 文件（`catch {}` 无日志） | `rg` 统计 | 关键路径（文件写入、凭据、scope 授予、插件安装）必须留日志或计数，其余允许保留但标注 | P2 |
| M-4 | 无 lint / format 工具链（无 ESLint、Biome、oxlint、rustfmt 配置；`cargo fmt --check` 在 CI 被显式禁用） | `rg --files` | 引入 ESLint（flat config）+ `oxfmt`，Rust 侧先单独提一次全量格式化 PR（`main.rs` 2 空格缩进与 rustfmt 默认不一致，需整体 diff） | P2 |
| M-5 | 无覆盖率配置与阈值 | 无 `@vitest/coverage` 配置 | 引入 v8 coverage，对 `src/core/`、`src/extensions/` 设最低阈值 | P3 |
| M-6 | `src-tauri` 两个 dead_code 警告（`sync_initial_maximized_state`、`GitHardening::apply` 未使用） | `cargo test` 输出 | 清理或接入；`GitHardening::apply` 未使用说明存在两套 git 命令构造路径（`command_for` 与 `apply`），需确认加固覆盖是否一致 | P2 |

M-6 值得单独说明：`git_safe.rs` 同时存在 `command_for()`（`git_safe.rs:253`）与 `GitHardening::apply()`（`git_safe.rs:122`，当前无调用者）。若未来有人改用 `apply` 构造命令，`push_filter_overrides` 不会被调用 → filter 中和失效。**建议删除 `apply` 或让它委托 `command_for`**，把唯一入口收敛到一个函数。

---

## 五、性能分析

### 5.1 已测基线（无头 / jsdom，2026-12-05，Node 24）

| 场景 | 规模 | 中位耗时 |
|---|---|---|
| markdown 块模型构建 | 50,000 行文档 | **288.3 ms** |
| 预览预处理 `preprocessMarkdownCore` | 50,000 行文档 | **31.6 ms** |
| 虚拟预览块消毒批处理 | 挂载 300 块 | **41.5 ms**（183 次消毒调用，批并发峰值 20） |
| 快速搜索过滤 | 5,000 文件 × 4 查询 | **1.5 ms** |

这些数字**只反映 JS 计算成本**，不含 WebView 布局、绘制、IPC 与真实 DOMPurify 成本，不能外推为"用户感知耗时"。

### 5.2 P-1【已确认 / P1】性能"测试"形同虚设

`src/perf/bench.test.ts` 的断言阈值是 `expect(ms).toBeLessThan(60_000)`（`:71`、`:81`、`:131`）。实测基线是 288ms / 32ms / 1.5ms——**阈值比基线宽 200~40000 倍**，任何现实回退都不会让测试变红。同时 `src/core/markdownBlocksPerf.test.ts` 只断言"优化后结果与未优化逐字节一致"与"结构生效"，**没有任何时间断言**。

**修复**：
1. 把 `src/perf/fixtures.ts` 的固定 fixture 断言改为**相对基线的倍数阈值**（建议 3×：块模型 ≤900ms、预处理 ≤100ms、搜索 ≤5ms），并把基线数字写进断言消息。
2. 单独引入"性能基线快照"文件（JSON），CI 中对比，超过阈值即失败。
3. 保留现有的"结构改动确实生效"断言（并发度 > 1、hljs 按需加载），它们与时间无关，不受影响。

**验收**：人为把 `markdownBlocks` 优化去掉，CI 必须红。

### 5.3 P-2【已确认 / P1】无任何 GUI 性能基准

`docs/perf/startup-bench-2026-09.md` 给出的是**方法**，没有数据；`docs/Analysis/PERFORMANCE_ANALYSIS_2026-10.md` 是纯静态推断。README 宣称的"毫秒级启动""8 万字无卡顿"目前**无任何可复现数据支撑**。

**修复**：定义一套可重复的基准协议（见 §6.2），至少覆盖：冷启动到首帧、8 万字文档编辑延迟（p50/p95）、1,000 目录库树刷新、PDF/DOCX 导出耗时、大库全文搜索。指标定义与场景集固定后，先采一轮基线入 `docs/perf/`，后续版本对比。

### 5.4 P-3【代码确认 / P2】运行时热点（基于 2026-10 静态分析的复核结果）

复核 `docs/Analysis/PERFORMANCE_ANALYSIS_2026-10.md` 的 17 条，**多数已在上轮整改中被修掉**，当前仍成立的主要是：

- **所见模式每键全量管线**：`src/wysiwyg/v2/index.ts:948-1010` 的 `markdownUpdated` 回调仍对全文做 5~6 趟扫描（图片正则、转义还原、`restoreEscapedDollars`、`unprotectExcelDollarRefs`、Tab 归一）再做全串比较。虽已加"无 `$`/无 `\` 快跳"，但仍是每次事务 O(n)。上轮的"块级 `$$` 局部 dispatch"（`:2399`）已落地，收益主要在公式文档。
- **watch → 全树重扫**：`src/fileTree.ts:1719-1732` 已支持"≤64 路径按前缀增量失效"并把预取移出渲染关键路径（增量路径在 `:1740-1756`），**上轮 P0-6 基本已修复**；剩余问题是 >64 路径或标脏时的全量扫描（`:1728`）。
- **预览全量重渲染**：`src/main.ts:3189` `renderPreview` 在 `mode === 'edit'` 时已跳过渲染（`:3203-3207`），**上轮 P0-7 的"编辑期全量渲染"已缓解**；阅读模式仍为整篇渲染。
- **未修项**：`_pdfOutlineCache` 已加 LRU 上限 20（`src/modes/outline.ts:599-603`，上轮说"无上限"已过时）；`dotBlink` 的空转 interval 已移除（`src/modes/dotBlink.ts:6-8`）；S3 client 已缓存（`src-tauri/src/main.rs:53-55`）；reqwest client 已复用（`:3238` 附近）——**上轮 P1-10/P1-13/P2-16/P3-5 均已闭合**。

仍建议做的：**所见模式 `markdownUpdated` 合并**（rAF/100ms 合并后再走管线），预期把每键成本从 O(n) 降到 O(1) 次/帧。

### 5.5 P-4【代码确认 / P3】产物体积与构建配置偏差

- 实测入口静态闭包 **0.64MB**（7 文件），门禁预算 3MB——余量偏大，重库回灌未必被及时发现（黑名单仍能拦住已知四个）。
- 大 chunk：`mermaid` 6.63MB（懒加载，设计如此）、`docx` 972KB、`milkdown` 736KB、`index` 605KB、`pdfjs` 437KB、`pinyin` 302KB、`jspdf` 412KB；`dist` 总体积 22MB。
- `vite.config.ts:42-50` 使用 `esbuild: { drop: ['console','debugger'], legalComments: 'external' }`。实测**构建告警**："Both esbuild and oxc options were set. oxc options will be used and esbuild options will be ignored."（Vite 8 已改用 oxc）。实测结果：应用自有 `console.*` 调用确已被剥离（入口 chunk 内 `console.` 调用数为 0，"已启动文件监听"等应用日志文本未进产物），但**第三方 chunk 仍保留 30 处 console**（mermaid）与 **0 个 `*.LICENSE.txt`**（许可注释仍内联在 chunk 内，`legalComments: 'external'` 未生效）。
- 影响有限（第三方 console 属噪声、许可内联反而利于合规留存），但配置意图与实际行为不一致，易误导后续维护者。

**修复**：迁移到 Vite 8 的 `oxc` 选项（`drop`/`legalComments` 语义需对齐），或显式注释说明当前效果；第三方 chunk 的 console 保留是有意取舍（便于用户排障）则写进注释。

---

## 六、优化路线与实施顺序

### 6.1 分级清单

**P0（立即，本轮后 1~2 周内）**
1. S-1 Git `core.attributesFile` 中和（+ 单测）——S
2. S-2 MCP 排除目录改用规范化路径判定（+ 单测）——S
3. S-4 `FLYMD_STRICT_FS_SCOPE` 默认翻转 + 敏感目录拦截——M

**P1（下一版本）**
4. S-3 预览禁 `<style>` 元素——S
5. S-5 插件兜底/手填安装强制钉死摘要——S
6. S-6 `web/` 依赖分两批升级——M
7. S-10 CI 补四道门禁 + Actions SHA 钉死 + 修 Android 发布——S
8. P-1 性能断言改倍数阈值——S
9. P-2 建立 GUI 基准协议并采首轮基线——M

**P2（计划改善）**
10. S-7 出站请求统一走 `safeFetch`（provider + notify）——M
11. S-8 缓存键补参 + 用量日志保留策略——S
12. S-9 协作服务口令哈希改 scrypt + 广播背压——S
13. M-1/M-2/M-4/M-6 代码拆分与工具链——L

**P3（顺带）**
14. S-5 中期：索引签名（minisign）+ 不可变 tag——L
15. P-4 构建配置迁移 oxc——S
16. M-5 覆盖率阈值——S

### 6.2 建议的实施节奏

```
Round 1（互不冲突，可并行，1~2 天）
  A  Git attributesFile 中和        src-tauri/src/git_safe.rs
  B  MCP 排除路径规范化            mcp-server/src/library.rs
  C  预览 <style> 剥离              src/core/sanitize.ts
  D  CI 门禁补齐（不改行为）        .github/workflows/*

Round 2（需产品决策，1~2 周）
  E  依赖升级（web 第一批 + 桌面 katex 对齐）
  F  strict fs scope 默认翻转 + 迁移说明
  G  插件安装强制钉死摘要

Round 3（性能与长期，2~4 周）
  H  性能断言阈值化 + GUI 基准协议与首轮基线
  I  出站统一 safeFetch
  J  协作口令 KDF + 广播背压
  K  main.ts / main.rs 拆分（沿既有路线图 Batch 1→3）
```

### 6.3 GUI 基准协议（建议定义，供 H 批次实现）

**指标定义**
- `T_first_paint`：进程启动 → 首个可见帧（DevTools Performance 或 `performance.mark('flymd-window-reveal')` → `requestAnimationFrame`）。
- `T_edit_p50/p95`：连续输入 N 字符后，编辑器光标位置更新到 DOM 提交完成的耗时分布（WebView 真实环境，需在打包版而非 dev 下测）。
- `T_tree_refresh`：1,000 目录 / 3,378 文件库，从 watch 事件到树 DOM 稳定。
- `T_export_pdf/docx`：含 KaTeX 与代码高亮的文档导出墙钟时间。
- `T_search`：库侧全文搜索命中到结果呈现。

**固定场景集**
- 文档 A：8 万字纯文本；文档 B：含 30 个代码块；文档 C：含 20 张 Mermaid 图；文档 D：含块级 `$$`。
- 库 E：1,200 顶层目录 × 12 文件 + 50 嵌套（含 `node_modules`、`.git`）。
- 环境：同一台机器、同一电源模式、release 构建、连续 3 轮取中位数。

**产出**：首轮基线写入 `docs/perf/`（文件名含日期与 commit），后续版本在同一协议下对比；性能类 PR 需附前后对比表。

---

## 七、风险与回归提示

| 风险 | 影响 | 缓解 |
|---|---|---|
| S-4 翻转 strict scope 默认值 | 升级用户需重新选择库根 | 保留"已登记库根"持久化；提前在发布说明与设置面板提示；提供一键回退开关（保持 `FLYMD_STRICT_FS_SCOPE=0` 可用） |
| S-6 依赖升级 | fastify/@fastify/static 升级可能改变路由与静态服务行为 | 分批升级，每批跑 `web/server` 214 用例 + 客户端构建；`@fastify/static` 11.x 单独 PR 并验证 SPA fallback 与 404 语义 |
| S-2 排除路径改判定 | 可能误拦合法路径（尤其 Windows 分隔符与大小写） | 用 `strip_prefix` 后的规范化相对路径；Windows 上补 `\` 与大小写用例 |
| S-1 新增 `-c core.attributesFile=` | 依赖全局 attributes 文件的仓库行为会变 | 该文件本就是攻击面；变更需在发布说明说明"仓库级 attributes 不再生效" |
| 性能阈值化 | 机器性能差异可能造成误报 | 阈值取基线 3×，CI 机器固定；阈值只作阻塞告警不做硬门禁，先观察 2 个版本 |

---

## 八、外部审查意见（需求轮）

- **Round 1/10**：NEEDS_CHANGES —— 缺阶段划分、时间盒、环境基线、防污染规范、严重度/优先级双轴、性能范围与交付物定义。
- **Round 2/10**：NEEDS_CHANGES —— CI/发布链未归属、测试覆盖与安全可观测性未审计、协作认证未点名、报告写入边界未澄清、advisory 工具降级路径缺失、RAG 场景溯源。
- **Round 3/10**：APPROVED —— 全部阻塞项核销；附带三项执行提示（结束时 git 状态应为一个未跟踪新文件、报告文件名防碰撞、RAG 场景附来源行号）。

**外部审查未能覆盖的部分**：4 个并行子审计任务均因上游配额 429 中断，其阶段性结论**未被采信为发现**；本报告所有安全发现均由主流程独立读码与探针复现，或标注为"代码确认/推断"。安装器 TOCTOU、文件命令二次打开等子审计提出的线索，经复核 `src-tauri/src/main.rs:5932-5999` 与 `ensure_path_in_library_scope` 实现后**不成立**，已在 §3 中不予收录。

---

## 九、附录：本次实际运行的命令

```
git rev-parse HEAD; node -v; pnpm -v; npm -v; rustc -V; cargo -V; uname -srmo
pnpm typecheck && pnpm test && pnpm build
cargo test --manifest-path mcp-server/Cargo.toml && cargo test --manifest-path src-tauri/Cargo.toml
cd web/server && npm run check && npm test && cd ../../OSserver && npm test
cd web && npm run build
pnpm audit --prod ; pnpm audit
cd web && npm audit --omit=dev ; cd ../OSserver && npm audit --omit=dev
pnpm vitest run src/perf/bench.test.ts --reporter=verbose
git status --short ; git diff --check
```

一次性探针（`/tmp` 下）：git filter 触发矩阵、MCP 符号链接排除绕过、DOMPurify `<style>` 存活矩阵、产物闭包与 console 统计。探针未写入仓库。

---

## 附录：整改闭环对照表（2026-12-06）

> 本附录为 append-only，记录 2026-12-06 整改批次的落地与复跑结果，不修改上文原始结论。

**基线**：审计基线 `0a2278b` → 整改完成 `2770795`
**实施计划**：`docs/Task/Active/2026-12-05-security-performance-remediation.md`（外审 7 轮至 APPROVED）
**检查点**：`409b2c3`（A 批）、`6f34dfc`（B/C 批）、`2770795`（C3-C5 批）——均为本地提交，**未 push**

### 已修复项与复跑结果

| 编号 | 严重度 | 状态 | 修复位置 | 复跑结果 |
|---|---|---|---|---|
| S-1 git `core.attributesFile` filter 旁路 | P0 | ✅ 已修复 | `src-tauri/src/git_safe.rs`：`config_args` 增 `core.attributesFile=`；`collect_git_filter_names` 增该来源；删 `apply()` 收敛为 `command_for()` | PoC `git diff` 由 **TRIGGERED → BLOCKED**；未加固对照仍 TRIGGERED（区分力成立） |
| S-2 MCP 排除目录符号链接绕过 | P0 | ✅ 已修复 | `mcp-server/src/config.rs` + `library.rs`：按 canonical 相对路径判定 | PoC `read_note`/`write_note` 经符号链接**均被拒**（错误含规范化路径）；`.git/pwned.txt` **未落盘**；正常文件仍可读 |
| S-4 渲染层可自选任意目录为库根 | P0 | ✅ 已修复（默认回调宽松） | `src-tauri/src/hardening.rs` + `main.rs`：**敏感目录拦截（两种模式都生效）** + 恢复时复检 + 可选严格模式 | PoC：5 个敏感目录全拒、3 个祖先目录全拒、3 个正常库根不误伤；用户真实库根 `/home/hoping/文档/.../笔记` 在默认模式下 `admit=Ok` |
| S-3 预览保留 `<style>` 元素 | Medium | ✅ 已修复 | `src/core/sanitize.ts`：`FORBID_TAGS` 增 `style` | 11 条新用例；fail-first 7 条变红 |
| S-5 插件安装无钉死摘要 | High | ✅ 已修复 | `src/extensions/{market,runtime,extensionsPanel}.ts` | 24 条新用例；fail-first 3 条变红 |
| S-6 web 依赖 15 条公告 | High | 🟡 部分修复 | `web/server/package.json` + lockfile | **15 条 → 3 条**，critical 清零；剩余 3 条绑定 `@fastify/static@8` 的破坏性升级 |
| S-6 桌面端 katex 重复依赖 | Low | ✅ 已修复 | `package.json` 的 `pnpm.overrides` | `pnpm audit --prod` 2 条 → **1 条**；katex 公告消除 |
| S-7 出站未在请求时复验 | Medium | 🟡 大部分修复 | `web/server/src/{utils/safeFetch.ts, services/ai/providers/*, services/notify/*}` | provider/notify 已收口；`openai.ts`（SDK）仅做请求前复验，SDK 重定向未逐跳复验 → **残余已记录** |
| S-8 缓存键不全 + 日志无保留 | Medium | ✅ 已修复 | `web/server/src/{services/ai/cache.ts, db/database.ts, http/app.ts}` | 缓存键补 4 参；日志保留 30 天/10 万行 |
| S-9 协作口令弱哈希 + 广播无背压 | Medium | ✅ 已修复 | `OSserver/server.js` | 改 scrypt + per-room 盐；bufferedAmount>4MB 以 1013 断开 |
| S-10 CI 门禁缺口 | High | ✅ 已修复 | `.github/workflows/{build,android-build}.yml` | 新增 3 个测试步骤 + 3 个审计步骤 + windows-test job；32 处 Actions 钉 SHA |
| P-1 性能断言形同虚设 | — | ✅ 已修复 | `src/perf/{bench.test.ts, baseline.json}` | 60s 阈值 → 基线×3；劣化后**四条门禁全红**，恢复后全绿 |
| P-2 无 GUI 基准协议 | — | 🟡 协议已定 | `docs/perf/benchmark-protocol.md` | 指标/场景/环境/对比流程已定义；**数据未采集**（无 GUI 环境） |
| P-4 Vite 配置迁移 oxc | — | ⏸ 延期 | — | 列为 P3，配置意图与实际行为偏差已记录 |

### 复跑时的实测基线

| 指标 | 实测 | 阈值（基线×3） |
|---|---|---|
| markdownBlockModel (50k 行) | 187.2 ms | 864.9 ms |
| preprocessMarkdownCore (50k 行) | 28.9 ms | 94.8 ms |
| virtualPreviewSanitize (300 块) | 29.5 ms | 124.5 ms |
| quickSearch (5000 文件 × 4 查询) | 1.4 ms | 4.5 ms |

### 整改后全量验证

| 套件 | 结果 |
|---|---|
| 前端（typecheck + vitest） | 126 文件 / **1438** 用例全绿 |
| web/server（check + vitest） | 24 文件 / **246** 用例全绿 |
| src-tauri（cargo test） | **121** 用例全绿 |
| mcp-server（cargo test） | **120** 用例全绿 |
| OSserver（node --test） | **16** 用例全绿 |
| 合计 | **1941** 用例全绿（基线 1854，新增 87） |
| `pnpm build` / `cd web && npm run build` | 均通过 |
| `check-entry-closure` / `check-tauri-scope` | 均 OK |

### 整改过程中新发现的问题（一并修复）

1. **`safeFetch` 的 `lookup` 契约 bug**：`all:true` 分支返回单个对象，而 Node 要求数组 → 真实域名场景必崩（此前只有 IP 字面量能跑通，因为 IP 字面量不触发 lookup）。
2. **`safeFetch` 的 204 空响应崩溃**：`new Response(body, {status:204})` 抛 TypeError → 正常的 webhook 空响应会变成异常。
3. **provider 默认 60s 超时误杀慢补全**：safeFetch 的超时是 socket **空闲**超时，模型生成期间 socket 无数据流动。
4. **异步 KDF 破坏房间创建的原子性**：scrypt 改 async 后，并发加入同一新房间会各自建一份状态互相覆盖（先到的客户端被孤立）。已用同名房间互斥锁修复。
5. **`@milkdown/plugin-math` 上游已停止发版**（止于 7.5.9，2024-12，npm 已标 deprecated）——原计划的"对齐到 7.22.1"前提不成立，改用 `pnpm.overrides` 达成更强效果。

### 计划前提修正记录

| 项 | 计划原定 | 实际 | 处置 |
|---|---|---|---|
| katex 对齐 | `@milkdown/plugin-math` → `^7.22.1` | 上游无此版本 | 改 `pnpm.overrides` 统一 katex 到 0.18.5（同时消除三条路径的 0.16.47，优于原方案） |
| 性能统计量 | 中位数 | 中位数在 126 文件并行下被 CPU 争用单边抬高，阈值随机变红 | 改 best-of-N + 超标复测（争用噪声单边，best-of-N 是稳健估计；区分力已用最终代码验证四条门禁全红） |
| `npm ci` 范围 | "web/ 与 OSserver/ 各自有 lockfile" | `web/` 是 npm workspaces 根，锁文件在 `web/package-lock.json`，`web/server/` 是成员 | 命令仍可用（npm ci 向上解析到 workspace 根），已在 workflow 注释记录结构差异 |

### 残余风险（有意保留）

| 项 | 说明 |
|---|---|
| 插件市场索引未签名 | 默认源为可变 `main` 分支，能改该分支者可同时改摘要与 `main.js` —— 需 PKI 方案（`docs/security/update-signing-assessment.md`） |
| `@fastify/static@8` 的 3 条 high | 需破坏性升级到 11.x 并验证 SPA fallback 与 404 语义 |
| `source-map-js` 1.2.1 | 构建期传递依赖，实测运行时代码未进产物 |
| `openai.ts` SDK 重定向未逐跳复验 | SDK 内部 fetch 不可替换；待 SDK 支持注入 dispatcher 后统一 |
| TOCTOU（MCP 与 openai provider） | canonicalize/复验与实际 open 之间存在竞态，彻底闭合需 `openat2(RESOLVE_NO_SYMLINKS)` |
| Windows/macOS 折叠分支 | 本机 Linux 无法实测；纯函数级测试已覆盖逻辑，真实平台由新增的 windows-test job 兜底 |
| CI job 与 Actions SHA 钉定 | 因 no-push 约束未经真实运行 |
| GUI 性能基线 | 无 GUI 环境，协议已定、数据未采集 |
| 插件进程级隔离 | 同 realm 残余，需独立工程（`docs/security/plugin-isolation-plan.md`） |


---

## 附录二：S-4 默认值回归与修复（2026-12-06）

**现象**：整改批次把 `FLYMD_STRICT_FS_SCOPE` 默认从 `0` 翻转为 `1`（严格模式），
导致存量用户启动后文件树空白。

**根因**（启动日志实证）：
```
[fs-scope] 授权库根被拒：/home/hoping/文档/我的文档/笔记/obsidian/笔记
（该目录未经原生对话框授权，不能作为库根；请先通过「选择库目录」选定）
```
存量用户的库根只存在前端 localStorage，**未写入 `library-root.json`**（旧宽松模式下
前端直接调 `grant_fs_scope`，从不持久化到 Rust 侧）。默认严格后 `restore_authorized_root`
无根可恢复，`authorized_roots` 为空 → 前端的 `grant_fs_scope` 被 `Unauthorized` 拒绝 →
`library_root` state 未设置 → 所有文件读取命令失败 → 文件不显示。

**修复**：`STRICT_FS_SCOPE_DEFAULT` 回调 `false`（默认宽松，兼容存量用户），
但**保留敏感目录拦截**（`.ssh`/`.aws`/`.config`/`Library/Keychains` 等，两种模式都生效）——
这才是 S-4 真正的 P0 防线：挡住「渲染层自选凭据目录拿到递归 fs scope」。
严格模式降级为可选纵深防御（`FLYMD_STRICT_FS_SCOPE=1` 显式开启）。

**验证**：`cargo test src-tauri` 107+15 全绿；临时探针用用户真实库根验证
`strict_default=false`、`admit default = Ok(())`；敏感目录在 `strict=false/true` 下均被拒。

**经验**：安全默认值翻转必须同时满足「存量状态可迁移」。当授权状态只存在于前端且
无法在 Rust 侧恢复时，翻转默认值等于让所有存量用户开箱即坏——纵深防御不该以
破坏兼容性为代价，除非有可靠的迁移路径。
