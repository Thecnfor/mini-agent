import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 3;

const DEFAULT_TRACE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

export interface PruneExpiredOptions {
  nowMs?: number;
  /** Trace 默认保留 30 天。 */
  traceRetentionMs?: number;
  /** 可选 Trace 最大保留行数（按 id 保留最新 N 行）。 */
  maxTraceSpans?: number;
}

export interface PruneExpiredResult {
  idempotencyDeleted: number;
  traceSpansDeleted: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  open_todo_count INTEGER NOT NULL DEFAULT 0,
  next_todo_seq INTEGER NOT NULL DEFAULT 1,
  last_message_preview TEXT,
  todos_json TEXT NOT NULL DEFAULT '[]',
  masked_ids_json TEXT NOT NULL DEFAULT '[]',
  latest_compaction_json TEXT,
  PRIMARY KEY (user_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_updated
  ON sessions (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS session_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  record_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id, session_id)
    REFERENCES sessions (user_id, session_id)
    ON UPDATE CASCADE
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_session_events_lookup
  ON session_events (user_id, session_id, seq ASC);

CREATE TABLE IF NOT EXISTS memories (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  session_id TEXT,
  content TEXT NOT NULL,
  content_norm TEXT NOT NULL,
  source TEXT NOT NULL,
  tokens TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, content_norm)
);

CREATE INDEX IF NOT EXISTS idx_memories_user_created
  ON memories (user_id, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  user_id UNINDEXED,
  tokens,
  source,
  content='memories',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, user_id, tokens, source)
  VALUES (new.rowid, new.user_id, new.tokens, new.source);
END;

CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, user_id, tokens, source)
  VALUES ('delete', old.rowid, old.user_id, old.tokens, old.source);
END;

CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, user_id, tokens, source)
  VALUES ('delete', old.rowid, old.user_id, old.tokens, old.source);
  INSERT INTO memories_fts(rowid, user_id, tokens, source)
  VALUES (new.rowid, new.user_id, new.tokens, new.source);
END;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  idem_key TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  output_json TEXT,
  updated_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires
  ON idempotency_keys (expires_at_ms);

CREATE TABLE IF NOT EXISTS trace_spans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trace_spans_session
  ON trace_spans (session_id, id DESC);

CREATE INDEX IF NOT EXISTS idx_trace_spans_user_session
  ON trace_spans (user_id, session_id, id DESC);

CREATE INDEX IF NOT EXISTS idx_trace_spans_trace
  ON trace_spans (trace_id, id ASC);

CREATE INDEX IF NOT EXISTS idx_trace_spans_timestamp
  ON trace_spans (timestamp ASC);
`;

const MEMORIES_AU_TRIGGER_SQL = `
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, user_id, tokens, source)
  VALUES ('delete', old.rowid, old.user_id, old.tokens, old.source);
  INSERT INTO memories_fts(rowid, user_id, tokens, source)
  VALUES (new.rowid, new.user_id, new.tokens, new.source);
END;
`;

const TRACE_TIMESTAMP_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_trace_spans_timestamp
  ON trace_spans (timestamp ASC);
`;

export function resolveDbPath(baseDirOrDbPath: string, filename = 'mini-agent.db'): string {
  if (baseDirOrDbPath === ':memory:' || baseDirOrDbPath.endsWith('.db') || baseDirOrDbPath.endsWith('.sqlite')) {
    return baseDirOrDbPath;
  }
  return join(resolve(baseDirOrDbPath), filename);
}

/**
 * 基于 Node 内置 `node:sqlite` 的嵌入式 SQLite 封装。
 * 启用 WAL 日志、busy_timeout、外键与 SAVEPOINT 嵌套事务。
 */
export class AgentDatabase {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;
  private savepointSeq = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table});`).all() as unknown as Array<{ name: string }>;
    return rows.some((r) => r.name === column);
  }

  private addColumnIfMissing(table: string, column: string, definition: string): void {
    if (!this.hasColumn(table, column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version;').get() as { user_version?: number } | undefined;
    const currentVersion = Number(row?.user_version ?? 0);
    // 更高版本数据库不做降级或破坏性操作。
    if (currentVersion >= SCHEMA_VERSION) {
      return;
    }
    this.transaction(() => {
      if (currentVersion === 0) {
        this.db.exec(SCHEMA_SQL);
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
        return;
      }

      let version = currentVersion;
      if (version < 2) {
        // v1 → v2：按列存在性幂等补齐新增字段，再补齐缺省表与索引。
        this.addColumnIfMissing('sessions', 'next_todo_seq', 'INTEGER NOT NULL DEFAULT 1');
        this.addColumnIfMissing('sessions', 'masked_ids_json', "TEXT NOT NULL DEFAULT '[]'");
        this.addColumnIfMissing('sessions', 'latest_compaction_json', 'TEXT');
        this.addColumnIfMissing('trace_spans', 'user_id', "TEXT NOT NULL DEFAULT ''");
        this.db.exec(SCHEMA_SQL);
        version = 2;
        this.db.exec(`PRAGMA user_version = ${version};`);
      }

      if (version < 3) {
        // v2 → v3：补齐 memories_fts AFTER UPDATE 触发器、trace 时间索引，并重建 FTS 消除历史失同步。
        this.db.exec(MEMORIES_AU_TRIGGER_SQL);
        this.db.exec(TRACE_TIMESTAMP_INDEX_SQL);
        this.db.exec(`INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');`);
        version = 3;
        this.db.exec(`PRAGMA user_version = ${version};`);
      }
    });
  }

  /**
   * 显式清理过期幂等记录与超期/超上限的 Trace Span。
   */
  pruneExpired(options: PruneExpiredOptions = {}): PruneExpiredResult {
    const nowMs = options.nowMs ?? Date.now();
    const traceRetentionMs = options.traceRetentionMs ?? DEFAULT_TRACE_RETENTION_MS;
    const cutoffIso = new Date(nowMs - Math.max(0, traceRetentionMs)).toISOString();

    return this.transaction(() => {
      const idemRes = this.db
        .prepare(`DELETE FROM idempotency_keys WHERE expires_at_ms <= ?`)
        .run(nowMs);
      let traceDeleted = Number(
        this.db.prepare(`DELETE FROM trace_spans WHERE timestamp < ?`).run(cutoffIso).changes,
      );
      if (options.maxTraceSpans !== undefined && options.maxTraceSpans >= 0) {
        const cap = Math.floor(options.maxTraceSpans);
        const capRes = this.db
          .prepare(
            `DELETE FROM trace_spans
             WHERE id NOT IN (
               SELECT id FROM trace_spans ORDER BY id DESC LIMIT ?
             )`,
          )
          .run(cap);
        traceDeleted += Number(capRes.changes);
      }
      return {
        idempotencyDeleted: Number(idemRes.changes),
        traceSpansDeleted: traceDeleted,
      };
    });
  }

  getDb(): DatabaseSync {
    return this.db;
  }

  transaction<T>(fn: () => T): T {
    const sp = `sp_${++this.savepointSeq}`;
    this.db.exec(`SAVEPOINT ${sp};`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp};`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
      } catch {
        // 连接已关闭时忽略回滚失败。
      }
      throw err;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
