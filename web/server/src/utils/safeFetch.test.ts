/**
 * safeFetch(SSRF 安全的出站请求) 测试(W-1.3)
 *
 * 用本地 HTTP server 做真实的出站请求验证:
 * - 请求能正常发出(功能不回归)
 * - allowPrivate=false 时 loopback 被拒
 * - 重定向到云元数据地址被拒(每一跳重新校验)
 * - 重定向到允许的目标能正常跟随
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { safeFetch } from "./safeFetch.js";

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/redirect-metadata") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (req.url === "/redirect-self") {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/final` });
      res.end();
      return;
    }
    if (req.url === "/redirect-loop") {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/redirect-loop` });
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

describe("safeFetch(W-1.3)", () => {
  it("allowPrivate=true 时请求能正常发出", async () => {
    const res = await safeFetch(
      `http://127.0.0.1:${port}/embeddings`,
      { method: "POST", body: "{}" },
      { allowPrivate: true },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; path: string };
    expect(json.ok).toBe(true);
    expect(json.path).toBe("/embeddings");
  });

  it("allowPrivate=false 时 loopback 被拒", async () => {
    await expect(
      safeFetch(`http://127.0.0.1:${port}/embeddings`, { method: "GET" }, { allowPrivate: false }),
    ).rejects.toThrow(/SSRF 校验失败/);
  });

  it("重定向到云元数据地址被拒(每一跳重新校验)", async () => {
    await expect(
      safeFetch(
        `http://127.0.0.1:${port}/redirect-metadata`,
        { method: "GET" },
        { allowPrivate: true },
      ),
    ).rejects.toThrow(/169\.254|元数据|link-local/);
  });

  it("重定向到允许的目标能正常跟随", async () => {
    const res = await safeFetch(
      `http://127.0.0.1:${port}/redirect-self`,
      { method: "GET" },
      { allowPrivate: true },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { path: string };
    expect(json.path).toBe("/final");
  });

  it("重定向次数超限被拒(防重定向循环)", async () => {
    await expect(
      safeFetch(
        `http://127.0.0.1:${port}/redirect-loop`,
        { method: "GET" },
        { allowPrivate: true, maxRedirects: 2 },
      ),
    ).rejects.toThrow(/重定向次数超过上限/);
  });

  it("非 http(s) 协议被拒", async () => {
    await expect(safeFetch("file:///etc/passwd", { method: "GET" })).rejects.toThrow(/SSRF 校验失败/);
  });
});
