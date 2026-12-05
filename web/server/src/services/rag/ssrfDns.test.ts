/**
 * SSRF DNS 解析防护 测试(W-1.3)
 *
 * 覆盖:
 * ⑦ 解析到内网的 SSRF 载荷被拒(如 127.0.0.1.nip.io)
 *
 * 重要:测试环境可能**没有 DNS / 没有外网**。
 * 因此断言写成"被拒 **或** 无法解析"两种情形都算通过 ——
 * 但**不能**因为"环境原因"就误报为成功:
 * - 允许通过的情形只有两种:① 明确判定为受限地址并拒绝;② DNS 解析失败(fail-closed 拒绝)。
 * - 如果校验反而**放行**了,测试必须失败。
 */
import { describe, it, expect } from "vitest";
import {
  validateBaseUrl,
  validateBaseUrlWithDns,
  resolveAndCheckHost,
  checkIpAddress,
  makePinnedLookup,
} from "./ssrf.js";

describe("SSRF:IP 字面量判定(W-1.3)", () => {
  it("回环 / 私网 / link-local 均命中黑名单", () => {
    expect(checkIpAddress("127.0.0.1", {})).toMatch(/loopback/);
    expect(checkIpAddress("10.0.0.5", {})).toMatch(/private/);
    expect(checkIpAddress("192.168.1.1", {})).toMatch(/private/);
    expect(checkIpAddress("169.254.169.254", {})).toMatch(/link-local/);
    expect(checkIpAddress("::1", {})).toMatch(/loopback/);
    expect(checkIpAddress("fd00::1", {})).toMatch(/private/);
  });

  it("allowPrivate=true 时放行私网,但硬拒地址仍然拒绝", () => {
    expect(checkIpAddress("127.0.0.1", { allowPrivate: true })).toBeNull();
    expect(checkIpAddress("10.0.0.5", { allowPrivate: true })).toBeNull();
    // 云元数据地址永远硬拒
    expect(checkIpAddress("169.254.169.254", { allowPrivate: true })).toMatch(/link-local/);
    expect(checkIpAddress("0.0.0.0", { allowPrivate: true })).toMatch(/0\.0\.0\.0/);
  });

  it("公网 IP 放行", () => {
    expect(checkIpAddress("8.8.8.8", {})).toBeNull();
    expect(checkIpAddress("2606:4700:4700::1111", {})).toBeNull();
  });
});

describe("SSRF:DNS 解析到内网的载荷被拒(W-1.3)", () => {
  // 常见"指向内网"的域名载荷
  const PAYLOADS = [
    "http://127.0.0.1.nip.io/v1/embeddings",
    "http://localhost.nip.io/v1/embeddings",
    "http://127.0.0.1.nip.io:8080/",
  ];

  it("⑦ 解析到内网的域名被拒(或解析失败时 fail-closed 拒绝)", async () => {
    for (const payload of PAYLOADS) {
      const result = await validateBaseUrlWithDns(payload);
      if (result.ok) {
        // 放行 = 安全缺陷,直接判失败
        expect.fail(
          `SSRF 载荷被放行:${payload} → ${result.ips.join(",")}`,
        );
      }
      // 拒绝原因必须是"受限地址"或"解析失败"之一
      expect(result.reason).toMatch(/受限地址|解析失败|黑名单|硬拒/);
    }
  });

  it("resolveAndCheckHost 对 nip.io 载荷要么判定受限,要么报解析失败", async () => {
    const r = await resolveAndCheckHost("127.0.0.1.nip.io");
    if (r.reason === null) {
      // 解析成功 → 必须全部是公网 IP(否则说明黑名单没生效)
      expect(r.ips.length).toBeGreaterThan(0);
      for (const ip of r.ips) {
        expect(checkIpAddress(ip, {})).toBeNull();
      }
    } else {
      // 解析失败(无网络)也是可接受的拒绝
      expect(r.reason).toMatch(/解析失败|受限地址/);
    }
  });

  it("字面量内网 IP 在字符串层就被拒绝(无需 DNS)", () => {
    for (const url of [
      "http://127.0.0.1:11434/v1",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:8080/",
      "http://10.0.0.1/",
    ]) {
      const r = validateBaseUrl(url);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/黑名单|硬拒/);
    }
  });

  it("非 http(s) 协议被拒绝", () => {
    for (const url of ["file:///etc/passwd", "gopher://127.0.0.1/", "ftp://example.test/"]) {
      const r = validateBaseUrl(url);
      expect(r.ok).toBe(false);
    }
  });
});

describe("SSRF:IP 锁定(消除 DNS rebinding TOCTOU)", () => {
  it("makePinnedLookup 只返回已校验的 IP", () => {
    const lookup = makePinnedLookup(["93.184.216.34"]);
    let got: string | undefined;
    lookup("evil.example.test", {}, (_e, addr) => {
      got = addr;
    });
    expect(got).toBe("93.184.216.34");
  });

  it("多个已校验 IP 时轮换使用", () => {
    const lookup = makePinnedLookup(["1.1.1.1", "8.8.8.8"]);
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      lookup("x.example.test", {}, (_e, addr) => {
        seen.push(addr!);
      });
    }
    expect(seen).toEqual(["1.1.1.1", "8.8.8.8", "1.1.1.1"]);
  });

  it("没有已校验 IP 时 lookup 报错(而不是回落到真实 DNS)", () => {
    const lookup = makePinnedLookup([]);
    let err: unknown = null;
    lookup("evil.example.test", {}, (e) => {
      err = e;
    });
    expect(err).toBeTruthy();
  });
});
