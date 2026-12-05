/**
 * 会话类型与刷新令牌轮换/重用检测 的 HTTP 级测试
 *
 * 覆盖(W-1.2):
 * ① refresh token 不能当 Bearer 使用
 * ② logout 后 refresh token 失效
 * ③ 重用检测触发全量吊销
 * ④ 改密后 revoke-all
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

let tmpDir: string;
let app: FastifyInstance;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flymd-session-"));
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATA_DIR", tmpDir);
  vi.stubEnv("WEB_DIST_PATH", path.join(tmpDir, "nonexistent-dist"));
  const { createApp } = await import("./app.js");
  app = await createApp();
});

afterEach(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 注册一个用户,返回 { token, refreshToken } */
async function registerUser(email = "user@example.test", password = "password-1234") {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/register",
    payload: { email, password },
  });
  expect(res.statusCode).toBe(200);
  return res.json().data as { token: string; refreshToken: string; user: { id: string } };
}

describe("会话类型区分(W-1.2)", () => {
  it("① refresh token 不能当 Bearer 使用", async () => {
    const { refreshToken } = await registerUser();

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${refreshToken}` },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.message).toMatch(/未登录/);
  });

  it("access token 仍然可以正常访问", async () => {
    const { token } = await registerUser();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it("② logout 后 refresh token 失效", async () => {
    const { token, refreshToken } = await registerUser();

    // logout 前 refresh 可用
    const before = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: { refreshToken },
    });
    expect(before.statusCode).toBe(200);

    // 用新拿到的 refresh token 再 logout
    const newRefresh = before.json().data.refreshToken;
    const logout = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(logout.statusCode).toBe(200);

    // logout 后 refresh token 必须失效
    const after = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: { refreshToken: newRefresh },
    });
    expect(after.statusCode).toBe(401);
  });

  it("③ 刷新令牌轮换:旧 refresh token 立即失效,新 token 可用", async () => {
    const { refreshToken } = await registerUser();

    const first = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: { refreshToken },
    });
    expect(first.statusCode).toBe(200);
    const rotated = first.json().data as { token: string; refreshToken: string };
    expect(rotated.refreshToken).not.toBe(refreshToken);

    // 旧 refresh token 已作废(但此时尚未触发重用检测)
    const reuse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: { refreshToken },
    });
    expect(reuse.statusCode).toBe(401);
    expect(reuse.json().error.message).toMatch(/重用/);
  });

  it("③ 重用检测触发全量吊销:旧 refresh token 被复用后,新 access/refresh 也一并失效", async () => {
    const { token, refreshToken } = await registerUser();

    // 正常轮换一次
    const first = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: { refreshToken },
    });
    expect(first.statusCode).toBe(200);
    const rotated = first.json().data as { token: string; refreshToken: string };

    // 攻击者复用旧的 refresh token → 触发重用检测
    const reuse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: { refreshToken },
    });
    expect(reuse.statusCode).toBe(401);

    // 全量吊销:轮换出来的 access token 也必须失效
    const me = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${rotated.token}` },
    });
    expect(me.statusCode).toBe(401);

    // 轮换出来的 refresh token 同样失效
    const refresh = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: { refreshToken: rotated.refreshToken },
    });
    expect(refresh.statusCode).toBe(401);

    // 原始 access token 也失效
    const me2 = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me2.statusCode).toBe(401);
  });

  it("④ 改密后 revoke-all:旧 access 与 refresh 都失效", async () => {
    const { token, refreshToken } = await registerUser();

    const change = await app.inject({
      method: "POST",
      url: "/api/v1/auth/change-password",
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: "password-1234", nextPassword: "new-password-5678" },
    });
    expect(change.statusCode).toBe(200);

    const me = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(401);

    const refresh = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: { refreshToken },
    });
    expect(refresh.statusCode).toBe(401);
  });

  it("logout 吊销的 refresh token 再次使用时只拒绝,不触发全量吊销", async () => {
    const { token, refreshToken } = await registerUser();

    // 先再拿一个 access token,用来验证它没有被误伤
    const second = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "user@example.test", password: "password-1234" },
    });
    const otherAccess = second.json().data.token as string;

    const logout = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(logout.statusCode).toBe(200);

    // 再次使用被 logout 吊销的 refresh token → 拒绝
    const reuse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: { refreshToken },
    });
    expect(reuse.statusCode).toBe(401);
    // 这是用户主动登出,不是令牌泄漏 → 不应触发"重用"文案
    expect(reuse.json().error.message).not.toMatch(/重用/);

    // 其它设备的 access token 不受影响(没有被误伤全量吊销)
    const me = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${otherAccess}` },
    });
    expect(me.statusCode).toBe(200);
  });
});
