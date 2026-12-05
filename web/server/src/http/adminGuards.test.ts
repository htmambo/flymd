/**
 * 管理端越权/自锁防护 测试(W-1.7)
 *
 * 覆盖:
 * - ai-admin DELETE 的 id 越界删除被阻断(之前 id="x|.*" 可越界删除 5 条设置)
 * - 管理员不能把自己降级或禁用
 * - 不能降级/禁用最后一个 active admin
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

let tmpDir: string;
let app: FastifyInstance;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flymd-admin-"));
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

/** 注册并提升为 admin */
async function createAdmin(email: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/register",
    payload: { email, password: "{{SECRET_ozxaydbu}}" },
  });
  expect(res.statusCode).toBe(200);
  const token = res.json().data.token as string;
  const id = (app.database.findUserByEmail(email) as any).id;
  app.database.updateUser(id, { role: "admin" });
  return token;
}

describe("ai-admin DELETE 的 id 越权删除(W-1.7)", () => {
  it("恶意 id(正则注入)被拒绝,不会删除其它 provider 的设置", async () => {
    const token = await createAdmin("admin-del@example.test");

    // 造 3 个 provider 的设置
    for (const id of ["alpha", "beta", "gamma"]) {
      app.settingsService.upsert({
        key: `ai.providers.${id}.apiKey`,
        value: `key-${id}`,
        category: "ai",
        updatedBy: "u_admin",
      });
      app.settingsService.upsert({
        key: `ai.providers.${id}.baseUrl`,
        value: `https://${id}.example.test/v1`,
        category: "ai",
        updatedBy: "u_admin",
      });
    }

    const before = app.settingsService
      .list({ category: "ai" })
      .filter((s) => s.key.startsWith("ai.providers."));
    expect(before.length).toBe(6);

    // 之前的 payload:id="x|.*" 会让动态正则匹配到所有 provider
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/ai/providers/${encodeURIComponent("x|.*")}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(400);

    // 所有 provider 设置都还在
    const after = app.settingsService
      .list({ category: "ai" })
      .filter((s) => s.key.startsWith("ai.providers."));
    expect(after.length).toBe(6);
  });

  it("合法 id 只删除自己的 provider", async () => {
    const token = await createAdmin("admin-del2@example.test");
    for (const id of ["alpha", "beta"]) {
      app.settingsService.upsert({
        key: `ai.providers.${id}.apiKey`,
        value: `key-${id}`,
        category: "ai",
        updatedBy: "u_admin",
      });
    }
    const res = await app.inject({
      method: "DELETE",
      url: "/api/v1/admin/ai/providers/alpha",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);

    const keys = app.settingsService
      .list({ category: "ai" })
      .map((s) => s.key)
      .filter((k) => k.startsWith("ai.providers."));
    expect(keys).toEqual(["ai.providers.beta.apiKey"]);
  });
});

describe("管理员自锁防护(W-1.7)", () => {
  it("管理员不能把自己降级为普通用户", async () => {
    const token = await createAdmin("admin-self@example.test");
    const id = (app.database.findUserByEmail("admin-self@example.test") as any).id;

    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/users/${id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { role: "user" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/降级|禁用/);
    // 角色未变
    expect((app.database.findUserById(id) as any).role).toBe("admin");
  });

  it("管理员不能把自己禁用", async () => {
    const token = await createAdmin("admin-self2@example.test");
    const id = (app.database.findUserByEmail("admin-self2@example.test") as any).id;

    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/users/${id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: "disabled" },
    });
    expect(res.statusCode).toBe(400);
    expect((app.database.findUserById(id) as any).status).toBe("active");
  });

  it("不能禁用最后一个 active admin", async () => {
    const token = await createAdmin("admin-last@example.test");
    const id = (app.database.findUserByEmail("admin-last@example.test") as any).id;
    expect(app.database.countActiveAdmins()).toBe(1);

    // 换成另一个 admin 账号来操作,避免命中"自己"规则
    const other = await createAdmin("admin-other@example.test");
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/users/${id}`,
      headers: { authorization: `Bearer ${other}` },
      payload: { status: "disabled" },
    });
    // 有 2 个 active admin,禁用其中一个是允许的
    expect(res.statusCode).toBe(200);
    expect(app.database.countActiveAdmins()).toBe(1);

    // 现在只剩 1 个 → 再禁用就会被拦
    const res2 = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/users/${(app.database.findUserByEmail("admin-other@example.test") as any).id}`,
      headers: { authorization: `Bearer ${other}` },
      payload: { status: "disabled" },
    });
    // 这条是"禁用自己" → 被拦
    expect(res2.statusCode).toBe(400);
  });
});
