/**
 * 凭据密文管理(主密钥校验 + 存量明文密钥重写)
 *
 * 主密钥来源(硬要求):
 * - **只**从环境变量 FLYMD_MASTER_KEY 读取。
 * - 生产环境缺失时 env.ts 已经 fail-closed 拒绝启动。
 * - 禁止内置默认值,禁止与 DB 同目录存放(那样 DB 泄漏 = 密钥泄漏)。
 *
 * 启动时校验:
 * - DB 里存在 `enc:v1:` 密文但 FLYMD_MASTER_KEY 缺失 → 拒绝启动。
 *   否则服务会用错误的密钥"解密",得到乱码并静默发出错误凭据。
 */
import type { DatabaseClient } from "../db/database.js";
import type { SettingsService } from "./settings.js";
import { env } from "../config/env.js";
import { encryptSecret, isEncrypted, ENC_PREFIX } from "../utils/crypto.js";
import { isSecretSettingKey } from "./settings.js";

/** DB 里是否存在 enc:v1: 密文 */
export function hasEncryptedSecrets(db: DatabaseClient): boolean {
  const row = db.db
    .prepare(`SELECT COUNT(*) AS c FROM settings WHERE value LIKE ?`)
    .get(`%${ENC_PREFIX}%`) as { c: number };
  return row.c > 0;
}

/**
 * 启动时断言:如果 DB 里有密文,主密钥必须已配置。
 * 抛错 → 进程拒绝启动(fail-closed)。
 */
export function assertMasterKeyPresent(db: DatabaseClient): void {
  if (!env.masterKeyConfigured) {
    if (hasEncryptedSecrets(db)) {
      throw new Error(
        "数据库中存在 enc:v1: 凭据密文,但未配置 FLYMD_MASTER_KEY —— " +
          "拒绝启动(解密会失败并静默发出错误凭据)。请设置 FLYMD_MASTER_KEY 后重启。",
      );
    }
  }
}

/**
 * 把存量**明文**密钥重写为密文(幂等,可重跑)。
 *
 * - 只处理 key 命中 /(key|token|secret)/i 的设置项。
 * - 已经是 `enc:v1:` 的跳过(幂等)。
 * - 返回被重写的条数。
 */
export function reencryptPlaintextSecrets(
  db: DatabaseClient,
  settings: SettingsService,
): { rewritten: number; skipped: number } {
  let rewritten = 0;
  let skipped = 0;
  const items = db.listSettings({});
  const upd = db.db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ?");
  const now = Math.floor(Date.now() / 1000);

  for (const item of items) {
    if (!isSecretSettingKey(item.key)) continue;
    const raw = item.value;
    if (typeof raw !== "string" || !raw) {
      skipped++;
      continue;
    }
    if (isEncrypted(raw)) {
      skipped++;
      continue;
    }
    try {
      const enc = encryptSecret(raw);
      upd.run(JSON.stringify(enc), now, item.key);
      rewritten++;
    } catch (e) {
      console.error(`[reencrypt] 加密失败:${item.key}`, e);
      skipped++;
    }
  }
  return { rewritten, skipped };
}
