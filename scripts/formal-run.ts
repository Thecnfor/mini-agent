/**
 * 基于 scripts/formal-targets.ts 单一真源运行 Quint TS 后端短模拟（PR 门禁，无需 JVM）。
 *
 * 替代 package.json 中冗长易漂移的硬编码 `quint run ...` 命令串。
 * 运行：pnpm formal:run（tsx scripts/formal-run.ts）
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SAFETY_TARGETS } from './formal-targets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quintBin = path.join(
  ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'quint.cmd' : 'quint',
);

let failed = false;
for (const target of SAFETY_TARGETS) {
  const expr = target.invariants.join(' and ');
  console.log(
    `\n▶ quint run ${target.spec} (steps=${target.runMaxSteps}, samples=${target.runMaxSamples})`,
  );
  const res = spawnSync(
    quintBin,
    [
      'run',
      target.spec,
      '--backend',
      'typescript',
      '--max-steps',
      String(target.runMaxSteps),
      '--max-samples',
      String(target.runMaxSamples),
      '--invariants',
      expr,
    ],
    { cwd: ROOT, stdio: 'inherit' },
  );
  if (res.status !== 0) {
    failed = true;
    console.error(`✗ ${target.name}: quint run exited with ${String(res.status)}`);
  }
}

if (failed) process.exit(1);
console.log(`\n✓ formal:run OK (${SAFETY_TARGETS.length} targets)`);
