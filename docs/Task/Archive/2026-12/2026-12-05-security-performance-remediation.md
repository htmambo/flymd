# FlyMD 安全与性能整改实施计划（2026-12）

**创建时间**: 2026-12-06
**状态**: ✅ 已完成（2026-12-06）
**来源审计**: `docs/Analysis/ARCHITECTURE_SECURITY_PERFORMANCE_AUDIT_2026-12.md`（基线 `0a2278b`，闭环对照表见其附录）
**范围**: 实施审计发现的 P0/P1 及廉价 P2 项；不改插件市场索引签名方案、不做 main.ts 大拆分、不引入新 lint/coverage 工具链
**授权**: 用户已授权**本地 commit 作为批次检查点**（不 push、不开 PR、不推远端）
**外审**: 需求轮 R1~R7（coding-bridge，R1~R6 NEEDS_CHANGES → R7 APPROVED）
**检查点**: `409b2c3`（A 批）、`6f34dfc`（B/C 批）、`2770795`（C3-C5 批）

---

## 一、目标与完成定义

**目标**：把审计报告中 3 条已复现 P0 与 6 类 P1 缺陷落地修复，并为廉价 P2 项建立可验证基线；保持现有 1854 个测试全绿，每条修复自带回归测试。

**完成定义（全部满足才算完成）**：
1. 三个 P0 的**审计复现步骤重跑后不再复现**（不是"代码看起来对了"，是探针结果从 TRIGGERED 变为 BLOCKED）。
2. 每条新增安全回归测试做 **fail-first 证明**：先写测试、在未修复代码上跑出红、再实施修复跑绿。
3. 现有 1854 个测试 + 新增测试全绿（前端 1414 / mcp 114 / src-tauri 101 / web 214 / OSserver 11）。
4. `web/` 生产依赖审计达到"可修复项归零或逐条附残余理由"。
5. 每批一个本地 commit，commit message 含批次号与回滚方式；**不 push**。

---

## 二、参数落纸（外审 R1 要求的关键参数）

### 2.1 S-4 严格 fs scope 的具体设计

**敏感目录清单**（固化为 `src-tauri/src/hardening.rs` 常量 + 测试）：

```
SENSITIVE_HOME_DIR_NAMES = [".ssh", ".aws", ".gnupg", ".config", ".kube", ".docker",
                             ".gnome", ".password-store", ".mozilla"]
SENSITIVE_HOME_DIR_SUBPATHS = [".local/share/keyrings", "Library/Keychains"]
```
（macOS 的 `Library/Keychains` **必须**放在多段清单里：单段名单的命中规则是"单段相等"，含分隔符的条目放进单段名单永远无法命中 —— 那是静默失效的死代码。多段清单按"段序列前缀匹配"命中。）

匹配语义（**闭合规格，实现者不需再发明**）：
- 归一化统一走**与 S-2 相同**的纯函数工具（见 2.6），其中大小写折叠由**显式参数**控制，平台判定只在调用点用 `cfg!()` 决定该参数的值，不在函数内部读平台。
- 判定输入是**库根相对 `$HOME` 的子路径**（库根不在 `$HOME` 之下 → 不适用本规则）。
- 命中条件（析取式，无歧义，三支）：
  - **(A)** 子路径的段序列以某个**多段条目**的段序列为前缀（逐段比较；条目段序列在前，根路径段序列在后）；
  - **(B)** 子路径的**任一段**等于某个**单段条目**；
  - **(C)** 子路径的段序列是某个**多段条目**段序列的**前缀**（祖先方向：根路径本身位于敏感路径之上，如 `$HOME/Library`、`$HOME/.local`）。
  - (A)(B)(C) 任一成立 → 拒绝；三者都不成立 → 放行。
  - 说明：(A) 匹配 `Library/Keychains`，因此 `$HOME/Library/Keychains` 及其子路径被拒；(C) 使敏感路径的**祖先**目录作为库根也被拒。
  - (C) 实际封堵的祖先共**三个**：`$HOME/Library`、`$HOME/.local`、`$HOME/.local/share`（后者同时是 `.local/share/keyrings` 条目的祖先）。
  - (C) 的**已知取舍**：`$HOME/Documents/Library/notes`、`$HOME/Library/MyNotes`、`$HOME/.local/share/<应用名>` **不**被拒（`Documents` 不在敏感段序列起始位置；`Library` 不在单段清单里；`MyNotes`/应用名不构成条目前缀）——对以 library 为核心概念的笔记应用与 macOS 常见的 `~/.local/share/<应用>` 应用数据根，这些都是合理库根。被 (C) 额外拦下的仅上述三个祖先目录，取舍明确记录在残余风险节。
- 归一化后的大小写变体（`$HOME/.SSH`、`$HOME/.Config`）在大小写不敏感平台上必须命中。
- `$HOME` 本身：已由现有 `is_implausible_library_root` 拒绝，保持不变。

**已授权根的存储格式与迁移**：
- 现有持久化文件 `library_root_state_file`（`main.rs:4486`）已是 `{"roots": [...]}` JSON，**格式不变**。
- 现有 `restore_authorized_root`（`main.rs:4504`）在启动时把持久化路径恢复进 `authorized_roots` 集合 → **默认翻转后，普通升级用户无需重新选库**。
- **恢复时必须重新校验**（外审 B2 阻塞项，已裁定）：`restore_authorized_root` 对每条持久化路径**逐条用新校验器复检**（`is_implausible_library_root` + 敏感目录规则），复检失败的条目**丢弃并写日志**（`write_startup_log`），不进入 `authorized_roots`。
  - 理由：旧宽松模式下渲染层可自授权任意目录且被持久化，存量 roots JSON 可能已含 `$HOME/.ssh`；若无差别兑现，P0 会以"陈旧配置"形态复活，而仅走新授权流程的 PoC 复跑抓不到它。
  - 取舍裁定：**"升级不打断既有用户"仅对通过新校验的库根成立**；被剔除的少数（位于敏感目录下的）根由用户经新 UX 重选，changelog 明确说明。
  - 兼容性：与"正常用户不重选库"的承诺不冲突 —— 只有敏感目录下的根会被剔除。
- 写入路径确认：roots JSON 仅由 `persist_authorized_root`（`main.rs:4526`，只被 `pick_library_root` 调用）写入，**渲染层不可直写**（渲染层只能调用 `grant_fs_scope`，而它不写盘）。
- **默认值（2026-12-06 回归修正）**：`FLYMD_STRICT_FS_SCOPE` 默认 `false`（宽松，兼容存量用户）。原计划翻转默认值为 `true` 导致存量用户文件树空白（库根只在 localStorage、未写入 `library-root.json`）。真正的 P0 防线是敏感目录拦截（两种模式都生效），严格模式降为可选（`FLYMD_STRICT_FS_SCOPE=1`）。

**新根的授权流程（UX）**：
1. 用户在「库设置」点选择目录 → 前端调 `pick_library_root`（Rust 弹原生对话框）→ Rust 侧 `register_authorized_root` + `allow_directory` 递归授权 + 持久化。
2. 渲染层直接调 `grant_fs_scope(<任意路径>)` → 严格模式下因不在 `authorized_roots` 而被拒，错误文案：
   `该目录未经原生对话框授权，不能作为库根；请先通过「选择库目录」选定`
3. 插件调用同一条命令 → 同样被拒（命令级校验，不依赖前端）。

**拒绝路径日志**（外审遗漏项①，成本极低）：`grant_fs_scope` / `pick_library_root` 的拒绝分支写 `write_startup_log`，含路径与拒绝原因。

### 2.2 P2 项的参数

**api_call_logs 保留策略**：保留 **30 天**且**最多 100,000 行**（超出按 `created_at` 升序删除最旧）。写入时每 200 次触发一次修剪（避免每行都查全表）；另在已有的定时器里加一条每日清理。理由：30 天覆盖月度用量分析，10 万行在 SQLite 下约几十 MB，可控。

**OSserver 口令 KDF**：用 Node 内建 `crypto.scrypt`（不新增运行时依赖），参数 **N=16384, r=8, p=1, keylen=64, salt=16 字节随机**，每个房间独立随机盐（存于房间状态的 `salt` 字段）。
**存量迁移**：房间口令哈希只在内存中、房间 TTL 回收后即消失，**无持久化存量需要迁移**；同一次运行内若房间仍存在则沿用旧算法。重新注册房间时使用新算法。
**hash 格式**：`scrypt$<saltB64>$<hashB64>`；验证时按前缀分派，兼容旧的 `sha256$<...>`。

**广播背压策略**：每个连接的 `bufferedAmount` 超过 **4 MB** 时**断开该连接**（close code 1013 "slow consumer"），并计入一个 `slowConsumerDisconnects` 计数器 + 日志。选择断开而非丢弃：丢弃会让协同状态静默不一致，断开可让客户端重连并重新同步。

**S-5 摘要轮换 runbook**：
- 摘要变更流程：更新 `index.json` 中对应条目的 `install.sha256` → 提交并发布 → 用户更新时被新摘要校验。
- 远端索引更新导致校验失败的失败模式：安装失败并提示"市场索引中的摘要与下载内容不一致，可能是上游内容已变更（正常）或索引被篡改（异常）"，**不回退到无校验安装**。
- 手动安装（手填 URL）无摘要时的失败模式：明确报错"该来源未提供可校验的 SHA-256 摘要，已拒绝安装"。

### 2.3 S-1 覆盖面确认（外审提问）

Git 的 attributes 来源共四处，本次处理情况：
1. 工作树各级 `.gitattributes` —— **已覆盖**（`collect_git_filter_names` 递归扫描）。
2. `.git/info/attributes` —— **已覆盖**（`git_safe.rs:160`）。
3. `core.attributesFile`（仓库 `.git/config` 或全局）—— **本次新增**：`config_args` 加 `core.attributesFile=`（清空，阻断一切指向），并额外读取该文件内容作为 filter 名来源（双保险）。
4. 全局/系统级 attributes 文件 —— **已覆盖**（`GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` 指向空文件，`GIT_CONFIG_NOSYSTEM=1`；`core.attributesFile` 的全局默认路径也随之失效）。

结论：`core.attributesFile=` 一项即覆盖 3 与 4 的残余。

### 2.4 S-2 残余风险声明

- **TOCTOU**：`canonicalize()` 与随后的 `open()` 之间存在竞态窗口。缓解：路径在 `canonicalize` 后已是绝对真实路径，若被替换为符号链接，`open` 会跟随新目标 —— 这是**已知残余**，需在代码注释与威胁模型中明示；彻底闭合需要 `openat2(RESOLVE_NO_SYMLINKS)`，超出本轮范围。
- **canonicalize 失败**（符号链接环、权限不足、目标不存在）：一律**拒绝**并返回明确错误（如"路径无法解析：<原因>"），**不 panic、不放行**。`resolve_write_path` 对不存在目标走"最近已存在祖先"分支，该分支同样失败即拒绝。
- **Windows 覆盖**：路径比较统一走 `strip_prefix` 得到的规范化相对路径 + `replace('\\', "/")` + 小写归一（复用 `config.rs:normalize_pattern` 的既有语义），Windows 大小写不敏感由该归一覆盖；**无法在本机（Linux）验证 Windows 行为**，因此补 Windows CI job（见 2.5）。

### 2.5 CI 平台矩阵（外审 Windows 盲区）

新增一个 `windows-2022` job，只跑**不依赖 GUI 的安全回归测试**：
- `cargo test --manifest-path src-tauri/Cargo.toml`（含 S-1/S-2/S-4 的路径与大小写用例）
- `pnpm vitest run src/core/sanitize.test.ts src/extensions/`（S-3 与插件链路）
该 job 不做打包（成本可控），只补 Windows 路径语义覆盖。

### 2.6 大小写折叠的纯函数化（外审 R6 阻塞项的闭合规格）

**问题**：`cfg!(windows)` / `cfg!(target_os="macos")` 在本实施机（Linux）上是编译期常量假值 —— 折叠分支在本机**从未被执行**，也**没有任何本机测试能触碰**。若实施者省略或写错折叠逻辑，本实施期全部测试与验收依然全绿，而 macOS/Windows 上的 `.SSH`/`.CONFIG` 变体绕过会静默存在。

**规格**（零新增依赖）：

1. 折叠与路径归一化抽为**纯函数**，大小写折叠由**显式布尔参数**控制，函数内部**不读平台**：
   ```
   // 归一化：分隔符统一为 '/'，按需折叠大小写
   fn normalize_segments(raw: &str, case_insensitive: bool) -> Vec<String>
   ```
   平台判定**只保留在调用点**：
   ```
   // Rust 侧（src-tauri/src/hardening.rs）
   const CASE_INSENSITIVE_FS: bool = cfg!(windows) || cfg!(target_os = "macos");
   ```
   ```ts
   // TS 侧（mcp-server/src/config.rs）—— 同一语义
   // 注意：必须写成 ['win32','darwin'].includes(process.platform) 或两次显式比较。
   // `process.platform === 'win32' || 'darwin'` 是永真字符串字面量（|| 'darwin' 恒为真），
   // 会在所有平台上开启折叠 —— 这是 R7 批准时明确指出的必须修正项。
   const CASE_INSENSITIVE_FS = ['win32', 'darwin'].includes(process.platform)
   ```
2. **可在 Linux 上执行的单元测试**：以 `case_insensitive = true` **直接调用纯函数**，断言：
   - 段 `.SSH` 折叠后命中单段条目 `.ssh`；
   - `$HOME/.CONFIG` 在折叠语义下**被拒**；
   - `Library/Keychains` 的大小写变体 `library/keychains` 在折叠语义下**被拒**。
   该测试是折叠逻辑的 **fail-first 载体**：移除折叠或写错折叠方向 → 该测试变红。
3. **平台判定方向的反向钉死**：既有 **路径级** 字面语义测试（调用真实校验器 + 真实平台常量，Linux 上 `.SSH` **不**被当成 `.ssh`，即 `case_insensitive=false` 生效）反向钉死"在 Linux 误启用折叠"这一方向。
   - **必须保持路径级**（不得降级为直接调用纯函数）：只有路径级才能钉住"调用点在 Linux 误传 `true`"这一方向 —— 函数级直调时调用点的传参错误不会被发现。
   - 归因说明（措辞精确性，R7 指出）：函数级 `case_insensitive=true` 测试钉死的是"折叠被省略 / 方向反转"；路径级字面语义测试钉死的是其**互补方向**（误用折叠导致过度拒绝，即误报方向，非绕过）。
4. **残余**：真实 Windows/macOS 上"折叠未启用"这一方向在本实施期内**无法本机验证**（no-push 约束的固有产物），由**未来的** Windows CI job 兜底。此项写入 §残余风险，不静默依赖。
5. 该纯函数**同时被 S-2 复用**（MCP 排除路径判定同样需要分隔符归一 + 平台折叠），因此一次实现同时闭合 S-2 与 S-4 的 Windows 大小写缺口。
6. **TS 侧孪生函数同样双向钉死**：TS 侧的平台判定 helper 也需有"Linux 上返回 false"的断言 —— 这条断言恰好能抓住 `|| 'darwin'` 这类永真表达式错误（R7 指定的必须修正项）。

---

## 三、批次划分与顺序依赖

### 顺序依赖声明（外审 R1-2）

1. **S-6（依赖升级）必须先于 S-10（CI 审计门禁 fail-closed）**。S-10 的依赖审计步骤先以 **warn-only** 落地，S-6 两波升级完成且审计归零后再切 fail-closed。
2. **S-1 与 P2-4（删除 GitHardening::apply 重复路径）合并为同一批串行**，因为改同一模块 `src-tauri/src/git_safe.rs`，违反"文件所有权不相交"的并行前提。
3. **P-1（性能阈值化）的前置是"先录制基线"**：基线已在本轮审计中实测（288.3ms / 31.6ms / 41.5ms / 1.5ms），直接作为初始基线写入断言，无需额外录制步骤；基线数据落 `src/perf/baseline.json`。

### 批次与文件所有权

```
Batch A（安全 P0 + 窄 P1，4 个 worker 并行，文件不相交）
  A1  S-1 + P2-4   src-tauri/src/git_safe.rs
  A2  S-2          mcp-server/src/library.rs, mcp-server/src/config.rs
  A3  S-3          src/core/sanitize.ts, src/core/sanitize.test.ts
  A4  S-5          src/extensions/market.ts, src/extensions/runtime.ts,
                   src/extensions/extensionsPanel.ts, 对应测试

Batch B（行为变更 + 依赖，需串行）
  B1  S-4          src-tauri/src/hardening.rs, src-tauri/src/main.rs,
                   scripts/check-tauri-scope.mjs
  B2  S-6 第一波   web/server/package.json, web/package-lock.json
  B3  S-6 第二波   @fastify/static + cross-spawn（破坏性，单独验证）
  B4  桌面 katex   package.json, pnpm-lock.yaml（对齐 @milkdown/plugin-math）

Batch C（CI + 性能 + P2）
  C1  S-10         .github/workflows/build.yml, .github/workflows/android-build.yml
  C2  P-1 + P-2    src/perf/bench.test.ts, src/perf/baseline.json, docs/perf/
  C3  S-7          web/server/src/services/ai/providers/*, services/notify/*,
                   web/server/src/utils/safeFetch.ts
  C4  S-8          web/server/src/services/ai/cache.ts, web/server/src/db/database.ts
  C5  S-9          OSserver/server.js, OSserver/server.test.js
  C6  P-4          vite.config.ts
```

**执行纪律**（外审 R1-7）：
- **编辑可并行，验证必须串行**：`cargo test` / `pnpm build` / `vite build` 会互踩构建产物，因此每批的验证在所有编辑完成后**顺序执行**。
- **单批红灯即停即报告**：某批验证失败时，先尝试定位并修复该批内的问题；若涉及跨批设计问题或需要超出授权范围的决策，**停止并向用户报告**，不继续叠加后续批次改动。
- 跨批顺序：A → B → C；B 内 B1→B2→B3→B4；C 内 C1（warn-only）先于 C2/C3/C4/C5/C6。

---

## 四、子任务清单

### Batch A

#### A1 — S-1 + P2-4：Git `core.attributesFile` 中和 + 去除重复命令构造路径
**文件**：`src-tauri/src/git_safe.rs`

- `config_args()` 增加 `"core.attributesFile="`（空值 → 清除指向）。注释说明：git 的 attributes 有四个来源，清空这一项即覆盖"仓库 `.git/config` 指向"与"全局默认路径"两种。
- `collect_git_filter_names` 额外读取仓库 `.git/config` 里 `core.attributesFile` 指向的文件（若在仓库内且可读），把其中的 filter 名并入覆盖列表（双保险；清空已足够，此项防的是未来有人改动清空逻辑）。
- **P2-4**：删除未被调用的 `GitHardening::apply()`（`git_safe.rs:122`），把"命令构造"收敛为唯一入口 `command_for()`；`apply_env` 保留（被 `command_for` 调用）。
- **回归测试**（Rust，`git_safe.rs` 内 `mod tests`）：
  - `config_args_cover_dangerous_keys` 扩展：断言含 `core.attributesFile=`。
  - 新增 `malicious_repo_with_core_attributes_file_is_neutralized`：造含 `core.attributesFile` 的恶意仓库 → 跑 `git diff` → 断言探针文件**未生成**。
  - fail-first 证明：先只加测试不改实现，跑测试必须红（探针生成）。
- **验收（PoC 复跑）**：重跑审计 §2.2 的 git 探针矩阵，`git diff` 行必须由 TRIGGERED 变为 BLOCKED；`git status`/`git log` 保持 BLOCKED。
- **工作量**：S

#### A2 — S-2：MCP 排除目录按规范化路径判定
**文件**：`mcp-server/src/library.rs`（判定逻辑）、`mcp-server/src/config.rs`（若需新增判定入口）

- 在 `resolve_relative` 与 `resolve_write_path` 中，canonicalize 之后计算 `canon.strip_prefix(&self.root)` 得到**规范化相对路径**（`\\` → `/`，小写归一走既有 `normalize_pattern` 语义），用**它**做排除判定；请求路径 `rel` 仅用于错误提示。
- 新增判定入口 `is_excluded_canonical_rel(&self, canon_rel: &str) -> bool`：对规范路径的**每一级父目录**判定（目标本身在排除目录内 → 拒绝；目标在排除目录的子目录内 → 拒绝）。
- canonicalize 失败 → 返回明确错误（"路径无法解析：<原因>"），不 panic、不放行。
- **回归测试**（Rust，`library.rs` 内 `mod tests`）：
  - `排除目录经符号链接不可读`：库内 `notes/link -> ../.git`，`resolve_relative("notes/link/config")` 必须 Err。
  - `排除目录经符号链接不可写`：`resolve_write_path("notes/link/pwned.txt")` 必须 Err。
  - `正常路径仍可读写`：`notes/a.md` 仍 Ok（防过度拦截）。
  - **折叠语义测试（平台无关，本机可执行）**：以 `case_insensitive = true` 调用归一化纯函数，断言 `.GIT` 段命中 `.git`、`Library/Keychains` 的大小写变体被拒 —— 与 S-4 复用同一纯函数。
  - **字面语义测试**：`case_insensitive = false` 时 `.GIT` 不等于 `.git`（反向钉死平台判定方向）。
  - Windows 专属行为（真实 FS 的大小写不敏感）：由 Windows CI job 覆盖（本实施期无法本机验证，已记入残余风险）。
- **验收（PoC 复跑）**：重跑审计的 MCP JSON-RPC 探针，`read_note`/`write_note` 经符号链接必须返回"位于被排除的目录"错误，`.git/pwned.txt` 不得落盘。
- **工作量**：S

#### A3 — S-3：预览消毒禁 `<style>` 元素
**文件**：`src/core/sanitize.ts`、新增/扩展 `src/core/sanitize.test.ts`

- `PREVIEW_SANITIZE_CONFIG.FORBID_TAGS` 增加 `'style'`。
- 影响评估：Mermaid 走独立配置 `MERMAID_SVG_SANITIZE_CONFIG`（`mermaidSanitize.ts:40`），不受影响；KaTeX 输出为元素+类名，不依赖 `<style>` 元素（`markdownItKatex` 走 `previewRenderer`），需跑 1414 用例确认无回归。
- **回归测试**：`src/core/sanitize.test.ts` 覆盖：嵌套 `<div><style>` 被剥离、`<svg><style>` 被剥离、`<style>` 大小写变体（`<STYLE>`）被剥离、`<math><style>` 命名空间混淆变体被剥离、正常 `<p>` 与行内 `style` 属性行为不变。
- fail-first：先加测试 → 红 → 实施 → 绿。
- **工作量**：S

#### A4 — S-5：插件安装强制钉死摘要
**文件**：`src/extensions/market.ts`、`src/extensions/runtime.ts`、`src/extensions/extensionsPanel.ts`、相关测试

- `FALLBACK_INSTALLABLES` 的 `typecho-publisher-flymd` 补 `install.sha256`（取自 `index.json` 同条目的实值 —— 实测 `index.json` 33/33 条都有摘要，直接复用同一值）。
- `extensionsPanel.ts` 市场安装入口：**要求** `it.install.sha256` 存在，否则拒绝并提示"该扩展未提供可校验的摘要，已拒绝安装"。
- 手填 URL 安装入口（`extensionsPanel.ts:1326`）：若无钉死摘要 → 拒绝安装，错误文案明确区分"来源未提供摘要"与"摘要不匹配"。
- `runtime.ts` 安装核心：`expectedSha256` 缺失且 manifest 未声明 `integrity` → 拒绝（当前是 `expectedMain = pinned || declaredMain || null`，null 意味着不校验）。
- **回归测试**：`runtimeInstallSecurity.test.ts` 增：无摘要远程安装被拒；摘要不匹配被拒；兜底条目有摘要。`marketSecurity.test.ts` 增：兜底条目 sha256 存在。
- **工作量**：S

### Batch B

#### B1 — S-4：严格 fs scope 默认翻转 + 敏感目录拦截
**文件**：`src-tauri/src/hardening.rs`、`src-tauri/src/main.rs`、`scripts/check-tauri-scope.mjs`

- `FLAG_STRICT_FS_SCOPE` 默认值 `false` → `true`（`hardening.rs:18` 的语义不变，调用点 `main.rs:4686` 的默认参数改 `true`；`hardening.rs` 里 `flag_enabled` 的调用处默认参数同步）。
  - 注意：`hardening.rs:42` 的 `flag_enabled(name, default)` 由调用方传默认；`main.rs:4686` 传 `false` → 改 `true`。
- 新增 `hardening::is_blocked_library_root_name(name: &str) -> bool` 与 `SENSITIVE_HOME_DIR_NAMES` 常量；`main.rs` 的库根校验在 `is_implausible_library_root` 之后追加：**库根位于 `$HOME` 之下且路径任一段命中敏感清单 → 拒绝**（含 `$HOME/.ssh` 这类一级子目录，以及 `$HOME/.config/foo` 这类更深路径）。
- 拒绝分支写 `write_startup_log`（含路径与原因）。
- `scripts/check-tauri-scope.mjs`：新增断言——`tauri.conf.json` 内联 capability 不得出现 `$TEMP/**` 这类**全递归**临时目录授权（改为 `$TEMP/flymd/**` 需要 Rust 侧相应配合；本轮**只加检查、不改 scope**，避免与运行时写临时文件的需求冲突 → 改为对 `$TEMP/**` 输出 **warning 而非 failure**，并在报告中记录为待跟进）。**决定**：本轮门禁只检查 fs scope 的通配与 http 明文（保持现状），新增 `$TEMP/**` 的 warning 级提示，避免误伤。
- **回归测试**（Rust，`main.rs` 内 `mod tests`）：
  - `严格模式默认拒绝未授权库根`：`grant_fs_scope` 在默认配置下拒绝未登记目录。
  - `显式关闭严格模式时保留旧行为`：`FLYMD_STRICT_FS_SCOPE=0` 时接受。
  - `敏感目录被拒`：`$HOME/.ssh` 被拒。
  - `多段敏感条目被拒`：`$HOME/.local/share/keyrings` 及其子路径被拒（验证多段条目不是死代码）。
  - `macOS 密钥库被拒`：`$HOME/Library/Keychains` 及其子路径被拒（多段条目命中，验证该条目不是死代码）。
  - `敏感路径的祖先目录被拒（命中侧钉死）`：`$HOME/Library` **被拒**、`$HOME/.local` **被拒**、`$HOME/.local/share` **被拒** —— 三条断言分别钉死 (C) 分支的两个多段条目方向，并消除计数歧义。
    - **fail-first 证明要求**：临时移除 (C) 分支（或把 (A)/(C) 的 `starts_with` 两侧对调）后，这三条断言**必须转红** —— 这是防止"方向写反"静默失效的唯一手段（(A) 与 (C) 互为镜像，一字之差即失效）。
  - `名为 Library 的用户目录不被误拒`：`$HOME/Documents/Library/notes` **通过**（防"把 Library/Keychains 拆成两个单段名"的误实现 —— 对以 library 为核心概念的笔记应用，这是合理库根）。
  - `macOS 应用数据根不被误拒`：`$HOME/.local/share/<应用名>` **通过**（(C) 不误伤常见应用数据根）。
  - `大小写变体被拒（折叠语义，平台无关）`：直接以 `case_insensitive = true` 调用归一化纯函数，断言 `.SSH` 命中 `.ssh`、`$HOME/.CONFIG` 被拒、`library/keychains` 命中 `Library/Keychains` —— 该测试**可在 Linux 上执行**，是折叠逻辑的 fail-first 载体（移除折叠即变红）。
  - `大小写变体在字面语义下不被误判`：以 `case_insensitive = false` 调用，断言 `.SSH` **不**等于 `.ssh`（反向钉死"在敏感 FS 平台误禁用折叠"与"在 Linux 误启用折叠"两个方向）。
  - **`普通库根不被误伤`**：位于 `$HOME` 下的普通目录（如 `$HOME/Documents/notes`）**通过**校验 —— 这是"翻转默认不打断所有默认用户"的唯一防线，必须有。
  - `已授权根仍被接受`：把路径放进 `authorized_roots` 后接受。
  - `恢复时复检并剔除敏感根`：预置 roots JSON，分别播种 `$HOME/.ssh` 与 `$HOME/.config` → 恢复后 `authorized_roots` **均不含**这两个根（验证 B2 修复，覆盖 `.ssh` 与 `.config` 两个凭据目录）。
  - `home 本身被拒`：既有行为保持。
- **验收（PoC 复跑）**：
  - 重跑审计 §2.2 的 fs scope 探针 → `grant_fs_scope('$HOME/.ssh')` 必须失败；
  - **新增"陈旧配置"PoC**：预置含 `$HOME/.ssh` 的 roots JSON → 启动后该根不在授权集合内（此路径不走新授权流程，必须单独验收）。
- **git 子进程环境**：确认 `GIT_ATTRIBUTES_FILE` 不在 git 命令的 env 中（与既有 `DANGEROUS_ENV_VARS` 清洗一致；该变量同样能指向外部 attributes 文件）。
- **工作量**：M

#### B2 — S-6 第一波：web 依赖非破坏性升级
**文件**：`web/server/package.json`、`web/package-lock.json`

升级目标（npm 上可用版本已核实）：`zod` → ≥4.6.7、`fastify` → ≥5.12.8、`find-my-way` → ≥9.10.2、`fast-uri` → ≥4.2.4、`vue` → ≥3.5.47、`nanoid`/`postcss`/`form-data` → 修复版。
- 用 `npm install <pkg>@<version>` 精确升级（会更新 lockfile），**不**用 `audit fix --force`。
- 验证：`cd web/server && npm run check && npm test`（214 用例）+ `cd web && npm run build`。
- 审计复跑：`cd web && npm audit --omit=dev` 记录剩余项。

#### B3 — S-6 第二波：破坏性升级（单独 commit，单独验证）
- `@fastify/static` → 11.x（破坏性）：先确认与 fastify 5 的兼容性；验证 SPA fallback 与 404 语义（`web/server` 用例 + 手工起服务 curl 首页/404）。
- `cross-spawn` → 8.x：确认 `glob` 上游兼容。
- 若任一升级导致行为回归且无法在本轮修复 → **保留原版本并在计划中记录残余理由**（不强行升级）。

#### B4 — 桌面端 katex 重复消除
**文件**：`package.json`、`pnpm-lock.yaml`

- `@milkdown/plugin-math` 7.5.9 → 对齐 7.22.x（与其它 milkdown 包同版本），消除其带来的 katex 0.16.47。
- 验证：`pnpm install` → `pnpm typecheck` → `pnpm test`（1414）→ `pnpm build` → `pnpm audit --prod`。
- 风险：plugin-math 7.22 的 API 变化可能影响 `src/wysiwyg/v2/plugins/mermaid.ts` 与数学块重解析逻辑；若失败则回退并记录。

### Batch C

#### C1 — S-10：CI 门禁补齐（依赖审计先 warn-only）
**文件**：`.github/workflows/build.yml`、`.github/workflows/android-build.yml`

`build.yml` 的 `check` job 增加：
- `cargo test --manifest-path src-tauri/Cargo.toml`（当前只有 cargo check）
- `cd web/server && npm ci && npm run check && npm test`
- `cd OSserver && npm ci && npm test`
- `pnpm audit --prod`（**warn-only**：`continue-on-error: true` + 注释说明，待 S-6 完成后转 fail-closed）
- `cd web && npm audit --omit=dev`（同上 warn-only）

Actions 钉 SHA（版本号保留在注释里便于维护）：
| Action | 原 | 钉定 SHA |
|---|---|---|
| actions/checkout | v4 | `11d5960a326750d5838078e36cf38b85af677262` |
| pnpm/action-setup | v4 | `f40ffcd9367d9f12939873eb1018b921a783ffaa` |
| actions/setup-node | v4 | `49933ea5288caeca8642d1e84afbd3f7d6820020` |
| dtolnay/rust-toolchain | stable | `39008827e6b4319a349e9a42dfc90579dd25f1ca` |
| actions/upload-artifact | v4 | `ea165f8d65b6e75b540449e92b4886f43607fa02` |
| actions/download-artifact | v4 | `d3f86a106a0bac45b974a628896c90dbdf5c8093` |
| softprops/action-gh-release | v1 | `26994186c0ac3ef5cae75ac16aa32e8153525f77` |
| actions/setup-java | v4 | `cf277c60eb25467037889841efdb72551f06f6c3` |
| actions-rust-lang/setup-rust-toolchain | v1 | `166cdcfd11aee3cb47222f9ddb555ce30ddb9659` |
| android-actions/setup-android | v3 | `9fc6c4e9069bf8d3d10b2204b1fb8f6ef7065407` |

Android 工作流修复：
- 发布条件 `startsWith(github.ref, 'refs/tags/')` 与 `workflow_dispatch` 冲突 → 改为 `workflow_dispatch` + 显式输入 `publish_release`（布尔），或用 `github.event_name == 'workflow_dispatch' && inputs.build_type == 'release'` 时创建 **draft** release（不依赖 tag ref）。
- 权限：工作流级 `contents: read` → 发布 job 单独提权到 `contents: write`（与 `build.yml` 的 `create-release` 一致）。
- `pnpm install -g @tauri-apps/cli` → 钉到与仓库一致的 `@tauri-apps/cli@^2.11.2`（与根 `package.json` devDependencies 对齐），避免全局未钉版。
- 新增 `windows-2022` job（2.5）。

#### C2 — P-1 + P-2：性能阈值化与 GUI 基准协议
**文件**：`src/perf/bench.test.ts`、新增 `src/perf/baseline.json`、新增 `docs/perf/benchmark-protocol.md`

- `src/perf/baseline.json` 写入本轮实测基线（markdownBlockModel 288.3ms、preprocess 31.6ms、virtualPreview 41.5ms、quickSearch 1.5ms）——**基线先行入库**，断言不依赖实施机与 CI 机的绝对性能差异。
- `bench.test.ts` 断言改为 `expect(ms).toBeLessThan(baseline * 3)`（**倍数固定为 3×**，宽松阈值），基线从 JSON 读入，失败消息打印实测值与阈值。
- CI 初始策略：**首轮 non-blocking**（阈值告警不阻断合并），待基线在 CI 机器上采集一轮后再转 fail-closed；本地 vitest 仍为硬断言（保证 fail-first 证明有效）。
- 保留现有"结构改动确实生效"断言。
- `docs/perf/benchmark-protocol.md`：指标定义、场景集、环境要求、采样方式、基线文件格式、对比流程（复用审计 §6.3 的内容并补齐可执行细节）。
- **工作量**：S

#### C3 — S-7：AI/通知出站统一走 safeFetch
**文件**：`web/server/src/services/ai/providers/{generic-openai,anthropic}.ts`、`web/server/src/services/notify/{wecom,feishu,dingtalk,telegram}.ts`、`web/server/src/utils/safeFetch.ts`

- `generic-openai.ts` / `anthropic.ts`：把原生 `fetch` 换成 `safeFetch`（`allowPrivate: false`，与 RAG embedding 一致）。
- `openai.ts` 使用 openai SDK，无法直接换 `safeFetch` → **本轮只对 SDK 的 `baseURL` 做请求前复验**（`validateBaseUrlWithDns`）并在 README 记录该差异（SDK 内部仍走原生 fetch，redirect 由 SDK 控制）。**残余风险显式记录**。
- notify 四渠道：`validateOutboundUrl` 保留为第一道（字符串层），再叠加 `safeFetch` 的 DNS 校验 + IP 锁定 + 逐跳复验；`allowPrivate: true`（内网 webhook 是常见用法），但 `safeFetch` 对硬拒网段（169.254/0.0.0.0/100.64/192.0.0/198.18）仍然拒绝。
- **回归测试**：新增 `web/server/src/utils/safeFetchNotify.test.ts` —— 302 到元数据地址被拒；域名解析到 127.0.0.1 被拒；正常公网 URL 可达（用本地 server + allowPrivate）。

#### C4 — S-8：AI 缓存键完整化 + 用量日志保留
**文件**：`web/server/src/services/ai/cache.ts`、`web/server/src/db/database.ts`

- `makeCacheKey` 补 `max_tokens` / `stop` / `n` / `user`（影响输出的参数）。
- `database.ts` 新增 `pruneApiCallLogs(maxRows, maxAgeSeconds)`；写入路径每 200 次触发一次修剪；`app.ts` 定时器加每日清理。
- 保留 `aiUsageSummary` 现有语义。
- **回归测试**：不同 `max_tokens` 不共享缓存条目；修剪后行数下降。

#### C5 — S-9：OSserver 口令 KDF + 广播背压
**文件**：`OSserver/server.js`、`OSserver/server.test.js`

- `hashPassword` 改 scrypt（参数见 2.2），格式 `scrypt$<saltB64>$<hashB64>`；`verifyPassword` 按前缀分派，兼容旧 `sha256$` 格式（存量房间仍在内存中）。
- 房间状态新增 `salt`（16 字节随机）。
- `broadcastToRoom`：发送前检查 `client.bufferedAmount > 4MB` → `close(1013, 'slow consumer')` 并计数 + 日志。
- **回归测试**（`node --test`）：同口令不同房间哈希不同；旧格式仍可验证；慢消费者被断开。

#### C6 — P-4：Vite 8 配置迁移
**文件**：`vite.config.ts`

- `esbuild: { drop: [...], legalComments: 'external' }` → 迁移到 Vite 8 的 `oxc` 选项命名空间（`vite@8.2.2` 的 `OxcOptions` 继承 rolldown `TransformOptions`）。实测当前配置**部分未生效**（第三方 chunk 仍留 30 处 console、`legalComments: 'external'` 未产出 `*.LICENSE.txt`）。
- 迁移后重新实测并记录：应用自有 console 是否剥离、第三方 console 保留数、是否产出 LICENSE 文件。若 `oxc` 不支持 `drop`，则在注释中明确"第三方库 console 有意保留"，并把 `drop` 限定为应用代码可验证的范围。

---

## 五、验收矩阵

| 编号 | 验收方式 | 通过判据 |
|---|---|---|
| S-1 | 重跑审计 git 探针矩阵 | `git diff` 行 TRIGGERED → BLOCKED |
| S-2 | 重跑审计 MCP JSON-RPC 探针 | 符号链接读写均被拒；`.git/pwned.txt` 不存在 |
| S-4 | 重跑 fs scope 探针 | `grant_fs_scope($HOME/.ssh)` 失败 |
| S-3 | vitest | 新增 sanitize 用例全绿 |
| S-5 | vitest | 新增安装安全用例全绿 |
| S-6 | npm audit + 测试 | 第一波后 high 显著下降；第二波后记录残余 |
| S-10 | CI 定义审阅 + 本地跑等价命令 | 六个测试/审计步骤存在于工作流；本地等价命令全绿 |
| P-1 | vitest | 断言为倍数阈值；人为劣化后测试变红（fail-first 证明） |
| P-2 | 文档审阅 | 协议文档含指标/场景/环境/采样/对比五要素 |
| S-7 | vitest | 新增 safeFetch notify 用例全绿 |
| S-8 | vitest | 缓存键与日志修剪用例全绿 |
| S-9 | node --test | 新增 KDF 与背压用例全绿 |
| P-4 | 构建实测 | 记录 console 剥离与 LICENSE 产出实况 |
| 全局 | 全量测试 | 1854 + 新增用例全绿 |
| 全局 | `pnpm audit --prod` | 桌面端可达性高的公告归零 |
| 全局 | `git status` | 每批一个 commit，无 push |

**安全测试的 fail-first 证明**（外审 R1-4）：每条安全回归测试实施时，先只写测试跑一次确认红（记录输出），再实施修复跑绿。证明记录写入本文件「实施记录」小节。

---

## 六、风险与回滚

### 6.1 本实施期无法本机验证的残余（no-push 约束的固有产物）

以下项在本实施期内**只能静态验证**（YAML/配置审查 + 本地等价命令），无法真实运行 CI；如实记录，不静默依赖：

| 项 | 残余 | 兜底 |
|---|---|---|
| 新增的 Windows CI job（`windows-2022`） | 本实施期内 CI 不运行，Windows 上的真实行为（路径大小写、`core.attributesFile` 语义、keyring 后端）未验证 | 用户 push 后首次运行；本机以纯函数级测试覆盖可测部分 |
| Actions 钉 SHA 后的真实拉取 | 未在 CI 中验证过这些 SHA 可用 | SHA 取自各仓库 tag 的实际 commit，可用 `git ls-remote` 复核 |
| Android 发布条件与权限修复 | 未真实触发 Release 创建 | 条件与权限按 `build.yml` 的既有可用写法对齐 |
| 真实 macOS/Windows 上的大小写折叠启用 | 仅纯函数级 `fold=true` 测试覆盖 | Windows CI job |
| GUI 性能基线（P-2） | 无 GUI 环境，未采集 | 协议文档已定义，基线采集留给具备显示环境的机器 |

### 6.2 常规风险表

| 风险 | 影响 | 缓解 | 回滚 |
|---|---|---|---|
| S-4 默认翻转影响存量用户 | 升级后无法用旧库根 | `restore_authorized_root` 已存在 → 升级无需重选；`FLYMD_STRICT_FS_SCOPE=0` 显式回退 | 该批单独 commit，`git revert` |
| S-6 破坏性升级 | web 服务行为变化 | 分波；每波独立 commit + 214 用例 + 手工 curl | revert 对应波次 commit |
| S-6 第二波无法修复 | 依赖残余风险 | 保留原版 + 记录理由 | revert B3 |
| B4 milkdown 对齐 | 数学块渲染回归 | 1414 用例 + 构建 + 人工核对 | revert B4 |
| S-2 过度拦截 | 合法路径被拒 | 三条用例（拒绝/拒绝/放行）同时存在 | revert A2 |
| A3 剥离 `<style>` | 预览样式丢失 | 1414 用例 + 人工核对 KaTeX/Mermaid | revert A3 |
| C3 SDK 无法换 safeFetch | openai provider 残余 | 显式记录残余 + 请求前复验 | revert C3 |
| 批量改动无隔离 | 回归难归因 | 每批独立 commit + 批内验证串行 | `git revert <batch>` |

**回滚方式**：每批一个 commit，commit message 首行 `fix(<scope>): <主题> [batch <X>/<Y>]`，末行给出 `Revert: git revert <sha>`。不使用 `git reset --hard`（会丢失其它批的工作区改动）。

---

## 七、实施纪律

1. **编辑并行、验证串行**：同一批内不同 worker 的文件所有权不相交；所有 cargo/vite/npm 构建测试在编辑完成后顺序执行。
2. **单批红灯即停**：某批验证失败 → 先在本批内定位修复；涉及跨批设计或超授权决策 → 停止并报告，不继续叠加。
3. **不 push、不开 PR、不推远端**：仅本地 commit 作为检查点。
4. **不新增运行时依赖**：`crypto.scrypt` 用 Node 内建；KDF 选型不引第三方包。
5. **Windows 行为用单元级断言覆盖**，并由新增的 windows CI job 做真机验证；本机（Linux）无法验证的部分在文档中标注。
6. **行为变更同步文档**：strict scope 翻转、摘要必填安装、`<style>` 剥离写入 `docs/Task` 与 README 相关章节 —— 本轮统一在**收官批次（Batch D）**产出 `docs/Task/Archive` 说明 + `README.md`「行为变更」小节（changelog 段），明确三项行为变更与用户影响。
7. **收官复跑（Batch D）**：重跑审计报告中的**全部探针**（git filter 矩阵、MCP 符号链接、fs scope、DOMPurify `<style>`、依赖审计、全量测试），产出「发现 → 修复 → 复跑结果」闭环对照表，写入 `docs/Analysis/ARCHITECTURE_SECURITY_PERFORMANCE_AUDIT_2026-12.md` 的附录（只追加，不改原结论）。
8. **安全常量变更纪律**：敏感目录清单等安全常量此后任何增删都必须在本文档「实施记录」中附**理由与对应测试**，杜绝无声缩减（外审在 R3→R4 之间抓到过 `.config` 被静默删除，本条为防复发而设）。

---

## 八、External Review Opinion

- **R1/10（需求轮）**: NEEDS_CHANGES —— 缺回滚/检查点机制、顺序与文件所有权耦合未声明、关键参数未落纸、验收质量不均、不可验证实施点、无停止规则、遗漏廉价高价值项。**已逐条处置**：检查点机制（§一/§二，用户已授权本地 commit）、顺序依赖声明（§三）、参数落纸（§二）、验收矩阵（§五）、Windows 盲区与残余风险（§2.4/§2.5）、停止规则（§七）、遗漏项（拒绝路径日志、用户可见文档、收官审计复跑、S-3 命名空间变体用例）。
- **R2/10**: NEEDS_CHANGES —— S-4 匹配语义与归一化未闭合。**已处置**（三支析取 + 显式参数纯函数 + 逐条命名测试）。
- **R3/10**: NEEDS_CHANGES —— `Library/Keychains` 被放进单段名单（死代码）。**已处置**（移入多段清单 + 两个命名测试）。
- **R4/10**: NEEDS_CHANGES —— `.config` 条目被无声删除。**已处置**（补回 + 双种子 restore 测试 + 安全常量变更纪律条款）。
- **R5/10**: NEEDS_CHANGES —— (C) 分支无命中侧钉死测试。**已处置**（三条排他性命中断言 + fail-first 要求）。
- **R6/10**: NEEDS_CHANGES —— 折叠分支在本机是编译期死分支。**已处置**（抽为显式参数纯函数 + Linux 可执行的 fold=true 测试）。
- **R7/10**: **APPROVED** —— 附带两项强制修正（TS 平台表达式不得写成 `|| 'darwin'` 永真式；字面语义测试须保持路径级），均已写入计划并落地。
- R7 两项修正的落地：`hardening.rs` 与 `config.rs` 的 `CASE_INSENSITIVE_FS` 均为两次显式比较 / `['win32','darwin'].includes(process.platform)`，无永真表达式；字面语义测试在路径级行使。

---

## 九、实施记录

### Batch A（已完成，检查点 `409b2c3`）

**A1 — S-1 git `core.attributesFile` 中和 + P2-4 去除重复命令路径**
- 改动：`src-tauri/src/git_safe.rs`（`config_args` 增 `core.attributesFile=`；`collect_git_filter_names` 增该来源；`DANGEROUS_ENV_VARS` 增 `GIT_ATTRIBUTES_FILE`；删除未被调用的 `GitHardening::apply()`，命令构造收敛为 `command_for()`）。
- 新增 4 条 Rust 测试（`config_args_cover_dangerous_keys` 扩展 + 3 条新用例）。
- fail-first：3 条变红，探针文件被创建（漏洞在测试中真实复现）。
- 验证：src-tauri 89+15 全绿；`cargo build` warning 由 2 个降为 1 个（消除了 `apply` 的 dead_code）。
- **PoC 复跑**：`git diff` 行由 TRIGGERED → **BLOCKED**；未加固对照仍 TRIGGERED（区分力成立）。
- 残余：本机 git 2.56.1 不识别 `GIT_ATTRIBUTES_FILE`（加入属纵深防御）；`.gitattributes` 收集仍有 200 文件/16 层上限。

**A2 — S-2 MCP 排除目录按规范化路径判定**
- 改动：`mcp-server/src/config.rs`（新增 `CASE_INSENSITIVE_FS` 常量、纯函数 `normalize_segments(raw, case_insensitive)`、`is_excluded_canonical_rel()`）、`mcp-server/src/library.rs`（`resolve_relative`/`resolve_write_path` 改用 canonical 相对路径判定；canonicalize 失败即拒绝；额外拦截悬空符号链接）。
- 新增 6 条 Rust 测试。
- fail-first：2 条变红（符号链接读写绕过复现）。
- 验证：mcp-server 47+73 全绿；`cargo check src-tauri` 通过（共享 crate 兼容）。
- **PoC 复跑**：`read_note`/`write_note` 经符号链接均被拒（错误信息附规范化路径）；`.git/pwned.txt` **未落盘**；正常文件仍可读。

**A3 — S-3 预览消毒禁 `<style>` 元素**
- 改动：`src/core/sanitize.ts`（`PREVIEW_SANITIZE_CONFIG.FORBID_TAGS` 增 `'style'`）、`src/core/sanitize.test.ts`（+11 条用例）。
- fail-first：7 条变红（含 `<div><style>`、SVG 内 `<style>`、大小写变体）。
- 验证：全量 1425 → 后续 1438 绿。Mermaid 独立配置不受影响。

**A4 — S-5 插件安装强制钉死摘要**
- 改动：`src/extensions/market.ts`（兜底条目补 `sha256`）、`runtime.ts`（远端安装无任何锚时拒绝；新增 `parseManualInstallInput`）、`extensionsPanel.ts`（市场安装要求摘要；手填远端 URL 需 `#sha256=` 片段，本地安装豁免）。
- 新增 `src/extensions/installDigestRequired.test.ts` 等 24 条用例。
- fail-first：3 条变红。
- 验证：全量 1438 绿；typecheck + build 通过。

**B2 — S-6 第一波（Web 依赖）**
- `web/server/package.json`：`fastify ^5.6.1 → ^5.12.8`、`zod ^4.1.11 → ^4.6.7`；lockfile 内 31 处 semver 内升级。
- **生产依赖公告 15 条 → 3 条**（critical 清零）。剩余 3 条绑定 `@fastify/static@8` 的破坏性升级。
- 验证：web/server 214 用例 + 客户端构建全绿。

**B4 — 桌面端 katex 重复依赖消除（计划前提修正）**
- **计划前提错误**：`@milkdown/plugin-math` 上游**止于 7.5.9**（2024-12，独立发版、已 deprecated），不存在 `^7.22.1`。
- 改用 `pnpm.overrides` 统一 katex 到 0.18.5 —— 比原方案更强：同时消除 plugin-math、remark-math、mermaid 三条路径的 0.16.47。
- 漏洞有效性实测：0.16.47 在 `Object.prototype.trust` 被污染时**生成可利用的 `<a>`**；0.18.5 不生成。
- `pnpm audit --prod`：2 条 → **1 条**（仅剩 `source-map-js`，实测运行时代码未进产物）。
- 残余：mermaid 11.17.2 自带的 katex 0.16.47 预构建副本仍在（仅 esm fallback 路径使用；需升 mermaid 12.x 才能根治，超出范围）。

**A 批整体验证（串行执行）**
| 套件 | 结果 |
|---|---|
| mcp-server | 47 + 73 全绿 |
| src-tauri | 89 + 15 全绿 |
| 前端（typecheck + vitest） | 126 文件 / 1438 用例全绿 |
| web/server（check + vitest） | 20 文件 / 214 用例全绿 |
| OSserver（node --test） | 11 用例全绿 |
| `pnpm build` | 通过（入口闭包 0.64MB，能力面门禁 OK） |
| `cd web && npm run build` | 通过 |
合计 **1887 个用例全绿**（基线 1854 + 新增 33）。

**检查点**：`409b2c3 fix(security): 修复 git filter 旁路、MCP 排除绕过、预览 style 注入与插件摘要缺口 [batch A/4]`（本地提交，**未 push**）。



### Batch B1 — S-4 严格 fs scope（检查点 `6f34dfc`）
- `hardening.rs`：敏感目录清单（单段 9 项 + 多段 2 项）、纯函数 `normalize_segments(raw, case_insensitive)`、三支析取判定 `is_sensitive_home_path_with()`、组件级 `relative_path_under()`、`CASE_INSENSITIVE_FS` 常量。
- `main.rs`：`STRICT_FS_SCOPE_DEFAULT = true`；两命令入口改走纯函数判定链；拒绝写 `write_startup_log`；`restore_authorized_root` 恢复时逐条复检，敏感根丢弃并记日志。
- `scripts/check-tauri-scope.mjs`：新增 `$TEMP/**` 的 warning 级提示（不新增 failure 断言）。
- fail-first **8 条变红**；修复后 src-tauri 106+15 全绿。
- **PoC 复跑**：5 个敏感目录全拒、3 个祖先目录全拒、3 个正常库根不误伤。

### Batch C1 — S-10 CI 门禁（检查点 `6f34dfc`）
- `build.yml`：新增 src-tauri / web/server / OSserver 三个测试步骤 + 三个 warn-only 审计步骤 + `windows-test` job；22 处 uses 钉 SHA。
- `android-build.yml`：发布条件不再依赖 `refs/tags/`；发布 job 提权 `contents: write`；移除全局未钉版 `@tauri-apps/cli`；10 处 uses 钉 SHA。
- YAML 解析校验通过（4 个 job）。

### Batch C2 — P-1/P-2 性能阈值化（检查点 `6f34dfc`）
- `src/perf/baseline.json` 新建；`src/perf/bench.test.ts` 四处断言改为基线×3；统计量改 best-of-N + 超标复测。
- `docs/perf/benchmark-protocol.md` 新建。
- fail-first：劣化 fixtures 后**四条门禁全红**（超阈值 1.2×～9.4×），恢复后全绿。

### Batch C3/C4 — S-7/S-8 Web 出站与缓存（检查点 `2770795`）
- provider（generic/anthropic）改走 `safeFetch`（IP 锁定 + 逐跳复验）+ 新增 `stream` 保持 SSE 渐进；`openai.ts` 改为调用前 `validateBaseUrlWithDns` 复验（残余已注释）。
- notify 四渠道叠加 `safeFetch`（`allowPrivate=true`，硬拒网段仍拒）。
- 缓存键补 `max_tokens|stop|n|user`（类型前缀避免 string/array 撞键）。
- `pruneApiCallLogs(maxRows, maxAgeSeconds)`：30 天 + 10 万行，写入每 200 次触发 + 每日定时器。
- **顺带修两个既有 bug**：`safeFetch` 的 `lookup all:true` 返回单对象（Node 要求数组，真实域名必崩）、204 空响应 `new Response(body)` 抛错。
- 246 用例全绿（214+32）。

### Batch C5 — S-9 协作服务 KDF 与背压（检查点 `2770795`）
- 口令哈希改 scrypt（N=16384/r=8/p=1/keylen=64/16 字节随机盐），格式 `scrypt$<salt>$<hash>`；`verifyPassword` 按前缀分派兼容旧 sha256；并发信号量与 web/server 对齐。
- 广播背压：`bufferedAmount > 4MB` 以 close code **1013** 断开（不静默丢弃），计入 `slowConsumerDisconnects` 并写日志。
- **修复引入的回归**：异步 KDF 破坏房间创建原子性 → 并发加入同一新房间各自建状态互相覆盖；已用同名房间互斥锁修复，并处理 KDF 期间连接断开的幽灵客户端。
- 16 用例全绿（11+5）。

### 收官全量验证（1941 用例全绿）
| 套件 | 结果 |
|---|---|
| 前端（typecheck + vitest） | 126 文件 / 1438 用例 |
| web/server（check + vitest） | 24 文件 / 246 用例 |
| src-tauri（cargo test） | 121 用例 |
| mcp-server（cargo test） | 120 用例 |
| OSserver（node --test） | 16 用例 |
| 构建 | `pnpm build` + `cd web && npm run build` 均通过；两个门禁脚本 OK |

### 三个 P0 的 PoC 复跑结论
| P0 | 复跑前 | 复跑后 |
|---|---|---|
| S-1 git filter 旁路 | TRIGGERED（探针生成） | **BLOCKED**（未加固对照仍 TRIGGERED） |
| S-2 MCP 符号链接绕过 | 读到 `.git/config` 内容、`.git/pwned.txt` 落盘 | **均被拒**，错误含规范化路径，**未落盘** |
| S-3 严格 fs scope | 渲染层可自选 `$HOME/.ssh` 并获递归授权 | **5 敏感目录 + 3 祖先全拒**，3 正常库根不误伤 |

### 计划前提修正记录（3 项）
| 项 | 原计划 | 实际 | 处置 |
|---|---|---|---|
| katex 对齐 | plugin-math → `^7.22.1` | 上游止于 7.5.9（已 deprecated） | 改 `pnpm.overrides` 统一到 katex 0.18.5（消除三条路径的 0.16.47，强于原方案） |
| 性能统计量 | 中位数 | 并行争用下随机变红 | 改 best-of-N + 超标复测；区分力已用最终代码验证 |
| `npm ci` 范围 | 各自有 lockfile | `web/` 是 workspaces 根 | 命令仍可用，已在 workflow 注释记录 |

### 未完成 / 延期的项（有意保留，已在审计报告附录记录残余）
插件市场索引签名（PKI）、插件进程级隔离、`@fastify/static@8`→11.x 破坏性升级（剩 3 条 high）、`source-map-js` 1.2.1、`openai.ts` SDK 重定向逐跳复验、MCP 与 openai provider 的 TOCTOU、Windows/macOS 折叠分支真机验证、GUI 性能基线数据采集、main.ts 拆分与 any 清理、新 lint/coverage 工具链。
