/**
 * AI 响应缓存键 测试(P2 整改)
 *
 * 背景:makeCacheKey 原先只含 model|temperature|top_p|messages,
 * **缺 max_tokens / stop / n / user** —— 这些参数影响输出却共享同一条目:
 *  - max_tokens 不同 → 返回长度不符的结果
 *  - stop 不同 → 返回本应被截断的内容
 *
 * 覆盖:
 * - 不同 max_tokens 不共享键
 * - 不同 stop 不共享键
 * - 不同 n / user 不共享键
 * - 完全相同的请求共享键
 */
import { describe, it, expect } from "vitest";
import { makeCacheKey } from "./cache.js";
import type { ChatRequest } from "./types.js";

function base(over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "hello" }],
    temperature: 0.7,
    top_p: 1,
    ...over,
  } as ChatRequest;
}

describe("makeCacheKey(P2)", () => {
  it("相同请求共享同一个键", () => {
    expect(makeCacheKey(base())).toBe(makeCacheKey(base()));
  });

  it("不同 max_tokens 不共享键", () => {
    expect(makeCacheKey(base({ max_tokens: 16 }))).not.toBe(
      makeCacheKey(base({ max_tokens: 1024 })),
    );
  });

  it("max_tokens 有值 vs 缺省 不共享键", () => {
    expect(makeCacheKey(base({ max_tokens: 16 }))).not.toBe(makeCacheKey(base()));
  });

  it("不同 stop 不共享键", () => {
    expect(makeCacheKey(base({ stop: "END" }))).not.toBe(
      makeCacheKey(base({ stop: "STOP" })),
    );
  });

  it("stop 为字符串 vs 数组(单元素)不共享键", () => {
    expect(makeCacheKey(base({ stop: "END" }))).not.toBe(
      makeCacheKey(base({ stop: ["END"] })),
    );
  });

  it("不同 stop 数组不共享键", () => {
    expect(makeCacheKey(base({ stop: ["A", "B"] }))).not.toBe(
      makeCacheKey(base({ stop: ["B", "A"] })),
    );
  });

  it("stop 缺省 vs 空字符串不共享键", () => {
    expect(makeCacheKey(base({ stop: "" }))).not.toBe(makeCacheKey(base()));
  });

  it("不同 n 不共享键", () => {
    expect(makeCacheKey(base({ n: 1 }))).not.toBe(makeCacheKey(base({ n: 2 })));
  });

  it("不同 user 不共享键", () => {
    expect(makeCacheKey(base({ user: "alice" }))).not.toBe(
      makeCacheKey(base({ user: "bob" })),
    );
  });

  it("user 缺省与显式空字符串不共享键", () => {
    expect(makeCacheKey(base({ user: "" }))).not.toBe(makeCacheKey(base()));
  });

  it("不同 model / temperature / top_p / messages 仍然不共享键(原有语义保持)", () => {
    expect(makeCacheKey(base({ model: "gpt-4o" }))).not.toBe(makeCacheKey(base()));
    expect(makeCacheKey(base({ temperature: 0.1 }))).not.toBe(makeCacheKey(base()));
    expect(makeCacheKey(base({ top_p: 0.5 }))).not.toBe(makeCacheKey(base()));
    expect(
      makeCacheKey(base({ messages: [{ role: "user", content: "other" }] })),
    ).not.toBe(makeCacheKey(base()));
  });

  it("键是稳定的短哈希(不含明文 prompt)", () => {
    const key = makeCacheKey(base());
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(key).not.toContain("hello");
  });
});
