/**
 * 把存量**明文**密钥重写为密文(幂等,可重复执行)
 *
 * 用法:npm run reencrypt-secrets
 *
 * 背景:
 * - 早期版本把 API key / token / secret 以明文写进 settings 表。
 * - 现在写入路径统一走 encryptSecret(enc:v1: 前缀),但存量数据仍是明文。
 * - 本脚本扫描 settings 表,把明文凭据改写为密文。
 *
 * 幂等:已经是 `enc:v1:` 前缀的条目会被跳过,可安全重跑。
 *
 * 注意:需要配置 FLYMD_MASTER_KEY(生产环境缺失时服务本身就拒绝启动)。
 */
import { createApp } from "../http/app.js";
import { reencryptPlaintextSecrets } from "../services/secrets.js";

(async () => {
  const app = await createApp();
  try {
    const { rewritten, skipped } = reencryptPlaintextSecrets(app.database, app.settingsService);
    console.log(`✅ 凭据重写完成:加密 ${rewritten} 条,跳过 ${skipped} 条`);
    await app.close();
    process.exit(0);
  } catch (e) {
    console.error("❌ 凭据重写失败:", e);
    await app.close();
    process.exit(1);
  }
})();
