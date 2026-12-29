import { AgentError } from '../types/errors.js';
import { assertSafeId } from '../utils/safe-id.js';
import {
  applySessionRecord,
  buildSessionSummary,
  cloneSessionState,
  createEmptySessionState,
  type AppendOptions,
  type SessionRecord,
  type SessionState,
  type SessionStore,
  type SessionSummaryInfo,
} from './types.js';

function sessionKey(userId: string, sessionId: string): string {
  return `${userId}\0${sessionId}`;
}

export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, SessionState>();

  async getOrCreate(userId: string, sessionId: string): Promise<SessionState> {
    assertSafeId('userId', userId);
    assertSafeId('sessionId', sessionId);
    const key = sessionKey(userId, sessionId);
    let state = this.sessions.get(key);
    if (!state) {
      state = createEmptySessionState(userId, sessionId);
      this.sessions.set(key, state);
    }
    return cloneSessionState(state);
  }

  async append(
    userId: string,
    sessionId: string,
    record: SessionRecord,
    options?: AppendOptions,
  ): Promise<void> {
    assertSafeId('userId', userId);
    assertSafeId('sessionId', sessionId);
    const key = sessionKey(userId, sessionId);
    let state = this.sessions.get(key);
    if (!state) {
      if (options?.expectedVersion !== undefined && options.expectedVersion !== 0) {
        throw new AgentError(
          'CONCURRENCY_CONFLICT',
          `Session "${sessionId}" version mismatch: expected ${options.expectedVersion}, actual 0.`,
          { retryable: true },
        );
      }
      state = createEmptySessionState(userId, sessionId);
      this.sessions.set(key, state);
    } else if (options?.expectedVersion !== undefined && state.version !== options.expectedVersion) {
      throw new AgentError(
        'CONCURRENCY_CONFLICT',
        `Session "${sessionId}" version mismatch: expected ${options.expectedVersion}, actual ${state.version}.`,
        { retryable: true },
      );
    }
    applySessionRecord(state, record);
  }

  /** 原子批量追加：先在副本上完成全部校验与应用，成功后一次性提交，失败零副作用。 */
  async appendBatch(
    userId: string,
    sessionId: string,
    records: readonly SessionRecord[],
    options?: AppendOptions,
  ): Promise<void> {
    assertSafeId('userId', userId);
    assertSafeId('sessionId', sessionId);
    const key = sessionKey(userId, sessionId);
    const existing = this.sessions.get(key);
    const actualVersion = existing ? existing.version : 0;
    if (options?.expectedVersion !== undefined && actualVersion !== options.expectedVersion) {
      throw new AgentError(
        'CONCURRENCY_CONFLICT',
        `Session "${sessionId}" version mismatch: expected ${options.expectedVersion}, actual ${actualVersion}.`,
        { retryable: true },
      );
    }
    if (records.length === 0) return;
    const draft = existing
      ? cloneSessionState(existing)
      : createEmptySessionState(userId, sessionId);
    for (const record of records) {
      applySessionRecord(draft, record);
    }
    this.sessions.set(key, draft);
  }

  async loadState(userId: string, sessionId: string): Promise<SessionState | undefined> {
    assertSafeId('userId', userId);
    assertSafeId('sessionId', sessionId);
    const state = this.sessions.get(sessionKey(userId, sessionId));
    return state ? cloneSessionState(state) : undefined;
  }

  async listSessions(userId: string): Promise<SessionSummaryInfo[]> {
    assertSafeId('userId', userId);
    const summaries: SessionSummaryInfo[] = [];
    for (const state of this.sessions.values()) {
      if (state.userId !== userId) continue;
      summaries.push(buildSessionSummary(state));
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async renameSession(userId: string, oldSessionId: string, newSessionId: string): Promise<void> {
    assertSafeId('userId', userId);
    assertSafeId('oldSessionId', oldSessionId);
    assertSafeId('newSessionId', newSessionId);
    if (oldSessionId === newSessionId) return;
    const oldKey = sessionKey(userId, oldSessionId);
    const newKey = sessionKey(userId, newSessionId);
    if (this.sessions.has(newKey)) {
      throw new AgentError('STORAGE_ERROR', `Session "${newSessionId}" already exists.`);
    }
    const existing = this.sessions.get(oldKey);
    if (!existing) return;
    this.sessions.delete(oldKey);
    existing.sessionId = newSessionId;
    this.sessions.set(newKey, existing);
  }

  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    assertSafeId('userId', userId);
    assertSafeId('sessionId', sessionId);
    return this.sessions.delete(sessionKey(userId, sessionId));
  }
}
