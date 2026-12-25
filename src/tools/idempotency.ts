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
 * Pluggable store backing keyed idempotent tool execution (Q4).
 * Swap for Redis `SET key value NX PX ttl` in multi-node deployments.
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
 * In-memory idempotency store backed by `lru-cache` with bounded size and per-entry TTL.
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

/**
 * ACID SQLite idempotency ledger so keyed writes survive restarts within TTL.
 */
export class SqliteIdempotencyStore implements IdempotencyStore {
  private readonly database: AgentDatabase;
  private readonly ownsDb: boolean;

  constructor(databaseOrDir: AgentDatabase | string) {
    if (typeof databaseOrDir === 'string') {
      this.database = new AgentDatabase(resolveDbPath(databaseOrDir));
      this.ownsDb = true;
    } else {
      this.database = databaseOrDir;
      this.ownsDb = false;
    }
  }

  async claim(key: string, ttlMs: number): Promise<ClaimResult> {
    const db = this.database.getDb();
    const now = Date.now();

    return this.database.transaction(() => {
      db.prepare(`DELETE FROM idempotency_keys WHERE expires_at_ms <= ?`).run(now);
      const existing = db
        .prepare(
          `SELECT idem_key, status, output_json, updated_at_ms, expires_at_ms
           FROM idempotency_keys
           WHERE idem_key = ?`,
        )
        .get(key) as unknown as IdempotencyRow | undefined;

      if (existing) {
        const record = rowToRecord(existing);
        return record.status === 'succeeded'
          ? { state: 'completed', record }
          : { state: 'in_progress', record };
      }

      db.prepare(
        `INSERT INTO idempotency_keys (idem_key, status, output_json, updated_at_ms, expires_at_ms)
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
