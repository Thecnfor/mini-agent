import { randomUUID } from 'node:crypto';
import { AgentDatabase, resolveDbPath } from '../storage/sqlite.js';
import { assertSafeId } from '../utils/safe-id.js';
import {
  scoreMemoryQuery,
  tokenizeMixed,
  type MemoryRecallRequest,
  type MemorySnippet,
  type MemorySource,
  type MemoryStore,
  type StoredMemoryEntry,
} from './memory.js';

interface MemoryRow {
  id: string;
  user_id: string;
  session_id: string | null;
  content: string;
  source: string;
  created_at: string;
}

interface MemoryMatchRow extends MemoryRow {
  rank: number;
}

function rowToEntry(row: MemoryRow): StoredMemoryEntry {
  return {
    id: row.id,
    userId: row.user_id,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    content: row.content,
    source: row.source as MemorySource,
    timestamp: row.created_at,
  };
}

function buildFtsQuery(query: string): string | null {
  const uniqueTokens = Array.from(new Set(tokenizeMixed(query))).slice(0, 24);
  if (uniqueTokens.length === 0) return null;
  return uniqueTokens.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' OR ');
}

/**
 * 基于 SQLite FTS5 + `bm25()` 排序的持久化记忆存储。
 * 将中文（bigram）与拉丁词预分词写入 `tokens`，
 * 使 FTS5 倒排索引同时匹配短中文查询与英文关键词。
 */
export class SqliteMemoryStore implements MemoryStore {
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

  async list(userId: string): Promise<StoredMemoryEntry[]> {
    const safeUser = assertSafeId('userId', userId);
    const rows = this.database
      .getDb()
      .prepare(
        `SELECT id, user_id, session_id, content, source, created_at
         FROM memories
         WHERE user_id = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(safeUser) as unknown as MemoryRow[];
    return rows.map(rowToEntry);
  }

  async remember(
    userId: string,
    content: string,
    source: MemorySource,
    sessionId?: string,
  ): Promise<StoredMemoryEntry> {
    const safeUser = assertSafeId('userId', userId);
    const normalized = content.replace(/\s+/g, ' ').trim();
    const contentNorm = normalized.toLowerCase();
    const db = this.database.getDb();

    return this.database.transaction(() => {
      const existing = db
        .prepare(
          `SELECT id, user_id, session_id, content, source, created_at
           FROM memories
           WHERE user_id = ? AND content_norm = ?`,
        )
        .get(safeUser, contentNorm) as unknown as MemoryRow | undefined;

      if (existing) {
        return rowToEntry(existing);
      }

      const id = `mem_${randomUUID().slice(0, 8)}`;
      const createdAt = new Date().toISOString();
      const tokens = tokenizeMixed(`${normalized} ${source}`).join(' ');

      db.prepare(
        `INSERT INTO memories (id, user_id, session_id, content, content_norm, source, tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, safeUser, sessionId ?? null, normalized, contentNorm, source, tokens, createdAt);

      return {
        id,
        userId: safeUser,
        ...(sessionId ? { sessionId } : {}),
        content: normalized,
        source,
        timestamp: createdAt,
      };
    });
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const safeUser = assertSafeId('userId', userId);
    const res = this.database
      .getDb()
      .prepare(`DELETE FROM memories WHERE user_id = ? AND id = ?`)
      .run(safeUser, id);
    return Number(res.changes) > 0;
  }

  async recall(req: MemoryRecallRequest): Promise<MemorySnippet[]> {
    const safeUser = assertSafeId('userId', req.userId);
    const ftsQuery = buildFtsQuery(req.query);
    if (!ftsQuery) return [];
    const queryTokens = Array.from(new Set(tokenizeMixed(req.query)));
    if (queryTokens.length === 0) return [];

    const rows = this.database
      .getDb()
      .prepare(
        `SELECT m.id, m.user_id, m.session_id, m.content, m.source, m.created_at,
                bm25(memories_fts) AS rank
         FROM memories_fts
         JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE memories_fts MATCH ? AND m.user_id = ?
         ORDER BY rank ASC
         LIMIT 20`,
      )
      .all(ftsQuery, safeUser) as unknown as MemoryMatchRow[];

    if (rows.length === 0) return [];

    const db = this.database.getDb();
    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM memories WHERE user_id = ?`)
      .get(safeUser) as { cnt?: number } | undefined;
    const corpusSize = Math.max(1, Number(countRow?.cnt ?? rows.length));

    const dfStmt = db.prepare(
      `SELECT COUNT(*) AS cnt
       FROM memories_fts
       JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE memories_fts MATCH ? AND m.user_id = ?`,
    );
    const docFreq = new Map<string, number>();
    for (const tok of queryTokens.slice(0, 24)) {
      const ftsTok = `"${tok.replace(/"/g, '""')}"`;
      const dfRow = dfStmt.get(ftsTok, safeUser) as { cnt?: number } | undefined;
      docFreq.set(tok, Number(dfRow?.cnt ?? 0));
    }

    // 与 InMemoryMemoryStore 共用平滑 IDF + 停用词降权加权覆盖率（严格 [0, 1]）。
    // bm25 仅用于同分时的 tie-breaker，避免语料规模变化破坏 0.45 绝对门限。
    const scored = rows
      .map((row) => {
        const entryTokens = new Set(tokenizeMixed(row.content));
        return {
          row,
          score: scoreMemoryQuery(queryTokens, entryTokens, docFreq, corpusSize),
          rankAbs: Math.abs(row.rank),
        };
      })
      .filter((item) => item.score > 0);

    scored.sort((a, b) => b.score - a.score || b.rankAbs - a.rankAbs);

    return scored.slice(0, 3).map(({ row, score }) => ({
      id: row.id,
      content: row.content,
      source: row.source,
      timestamp: row.created_at,
      score: Math.min(1, Number(score.toFixed(2))),
    }));
  }

  close(): void {
    if (this.ownsDb) {
      this.database.close();
    }
  }
}
