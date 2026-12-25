import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRuntime } from '../src/runtime/agent.js';
import { InMemorySessionStore } from '../src/session/memory-store.js';
import { SqliteSessionStore } from '../src/session/sqlite-store.js';
import { createSqliteStores } from '../src/storage/factory.js';
import { calculatorTool } from '../src/tools/calculator.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { todoTool } from '../src/tools/todo.js';
import { weatherTool } from '../src/tools/weather.js';
import { StubLLMProvider } from './helpers/stub-llm.js';

function makeRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(calculatorTool)
    .register(weatherTool)
    .register(todoTool)
    .freeze();
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Session isolation, SQLite persistence, and concurrency', () => {
  it('isolates messages and todos between window-1 and window-2 for the same user', async () => {
    const mock = new StubLLMProvider((req) => {
      const last = req.messages[req.messages.length - 1];
      if (last?.role === 'tool') {
        return { content: `DONE: ${last.content}` };
      }
      if (last?.role === 'user' && last.content.includes('天气')) {
        return { toolCalls: [{ id: 'w1_t1', name: 'todo', arguments: { action: 'add', title: '出门带伞' } }] };
      }
      if (last?.role === 'user' && last.content.includes('周报')) {
        return { toolCalls: [{ id: 'w2_t1', name: 'todo', arguments: { action: 'add', title: '提交周报' } }] };
      }
      return { content: 'ok' };
    });

    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
    });

    await runtime.runTurn({ userId: 'user-a', sessionId: 'window-1', input: '查天气记待办' });
    await runtime.runTurn({ userId: 'user-a', sessionId: 'window-2', input: '写周报记待办' });

    const w1Todos = await runtime.getTodos('user-a', 'window-1');
    const w2Todos = await runtime.getTodos('user-a', 'window-2');

    expect(w1Todos.map((t) => t.title)).toEqual(['出门带伞']);
    expect(w2Todos.map((t) => t.title)).toEqual(['提交周报']);
    expect(w1Todos[0]?.id).toBe('t1');
    expect(w2Todos[0]?.id).toBe('t1');
  });

  it('persists and reloads sessions across runtime instances using SqliteSessionStore', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-sqlite-'));
    tempDirs.push(dir);

    const stores1 = createSqliteStores(dir);
    try {
      const rt1 = new AgentRuntime({
        llmProvider: new StubLLMProvider((req) => {
          const last = req.messages[req.messages.length - 1];
          if (last?.role === 'tool') return { content: '已记下带伞。' };
          return { toolCalls: [{ id: 'p1', name: 'todo', arguments: { action: 'add', title: '带伞' } }] };
        }),
        toolRegistry: makeRegistry(),
        sessionStore: stores1.sessionStore,
        traceSink: stores1.traceStore,
        traceReader: stores1.traceStore,
      });
      await rt1.runTurn({ userId: 'user-a', sessionId: 'win-1', input: '记住带伞' });
      await expect(rt1.runTurn({ userId: '../evil', sessionId: 'win-1', input: 'bad' })).rejects.toMatchObject({
        code: 'STORAGE_ERROR',
      });
    } finally {
      stores1.close();
    }

    const stores2 = createSqliteStores(dir);
    try {
      const rt2 = new AgentRuntime({
        llmProvider: new StubLLMProvider([{ content: '你有一条待办：带伞。' }]),
        toolRegistry: makeRegistry(),
        sessionStore: stores2.sessionStore,
        traceSink: stores2.traceStore,
        traceReader: stores2.traceStore,
      });

      const todos = await rt2.getTodos('user-a', 'win-1');
      expect(todos).toHaveLength(1);
      expect(todos[0]?.title).toBe('带伞');

      const sessions = await rt2.listSessions('user-a');
      expect(sessions.map((s) => s.sessionId)).toEqual(['win-1']);
      expect(rt2.getTraceSpans('win-1').length).toBeGreaterThanOrEqual(2);
    } finally {
      stores2.close();
    }
  });

  it('rejects same-session concurrent turn in reject mode and allows parallel different sessions', async () => {
    const mock = new StubLLMProvider([{ content: 'slow1', delayMs: 80 }, { content: 'slow2', delayMs: 80 }]);
    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      busyPolicy: 'reject',
    });

    const p1 = runtime.runTurn({ userId: 'user-a', sessionId: 'win-1', input: 'first' });
    await expect(runtime.runTurn({ userId: 'user-a', sessionId: 'win-1', input: 'second' })).rejects.toMatchObject({
      code: 'SESSION_BUSY',
    });

    const p2 = runtime.runTurn({ userId: 'user-a', sessionId: 'win-2', input: 'parallel' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('completed');
    expect(r2.status).toBe('completed');
  });

  it('aborts an in-flight turn cleanly via abortSession', async () => {
    const mock = new StubLLMProvider([{ content: 'too slow', delayMs: 300 }]);
    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
    });

    const turnPromise = runtime.runTurn({ userId: 'user-a', sessionId: 'win-abort', input: 'wait' });
    await new Promise((r) => setTimeout(r, 20));
    expect(runtime.abortSession('user-a', 'win-abort')).toBe(true);
    await expect(turnPromise).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('aborts a queued turn immediately without overlapping active and subsequent queued turns', async () => {
    const events: string[] = [];
    const mock = new StubLLMProvider(async (req) => {
      const label = req.messages.findLast((m) => m.role === 'user')?.content ?? 'x';
      events.push(`start:${label}`);
      await new Promise((r) => setTimeout(r, label === 'A' ? 90 : 20));
      events.push(`end:${label}`);
      return { content: `done:${label}` };
    });

    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      busyPolicy: 'queue',
    });

    const controllerB = new AbortController();
    const pA = runtime.runTurn({ userId: 'u1', sessionId: 'q1', input: 'A' });
    const pB = runtime.runTurn({ userId: 'u1', sessionId: 'q1', input: 'B', signal: controllerB.signal });
    const pC = runtime.runTurn({ userId: 'u1', sessionId: 'q1', input: 'C' });

    await new Promise((r) => setTimeout(r, 20));
    controllerB.abort();

    await expect(pB).rejects.toMatchObject({ code: 'ABORTED' });
    const [rA, rC] = await Promise.all([pA, pC]);
    expect(rA.finalAnswer).toBe('done:A');
    expect(rC.finalAnswer).toBe('done:C');
    expect(events).toEqual(['start:A', 'end:A', 'start:C', 'end:C']);
  });

  it('locks compactSessionNow so it returns SESSION_BUSY during an active turn', async () => {
    const mock = new StubLLMProvider([{ content: 'busy', delayMs: 80 }]);
    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      busyPolicy: 'reject',
    });

    const p1 = runtime.runTurn({ userId: 'u1', sessionId: 'cmp-lock', input: 'hello' });
    await expect(runtime.compactSessionNow('u1', 'cmp-lock')).rejects.toMatchObject({
      code: 'SESSION_BUSY',
    });
    await p1;
  });

  it('supports atomic session rename (migrating traces), delete cascade, and context inspection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-ops-'));
    tempDirs.push(dir);
    const stores = createSqliteStores(dir);

    try {
      const runtime = new AgentRuntime({
        llmProvider: new StubLLMProvider([{ content: 'hello world' }]),
        toolRegistry: makeRegistry(),
        sessionStore: stores.sessionStore,
        traceSink: stores.traceStore,
        traceReader: stores.traceStore,
      });

      await runtime.runTurn({ userId: 'u1', sessionId: 'old-win', input: 'hi' });
      expect(runtime.getTraceSpans('old-win').length).toBeGreaterThan(0);

      await runtime.renameSession('u1', 'old-win', 'new-win');
      const listed = await runtime.listSessions('u1');
      expect(listed.map((s) => s.sessionId)).toEqual(['new-win']);
      expect(runtime.getTraceSpans('new-win').length).toBeGreaterThan(0);
      expect(runtime.getTraceSpans('old-win')).toHaveLength(0);

      const inspection = await runtime.inspectContext('u1', 'new-win');
      expect(inspection.frozenPrefixStable).toBe(true);
      expect(inspection.systemTokens).toBeGreaterThan(0);
      expect(inspection.toolsTokens).toBeGreaterThan(0);
      expect(inspection.activeTurns).toBe(1);

      const descriptors = runtime.getToolDescriptors();
      expect(descriptors.map((d) => d.name)).toEqual(['calculator', 'todo', 'weather']);

      expect(await runtime.deleteSession('u1', 'new-win')).toBe(true);
      expect(await runtime.listSessions('u1')).toHaveLength(0);
      expect(runtime.getTraceSpans('new-win')).toHaveLength(0);
    } finally {
      stores.close();
    }
  });

  it('supports direct SqliteSessionStore constructor convenience overload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-solo-'));
    tempDirs.push(dir);
    const store = new SqliteSessionStore(dir);
    try {
      const s = await store.getOrCreate('u1', 'solo');
      expect(s.version).toBe(1);
    } finally {
      store.close();
    }
  });
});
