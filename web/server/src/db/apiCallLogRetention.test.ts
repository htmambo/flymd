/**
 * api_call_logs 保留策略 测试(P2 整改)
 *
 * 背景:api_call_logs 此前**全库无任何清理路径**,长跑服务下无限增长。
 * 整改:pruneApiCallLogs(maxRows, maxAgeSeconds) —— 30 天 / 最多 100,000 行,
 * 写入时每 200 次触发一次 + app.ts 每日定时清理。
 *
 * 覆盖:
 * - 超过行数上限时,按 created_at 升序删除最旧的
 * - 超过保留期的行被删除
 * - 未超限时不动任何行
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "./migrations.js";
import {
  DatabaseClient,
  API_CALL_LOG_MAX_ROWS,
  API_CALL_LOG_MAX_AGE_SECONDS,
  API_CALL_LOG_PRUNE_EVERY,
} from "./database.js";

let db: Database.Database;

beforeEach(() => {
  db = new Database(":memory:");
  runMigrations(db);
});

afterEach(() => {
  db.close();
});

/** 直接插入一行 api_call_logs(created_at 可指定,用于构造过期数据) */
function insert(createdAt: number, tag: string): void {
  db.prepare(
    `INSERT INTO api_call_logs
     (user_id, provider, protocol, model, prompt_tokens, completion_tokens, total_tokens,
      latency_ms, status, error_type, error_msg, cache_hit, request_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    null, "openai", "openai", "gpt-4o-mini", 1, 1, 2, 10, "ok", null, null, 0, tag, createdAt,
  );
}

function count(): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM api_call_logs").get() as { c: number }).c;
}

/**
 * 用 DatabaseClient 的原型方法包装一个内存 db(不碰 env.dataDir 的文件库)。
 *
 * 注意:Object.create 不会执行类字段初始化器,所以这里要显式补上
 * apiCallLogWriteCount,否则写入计数会从 undefined 开始(NaN)。
 */
function makeClient(): DatabaseClient {
  const client = Object.create(DatabaseClient.prototype) as DatabaseClient;
  (client as any).db = db;
  (client as any).apiCallLogWriteCount = 0;
  return client;
}

describe("pruneApiCallLogs(P2)", () => {
  it("超过行数上限时,按 created_at 升序删除最旧的", () => {
    const now = Math.floor(Date.now() / 1000);
    // 10 行,created_at 递增 → 最旧的是第 1 行
    for (let i = 0; i < 10; i++) insert(now + i, `k${i}`);

    const removed = makeClient().pruneApiCallLogs(4, API_CALL_LOG_MAX_AGE_SECONDS);

    expect(removed).toBe(6);
    expect(count()).toBe(4);
    // 保留的是最新的 4 行
    const rows = db
      .prepare("SELECT request_id FROM api_call_logs ORDER BY created_at ASC")
      .all() as Array<{ request_id: string }>;
    expect(rows.map((r) => r.request_id)).toEqual(["k6", "k7", "k8", "k9"]);
  });

  it("超过保留期的行被删除", () => {
    const now = Math.floor(Date.now() / 1000);
    insert(now - API_CALL_LOG_MAX_AGE_SECONDS - 60, "old");
    insert(now - 60, "fresh");

    const removed = makeClient().pruneApiCallLogs(API_CALL_LOG_MAX_ROWS, API_CALL_LOG_MAX_AGE_SECONDS);

    expect(removed).toBe(1);
    expect(count()).toBe(1);
    const row = db.prepare("SELECT request_id FROM api_call_logs").get() as { request_id: string };
    expect(row.request_id).toBe("fresh");
  });

  it("未超限(行数与保留期都在范围内)时不删除任何行", () => {
    const now = Math.floor(Date.now() / 1000);
    insert(now - 60, "a");
    insert(now - 120, "b");

    const removed = makeClient().pruneApiCallLogs(API_CALL_LOG_MAX_ROWS, API_CALL_LOG_MAX_AGE_SECONDS);

    expect(removed).toBe(0);
    expect(count()).toBe(2);
  });

  it("保留期与行数上限同时生效", () => {
    const now = Math.floor(Date.now() / 1000);
    insert(now - API_CALL_LOG_MAX_AGE_SECONDS - 60, "expired");
    for (let i = 0; i < 6; i++) insert(now + i, `k${i}`);

    // 上限 3 行 + 保留期 30 天
    const removed = makeClient().pruneApiCallLogs(3, API_CALL_LOG_MAX_AGE_SECONDS);

    expect(removed).toBe(4); // 1 行过期 + 3 行超出上限
    expect(count()).toBe(3);
  });

  it("写入时每 API_CALL_LOG_PRUNE_EVERY 次触发一次修剪", () => {
    const client = makeClient();
    const now = Math.floor(Date.now() / 1000);
    // 先塞一条超龄的行,它应被写入触发的修剪清掉
    insert(now - API_CALL_LOG_MAX_AGE_SECONDS - 60, "expired");

    const entry = {
      userId: null,
      provider: "openai",
      protocol: "openai",
      model: "gpt-4o-mini",
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
      latencyMs: 10,
      status: "ok" as const,
      cacheHit: false,
    };

    // 写满 PRUNE_EVERY - 1 次:还没触发修剪,过期行仍在
    for (let i = 0; i < API_CALL_LOG_PRUNE_EVERY - 1; i++) client.logApiCall(entry);
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM api_call_logs WHERE request_id = 'expired'").get() as { c: number }).c,
    ).toBe(1);

    // 第 PRUNE_EVERY 次写入触发修剪 → 过期行被删
    client.logApiCall(entry);
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM api_call_logs WHERE request_id = 'expired'").get() as { c: number }).c,
    ).toBe(0);
  });

  it("保留策略常量符合定稿口径", () => {
    expect(API_CALL_LOG_MAX_AGE_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(API_CALL_LOG_MAX_ROWS).toBe(100_000);
    expect(API_CALL_LOG_PRUNE_EVERY).toBe(200);
  });
});
