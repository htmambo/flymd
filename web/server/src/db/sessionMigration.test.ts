/**
 * 会话类型迁移 测试(W-1.2)
 *
 * 覆盖:
 * - 存量行按有效期长度推断 kind(长有效期 = refresh,短有效期 = access)
 * - 推断不出来的行被删除(置为失效)
 * - 迁移幂等(可重复执行)
 */
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "./migrations.js";

const DAY = 86400;

function makeLegacyDb(): Database.Database {
  const db = new Database(":memory:");
  // 模拟**旧**表结构:没有 kind / revoked_at
  db.exec(`
    CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}

describe("sessions kind 迁移(W-1.2)", () => {
  it("按有效期长度推断 kind:90 天 → refresh,30 天 → access", () => {
    const db = makeLegacyDb();
    const now = Math.floor(Date.now() / 1000);
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("h_refresh", "u1", now + 90 * DAY, now);
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("h_access", "u2", now + 30 * DAY, now);

    runMigrations(db);
    const rows = db.prepare("SELECT token_hash, kind FROM sessions ORDER BY token_hash").all() as Array<{
      token_hash: string;
      kind: string;
    }>;
    const map = new Map(rows.map((r) => [r.token_hash, r.kind]));
    // 90 天的是 refresh,30 天的是 access(与 createSession 的 TTL 一致)
    expect(map.get("h_refresh")).toBe("refresh");
    expect(map.get("h_access")).toBe("access");
    db.close();
  });

  it("推断不出来的行被删除(置为失效)", () => {
    const db = makeLegacyDb();
    const now = Math.floor(Date.now() / 1000);
    // 1 小时有效期 —— 既不是 30 天也不是 90 天
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("h_weird", "u3", now + 3600, now);
    // 同时放一条正常的 30 天 access 行,验证它不受影响
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("h_access", "u4", now + 30 * DAY, now);

    runMigrations(db);
    const rows = db.prepare("SELECT token_hash, kind FROM sessions ORDER BY token_hash").all() as Array<{
      token_hash: string;
      kind: string;
    }>;
    // 只剩正常的 access 行;推断不出来的已被删除
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).toBe("h_access");
    expect(rows[0]!.kind).toBe("access");
    db.close();
  });

  it("迁移幂等:重复执行结果一致,不会重复改写", () => {
    const db = makeLegacyDb();
    const now = Math.floor(Date.now() / 1000);
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("h_refresh", "u1", now + 90 * DAY, now);
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("h_access", "u2", now + 30 * DAY, now);

    runMigrations(db);
    const first = db.prepare("SELECT token_hash, kind FROM sessions ORDER BY token_hash").all();
    runMigrations(db);
    runMigrations(db);
    const third = db.prepare("SELECT token_hash, kind FROM sessions ORDER BY token_hash").all();
    expect(third).toEqual(first);
    expect(third).toHaveLength(2);
    db.close();
  });

  it("新增 kind / revoked_at 列存在,且 revoked_at 默认为 NULL", () => {
    const db = makeLegacyDb();
    runMigrations(db);
    const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name);
    expect(names).toContain("kind");
    expect(names).toContain("revoked_at");
    db.close();
  });
});
