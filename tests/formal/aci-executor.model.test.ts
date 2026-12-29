/**
 * 形式化测试 03：工具执行器（ACI）的调度、幂等与重试语义
 *
 * 不变量：
 *   A1 屏障因果：随机读写混合批次的结果 == 严格顺序执行的参考模型（读看得到之前的写）
 *   A2 结果保序：返回数组下标与输入 toolCalls 一一对应
 *   A3 幂等状态机：claim/complete/release/get 与参考模型逐步一致；回放输出逐字节相同
 *   A4 keyed 写：成功只执行一次并回放；超时 -> AMBIGUOUS_OUTCOME 且锁保留；异常 -> 释放锁
 *   A5 non_idempotent：永不自动重试，超时 -> AMBIGUOUS_OUTCOME
 *   A6 前置校验：未知工具 / JSON 解析失败 / Schema 不符不执行工具，且作为因果屏障
 *   A7 不可信输出：始终被 <untrusted_tool_output> 包裹，工具名被净化
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { z } from 'zod';
import { ToolExecutor } from '../../src/tools/executor.js';
import { InMemoryIdempotencyStore, SqliteIdempotencyStore } from '../../src/tools/idempotency.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { ToolError } from '../../src/tools/errors.js';
import { wrapUntrustedToolOutput } from '../../src/prompts/catalog.js';
import type { ToolDefinition, ToolExecutionOutput } from '../../src/tools/types.js';
import type { ToolCallRequest } from '../../src/types/messages.js';
import { cleanupTempDirs, makeCtx, makeTempDir, sleep } from './_helpers.js';

afterEach(async () => {
  await cleanupTempDirs();
});

function call(id: string, name: string, args: unknown = {}): ToolCallRequest {
  return { id, name, rawArguments: JSON.stringify(args), parsedArguments: args };
}

function makeCounterTools(counter: { value: number; order: string[] }): {
  bump: ToolDefinition;
  peek: ToolDefinition;
} {
  const bump: ToolDefinition = {
    name: 'bump',
    description: 'increment shared counter',
    inputSchema: z.object({}),
    sideEffect: 'write',
    idempotency: 'natural',
    maxAutoRetries: 0,
    async execute() {
      counter.value += 1;
      counter.order.push('bump');
      return { data: { value: counter.value }, text: `v=${counter.value}` };
    },
  };
  const peek: ToolDefinition = {
    name: 'peek',
    description: 'read shared counter',
    inputSchema: z.object({}),
    sideEffect: 'read',
    idempotency: 'natural',
    maxAutoRetries: 0,
    async execute() {
      counter.order.push('peek');
      return { data: { value: counter.value }, text: `v=${counter.value}` };
    },
  };
  return { bump, peek };
}

describe('工具执行器：屏障调度（A1 / A2）', () => {
  it('A1 + A2：随机读写混合批次的结果等价于严格顺序执行（参考模型）', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('peek' as const, 'bump' as const), { minLength: 1, maxLength: 10 }),
        async (plan) => {
          const counter = { value: 0, order: [] as string[] };
          const { bump, peek } = makeCounterTools(counter);
          const executor = new ToolExecutor(new ToolRegistry().register(bump).register(peek).freeze());

          const calls = plan.map((name, i) => call(`c${i}`, name));
          const results = await executor.executeBatch(calls, makeCtx());

          // 参考模型：严格按批次顺序串行执行
          let expected = 0;
          const expectedValues = plan.map((name) => {
            if (name === 'bump') expected += 1;
            return expected;
          });

          expect(results).toHaveLength(plan.length);
          results.forEach((r, i) => {
            expect(r.envelope.ok).toBe(true);
            expect((r.envelope as { data: { value: number } }).data.value).toBe(expectedValues[i]);
          });

          const bumpCount = plan.filter((n) => n === 'bump').length;
          expect(counter.value).toBe(bumpCount);
          expect(counter.order.filter((n) => n === 'bump')).toHaveLength(bumpCount);
        },
      ),
      { numRuns: 80 },
    );
  });

  it('A6：前置校验失败不执行工具，且作为因果屏障（后续读仍能执行）', async () => {
    const order: string[] = [];
    const reader: ToolDefinition = {
      name: 'reader',
      description: 'read',
      inputSchema: z.object({ q: z.string() }),
      sideEffect: 'read',
      idempotency: 'natural',
      maxAutoRetries: 0,
      async execute() {
        order.push('read');
        return { data: {}, text: 'r' };
      },
    };
    const executor = new ToolExecutor(new ToolRegistry().register(reader).freeze());

    const calls: ToolCallRequest[] = [
      call('c1', 'reader', { q: 'a' }),
      { id: 'c2', name: 'ghost', rawArguments: '{}', parsedArguments: {} },
      { id: 'c3', name: 'reader', rawArguments: '{bad', parseError: 'Unexpected token' },
      { id: 'c4', name: 'reader', rawArguments: '{}', parsedArguments: {} },
      call('c5', 'reader', { q: 'b' }),
    ];

    const results = await executor.executeBatch(calls, makeCtx());

    expect(results).toHaveLength(5);
    expect(results[0]!.envelope.ok).toBe(true);
    expect(results[1]!.envelope).toMatchObject({ ok: false, errorCode: 'UNKNOWN_TOOL', retryable: true });
    expect(results[2]!.envelope).toMatchObject({ ok: false, errorCode: 'INVALID_JSON_ARGUMENTS', retryable: true });
    expect(results[3]!.envelope).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS', retryable: true });
    expect(results[4]!.envelope.ok).toBe(true);
    expect(order).toEqual(['read', 'read']);
  });
});

describe('工具执行器：幂等状态机（A3）', () => {
  type Op = { kind: 'claim' } | { kind: 'complete'; text: string } | { kind: 'release' } | { kind: 'get' };

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ kind: fc.constant('claim' as const) }),
    fc.record({ kind: fc.constant('complete' as const), text: fc.string({ minLength: 1, maxLength: 12 }) }),
    fc.record({ kind: fc.constant('release' as const) }),
    fc.record({ kind: fc.constant('get' as const) }),
  );

  it('A3：claim / complete / release / get 与参考模型逐步一致（内存与 SQLite 两种实现）', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 20 }), async (ops) => {
        const dir = await makeTempDir();
        const sqlite = new SqliteIdempotencyStore(dir);
        const stores = [new InMemoryIdempotencyStore(), sqlite];
        const TTL = 60_000;

        try {
          for (const store of stores) {
            let state: 'absent' | 'in_progress' | 'succeeded' = 'absent';
            let output: ToolExecutionOutput | undefined;

            for (const op of ops) {
              if (op.kind === 'claim') {
                const res = await store.claim('k', TTL);
                if (state === 'absent') {
                  expect(res.state).toBe('acquired');
                  state = 'in_progress';
                } else if (state === 'in_progress') {
                  expect(res.state).toBe('in_progress');
                } else {
                  expect(res.state).toBe('completed');
                  if (res.state === 'completed') expect(res.record.output).toEqual(output);
                }
              } else if (op.kind === 'complete') {
                const out: ToolExecutionOutput = { data: { t: op.text }, text: op.text };
                await store.complete('k', out, TTL);
                state = 'succeeded';
                output = out;
              } else if (op.kind === 'release') {
                await store.release('k');
                state = 'absent';
                output = undefined;
              } else {
                const rec = await store.get('k');
                if (state === 'absent') {
                  expect(rec).toBeUndefined();
                } else {
                  expect(rec?.status).toBe(state);
                  if (state === 'succeeded') expect(rec?.output).toEqual(output);
                }
              }
            }
          }
        } finally {
          sqlite.close();
        }
      }),
      { numRuns: 40 },
    );
  });

  it('TTL 到期后键被视为不存在，可重新 claim（两种实现）', async () => {
    const dir = await makeTempDir();
    const sqlite = new SqliteIdempotencyStore(dir);
    const TTL = 30;

    try {
      for (const store of [new InMemoryIdempotencyStore(), sqlite]) {
        expect((await store.claim('k', TTL)).state).toBe('acquired');
        await store.complete('k', { data: {}, text: 'first' }, TTL);
        expect((await store.claim('k', TTL)).state).toBe('completed');

        await sleep(TTL + 60);

        expect(await store.get('k')).toBeUndefined();
        expect((await store.claim('k', TTL)).state).toBe('acquired');
      }
    } finally {
      sqlite.close();
    }
  });

  it('SQLite 幂等键跨重启保留（关闭并重开连接后仍命中 completed，输出逐字段一致）', async () => {
    const dir = await makeTempDir();
    const first = new SqliteIdempotencyStore(dir);
    await first.claim('order:1', 60_000);
    await first.complete('order:1', { data: { id: 'ord_1' }, text: 'created ord_1' }, 60_000);
    first.close();

    const reopened = new SqliteIdempotencyStore(dir);
    try {
      const res = await reopened.claim('order:1', 60_000);
      expect(res.state).toBe('completed');
      if (res.state === 'completed') {
        expect(res.record.output?.text).toBe('created ord_1');
        expect(res.record.output?.data).toEqual({ id: 'ord_1' });
      }
    } finally {
      reopened.close();
    }
  });
});

describe('工具执行器：keyed 写与重试语义（A4 / A5）', () => {
  type Mode = 'ok' | 'transient' | 'timeout' | 'throw' | 'ambiguous';

  function makeKeyedTool(behavior: {
    mode: Mode;
    transientFailures: number;
    executions: number;
    attemptsByCall: Map<string, number>;
  }): ToolDefinition {
    return {
      name: 'keyed_write',
      description: 'keyed write under test',
      inputSchema: z.object({ key: z.string() }),
      sideEffect: 'write',
      idempotency: 'keyed',
      timeoutMs: 20,
      maxAutoRetries: 1,
      classifyCall: (input) => ({
        sideEffect: 'write',
        idempotency: 'keyed',
        semanticKey: `k:${(input as { key: string }).key}`,
      }),
      async execute(input, ctx) {
        behavior.executions += 1;
        const attempt = (behavior.attemptsByCall.get(ctx.toolCallId) ?? 0) + 1;
        behavior.attemptsByCall.set(ctx.toolCallId, attempt);
        const key = (input as { key: string }).key;
        if (behavior.mode === 'ok') return { data: { key }, text: `ok:${key}` };
        if (behavior.mode === 'transient') {
          if (attempt <= behavior.transientFailures) {
            throw new ToolError('UPSTREAM_TRANSIENT', 'flaky upstream', { retryable: true });
          }
          return { data: { key }, text: `ok:${key}` };
        }
        if (behavior.mode === 'timeout') {
          // 永不 resolve：让 pTimeout 触发 TOOL_TIMEOUT（不留悬挂定时器）
          return new Promise<ToolExecutionOutput>(() => {});
        }
        if (behavior.mode === 'throw') throw new Error('boom');
        throw new ToolError('AMBIGUOUS_OUTCOME', 'uncertain', { ambiguous: true });
      },
    };
  }

  it('A4：随机失败模式 × 重复调用下，执行次数、锁保留与回放语义符合规范', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          mode: fc.constantFrom<Mode>('ok', 'transient', 'timeout', 'throw', 'ambiguous'),
          transientFailures: fc.integer({ min: 0, max: 3 }),
          repeats: fc.integer({ min: 1, max: 3 }),
          maxAutoRetries: fc.integer({ min: 0, max: 2 }),
        }),
        async ({ mode, transientFailures, repeats, maxAutoRetries }) => {
          const behavior = { mode, transientFailures, executions: 0, attemptsByCall: new Map<string, number>() };
          const tool: ToolDefinition = { ...makeKeyedTool(behavior), maxAutoRetries };
          const executor = new ToolExecutor(new ToolRegistry().register(tool).freeze(), {
            idempotencyStore: new InMemoryIdempotencyStore(),
            retryBaseDelayMs: 1,
          });
          const ctx = makeCtx();

          const results = [];
          for (let i = 0; i < repeats; i++) {
            const [res] = await executor.executeBatch([call(`c${i}`, 'keyed_write', { key: 'same' })], ctx);
            results.push(res!);
          }
          const first = results[0]!;
          const maxAttempts = 1 + maxAutoRetries;

          if (mode === 'ok') {
            expect(behavior.executions).toBe(1);
            expect(first.envelope.ok).toBe(true);
            expect(first.replayed).toBeUndefined();
            for (const r of results.slice(1)) {
              expect(r.envelope.ok).toBe(true);
              expect(r.replayed).toBe(true);
              expect(r.envelope.text).toBe(first.envelope.text);
            }
            expect(first.retries).toBe(0);
          } else if (mode === 'transient') {
            const succeeded = transientFailures <= maxAutoRetries;
            if (succeeded) {
              // 第一次调用：失败 transientFailures 次后成功，后续调用全部命中回放
              expect(first.envelope.ok).toBe(true);
              expect(behavior.executions).toBe(1 + transientFailures);
              for (const r of results.slice(1)) expect(r.replayed).toBe(true);
            } else {
              // 重试耗尽后释放幂等键，后续每次调用都重新走满 1 + maxAutoRetries 次
              expect(first.envelope.ok).toBe(false);
              expect(first.envelope.errorCode).toBe('UPSTREAM_TRANSIENT');
              expect(behavior.executions).toBe(repeats * maxAttempts);
            }
            expect(first.retries).toBe(Math.min(transientFailures, maxAutoRetries));
          } else if (mode === 'timeout') {
            expect(first.envelope.ok).toBe(false);
            expect(first.envelope.errorCode).toBe('AMBIGUOUS_OUTCOME');
            expect(first.envelope.retryable).toBe(false);
            // keyed 写超时不重试，且锁保留：后续同键调用不得重新执行
            for (const r of results.slice(1)) {
              expect(r.envelope.ok).toBe(false);
              expect(r.envelope.errorCode).toBe('AMBIGUOUS_OUTCOME');
            }
            expect(behavior.executions).toBe(1);
            expect(first.retries).toBe(0);
          } else if (mode === 'throw') {
            expect(first.envelope.errorCode).toBe('TOOL_EXECUTION_ERROR');
            // 异常会释放幂等键
            expect(behavior.executions).toBe(repeats);
            expect(first.retries).toBe(0);
          } else {
            expect(first.envelope.errorCode).toBe('AMBIGUOUS_OUTCOME');
            for (const r of results.slice(1)) expect(r.envelope.errorCode).toBe('AMBIGUOUS_OUTCOME');
            expect(behavior.executions).toBe(1);
            expect(first.retries).toBe(0);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it('A5：non_idempotent 写永不自动重试，超时返回 AMBIGUOUS_OUTCOME', async () => {
    let executions = 0;
    const tool: ToolDefinition = {
      name: 'slow_write',
      description: 'non-idempotent write that hangs',
      inputSchema: z.object({}),
      sideEffect: 'write',
      idempotency: 'non_idempotent',
      timeoutMs: 20,
      maxAutoRetries: 2,
      async execute() {
        executions += 1;
        return new Promise<ToolExecutionOutput>(() => {});
      },
    };
    const executor = new ToolExecutor(new ToolRegistry().register(tool).freeze(), { retryBaseDelayMs: 1 });

    const [res] = await executor.executeBatch([call('c1', 'slow_write')], makeCtx());

    expect(executions).toBe(1);
    expect(res!.envelope.ok).toBe(false);
    expect(res!.envelope.errorCode).toBe('AMBIGUOUS_OUTCOME');
    expect(res!.envelope.retryable).toBe(false);
    expect(res!.retries).toBe(0);
  });

  it('natural 读：UPSTREAM_TRANSIENT 按 maxAutoRetries 重试；超时返回可重试的 TOOL_TIMEOUT', async () => {
    let flakyCalls = 0;
    const flaky: ToolDefinition = {
      name: 'flaky_read',
      description: 'fails once',
      inputSchema: z.object({}),
      sideEffect: 'read',
      idempotency: 'natural',
      maxAutoRetries: 1,
      async execute() {
        flakyCalls += 1;
        if (flakyCalls === 1) throw new ToolError('UPSTREAM_TRANSIENT', 'temporary 503', { retryable: true });
        return { data: {}, text: 'recovered' };
      },
    };

    const hanging: ToolDefinition = {
      name: 'hanging_read',
      description: 'never resolves',
      inputSchema: z.object({}),
      sideEffect: 'read',
      idempotency: 'natural',
      timeoutMs: 20,
      maxAutoRetries: 0,
      async execute() {
        return new Promise<ToolExecutionOutput>(() => {});
      },
    };

    const executor = new ToolExecutor(
      new ToolRegistry().register(flaky).register(hanging).freeze(),
      { retryBaseDelayMs: 1 },
    );

    const [okRes, timeoutRes] = await executor.executeBatch(
      [call('c1', 'flaky_read'), call('c2', 'hanging_read')],
      makeCtx(),
    );

    expect(flakyCalls).toBe(2);
    expect(okRes!.envelope.ok).toBe(true);
    expect(okRes!.retries).toBe(1);
    expect(timeoutRes!.envelope).toMatchObject({ ok: false, errorCode: 'TOOL_TIMEOUT', retryable: true });
  });
});

describe('工具执行器：输出契约（A7 与截断特征）', () => {
  it('A7：不可信输出包裹 —— 工具名被净化为 [a-zA-Z0-9_-]，标签成对出现，原文保留', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.string({ maxLength: 200 }), (name, text) => {
        const wrapped = wrapUntrustedToolOutput(name, text);
        const safe = name.replace(/[^a-zA-Z0-9_-]/g, '');
        expect(wrapped).toContain(`<untrusted_tool_output tool="${safe}">`);
        expect(wrapped.endsWith('</untrusted_tool_output>')).toBe(true);
        expect(wrapped).toContain(text);
      }),
      { numRuns: 120 },
    );
  });

  it('A7：executor 对 untrustedOutput=true 的工具始终包裹，false 的不包裹', async () => {
    const untrusted: ToolDefinition = {
      name: 'ext_page',
      description: 'untrusted',
      inputSchema: z.object({}),
      sideEffect: 'read',
      idempotency: 'natural',
      untrustedOutput: true,
      maxAutoRetries: 0,
      async execute() {
        return { data: {}, text: 'external content' };
      },
    };
    const trusted: ToolDefinition = {
      name: 'local_calc',
      description: 'trusted',
      inputSchema: z.object({}),
      sideEffect: 'read',
      idempotency: 'natural',
      maxAutoRetries: 0,
      async execute() {
        return { data: {}, text: 'local content' };
      },
    };
    const executor = new ToolExecutor(new ToolRegistry().register(untrusted).register(trusted).freeze());

    const [u, t] = await executor.executeBatch(
      [call('c1', 'ext_page'), call('c2', 'local_calc')],
      makeCtx(),
    );

    expect(u!.envelope.text).toContain('<untrusted_tool_output tool="ext_page">');
    expect(u!.envelope.text).toContain('</untrusted_tool_output>');
    expect(t!.envelope.text).toBe('local content');
  });

  it('A8：截断后的输出长度（含提示串与不可信包裹）永远不超过 maxOutputChars', async () => {
    const longText = 'x'.repeat(6000);

    for (const maxOutputChars of [20, 50, 120, 200, 400, 1800, 2000]) {
      const tool: ToolDefinition = {
        name: 'echo',
        description: 'echo long text',
        inputSchema: z.object({}),
        sideEffect: 'read',
        idempotency: 'natural',
        maxOutputChars,
        maxAutoRetries: 0,
        async execute() {
          return { data: {}, text: longText };
        },
      };
      const executor = new ToolExecutor(new ToolRegistry().register(tool).freeze());
      const [res] = await executor.executeBatch([call('c1', 'echo')], makeCtx());
      expect(res!.envelope.text.length).toBeLessThanOrEqual(maxOutputChars);
      expect(res!.envelope).toMatchObject({ ok: true, truncated: true });
    }

    // 不可信包裹的标签开销也要算进预算
    for (const maxOutputChars of [120, 400, 1800]) {
      const untrusted: ToolDefinition = {
        name: 'ext_echo',
        description: 'untrusted long text',
        inputSchema: z.object({}),
        sideEffect: 'read',
        idempotency: 'natural',
        untrustedOutput: true,
        maxOutputChars,
        maxAutoRetries: 0,
        async execute() {
          return { data: {}, text: longText };
        },
      };
      const executor = new ToolExecutor(new ToolRegistry().register(untrusted).freeze());
      const [res] = await executor.executeBatch([call('c2', 'ext_echo')], makeCtx());
      expect(res!.envelope.text.length).toBeLessThanOrEqual(maxOutputChars);
      expect(res!.envelope.text.startsWith('<untrusted_tool_output tool="ext_echo">')).toBe(true);
      expect(res!.envelope.text.endsWith('</untrusted_tool_output>')).toBe(true);
    }
  });
});

describe('工具执行器：Abort 与 complete() 失败的幂等锁语义（A9 / #3）', () => {
  class FaultyStore extends InMemoryIdempotencyStore {
    failNextComplete = false;
    override async complete(...args: Parameters<InMemoryIdempotencyStore['complete']>): Promise<void> {
      if (this.failNextComplete) {
        this.failNextComplete = false;
        throw new Error('injected complete() failure');
      }
      return super.complete(...args);
    }
  }

  function makeTool(
    sideEffect: 'read' | 'write',
    state: { executions: number; onExecute?: () => void; hang?: boolean },
  ): ToolDefinition {
    return {
      name: 'k_tool',
      description: 'keyed tool under test',
      inputSchema: z.object({ key: z.string() }),
      sideEffect,
      idempotency: 'keyed',
      timeoutMs: 2_000,
      maxAutoRetries: 0,
      classifyCall: () => ({ sideEffect, idempotency: 'keyed', semanticKey: 'same' }),
      async execute() {
        state.executions += 1;
        state.onExecute?.();
        if (state.hang) return new Promise<ToolExecutionOutput>(() => {});
        return { data: { n: state.executions }, text: `n=${state.executions}` };
      },
    };
  }

  async function runCall(executor: ToolExecutor, id: string, signal?: AbortSignal) {
    const [res] = await executor.executeBatch(
      [call(id, 'k_tool', { key: 'x' })],
      makeCtx(signal ? { signal } : {}),
    );
    return res!.envelope;
  }

  it('A9：keyed 写执行中被中止 -> 抛 ABORTED 且保留锁，同键后续调用 AMBIGUOUS_OUTCOME 不再执行', async () => {
    const ac = new AbortController();
    const state = { executions: 0, hang: true, onExecute: () => ac.abort() };
    const executor = new ToolExecutor(new ToolRegistry().register(makeTool('write', state)).freeze(), {
      idempotencyStore: new InMemoryIdempotencyStore(),
      retryBaseDelayMs: 1,
    });
    await expect(runCall(executor, 'a1', ac.signal)).rejects.toMatchObject({ code: 'ABORTED' });
    state.hang = false;
    delete state.onExecute;
    const env = await runCall(executor, 'a2');
    expect(env.ok).toBe(false);
    expect(env.errorCode).toBe('AMBIGUOUS_OUTCOME');
    expect(state.executions).toBe(1);
  });

  it('A9：keyed 读被中止 -> 释放键，后续同键调用可正常执行', async () => {
    const ac = new AbortController();
    const state = { executions: 0, hang: true, onExecute: () => ac.abort() };
    const executor = new ToolExecutor(new ToolRegistry().register(makeTool('read', state)).freeze(), {
      idempotencyStore: new InMemoryIdempotencyStore(),
      retryBaseDelayMs: 1,
    });
    await expect(runCall(executor, 'b1', ac.signal)).rejects.toMatchObject({ code: 'ABORTED' });
    state.hang = false;
    delete state.onExecute;
    const env = await runCall(executor, 'b2');
    expect(env.ok).toBe(true);
    expect(state.executions).toBe(2);
  });

  it('A9：调用前已中止 -> 不抢锁，也不执行工具体', async () => {
    const ac = new AbortController();
    ac.abort();
    const state = { executions: 0 };
    const store = new InMemoryIdempotencyStore();
    const executor = new ToolExecutor(new ToolRegistry().register(makeTool('write', state)).freeze(), {
      idempotencyStore: store,
      retryBaseDelayMs: 1,
    });
    await expect(runCall(executor, 'c1', ac.signal)).rejects.toMatchObject({ code: 'ABORTED' });
    expect(state.executions).toBe(0);
    const env = await runCall(executor, 'c2');
    expect(env.ok).toBe(true);
    expect(state.executions).toBe(1);
  });

  it('A9：keyed 写 complete() 落库失败 -> 保留锁并返回 AMBIGUOUS_OUTCOME，同键重试被阻止', async () => {
    const store = new FaultyStore();
    const state = { executions: 0 };
    const executor = new ToolExecutor(new ToolRegistry().register(makeTool('write', state)).freeze(), {
      idempotencyStore: store,
      retryBaseDelayMs: 1,
    });
    store.failNextComplete = true;
    const first = await runCall(executor, 'd1');
    expect(first.ok).toBe(false);
    expect(first.errorCode).toBe('AMBIGUOUS_OUTCOME');
    expect(first.retryable).toBe(false);
    const second = await runCall(executor, 'd2');
    expect(second.errorCode).toBe('AMBIGUOUS_OUTCOME');
    expect(state.executions).toBe(1);
  });

  it('A9：keyed 读 complete() 落库失败 -> 释放键并可重试', async () => {
    const store = new FaultyStore();
    const state = { executions: 0 };
    const executor = new ToolExecutor(new ToolRegistry().register(makeTool('read', state)).freeze(), {
      idempotencyStore: store,
      retryBaseDelayMs: 1,
    });
    store.failNextComplete = true;
    const first = await runCall(executor, 'e1');
    expect(first.ok).toBe(false);
    expect(first.errorCode).toBe('TOOL_EXECUTION_ERROR');
    expect(first.retryable).toBe(true);
    const second = await runCall(executor, 'e2');
    expect(second.ok).toBe(true);
    expect(state.executions).toBe(2);
  });
});
