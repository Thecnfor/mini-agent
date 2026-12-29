/**
 * L1 前端模型回放（MBT）：ui_switch.qnt → LatestGate（会话切换 latest-wins）
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { z } from 'zod';
import { defineDriver, run, stateCheck } from '@firfi/quint-connect';
import { LatestGate } from '../../src/cli/state/latest-gate.js';

const quintBin = path.resolve('node_modules/.bin/quint');
const SPEC = path.resolve('spec/quint/ui_switch.qnt');

const pickInt = z.union([z.number(), z.bigint()]).transform((v) => Number(v));

interface SwitchState {
  nextToken: number;
  current: number;
  lastCommittedToken: number;
  pending: number[];
  acceptedCompletions: number;
  staleCompletions: number;
}

function createSwitchDriver(seen: Set<string>) {
  let gate = new LatestGate();
  const pending = new Set<number>();
  const targets = new Map<number, number>();
  let current = 0;
  let lastCommittedToken = 0;
  let acceptedCompletions = 0;
  let staleCompletions = 0;

  return {
    init() {
      gate = new LatestGate();
      pending.clear();
      targets.clear();
      current = 0;
      lastCommittedToken = 0;
      acceptedCompletions = 0;
      staleCompletions = 0;
      seen.add('init');
    },
    startSwitch({ target }: { target: number }) {
      seen.add('startSwitch');
      const token = gate.issue();
      targets.set(token, target);
      pending.add(token);
    },
    completeLatest({ tok }: { tok: number }) {
      seen.add('completeLatest');
      if (!pending.has(tok)) throw new Error(`completeLatest(${tok}): not pending`);
      if (!gate.isCurrent(tok)) throw new Error(`completeLatest(${tok}): expected latest token`);
      pending.delete(tok);
      current = targets.get(tok)!;
      lastCommittedToken = tok;
      acceptedCompletions += 1;
    },
    completeStale({ tok }: { tok: number }) {
      seen.add('completeStale');
      if (!pending.has(tok)) throw new Error(`completeStale(${tok}): not pending`);
      if (gate.isCurrent(tok)) throw new Error(`completeStale(${tok}): unexpectedly current`);
      pending.delete(tok);
      staleCompletions += 1;
    },
    getState(): SwitchState {
      return {
        nextToken: gate.latest,
        current,
        lastCommittedToken,
        pending: [...pending].sort((a, b) => a - b),
        acceptedCompletions,
        staleCompletions,
      };
    },
  };
}

function makeDriver(seen: Set<string>) {
  return defineDriver(
    {
      init: {},
      startSwitch: { target: pickInt },
      completeLatest: { tok: pickInt },
      completeStale: { tok: pickInt },
    },
    () => createSwitchDriver(seen),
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

function deserializeState(raw: unknown): SwitchState {
  const r = raw as Record<string, unknown>;
  const pendingRaw = field(r, 'pending');
  let pending: number[] = [];
  if (Array.isArray(pendingRaw)) pending = pendingRaw.map((x) => Number(x)).sort((a, b) => a - b);
  else if (pendingRaw instanceof Set) pending = [...pendingRaw].map((x) => Number(x)).sort((a, b) => a - b);
  return {
    nextToken: Number(field(r, 'nextToken')),
    current: Number(field(r, 'current')),
    lastCommittedToken: Number(field(r, 'lastCommittedToken')),
    pending,
    acceptedCompletions: Number(field(r, 'acceptedCompletions')),
    staleCompletions: Number(field(r, 'staleCompletions')),
  };
}

describe('MBT：ui_switch.qnt 回放 LatestGate', () => {
  it('随机 trace 回放：latest-wins 与旧回包忽略语义和模型一致', async () => {
    const seen = new Set<string>();
    const result = await run({
      spec: SPEC,
      nTraces: 12,
      maxSteps: 8,
      maxSamples: 200,
      seed: '5',
      backend: 'typescript',
      quintBin,
      driver: makeDriver(seen),
      stateCheck: stateCheck(deserializeState, (spec, impl) =>
        JSON.stringify(spec) === JSON.stringify(impl),
      ),
    });
    expect(result.tracesReplayed).toBeGreaterThan(0);
    for (const required of ['startSwitch', 'completeLatest', 'completeStale']) {
      expect(seen.has(required), `trace 未覆盖 ${required}`).toBe(true);
    }
  }, 180000);
});
