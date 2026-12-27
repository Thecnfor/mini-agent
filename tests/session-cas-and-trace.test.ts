import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryMemoryStore } from '../src/context/memory.js';
import { AgentRuntime } from '../src/runtime/agent.js';
import { InMemorySessionStore } from '../src/session/memory-store.js';
import { createSqliteStores } from '../src/storage/factory.js';
import { calculatorTool } from '../src/tools/calculator.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { CompositeTraceSink, InMemoryTraceSink } from '../src/trace/sinks.js';
import { StubLLMProvider } from './helpers/stub-llm.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Session optimistic CAS, SQLite Trace persistence, and AgentRuntime unified facade', () => {
  it('enforces optimistic CAS expectedVersion in InMemorySessionStore and across dual SQLite handles', async () => {
    const mem = new InMemorySessionStore();
    const s0 = await mem.getOrCreate('u1', 'cas1');
    await mem.append(
      'u1',
      'cas1',
      { type: 'message', message: { id: 'm1', turnId: 't1', role: 'user', content: 'hi', timestamp: '2026-01-01T00:00:00Z' } },
      { expectedVersion: s0.version },
    );
    await expect(
      mem.append(
        'u1',
        'cas1',
        { type: 'message', message: { id: 'm2', turnId: 't2', role: 'user', content: 'stale', timestamp: '2026-01-01T00:00:01Z' } },
        { expectedVersion: s0.version },
      ),
    ).rejects.toMatchObject({ code: 'CONCURRENCY_CONFLICT', retryable: true });

    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-cas-'));
    tempDirs.push(dir);
    const handleA = createSqliteStores(dir);
    const handleB = createSqliteStores(dir);
    try {
      const a0 = await handleA.sessionStore.getOrCreate('u1', 'cas2');
      await handleA.sessionStore.append(
        'u1',
        'cas2',
        { type: 'message', message: { id: 'm1', turnId: 't1', role: 'user', content: 'hi', timestamp: '2026-01-01T00:00:00Z' } },
        { expectedVersion: a0.version },
      );

      // Second independent DB connection sees updated version and rejects stale expectedVersion.
      await expect(
        handleB.sessionStore.append(
          'u1',
          'cas2',
          { type: 'message', message: { id: 'm2', turnId: 't2', role: 'user', content: 'stale', timestamp: '2026-01-01T00:00:01Z' } },
          { expectedVersion: a0.version },
        ),
      ).rejects.toMatchObject({ code: 'CONCURRENCY_CONFLICT', retryable: true });
    } finally {
      handleA.close();
      handleB.close();
    }
  });

  it('bounds InMemoryTraceSink, persists SqliteTraceStore across reopen, and isolates failing sibling sinks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-trace-'));
    tempDirs.push(dir);

    const ring = new InMemoryTraceSink({ maxSpans: 10 });
    const stores = createSqliteStores(dir);
    const broken = {
      async record() {
        throw new Error('sink down');
      },
    };
    const composite = new CompositeTraceSink([broken, ring, stores.traceStore]);

    try {
      for (let i = 0; i < 15; i++) {
        await composite.record({
          kind: 'thinking',
          traceId: `tr_${i}`,
          turnId: `t_${i}`,
          userId: 'u1',
          sessionId: 's1',
          timestamp: new Date().toISOString(),
          step: 1,
          text: `thought ${i}`,
        });
      }

      expect(ring.getAll()).toHaveLength(10);
      expect(ring.getAll()[0]?.traceId).toBe('tr_5');
      expect(composite.getBySession('s1')).toHaveLength(10);
      expect(stores.traceStore.getBySession('s1')).toHaveLength(15);
      expect(stores.traceStore.getByTraceId('tr_7')).toHaveLength(1);
    } finally {
      stores.close();
    }

    const reopened = createSqliteStores(dir);
    try {
      expect(reopened.traceStore.getBySession('s1')).toHaveLength(15);
    } finally {
      reopened.close();
    }
  });

  it('exposes trace spans and memory CRUD through AgentRuntime facade', async () => {
    const memTrace = new InMemoryTraceSink();
    const runtime = new AgentRuntime({
      llmProvider: new StubLLMProvider([{ content: 'hello back' }]),
      toolRegistry: new ToolRegistry().register(calculatorTool).freeze(),
      sessionStore: new InMemorySessionStore(),
      memoryProvider: new InMemoryMemoryStore(),
      traceSink: new CompositeTraceSink([memTrace]),
      traceReader: memTrace,
    });

    await runtime.runTurn({ userId: 'u1', sessionId: 'facade-1', input: 'hello' });
    expect(runtime.getTraceSpans('facade-1').length).toBeGreaterThanOrEqual(2);

    const saved = await runtime.addMemory('u1', 'Uses TypeScript', 'manual', 'facade-1');
    expect(await runtime.listMemories('u1')).toHaveLength(1);
    expect(await runtime.removeMemory('u1', saved.id)).toBe(true);
    expect(await runtime.listMemories('u1')).toHaveLength(0);
  });

  it('isolates trace spans by userId for identical sessionIds across InMemory and SQLite (schema v2)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-trace-iso-'));
    tempDirs.push(dir);

    const memTrace = new InMemoryTraceSink();
    const stores = createSqliteStores(dir);
    try {
      const db = stores.db.getDb();
      const ver = db.prepare('PRAGMA user_version;').get() as { user_version: number };
      expect(ver.user_version).toBe(2);
      const idx = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_trace_spans_user_session'`)
        .get() as { name: string } | undefined;
      expect(idx?.name).toBe('idx_trace_spans_user_session');

      const composite = new CompositeTraceSink([memTrace, stores.traceStore]);
      await composite.record({
        kind: 'thinking',
        traceId: 'tr_a',
        turnId: 't_a',
        userId: 'user-a',
        sessionId: 'window-1',
        timestamp: new Date().toISOString(),
        step: 1,
        text: 'alice secret thought',
      });
      await composite.record({
        kind: 'thinking',
        traceId: 'tr_b',
        turnId: 't_b',
        userId: 'user-b',
        sessionId: 'window-1',
        timestamp: new Date().toISOString(),
        step: 1,
        text: 'bob secret thought',
      });

      expect(memTrace.getBySession('window-1', { userId: 'user-a' }).map((s) => s.userId)).toEqual(['user-a']);
      expect(memTrace.getBySession('window-1', { userId: 'user-b' }).map((s) => s.userId)).toEqual(['user-b']);
      expect(stores.traceStore.getBySession('window-1', { userId: 'user-a' }).map((s) => s.userId)).toEqual(['user-a']);
      expect(stores.traceStore.getBySession('window-1', { userId: 'user-b' }).map((s) => s.userId)).toEqual(['user-b']);
      expect(stores.traceStore.getBySession('window-1', 10)).toHaveLength(2);
    } finally {
      stores.close();
    }
  });

  it('prevents deadlock when concurrent renameSession calls swap session IDs under queue policy', async () => {
    const store = new InMemorySessionStore();
    await store.getOrCreate('u1', 'swap-a');
    await store.getOrCreate('u1', 'swap-b');

    const runtime = new AgentRuntime({
      llmProvider: new StubLLMProvider([{ content: 'ok' }]),
      toolRegistry: new ToolRegistry().register(calculatorTool).freeze(),
      sessionStore: store,
      busyPolicy: 'queue',
    });

    await Promise.allSettled([
      runtime.renameSession('u1', 'swap-a', 'swap-b'),
      runtime.renameSession('u1', 'swap-b', 'swap-a'),
    ]);

    const sessions = await runtime.listSessions('u1');
    expect(sessions.length).toBeGreaterThanOrEqual(1);
  });
});
