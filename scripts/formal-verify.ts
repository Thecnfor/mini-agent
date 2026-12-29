/**
 * 模型检验编排（nightly / 手动 workflow）：
 *   1. Apalache 有界安全验证：六个 Quint 模型（后端 3 + 前端 3）的 inv_* 安全不变量；
 *   2. TLC 活性/公平性验证：quint verify --backend tlc 将 Quint temporal live_* 编译为 TLA+
 *      后由 TLC 检查（lock 队列最终推进 / 前端轮次最终结算 / 会话切换 latest-wins 最终落地）；
 *   3. 变异反例自检：去掉公平性约束或收尾 drain 动作后，TLC 必须报 temporal counterexample，
 *      防止 liveness 检查因规格写成永真而失去意义。
 *
 * 需要 JDK 21（Apalache 0.62.4 与 TLC 后端依赖 Java 21）。
 * 运行：pnpm formal:verify（全部）；pnpm formal:liveness（仅 TLC 活性 + 变异自检）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, '.formal-out');
const MUTANT_DIR = path.join(OUT_DIR, 'mutants');
mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(MUTANT_DIR, { recursive: true });

const args = new Set(process.argv.slice(2));
const livenessOnly = args.has('--liveness-only');
const runMutants = !args.has('--no-mutants');

const quintBin = path.join(
  ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'quint.cmd' : 'quint',
);

const tlcConfigPath = path.join(OUT_DIR, 'tlc-config.json');
writeFileSync(
  tlcConfigPath,
  JSON.stringify({
    maxHeap: process.env.FORMAL_TLC_MAX_HEAP ?? '-Xmx2G',
    workers: process.env.FORMAL_TLC_WORKERS ?? '1',
  }),
);

const safetyTargets = [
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

const livenessTargets = [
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

/** 变异体：每项都必须让 TLC 报 temporal counterexample（status != 0 且输出含 counterexample）。 */
const mutants = [
  {
    name: 'session_lock_drop_fairness',
    spec: 'spec/quint/session_lock.qnt',
    main: 'session_lock_liveness',
    temporal: 'live_L1',
    invariants: ['inv_L1', 'inv_L6_terminal_disjoint'],
    mutate(source) {
      const needle = 'service.weakFair(vars) implies';
      if (!source.includes(needle)) throw new Error(`mutant needle not found: ${needle}`);
      return source.replace(needle, 'true implies');
    },
  },
  {
    name: 'ui_turn_drop_finish_drain_fairness',
    spec: 'spec/quint/ui_turn.qnt',
    main: 'ui_turn_liveness',
    temporal: 'live_T1',
    invariants: ['inv_T1_single_inflight', 'inv_T4_prompt_accounting'],
    mutate(source) {
      const needle = `  action finish = any {
    finishOkIdle,
    finishOkDrain,
    finishAbortedIdle,
    finishAbortedDrain,
  }`;
      const replacement = `  action finish = any {
    finishOkIdle,
    finishAbortedIdle,
    finishAbortedDrain,
  }`;
      if (!source.includes(needle)) throw new Error('mutant needle not found: finish action');
      return source.replace(needle, replacement);
    },
  },
  {
    name: 'ui_switch_drop_fairness',
    spec: 'spec/quint/ui_switch.qnt',
    main: 'ui_switch_liveness',
    temporal: 'live_S1',
    invariants: ['inv_S1_current_from_committed_token'],
    mutate(source) {
      const needle = 'complete.weakFair(vars) implies';
      if (!source.includes(needle)) throw new Error(`mutant needle not found: ${needle}`);
      return source.replace(needle, 'true implies');
    },
  },
];

let failed = false;

if (!livenessOnly) {
  for (const target of safetyTargets) {
    console.log(`\n▶ Apalache safety: quint verify ${target.spec} (max-steps=${target.maxSteps})`);
    const verifyArgs = [
      'verify',
      target.spec,
      '--backend',
      'apalache',
      '--invariants',
      ...target.invariants,
      '--max-steps',
      String(target.maxSteps),
      '--out-itf',
      path.join(OUT_DIR, `${target.name}.itf.json`),
    ];
    const result = spawnSync(quintBin, verifyArgs, { cwd: ROOT, stdio: 'inherit' });
    if (result.status !== 0) {
      failed = true;
      console.error(`✗ ${target.name}: quint verify exited with ${String(result.status)}`);
    }
  }
}

for (const target of livenessTargets) {
  console.log(
    `\n▶ TLC liveness: quint verify ${target.spec} --main ${target.main} --temporal ${target.temporal}`,
  );
  const verifyArgs = [
    'verify',
    target.spec,
    '--main',
    target.main,
    '--backend',
    'tlc',
    '--temporal',
    target.temporal,
    '--invariants',
    ...target.invariants,
    '--tlc-config',
    tlcConfigPath,
    '--out-itf',
    path.join(OUT_DIR, `${target.name}.itf.json`),
  ];
  const result = spawnSync(quintBin, verifyArgs, { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) {
    failed = true;
    console.error(`✗ ${target.name}: quint verify --backend tlc exited with ${String(result.status)}`);
  }
}

if (runMutants) {
  for (const mutant of mutants) {
    const sourcePath = path.join(ROOT, mutant.spec);
    const source = readFileSync(sourcePath, 'utf8');
    const mutatedPath = path.join(MUTANT_DIR, `${mutant.name}.qnt`);
    try {
      writeFileSync(mutatedPath, mutant.mutate(source));
    } catch (err) {
      failed = true;
      console.error(`✗ mutant ${mutant.name}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    console.log(`\n▶ TLC mutation (expected counterexample): ${mutant.name}`);
    const mutantArgs = [
      'verify',
      mutatedPath,
      '--main',
      mutant.main,
      '--backend',
      'tlc',
      '--temporal',
      mutant.temporal,
      '--invariants',
      ...mutant.invariants,
      '--tlc-config',
      tlcConfigPath,
      '--verbosity',
      '1',
    ];
    const result = spawnSync(quintBin, mutantArgs, {
      cwd: OUT_DIR,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    writeFileSync(path.join(MUTANT_DIR, `${mutant.name}.log`), output);
    const reportedCounterexample = /counterexample|Temporal property q_temporalProps was violated/i.test(output);
    if (result.status === 0) {
      failed = true;
      console.error(`✗ mutant ${mutant.name}: survived (TLC found no counterexample)`);
    } else if (!reportedCounterexample) {
      failed = true;
      console.error(
        `✗ mutant ${mutant.name}: failed without temporal counterexample (see ${path.relative(ROOT, path.join(MUTANT_DIR, `${mutant.name}.log`))})`,
      );
    } else {
      console.log(`✓ mutant ${mutant.name}: TLC reported expected counterexample`);
    }
  }
}

if (failed) process.exit(1);
console.log(
  livenessOnly
    ? '\n✓ all TLC liveness targets and mutation checks passed'
    : '\n✓ all formal verify targets passed (Apalache safety + TLC liveness + mutation checks)',
);
