import { SqliteMemoryStore } from '../context/sqlite-memory.js';
import { SqliteSessionStore } from '../session/sqlite-store.js';
import { SqliteIdempotencyStore } from '../tools/idempotency.js';
import { SqliteTraceStore } from '../trace/sqlite-store.js';
import { AgentDatabase, resolveDbPath } from './sqlite.js';

export interface SqliteStoresBundle {
  db: AgentDatabase;
  dbPath: string;
  sessionStore: SqliteSessionStore;
  memoryStore: SqliteMemoryStore;
  idempotencyStore: SqliteIdempotencyStore;
  traceStore: SqliteTraceStore;
  close(): void;
}

/**
 * Convenience factory creating all 4 SQLite adapters over a single WAL database.
 */
export function createSqliteStores(
  baseDirOrDbPath: string,
  opts?: { filename?: string },
): SqliteStoresBundle {
  const dbPath = resolveDbPath(baseDirOrDbPath, opts?.filename ?? 'mini-agent.db');
  const db = new AgentDatabase(dbPath);
  return {
    db,
    dbPath,
    sessionStore: new SqliteSessionStore(db),
    memoryStore: new SqliteMemoryStore(db),
    idempotencyStore: new SqliteIdempotencyStore(db),
    traceStore: new SqliteTraceStore(db),
    close() {
      db.close();
    },
  };
}
