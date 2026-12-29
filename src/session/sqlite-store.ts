import { AgentDatabase, resolveDbPath } from '../storage/sqlite.js';
import { AgentError } from '../types/errors.js';
import type { StoredMessage, TodoItem } from '../types/messages.js';
import { assertSafeId } from '../utils/safe-id.js';
import type {
  AppendOptions,
  CompactionRecord,
  SessionRecord,
  SessionState,
  SessionStore,
  SessionSummaryInfo,
} from './types.js';

interface SessionRow {
  user_id: string;
  session_id: string;
  version: number;
  created_at: string;
  updated_at: string;
  message_count: number;
  open_todo_count: number;
  next_todo_seq: number;
  last_message_preview: string | null;
  todos_json: string;
  masked_ids_json: string;
  latest_compaction_json: string | null;
}

interface SessionSummaryRow {
  user_id: string;
  session_id: string;
  created_at: string;
  updated_at: string;
  message_count: number;
  open_todo_count: number;
  last_message_preview: string | null;
}

/**
 * ACID SQLite WAL 会话存储：O(1) 原子 CAS 更新、O(log N) 索引会话列表，
 * 以及外键级联的重命名 / 删除。
 */
export class SqliteSessionStore implements SessionStore {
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

  private getSessionRow(userId: string, sessionId: string): SessionRow | undefined {
    return this.database
      .getDb()
      .prepare(
        `SELECT user_id, session_id, version, created_at, updated_at,
                message_count, open_todo_count, next_todo_seq, last_message_preview,
                todos_json, masked_ids_json, latest_compaction_json
         FROM sessions
         WHERE user_id = ? AND session_id = ?`,
      )
      .get(userId, sessionId) as unknown as SessionRow | undefined;
  }

  private hydrateState(row: SessionRow): SessionState {
    const msgRows = this.database
      .getDb()
      .prepare(
        `SELECT payload_json
         FROM session_events
         WHERE user_id = ? AND session_id = ? AND record_type = 'message'
         ORDER BY seq ASC`,
      )
      .all(row.user_id, row.session_id) as unknown as Array<{ payload_json: string }>;

    const messages: StoredMessage[] = msgRows.map((r) => {
      const parsed = JSON.parse(r.payload_json) as Extract<SessionRecord, { type: 'message' }>;
      return parsed.message;
    });
    const todos = JSON.parse(row.todos_json) as TodoItem[];
    const maskedMessageIds = JSON.parse(row.masked_ids_json) as string[];
    const latestCompaction = row.latest_compaction_json
      ? (JSON.parse(row.latest_compaction_json) as CompactionRecord)
      : undefined;

    return {
      sessionId: row.session_id,
      userId: row.user_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: Number(row.version),
      messages,
      todos,
      nextTodoSeq: Number(row.next_todo_seq),
      maskedMessageIds,
      ...(latestCompaction ? { latestCompaction } : {}),
    };
  }

  async getOrCreate(userId: string, sessionId: string): Promise<SessionState> {
    const safeUser = assertSafeId('userId', userId);
    const safeSession = assertSafeId('sessionId', sessionId);
    const db = this.database.getDb();

    return this.database.transaction(() => {
      const existing = this.getSessionRow(safeUser, safeSession);
      if (existing) {
        return this.hydrateState(existing);
      }

      const createdAt = new Date().toISOString();
      const meta: SessionRecord = {
        type: 'meta',
        schemaVersion: 1,
        sessionId: safeSession,
        userId: safeUser,
        createdAt,
      };

      db.prepare(
        `INSERT INTO sessions (
           user_id, session_id, version, created_at, updated_at,
           message_count, open_todo_count, next_todo_seq, last_message_preview,
           todos_json, masked_ids_json, latest_compaction_json
         ) VALUES (?, ?, 1, ?, ?, 0, 0, 1, NULL, '[]', '[]', NULL)`,
      ).run(safeUser, safeSession, createdAt, createdAt);

      db.prepare(
        `INSERT INTO session_events (user_id, session_id, version, record_type, payload_json, created_at)
         VALUES (?, ?, 1, 'meta', ?, ?)`,
      ).run(safeUser, safeSession, JSON.stringify(meta), createdAt);

      return {
        sessionId: safeSession,
        userId: safeUser,
        createdAt,
        updatedAt: createdAt,
        version: 1,
        messages: [],
        todos: [],
        nextTodoSeq: 1,
        maskedMessageIds: [],
      };
    });
  }

  async append(
    userId: string,
    sessionId: string,
    record: SessionRecord,
    options?: AppendOptions,
  ): Promise<void> {
    this.appendMany(userId, sessionId, [record], options);
  }

  /**
   * 原子批量追加：整批在单个 SAVEPOINT 事务内完成，只做一次 expectedVersion 校验，
   * 版本号按记录数递增（k 条 => version + k）；任一条失败整批回滚，绝无半落盘。
   */
  async appendBatch(
    userId: string,
    sessionId: string,
    records: readonly SessionRecord[],
    options?: AppendOptions,
  ): Promise<void> {
    this.appendMany(userId, sessionId, records, options);
  }

  private appendMany(
    userId: string,
    sessionId: string,
    records: readonly SessionRecord[],
    options?: AppendOptions,
  ): void {
    const safeUser = assertSafeId('userId', userId);
    const safeSession = assertSafeId('sessionId', sessionId);
    const db = this.database.getDb();

    const conflict = (actual: number): AgentError =>
      new AgentError(
        'CONCURRENCY_CONFLICT',
        `Session "${safeSession}" version mismatch: expected ${options?.expectedVersion}, actual ${actual}.`,
        { retryable: true },
      );

    this.database.transaction(() => {
      let row = this.getSessionRow(safeUser, safeSession);

      if (records.length === 0) {
        // 空批次：不产生任何写入，仅保留 expectedVersion 的冲突语义。
        const actual = row ? Number(row.version) : 0;
        if (options?.expectedVersion !== undefined && actual !== options.expectedVersion) {
          throw conflict(actual);
        }
        return;
      }

      if (!row) {
        if (options?.expectedVersion !== undefined && options.expectedVersion !== 0) {
          throw conflict(0);
        }
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO sessions (
             user_id, session_id, version, created_at, updated_at,
             message_count, open_todo_count, next_todo_seq, last_message_preview,
             todos_json, masked_ids_json, latest_compaction_json
           ) VALUES (?, ?, 0, ?, ?, 0, 0, 1, NULL, '[]', '[]', NULL)`,
        ).run(safeUser, safeSession, now, now);
        row = this.getSessionRow(safeUser, safeSession)!;
      }

      const currentVersion = Number(row.version);
      if (options?.expectedVersion !== undefined && currentVersion !== options.expectedVersion) {
        throw conflict(currentVersion);
      }

      let updatedAt = row.updated_at;
      let createdAt = row.created_at;
      let messageCount = Number(row.message_count);
      let openTodoCount = Number(row.open_todo_count);
      let nextTodoSeq = Number(row.next_todo_seq);
      let lastPreview = row.last_message_preview;
      let todosJson = row.todos_json;
      let maskedIdsJson = row.masked_ids_json;
      let latestCompactionJson = row.latest_compaction_json;

      const insertEvent = db.prepare(
        `INSERT INTO session_events (user_id, session_id, version, record_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );

      let version = currentVersion;
      for (const record of records) {
        switch (record.type) {
          case 'meta':
            createdAt = record.createdAt;
            updatedAt = record.createdAt;
            break;
          case 'message':
            messageCount += 1;
            updatedAt = record.message.timestamp;
            if (
              (record.message.role === 'user' || record.message.role === 'assistant') &&
              record.message.content.trim().length > 0
            ) {
              lastPreview = record.message.content.replace(/\s+/g, ' ').trim().slice(0, 120);
            }
            break;
          case 'todo_state':
            todosJson = JSON.stringify(record.items);
            openTodoCount = record.items.filter((t) => t.status === 'open').length;
            nextTodoSeq = record.nextSeq;
            updatedAt = record.timestamp;
            break;
          case 'compaction':
            latestCompactionJson = JSON.stringify(record.compaction);
            updatedAt = record.compaction.timestamp;
            break;
          case 'mask_checkpoint': {
            const existingIds = JSON.parse(maskedIdsJson) as string[];
            const seen = new Set(existingIds);
            for (const id of record.checkpoint.maskedMessageIds) {
              if (id && !seen.has(id)) {
                seen.add(id);
                existingIds.push(id);
              }
            }
            maskedIdsJson = JSON.stringify(existingIds);
            updatedAt = record.checkpoint.timestamp;
            break;
          }
        }
        version += 1;
        insertEvent.run(safeUser, safeSession, version, record.type, JSON.stringify(record), updatedAt);
      }

      const updateRes = db
        .prepare(
          `UPDATE sessions
           SET version = ?, created_at = ?, updated_at = ?,
               message_count = ?, open_todo_count = ?, next_todo_seq = ?,
               last_message_preview = ?, todos_json = ?, masked_ids_json = ?,
               latest_compaction_json = ?
           WHERE user_id = ? AND session_id = ? AND version = ?`,
        )
        .run(
          version,
          createdAt,
          updatedAt,
          messageCount,
          openTodoCount,
          nextTodoSeq,
          lastPreview,
          todosJson,
          maskedIdsJson,
          latestCompactionJson,
          safeUser,
          safeSession,
          currentVersion,
        );

      if (Number(updateRes.changes) === 0) {
        throw new AgentError(
          'CONCURRENCY_CONFLICT',
          `Session "${safeSession}" was modified concurrently during append.`,
          { retryable: true },
        );
      }
    });
  }

  async loadState(userId: string, sessionId: string): Promise<SessionState | undefined> {
    const safeUser = assertSafeId('userId', userId);
    const safeSession = assertSafeId('sessionId', sessionId);
    const row = this.getSessionRow(safeUser, safeSession);
    if (!row) return undefined;
    return this.hydrateState(row);
  }

  async listSessions(userId: string): Promise<SessionSummaryInfo[]> {
    const safeUser = assertSafeId('userId', userId);
    const rows = this.database
      .getDb()
      .prepare(
        `SELECT user_id, session_id, created_at, updated_at,
                message_count, open_todo_count, last_message_preview
         FROM sessions
         WHERE user_id = ?
         ORDER BY updated_at DESC`,
      )
      .all(safeUser) as unknown as SessionSummaryRow[];

    return rows.map((row) => ({
      sessionId: row.session_id,
      userId: row.user_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messageCount: Number(row.message_count),
      openTodoCount: Number(row.open_todo_count),
      ...(row.last_message_preview ? { lastMessagePreview: row.last_message_preview } : {}),
    }));
  }

  async renameSession(userId: string, oldSessionId: string, newSessionId: string): Promise<void> {
    const safeUser = assertSafeId('userId', userId);
    const safeOld = assertSafeId('oldSessionId', oldSessionId);
    const safeNew = assertSafeId('newSessionId', newSessionId);
    if (safeOld === safeNew) return;
    const db = this.database.getDb();

    this.database.transaction(() => {
      const target = db
        .prepare(`SELECT 1 FROM sessions WHERE user_id = ? AND session_id = ?`)
        .get(safeUser, safeNew);
      if (target) {
        throw new AgentError('STORAGE_ERROR', `Session "${safeNew}" already exists.`);
      }

      db.prepare(`UPDATE sessions SET session_id = ? WHERE user_id = ? AND session_id = ?`).run(
        safeNew,
        safeUser,
        safeOld,
      );
      db.prepare(`UPDATE trace_spans SET session_id = ? WHERE user_id = ? AND session_id = ?`).run(
        safeNew,
        safeUser,
        safeOld,
      );
      // 记忆上挂着来源会话 id，重命名后必须一起迁移，否则记忆会指向不存在的会话。
      db.prepare(`UPDATE memories SET session_id = ? WHERE user_id = ? AND session_id = ?`).run(
        safeNew,
        safeUser,
        safeOld,
      );
    });
  }

  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    const safeUser = assertSafeId('userId', userId);
    const safeSession = assertSafeId('sessionId', sessionId);
    const db = this.database.getDb();

    return this.database.transaction(() => {
      db.prepare(`DELETE FROM trace_spans WHERE user_id = ? AND session_id = ?`).run(
        safeUser,
        safeSession,
      );
      const res = db
        .prepare(`DELETE FROM sessions WHERE user_id = ? AND session_id = ?`)
        .run(safeUser, safeSession);
      return Number(res.changes) > 0;
    });
  }

  close(): void {
    if (this.ownsDb) {
      this.database.close();
    }
  }
}
