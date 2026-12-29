/**
 * 机械校验 docs/formal/invariant-registry.md ↔ spec/quint/*.qnt ↔ vitest 标题 的一致性。
 *
 * 校验项：
 *   1. ID 唯一，格式 <DOMAIN>-<SHORT>（DOMAIN ∈ CAS/LOCK/EXEC/CTX/MEM/UI/TURN/SWITCH）
 *   2. 登记的模型文件存在；谓词名必须是该 spec 中真实定义的 inv_* / *Test / temporal live_*
 *   3. 每个 spec 中的 inv_*、*Test 与 temporal live_* 都必须被注册表收录（双向完整）
 *   4. 登记的回放测试文件引用其模型文件；至少一个 L0 测试标题包含 SHORT ID
 *   5. 列出的 vitest 文件都必须存在
 *   6. 每个 spec 中定义的全部 inv_* 与 temporal live_* 都必须收录进 scripts/formal-targets.ts
 *
 * 运行：pnpm formal:registry（tsx scripts/check-formal-registry.ts）
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIVENESS_TARGETS, SAFETY_TARGETS } from './formal-targets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = path.join(ROOT, 'docs/formal/invariant-registry.md');
const SPEC_DIR = path.join(ROOT, 'spec/quint');
const DOMAINS = new Set(['CAS', 'LOCK', 'EXEC', 'CTX', 'MEM', 'UI', 'TURN', 'SWITCH']);

interface Row {
  line: number;
  id: string;
  semantics: string;
  predicates: string[];
  modelPath: string | null;
  testPaths: string[];
  assertionPoint: string;
}

const errors: string[] = [];
const fail = (msg: string) => errors.push(msg);

function read(relPath: string): string {
  return readFileSync(path.join(ROOT, relPath), 'utf8');
}

function parseRows(markdown: string): Row[] {
  const rows: Row[] = [];
  const lines = markdown.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trimStart().startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length !== 6) continue;
    const id = cells[0]!.replace(/`/g, '');
    if (!/^[A-Z]+-[A-Z0-9]+$/.test(id)) continue;
    const predicatesCell = cells[2]!.replace(/`/g, '');
    const predicates =
      predicatesCell === '—' || predicatesCell === ''
        ? []
        : predicatesCell.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const modelCell = cells[3]!;
    const modelMatch = /`([^`]+\.qnt)`/.exec(modelCell);
    const modelPath = modelMatch ? modelMatch[1]! : null;
    const testPaths = [...cells[4]!.matchAll(/`([^`]+\.test\.ts)`/g)].map((m) => m[1]!);
    rows.push({
      line: i + 1,
      id,
      semantics: cells[1]!,
      predicates,
      modelPath,
      testPaths,
      assertionPoint: cells[5]!,
    });
  }
  return rows;
}

function specDefinitions(specPath: string): Set<string> {
  const content = read(specPath);
  const defs = new Set<string>();
  for (const match of content.matchAll(/^\s*val\s+(inv_[A-Za-z0-9_]+)\b/gm)) defs.add(match[1]!);
  for (const match of content.matchAll(/^\s*run\s+([A-Za-z0-9_]+Test)\b/gm)) defs.add(match[1]!);
  for (const match of content.matchAll(/^\s*temporal\s+(live_[A-Za-z0-9_]+)\b/gm)) defs.add(match[1]!);
  return defs;
}

function testTitles(filePath: string): string[] {
  const content = read(filePath);
  return [...content.matchAll(/\bit\(\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1]!);
}

function containsShortId(title: string, shortId: string): boolean {
  const escaped = shortId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![0-9])`).test(title);
}

const registryMarkdown = readFileSync(REGISTRY, 'utf8');
const rows = parseRows(registryMarkdown);
if (rows.length === 0) fail('注册表未解析到任何 ID 行（检查表头/格式）');

const seenIds = new Set<string>();
const referencedByModel = new Map<string, Set<string>>();
const specFiles = readdirSync(SPEC_DIR).filter((f) => f.endsWith('.qnt')).sort();
const modelDefs = new Map<string, Set<string>>();
for (const file of specFiles) {
  modelDefs.set(`spec/quint/${file}`, specDefinitions(`spec/quint/${file}`));
}

for (const row of rows) {
  const [domain, ...rest] = row.id.split('-');
  const shortId = rest.join('-');
  if (!DOMAINS.has(domain!)) fail(`L${row.line} ${row.id}: 未知域前缀 "${domain}"`);
  if (seenIds.has(row.id)) fail(`L${row.line} ${row.id}: ID 重复`);
  seenIds.add(row.id);

  if (row.testPaths.length === 0) fail(`L${row.line} ${row.id}: 未登记任何 vitest 文件`);
  for (const testPath of row.testPaths) {
    if (!existsSync(path.join(ROOT, testPath))) {
      fail(`L${row.line} ${row.id}: vitest 文件不存在 ${testPath}`);
    }
  }

  if (row.modelPath) {
    if (!existsSync(path.join(ROOT, row.modelPath))) {
      fail(`L${row.line} ${row.id}: 模型文件不存在 ${row.modelPath}`);
      continue;
    }
    if (!specFiles.includes(path.basename(row.modelPath))) {
      fail(`L${row.line} ${row.id}: 模型文件不在 spec/quint 下：${row.modelPath}`);
    }
    if (row.predicates.length === 0) fail(`L${row.line} ${row.id}: 登记了模型但未列谓词名`);
    const defs = modelDefs.get(row.modelPath) ?? new Set<string>();
    for (const predicate of row.predicates) {
      if (!defs.has(predicate)) {
        fail(`L${row.line} ${row.id}: 谓词 "${predicate}" 在 ${row.modelPath} 中不存在`);
      }
      if (!referencedByModel.has(row.modelPath)) referencedByModel.set(row.modelPath, new Set());
      referencedByModel.get(row.modelPath)!.add(predicate);
    }
    const mbtFile = `tests/refinement/${path.basename(row.modelPath, '.qnt')}.mbt.test.ts`;
    if (!row.testPaths.includes(mbtFile)) {
      fail(`L${row.line} ${row.id}: 缺少回放测试 ${mbtFile}`);
    } else {
      const mbtContent = read(mbtFile);
      if (!mbtContent.includes(path.basename(row.modelPath))) {
        fail(`L${row.line} ${row.id}: ${mbtFile} 未引用 ${path.basename(row.modelPath)}`);
      }
    }
  } else {
    if (row.predicates.length > 0) {
      fail(`L${row.line} ${row.id}: 未登记模型文件却列了谓词 ${row.predicates.join(', ')}`);
    }
    const modelCellText = registryMarkdown.split('\n')[row.line - 1]!.split('|')[4] ?? '';
    if (!modelCellText.includes('L0')) {
      fail(`L${row.line} ${row.id}: 无 Quint 模型时必须在模型列显式标注 —（L0...）`);
    }
  }

  const l0Files = row.testPaths.filter((p) => !p.endsWith('.mbt.test.ts'));
  const titleHasId = l0Files.some((file) => {
    const abs = path.join(ROOT, file);
    if (!existsSync(abs)) return false;
    return testTitles(file).some((title) => containsShortId(title, shortId));
  });
  if (!titleHasId) {
    fail(`L${row.line} ${row.id}: 没有 L0 测试标题包含 "${shortId}"（检查 tests/formal 标题）`);
  }
}

for (const [modelPath, defs] of modelDefs) {
  const referenced = referencedByModel.get(modelPath) ?? new Set<string>();
  for (const def of defs) {
    if (!referenced.has(def)) {
      fail(`${modelPath}: 谓词 "${def}" 未登记到 invariant-registry.md`);
    }
  }
}

// 校验项 6：确保全部 inv_* / live_* 均在 scripts/formal-targets.ts 中被调度执行（消除漏跑漂移）。
const safetyInvariantsBySpec = new Map<string, Set<string>>();
for (const target of SAFETY_TARGETS) {
  if (!existsSync(path.join(ROOT, target.spec))) {
    fail(`formal-targets.ts: safety target 模型不存在 ${target.spec}`);
    continue;
  }
  const set = safetyInvariantsBySpec.get(target.spec) ?? new Set<string>();
  for (const inv of target.invariants) set.add(inv);
  safetyInvariantsBySpec.set(target.spec, set);
}
const livenessBySpec = new Map<string, Set<string>>();
for (const target of LIVENESS_TARGETS) {
  if (!existsSync(path.join(ROOT, target.spec))) {
    fail(`formal-targets.ts: liveness target 模型不存在 ${target.spec}`);
    continue;
  }
  const set = livenessBySpec.get(target.spec) ?? new Set<string>();
  set.add(target.temporal);
  livenessBySpec.set(target.spec, set);
}
for (const [modelPath, defs] of modelDefs) {
  const coveredInv = safetyInvariantsBySpec.get(modelPath) ?? new Set<string>();
  const coveredLive = livenessBySpec.get(modelPath) ?? new Set<string>();
  for (const def of defs) {
    if (def.startsWith('inv_') && !coveredInv.has(def)) {
      fail(`formal-targets.ts: ${modelPath} 的安全不变量 "${def}" 未收录进 SAFETY_TARGETS`);
    }
    if (def.startsWith('live_') && !coveredLive.has(def)) {
      fail(`formal-targets.ts: ${modelPath} 的活性谓词 "${def}" 未收录进 LIVENESS_TARGETS`);
    }
  }
}
for (const target of SAFETY_TARGETS) {
  const defs = modelDefs.get(target.spec);
  if (!defs) continue;
  for (const inv of target.invariants) {
    if (!defs.has(inv)) {
      fail(`formal-targets.ts: ${target.spec} 中不存在安全不变量 "${inv}"`);
    }
  }
}
for (const target of LIVENESS_TARGETS) {
  const defs = modelDefs.get(target.spec);
  if (!defs) continue;
  if (!defs.has(target.temporal)) {
    fail(`formal-targets.ts: ${target.spec} 中不存在活性谓词 "${target.temporal}"`);
  }
}

if (errors.length > 0) {
  console.error(`✗ formal registry check failed (${errors.length} issue(s)):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}
console.log(
  `✓ formal registry OK: ${rows.length} IDs, ${specFiles.length} Quint specs, ` +
    `${rows.filter((r) => r.modelPath).length} model-linked rows, ` +
    `${SAFETY_TARGETS.length} safety / ${LIVENESS_TARGETS.length} liveness targets`,
);
