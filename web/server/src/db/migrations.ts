/**
 * SQLite 迁移
 *
 * 全部迁移必须幂等（可重复执行）：建表用 CREATE TABLE IF NOT EXISTS，
 * 加列用「先查 PRAGMA table_info → 没有才 ALTER TABLE」的写法。
 */
import type Database from "better-sqlite3";

/** 会话类型：access(访问令牌) / refresh(刷新令牌) */
export type SessionKind = "access" | "refresh";

/**
 * 判断列是否存在。
 * SQLite 的 ALTER TABLE ADD COLUMN 没有 IF NOT EXISTS，重复执行会报
 * "duplicate column name"，所以先查列信息再决定是否 ALTER。
 */
function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((r) => r.name === column);
}

export function runMigrations(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      nickname TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      last_login_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      category TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'admin',
      description TEXT,
      updated_at INTEGER NOT NULL,
      updated_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_settings_category ON settings(category);

    -- Iter 3: AI 调用日志
    CREATE TABLE IF NOT EXISTS api_call_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      provider TEXT NOT NULL,
      protocol TEXT NOT NULL,
      model TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ok',
      error_type TEXT,
      error_msg TEXT,
      cache_hit INTEGER NOT NULL DEFAULT 0,
      request_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_logs_user ON api_call_logs(user_id);
    CREATE INDEX IF NOT EXISTS idx_logs_created ON api_call_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_logs_status ON api_call_logs(status);

    -- Iter 4: AI 响应缓存
    CREATE TABLE IF NOT EXISTS ai_response_cache (
      cache_key TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      prompt_hash TEXT NOT NULL,
      response_json TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cache_expires ON ai_response_cache(expires_at);

    -- 告警通知(Iter 5):发送历史
    CREATE TABLE IF NOT EXISTS alert_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT NOT NULL,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      payload TEXT,
      channels TEXT NOT NULL,
      results TEXT NOT NULL,
      dedup_key TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_event ON alert_history(event);
    CREATE INDEX IF NOT EXISTS idx_alert_created ON alert_history(created_at);
    CREATE INDEX IF NOT EXISTS idx_alert_dedup ON alert_history(dedup_key, created_at);
  `);

  // ---- 会话类型列(W-1.2)----
  // 历史版本把 access 与 refresh 都写进 sessions 且不带类型，
  // 导致泄漏的 90 天 refresh token 可以直接当 Bearer 使用。
  if (!hasColumn(db, "sessions", "kind")) {
    db.exec("ALTER TABLE sessions ADD COLUMN kind TEXT");
  }
  // ---- 刷新令牌轮换/重用检测列(W-1.2)----
  // revoked_at: 已被显式吊销(logout / 改密 / 轮换后作废)
  if (!hasColumn(db, "sessions", "revoked_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN revoked_at INTEGER");
  }
  // revoked_reason: 吊销原因
  //   - 'rotated'  → 该 refresh token 已被轮换消费过;再次出现 = **重用**(令牌泄漏)→ 全量吊销
  //   - 'logout' / 'password' → 用户主动登出 / 改密导致的正常吊销;再次出现只拒绝,不触发全量吊销
  if (!hasColumn(db, "sessions", "revoked_reason")) {
    db.exec("ALTER TABLE sessions ADD COLUMN revoked_reason TEXT");
  }

  migrateSessionKinds(db);
}

/**
 * 存量会话行补齐 kind。
 *
 * 老数据没有类型信息，只能按**有效期长度**推断(createSession 历来只写两种 TTL):
 *   - 长有效期(≈90 天)→ refresh
 *   - 短有效期(≈30 天)→ access
 * 推断不出来的(有效期被改写、数据损坏等)一律删除(置为失效)，
 * 宁可让用户重新登录，也不要把类型猜错。
 *
 * 注意方向:本项目 createSession 里 access 固定 30 天、refresh 固定 90 天，
 * 所以**长**有效期的是 refresh。猜反的后果是不对称的 ——
 * 把 90 天的 refresh 猜成 access，等于让泄漏的 refresh token 重新可以当 Bearer 用，
 * 正是本次要修的漏洞。
 */
export function migrateSessionKinds(db: Database.Database): { access: number; refresh: number; deleted: number } {
  const now = Math.floor(Date.now() / 1000);
  const rows = db
    .prepare("SELECT token_hash, expires_at, created_at FROM sessions WHERE kind IS NULL OR kind = ''")
    .all() as Array<{ token_hash: string; expires_at: number; created_at: number }>;

  const upd = db.prepare("UPDATE sessions SET kind = ? WHERE token_hash = ?");
  const del = db.prepare("DELETE FROM sessions WHERE token_hash = ?");
  let access = 0;
  let refresh = 0;
  let deleted = 0;

  for (const row of rows) {
    const lifetime = Number(row.expires_at) - Number(row.created_at);
    let kind: SessionKind | null = null;
    if (Number.isFinite(lifetime) && lifetime > 0) {
      const days = lifetime / 86400;
      // refresh ≈ 90 天(长),access ≈ 30 天(短)
      if (days >= 60) kind = "refresh";
      else if (days >= 3 && days <= 45) kind = "access";
    }
    if (!kind) {
      del.run(row.token_hash);
      deleted++;
      continue;
    }
    upd.run(kind, row.token_hash);
    if (kind === "access") access++;
    else refresh++;
  }
  // 过期行直接清掉
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
  return { access, refresh, deleted };
}
