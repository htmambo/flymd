# flymd-web/server

Flymd 的 **Fastify 服务端**（独立工程：自带 `package.json` / `node_modules` / 构建产物）。
提供账号体系、设置存储、AI 网关、RAG 检索、告警通知等后端能力。

- 技术栈：Fastify 5 + better-sqlite3 + TypeScript + zod + openai sdk
- 入口：`src/main.ts`
- 运行模式：ESM（`"type": "module"`）

## 快速开始

```bash
cd web/server
npm install
npm run check     # tsc --noEmit
npm test          # vitest run
npm run build     # 产出 dist/
npm start         # 以生产模式启动
```

开发模式（Vite dev middleware）：

```bash
npm run dev
```

---

## ⚠️ 环境变量清单

> **升级提示**：本次安全加固新增了 **`FLYMD_MASTER_KEY`**。
> **生产环境（`NODE_ENV=production`）未配置它时，服务会直接拒绝启动**。
> 升级现有部署时，**必须**先设置该变量，否则进程起不来（这是有意的 fail-closed 设计）。

### 必需（生产环境缺失 → 拒绝启动）

| 变量 | 默认值 | 缺失时的行为 |
|---|---|---|
| `FLYMD_MASTER_KEY` | 无 | **生产环境直接抛错拒绝启动**（凭据加密主密钥）。非生产环境回退到仅供开发的常量；若 DB 中已存在 `enc:v1:` 密文，仍会拒绝启动（见下方说明） |
| `JWT_SECRET` | 无 | 生产环境拒绝启动（既有行为） |
| `ADMIN_PASSWORD` | 无 | 生产环境不创建 admin 账号（既有行为，用 `npm run reset-password` 恢复） |

`FLYMD_MASTER_KEY` 说明：

- 主密钥**只**从该环境变量读取，**没有内置默认值**，也**不允许**与 DB 放在同一目录
  （否则 DB 泄漏即等于密钥泄漏）。
- 建议用高熵随机值，例如 `openssl rand -base64 32`。
- 缺失时：生产环境 fail-closed 拒绝启动；开发/测试环境使用仅限开发的弱常量。
- 如果 DB 里已经存在 `enc:v1:` 凭据密文但 `FLYMD_MASTER_KEY` 未配置，服务会**拒绝启动**
  （否则会用错误密钥"解密"，静默发出错误凭据）。此时请配置成当初加密时用的那个值。

### 可调参数（全部有安全方向的默认值）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `RAG_RATE_LIMIT_PER_MIN` | `20` | RAG `search` / `ask` 的 **per-user** 限流（次/分钟） |
| `RAG_MAX_CONCURRENT` | `8` | RAG 全局并发 in-flight 上限（超出进入等待队列） |
| `RAG_MAX_QUEUE` | `64` | RAG 并发等待队列上限（超出直接返回 429） |
| `RAG_BODY_LIMIT` | `262144`（256KB） | RAG `search` / `ask` 请求体上限（bytes） |
| `RAG_EMBED_MAX_CHARS` | `65536`（64KB） | RAG embedding 输入**总字符数**上限 |
| `RAG_EMBED_MAX_INPUTS` | `256` | RAG embedding `inputs` 条数上限 |
| `HASH_CONCURRENCY` | `4` | 并发 scrypt 哈希数上限（保护 libuv 线程池） |
| `SESSION_PURGE_INTERVAL_MS` | `900000`（15 分钟） | 过期会话清理周期 |
| `CACHE_MAX_ENTRIES` | `2000` | AI 响应缓存最大条数（超出按过期时间淘汰） |
| `CACHE_MAX_RESPONSE_BYTES` | `524288`（512KB） | 单条缓存 `responseJson` 长度上限（超限不写缓存） |
| `CACHE_PURGE_INTERVAL_MS` | `600000`（10 分钟） | AI 响应缓存清理周期 |
| `NOTIFY_DEDUP_PURGE_INTERVAL_MS` | `60000`（1 分钟） | 通知去重内存 Map 清理周期 |
| `ENABLE_HSTS` | `true` | 是否下发 HSTS 头（仅在 TLS 请求时实际下发） |

### 既有变量（未改变语义）

`HOST` / `PORT` / `DATA_DIR` / `WEB_DIST_PATH` / `ENABLE_VITE` / `WEB_VITE_CONFIG_PATH` /
`CORS_ORIGIN` / `ENABLE_LEGACY_MOCK` / `ADMIN_EMAIL` / `PASSWORD_PEPPER` /
`DATA_ENCRYPTION_KEY` / `MOCK_PROVIDER`

---

## 数据库迁移

迁移在 `src/db/migrations.ts`，**全部幂等**（可重复执行）：

- 建表一律 `CREATE TABLE IF NOT EXISTS`。
- 加列先查 `PRAGMA table_info`，没有才 `ALTER TABLE ... ADD COLUMN`（SQLite 不支持
  `ADD COLUMN IF NOT EXISTS`，直接执行会报 duplicate column）。

### 本次新增的列

`sessions` 表：

| 列 | 类型 | 说明 |
|---|---|---|
| `kind` | `TEXT` | `'access'` / `'refresh'`，区分会话类型 |
| `revoked_at` | `INTEGER` | 显式吊销时间（logout / 改密 / 轮换后作废） |
| `revoked_reason` | `TEXT` | 吊销原因：`'rotated'` / `'logout'`（见下方说明） |

`revoked_reason` 的作用是区分两种"refresh token 再次出现"：

- `'rotated'` —— 该 refresh token 已被轮换消费过，再次出现 = **令牌泄漏（重用）**
  → 撤销该用户全部会话；
- `'logout'` —— 用户主动登出导致的正常吊销，再次出现只拒绝，
  **不**触发全量吊销（避免把正常登出误判成泄漏）。

### 存量数据如何处理

**`sessions.kind`（历史行没有类型信息）**

按会话有效期长度推断（`expires_at - created_at`）：

- 有效期 ≥ 60 天 → `refresh`
- 有效期在 3～45 天之间 → `access`
- **推断不出来 → 该行直接删除**（置为失效）

> 方向说明：本项目 `createSession` 历来只写两种 TTL —— **access 固定 30 天、refresh 固定 90 天**，
> 所以**长**有效期的是 refresh。
>
> 为什么不能猜反：后果不对称。把 90 天的 refresh 猜成 `access`，等于让泄漏的
> refresh token 重新可以当 Bearer 用 —— 正是本次要修的漏洞。
>
> 猜不出来就删，宁可让用户重新登录。

**`sessions.revoked_at` / `revoked_reason`**：新列，历史行一律为 `NULL`（即"未吊销"），无需处理。

### 是否需要备份

- 加列是 SQLite 的 `ALTER TABLE ADD COLUMN`，**不重写表数据**，秒级完成，风险很低。
- 但存量 `sessions` 里**推断不出类型的行会被删除**，受影响的用户需要重新登录一次。
  这是有意为之的取舍（见上）。
- 建议：升级前仍做一次 `DATA_DIR/flymd-web.db` 的文件级备份（连同 `-wal` / `-shm`）。

### 存量凭据明文 → 密文

旧的 API key / token / secret 是**明文**存在 `settings` 表里的。新写入路径会自动加密
（`enc:v1:` 前缀 + AES-256-GCM）。存量明文用下面的命令重写（**幂等，可重复执行**）：

```bash
FLYMD_MASTER_KEY=... npm run reencrypt-secrets
```

- 只处理 key 末段命中 `/(key|token|secret)/i` 的设置项；
- 已经是 `enc:v1:` 的跳过；
- 明文 → 密文的转换在**读路径**是兼容的：无 `enc:v1:` 前缀即按明文读，
  所以不跑这个命令服务也能正常启动（只是存量数据仍是明文）。

---

## 安全相关行为一览

| 项 | 行为 |
|---|---|
| Bearer 认证 | 只接受 `kind='access'` 的会话；refresh token **不能**当访问令牌 |
| 刷新令牌 | 轮换（旧的标记为 revoked）；**重用检测**：已作废的 refresh 被再次使用时，撤销该用户全部会话 |
| 登出 | 吊销当前 access token + 该用户**全部** refresh token |
| 改密 | 撤销该用户**全部**会话（access + refresh），强制重新登录 |
| 登录时序 | 用户不存在时也执行一次等价开销的 scrypt（dummy hash），抹平 ~26ms 的时序差 |
| 登录文案 | 用户不存在 / 密码错误 / 账号被禁用 → **完全相同**的文案与状态码 |
| 注册响应 | 邮箱已注册时返回与成功**相同状态码与数据结构**（内容置空），避免账号枚举 |
| SSRF | 出站前做协议 + 白名单 + **DNS 解析** + 逐 IP 黑名单校验；请求时把**已校验的 IP 锁定**到实际连接（消除 DNS rebinding）；重定向手动处理，每一跳重新校验 |
| 凭据存储 | `settings` 里的凭据字段以 `enc:v1:` 密文落库；解密失败**不**静默回退明文 |
| 响应头 | `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`；TLS 下追加 HSTS |
| 优雅关闭 | `SIGTERM` / `SIGINT` → `app.close()` → 停定时器 + 关数据库；10s 超时兜底 |

### 凭据加密的格式

```
enc:v1:<base64(nonce[12] + ciphertext + tag[16])>
```

AES-256-GCM，密钥由 `FLYMD_MASTER_KEY` 经 SHA-256 派生。
读路径对**没有** `enc:v1:` 前缀的值按明文处理（兼容路径）；
带前缀但解密失败会**抛错**（不静默回退明文或空串），避免掩盖密文损坏 / 主密钥不匹配。

---

## 运维脚本

```bash
# 重置 admin 密码(新口令从 stdin 读取,不进 shell history / ps 输出)
npm run reset-password -- admin@flymd.local

# 把存量明文凭据重写为密文(幂等)
npm run reencrypt-secrets
```

> `reset-password` 会清空该用户的全部会话（access + refresh）。

## 目录结构

```
src/
  config/env.ts        环境变量与 fail-closed 策略
  db/                  better-sqlite3 客户端与幂等迁移
  http/                Fastify 装配、路由、鉴权插件
  services/            业务服务(auth / settings / ai / rag / notify / secrets)
  utils/               crypto / rateLimit / http / urlGuard / safeFetch
  scripts/             reset-password / reencrypt-secrets
```
