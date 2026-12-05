/**
 * 账号枚举防护 测试(W-1.5)
 *
 * 覆盖:
 * - 登录:用户不存在 / 密码错误 / 账号被禁用 → 完全相同的响应(状态码 + 文案)
 * - 登录:用户不存在时也会跑 scrypt(时序被抹平)
 * - 注册:邮箱已注册 → 与成功**相同的状态码与数据结构**
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

let tmpDir: string;
let app: FastifyInstance;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flymd-enum-"));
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

const PASSWORD = "{{SECRET_2vd5k4of}}";
const OTHER_PASSWORD = "{{SECRET_gm5cuc3a}}";

async function register(email: string, password = PASSWORD) {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/register",
    payload: { email, password },
  });
  return res;
}

describe("登录账号枚举防护(W-1.5)", () => {
  it("用户不存在 / 密码错误 / 账号被禁用 → 状态码与文案完全一致", async () => {
    await register("known@example.test");

    // 1) 用户不存在
    const notExist = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "nobody@example.test", password: PASSWORD },
    });
    // 2) 用户存在但密码错误
    const wrongPwd = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "known@example.test", password: OTHER_PASSWORD },
    });
    // 3) 用户存在但被禁用
    const id = (app.database.findUserByEmail("known@example.test") as any).id;
    app.database.updateUser(id, { status: "disabled" });
    const disabled = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "known@example.test", password: PASSWORD },
    });

    // 三者响应完全一致
    expect(notExist.statusCode).toBe(wrongPwd.statusCode);
    expect(wrongPwd.statusCode).toBe(disabled.statusCode);
    expect(notExist.json().error.message).toBe(wrongPwd.json().error.message);
    expect(wrongPwd.json().error.message).toBe(disabled.json().error.message);
    // 文案不能透露"账号被禁用"
    expect(disabled.json().error.message).not.toMatch(/禁用/);
  });

  it("用户不存在时也会执行 scrypt(耗时与用户存在时同量级)", async () => {
    await register("known@example.test");

    const time = async (email: string) => {
      const t0 = Date.now();
      await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { email, password: PASSWORD },
      });
      return Date.now() - t0;
    };

    // 先跑一次预热(避免 JIT/首次 IO 影响)
    await time("known@example.test");

    const exists = await time("known@example.test");
    const notExists = await time("nobody@example.test");

    // 用户不存在也必须付出 scrypt 的代价(约 30ms+),
    // 不能再出现"存在 ~26ms / 不存在 ~0.01ms"的稳定时序差。
    expect(notExists).toBeGreaterThan(5);
    expect(Math.abs(exists - notExists)).toBeLessThan(Math.max(exists, notExists) * 0.8 + 30);
  });
});

describe("注册账号枚举防护(W-1.5)", () => {
  it("邮箱已注册 → 与成功相同的状态码与数据结构", async () => {
    const first = await register("dup@example.test");
    expect(first.statusCode).toBe(200);

    const second = await register("dup@example.test");
    // 状态码必须一致(否则状态码本身就成了枚举信道)
    expect(second.statusCode).toBe(first.statusCode);
    // 响应结构一致(data 下四个字段都在)
    expect(Object.keys(second.json().data).sort()).toEqual(
      Object.keys(first.json().data).sort(),
    );
    // 不能回显"该邮箱已被注册"
    expect(second.body).not.toMatch(/已被注册/);
  });

  it("其它注册失败(口令过短)仍然是 400(参数校验不属于枚举信道)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: { email: "short@example.test", password: "123" },
    });
    expect(res.statusCode).toBe(400);
  });
});
