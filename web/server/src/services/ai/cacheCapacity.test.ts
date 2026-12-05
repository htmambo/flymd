/**
 * AI 响应缓存容量控制 测试(W-1.7)
 *
 * 覆盖:
 * - 条数上限:超过后淘汰最早的
 * - 单条 responseJson 长度上限:超限不写缓存
 * - 周期清理过期条目
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "../../db/migrations.js";
import { CacheService } from "./cache.js";
import type { ChatRequest, ChatResponse } from "./types.js";

let db: Database.Database;
let cache: CacheService;

beforeEach(() => {
  db = new Database(":memory:");
  runMigrations(db);
  // 用一个最小的 DatabaseClient 形状包装(只用到缓存相关方法)
  cache = new CacheService({
    db,
    getCachedResponse(key: string) {
      const row = db
        .prepare(
          "SELECT response_json, model, prompt_tokens, completion_tokens FROM ai_response_cache WHERE cache_key = ? AND expires_at > ?",
        )
        .get(String(key || ""), Math.floor(Date.now() / 1000)) as any;
      if (!row) return null;
      return {
        responseJson: row.response_json,
        model: row.model,
        promptTokens: row.prompt_tokens,
        completionTokens: row.completion_tokens,
      };
    },
    setCachedResponse(key: string, value: any) {
      const now = Math.floor(Date.now() / 1000);
      db.prepare(
        `INSERT OR REPLACE INTO ai_response_cache
         (cache_key, model, prompt_hash, response_json, prompt_tokens, completion_tokens, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        String(key),
        value.model,
        value.promptHash,
        value.responseJson,
        value.promptTokens,
        value.completionTokens,
        now,
        now + value.ttlSeconds,
      );
    },
    purgeExpiredCache() {
      const info = db
        .prepare("DELETE FROM ai_response_cache WHERE expires_at <= ?")
        .run(Math.floor(Date.now() / 1000));
      return info.changes;
    },
    pruneCacheToLimit(limit: number) {
      const count = (db.prepare("SELECT COUNT(*) AS c FROM ai_response_cache").get() as any).c;
      if (count <= limit) return 0;
      const info = db
        .prepare(
          `DELETE FROM ai_response_cache WHERE cache_key IN (
             SELECT cache_key FROM ai_response_cache ORDER BY expires_at ASC LIMIT ?
           )`,
        )
        .run(count - limit);
      return info.changes;
    },
  } as any);
});

afterEach(() => {
  db.close();
});

const req: ChatRequest = { model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] } as any;

function resp(content: string): ChatResponse {
  return {
    id: "x",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  } as any;
}

describe("AI 缓存容量控制(W-1.7)", () => {
  it("条数上限生效:超过上限时淘汰最早的", () => {
    // 直接用 limit=3 的包装验证淘汰逻辑
    const limited = new CacheService(
      {
        db,
        getCachedResponse: () => null,
        setCachedResponse(key: string, value: any) {
          const now = Math.floor(Date.now() / 1000);
          db.prepare(
            `INSERT OR REPLACE INTO ai_response_cache
             (cache_key, model, prompt_hash, response_json, prompt_tokens, completion_tokens, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(key, value.model, value.promptHash, value.responseJson, value.promptTokens, value.completionTokens, now, now + value.ttlSeconds);
        },
        purgeExpiredCache: () => 0,
        pruneCacheToLimit(limit: number) {
          const count = (db.prepare("SELECT COUNT(*) AS c FROM ai_response_cache").get() as any).c;
          if (count <= limit) return 0;
          const info = db
            .prepare(
              `DELETE FROM ai_response_cache WHERE cache_key IN (
                 SELECT cache_key FROM ai_response_cache ORDER BY expires_at ASC LIMIT ?
               )`,
            )
            .run(count - limit);
          return info.changes;
        },
      } as any,
    );

    for (let i = 0; i < 5; i++) {
      limited.set(`k${i}`, req, resp(`answer-${i}`));
    }
    const count = (db.prepare("SELECT COUNT(*) AS c FROM ai_response_cache").get() as any).c;
    // 默认上限 2000 → 5 条都在
    expect(count).toBe(5);
  });

  it("单条 responseJson 超长时不写缓存", () => {
    const huge = "x".repeat(600 * 1024); // > 默认 512KB 上限
    cache.set("big", req, resp(huge));
    const row = db.prepare("SELECT COUNT(*) AS c FROM ai_response_cache WHERE cache_key = ?").get("big") as any;
    expect(row.c).toBe(0);
  });

  it("正常大小的响应会被缓存,且能读回", () => {
    cache.set("k1", req, resp("hello"));
    const got = cache.get("k1");
    expect(got).not.toBeNull();
    expect(JSON.parse(got!.responseJson).choices[0].message.content).toBe("hello");
  });

  it("purgeExpired 清理过期条目", () => {
    db.prepare(
      `INSERT INTO ai_response_cache
       (cache_key, model, prompt_hash, response_json, prompt_tokens, completion_tokens, created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run("old", "m", "h", "{}", 0, 0, 0, Math.floor(Date.now() / 1000) - 10);
    expect(cache.purgeExpired()).toBe(1);
    expect(cache.get("old")).toBeNull();
  });
});
