/**
 * 前端交互状态机的纯决策核心（类型层 + 纯函数）。
 *
 * 约定：所有「非法 UI 状态」在类型层不可表示（可辨识联合类型），
 * 每个 switch 都以 assertNever 收尾，新增变体时编译期强制补齐分支。
 * 运行时浮层状态由 ./interaction-machine.ts 的 XState 状态图承载，
 * 这里提供与状态图一致的参考 reducer 以及键盘焦点/Ctrl+C/Esc 决策函数。
 */

export type OverlayKind = 'none' | 'help' | 'inspector' | 'sessions' | 'config' | 'model';

export type ModalOverlay = 'inspector' | 'sessions' | 'config' | 'model';

export type OverlayEvent =
  | { type: 'OPEN'; overlay: Exclude<OverlayKind, 'none'> }
  | { type: 'CLOSE' }
  | { type: 'ESCAPE' };

/** 键盘焦点唯一归属：要么在输入框，要么在帮助浮层，要么在某个阻塞式全屏浮层。 */
export type FocusState =
  | { surface: 'composer' }
  | { surface: 'help' }
  | { surface: 'modal'; overlay: ModalOverlay };

export type CtrlCDecision =
  | { type: 'abort_active' }
  | { type: 'clear_input' }
  | { type: 'arm_exit' }
  | { type: 'exit' };

export type EscapeDecision =
  | { type: 'close_overlay' }
  | { type: 'abort_active' }
  | { type: 'clear_input' }
  | { type: 'noop' };

export function assertNever(value: never): never {
  throw new Error(`Unhandled discriminated union member: ${JSON.stringify(value)}`);
}

export function isModalOverlay(overlay: OverlayKind): overlay is ModalOverlay {
  switch (overlay) {
    case 'inspector':
    case 'sessions':
    case 'config':
    case 'model':
      return true;
    case 'none':
    case 'help':
      return false;
    default:
      return assertNever(overlay);
  }
}

/** 与 XState 状态图保持一致的参考 reducer：OPEN 仅能从 none 进入（模态态屏蔽全局快捷键）。 */
export function reduceOverlay(overlay: OverlayKind, event: OverlayEvent): OverlayKind {
  switch (event.type) {
    case 'OPEN':
      return overlay === 'none' ? event.overlay : overlay;
    case 'CLOSE':
      return 'none';
    case 'ESCAPE':
      return overlay === 'none' ? 'none' : 'none';
    default:
      return assertNever(event);
  }
}

export function deriveFocus(overlay: OverlayKind): FocusState {
  switch (overlay) {
    case 'none':
      return { surface: 'composer' };
    case 'help':
      return { surface: 'help' };
    case 'inspector':
    case 'sessions':
    case 'config':
    case 'model':
      return { surface: 'modal', overlay };
    default:
      return assertNever(overlay);
  }
}

export function isComposerActive(overlay: OverlayKind): boolean {
  return deriveFocus(overlay).surface === 'composer';
}

export function shouldEnableMouseTracking(overlay: OverlayKind): boolean {
  return overlay !== 'none';
}

export function isSlashPaletteActive(overlay: OverlayKind, inputValue: string): boolean {
  return (
    isComposerActive(overlay) &&
    inputValue.startsWith('/') &&
    !inputValue.includes('\n') &&
    !inputValue.includes(' ')
  );
}

export interface InteractionContext {
  isBusy: boolean;
  hasInput: boolean;
}

/** Ctrl+C 的唯一决策入口，对应 App.tsx 中 181-199 行的优先级顺序。 */
export function decideCtrlC(
  state: { overlay: OverlayKind; exitArmed: boolean },
  ctx: InteractionContext,
): CtrlCDecision {
  if (ctx.isBusy) return { type: 'abort_active' };
  if (state.overlay === 'none' && ctx.hasInput) return { type: 'clear_input' };
  if (state.exitArmed) return { type: 'exit' };
  return { type: 'arm_exit' };
}

/**
 * Esc 的唯一决策入口。阻塞式全屏浮层里由各自组件消费 Esc 并调用 onClose，
 * 因此全局层只需覆盖浮层可关闭、以及对话态下的「中止/清空/无操作」。
 */
export function decideEscape(
  overlay: OverlayKind,
  ctx: InteractionContext & { canCloseOverlay?: boolean },
): EscapeDecision {
  if (overlay !== 'none') {
    return ctx.canCloseOverlay === false ? { type: 'noop' } : { type: 'close_overlay' };
  }
  if (ctx.isBusy) return { type: 'abort_active' };
  if (ctx.hasInput) return { type: 'clear_input' };
  return { type: 'noop' };
}
