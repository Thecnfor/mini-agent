/**
 * L0 前端交互不变量（fast-check + @xstate/graph）
 *
 * 覆盖：
 *   1. XState 状态图与纯 reducer（reduceOverlay）在随机事件序列下完全一致；
 *   2. 焦点互斥：composer / help / modal 三种 FocusState 唯一归属，非法状态不可表示；
 *   3. 浮层不会走进死胡同：任意非 none 浮层都能通过 CLOSE 回到 none 并恢复 Composer 焦点；
 *   4. Ctrl+C / Esc 决策满足优先级与退出确认约束；
 *   5. @xstate/graph 自动生成最短路径覆盖全部状态并回放真实 actor。
 */
import { createActor } from 'xstate';
import { getShortestPaths } from '@xstate/graph';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assertNever,
  decideCtrlC,
  decideEscape,
  deriveFocus,
  isComposerActive,
  isModalOverlay,
  isSlashPaletteActive,
  reduceOverlay,
  shouldEnableMouseTracking,
  type CtrlCDecision,
  type EscapeDecision,
  type FocusState,
  type OverlayEvent,
  type OverlayKind,
} from '../../src/cli/state/interaction.js';
import {
  createInteractionMachine,
  INTERACTION_EVENTS,
} from '../../src/cli/state/interaction-machine.js';

const OVERLAYS: OverlayKind[] = ['none', 'help', 'inspector', 'sessions', 'config', 'model'];
const TARGETS = ['help', 'inspector', 'sessions', 'config', 'model'] as const;

const overlayArb = fc.constantFrom(...OVERLAYS);
const overlayEventArb: fc.Arbitrary<OverlayEvent> = fc.oneof(
  fc.constantFrom(...TARGETS).map((overlay) => ({ type: 'OPEN' as const, overlay })),
  fc.constant({ type: 'CLOSE' as const }),
  fc.constant({ type: 'ESCAPE' as const }),
);

function describeDecision(decision: CtrlCDecision | EscapeDecision): string {
  switch (decision.type) {
    case 'abort_active':
    case 'clear_input':
    case 'arm_exit':
    case 'exit':
    case 'close_overlay':
    case 'noop':
      return decision.type;
    default:
      return assertNever(decision);
  }
}

describe('L0 前端：浮层/焦点/决策不变量', () => {
  it('U1：XState actor 与纯 reducer 在任意事件序列下一致，且非 none 时 OPEN 被忽略', () => {
    fc.assert(
      fc.property(overlayArb, fc.array(overlayEventArb, { maxLength: 40 }), (initial, events) => {
        const actor = createActor(createInteractionMachine(initial)).start();
        let reference: OverlayKind = initial;
        for (const event of events) {
          actor.send(event.type === 'OPEN' ? event : { type: 'CLOSE' });
          const machineEvent: OverlayEvent =
            event.type === 'OPEN' ? event : { type: 'CLOSE' };
          // ESCAPE 在 reducer 中等价于 CLOSE（仅用于无浮层时保持 none）
          reference = reduceOverlay(reference, machineEvent);
          if (event.type === 'ESCAPE') reference = 'none';
          expect(String(actor.getSnapshot().value)).toBe(reference);
          if (reference !== 'none') {
            // 阻塞式/帮助浮层：全局 OPEN 不得生效
            const before = String(actor.getSnapshot().value);
            actor.send({ type: 'OPEN', overlay: 'model' });
            expect(String(actor.getSnapshot().value)).toBe(before);
            reference = reduceOverlay(reference as OverlayKind, { type: 'OPEN', overlay: 'model' });
          }
        }
        actor.stop();
      }),
      { numRuns: 120 },
    );
  });

  it('U2：焦点唯一归属且不存在非法联合状态；Composer/Mouse/Slash 派生一致', () => {
    for (const overlay of OVERLAYS) {
      const focus: FocusState = deriveFocus(overlay);
      const surfaces: string[] = [];
      switch (focus.surface) {
        case 'composer':
          surfaces.push('composer');
          break;
        case 'help':
          surfaces.push('help');
          break;
        case 'modal':
          surfaces.push(`modal:${focus.overlay}`);
          break;
        default:
          assertNever(focus);
      }
      expect(surfaces).toHaveLength(1);
      expect(isComposerActive(overlay)).toBe(overlay === 'none');
      expect(shouldEnableMouseTracking(overlay)).toBe(overlay !== 'none');
      expect(isSlashPaletteActive(overlay, '/help')).toBe(overlay === 'none');
      if (overlay !== 'none' && overlay !== 'help') {
        expect(isModalOverlay(overlay)).toBe(true);
        expect(focus).toEqual({ surface: 'modal', overlay });
      }
    }
  });

  it('U3：不会走进死胡同——任意浮层都能 CLOSE 回到 none 并恢复输入焦点', () => {
    fc.assert(
      fc.property(overlayArb, fc.array(overlayEventArb, { maxLength: 30 }), (initial, events) => {
        const actor = createActor(createInteractionMachine(initial)).start();
        for (const event of events) actor.send(event.type === 'OPEN' ? event : { type: 'CLOSE' });
        const current = String(actor.getSnapshot().value);
        if (current !== 'none') {
          actor.send({ type: 'CLOSE' });
          expect(String(actor.getSnapshot().value)).toBe('none');
          expect(isComposerActive(String(actor.getSnapshot().value) as OverlayKind)).toBe(true);
        }
        actor.stop();
      }),
      { numRuns: 80 },
    );
  });

  it('U4：Ctrl+C 决策优先级（忙时只中止；对话态有输入先清空；连续两次确认才退出）', () => {
    fc.assert(
      fc.property(
        overlayArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (overlay, isBusy, hasInput, exitArmed) => {
          const decision = decideCtrlC({ overlay, exitArmed }, { isBusy, hasInput });
          if (isBusy) expect(decision.type).toBe('abort_active');
          else if (overlay === 'none' && hasInput) expect(decision.type).toBe('clear_input');
          else if (exitArmed) expect(decision.type).toBe('exit');
          else expect(decision.type).toBe('arm_exit');
          expect(describeDecision(decision)).not.toBe('');
        },
      ),
      { numRuns: 100 },
    );
  });

  it('U5：Esc 决策优先级（关浮层 > 中止 > 清空输入 > noop；浮层不可关闭时 noop 不卡死）', () => {
    fc.assert(
      fc.property(
        overlayArb,
        fc.boolean(),
        fc.boolean(),
        fc.option(fc.boolean(), { nil: undefined }),
        (overlay, isBusy, hasInput, canCloseOverlay) => {
          const decision = decideEscape(overlay, {
            isBusy,
            hasInput,
            ...(canCloseOverlay === undefined ? {} : { canCloseOverlay }),
          });
          if (overlay !== 'none') {
            expect(decision.type).toBe(canCloseOverlay === false ? 'noop' : 'close_overlay');
          } else if (isBusy) expect(decision.type).toBe('abort_active');
          else if (hasInput) expect(decision.type).toBe('clear_input');
          else expect(decision.type).toBe('noop');
          expect(describeDecision(decision)).not.toBe('');
        },
      ),
      { numRuns: 100 },
    );
  });

  it('U6：@xstate/graph 最短路径覆盖全部 6 个状态并回放真实 actor', () => {
    const machine = createInteractionMachine('none');
    const paths = getShortestPaths(machine, { events: [...INTERACTION_EVENTS] });
    const reached = new Set(paths.map((p) => String(p.state.value)));
    expect(reached).toEqual(new Set(OVERLAYS));
    for (const path of paths) {
      const actor = createActor(createInteractionMachine('none')).start();
      for (const step of path.steps) {
        if (step.event.type === 'xstate.init') continue;
        actor.send(step.event as { type: 'OPEN'; overlay: Exclude<OverlayKind, 'none'> } | { type: 'CLOSE' });
      }
      expect(String(actor.getSnapshot().value)).toBe(String(path.state.value));
      // 每条路径的终点都必须能回到对话态
      if (String(path.state.value) !== 'none') {
        actor.send({ type: 'CLOSE' });
        expect(String(actor.getSnapshot().value)).toBe('none');
      }
      actor.stop();
    }
  });
});
