/**
 * L1 前端模型回放（MBT）：ui_interaction.qnt → XState 交互状态图 + 决策函数
 *
 * 回放真实实现：
 *   - 浮层状态由 src/cli/state/interaction-machine.ts 的 XState actor 承载；
 *   - Esc / Ctrl+C 决策调用 src/cli/state/interaction.ts 的 decideEscape / decideCtrlC；
 *   - busy / hasInput / exitArmed / exited 由驱动按真实调用的决策结果驱动并投影比对。
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { createActor, type Actor } from 'xstate';
import { z } from 'zod';
import { defineDriver, run, stateCheck } from '@firfi/quint-connect';
import {
  decideCtrlC,
  decideEscape,
  type OverlayKind,
} from '../../src/cli/state/interaction.js';
import {
  createInteractionMachine,
  type InteractionMachineEvent,
} from '../../src/cli/state/interaction-machine.js';

const quintBin = path.resolve('node_modules/.bin/quint');
const SPEC = path.resolve('spec/quint/ui_interaction.qnt');

interface InteractionState {
  overlay: string;
  exitArmed: boolean;
  busy: boolean;
  hasInput: boolean;
  exited: boolean;
  aborts: number;
}

function createInteractionDriver(seen: Set<string>) {
  let actor!: Actor<ReturnType<typeof createInteractionMachine>>;
  let exitArmed = false;
  let busy = false;
  let hasInput = false;
  let exited = false;
  let aborts = 0;

  const overlay = () => String(actor.getSnapshot().value) as OverlayKind;
  const send = (event: InteractionMachineEvent) => actor.send(event);

  function assertDecision(actual: string, expected: string, action: string) {
    if (actual !== expected) {
      throw new Error(`${action}: expected decision ${expected}, got ${actual}`);
    }
  }

  return {
    init() {
      actor = createActor(createInteractionMachine('none')).start();
      exitArmed = false;
      busy = false;
      hasInput = false;
      exited = false;
      aborts = 0;
      seen.add('init');
    },
    doOpen({ o }: { o: string }) {
      seen.add('doOpen');
      send({ type: 'OPEN', overlay: o as Exclude<OverlayKind, 'none'> });
    },
    doOpenIgnored({ o }: { o: string }) {
      seen.add('doOpenIgnored');
      const before = overlay();
      send({ type: 'OPEN', overlay: o as Exclude<OverlayKind, 'none'> });
      if (overlay() !== before) {
        throw new Error(`doOpenIgnored: overlay changed from ${before} to ${overlay()}`);
      }
    },
    closeOverlay() {
      seen.add('closeOverlay');
      send({ type: 'CLOSE' });
    },
    escapeCloseOverlay() {
      seen.add('escapeCloseOverlay');
      const decision = decideEscape(overlay(), { isBusy: busy, hasInput });
      assertDecision(decision.type, 'close_overlay', 'escapeCloseOverlay');
      send({ type: 'CLOSE' });
    },
    escapeAbort() {
      seen.add('escapeAbort');
      const decision = decideEscape(overlay(), { isBusy: busy, hasInput });
      assertDecision(decision.type, 'abort_active', 'escapeAbort');
      aborts += 1;
    },
    escapeClearInput() {
      seen.add('escapeClearInput');
      const decision = decideEscape(overlay(), { isBusy: busy, hasInput });
      assertDecision(decision.type, 'clear_input', 'escapeClearInput');
      hasInput = false;
    },
    escapeNoop() {
      seen.add('escapeNoop');
      const decision = decideEscape(overlay(), { isBusy: busy, hasInput });
      assertDecision(decision.type, 'noop', 'escapeNoop');
    },
    ctrlCAbort() {
      seen.add('ctrlCAbort');
      const decision = decideCtrlC({ overlay: overlay(), exitArmed }, { isBusy: busy, hasInput });
      assertDecision(decision.type, 'abort_active', 'ctrlCAbort');
      aborts += 1;
    },
    ctrlCClear() {
      seen.add('ctrlCClear');
      const decision = decideCtrlC({ overlay: overlay(), exitArmed }, { isBusy: busy, hasInput });
      assertDecision(decision.type, 'clear_input', 'ctrlCClear');
      hasInput = false;
    },
    ctrlCArm() {
      seen.add('ctrlCArm');
      const decision = decideCtrlC({ overlay: overlay(), exitArmed }, { isBusy: busy, hasInput });
      assertDecision(decision.type, 'arm_exit', 'ctrlCArm');
      exitArmed = true;
    },
    ctrlCExit() {
      seen.add('ctrlCExit');
      const decision = decideCtrlC({ overlay: overlay(), exitArmed }, { isBusy: busy, hasInput });
      assertDecision(decision.type, 'exit', 'ctrlCExit');
      exited = true;
    },
    exitTimeout() {
      seen.add('exitTimeout');
      exitArmed = false;
    },
    typeInput() {
      seen.add('typeInput');
      hasInput = true;
    },
    turnStart() {
      seen.add('turnStart');
      busy = true;
      hasInput = false;
    },
    turnSettled() {
      seen.add('turnSettled');
      busy = false;
    },
    getState(): InteractionState {
      return {
        overlay: overlay(),
        exitArmed,
        busy,
        hasInput,
        exited,
        aborts,
      };
    },
  };
}

function makeDriver(seen: Set<string>) {
  const noPicks = {};
  return defineDriver(
    {
      init: noPicks,
      doOpen: { o: z.string() },
      doOpenIgnored: { o: z.string() },
      closeOverlay: noPicks,
      escapeCloseOverlay: noPicks,
      escapeAbort: noPicks,
      escapeClearInput: noPicks,
      escapeNoop: noPicks,
      ctrlCAbort: noPicks,
      ctrlCClear: noPicks,
      ctrlCArm: noPicks,
      ctrlCExit: noPicks,
      exitTimeout: noPicks,
      typeInput: noPicks,
      turnStart: noPicks,
      turnSettled: noPicks,
    },
    () => createInteractionDriver(seen),
  );
}

function deserializeState(raw: unknown): InteractionState {
  const r = raw as Record<string, unknown>;
  return {
    overlay: String(r.overlay),
    exitArmed: Boolean(r.exitArmed),
    busy: Boolean(r.busy),
    hasInput: Boolean(r.hasInput),
    exited: Boolean(r.exited),
    aborts: Number(r.aborts),
  };
}

describe('MBT：ui_interaction.qnt 回放 XState 交互状态图与决策函数', () => {
  it('随机事件序列回放：浮层/焦点/退出状态与模型完全一致', async () => {
    const seen = new Set<string>();
    const result = await run({
      spec: SPEC,
      nTraces: 20,
      maxSteps: 10,
      maxSamples: 250,
      seed: '17',
      backend: 'typescript',
      quintBin,
      driver: makeDriver(seen),
      stateCheck: stateCheck(deserializeState, (spec, impl) =>
        JSON.stringify(spec) === JSON.stringify(impl),
      ),
    });
    expect(result.tracesReplayed).toBeGreaterThan(0);
    for (const required of [
      'doOpen',
      'doOpenIgnored',
      'closeOverlay',
      'escapeCloseOverlay',
      'escapeClearInput',
      'escapeAbort',
      'ctrlCArm',
      'ctrlCExit',
      'ctrlCAbort',
      'typeInput',
      'turnStart',
      'turnSettled',
    ]) {
      expect(seen.has(required), `trace 未覆盖 ${required}`).toBe(true);
    }
  }, 180000);
});
