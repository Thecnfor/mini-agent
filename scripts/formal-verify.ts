/**
 * 运行 Apalache 模型检验（quint verify）。需要 JDK 17+（Apalache 0.62.4 的 JVM 选项在 JDK 11 不可用）。
 * 用于 nightly / 手动 workflow；PR 门禁只跑 quint typecheck/test/run + MBT 回放。
 *
 * 运行：pnpm formal:verify
 */
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, '.formal-out');
mkdirSync(OUT_DIR, { recursive: true });

const quintBin = path.join(
  ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'quint.cmd' : 'quint',
);

const targets = [
  {
    name: 'session_cas',
    spec: 'spec/quint/session_cas.qnt',
    invariants: ['inv_I1', 'inv_I2', 'inv_I5'],
    maxSteps: 6,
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
    maxSteps: 5,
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
    maxSteps: 6,
  },

  {
    name: 'ui_interaction',
    spec: 'spec/quint/ui_interaction.qnt',
    invariants: ['inv_UI_overlay_valid', 'inv_UI_exit_requires_idle'],
    maxSteps: 8,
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
    maxSteps: 10,
  },
  {
    name: 'ui_switch',
    spec: 'spec/quint/ui_switch.qnt',
    invariants: ['inv_S1_current_from_committed_token', 'inv_S2_latest_settled_wins'],
    maxSteps: 8,
  },
];

let failed = false;
for (const target of targets) {
  console.log(`\n▶ quint verify ${target.spec} (max-steps=${target.maxSteps})`);
  const args = [
    'verify',
    target.spec,
    '--invariants',
    ...target.invariants,
    '--max-steps',
    String(target.maxSteps),
    '--out-itf',
    path.join(OUT_DIR, `${target.name}.itf.json`),
  ];
  const result = spawnSync(quintBin, args, { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) {
    failed = true;
    console.error(`✗ ${target.name}: quint verify exited with ${String(result.status)}`);
  }
}
if (failed) process.exit(1);
console.log('\n✓ all quint verify targets passed');
