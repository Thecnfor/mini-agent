import type { StoredMessage, TodoItem } from '../types/messages.js';

export interface CompactionRecord {
  id: string;
  timestamp: string;
  upToMessageId: string;
  summary: string;
  compactedCount: number;
  tokensBefore: number;
  tokensAfter: number;
  strategy: 'llm' | 'rule_fallback';
}

export interface MaskCheckpointRecord {
  id: string;
  timestamp: string;
  maskedMessageIds: string[];
  tokensBefore: number;
  tokensAfter: number;
}

export type SessionRecord =
  | {
      type: 'meta';
      schemaVersion: 1;
      sessionId: string;
      userId: string;
      createdAt: string;
    }
  | {
      type: 'message';
      message: StoredMessage;
    }
  | {
      type: 'todo_state';
      turnId: string;
      timestamp: string;
      items: TodoItem[];
      nextSeq: number;
    }
  | {
      type: 'compaction';
      compaction: CompactionRecord;
    }
  | {
      type: 'mask_checkpoint';
      checkpoint: MaskCheckpointRecord;
    };

export interface SessionState {
  sessionId: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  messages: StoredMessage[];
  todos: TodoItem[];
  nextTodoSeq: number;
  maskedMessageIds: string[];
  latestCompaction?: CompactionRecord;
}

export interface SessionSummaryInfo {
  sessionId: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  openTodoCount: number;
  lastMessagePreview?: string;
}

export interface AppendOptions {
  expectedVersion?: number;
}

export interface SessionStore {
  getOrCreate(userId: string, sessionId: string): Promise<SessionState>;
  append(userId: string, sessionId: string, record: SessionRecord, options?: AppendOptions): Promise<void>;
  /**
   * 原子批量追加（可选）：整批要么全部落盘（version 增加 records.length），要么整批拒绝且无副作用。
   * 未实现时调用方退化为逐条 `append`。
   */
  appendBatch?(
    userId: string,
    sessionId: string,
    records: readonly SessionRecord[],
    options?: AppendOptions,
  ): Promise<void>;
  loadState(userId: string, sessionId: string): Promise<SessionState | undefined>;
  listSessions(userId: string): Promise<SessionSummaryInfo[]>;
  renameSession?(userId: string, oldSessionId: string, newSessionId: string): Promise<void>;
  deleteSession?(userId: string, sessionId: string): Promise<boolean>;
}

export function createEmptySessionState(
  userId: string,
  sessionId: string,
  now = new Date().toISOString(),
): SessionState {
  return {
    sessionId,
    userId,
    createdAt: now,
    updatedAt: now,
    version: 0,
    messages: [],
    todos: [],
    nextTodoSeq: 1,
    maskedMessageIds: [],
  };
}

export function isValidSessionRecord(value: unknown): value is SessionRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  switch (rec.type) {
    case 'meta':
      return typeof rec.createdAt === 'string' && typeof rec.sessionId === 'string';
    case 'message':
      return Boolean(rec.message && typeof rec.message === 'object');
    case 'todo_state':
      return Array.isArray(rec.items) && typeof rec.nextSeq === 'number' && typeof rec.timestamp === 'string';
    case 'compaction':
      return Boolean(rec.compaction && typeof rec.compaction === 'object');
    case 'mask_checkpoint':
      return Boolean(
        rec.checkpoint &&
          typeof rec.checkpoint === 'object' &&
          Array.isArray((rec.checkpoint as Record<string, unknown>).maskedMessageIds),
      );
    default:
      return false;
  }
}

export function applySessionRecord(state: SessionState, record: SessionRecord): void {
  state.version += 1;
  switch (record.type) {
    case 'meta':
      state.createdAt = record.createdAt;
      state.updatedAt = record.createdAt;
      break;
    case 'message':
      state.messages.push(record.message);
      state.updatedAt = record.message.timestamp;
      break;
    case 'todo_state':
      state.todos = record.items.map((item) => ({ ...item }));
      state.nextTodoSeq = record.nextSeq;
      state.updatedAt = record.timestamp;
      break;
    case 'compaction':
      state.latestCompaction = { ...record.compaction };
      state.updatedAt = record.compaction.timestamp;
      break;
    case 'mask_checkpoint': {
      const seen = new Set(state.maskedMessageIds);
      for (const id of record.checkpoint.maskedMessageIds) {
        if (id && !seen.has(id)) {
          seen.add(id);
          state.maskedMessageIds.push(id);
        }
      }
      state.updatedAt = record.checkpoint.timestamp;
      break;
    }
  }
}

export function cloneSessionState(state: SessionState): SessionState {
  return {
    ...state,
    messages: state.messages.map((m) => ({
      ...m,
      ...(m.role === 'assistant' && m.toolCalls
        ? { toolCalls: m.toolCalls.map((tc) => ({ ...tc })) }
        : {}),
      ...(m.role === 'user' && m.memoryAttachments
        ? { memoryAttachments: m.memoryAttachments.map((s) => ({ ...s })) }
        : {}),
      ...(m.role === 'tool' && m.artifact ? { artifact: { ...m.artifact } } : {}),
    })),
    todos: state.todos.map((t) => ({ ...t })),
    maskedMessageIds: [...state.maskedMessageIds],
    ...(state.latestCompaction ? { latestCompaction: { ...state.latestCompaction } } : {}),
  };
}

export function buildSessionSummary(state: SessionState): SessionSummaryInfo {
  let lastMessagePreview: string | undefined;
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const msg = state.messages[i];
    if (msg && (msg.role === 'assistant' || msg.role === 'user') && msg.content.trim().length > 0) {
      lastMessagePreview = msg.content.replace(/\s+/g, ' ').trim().slice(0, 120);
      break;
    }
  }
  return {
    sessionId: state.sessionId,
    userId: state.userId,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    messageCount: state.messages.length,
    openTodoCount: state.todos.filter((t) => t.status === 'open').length,
    ...(lastMessagePreview ? { lastMessagePreview } : {}),
  };
}
