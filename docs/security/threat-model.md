# 威胁模型（2026-12 安全整改）

**Status**: ✅ 生效（配套实现见 `docs/Task/Archive/2026-12/2026-12-05-security-performance-hardening.md`）

本文定义 flymd 的对抗面与各道防线的归属。**每条加固项必须声明它针对哪个对手**——
没有对手的安全改动无法判断优先级，也无法在后续重构中判断是否被意外移除。

---

## 一、对手模型

| ID | 对手 | 能力 | 入口 | 本轮对策 |
|---|---|---|---|---|
| **T1** | 插件源被投毒 | 同时控制插件的 `manifest.json` 与 `main.js`（同源同次下载） | 扩展市场安装 / 自动更新 | 更新必须带**市场钉死的摘要**，缺失即拒绝；激活期复验落盘字节；索引 33 条全部钉摘要 |
| **T2** | 恶意共享库 | 在库目录里放 `.git/config`、`.gitattributes`、`.flymd/ai-scope.json`、符号链接 | 用户打开外来文件夹作为库 | git 加固（`-c` 覆盖 + 空 config + filter 四键中和 + plumbing 暂存）；库级配置无权解禁技术目录；旁路文件用 `O_EXCL` |
| **T3** | 恶意第三方插件 | 与宿主同 realm，可直接调 `window.__TAURI_INTERNALS__.invoke` 绕过 JS 命令名单 | 插件安装后 | 删除原语可信根改由服务端维护；PicList/S3/图床的目标校验；`force_remove_path` 入 denylist |
| **T4** | 渲染层被内容攻破 | 构造 HTML / SVG / 超长输入 / 恶意 CSS | 打开恶意 `.md`、粘贴外部 HTML | 预览消毒 fail-closed；Mermaid SVG 三点收敛 + CSS 清洗层；粘贴路径改用项目消毒配置；markdown-it 升到修复版本 |
| **T5** | 恶意协作客户端 / 服务端用户 | 连 WebSocket、爆破口令、抢房间名、放大广播 | OSserver | XFF 需显式信任；限流键改「真实 IP + room」+ 房间级计数；房间内容 TTL 回收但口令哈希保留 24h；字段长度截断；房间级 update 预算；未认证连接上限 |
| **T6** | 本地恶意软件 / 共享主机其他用户 | 读 DB、读 `/tmp`、读钥匙串 | 主机 | 上游凭据加密落库（主密钥来自环境变量，缺失即拒绝启动）；Office 缓存迁出共享 tmp；`is_internal_app_path` 不再把整个 `temp_dir()` 当内部路径 |

---

## 二、防线归属

### 第一层：内容消毒（防 T4）

| 防线 | 位置 | 说明 |
|---|---|---|
| 预览消毒 | `src/core/sanitize.ts` | `PREVIEW_SANITIZE_CONFIG`；生产环境**硬编码开启**（localStorage 逃生开关仅 DEV 生效）；消毒器异常 → fail-closed |
| Mermaid SVG | `src/core/mermaidSanitize.ts` | 三处插入点收敛到 `buildSanitizedMermaidSvg`；禁 `foreignObject`/`script`/`image`/`use`；**CSS 清洗层**剔除 `url()`/`@import`/定位属性（行内 style 走属性白名单） |
| 粘贴 | `src/main.ts`、`src/wysiwyg/v2/index.ts` | 使用项目消毒配置而非 DOMPurify 默认（默认放行 `style` 与 `form`） |
| 链接协议 | `src/main.ts` | `javascript:`/`data:`/`file:` 被拦截；外链白名单仅 http/https/mailto/tel |

### 第二层：能力面收敛（防 T3/T4）

| 防线 | 位置 | 说明 |
|---|---|---|
| 静态 scope | `src-tauri/tauri.conf.json` | `fs:allow-*` 的 `"**"` 与递归 home/document/download 授权**全部移除**；库根改由原生对话框 + 运行时 `allow_directory` 授予 |
| asset 协议 | 同上 | 去掉 `"**"` 与 `"$HOME/**"` |
| HTTP | 同上 | `http:default` 只留 `https://*:*` |
| 门禁 | `scripts/check-tauri-scope.mjs` | 扫描 `tauri.conf.json` 内联 capability **与** `src-tauri/capabilities/*.json`；接入 `pnpm build` |
| 命令边界 | `src/extensions/pluginHost.ts` | denylist / public API 互斥且并集等于真实命令集；**名单是防误用护栏，不是安全边界**（插件同 realm） |

> **门禁的设计取舍**：门禁拦截「全盘通配」（`"**"`、`/**`、`$HOME/**`）与明文 http，但**放行** `$APPDATA/**` 这类应用私有目录的递归授权——那是收敛后的正当授权，改成 allowlist 会误伤。判定逻辑见脚本内的 `WILDCARD_PATTERNS` / `ASSET_WILDCARD_PATTERNS`。

### 第三层：执行外部命令（防 T2）

| 防线 | 位置 | 说明 |
|---|---|---|
| git 加固 | `src-tauri/src/git_safe.rs` | `-c core.fsmonitor=false` / `core.hooksPath=<空目录>` / `diff.external=`；`GIT_CONFIG_GLOBAL`/`SYSTEM` 指向空文件、`NOSYSTEM=1`；清理 `GIT_DIR`/`GIT_SSH_COMMAND` 等危险环境变量；**filter 四键中和**（`clean`/`smudge`/`process`/`required`）；暂存改 plumbing（`hash-object --no-filters` + `update-index --cacheinfo`）；产 patch 的命令统一 `--no-ext-diff --no-textconv` |
| 安装器 | `src-tauri/src/main.rs` | 扩展名白名单 + Downloads/temp 包含检查 + spawn 前重算 SHA-256 + 路径经环境变量传入 |
| Office 转换 | 同上 | 库范围校验 + 缓存迁到 `cache_dir()`（0700）+ 数量/体积上限 |

> **实测结论（务必保留此认知）**：`--no-ext-diff` **拦不住** clean filter——`git status` / `git diff` 都会执行 `.git/config` 里 `filter.<name>.clean` 定义的命令。而 `filter.<name>.process`（git-lfs 的长驻 filter 协议）**优先级高于** clean/smudge，只中和 clean/smudge 时它仍然生效。两条都有实测探针证明（`git_safe.rs` 的基线对照测试）。

### 第四层：路径与凭据（防 T2/T3/T6）

| 防线 | 位置 | 说明 |
|---|---|---|
| 库范围校验 | `src-tauri/src/main.rs` | `ensure_path_in_library_scope`：canonicalize（阻断符号链接逃逸）+ 组件级 `starts_with`；支持"目标不存在"（规范化父目录 + 拼回文件名） |
| 删除可信根 | 同上 | `library_root ∪ open_files` 由服务端维护；调用方 `root` 降级为**收窄**约束；文件根仅当完全相等才成立；会话级不落盘 |
| 原生选库 | `src/core/libraryScope.ts` + Rust `pick_library_root` | 库根由**系统对话框**选定，渲染层无法伪造 |
| 凭据 | `web/server/src/utils/crypto.ts` | `enc:v1:` 前缀 + AES-GCM；主密钥只从 `FLYMD_MASTER_KEY` 读，**缺失即拒绝启动**；解密失败抛错不回退明文 |
| 系统钥匙串 | `src/core/secureStore.ts` | 桌面端凭据走 keyring，不明文落盘 |

### 第五层：供应链信任锚（防 T1）

| 防线 | 位置 | 说明 |
|---|---|---|
| 钉死摘要 | `src/extensions/runtime.ts` | 安装/更新主文件按**原始字节**求 SHA-256，比对市场钉死值 |
| 更新强制 | 同上 | 取不到钉死摘要 → **拒绝更新**，不回退到 manifest 自声明 |
| 激活复验 | `src/extensions/pluginHost.ts` | 读盘后复算并比对 `mainSha256`，不符拒绝激活 |
| 先装后切 | `src/extensions/runtime.ts` | 装到 `.staging-<id>` → 校验通过 → 切换；失败保留旧版本 |
| 路径净化 | `src/extensions/pluginPath.ts` | id 白名单 + 拒绝 `..`/分隔符/绝对路径；`safePluginDir` 复验历史记录 |

> **本层无法闭合的缺口**：市场索引本身**尚未签名**，而其默认源是**可变分支**（`raw.githubusercontent.com/.../main/index.json`）。能替换该分支内容的人就能改掉所有摘要并同时投放恶意 `main.js`。PKI 方案见 `update-signing-assessment.md`。

### 第六层：服务端（防 T5/T6）

| 防线 | 位置 | 说明 |
|---|---|---|
| 会话类型 | `web/server/src/db/` | `sessions.kind` 区分 access/refresh；refresh 轮换 + 重用检测（撤销整个 family）；logout 吊销全部 refresh |
| 限流与并发 | `web/server/src/http/routes/rag.ts` | per-user 限流 + 全局并发信号量（8）+ 请求体/输入长度上限 |
| SSRF | `web/server/src/services/rag/ssrf.ts` + `utils/safeFetch.ts` | DNS 解析后逐 IP 校验 + **IP 锁定**（消除 rebinding TOCTOU）+ 逐跳重校验 + `redirect: 'manual'` |
| 口令 | `web/server/src/utils/crypto.ts` | 异步 scrypt（N=16384）+ 并发信号量；用户不存在时也跑 dummy hash（消除时序侧信道） |
| 通知出站 | `web/server/src/services/notify/` | 四个渠道均校验出站 URL |

---

## 三、已知残余风险（有意接受）

| 风险 | 为什么接受 | 缓解/计划 |
|---|---|---|
| 插件与宿主同 realm | 进程级隔离是另一项工程（`plugin-isolation-plan.md`） | 命令名单 + 供应链信任锚 + 安装风险确认；JS 名单**不是**安全边界 |
| 市场索引未签名 | 需要发布密钥管理与轮换流程 | `update-signing-assessment.md`；短期依赖钉死摘要 + 用户确认展示 |
| `tauri-plugin-http` 的 `unsafe-headers` | 该 feature 存在时会给每个请求注入 `Origin: tauri://localhost`，本环境无法对真实服务端回归验证 | 前端未使用被禁 header；下一版实机验证后再删 |
| 明文 http 的 WebDAV | `http:default` 已移除明文放行 | 需新增 Rust 侧 WebDAV 代理命令（自定义方法 + Basic 认证 + 逐跳复验） |
| `$TEMP/**` 在静态 fs scope 内 | 应用需要写临时目录 | 下一版可收紧为 `$TEMP/flymd/**` |
| 三个 `FLYMD_STRICT_*_SCOPE` 默认关闭 | 兼容既有用户，避免升级即不可用 | 上线前手动置 1；`FLYMD_STRICT_FS_SCOPE=1` 会要求库目录重新授权一次 |

---

## 四、运行时开关

| 开关 | 默认 | 作用 |
|---|---|---|
| `FLYMD_STRICT_FS_SCOPE` | `0` | 库根必须经原生对话框授权 |
| `FLYMD_STRICT_HTTP_SCOPE` | `0` | 公网服务强制 https |
| `FLYMD_STRICT_ASSET_SCOPE` | `0` | 按库根动态授予 asset 协议范围 |
| `FLYMD_TRUSTED_DELETE_ROOT` | `1` | 删除操作使用可信根集合（只收窄不扩权，默认开） |
| `FLYMD_STRICT_GIT_HARDENING` | `1` | git 加固（只收窄不扩权，默认开） |
| `FLYMD_MASTER_KEY` | 无 | web/server 凭据加密主密钥；**缺失即拒绝启动** |
| `FLYMD_PICLIST_ALLOWED_HOSTS` | 空 | 本机 PicList（回环）明文 http 白名单 |
| `FLYMD_PRIVATE_ENDPOINT_HOSTS` | 空 | 自建 S3/MinIO/ImgLa 私网明文 http 白名单 |

`FLYMD_TRUSTED_DELETE_ROOT` 与 `FLYMD_STRICT_GIT_HARDENING` 默认**开**（只收窄权限，不改变既有用户行为）；
其余三个默认**关**（收紧会改变既有部署行为，需显式开启）。
