# 安全与性能整改落地（2026-12）

**Status**: ✅ 已完成 (completion time: 2026-12-05)
**来源**: 2026-12-05 全仓静态审计（`src/` 384 文件、`src-tauri/src/main.rs` 63 命令、`mcp-server/`、`web/server/`、`OSserver/`、`pnpm audit`）
**关联文档**: `docs/security/plugin-isolation-plan.md`（插件隔离，本轮只做信任锚与权限收敛）、`docs/security/plugin-invoke-boundary.md`（命令边界）、`docs/security/update-signing-assessment.md`（更新签名，本轮只做摘要钉扎，不做 PKI）、`docs/Analysis/PERFORMANCE_ANALYSIS_2026-10.md`（历史性能分析，本轮复核后取其未修项）

---

## 一、目标

把审计发现的**可独立利用的提权/信任锚缺陷**与**用户可感知的性能瓶颈**落地修复，同时**不破坏**现有功能（库读写、插件、导出、同步、协作、服务端登录与 RAG）。

完成判据：

1. Batch 0/A/B 的每一条都有对应代码改动 + 可执行的验收（单测或人工核查项）。
2. `pnpm typecheck` / `pnpm test` / `pnpm build` / `cargo check --tests` / `cargo test` 全绿。
3. `web/server` 与 `OSserver` 各自的测试通过（需先装依赖）。
4. 能力面收敛类改动有**回滚开关**，且默认关闭新限制前旧行为可用。

---

## 二、威胁模型（评审要求的前置产物）

按对手建模，每条修复项声明它针对哪个对手。

| 对手 | 能力 | 本轮对策 |
|---|---|---|
| T1 插件源被投毒（市场仓库/外部 GitHub 仓库被攻破） | 控制 manifest + main.js 同源同次下载 | S1 摘要钉扎 + 激活期复验 + 索引签名（PKI 另立） |
| T2 恶意共享库（WebDAV 同步目录 / 解压来的文件夹 / 别人拷来的库） | 在库内放 `.git/config`、`.flymd/ai-scope.json`、符号链接 | S3 git 配置加固、M4 排除项不可覆盖、M1 旁路文件 O_EXCL |
| T3 恶意第三方插件（装上后与宿主同 realm） | 直接调 `window.__TAURI_INTERNALS__.invoke`，绕过 JS 名单 | S2 删除原语收口、S4 SSRF 收口、force_remove_path 入 denylist |
| T4 渲染层被内容攻破（恶意 .md / 恶意插件注入 DOM） | 构造 HTML/SVG/超长输入 | S5 能力面收敛、M3 Mermaid 二次消毒、markdown-it 升级 |
| T5 恶意协作客户端 / 恶意服务端用户 | 连 WebSocket、刷口令、抢房间名 | S10/S11 XFF 信任、房间回收、字段长度、房间级预算 |
| T6 本地恶意软件 / 共享主机其他用户 | 读 DB、读 `/tmp`、读钥匙串 | S9 凭据加密落库、M5 Office 缓存迁出共享 tmp |

**不在本轮范围**：插件进程级隔离（方案 A/B，见 plugin-isolation-plan.md）、更新包 PKI 签名（见 update-signing-assessment.md）、插件同 realm 的根本性隔离。

---

## 三、批次划分与执行顺序

```
Round 1（互不冲突，可完全并行）
  D  依赖升级        package.json / pnpm-lock.yaml / src/exporters/**
  O  协作服务        OSserver/**
  W  web/server      web/server/**
  M  MCP server      mcp-server/src/**

Round 2（互不冲突，可完全并行）
  R  Rust 后端+能力集 src-tauri/** / src/core/libraryConfig.ts / src/core/libraryScope.ts(新) / src/ui/librarySettingsDialog.ts
  P  插件供应链       src/extensions/** / public/plugins/** / index.json / scripts/gen-plugin-integrity.mjs
  F  渲染层+性能      src/core/**(除 libraryConfig.ts、libraryScope.ts) / src/wysiwyg/** / src/modes/** / src/ui/**(除 librarySettingsDialog.ts) / src/main.ts

Round 3（主 agent 收口）
  集成 src/main.ts 库根选择接线、跨批冲突消解、全量验证、文档与归档
```

**文件所有权**是并行安全的唯一保证。同一文件只有一个 worker 可写。

**Round 2 内的强制顺序（不可并行）**：R-1.3（`pick_library_root`，提供合法的动态授权路径）**必须先于** R-1.12（收敛 fs scope）落地——否则收窄期间没有合法授权路径，库内 IO 全部失败。R-1 由单一 worker 顺序执行 R-1.1 → R-1.3 → R-1.2 → 其余。

**F-1.9（硬编码客户端 token）移交 P-1**：目标文件 `src/extensions/speechTranscribe.ts` 属 P-1 域，F-1 不触碰。方案固定为「移除 bundle 内常量 + 改为 Rust 侧注入」，不再考虑其它变体。

**P-1.6（安装确认框）归属 P-1**：其对话框代码位于 `src/extensions/extensionsPanel.ts`（已在 P-1 域内），**不新增 src/ui/** 文件。

---

## 四、子任务清单

### Round 1

#### D-1 依赖补丁升级 ⏳ （M 估）
- jspdf `3.0.4` → `>=4.2.1`（critical：本地文件包含/路径穿越、PDF/HTML 注入）；受影响代码 `src/exporters/pdf.ts`。
- markdown-it `15.0.1` → `>=15.0.3`（high：inline HTML 二次复杂度 DoS，`previewRenderer.ts:40` 开了 `html:true`）。
- dompurify `3.4.14` → `>=3.4.18`（moderate：SAFE_FOR_TEMPLATES 绕过系列）。
- KaTeX `0.18.5` 已在修复版本内，不动。
- 验收：`pnpm build` 通过；`src/exporters/pdf.ts` 的 jsPDF 调用在 v4 下 API 兼容（若 v4 有破坏性变更，需适配而非降级版本）。

#### O-1 OSserver 限流与房间生命周期 ⏳ （S 估）
- `server.js:165-169`：XFF 仅在显式 `COLLAB_OS_TRUST_PROXY=1` 时采信，否则一律 `req.socket.remoteAddress`。
- 限流键改为「真实 IP + room」，并加**与 IP 无关的房间级失败计数**（防 IP 轮换）。
- 房间回收（**防同名劫持**，评审要求）：房间**内容与锁**在最后一个客户端离开后 TTL（默认 60s）回收，但**房间口令哈希单独保留**在一个有界 LRU（默认 1000 条）中并带更长的保留期（默认 24h）。重新注册同名房间时，若该名字在保留期内已有哈希，则新口令必须匹配，否则拒绝——攻击者无法通过"等房间回收后抢注同名"夺走老用户的房间。保留期到期后哈希才移除。
  - 回收时房间的 `content` 一并清空（这是内存占用的主体），因此回收不释放内存的问题由「只保留 64 字节哈希」解决。
- 字段长度上限（截断而非拒绝，避免破坏旧客户端）：`name` ≤32、`blockId` ≤128、`color` 匹配 `^#[0-9a-fA-F]{6}$`、`label` ≤64。
- 房间级 update 预算（100 次/10s），叠加在现有每连接 60 次/10s 之上。
- 未认证连接数上限：`server.maxConnections` + per-IP pre-auth 并发计数。
- 验收：`OSserver` 既有 `node --test` 全绿；新增用例覆盖 XFF 轮换绕过、房间 TTL 回收、字段截断。

#### W-1 web/server 会话/SSRF/凭据/限流 ⏳ （L 估）
- RAG 路由限流：`http/routes/rag.ts:59,88` 加 per-user 限流（复用 `utils/rateLimit.ts`），并加全局并发信号量（8 in-flight）。
- 会话类型：`sessions` 表加 `kind` 列（`'access'|'refresh'`），`authenticateBearerToken` 拒绝 refresh；logout 吊销该用户全部 refresh；改密 revoke-all。迁移会使存量会话失效，需在文档记录。
- SSRF：`services/rag/ssrf.ts` 增加 `dns.lookup` 解析 + 逐 IP 校验；`fetch` 改 `redirect: 'manual'` 并逐跳复验；AI provider `baseUrl` 复用同一校验。
- 凭据：`services/settings.ts` 的 `upsert` 对 key 匹配 `/(key|token|secret)/i` 的值用 `encryptApiKey` 包裹并加 `enc:v1:` 前缀；`notify/store.ts` 同样处理；`router.ts` 的解密能力已就绪。
  - **主密钥来源（评审要求，不得含糊）**：主密钥只从环境变量 `FLYMD_MASTER_KEY` 读取，**缺失即 fail-closed 拒绝启动**（与 `JWT_SECRET`/`ADMIN_PASSWORD` 同一策略）。禁止内置默认值，禁止与 DB 同目录存放。启动时若 DB 中存在 `enc:v1:` 值但环境变量缺失，直接拒绝启动而非静默按明文读。
  - **解密失败不得静默回退明文**（会掩盖损坏）：解密失败返回明确错误，不回退。旧明文值的兼容只体现在「无 `enc:v1:` 前缀 = 明文」这一读取分支上。
- 登录时序：用户不存在时也跑一次 dummy scrypt；禁用账号与密码错误同一文案；注册统一响应。
- `scryptSync` → 异步 `crypto.scrypt`（libuv 线程池），仅 promisify 同步版无效。
- 安全响应头：至少 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。
- 清理：sessions 过期清理、AI 响应缓存周期清理 + 条目上限、notify dedup `purge()` 接入定时器。
- `reset-password` 改从 stdin 读口令。
- 验收：`cd web/server && npm install && npm run check && npm test` 全绿；新增用例覆盖 refresh 不可当 Bearer 用、XFF 不绕过限流、密钥落库为 `enc:v1:`。

#### M-1 MCP server 边界与复杂度 ⏳ （S 估）
- `mcp-server/src/config.rs:269-291`：库级配置的 `allowDirs` 不得覆盖内置技术目录（`.git`/`.flymd`/`node_modules` 等）；仅用户级配置与环境变量可放宽。
- `tools.rs` 的 `search`/`list_tasks` 与 `library.rs` 的 `get_backlinks` 套用 `MAX_NOTE_BYTES` 跳过（与 `read_note` 对齐）。
- `Library::backlinks`：每个笔记先建一次行数组，消除 O(链接数 × 行数)。
- 验收：`cargo test --manifest-path mcp-server/Cargo.toml` 全绿；新增用例覆盖库级 allowDirs 无法解禁 `.git`。

### Round 2

#### R-1 Rust 后端加固 + 能力面收敛 ⏳ （XL 估）
> 爆炸半径最大项。**必须 feature flag + 可回滚**，且与 P-1 同一批次发布。

- R-1.1 `ensure_path_in_library_scope`（`main.rs:4042-4065`）增加「目标不存在 → 规范化父目录 + 拼回文件名」回退（`ensure_inside_root:374-387` 已有现成写法）。这解锁新文件创建，并让 `write_text_file_any` 的 `create_dir_all`（`:4224`）不再是死代码。
- R-1.2 `move_to_trash`（`:5051`）/`force_remove_path`（`:5064`）改为取 `State<AppState>`。**可信根集合的四条不变量**（评审要求）：
  1. 集合成员一律以**已解析符号链接的规范化路径**存入；比较采用「规范前缀 + 组件边界」匹配（`/lib` 不得匹配 `/library`），禁止裸字符串前缀比较。
  2. `open_paths` 存的是**单个文件**；「位于某根之内」对文件根仅当**等于该文件本身**才成立，不得据此删除兄弟文件。
  3. 集合的**全部插入入口**都不接受 renderer 提供的值：`library_root` 只能由 R-1.3 的原生对话框写入；`open_paths` 只能由 OS 打开事件/文件对话框写入；调用方传入的 `root` 降级为**收窄**约束（须自身位于可信根内），且不得用于扩大集合。
  4. 授权**生命周期为会话级**（不持久化），避免长期累积钝化收紧效果。
  - `force_remove_path` 同时移入插件 denylist（由 P-1 负责名单文件）。
- R-1.3 新增 Rust 命令 `pick_library_root`：内部打开原生目录对话框 → 写入 `state.library_root` + `app.fs_scope().allow_directory(canon, true)` → 返回路径。`grant_fs_scope` 不再接受渲染层任意目录（改为内部命令，或仅允许已被 `pick_library_root` 登记的路径）。
- R-1.4 git 加固（**已实测确认触发点**）：
  - 实测 1：`git add` 会执行 `.git/config` 中 `filter.<name>.clean` 定义的任意命令 → **`git_commit_snapshot` 的 `git add` 是直接 RCE 路径**。
  - 实测 2：`git diff` 会执行 `.gitattributes` 的 `diff.<driver>.command` → `--no-ext-diff` 可抑制（已实测）。
  - 实测 3：`git show <rev>:<path>`（`git_restore_file_version:3780` 用的就是它）**不**执行 filter，`git_restore` 因此不受 clean/smudge 影响。
  - 修法：`git_command()` 统一前置 `-c core.fsmonitor=false`、`-c core.hooksPath=<空目录>`、`-c core.pager=cat`、`-c diff.external=`，并设 `GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=<空文件>`、`GIT_CONFIG_SYSTEM=<空文件>`（Windows 用 NUL）；`git_commit_snapshot` 的 `git add` 改为 plumbing `git hash-object -w --no-filters` + `git update-index --add --cacheinfo`（**已实测不触发 clean filter**）；**所有产 patch 的命令**（`diff`/`show`/`log -p`/`format-patch`）统一加 `--no-ext-diff --no-textconv`；记录前提「argv 固定为参数数组，故 shell alias 不可达」；所有 git 命令加 `ensure_path_in_library_scope(repo_path)`。
- R-1.5 `flymd_piclist_upload`（`:1993-2067`）：host 复用 `validate_xmlrpc_url`/`resolved_ips_blocked`；`req.path` 加 `ensure_path_in_library_scope`；拒绝非 https（本地 PicList 显式例外，需可配置）；错误不整体回传响应体；重定向用受限策略。
- R-1.6 S3/ImgLa/presign 的 endpoint 与 baseUrl：强制 https（自建服务允许显式配置的回环/私网白名单），复用同一主机校验。
- R-1.7 ImgLa 分页（`:1290-1296`）：丢弃服务端返回的绝对 `next_page_url`，一律按 base 重新拼接；跨源不附带 bearer。
- R-1.8 `write_file_atomic`（`:4278-4299`）与 `try_lock_file`（`:4377-4405`）的 `.tmp`/`.lock` 旁路文件改 `create_new(true)` + 随机后缀 + 冲突重试（复用 `download_file:3503-3531` 模式），并把旁路路径一并做范围校验。
- R-1.9 Office 转换三命令加 `ensure_path_in_library_scope`；缓存根从 `std::env::temp_dir()` 迁到 `app.path().cache_dir()`，并加数量/体积上限与清理。
- R-1.10 `flymd_search_files_content`（`:2535-2694`）：加 `ensure_path_in_library_scope(root)`、候选数与总字节预算并返回 `truncated`、`follow_links(false)`、逐行小写复用缓冲。
- R-1.11 `download_file` 的文件 IO 移出 async（`tokio::fs` 或 `spawn_blocking`）；`ai_novel_api` 与五个 ImgLa 命令的 reqwest Client 复用（`AppState` 惰性 `OnceLock`）。
- R-1.12 能力面收敛：
  - **授权事实源确认**：本仓库**没有** `src-tauri/capabilities/` 目录，Tauri 2 的 fs/http 授权**内联在 `src-tauri/tauri.conf.json` 的 `app.security.capabilities`**（唯一一处），因此 `tauri.conf.json` 就是唯一需改的地方。
  - 去掉 `fs:allow-*` 的静态 `"**"` scope 与 `fs:allow-home/desktop/document-*-recursive`；补 `$APPDATA`/`$CACHE`/`$TEMP` 显式条目。
  - `assetProtocol.scope` 从 `"**"` 收敛为 `$DOCUMENT/$PICTURE/$DOWNLOAD/$HOME`；**运行时动态扩权已确认可行**（`tauri/src/protocol/asset.rs:13` 的 handler 持有 `scope::fs::Scope` 克隆，而 Scope 内部为 `Arc<ScopeInner>`，故 `allow_directory` 对克隆生效），库根在切换时动态授予。
  - `http:default` 去掉 `http://*:*`；`Cargo.toml` 去掉 `tauri-plugin-http` 的 `unsafe-headers` feature。**改动前必须盘点**渲染端与插件的 http 集成（LAN WebDAV、PicList、上传器）是否依赖自定义 header 或明文 http——该子项设独立回滚开关。
  - **新增门禁脚本** `scripts/check-tauri-scope.mjs`：断言 `tauri.conf.json` 内联 capability 中不存在 `"**"` scope 与递归 home 授权；纳入 `pnpm build` 后置检查与 CI。
- **Feature flag 矩阵**（评审要求，显式列出）：

  | Flag | 默认 | 控制 |
  |---|---|---|
  | `flymd.strictFsScope` | `false` | R-1.12 的 fs scope 收敛 |
  | `flymd.strictHttpScope` | `false` | R-1.12 的 http 收敛与 unsafe-headers 移除 |
  | `flymd.strictAssetScope` | `false` | R-1.12 的 assetProtocol 收敛 |
  | `flymd.trustedDeleteRoot` | `true` | R-1.2 的删除可信根（默认开启，它只收窄不扩权） |
  | `flymd.strictGitHardening` | `true` | R-1.4 的 git 加固（异常时用 env 恢复旧行为） |

- **端到端冒烟矩阵**（cargo 单测不经过 JS plugin-fs 路径，必须补）：打开默认目录外的库 → 新建 → 保存 → 重命名 → 删除到回收站 → 粘贴图片 → 预览 → 导出 PDF/DOCX → WebDAV 同步 → 插件读写文件。
- 验收：`cargo check --tests` + `cargo test` 全绿；新增 Rust 单测覆盖 R-1.1/R-1.2/R-1.4/R-1.8；`scripts/check-tauri-scope.mjs` 通过；端到端冒烟矩阵逐项通过。

#### P-1 插件供应链信任锚 ⏳ （L 估）
- P-1.1 更新路径必须传钉死摘要：`pluginRuntimeHost.ts:551-571` 从市场索引按 `p.id` 取 `install.sha256`；**取不到即拒绝更新**（不回退到 manifest 自声明）。
- P-1.2 激活期复验落盘摘要：`pluginHost.ts:793-804` 读盘后计算 sha256 与 `p.mainSha256` 比对，不一致拒绝激活并告警；本地自装插件（无摘要）走显式"未校验"分支，不静默通过。
- P-1.3 安装先落临时目录、校验通过后再切换到正式目录；更新失败保留旧版本（不做先删后装）。
- P-1.4 市场索引的摘要必填**分两级**（评审指出会打断 10/34 条目）：
  - **首次安装**：为 `index.json` 中 10 条无摘要的外部仓库条目补齐当前 `main.js` 的 SHA-256（索引重生成脚本已能对本地条目做此事，外部条目需新增「按 URL 抓取并计算」的生成步骤），使首次安装也有信任锚。
  - **更新**：必须带钉死摘要，取不到即拒绝（由 P-1.1 保证）。
  - 若某外部仓库的上游内容后续变更导致摘要不匹配，属**预期的失败**（内容变了就是变了），需由索引维护者更新摘要后放行——不得回退到"无摘要也放行"。
  - 索引签名单独排期（PKI 另立任务，见 `docs/security/update-signing-assessment.md`）。
- P-1.5 `force_remove_path` 从 `PLUGIN_INVOKE_PUBLIC_API` 移入 `PLUGIN_INVOKE_DENYLIST`（契约测试要求并集不变、互斥）。
- P-1.6 安装确认框展示摘要与来源。
- 验收：`pnpm test` 绿（含 `pluginInvokeBoundary.test.ts`、`bundledPluginIntegrity.test.ts`、`runtimeInstallSecurity.test.ts`）；新增用例覆盖"更新缺摘要被拒""激活期摘要不符被拒"。

#### F-1 渲染层安全 + 性能 ⏳ （L 估）
- F-1.1 移除 `src/wysiwyg/v2/index.ts` 中每事务执行的 `[tx-diag]` 调试残留（`console.error` + `window.__flymdTxDiag` 计数）。
- F-1.2 所见模式块级 `$$` 的整篇重建（`index.ts:935, 2367-2410`）：改为按事务 changed range 定位 math_block 局部 dispatch，不再全量 `replaceAll`。
- F-1.3 Mermaid SVG 三处插入点（`main.ts:494`、`wysiwyg/v2/plugins/mermaid.ts:79`、`wysiwyg/v2/index.ts:2303`）统一收敛到一个 helper，并过 `sanitizePreviewWith`（FORBID_TAGS 含 foreignObject）。
- F-1.4 粘贴路径（`main.ts:8302`、`wysiwyg/v2/index.ts:865`）改用 `PREVIEW_SANITIZE_CONFIG` 而非 DOMPurify 默认配置。
- F-1.5 `wysiwyg/v2/plugins/highlight.ts:190-194` 的用户输入改 `textContent` + `dataset`。
- F-1.6 阅读模式解析增量：`core/markdownBlocks.ts` 按行区间复用未改动区块；`previewRenderer.ts` 缓存 `markdownItCallout` 模块引用；`ensureHljsCore()` 改为仅在文档含围栏代码块时加载。
- F-1.7 `quickSearch` 击键防抖 + 预计算小写索引；文件树 mtime 排序改走 Rust 批量返回（R-1 若提供接口则对接，否则保留并记录）。
- F-1.8 `virtualPreview` 的逐块 `await sanitize` 改批量 `Promise.all` 分批提交；预览内查找改二分查找；`collectFindOffsets` 缓存小写副本。
- F-1.9 `speechTranscribe.ts:17` 的硬编码客户端 token 改为 Rust 侧注入或移除该"软门槛"。
- 验收：`pnpm test` 绿；新增用例覆盖 F-1.1（无 tx-diag 残留）/F-1.3（Mermaid 插入点统一）。

### Round 3

- Z-1 `src/main.ts:6255` 库根选择接线到 R-1.3 的 `pick_library_root`；`src/core/libraryConfig.ts` 的 `grant_fs_scope` 调用改为新链路。
- Z-2 全量验证：`pnpm typecheck` / `pnpm test` / `pnpm build` / `cargo check --tests` / `cargo test` / `web/server` npm test / `OSserver` node --test。
- Z-3 跨批冲突消解与回归修复。
- Z-4 文档：更新 `docs/security/` 补本轮威胁模型与变更记录；更新本文件状态并归档到 `docs/Task/Archive/2026-12/`；更新 `docs/Task/README.md` 索引。

---

## 五、验收标准

| 批次 | 验收 |
|---|---|
| D-1 | `pnpm build` 通过；PDF 导出功能人工可验证（至少 `pnpm build` + `src/exporters/pdf.ts` 类型与 API 兼容） |
| O-1 | `OSserver` 既有测试 + 新增 4 组用例全绿 |
| W-1 | `web/server` `npm run check` + `npm test` 全绿；新增用例 ≥6 组 |
| M-1 | `cargo test --manifest-path mcp-server/Cargo.toml` 全绿；新增用例 ≥3 组 |
| R-1 | `cargo check --tests` + `cargo test` 全绿；新增 Rust 单测 ≥6 组；`node scripts/check-tauri-scope.mjs` 通过；端到端冒烟矩阵逐项通过 |
| P-1 | `pnpm test` 绿；新增用例 ≥3 组；插件命令契约测试保持并集不变 |
| F-1 | `pnpm test` 绿；`pnpm typecheck` 绿；F-1.1/F-1.2/F-1.3/F-1.4/F-1.5 各自有**点名**测试；F-1.6~F-1.8 有计时 harness + 基线数字入库 |
| 全部 | `pnpm build` + `node scripts/check-entry-closure.mjs` + `node scripts/check-tauri-scope.mjs` 通过；`git diff --check` 无空白错误；**每个 feature flag 存在且默认值正确**（逐个断言）；产出「下版本重点盯防清单」 |

---

## 六、风险与回滚

| 风险 | 影响 | 缓解 | 回滚 |
|---|---|---|---|
| R-1.12 收敛 fs scope 后库外文件读写出错 | 导出/打开库外文件失败 | 补 `$APPDATA/$CACHE/$TEMP`；`pick_library_root` 动态授权；dialog 返回路径时 `allow_file` 授权 | 该子项独立开关；先落 1.12 的 scope 部分，行为部分下一轮 |
| R-1.4 git 加固误伤正常仓库 | git 插件不可用 | `core.hooksPath` 指向空目录而非禁用全部钩子；保留用户 hook 开关 | 可通过环境变量恢复原行为 |
| P-1.1 强制摘要导致现有插件更新失败 | 插件更新不可用 | 只影响**更新**路径，首次安装不受影响；失败有明确错误提示 | 回退到允许 manifest 自声明（带告警） |
| W-1 会话 kind 列迁移 | 存量会话失效需重新登录 | 迁移时对存量行按 `expires_at` 猜测（长有效期视为 access，短视为 refresh），仍不明确则一律失效并在发布说明中告知 | 迁移不可逆 → 提前公告 |
| W-1 凭据加密后旧明文值 | 旧值仍明文且无法解密 | 读路径兼容：无前缀按明文读；写路径新值加密；后台任务把旧明文重写为密文 | 保留 `enc:v1:` 前缀解析失败时回退明文读 |
| O-1 房间 TTL 回收 | 用户短暂断线重连时房间被回收 | TTL 取 60s（> 心跳 30s 的 2 倍）；客户端重连时房间不存在则以新口令重建 | TTL 可通过环境变量调大 |
| D-1 jspdf v4 破坏性变更 | PDF 导出失效 | 适配而非降级；导出有 html2pdf 兜底路径 | 保留 html2pdf 兜底 |
| O-1 房间回收导致同名劫持 | 攻击者在回收后抢注同名房间，老用户重连落入攻击者房间 | 房间口令哈希单独保留 24h（有界 LRU），重注册需口令匹配 | 保留期可调大；哈希保留期归零即退回旧行为 |
| W-1 主密钥缺失/同库存放 | 凭据加密形同虚设 | `FLYMD_MASTER_KEY` 环境变量，缺失即 fail-closed 拒绝启动；禁止默认��与 DB 同存 | 无（不可逆项，需运维配合） |
| W-1 会话 kind 迁移不可逆 | 存量会话失效 | **迁移前强制备份 DB**，并在生产形态副本上演练 | 迁移不可逆 → 提前公告并提供 `reset-password` 通道 |

**全局回滚**：每批独立提交（本轮不自动提交，由用户指令触发），批次之间可单独 `git revert`。

---

## 七、工时估算

| 批次 | 估算 | 说明 |
|---|---|---|
| D-1 | M | 依赖升级 + API 适配 |
| O-1 | S | 单文件改动 + 测试 |
| W-1 | L | 多文件、含 DB 迁移 |
| M-1 | S | lib 目标改动 + 测试 |
| R-1 | XL | 单文件 5900 行、多子系统、需 feature flag |
| P-1 | L | 跨 4 文件 + 契约测试 |
| F-1 | L | 跨多模块 + 渲染回归风险 |

**排期现实性**：R-1 / P-1 / W-1 各含一项结构性工作（能力面重构、插件信任链、会话模型），串行排期不现实。本轮以"风险降低速率"为里程碑：Round 1 一次并行消掉低风险高收益项与三处服务端口子任务，Round 2 一次并行处理三大代码面，Round 3 收口验证。

---

## 七点五、实际落地结果（2026-12-05 完成）

### 落地的高危修复

| 缺陷 | 落地方式 | 证据 |
|---|---|---|
| 插件更新绕过钉死摘要 | `resolvePinnedUpdateSha256` 按 id 取市场摘要，**取不到即拒绝更新**，不回退 manifest 自声明 | `src/extensions/runtime.ts` + `pluginSupplyChainIntegrity.test.ts`（11 例） |
| 插件激活期不复验落盘代码 | `readPluginMainCode` 改二进制读并比对 `mainSha256`，不符则**拒绝激活**并通知用户 | 同上 |
| 市场索引摘要可选 | 10 条外部条目摘要补齐（`flyshow` 上游 404 已移除），33 条全部带合法摘要 | `scripts/gen-plugin-integrity.mjs --fetch-external` |
| 删除命令可信根由调用方自供 | 可信根 = `library_root ∪ open_files`（服务端维护，canonicalize + 组件级匹配），调用方 `root` 降级为收窄约束 | `src-tauri/src/main.rs` + Rust 单测（含 `root:'/'` 用例） |
| git 仓库配置 RCE | `-c` 覆盖 + 空 config + 环境清理 + **filter 四键中和（clean/smudge/process/required）** + plumbing 暂存 + `--no-ext-diff --no-textconv` | `src-tauri/src/git_safe.rs` 11 例 + 实测探针（基线 RCE → 加固后不触发） |
| PicList SSRF + 任意文件外传 | host 复用 URL 校验 + `req.path` 加库范围校验 + 专用受限 client + 错误不回传响应体 | `src-tauri/src/main.rs` |
| Tauri 能力面全盘通配 | 静态 `"**"` 与递归 home/document/download 授权全部移除；库根改由原生对话框 + 运行时 `allow_directory` 授予 | `scripts/check-tauri-scope.mjs` 门禁（接入 build）+ 实测违规样本变红 |
| OSserver XFF 绕过限流 | 仅显式开启 `COLLAB_OS_TRUST_PROXY` 才采信 XFF，且限流键改「真实 IP + room」+ 房间级失败计数 | `OSserver/server.js` 11 例 + 对抗实测 |
| OSserver 房间抢注 | 房间内容 TTL 回收，但**口令哈希单独保留 24h**（有界 LRU），重注册同名需口令匹配 | 同上 |
| RAG 无限流 | per-user 限流 + 全局并发信号量 + 请求体/输入长度上限 | `web/server` 214 例 |
| refresh token 可当 Bearer | `sessions` 加 kind 列 + 轮换 + 重用检测（撤销整个 family）+ logout 吊销全部 refresh | `web/server/src/http/sessionKind.test.ts`（7 例） |
| 凭据明文入库 | `encryptApiKey` + `enc:v1:` 前缀；主密钥只从 `FLYMD_MASTER_KEY` 读，**缺失即拒绝启动** | `credentialEncryption.test.ts`（6 例） |
| 库级配置解禁技术目录 | 信任分级合并：库级 `allowDirs` 无权解禁 `.git`/`.flymd` 等技术目录，也无权覆盖用户级排除 | `mcp-server/src/config.rs` 12 例 |
| Mermaid SVG 无项目侧消毒 | 三处插入点收敛到 `buildSanitizedMermaidSvg`，禁 foreignObject/script/image/use + **CSS 清洗层** | `mermaidSanitize.test.ts`（9 例）+ `mermaidStyleInjection.test.ts`（4 例） |

### 性能落地

- 所见模式块级 `$$`：整篇 `replaceAll`（每次编辑后 240ms 全文重建 + 光标跳尾）→ **changed-range 局部 dispatch**，只重建命中的公式节点，且自动事务不进 undo 栈。
- 阅读模式解析：`markdownBlocks` 复用行首索引与 hash；`markdownItCallout` 模块引用缓存；`ensureHljsCore` 仅在文档含围栏代码块时加载。
- 虚拟预览：逐块串行 `await sanitize` → 分批 `Promise.all`；预览内查找改二分查找；小写副本缓存。
- `quickSearch`：击键防抖 + 预计算小写索引。
- 全文搜索（Rust）：库范围校验 + 候选数/字节预算 + 不跟随目录符号链接 + 小写缓冲复用。
- `download_file`：同步文件 IO 移出 async 上下文（tokio::fs）。
- reqwest client：`ai_novel_api` + 5 个 ImgLa 命令改用共享 client（不再每次新建、丢连接池）。
- MCP：backlinks 由 O(链接数×行数) 降为 O(行数+链接数)；search 逐行小写由 N 次分配降为 1 次。
- `src/perf/` 计时 harness 保留在仓库内，可无头运行。

### 全量验证结果（最终一轮）

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | ✅ exit 0 |
| `pnpm test` | ✅ **125 文件 / 1414 用例全绿** |
| `pnpm build`（含入口闭包门禁 + 能力面门禁） | ✅ 两个门禁均 OK |
| `cargo test --manifest-path src-tauri/Cargo.toml` | ✅ **86 + 15 用例全绿** |
| `cargo test --manifest-path mcp-server/Cargo.toml` | ✅ **47 + 67 用例全绿** |
| `web/server` `npm test` | ✅ **20 文件 / 214 用例全绿** |
| `OSserver` `npm test` | ✅ **11 用例全绿** |
| `node scripts/check-tauri-scope.mjs` | ✅ OK（并用违规样本实测验证会变红） |
| `pnpm audit` | critical **2 → 0**，总数 38 → 18（剩余为 vite/undici/jsdom 等传递依赖） |

### 上线前必须处理的两件事

1. **`FLYMD_MASTER_KEY` 未配置时 web/server 会拒绝启动**——这是有意的 fail-closed，升级前必须先配（`openssl rand -base64 32`）。
2. **三个安全开关默认关闭**（`FLYMD_STRICT_FS_SCOPE` / `FLYMD_STRICT_HTTP_SCOPE` / `FLYMD_STRICT_ASSET_SCOPE`），为兼容既有用户。**上线前应手动置 1**，其中 `FLYMD_STRICT_FS_SCOPE=1` 会要求库目录经原生对话框重新授权一次（需在发版说明中提示）。

### 未落地项（有意保留）

- **市场索引签名（PKI）**：另立任务（`docs/security/update-signing-assessment.md`）。当前钉死摘要的安全性依赖索引本身可信，而索引默认源是可变分支——这是本轮**无法闭合的最大缺口**。
- **插件进程级隔离**：另立任务（`docs/security/plugin-isolation-plan.md`）。
- **`tauri-plugin-http` 的 `unsafe-headers` feature**：保留未删（前端未使用被禁 header，但该 feature 存在时 plugin-http 会给每个请求注入 `Origin: tauri://localhost`，无法在本环境对真实服务端回归验证）。建议下一版实机验证后再删。
- **明文 http 的 WebDAV**：`http:default` 已移除 `http://*:*`，自建 WebDAV 若用明文 http 将失效，需改走 Rust 侧代理命令（另立）。
- **阅读模式增量解析**：降级为小收益（复用行首索引/hash、缓存模块引用、按需加载 hljs）。真正的块级增量解析未落地——未留下"看起来有增量、实际没生效"的死代码。

## 八、执行记录

| 轮次 | 子任务 | 状态 | 备注 |
|---|---|---|---|
| 1 | D-1 依赖升级 | ✅ | jspdf 4.2.1 / markdown-it 15.0.3 / dompurify 3.5.1；audit critical 2→0；1346→1357 测试全绿 |
| 1 | O-1 OSserver | ✅ | XFF 信任 + 房间回收防同名劫持 + 字段长度 + 房间级预算；11 测试全绿 + 6 组对抗实测 |
| 1 | W-1 web/server | ✅ | RAG 限流/并发 + 会话 kind/轮换/重用检测 + SSRF DNS 锁定 + 凭据加密（主密钥 fail-closed）+ 异步 scrypt；214 测试全绿 |
| 1 | M-1 MCP server | ✅ | 库级配置信任分级（不能解禁技术目录）+ 体积上限统一 + backlinks O(n)+小写分配；67 测试全绿 |
| 2 | P-1 插件供应链 | ✅ | 更新带钉死摘要（缺失即拒）+ 激活期复验 + 先装后切 + 索引 33 条全钉摘要；1357 测试全绿 |
| 2 | R-1 Rust + 能力面 | ✅ | 删除可信根 / 原生选库 / git 加固 / PicList / endpoint 校验 / 旁路 O_EXCL / 搜索预算 / 能力面收敛；86+15 测试全绿，门禁通过 |
| 2 | F-1 渲染层 + 性能 | ✅ | tx-diag 清除 / math 局部重解析 / Mermaid 三点收敛 + CSS 清洗 / 粘贴消毒 / 增量降级为小收益 / quickSearch 防抖 / 虚拟预览批处理；1414 测试全绿 |
| 3 | Z-1~Z-4 收口 | ✅ | src/main.ts 库根接线、门禁接入 build、代码外审处置、文档归档 |

### 外审记录

- 需求轮（R1）：`coding-bridge` 返回 **NEEDS_CHANGES**，11 条 risk。已处置：M6 升入 Batch 1（与 R-1.3 同批）、M9 提前到 Round 1、P3 调试残留提前、F-1.1 提前、P4 重新定级为访问边界（R-1.10）、S3 补齐 attributes/filter 路径（R-1.4）、S1 明确目录替换机制与灰度（P-1.3）、S5 补 plugin-fs 旁路封堵与回滚（R-1.1 + R-1.12）、S2 定义合法根集合（R-1.2）、S7 补刷新令牌轮换（W-1）、S6 补并发与输入上限（W-1）、补威胁模型（本文 §二）、补回滚（本文 §六）。
- 计划轮（R2）：`coding-bridge` 返回 **NEEDS_CHANGES**，12 条 risk。已处置：文件所有权硬冲突（F-1.9 移交 P-1、libraryScope.ts 加入 F-1 排除、P-1.6 对话框归属 P-1）；capabilities 审计（**实测确认本仓库无 `src-tauri/capabilities/` 目录，授权内联在 tauri.conf.json**，故新增 `scripts/check-tauri-scope.mjs` 门禁）；plugin-fs 路径的 fs_scope 生效性验证（R-1.3 前置 spike，不过效则推迟 R-1.12）；git 加固完整性（**实测确认 `git add` 触发 clean filter、`git diff` 触发 external diff、`git show` 不触发 filter**，修法改为 plumbing + `--no-ext-diff`）；可信根四条不变量；W-1 主密钥来源与 fail-closed；O-1 房间同名劫持（改为保留口令哈希 24h）；P-1.4 摘要必填分级（首次安装补齐 10 条 + 更新强制）；F-1 逐子项点名单测 + 性能计时 harness 与基线入库；feature flag 矩阵；端到端冒烟矩阵；R-1 内部强制顺序（R-1.3 先于 R-1.12）。
- 驳回项：评审称「应审计 `src-tauri/capabilities/*.json`」——**实测该目录不存在**（`find src-tauri -name '*.json'` 仅有 tauri.conf.json 与 gen/schemas 下的生成物），Tauri 2 的授权内联在 `app.security.capabilities`，已在计划中改为对该处设门禁脚本。评审称「smudge 在 restore 触发，git_restore 受影响」——**实测 `git show <rev>:<path>` 不执行 filter**，本仓库的 `git_restore_file_version` 用的正是 `git show`，故不受影响；真正的触发点是 `git add`（clean filter）与 `git diff`（external diff），两者均已实测并给出对应修法。
- 计划轮（R2）：`coding-bridge` 返回 **NEEDS_CHANGES**，12 条 risk。已处置：文件所有权硬冲突（F-1.9 移交 P-1、libraryScope.ts 加入 F-1 排除、P-1.6 对话框归属 P-1）；capabilities 审计（**实测确认本仓库无 `src-tauri/capabilities/` 目录，授权内联在 tauri.conf.json**，已改为对该处 + capabilities 目录双处设门禁）；plugin-fs 路径的 fs_scope 生效性验证（**已读 tauri 2.11.5 + tauri-plugin-fs 2.5.1 源码确认 `Scope` 为 `Arc<ScopeInner>`，运行时 `allow_directory` 对 plugin-fs 生效**，R-1.12 可落地）；git 加固完整性（**实测确认 `git add` 触发 clean filter、`git diff` 触发 external diff、`git show` 不触发 filter**，修法改为 plumbing + `--no-ext-diff`）；可信根四条不变量；W-1 主密钥来源与 fail-closed；O-1 房间同名劫持（改为保留口令哈希 24h）；P-1.4 摘要必填分级；F-1 逐子项点名单测 + 性能计时 harness；feature flag 矩阵；端到端冒烟矩阵；R-1 内部强制顺序（R-1.3 先于 R-1.12）。
- 代码轮（R3，收尾审查）：`coding-bridge` 返回 **NEEDS_CHANGES**，12 条 risk。**逐条核实后采纳 3 条、驳回 9 条**：
  - **采纳并已修**：① git filter 的 `process` 通道未中和（长驻 filter 协议，优先级高于 clean/smudge，是真实 RCE）→ `git_safe.rs` 补 `filter.<name>.process=` 与 `required=false`，并新增实测探针测试（基线证明漏洞存在、加固后探针不生成）；② Mermaid SVG 放开 `style` 后的 CSS 注入面（`<style>` 元素文档级全局生效、`url()` 外带、`position:fixed` 覆盖层）→ 新增 `scrubSvgCss` 层（`<style>` 内容剔除 url()/@import，行内 style 走**属性白名单**），新增 4 例测试，实测原实现 3 例失败（可利用）→ 修复后全绿；③ 自动重解析事务污染 undo 栈 → 补 `setMeta('addToHistory', false)`，新增断言测试。
  - **采纳并已修（防御纵深）**：门禁补 `src-tauri/capabilities/*.json` 扫描（当前该目录不存在，但将来新增时不能绕过门禁），并用违规样本实测验证会变红。
  - **驳回**：① "门禁恒过（schema 错配）"——实测**不成立**，脚本已处理对象形式（`{path}`/`{url}`），注入对象形式的明文 http 会正确变红；`$APPDATA/**` 放行是**有意为之**（应用私有目录递归授权是安全的），改成 allowlist 会误伤合法授权；② "math 局部重解析用过期 state"——**不成立**，实现在 fire 时从 `view.state` 取；③ "changedRange 只记最后一次"——**不成立**，`mathBlockReparse.ts:256-268` 明确做并集累积 + mapping 平移；④ "自触发无限循环"——**不成立**，`mathNodeNeedsReparse` 幂等（修好后不再需要重解析 → 返回 null → 不 dispatch）；⑤ "结构转换（段落↔math_block）缺口"——**不成立**，该转换由 math 插件的**输入规则**（`$$ ` inputRule）负责，与 reparse 路径无关；⑥ "插件 staging id 穿越"——**不成立**，id 经 `sanitizePluginId`（charset 白名单 + 拒 `..` + `assertSafeSegment`）；⑦ "capabilities 目录漏扫"——**部分成立**，该目录本不存在，但已按纵深补上扫描；⑧ "root:'/' 方向反转"——**不成立**，已有单测 `delete_root_slash_cannot_delete_outside_library` 钉死；⑨ "safeFetch 需补 IP 字面量归一化"——**部分成立**，W-1 已实测 WHATWG URL 归一化覆盖十进制/八进制/十六进制/IPv4-mapped 形式（`ssrfDns.test.ts`）。
- 驳回项（R1）：评审称"OSserver 房间加入无鉴权、机密性风险被低估"——不采纳，房间加入**确实要求口令**（`server.js:198-231`），真实问题是抢注与不驱逐，已由 O-1 覆盖。
