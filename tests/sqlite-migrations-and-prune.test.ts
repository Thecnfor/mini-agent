import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { AgentDatabase } from '../src/storage/sqlite.js';
import { SqliteIdempotencyStore } from '../src/tools/idempotency.js';
import { SqliteTraceStore } from '../src/trace/sqlite-store.js';

describe('Issue #5: SQLite 增量迁移、FTS5 AFTER UPDATE 与过期清理', () => {
  it('v1 遗留库无损增量升级至 v3，补齐列、触发器并保留历史数据', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-mig-v1-'));
    try {
      const dbPath = join(dir, 'legacy.db');
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE sessions (
          user_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          message_count INTEGER NOT NULL DEFAULT 0,
          open_todo_count INTEGER NOT NULL DEFAULT 0,
          last_message_preview TEXT,
          todos_json TEXT NOT NULL DEFAULT '[]',
          PRIMARY KEY (user_id, session_id)
        );
        INSERT INTO sessions (user_id, session_id, version, created_at, updated_at)
          VALUES ('u1', 's1', 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        CREATE TABLE trace_spans (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          trace_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        PRAGMA user_version = 1;
      `);
      raw.close();

      const upgraded = new AgentDatabase(dbPath);
      try {
        const db = upgraded.getDb();
        expect((db.prepare('PRAGMA user_version;').get() as { user_version: number }).user_version).toBe(3);

        const sessionCols = (db.prepare('PRAGMA table_info(sessions);').all() as Array<{ name: string }>).map(
          (c) => c.name,
        );
        expect(sessionCols).toEqual(
          expect.arrayContaining(['next_todo_seq', 'masked_ids_json', 'latest_compaction_json']),
        );
        const traceCols = (db.prepare('PRAGMA table_info(trace_spans);').all() as Array<{ name: string }>).map(
          (c) => c.name,
        );
        expect(traceCols).toContain('user_id');

        const row = db
          .prepare('SELECT user_id, session_id, version, masked_ids_json FROM sessions')
          .get() as { user_id: string; session_id: string; version: number; masked_ids_json: string };
        expect(row).toEqual({ user_id: 'u1', session_id: 's1', version: 2, masked_ids_json: '[]' });

        const triggers = (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>
        ).map((t) => t.name);
        expect(triggers).toContain('memories_au');
      } finally {
        upgraded.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('v2 库升级至 v3 后，原地 UPDATE memories 会经由 memories_au 同步 FTS5 索引', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-mig-v2-'));
    try {
      const dbPath = join(dir, 'v2.db');
      const init = new AgentDatabase(dbPath);
      const idb = init.getDb();
      // 退回成 v2 状态（去掉 memories_au 并将 user_version 设为 2），再插入一条旧记录
      idb.exec('DROP TRIGGER IF EXISTS memories_au;');
      idb.exec('PRAGMA user_version = 2;');
      idb
        .prepare(
          `INSERT INTO memories (id, user_id, session_id, content, content_norm, source, tokens, created_at)
           VALUES ('m1', 'u1', 's1', 'oldalpha', 'oldalpha', 'fact', 'oldalpha', '2026-01-01T00:00:00.000Z')`,
        )
        .run();
      init.close();

      const upgraded = new AgentDatabase(dbPath);
      try {
        const db = upgraded.getDb();
        expect((db.prepare('PRAGMA user_version;').get() as { user_version: number }).user_version).toBe(3);

        db.prepare(
          `UPDATE memories SET content = 'newbeta', content_norm = 'newbeta', tokens = 'newbeta' WHERE id = 'm1'`,
        ).run();

        const oldHit = db
          .prepare(`SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'oldalpha'`)
          .all();
        const newHit = db
          .prepare(`SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'newbeta'`)
          .all();
        expect(oldHit).toHaveLength(0);
        expect(newHit).toHaveLength(1);
      } finally {
        upgraded.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('idempotency_keys：节流清理避免每次 claim 写放大，但过期键仍可立即重抢', async () => {
    const db = new AgentDatabase(':memory:');
    try {
      const store = new SqliteIdempotencyStore(db, { pruneIntervalMs: 60_000 });
      expect((await store.claim('k1', 1)).state).toBe('acquired');
      await new Promise((r) => setTimeout(r, 15));
      // 未到 pruneIntervalMs，直接重抢 k1 仍立即成功
      expect((await store.claim('k1', 10_000)).state).toBe('acquired');

      // 插入一条过期键并显式清理
      db.getDb()
        .prepare(
          `INSERT INTO idempotency_keys (idem_key, status, output_json, updated_at_ms, expires_at_ms)
           VALUES ('expired', 'succeeded', NULL, 0, 1)`,
        )
        .run();
      expect(store.pruneExpired(Date.now())).toBe(1);
    } finally {
      db.close();
    }
  });

  it('trace_spans：按保留期与最大条数清理过期/超限记录', async () => {
    const db = new AgentDatabase(':memory:');
    try {
      const store = new SqliteTraceStore(db, { retentionMs: 1_000, maxRows: 2, pruneEveryWrites: 999 });
      const baseSpan = (id: string, ts: string) => ({
        kind: 'error' as const,
        traceId: id,
        turnId: id,
        userId: 'u1',
        sessionId: 's1',
        timestamp: ts,
        code: 'LLM_ERROR' as const,
        message: 'm',
        retryable: false,
      });
      const now = Date.now();
      await store.record(baseSpan('old', new Date(now - 60_000).toISOString()));
      await store.record(baseSpan('r1', new Date(now).toISOString()));
      await store.record(baseSpan('r2', new Date(now).toISOString()));
      await store.record(baseSpan('r3', new Date(now).toISOString()));

      const deleted = store.pruneExpired(now);
      expect(deleted).toBe(2); // old (超期) + r1 (超上限)
      const remain = store.getBySession('s1', { userId: 'u1' });
      expect(remain.map((s) => s.traceId)).toEqual(['r2', 'r3']);
    } finally {
      db.close();
    }
  });
});
