# 更新和扩展市场的签名验证

## 现状

更新链路已经具备以下防护（`src-tauri/src/main.rs`）：

- `check_update` 只访问固定 GitHub 仓库的 Releases API；
- 下载 URL 必须在 `DOWNLOAD_ALLOWED_HOSTS` 白名单内，仅允许 HTTPS；
- SHA-256 必须来自 Rust 侧登记的 `check_update` 结果（前端传入的 `expected_sha256` 不被信任）；
- 下载到临时文件 → 校验摘要 → 原子替换；大小上限 512MB；重定向后再次校验域名；
- `run_installer` 只允许运行 Downloads/temp 下、且登记过摘要的 `.exe/.msi`，spawn 前重新哈希。

## 发布配置

GitHub Actions 的发布任务使用 Ed25519。构建前，在仓库变量 `FLYMD_DISTRIBUTION_KEYS` 中填写原始 32 字节公钥的 64 位十六进制编码，多个公钥用英文逗号分隔。将对应的 PKCS#8 PEM 私钥保存在仓库 Secret `FLYMD_SIGNING_KEY` 中。仅签名步骤读取私钥。签名脚本会检查私钥对应的公钥是否在构建列表中。

构建时 Rust 和 Vite 需要使用相同的公钥列表。列表为空时，客户端使用 GitHub Releases 摘要和原有的市场来源。启用签名的客户端要求后续更新持续提供有效签名。

## 验证流程

1. 发布任务运行 `scripts/sign-distribution.mjs`，生成 `flymd-release.json`、`index.json` 和 `index.json.sig`。发布清单包含版本标签、文件名和每个文件的 SHA-256。
2. 在 `check_update` 登记下载地址前，Rust 验证清单签名、版本标签及发布资产摘要。缺失或不一致会终止更新。下载阶段继续逐文件计算 SHA-256。
3. 市场默认从 GitHub 最新正式发布下载索引。镜像也需同时提供配套的 `.sig` 文件。客户端验证索引原文的 SHA-256 签名，读取本地缓存时重新验签。所有来源验证失败后仅使用构建内置条目。

## 密钥轮换与验证

先发布同时内置新旧公钥的过渡版本，用旧私钥签名。用户升级后再切换到新私钥。仅内置旧公钥的客户端需要通过过渡版本或手动安装完成迁移。

发布前检查草稿中的资产名称和签名文件，确认签名密钥权限与构建机的可信性。市场签名验证来源和内容完整性，旧版本的有效签名仍可通过验证。
