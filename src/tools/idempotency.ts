import { LRUCache } from 'lru-cache';
import { AgentDatabase, resolveDbPath } from '../storage/sqlite.js';
import type { ToolExecutionOutput } from './types.js';

export interface IdempotencyRecord {
  key: string;
  status: 'in_progress' | 'succeeded';
  output?: ToolExecutionOutput;
  updatedAtMs: number;
  expiresAtMs: number;
}

export type ClaimResult =
  | { state: 'acquired' }
  | { state: 'completed'; record: IdempotencyRecord }
  | { state: 'in_progress'; record: IdempotencyRecord };

/**
 * 支撑 keyed 幂等工具执行的可插拔存储。
 * 多节点部署时可替换为 Redis `SET key value NX PX ttl`。
 */
export interface IdempotencyStore {
  claim(key: string, ttlMs: number): Promise<ClaimResult>;
  complete(key: string, output: ToolExecutionOutput, ttlMs: number): Promise<void>;
  release(key: string): Promise<void>;
  get(key: string): Promise<IdempotencyRecord | undefined>;
}

export interface InMemoryIdempotencyStoreOptions {
  maxEntries?: number;
}

/**
 * 基于 `lru-cache` 的内存幂等存储，容量有界且逐条 TTL。
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly cache: LRUCache<string, IdempotencyRecord>;

  constructor(options: InMemoryIdempotencyStoreOptions = {}) {
    this.cache = new LRUCache<string, IdempotencyRecord>({
      max: options.maxEntries ?? 4_096,
      ttlAutopurge: false,
    });
  }

  async claim(key: string, ttlMs: number): Promise<ClaimResult> {
    const existing = this.cache.get(key);
    if (existing) {
      if (existing.status === 'succeeded') {
        return { state: 'completed', record: existing };
      }
      return { state: 'in_progress', record: existing };
    }

    const now = Date.now();
    this.cache.set(
      key,
      {
        key,
        status: 'in_progress',
        updatedAtMs: now,
        expiresAtMs: now + ttlMs,
      },
      { ttl: Math.max(1, ttlMs) },
    );
    return { state: 'acquired' };
  }

  async complete(key: string, output: ToolExecutionOutput, ttlMs: number): Promise<void> {
    const now = Date.now();
    this.cache.set(
      key,
      {
        key,
        status: 'succeeded',
        output,
        updatedAtMs: now,
        expiresAtMs: now + ttlMs,
      },
      { ttl: Math.max(1, ttlMs) },
    );
  }

  async release(key: string): Promise<void> {
    this.cache.delete(key);
  }

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    return this.cache.get(key);
  }
}

interface IdempotencyRow {
  idem_key: string;
  status: string;
  output_json: string | null;
  updated_at_ms: number;
  expires_at_ms: number;
}

function rowToRecord(row: IdempotencyRow): IdempotencyRecord {
  return {
    key: row.idem_key,
    status: row.status as 'in_progress' | 'succeeded',
    ...(row.output_json ? { output: JSON.parse(row.output_json) as ToolExecutionOutput } : {}),
    updatedAtMs: Number(row.updated_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
  };
}

export interface SqliteIdempotencyStoreOptions {
  /** 惰性批量清理过期键的最小间隔（ms），避免每次 claim 都做全范围 DELETE。 */
  pruneIntervalMs?: number;
}

const DEFAULT_IDEM_PRUNE_INTERVAL_MS = 60_000;

/**
 * ACID SQLite 幂等台账，使 keyed 写入在 TTL 内跨重启保留。
 */
export class SqliteIdempotencyStore implements IdempotencyStore {
  private readonly database: AgentDatabase;
  private readonly ownsDb: boolean;
  private readonly pruneIntervalMs: number;
  private lastPruneMs = Date.now();

  constructor(databaseOrDir: AgentDatabase | string, options: SqliteIdempotencyStoreOptions = {}) {
    if (typeof databaseOrDir === 'string') {
      this.database = new AgentDatabase(resolveDbPath(databaseOrDir));
      this.ownsDb = true;
    } else {
      this.database = databaseOrDir;
      this.ownsDb = false;
    }
    this.pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_IDEM_PRUNE_INTERVAL_MS;
  }

  /** 显式清理已过期的幂等键记录，返回删除行数。 */
  pruneExpired(nowMs = Date.now()): number {
    this.lastPruneMs = nowMs;
    const res = this.database
      .getDb()
      .prepare(`DELETE FROM idempotency_keys WHERE expires_at_ms <= ?`)
      .run(nowMs);
    return Number(res.changes);
  }

  async claim(key: string, ttlMs: number): Promise<ClaimResult> {
    const db = this.database.getDb();
    const now = Date.now();

    return this.database.transaction(() => {
      if (now - this.lastPruneMs >= this.pruneIntervalMs) {
        this.pruneExpired(now);
      }
      const existing = db
        .prepare(
          `SELECT idem_key, status, output_json, updated_at_ms, expires_at_ms
           FROM idempotency_keys
           WHERE idem_key = ?`,
        )
        .get(key) as unknown as IdempotencyRow | undefined;

      if (existing && Number(existing.expires_at_ms) > now) {
        const record = rowToRecord(existing);
        return record.status === 'succeeded'
          ? { state: 'completed', record }
          : { state: 'in_progress', record };
      }

      db.prepare(
        `INSERT OR REPLACE INTO idempotency_keys (idem_key, status, output_json, updated_at_ms, expires_at_ms)
         VALUES (?, 'in_progress', NULL, ?, ?)`,
      ).run(key, now, now + Math.max(1, ttlMs));
      return { state: 'acquired' };
    });
  }

  async complete(key: string, output: ToolExecutionOutput, ttlMs: number): Promise<void> {
    const now = Date.now();
    this.database
      .getDb()
      .prepare(
        `INSERT OR REPLACE INTO idempotency_keys (idem_key, status, output_json, updated_at_ms, expires_at_ms)
         VALUES (?, 'succeeded', ?, ?, ?)`,
      )
      .run(key, JSON.stringify(output), now, now + Math.max(1, ttlMs));
  }

  async release(key: string): Promise<void> {
    this.database.getDb().prepare(`DELETE FROM idempotency_keys WHERE idem_key = ?`).run(key);
  }

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    const now = Date.now();
    const row = this.database
      .getDb()
      .prepare(
        `SELECT idem_key, status, output_json, updated_at_ms, expires_at_ms
         FROM idempotency_keys
         WHERE idem_key = ?`,
      )
      .get(key) as unknown as IdempotencyRow | undefined;
    if (!row) return undefined;
    if (Number(row.expires_at_ms) <= now) {
      this.database.getDb().prepare(`DELETE FROM idempotency_keys WHERE idem_key = ?`).run(key);
      return undefined;
    }
    return rowToRecord(row);
  }

  close(): void {
    if (this.ownsDb) {
      this.database.close();
    }
  }
}
