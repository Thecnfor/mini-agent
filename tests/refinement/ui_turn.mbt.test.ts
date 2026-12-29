/**
 * L1 前端模型回放（MBT）：ui_turn.qnt → TurnGate（单会话 single-flight/FIFO/Abort/事件门控）
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { z } from 'zod';
import { defineDriver, run, stateCheck } from '@firfi/quint-connect';
import { TurnGate } from '../../src/cli/state/turn-gate.js';

const quintBin = path.resolve('node_modules/.bin/quint');
const SPEC = path.resolve('spec/quint/ui_turn.qnt');
const SID = 's1';

const pickInt = z.union([z.number(), z.bigint()]).transform((v) => Number(v));

interface TurnState {
  nextReqId: number;
  nextPrompt: number;
  activeId: number;
  activePrompt: number;
  abortedActive: boolean;
  queue: number[];
  started: number[];
  completed: number[];
  abortedPrompts: number[];
  steered: number[];
  dropped: number[];
  submitted: number[];
  liveOwner: number;
  acceptedEvents: number;
  staleAttempts: number;
  appliedStale: number;
}

function promptNum(prompt: string | null): number {
  if (!prompt) return 0;
  const n = Number(prompt.replace(/^p/, ''));
  if (!Number.isFinite(n)) throw new Error(`bad prompt id: ${prompt}`);
  return n;
}

function toNums(v: unknown): number[] {
  if (Array.isArray(v)) return v.map((x) => Number(x));
  return [];
}

function createTurnDriver(seen: Set<string>) {
  let gate = new TurnGate();
  let nextPrompt = 0;
  const dropped: number[] = [];
  const steered: number[] = [];
  const submitted: number[] = [];
  let acceptedEvents = 0;
  let staleAttempts = 0;
  let appliedStale = 0;

  const nextPromptStr = () => `p${nextPrompt}`;

  return {
    init() {
      gate = new TurnGate();
      nextPrompt = 0;
      dropped.length = 0;
      steered.length = 0;
      submitted.length = 0;
      acceptedEvents = 0;
      staleAttempts = 0;
      appliedStale = 0;
      seen.add('init');
    },
    submitIdle() {
      seen.add('submitIdle');
      nextPrompt += 1;
      const res = gate.submit(SID, `p${nextPrompt}`);
      if (res.kind !== 'started') throw new Error('submitIdle: expected started');
      submitted.push(nextPrompt);
    },
    submitBusy() {
      seen.add('submitBusy');
      nextPrompt += 1;
      const res = gate.submit(SID, `p${nextPrompt}`);
      if (res.kind !== 'queued') throw new Error('submitBusy: expected queued');
      submitted.push(nextPrompt);
    },
    delta({ rid }: { rid: number }) {
      seen.add('delta');
      if (!gate.acceptsEvent(SID, rid)) {
        throw new Error(`delta(${rid}): implementation rejected an event the model expects accepted`);
      }
      acceptedEvents += 1;
    },
    staleDelta({ rid }: { rid: number }) {
      seen.add('staleDelta');
      if (gate.acceptsEvent(SID, rid)) {
        appliedStale += 1;
        throw new Error(`staleDelta(${rid}): implementation accepted a stale event`);
      }
      staleAttempts += 1;
    },
    abort() {
      seen.add('abort');
      const res = gate.abort(SID);
      if (!res.aborted) throw new Error('abort: expected active turn');
      dropped.push(...res.droppedQueue.map((p) => promptNum(p)));
    },
    steer() {
      seen.add('steer');
      const taken = gate.consumeSteering(SID);
      if (taken.length === 0) throw new Error('steer: expected non-empty queue');
      steered.push(...taken.map((p) => promptNum(p)));
    },
    finishOkIdle() {
      seen.add('finishOkIdle');
      const rid = gate.snapshot(SID).activeId;
      if (!rid) throw new Error('finishOkIdle: no active turn');
      const res = gate.finish(SID, rid, false);
      if (!res.owned || res.next !== null) throw new Error('finishOkIdle: unexpected finish result');
    },
    finishOkDrain() {
      seen.add('finishOkDrain');
      const rid = gate.snapshot(SID).activeId;
      if (!rid) throw new Error('finishOkDrain: no active turn');
      const res = gate.finish(SID, rid, false);
      if (!res.owned || res.next === null) throw new Error('finishOkDrain: expected queued drain');
    },
    finishAbortedIdle() {
      seen.add('finishAbortedIdle');
      const rid = gate.snapshot(SID).activeId;
      if (!rid) throw new Error('finishAbortedIdle: no active turn');
      const res = gate.finish(SID, rid, true);
      if (!res.owned || res.next !== null) throw new Error('finishAbortedIdle: unexpected finish result');
    },
    finishAbortedDrain() {
      seen.add('finishAbortedDrain');
      const rid = gate.snapshot(SID).activeId;
      if (!rid) throw new Error('finishAbortedDrain: no active turn');
      const res = gate.finish(SID, rid, true);
      if (!res.owned || res.next === null) throw new Error('finishAbortedDrain: expected queued drain');
    },
    getState(): TurnState {
      const snap = gate.snapshot(SID);
      return {
        nextReqId: snap.nextRequestId,
        nextPrompt,
        activeId: snap.activeId,
        activePrompt: promptNum(snap.activePrompt),
        abortedActive: snap.abortedActive,
        queue: snap.queue.map((p) => promptNum(p)),
        started: snap.started.map((p) => promptNum(p)),
        completed: snap.completed.map((p) => promptNum(p)),
        abortedPrompts: snap.abortedPrompts.map((p) => promptNum(p)),
        steered: [...steered],
        dropped: [...dropped],
        submitted: [...submitted],
        liveOwner: snap.activeId,
        acceptedEvents,
        staleAttempts,
        appliedStale,
      };
    },
  };
}

function makeDriver(seen: Set<string>) {
  return defineDriver(
    {
      init: {},
      submitIdle: {},
      submitBusy: {},
      delta: { rid: pickInt },
      staleDelta: { rid: pickInt },
      abort: {},
      steer: {},
      finishOkIdle: {},
      finishOkDrain: {},
      finishAbortedIdle: {},
      finishAbortedDrain: {},
    },
    () => createTurnDriver(seen),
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

function deserializeState(raw: unknown): TurnState {
  const r = raw as Record<string, unknown>;
  return {
    nextReqId: Number(field(r, 'nextReqId')),
    nextPrompt: Number(field(r, 'nextPrompt')),
    activeId: Number(field(r, 'activeId')),
    activePrompt: Number(field(r, 'activePrompt')),
    abortedActive: Boolean(field(r, 'abortedActive')),
    queue: toNums(field(r, 'queue')),
    started: toNums(field(r, 'started')),
    completed: toNums(field(r, 'completed')),
    abortedPrompts: toNums(field(r, 'abortedPrompts')),
    steered: toNums(field(r, 'steered')),
    dropped: toNums(field(r, 'dropped')),
    submitted: toNums(field(r, 'submitted')),
    liveOwner: Number(field(r, 'liveOwner')),
    acceptedEvents: Number(field(r, 'acceptedEvents')),
    staleAttempts: Number(field(r, 'staleAttempts')),
    appliedStale: Number(field(r, 'appliedStale')),
  };
}

describe('MBT：ui_turn.qnt 回放 TurnGate', () => {
  it('随机 trace 回放：single-flight / FIFO / abort / 过期事件门控与模型一致', async () => {
    const seen = new Set<string>();
    const result = await run({
      spec: SPEC,
      nTraces: 24,
      maxSteps: 10,
      maxSamples: 250,
      seed: '23',
      backend: 'typescript',
      quintBin,
      driver: makeDriver(seen),
      stateCheck: stateCheck(deserializeState, (spec, impl) =>
        JSON.stringify(spec) === JSON.stringify(impl),
      ),
    });
    expect(result.tracesReplayed).toBeGreaterThan(0);
    for (const required of [
      'submitIdle',
      'submitBusy',
      'delta',
      'staleDelta',
      'abort',
      'steer',
      'finishOkIdle',
      'finishOkDrain',
      'finishAbortedIdle',
      'finishAbortedDrain',
    ]) {
      expect(seen.has(required), `trace 未覆盖 ${required}`).toBe(true);
    }
  }, 180000);
});
