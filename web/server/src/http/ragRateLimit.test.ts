/**
 * RAG 路由限流 + 并发上限 测试(W-1.1)
 *
 * 覆盖:
 * ⑥ RAG 路由限流生效(per-user,超限返 429)
 * - 未登录时也走限流 preHandler(返回 401 而不是放行)
 * - 请求体超限被拒
 * - embedding 输入总字符数超限被拒
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

let tmpDir: string;
let app: FastifyInstance;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flymd-raglimit-"));
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATA_DIR", tmpDir);
  vi.stubEnv("WEB_DIST_PATH", path.join(tmpDir, "nonexistent-dist"));
  // 限流阈值调小,便于测试
  vi.stubEnv("RAG_RATE_LIMIT_PER_MIN", "5");
  // embedding 输入字符上限调小,便于测试
  vi.stubEnv("RAG_EMBED_MAX_CHARS", "10000");
  const { createApp } = await import("./app.js");
  app = await createApp();
});

afterEach(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function registerUser(email = "raguser@example.test") {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/register",
    payload: { email, password: "{{SECRET_ihkj4hcq}}" },
  });
  expect(res.statusCode).toBe(200);
  return res.json().data as { token: string; user: { id: string } };
}

describe("RAG 路由限流(W-1.1)", () => {
  it("⑥ 超过 per-user 限流阈值后返回 429", async () => {
    const { token } = await registerUser();
    const payload = { query: "hello", libraryRoot: "/tmp/does-not-matter" };

    let limited = 0;
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/rag/search",
        headers: { authorization: `Bearer ${token}` },
        payload,
      });
      if (res.statusCode === 429) {
        limited++;
        expect(res.headers["retry-after"]).toBeDefined();
        expect(res.json().error.message).toMatch(/频繁|上限/);
      }
    }
    // 阈值是 5 次/分钟,12 次请求必然触发限流
    expect(limited).toBeGreaterThan(0);
  });

  it("限流按用户维度隔离:另一个用户不受影响", async () => {
    const a = await registerUser("ragu-a@example.test");
    const b = await registerUser("ragu-b@example.test");
    const payload = { query: "hello", libraryRoot: "/tmp/does-not-matter" };

    // 把 A 的额度用完
    for (let i = 0; i < 10; i++) {
      await app.inject({
        method: "POST",
        url: "/api/v1/rag/search",
        headers: { authorization: `Bearer ${a.token}` },
        payload,
      });
    }
    // B 的第一次请求不应是 429
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rag/search",
      headers: { authorization: `Bearer ${b.token}` },
      payload,
    });
    expect(res.statusCode).not.toBe(429);
  });

  it("未登录请求不会消耗限流额度,直接 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rag/search",
      payload: { query: "hello", libraryRoot: "/tmp/x" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("请求体超限被拒(413)", async () => {
    const { token } = await registerUser();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rag/search",
      headers: { authorization: `Bearer ${token}` },
      payload: { query: "x".repeat(1024 * 1024), libraryRoot: "/tmp/x" },
    });
    // bodyLimit 超出 → Fastify 返回 413
    expect(res.statusCode).toBe(413);
  });

  it("embedding 输入总字符数超限被拒(400)", async () => {
    // 需要 admin
    const admin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: { email: "rag-admin@example.test", password: "{{SECRET_xf4u4ez3}}" },
    });
    expect(admin.statusCode).toBe(200);
    const adminToken = admin.json().data.token as string;

    // 直接把用户提成 admin
    const adminId = (app.database.findUserByEmail("rag-admin@example.test") as any).id;
    app.database.updateUser(adminId, { role: "admin" });

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rag/embed",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        baseUrl: "https://api.example.test/v1",
        model: "text-embedding-3-small",
        inputs: ["a".repeat(8000), "b".repeat(8000), "c".repeat(8000), "d".repeat(8000)],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/字符数|条数/);
  });
});
