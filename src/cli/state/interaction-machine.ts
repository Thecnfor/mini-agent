import { setup } from 'xstate';
import type { OverlayKind } from './interaction.js';

/**
 * 浮层/焦点交互状态图（XState v5）。
 * - none 为常规对话态（Composer 聚焦）；其余状态为全屏浮层。
 * - OPEN 只允许从 none 进入，其余状态屏蔽全局快捷键（与 App.tsx 输入路由一致）。
 * - CLOSE（Esc / Enter / 点击关闭 / 取消）从任意状态回到 none，保证不会卡死在浮层。
 */
export type OverlayEvent =
  | { type: 'OPEN'; overlay: Exclude<OverlayKind, 'none'> }
  | { type: 'CLOSE' };

export type InteractionMachineEvent = OverlayEvent;

export const INTERACTION_EVENTS: readonly InteractionMachineEvent[] = [
  { type: 'OPEN', overlay: 'help' },
  { type: 'OPEN', overlay: 'inspector' },
  { type: 'OPEN', overlay: 'sessions' },
  { type: 'OPEN', overlay: 'config' },
  { type: 'OPEN', overlay: 'model' },
  { type: 'CLOSE' },
];

export function createInteractionMachine(initialOverlay: OverlayKind = 'none') {
  return setup({
    types: {
      events: {} as InteractionMachineEvent,
    },
  }).createMachine({
    id: 'interaction',
    initial: initialOverlay,
    states: {
      none: {
        on: {
          OPEN: [
            { guard: ({ event }) => event.overlay === 'help', target: 'help' },
            { guard: ({ event }) => event.overlay === 'inspector', target: 'inspector' },
            { guard: ({ event }) => event.overlay === 'sessions', target: 'sessions' },
            { guard: ({ event }) => event.overlay === 'config', target: 'config' },
            { guard: ({ event }) => event.overlay === 'model', target: 'model' },
          ],
        },
      },
      help: { on: { CLOSE: { target: 'none' } } },
      inspector: { on: { CLOSE: { target: 'none' } } },
      sessions: { on: { CLOSE: { target: 'none' } } },
      config: { on: { CLOSE: { target: 'none' } } },
      model: { on: { CLOSE: { target: 'none' } } },
    },
    on: {
      CLOSE: { target: '.none' },
    },
  });
}
