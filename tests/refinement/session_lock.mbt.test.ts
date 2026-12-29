/**
 * L1 模型回放（MBT）：session_lock.qnt → SessionLockManager
 *
 * 用 @firfi/quint-connect 生成 Quint trace（quint run --mbt），逐 action 回放真实锁实现：
 *   - mode 由 init 的 nondet 选择映射到 SessionLockManager('queue' | 'reject')
 *   - requestFree / requestQueued / requestRejected 映射到 lock.run(...)
 *   - complete 映射到释放任务 Promise；abortRunning 映射到 lock.abort(...)
 *   - abortQueued 映射到 abort 排队者的 callerSignal
 * 每步之后比较 spec 状态（去掉内部 holder/queue）与实现投影：
 *   mode / busy(isBusy) / requested / completed / rejected / aborted。
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { z } from 'zod';
import { defineDriver, run, stateCheck } from '@firfi/quint-connect';
import { AgentError } from '../../src/types/errors.js';
import { SessionLockManager } from '../../src/session/lock.js';

const quintBin = path.resolve('node_modules/.bin/quint');
const SPEC = path.resolve('spec/quint/session_lock.qnt');
const USER = 'u1';
const SESSION = 's1';

const pickInt = z.union([z.number(), z.bigint()]).transform((v) => Number(v));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Pending {
  ctrl: AbortController;
  started: Deferred<void>;
  settled: Deferred<void>;
  finish: () => void;
}

interface LockState {
  mode: string;
  busy: boolean;
  requested: number[];
  completed: number[];
  rejected: number[];
  aborted: number[];
}

function toNums(v: unknown): number[] {
  if (Array.isArray(v)) return v.map((x) => Number(x));
  return [];
}

function createLockDriver(seen: Set<string>) {
  let lock: SessionLockManager | undefined;
  let mode = 'queue';
  let running: number | null = null;
  const pending = new Map<number, Pending>();
  const requested: number[] = [];
  const completed: number[] = [];
  const rejected: number[] = [];
  const aborted: number[] = [];
  const fatal: unknown[] = [];

  function launch(h: number): Pending {
    const ctrl = new AbortController();
    const started = deferred<void>();
    const settled = deferred<void>();
    let finish!: () => void;
    const entry: Pending = { ctrl, started, settled, finish: () => finish() };
    pending.set(h, entry);
    requested.push(h);
    const lk = lock!;
    lk.run(
      USER,
      SESSION,
      ctrl.signal,
      (signal) =>
        new Promise<void>((res, rej) => {
          finish = res;
          running = h;
          started.resolve();
          const onAbort = () => rej(new AgentError('ABORTED', 'task aborted'));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
    ).then(
      () => {
        completed.push(h);
        if (running === h) running = null;
        settled.resolve();
      },
      (err) => {
        const code = err instanceof AgentError ? err.code : 'UNKNOWN';
        if (code === 'SESSION_BUSY') rejected.push(h);
        else if (code === 'ABORTED') aborted.push(h);
        else fatal.push(err);
        if (running === h) running = null;
        settled.resolve();
      },
    );
    return entry;
  }

  return {
    init: async (picks: { m: string }) => {
      seen.add('init');
      seen.add(`mode:${picks.m}`);
      mode = picks.m;
      lock = new SessionLockManager(mode as 'queue' | 'reject');
      running = null;
      pending.clear();
      requested.length = 0;
      completed.length = 0;
      rejected.length = 0;
      aborted.length = 0;
      fatal.length = 0;
    },
    async requestFree(picks: { h: number }) {
      seen.add('requestFree');
      const h = picks.h;
      if (lock!.isBusy(USER, SESSION)) throw new Error(`requestFree(${h}) while busy`);
      const entry = launch(h);
      await entry.started.promise;
    },
    async requestQueued(picks: { h: number }) {
      seen.add('requestQueued');
      const h = picks.h;
      if (!lock!.isBusy(USER, SESSION)) throw new Error(`requestQueued(${h}) while idle`);
      launch(h); // 排队中，任务尚未开始，不等待 started
    },
    async requestRejected(picks: { h: number }) {
      seen.add('requestRejected');
      const h = picks.h;
      if (!lock!.isBusy(USER, SESSION)) throw new Error(`requestRejected(${h}) while idle`);
      requested.push(h);
      try {
        await lock!.run(USER, SESSION, undefined, async () => {
          throw new Error('rejected request must never execute');
        });
        throw new Error('expected SESSION_BUSY rejection');
      } catch (err) {
        if (err instanceof AgentError && err.code === 'SESSION_BUSY') {
          rejected.push(h);
        } else {
          throw err;
        }
      }
    },
    async complete(picks: { h: number }) {
      seen.add('complete');
      const h = picks.h;
      const entry = pending.get(h);
      if (!entry) throw new Error(`complete(${h}): no pending entry`);
      await entry.started.promise;
      entry.finish();
      await entry.settled.promise;
    },
    async abortRunning(picks: { h: number }) {
      seen.add('abortRunning');
      const h = picks.h;
      if (running !== h) throw new Error(`abortRunning(${h}): running is ${String(running)}`);
      if (!lock!.abort(USER, SESSION, 'aborted by test')) {
        throw new Error('lock.abort returned false');
      }
      await pending.get(h)!.settled.promise;
    },
    async abortQueued(picks: { h: number }) {
      seen.add('abortQueued');
      const h = picks.h;
      const entry = pending.get(h);
      if (!entry) throw new Error(`abortQueued(${h}): no pending entry`);
      entry.ctrl.abort();
      await entry.settled.promise;
    },
    getState(): LockState {
      for (const err of fatal) throw err;
      return {
        mode,
        busy: lock?.isBusy(USER, SESSION) ?? false,
        requested: [...requested],
        completed: [...completed],
        rejected: [...rejected],
        aborted: [...aborted],
      };
    },
  };
}

function makeLockDriver(seen: Set<string>) {
  return defineDriver(
    {
      init: { m: z.string() },
      requestFree: { h: pickInt },
      requestQueued: { h: pickInt },
      requestRejected: { h: pickInt },
      complete: { h: pickInt },
      abortRunning: { h: pickInt },
      abortQueued: { h: pickInt },
    },
    () => createLockDriver(seen),
  );
}

/** Quint 的 import 模块会给状态变量加 `<main>::<core>::` 前缀；兼容未加前缀与带前缀两种形态。 */
function field(r: Record<string, unknown>, name: string): unknown {
  if (name in r) return r[name];
  const suffix = `::${name}`;
  for (const [key, value] of Object.entries(r)) {
    if (key.endsWith(suffix)) return value;
  }
  return undefined;
}

function deserializeState(raw: unknown): LockState {
  const r = raw as Record<string, unknown>;
  return {
    mode: String(field(r, 'mode')),
    busy: Boolean(field(r, 'busy')),
    requested: toNums(field(r, 'requested')),
    completed: toNums(field(r, 'completed')),
    rejected: toNums(field(r, 'rejected')),
    aborted: toNums(field(r, 'aborted')),
  };
}

describe('MBT：session_lock.qnt 回放 SessionLockManager', () => {
  it('随机 trace 回放：queue / reject 两种模式的状态与终态序列和模型一致', async () => {
    const seen = new Set<string>();
    const result = await run({
      spec: SPEC,
      nTraces: 24,
      maxSteps: 8,
      maxSamples: 200,
      seed: '2026',
      backend: 'typescript',
      quintBin,
      driver: makeLockDriver(seen),
      stateCheck: stateCheck(deserializeState, (spec, impl) =>
        JSON.stringify(spec) === JSON.stringify(impl),
      ),
    });
    expect(result.tracesReplayed).toBeGreaterThan(0);
    for (const required of [
      'mode:queue',
      'mode:reject',
      'requestFree',
      'requestQueued',
      'requestRejected',
      'complete',
      'abortRunning',
      'abortQueued',
    ]) {
      expect(seen.has(required), `trace 未覆盖 ${required}`).toBe(true);
    }
  }, 180000);
});
