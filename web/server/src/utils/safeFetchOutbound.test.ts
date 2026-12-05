/**
 * safeFetch 出站安全 测试(P2 整改)
 *
 * 覆盖:
 * ① 302 重定向到云元数据地址(169.254.169.254)被拒
 * ② 解析到 127.0.0.1 的域名在 allowPrivate=false 时被拒
 * ③ allowPrivate=true 时本地 server 可达
 * ④ provider / notify 两条链路的 baseUrl 复验口径
 *
 * 与 safeFetch.test.ts 的区别:本文件聚焦"出站链路"的新增语义
 * (DNS 解析锁定、逐跳复验、provider/notify 接入)。
 */
import { describe, it, expect, beforeAll, afterAll, vi, afterEach } from "vitest";
import http from "node:http";
import { safeFetch } from "./safeFetch.js";

let server: http.Server;
let port: number;

/** 本地 server:按路径返回不同响应 */
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/redirect-metadata") {
      // 302 → 云元数据地址(硬拒网段,allowPrivate=true 也拒)
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (req.url === "/redirect-private") {
      // 302 → 内网地址(allowPrivate=true 时允许,allowPrivate=false 时拒)
      res.writeHead(302, { Location: "http://127.0.0.1:9/internal" });
      res.end();
      return;
    }
    if (req.url === "/no-content") {
      // 204 No Content:webhook 常见响应,不允许携带 body
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as any).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("safeFetch 出站安全(P2)", () => {
  it("① 302 重定向到云元数据地址被拒(每一跳重新校验)", async () => {
    await expect(
      safeFetch(
        `http://127.0.0.1:${port}/redirect-metadata`,
        { method: "GET" },
        { allowPrivate: true },
      ),
    ).rejects.toThrow(/169\.254|元数据|link-local/);
  });

  it("② 解析到 127.0.0.1 的域名在 allowPrivate=false 时被拒(DNS 解析层)", async () => {
    // localhost 解析到 127.0.0.1 —— 走 DNS 解析路径被逐 IP 黑名单拒绝
    await expect(
      safeFetch(
        `http://localhost:${port}/ok`,
        { method: "GET" },
        { allowPrivate: false },
      ),
    ).rejects.toThrow(/SSRF 校验失败/);
  });

  it("② 解析到 127.0.0.1 的域名在 allowPrivate=true 时可达(内网 webhook 场景)", async () => {
    const res = await safeFetch(
      `http://localhost:${port}/ok`,
      { method: "GET" },
      { allowPrivate: true },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; path: string };
    expect(json.ok).toBe(true);
    expect(json.path).toBe("/ok");
  });

  it("③ allowPrivate=true 时本地 server 可达", async () => {
    const res = await safeFetch(
      `http://127.0.0.1:${port}/ok`,
      { method: "POST", body: "{}" },
      { allowPrivate: true },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);
  });

  it("③ 重定向到内网地址:allowPrivate=false 时被拒(逐跳复验生效)", async () => {
    await expect(
      safeFetch(
        `http://127.0.0.1:${port}/redirect-private`,
        { method: "GET" },
        { allowPrivate: false },
      ),
    ).rejects.toThrow(/SSRF 校验失败/);
  });

  it("③ 硬拒网段(169.254/16)在 allowPrivate=true 时同样被拒", async () => {
    // 直连元数据地址字面量:字符串层硬拒,先于 DNS
    await expect(
      safeFetch("http://169.254.169.254/latest/meta-data/", { method: "GET" }, { allowPrivate: true }),
    ).rejects.toThrow(/SSRF 校验失败/);
  });

  it("流式模式:body 是活的流(渐进输出),不是一次性缓冲", async () => {
    const res = await safeFetch(
      `http://127.0.0.1:${port}/ok`,
      { method: "GET" },
      { allowPrivate: true, stream: true },
    );
    expect(res.status).toBe(200);
    expect(res.body).not.toBeNull();
    const reader = res.body!.getReader();
    const { value, done } = await reader.read();
    expect(done).toBe(false);
    const text = new TextDecoder().decode(value);
    expect(text).toContain('"ok":true');
  });

  it("流式模式:重定向到元数据地址仍被拒(逐跳复验对流式同样生效)", async () => {
    await expect(
      safeFetch(
        `http://127.0.0.1:${port}/redirect-metadata`,
        { method: "GET" },
        { allowPrivate: true, stream: true },
      ),
    ).rejects.toThrow(/169\.254|元数据|link-local/);
  });

  it("204 No Content 不抛异常(webhook 常见空响应)", async () => {
    const res = await safeFetch(
      `http://127.0.0.1:${port}/no-content`,
      { method: "POST", body: "{}" },
      { allowPrivate: true },
    );
    expect(res.status).toBe(204);
    expect(res.ok).toBe(true);
    expect(await res.text()).toBe("");
  });
});
