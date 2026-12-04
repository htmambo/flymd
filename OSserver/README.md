# flyMD 协同服务器（开源版）

本目录提供一个最小可用的协同服务器，仅依赖 Node.js 和 `ws`，不包含任何后台管理、数据库或付费逻辑，适合作为开源示例或个人自建协同空间使用。

## 功能特性

- WebSocket 协同接口：`/ws`
- 按房间号 + 密码划分协同空间，首次连接自动创建房间
- 文本内容在内存中维护（进程重启后内容清空）
- 简单多人协同：整篇文档广播 + 行/段落级锁
- 内置基本保护：
  - 默认只监听回环地址 `127.0.0.1`（需对外服务时显式设置 `COLLAB_OS_HOST`，并置于 TLS 反向代理之后）
  - 浏览器 Origin 校验：拒绝跨站 WebSocket 握手（无 `Origin` 的非浏览器客户端放行）
  - 单条消息大小上限（默认 256KB，在 WebSocket 协议层 `maxPayload` 直接拒绝）
  - 单房间内容长度上限（默认 1MB）
  - 单连接更新频率限制（默认 10 秒内最多 60 次 `update`）
  - 房间总数上限（默认 200）与单房间连接数上限（默认 20）
  - 房间口令失败限流（按来源 IP，默认 60 秒内最多 10 次失败，超限后拒绝连接）
  - 口令哈希使用 `crypto.timingSafeEqual` 比较（避免时序侧信道）
  - 心跳检测（默认 30 秒）：清理半开连接，避免其持有的锁永久占用

## 环境要求

- Node.js 18 或以上
- 本目录自带 `package.json` / `package-lock.json`，依赖仅 `ws`

## 启动方式

上传 OSserver 目录到服务器，执行：

```bash
npm ci                              # 按 lockfile 安装 ws
COLLAB_OS_PASSWORD_SALT='<你的盐>' npm start   # 或 node server.js
```

`COLLAB_OS_PASSWORD_SALT` 必填，未设置时服务器拒绝启动（fail-closed）。

端到端测试（需要已 `npm ci`）：

```bash
npm test        # Origin 校验 / 口令失败限流 / 首帧认证，共 4 项
```

默认端口为 `3456`，默认只监听 `127.0.0.1`，可通过环境变量调整：

- `COLLAB_OS_PORT` 或 `PORT`：HTTP / WebSocket 监听端口（默认 `3456`）
- `COLLAB_OS_HOST` 或 `HOST`：监听地址（默认 `127.0.0.1`）。**要对外提供服务必须显式设置**（如 `0.0.0.0`），并放在 TLS 反向代理后面；直接明文暴露会让房间口令在链路上可见
- `COLLAB_OS_PASSWORD_SALT`：**必填**，房间密码哈希盐值，**无默认值**——未设置时服务器拒绝启动（fail-closed）。所有客户端必须使用同一盐值（修改后已有房间的口令全部失效）
- `COLLAB_OS_MAX_ROOMS`：房间总数上限（默认 `200`）
- `COLLAB_OS_MAX_CLIENTS_PER_ROOM`：单房间连接数上限（默认 `20`）
- `COLLAB_OS_ALLOWED_ORIGINS`：允许的浏览器来源白名单，逗号分隔（如 `https://a.example.com,https://b.example.com`）。留空时只放行与请求 `Host` 同源的 `Origin`

健康检查接口：

- `GET /health` → `{ "ok": true }`

WebSocket 地址示例：

- `ws://127.0.0.1:3456/ws`

## 反向代理

反代后 `Host` 与浏览器 `Origin` 往往不一致，**必须**在反代处保留 `Host` 并配置
`COLLAB_OS_ALLOWED_ORIGINS` 白名单，否则握手会被 Origin 校验拒绝（表现为连接直接断开）。

```nginx
# 统一代理 / 下的 HTTP 请求（health 等）
location / {
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_pass http://127.0.0.1:3456/;
}

# 单独给 WebSocket /ws 做升级
location /ws {
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

    # 将外部的 /ws 请求转发到后端 Node 进程的 /ws（OSserver 只认 /ws）
    proxy_pass http://127.0.0.1:3456/ws;
}
```

## 协议说明（与内置闭源版保持兼容）

### 连接与认证

WebSocket 地址只带 `room` 与 `name`，**口令不进 URL**（避免进入反代访问日志与浏览器历史）：

```text
ws://127.0.0.1:3456/ws?room=demo&name=alice
```

连接建立后必须**首帧**发送认证消息，服务端校验通过才接受后续业务消息（15 秒内未认证自动断开）：

```json
{"type":"auth","room":"demo","password":"<房间密码>","name":"alice"}
```

- 服务端返回 `{"type":"auth_ok"}` 表示认证成功，随后推送 `snapshot` / `locks_state` / `peers`。
- 认证失败返回 `error`（`bad_password` / `too_many_attempts` / `too_many_rooms` / `room_full`）并关闭连接。
- `auth` 帧中的 `room` / `name` 优先于 URL query，口令只认 `auth` 帧——旧客户端把口令放 URL 的方式已不再支持。

首次有客户端以某个 `room + password` 认证通过时，服务器自动创建房间；之后再连需提供相同密码。

### 消息类型（JSON）

- 客户端 → 服务器（**首帧必须是 `auth`**，以下业务消息仅在认证通过后处理）：
  - `{"type":"auth","room":"demo","password":"...","name":"alice"}`：首帧认证
  - `{"type":"join","content":"当前全文内容"}`：认证通过后发送，用于空房间初始化内容
  - `{"type":"update","content":"当前全文内容"}`：文本更新
  - `{"type":"lock","blockId":"b_xxx","label":"标题","color":"#rrggbb"}`：请求锁定某一行/段（可选）
  - `{"type":"unlock","blockId":"b_xxx"}`：释放锁
  - `{"type":"ping"}`：心跳

- 服务器 → 客户端：
  - `{"type":"auth_ok"}`：认证通过
  - `{"type":"snapshot","content":"全文内容"}`：加入房间后的初始快照
  - `{"type":"update","content":"全文内容"}`：其他客户端更新后的最新内容
  - `{"type":"locks_state","locks":[{blockId,name,color,label}]}`：当前所有锁状态
  - `{"type":"peers","peers":["A","B"]}`：当前在线协作者列表
  - `{"type":"lock_error","code":"locked_by_other","blockId":"b_xxx","name":"someone"}`：锁定失败
  - `{"type":"error","code":"bad_request" | "bad_password" | "auth_timeout" | "message_too_large" | "content_too_large" | "too_many_updates" | "too_many_attempts" | "too_many_rooms" | "room_full","message":"..."}`
    - `auth_timeout`：连接后 15 秒内未完成认证
    - `too_many_attempts`：该来源 IP 口令失败次数超限（默认 60 秒内 10 次）
    - `too_many_rooms`：房间总数已达 `COLLAB_OS_MAX_ROOMS`
    - `room_full`：该房间连接数已达 `COLLAB_OS_MAX_CLIENTS_PER_ROOM`

## 搭配协同插件使用

前往扩展市场安装


插件配置面板中需要填写：

- 协同服务器地址：如 `ws://127.0.0.1:3456/ws`
- 房间号：任意字符串，例如 `demo`
- 房间密码：任意字符串，例如 `123456`
- 显示名称：在协同中显示的昵称（可选）

填写后点击“连接”，插件会与本服务器建立 WebSocket 连接并开始同步当前文档内容。

## 注意事项

- 所有房间信息与内容仅保存在内存中，**重启进程后会全部丢失**。
- 未做账号体系，仅按 `room + password` 区分空间。
- 房间只增不减：空房间在最后一个客户端断开后仍保留内容，因此需要 `COLLAB_OS_MAX_ROOMS` 限制内存增长；进程重启是唯一清空方式。
- 口令只通过首帧 `auth` 消息传递（不进 URL），生产环境仍请使用 `wss://` 加密链路。
- `COLLAB_OS_PASSWORD_SALT` 必填且需在所有客户端/服务端保持一致；它只防彩虹表，不等于账号体系。
