import { AgentDatabase, resolveDbPath } from '../storage/sqlite.js';
import { assertSafeId } from '../utils/safe-id.js';
import { normalizeTraceQueryOptions, type TraceQueryOptions, type TraceReader, type TraceSink } from './sinks.js';
import type { TraceSpan } from './types.js';

/**
 * Persistent SQLite trace sink & reader.
 * Survives process restarts so the Inspector waterfall can replay prior turns.
 */
export class SqliteTraceStore implements TraceSink, TraceReader {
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
