import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type DB = Database.Database;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
/** apps/api/db/schema.sql（src/db 与 dist/db 下均成立） */
export const SCHEMA_FILE = path.resolve(moduleDir, '..', '..', 'db', 'schema.sql');

/**
 * 打开 SQLite 数据库（WAL + 外键 + busy_timeout）。
 * 文件路径为 `:memory:` 时用于测试。
 */
export function openDatabase(file: string): DB {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

export function readSchemaSql(): string {
  return fs.readFileSync(SCHEMA_FILE, 'utf8');
}

/** 执行 schema.sql（幂等：所有语句均为 IF NOT EXISTS / INSERT OR IGNORE） */
export function migrateDatabase(db: DB): void {
  db.exec(readSchemaSql());
  ensureColumns(db, 'match_evidence', {
    source: "TEXT NOT NULL DEFAULT 'web'",
    device_id: 'TEXT',
    client_version: 'TEXT',
    minecraft_version: 'TEXT',
    replaymod_version: 'TEXT',
    captured_started_at: 'TEXT',
    captured_ended_at: 'TEXT',
    log_integrity: 'TEXT',
    recording_abnormal: 'INTEGER NOT NULL DEFAULT 0',
    intent_id: 'INTEGER',
    grace_used: 'INTEGER NOT NULL DEFAULT 0',
  });
}

/**
 * 幂等补列：schema.sql 只能建新表，已有库需要 ALTER TABLE。
 * 只做「加列」，不做改名/删除，保证向后兼容。
 */
export function ensureColumns(db: DB, table: string, columns: Record<string, string>): void {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (existing.length === 0) return;
  const names = new Set(existing.map((row) => row.name));
  for (const [name, definition] of Object.entries(columns)) {
    if (names.has(name)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

/** 数据库健康检查，返回 true/false */
export function pingDatabase(db: DB): boolean {
  try {
    const row = db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    return row?.ok === 1;
  } catch {
    return false;
  }
}

/** 清理过期会话 / OAuth state / nonce / 客户端令牌 / 生命周期事件，返回删除行数 */
export function cleanupExpired(db: DB): {
  sessions: number;
  oauthStates: number;
  nonces: number;
  clientTokens: number;
  lifecycleEvents: number;
} {
  const now = new Date().toISOString();
  const sessions = db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now).changes;
  const oauthStates = db.prepare('DELETE FROM oauth_states WHERE expires_at < ?').run(now).changes;
  const nonces = db
    .prepare(
      "DELETE FROM server_nonces WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')",
    )
    .run().changes;
  const clientTokens =
    db.prepare('DELETE FROM client_access_tokens WHERE expires_at < ?').run(now).changes +
    db
      .prepare("DELETE FROM client_refresh_tokens WHERE expires_at < ? AND used_at IS NOT NULL")
      .run(now).changes +
    db.prepare('DELETE FROM client_auth_requests WHERE expires_at < ?').run(now).changes;
  const lifecycleEvents = db
    .prepare(
      "DELETE FROM match_lifecycle_events WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 days')",
    )
    .run().changes;
  return { sessions, oauthStates, nonces, clientTokens, lifecycleEvents };
}
