import { AgentDatabase, resolveDbPath } from '../storage/sqlite.js';
import { assertSafeId } from '../utils/safe-id.js';
import { normalizeTraceQueryOptions, type TraceQueryOptions, type TraceReader, type TraceSink } from './sinks.js';
import type { TraceSpan } from './types.js';

export interface SqliteTraceStoreOptions {
  /** Trace Span 保留时长（ms），默认 30 天。 */
  retentionMs?: number;
  /** 可选最大行数上限（按 id 保留最新 N 条）。 */
  maxRows?: number;
  /** 惰性清理的最小时间间隔（ms），默认 5 分钟。 */
  pruneIntervalMs?: number;
  /** 惰性清理的写入计数触发阈值，默认每 100 次写入。 */
  pruneEveryWrites?: number;
}

const DEFAULT_TRACE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const DEFAULT_PRUNE_INTERVAL_MS = 5 * 60_000;
const DEFAULT_PRUNE_EVERY_WRITES = 100;

/**
 * 持久化 SQLite Trace 读写存储。
 * 跨进程重启保留，供 Inspector 瀑布流回放历史轮次。
 */
export class SqliteTraceStore implements TraceSink, TraceReader {
  private readonly database: AgentDatabase;
  private readonly ownsDb: boolean;
  private readonly retentionMs: number;
  private readonly maxRows?: number;
  private readonly pruneIntervalMs: number;
  private readonly pruneEveryWrites: number;
  private lastPruneMs = Date.now();
  private writesSincePrune = 0;

  constructor(databaseOrDir: AgentDatabase | string, options: SqliteTraceStoreOptions = {}) {
    if (typeof databaseOrDir === 'string') {
      this.database = new AgentDatabase(resolveDbPath(databaseOrDir));
      this.ownsDb = true;
    } else {
      this.database = databaseOrDir;
      this.ownsDb = false;
    }
    this.retentionMs = options.retentionMs ?? DEFAULT_TRACE_RETENTION_MS;
    this.maxRows = options.maxRows;
    this.pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
    this.pruneEveryWrites = options.pruneEveryWrites ?? DEFAULT_PRUNE_EVERY_WRITES;
  }

  /** 显式清理超期或超上限的 Trace Span，返回删除行数。 */
  pruneExpired(nowMs = Date.now()): number {
    this.lastPruneMs = nowMs;
    this.writesSincePrune = 0;
    const result = this.database.pruneExpired({
      nowMs,
      traceRetentionMs: this.retentionMs,
      ...(this.maxRows !== undefined ? { maxTraceSpans: this.maxRows } : {}),
    });
    return result.traceSpansDeleted;
  }

  async record(span: TraceSpan): Promise<void> {
    const safeUser = assertSafeId('userId', span.userId);
    const safeSession = assertSafeId('sessionId', span.sessionId);
    this.database
      .getDb()
      .prepare(
        `INSERT INTO trace_spans (trace_id, turn_id, user_id, session_id, kind, timestamp, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        span.traceId,
        span.turnId,
        safeUser,
        safeSession,
        span.kind,
        span.timestamp,
        JSON.stringify(span),
      );
    this.writesSincePrune += 1;
    const now = Date.now();
    if (this.writesSincePrune >= this.pruneEveryWrites || now - this.lastPruneMs >= this.pruneIntervalMs) {
      this.pruneExpired(now);
    }
  }

  getBySession(sessionId: string, options?: number | TraceQueryOptions): TraceSpan[] {
    const { userId, limit } = normalizeTraceQueryOptions(options);
    const safeLimit = Math.max(1, Math.min(100_000, Math.floor(limit ?? 200)));
    const db = this.database.getDb();
    const rows = (
      userId
        ? db
            .prepare(
              `SELECT payload_json
               FROM trace_spans
               WHERE user_id = ? AND session_id = ?
               ORDER BY id DESC
               LIMIT ?`,
            )
            .all(assertSafeId('userId', userId), sessionId, safeLimit)
        : db
            .prepare(
              `SELECT payload_json
               FROM trace_spans
               WHERE session_id = ?
               ORDER BY id DESC
               LIMIT ?`,
            )
            .all(sessionId, safeLimit)
    ) as unknown as Array<{ payload_json: string }>;
    return rows.reverse().map((r) => JSON.parse(r.payload_json) as TraceSpan);
  }

  getByTraceId(traceId: string): TraceSpan[] {
    const rows = this.database
      .getDb()
      .prepare(
        `SELECT payload_json
         FROM trace_spans
         WHERE trace_id = ?
         ORDER BY id ASC`,
      )
      .all(traceId) as unknown as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as TraceSpan);
  }

  close(): void {
    if (this.ownsDb) {
      this.database.close();
    }
  }
}
