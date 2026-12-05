/**
 * AI provider 出站 baseUrl 复验 测试(P2 整改)
 *
 * 背景:ai-admin.ts 只在**写入时**校验 baseUrl(含 DNS 解析),
 * 写入与实际调用之间存在 DNS rebinding(rebind)窗口。
 * 整改后:provider 在**每次调用前**重新做完整校验(含 DNS 解析)。
 *
 * 覆盖:
 * - generic-openai / anthropic:走 safeFetch,内网 baseUrl 被拒
 * - openai(SDK):调用前复验 baseUrl,内网 baseUrl 被拒
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { genericOpenAIChat } from "./providers/generic-openai.js";
import { anthropicChat } from "./providers/anthropic.js";
import { openaiChat } from "./providers/openai.js";
import type { ChatRequest, ProviderConfig } from "./types.js";

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "x", choices: [{ message: { content: "ok" } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as any).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const req: ChatRequest = {
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "hi" }],
  max_tokens: 16,
};

function cfg(baseUrl: string, provider: ProviderConfig["provider"] = "generic-openai"): ProviderConfig {
  return { provider, apiKey: "test-key", baseUrl, enabled: true };
}

describe("provider baseUrl 调用前复验(P2)", () => {
  it("generic-openai:baseUrl 指向 127.0.0.1 时被拒(allowPrivate=false 语义)", async () => {
    await expect(
      genericOpenAIChat(cfg(`http://127.0.0.1:${port}/v1`), req),
    ).rejects.toThrow(/SSRF 校验失败/);
  });

  it("anthropic:baseUrl 指向 127.0.0.1 时被拒(allowPrivate=false 语义)", async () => {
    await expect(
      anthropicChat(cfg(`http://127.0.0.1:${port}`, "anthropic"), req),
    ).rejects.toThrow(/SSRF 校验失败/);
  });

  it("openai(SDK):baseUrl 指向 127.0.0.1 时被拒(调用前复验,不发出请求)", async () => {
    await expect(
      openaiChat(cfg(`http://127.0.0.1:${port}/v1`, "openai"), req),
    ).rejects.toThrow(/baseUrl 校验失败/);
  });

  it("openai(SDK):baseUrl 指向云元数据地址时被拒", async () => {
    await expect(
      openaiChat(cfg("http://169.254.169.254/v1", "openai"), req),
    ).rejects.toThrow(/baseUrl 校验失败/);
  });

  it("openai(SDK):baseUrl 使用非 http(s) 协议时被拒", async () => {
    await expect(
      openaiChat(cfg("file:///etc/passwd", "openai"), req),
    ).rejects.toThrow(/baseUrl 校验失败/);
  });
});
