import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ToolError } from '../src/tools/errors.js';
import { ToolExecutor } from '../src/tools/executor.js';
import { SqliteIdempotencyStore } from '../src/tools/idempotency.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { todoTool } from '../src/tools/todo.js';
import type { ToolDefinition } from '../src/tools/types.js';
import type { TodoItem } from '../src/types/messages.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTodoAccess() {
  const items: TodoItem[] = [];
  let seq = 1;
  return {
    list: () => [...items],
    add(title: string) {
      const item: TodoItem = { id: `t${seq++}`, title, status: 'open', createdAt: new Date().toISOString() };
      items.push(item);
      return { item, snapshot: [...items] };
    },
    complete(id: string) {
      const found = items.find((i) => i.id === id);
      if (found) found.status = 'done';
      return { item: found, snapshot: [...items] };
    },
    remove(id: string) {
      const idx = items.findIndex((i) => i.id === id);
      if (idx === -1) return { removed: false, snapshot: [...items] };
      items.splice(idx, 1);
      return { removed: true, snapshot: [...items] };
    },
  };
}

function makeBaseCtx(todoStore = makeTodoAccess()) {
  return {
    userId: 'u1',
    sessionId: 's1',
    turnId: 'turn1',
    traceId: 'tr1',
    signal: new AbortController().signal,
    getResource: <T>(k: string) => (k === 'todo' ? (todoStore as unknown as T) : undefined),
    todoStore,
  };
}

describe('ACI barrier scheduling, idempotency, retries, and untrusted output framing', () => {
  it('enforces causal barrier ordering for [todo.add, todo.list] in the same batch', async () => {
    const registry = new ToolRegistry().register(todoTool).freeze();
    const executor = new ToolExecutor(registry);
    const todoStore = makeTodoAccess();

    const results = await executor.executeBatch(
      [
        {
          id: 'c1',
          name: 'todo',
          rawArguments: '{"action":"add","title":"写测试"}',
          parsedArguments: { action: 'add', title: '写测试' },
        },
        {
          id: 'c2',
          name: 'todo',
          rawArguments: '{"action":"list"}',
          parsedArguments: { action: 'list' },
        },
      ],
      makeBaseCtx(todoStore),
    );

    expect(results[0]?.envelope.ok).toBe(true);
    expect(results[1]?.envelope.ok).toBe(true);
    expect(results[1]?.envelope.text).toContain('t1 写测试');
  });

  it('retries natural idempotent tools once on UPSTREAM_TRANSIENT and never retries non_idempotent timeouts', async () => {
    let transientCalls = 0;
    const flakyRead: ToolDefinition = {
      name: 'flaky_read',
      description: 'fails once transiently',
      inputSchema: z.object({}),
      sideEffect: 'read',
      idempotency: 'natural',
      maxAutoRetries: 1,
      async execute() {
        transientCalls += 1;
        if (transientCalls === 1) {
          throw new ToolError('UPSTREAM_TRANSIENT', 'temporary 503', { retryable: true });
        }
        return { data: { ok: true }, text: 'recovered' };
      },
    };

    let writeCalls = 0;
    const slowWrite: ToolDefinition = {
      name: 'slow_write',
      description: 'non-idempotent write that times out',
      inputSchema: z.object({}),
      sideEffect: 'write',
      idempotency: 'non_idempotent',
      timeoutMs: 25,
      maxAutoRetries: 2,
      async execute() {
        writeCalls += 1;
        await new Promise((r) => setTimeout(r, 120));
        return { data: {}, text: 'late' };
      },
    };

    const registry = new ToolRegistry().register(flakyRead).register(slowWrite).freeze();
    const executor = new ToolExecutor(registry, { retryBaseDelayMs: 5 });

    const [r1, r2] = await executor.executeBatch(
      [
        { id: 'f1', name: 'flaky_read', rawArguments: '{}', parsedArguments: {} },
        { id: 'w1', name: 'slow_write', rawArguments: '{}', parsedArguments: {} },
      ],
      makeBaseCtx(),
    );

    expect(transientCalls).toBe(2);
    expect(r1?.envelope).toMatchObject({ ok: true, text: 'recovered' });
    expect(r1?.retries).toBe(1);

    expect(writeCalls).toBe(1);
    expect(r2?.envelope).toMatchObject({ ok: false, errorCode: 'AMBIGUOUS_OUTCOME', retryable: false });
    expect(r2?.retries).toBe(0);
  });

  it('deduplicates keyed writes across executor restarts using SqliteIdempotencyStore', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-idem-'));
    tempDirs.push(dir);

    let executions = 0;
    const keyedWrite: ToolDefinition = {
      name: 'create_order',
      description: 'keyed write',
      inputSchema: z.object({ key: z.string() }),
      sideEffect: 'write',
      idempotency: 'keyed',
      classifyCall(input) {
        const key = (input as { key: string }).key;
        return { sideEffect: 'write', idempotency: 'keyed', semanticKey: `order:${key}` };
      },
      async execute(input) {
        executions += 1;
        const key = (input as { key: string }).key;
        return { data: { orderId: 'ord_1', key }, text: `created ord_1` };
      },
    };

    const registry = new ToolRegistry().register(keyedWrite).freeze();
    const store1 = new SqliteIdempotencyStore(dir);
    const exec1 = new ToolExecutor(registry, { idempotencyStore: store1 });
    const ctx = makeBaseCtx();
    const first = await exec1.executeBatch(
      [{ id: 'o1', name: 'create_order', rawArguments: '{"key":"abc"}', parsedArguments: { key: 'abc' } }],
      ctx,
    );
    store1.close();

    const store2 = new SqliteIdempotencyStore(dir);
    const exec2 = new ToolExecutor(registry, { idempotencyStore: store2 });
    const second = await exec2.executeBatch(
      [{ id: 'o2', name: 'create_order', rawArguments: '{"key":"abc"}', parsedArguments: { key: 'abc' } }],
      ctx,
    );
    store2.close();

    expect(executions).toBe(1);
    expect(first[0]?.replayed).toBeUndefined();
    expect(second[0]?.replayed).toBe(true);
    expect(second[0]?.envelope).toMatchObject({ ok: true, replayed: true, text: 'created ord_1' });
  });

  it('wraps untrusted tool outputs cleanly and keeps head+tail on truncation', async () => {
    const ext: ToolDefinition = {
      name: 'ext_page',
      description: 'untrusted external output',
      inputSchema: z.object({}),
      sideEffect: 'read',
      idempotency: 'natural',
      untrustedOutput: true,
      maxOutputChars: 140,
      async execute() {
        return { data: {}, text: `HEAD_${'x'.repeat(260)}_TAIL` };
      },
    };

    const registry = new ToolRegistry().register(ext).freeze();
    const executor = new ToolExecutor(registry);
    const [res] = await executor.executeBatch(
      [{ id: 'e1', name: 'ext_page', rawArguments: '{}', parsedArguments: {} }],
      makeBaseCtx(),
    );

    expect(res?.envelope.ok).toBe(true);
    expect(res?.envelope.text).toContain('<untrusted_tool_output tool="ext_page">');
    expect(res?.envelope.text).toContain('HEAD_');
    expect(res?.envelope.text).toContain('_TAIL');
    expect(res?.envelope.text).toContain('</untrusted_tool_output>');
  });

  it('locks keyed writes on TOOL_TIMEOUT with AMBIGUOUS_OUTCOME while still retrying UPSTREAM_TRANSIENT', async () => {
    let timeoutCalls = 0;
    const slowKeyedWrite: ToolDefinition = {
      name: 'keyed_order_timeout',
      description: 'keyed write that times out',
      inputSchema: z.object({ key: z.string() }),
      sideEffect: 'write',
      idempotency: 'keyed',
      timeoutMs: 25,
      maxAutoRetries: 2,
      classifyCall(input) {
        return {
          sideEffect: 'write',
          idempotency: 'keyed',
          semanticKey: `timeout:${(input as { key: string }).key}`,
        };
      },
      async execute() {
        timeoutCalls += 1;
        await new Promise((r) => setTimeout(r, 120));
        return { data: {}, text: 'late' };
      },
    };

    let transientCalls = 0;
    const transientKeyedWrite: ToolDefinition = {
      name: 'keyed_order_transient',
      description: 'keyed write failing transiently once before commit',
      inputSchema: z.object({ key: z.string() }),
      sideEffect: 'write',
      idempotency: 'keyed',
      maxAutoRetries: 1,
      classifyCall(input) {
        return {
          sideEffect: 'write',
          idempotency: 'keyed',
          semanticKey: `transient:${(input as { key: string }).key}`,
        };
      },
      async execute() {
        transientCalls += 1;
        if (transientCalls === 1) {
          throw new ToolError('UPSTREAM_TRANSIENT', 'temporary 503', { retryable: true });
        }
        return { data: { orderId: 'ord_2' }, text: 'created ord_2' };
      },
    };

    const registry = new ToolRegistry().register(slowKeyedWrite).register(transientKeyedWrite).freeze();
    const executor = new ToolExecutor(registry, { retryBaseDelayMs: 5 });
    const ctx = makeBaseCtx();

    const [t1, okTransient] = await executor.executeBatch(
      [
        { id: 'k1', name: 'keyed_order_timeout', rawArguments: '{"key":"k1"}', parsedArguments: { key: 'k1' } },
        { id: 'k2', name: 'keyed_order_transient', rawArguments: '{"key":"k2"}', parsedArguments: { key: 'k2' } },
      ],
      ctx,
    );

    expect(timeoutCalls).toBe(1);
    expect(t1?.retries).toBe(0);
    expect(t1?.envelope).toMatchObject({ ok: false, errorCode: 'AMBIGUOUS_OUTCOME', retryable: false });

    // Second call with the same key hits the retained in_progress lock without executing again.
    const [t2] = await executor.executeBatch(
      [{ id: 'k1b', name: 'keyed_order_timeout', rawArguments: '{"key":"k1"}', parsedArguments: { key: 'k1' } }],
      ctx,
    );
    expect(timeoutCalls).toBe(1);
    expect(t2?.envelope).toMatchObject({ ok: false, errorCode: 'AMBIGUOUS_OUTCOME', retryable: false });

    expect(transientCalls).toBe(2);
    expect(okTransient?.retries).toBe(1);
    expect(okTransient?.envelope).toMatchObject({ ok: true, text: 'created ord_2' });
  });
});
