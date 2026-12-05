/**
 * 凭据加密落库 测试(W-1.4)
 *
 * 覆盖:
 * ④ 密钥落库为 `enc:v1:` 前缀且解密还原正确
 * ⑤ 缺 FLYMD_MASTER_KEY 时启动被拒(DB 内有 enc:v1: 密文时)
 * - notify 通道的 secret / botToken 同样落库为密文
 * - 存量明文密钥重写任务(幂等)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

let tmpDir: string;
let app: FastifyInstance;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flymd-secrets-"));
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATA_DIR", tmpDir);
  vi.stubEnv("WEB_DIST_PATH", path.join(tmpDir, "nonexistent-dist"));
  vi.stubEnv("FLYMD_MASTER_KEY", "test-master-key-0123456789");
  const { createApp } = await import("./app.js");
  app = await createApp();
});

afterEach(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 直接读 settings 表里的原始 value(未经 SettingsService 解密) */
function rawSetting(key: string): string | undefined {
  const row = app.database.db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value;
}

describe("凭据加密落库(W-1.4)", () => {
  it("④ API key 落库为 enc:v1: 前缀,且能解密还原", async () => {
    const apiKey = "sk-unit-test-placeholder-value-123456";
    app.settingsService.upsert({
      key: "ai.providers.testprovider.apiKey",
      value: apiKey,
      category: "ai",
      updatedBy: "u_admin",
    });

    // 原始 DB 里是 enc:v1: 密文
    const raw = rawSetting("ai.providers.testprovider.apiKey");
    expect(raw).toBeDefined();
    expect(raw).toContain("enc:v1:");
    expect(raw).not.toContain(apiKey);

    // 读路径自动解密还原(unmask)
    const read = app.settingsService.get("ai.providers.testprovider.apiKey", { unmask: true });
    expect(read?.value).toBe(apiKey);

    // 脱敏路径不回显明文
    const masked = app.settingsService.get("ai.providers.testprovider.apiKey");
    expect(String(masked?.value)).not.toBe(apiKey);
    expect(String(masked?.value)).toMatch(/\*\*\*\*/);
  });

  it("非凭据字段(baseUrl / model)保持明文,不参与加密", () => {
    app.settingsService.upsert({
      key: "ai.providers.testprovider.baseUrl",
      value: "https://api.example.test/v1",
      category: "ai",
      updatedBy: "u_admin",
    });
    const raw = rawSetting("ai.providers.testprovider.baseUrl");
    expect(raw).not.toContain("enc:v1:");
    expect(raw).toContain("https://api.example.test/v1");
  });

  it("通知渠道的 secret / botToken 同样落库为密文", async () => {
    const { writeChannel } = await import("../services/notify/store.js");
    writeChannel(
      app.settingsService,
      "chan1",
      { type: "feishu", secret: "sign-secret-value", botToken: "bot-token-value" },
      "u_admin",
    );
    const rawSecret = rawSetting("notify.channels.chan1.secret");
    const rawToken = rawSetting("notify.channels.chan1.botToken");
    expect(rawSecret).toContain("enc:v1:");
    expect(rawSecret).not.toContain("sign-secret-value");
    expect(rawToken).toContain("enc:v1:");
    expect(rawToken).not.toContain("bot-token-value");

    // 读路径还原
    const chans = app.notifyService.listChannels();
    const chan = chans.find((c) => c.id === "chan1");
    expect(chan?.secret).toBe("sign-secret-value");
    expect(chan?.botToken).toBe("bot-token-value");
  });

  it("解密失败不静默回退明文(密文被篡改时抛错)", () => {
    app.settingsService.upsert({
      key: "ai.providers.broken.apiKey",
      value: "sk-plaintext-that-should-be-encrypted",
      category: "ai",
      updatedBy: "u_admin",
    });
    // 手工把密文改坏
    const raw = rawSetting("ai.providers.broken.apiKey")!;
    const broken = raw.replace(/enc:v1:./, "enc:v1:X");
    app.database.db.prepare("UPDATE settings SET value = ? WHERE key = ?").run(broken, "ai.providers.broken.apiKey");

    // 读路径必须抛错,而不是回退成明文或空串
    expect(() => app.settingsService.get("ai.providers.broken.apiKey", { unmask: true })).toThrow();
  });

  it("⑤ DB 里有 enc:v1: 密文但未配置 FLYMD_MASTER_KEY → 启动被拒", async () => {
    // 先在当前 app 里写入密文
    app.settingsService.upsert({
      key: "ai.providers.testprovider.apiKey",
      value: "sk-value-to-be-encrypted",
      category: "ai",
      updatedBy: "u_admin",
    });
    await app.close();

    // 用同一个 DATA_DIR 重启,但不提供 FLYMD_MASTER_KEY
    vi.stubEnv("FLYMD_MASTER_KEY", "");
    vi.resetModules();
    const { createApp } = await import("./app.js");
    await expect(createApp()).rejects.toThrow(/FLYMD_MASTER_KEY/);

    // 恢复 app 引用避免 afterEach 二次 close 报错
    app = { close: async () => {} } as unknown as FastifyInstance;
  });

  it("存量明文密钥重写任务:幂等且可重跑", async () => {
    const { reencryptPlaintextSecrets } = await import("../services/secrets.js");
    // 手工塞一条明文
    app.database.db
      .prepare(
        `INSERT INTO settings (key, value, category, visibility, description, updated_at, updated_by)
         VALUES (?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(
        "ai.providers.plain.apiKey",
        JSON.stringify("sk-still-plaintext-value"),
        "ai",
        "admin",
        Math.floor(Date.now() / 1000),
      );

    const first = reencryptPlaintextSecrets(app.database, app.settingsService);
    expect(first.rewritten).toBe(1);
    expect(rawSetting("ai.providers.plain.apiKey")).toContain("enc:v1:");

    // 幂等:再跑一次不会重复加密
    const second = reencryptPlaintextSecrets(app.database, app.settingsService);
    expect(second.rewritten).toBe(0);
    expect(second.skipped).toBeGreaterThan(0);
  });
});
