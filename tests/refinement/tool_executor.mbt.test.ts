/**
 * L1 模型回放（MBT）：tool_executor.qnt → ToolExecutor + InMemoryIdempotencyStore
 *
 * quint run --mbt 生成单键调用序列，经 @firfi/quint-connect 回放到真实执行器：
 *   - init 的 kind 选择工具分类（keyed 写 / keyed 读 / 非幂等写）
 *   - callSucceed / callTimeout / callError / callAmbiguousError / callReplay / callBlocked
 *     分别把桩工具的行为设为对应模式，再走一次 executor.executeBatch
 *   - 每步之后比较：keyState（store.get 观察）、keyOutput、attempts（工具体调用次数）、
 *     nextSeq、lastOutcome（由 ToolResultEnvelope 映射）、lastReturnedOutput、outcomes 序列。
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { z } from 'zod';
import { defineDriver, run, stateCheck } from '@firfi/quint-connect';
import { ToolExecutor } from '../../src/tools/executor.js';
import { InMemoryIdempotencyStore } from '../../src/tools/idempotency.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { ToolError } from '../../src/tools/errors.js';
import type { ToolDefinition, ToolExecutionOutput, ToolIdempotency } from '../../src/tools/types.js';
import type { ToolResultEnvelope } from '../../src/types/messages.js';
import { makeCtx } from '../formal/_helpers.js';

const quintBin = path.resolve('node_modules/.bin/quint');
const SPEC = path.resolve('spec/quint/tool_executor.qnt');

type ToolKind = 'keyed_write' | 'keyed_read' | 'nonidempotent_write';
type Behavior = 'ok' | 'timeout' | 'error' | 'ambiguous' | 'abort' | 'completeFail';

/** 可注入 complete() 失败的幂等存储包装器（#3 故障注入）。 */
class FaultyIdempotencyStore extends InMemoryIdempotencyStore {
  failNextComplete = false;
  override async complete(...args: Parameters<InMemoryIdempotencyStore['complete']>): Promise<void> {
    if (this.failNextComplete) {
      this.failNextComplete = false;
      throw new Error('injected complete() failure');
    }
    return super.complete(...args);
  }
}

interface ExecState {
  kind: string;
  keyState: string;
  keyOutput: number;
  attempts: number;
  nextSeq: number;
  lastOutcome: string;
  lastReturnedOutput: number;
  outcomes: string[];
}

const TOOL_NAMES: Record<ToolKind, string> = {
  keyed_write: 'k_write',
  keyed_read: 'k_read',
  nonidempotent_write: 'nonidem_write',
};

const OUTCOME_BY_CODE: Record<string, string> = {
  TOOL_TIMEOUT: 'timeout_retryable',
  UPSTREAM_AMBIGUOUS: 'ambiguous_error',
};

function classifyOutcome(env: ToolResultEnvelope): string {
  if (env.ok) return env.replayed ? 'replayed' : 'ok';
  if (env.errorCode === 'AMBIGUOUS_OUTCOME') {
    if (env.message?.includes('already in progress')) return 'ambiguous_busy';
    if (env.message?.includes('could not be recorded')) return 'ambiguous_complete';
    if (env.message?.includes('timed out')) return 'ambiguous_timeout';
  }
  if (env.errorCode && env.errorCode in OUTCOME_BY_CODE) return OUTCOME_BY_CODE[env.errorCode]!;
  return 'error';
}

function createExecutorDriver(seen: Set<string>) {
  let kind: ToolKind = 'keyed_write';
  let behavior: Behavior = 'ok';
  let executor!: ToolExecutor;
  let store!: FaultyIdempotencyStore;
  let abortController = new AbortController();
  let attempts = 0;
  let nextSeq = 1;
  let callCount = 0;
  let capturedKey: string | undefined;
  let snapshot: ExecState = {
    kind: 'keyed_write',
    keyState: 'absent',
    keyOutput: 0,
    attempts: 0,
    nextSeq: 1,
    lastOutcome: '',
    lastReturnedOutput: -1,
    outcomes: [],
  };

  async function refresh(lastOutcome: string, lastReturnedOutput: number): Promise<void> {
    let keyState = 'absent';
    let keyOutput = 0;
    if (kind !== 'nonidempotent_write' && capturedKey) {
      const record = await store.get(capturedKey);
      if (record) {
        keyState = record.status;
        const n = (record.output?.data as { n?: number } | undefined)?.n;
        keyOutput = typeof n === 'number' ? n : 0;
      }
    }
    snapshot = {
      kind,
      keyState,
      keyOutput,
      attempts,
      nextSeq,
      lastOutcome,
      lastReturnedOutput,
      outcomes: [...snapshot.outcomes, lastOutcome],
    };
  }

  function makeTool(): ToolDefinition {
    const idempotency: ToolIdempotency = kind === 'nonidempotent_write' ? 'non_idempotent' : 'keyed';
    const sideEffect = kind === 'keyed_read' ? 'read' : 'write';
    const name = TOOL_NAMES[kind];
    return {
      name,
      description: `mbt stub ${kind}`,
      inputSchema: z.object({ key: z.string() }),
      sideEffect,
      idempotency,
      timeoutMs: 25,
      maxAutoRetries: 0,
      ...(idempotency === 'keyed'
        ? {
            classifyCall: () => ({
              sideEffect,
              idempotency,
              semanticKey: 'same-key',
            }),
          }
        : {}),
      async execute(_input, ctx) {
        capturedKey ??= ctx.idempotencyKey;
        attempts += 1;
        const n = nextSeq;
        nextSeq += 1;
        if (behavior === 'abort') {
          abortController.abort();
          return new Promise<ToolExecutionOutput>(() => {});
        }
        if (behavior === 'timeout') {
          return new Promise<ToolExecutionOutput>(() => {});
        }
        if (behavior === 'error') {
          throw new ToolError('NON_AMBIGUOUS_ERROR', 'stub tool failed', { retryable: false });
        }
        if (behavior === 'ambiguous') {
          throw new ToolError('UPSTREAM_AMBIGUOUS', 'stub outcome uncertain', { ambiguous: true });
        }
        return { data: { n }, text: `n=${n}` };
      },
    };
  }

  async function perform(nextBehavior: Behavior): Promise<void> {
    behavior = nextBehavior;
    abortController = new AbortController();
    store.failNextComplete = nextBehavior === 'completeFail';
    const callId = `c${callCount++}`;
    const toolName = TOOL_NAMES[kind];
    let result;
    try {
      [result] = await executor.executeBatch(
        [
          {
            id: callId,
            name: toolName,
            rawArguments: JSON.stringify({ key: 'same-key' }),
            parsedArguments: { key: 'same-key' },
          },
        ],
        makeCtx({ signal: abortController.signal }),
      );
    } catch (err) {
      if (nextBehavior === 'abort' && err instanceof Error && (err as { code?: string }).code === 'ABORTED') {
        await refresh('aborted', -1);
        return;
      }
      throw err;
    }
    const env = result!.envelope;
    const lastOutcome = classifyOutcome(env);
    const data = env.data as { n?: number } | undefined;
    const lastReturnedOutput = env.ok && typeof data?.n === 'number' ? data.n : -1;
    await refresh(lastOutcome, lastReturnedOutput);
  }

  return {
    async init(picks: { k: string }) {
      seen.add('init');
      seen.add(`kind:${picks.k}`);
      kind = picks.k as ToolKind;
      behavior = 'ok';
      attempts = 0;
      nextSeq = 1;
      callCount = 0;
      capturedKey = undefined;
      snapshot = {
        kind,
        keyState: 'absent',
        keyOutput: 0,
        attempts: 0,
        nextSeq: 1,
        lastOutcome: '',
        lastReturnedOutput: -1,
        outcomes: [],
      };
      store = new FaultyIdempotencyStore();
      executor = new ToolExecutor(new ToolRegistry().register(makeTool()).freeze(), {
        idempotencyStore: store,
        retryBaseDelayMs: 1,
      });
    },
    async callSucceed() {
      seen.add('callSucceed');
      await perform('ok');
    },
    async callReplay() {
      seen.add('callReplay');
      await perform('ok');
    },
    async callBlocked() {
      seen.add('callBlocked');
      await perform('ok');
    },
    async callTimeout() {
      seen.add('callTimeout');
      await perform('timeout');
    },
    async callError() {
      seen.add('callError');
      await perform('error');
    },
    async callAmbiguousError() {
      seen.add('callAmbiguousError');
      await perform('ambiguous');
    },
    async callAbort() {
      seen.add('callAbort');
      await perform('abort');
    },
    async callCompleteError() {
      seen.add('callCompleteError');
      await perform('completeFail');
    },
    getState(): ExecState {
      return snapshot;
    },
  };
}

function deserializeState(raw: unknown): ExecState {
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): number => Number(v);
  return {
    kind: String(r.kind),
    keyState: String(r.keyState),
    keyOutput: num(r.keyOutput),
    attempts: num(r.attempts),
    nextSeq: num(r.nextSeq),
    lastOutcome: String(r.lastOutcome),
    lastReturnedOutput: num(r.lastReturnedOutput),
    outcomes: Array.isArray(r.outcomes) ? r.outcomes.map(String) : [],
  };
}

describe('MBT：tool_executor.qnt 回放 ToolExecutor 幂等协议', () => {
  it('随机 trace 回放：keyed 读写与非幂等写的键状态/输出/调用次数与模型一致', async () => {
    const seen = new Set<string>();
    const result = await run({
      spec: SPEC,
      nTraces: 40,
      maxSteps: 12,
      maxSamples: 300,
      seed: '11',
      backend: 'typescript',
      quintBin,
      driver: defineDriver(
        {
          init: { k: z.string() },
          callSucceed: {},
          callReplay: {},
          callBlocked: {},
          callTimeout: {},
          callError: {},
          callAmbiguousError: {},
          callAbort: {},
          callCompleteError: {},
        },
        () => createExecutorDriver(seen),
      ),
      stateCheck: stateCheck(
        deserializeState,
        (spec, impl) => JSON.stringify(spec) === JSON.stringify(impl),
      ),
    });
    expect(result.tracesReplayed).toBeGreaterThan(0);
    for (const required of [
      'kind:keyed_write',
      'kind:keyed_read',
      'kind:nonidempotent_write',
      'callSucceed',
      'callReplay',
      'callBlocked',
      'callTimeout',
      'callError',
      'callAmbiguousError',
      'callAbort',
      'callCompleteError',
    ]) {
      expect(seen.has(required), `trace 未覆盖 ${required}`).toBe(true);
    }
  }, 240000);
});
