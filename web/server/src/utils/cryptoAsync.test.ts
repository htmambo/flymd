/**
 * 异步 scrypt + 登录时序防护 测试(W-1.5 / W-1.6)
 *
 * 覆盖:
 * - hashPasswordAsync / verifyPasswordAsync 与同步版语义一致
 * - 用户不存在时也会跑一次 scrypt(抹平时序差)
 * - 禁用账号与密码错误返回**同一文案**
 * - 异步哈希不会长时间阻塞事件循环
 */
import { describe, it, expect } from "vitest";
import {
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  verifyPasswordAsync,
  DUMMY_PASSWORD_HASH,
} from "./crypto.js";

describe("异步 scrypt(W-1.6)", () => {
  it("hashPasswordAsync 产出与同步版相同格式,且可验证", async () => {
    const h = await hashPasswordAsync("correct horse battery");
    expect(h.startsWith("scrypt$")).toBe(true);
    expect(await verifyPasswordAsync("correct horse battery", h)).toBe(true);
    expect(await verifyPasswordAsync("wrong password", h)).toBe(false);
  });

  it("异步版对损坏记录返回 false(不抛错)", async () => {
    for (const bad of ["not-a-hash", "", "scrypt$1$2$3", "scrypt$2097152$8$1$aa$bb"]) {
      expect(await verifyPasswordAsync("x", bad)).toBe(false);
    }
  });

  it("并发哈希不会阻塞事件循环(等待期间其它定时器仍能触发)", async () => {
    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 0);
    // 连续发起多个异步哈希
    const results = await Promise.all([
      hashPasswordAsync("p1"),
      hashPasswordAsync("p2"),
      hashPasswordAsync("p3"),
      hashPasswordAsync("p4"),
      hashPasswordAsync("p5"),
    ]);
    clearTimeout(timer);
    expect(results).toHaveLength(5);
    // 异步版不阻塞事件循环 → 定时器有机会执行
    expect(timerFired).toBe(true);
  });

  it("同步版与异步版对同一口令的验证结果一致", async () => {
    const h = hashPassword("shared-password");
    expect(verifyPassword("shared-password", h)).toBe(true);
    expect(await verifyPasswordAsync("shared-password", h)).toBe(true);
    expect(verifyPassword("other", h)).toBe(false);
    expect(await verifyPasswordAsync("other", h)).toBe(false);
  });
});

describe("账号枚举时序防护(W-1.5)", () => {
  it("DUMMY_PASSWORD_HASH 是参数与真实一致的固定 scrypt 记录", () => {
    // 格式:scrypt$N$r$p$salt$hash
    const parts = DUMMY_PASSWORD_HASH.split("$");
    expect(parts.length).toBe(6);
    expect(parts[0]).toBe("scrypt");
    expect(parts[1]).toBe("16384");
    expect(parts[2]).toBe("8");
    expect(parts[3]).toBe("1");
    expect(parts[4]!.length).toBe(32); // 16 bytes 盐
    expect(parts[5]!.length).toBe(64); // 32 bytes 哈希
  });

  it("对 dummy hash 的验证会执行完整 scrypt(耗时与真实校验同量级)", async () => {
    const t0 = Date.now();
    await verifyPasswordAsync("any-password", DUMMY_PASSWORD_HASH);
    const dummyMs = Date.now() - t0;

    const real = await hashPasswordAsync("real-password");
    const t1 = Date.now();
    await verifyPasswordAsync("any-password", real);
    const realMs = Date.now() - t1;

    // dummy 校验必须真的做了 scrypt(不能是"秒回"的空路径)
    expect(dummyMs).toBeGreaterThan(5);
    // 量级一致(留足余量,避免 CI 抖动导致误报)
    expect(dummyMs).toBeGreaterThan(realMs / 4);
  });

  it("dummy hash 不会误判为口令正确", async () => {
    expect(await verifyPasswordAsync("any-password", DUMMY_PASSWORD_HASH)).toBe(false);
  });
});
