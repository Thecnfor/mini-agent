/**
 * 形式化验证目标的单一真源（Single Source of Truth）。
 *
 * `scripts/formal-run.ts`（PR 门禁模拟）、`scripts/formal-verify.ts`（Nightly Apalache + TLC）、
 * 与 `scripts/check-formal-registry.ts`（覆盖度机械守卫）均从此处读取目标清单，
 * 杜绝 package.json / verify 脚本 / spec 三处漂移。
 */

export interface SafetyTarget {
  name: string;
  spec: string;
  invariants: readonly string[];
  runMaxSteps: number;
  runMaxSamples: number;
  apalacheMaxSteps: number;
}

export interface LivenessTarget {
  name: string;
  spec: string;
  main: string;
  temporal: string;
  invariants: readonly string[];
}

export const SAFETY_TARGETS: readonly SafetyTarget[] = [
  {
    name: 'session_cas',
    spec: 'spec/quint/session_cas.qnt',
    invariants: ['inv_I1', 'inv_I2', 'inv_I5'],
    runMaxSteps: 12,
    runMaxSamples: 500,
    apalacheMaxSteps: 6,
  },
  {
    name: 'session_lock',
    spec: 'spec/quint/session_lock.qnt',
    invariants: [
      'inv_L1',
      'inv_L2_completed_order',
      'inv_L2_queue_shape',
      'inv_L3',
      'inv_L5',
      'inv_L6_terminal_disjoint',
    ],
    runMaxSteps: 8,
    runMaxSamples: 500,
    apalacheMaxSteps: 5,
  },
  {
    name: 'tool_executor',
    spec: 'spec/quint/tool_executor.qnt',
    invariants: [
      'inv_key_locked_no_success',
      'inv_key_replay_output',
      'inv_key_output_pointer',
      'inv_key_nonidem_isolated',
    ],
    runMaxSteps: 10,
    runMaxSamples: 500,
    apalacheMaxSteps: 6,
  },
  {
    name: 'ui_interaction',
    spec: 'spec/quint/ui_interaction.qnt',
    invariants: ['inv_UI_overlay_valid', 'inv_UI_exit_requires_idle'],
    runMaxSteps: 8,
    runMaxSamples: 300,
    apalacheMaxSteps: 8,
  },
  {
    name: 'ui_turn',
    spec: 'spec/quint/ui_turn.qnt',
    invariants: [
      'inv_T1_single_inflight',
      'inv_T2_fifo_started',
      'inv_T3_started_accounting',
      'inv_T4_prompt_accounting',
      'inv_T5_dropped_never_revived',
      'inv_T6_stale_never_applied',
    ],
    runMaxSteps: 10,
    runMaxSamples: 400,
    apalacheMaxSteps: 10,
  },
  {
    name: 'ui_switch',
    spec: 'spec/quint/ui_switch.qnt',
    invariants: ['inv_S1_current_from_committed_token', 'inv_S2_latest_settled_wins'],
    runMaxSteps: 8,
    runMaxSamples: 400,
    apalacheMaxSteps: 8,
  },
];

export const LIVENESS_TARGETS: readonly LivenessTarget[] = [
  {
    name: 'session_lock_liveness',
    spec: 'spec/quint/session_lock.qnt',
    main: 'session_lock_liveness',
    temporal: 'live_L1',
    invariants: [
      'inv_L1',
      'inv_L2_completed_order',
      'inv_L2_queue_shape',
      'inv_L3',
      'inv_L5',
      'inv_L6_terminal_disjoint',
    ],
  },
  {
    name: 'ui_turn_liveness',
    spec: 'spec/quint/ui_turn.qnt',
    main: 'ui_turn_liveness',
    temporal: 'live_T1',
    invariants: [
      'inv_T1_single_inflight',
      'inv_T2_fifo_started',
      'inv_T3_started_accounting',
      'inv_T4_prompt_accounting',
      'inv_T5_dropped_never_revived',
      'inv_T6_stale_never_applied',
    ],
  },
  {
    name: 'ui_switch_liveness',
    spec: 'spec/quint/ui_switch.qnt',
    main: 'ui_switch_liveness',
    temporal: 'live_S1',
    invariants: ['inv_S1_current_from_committed_token', 'inv_S2_latest_settled_wins'],
  },
];
