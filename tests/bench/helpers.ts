import { mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { OpenAICompatibleProvider } from '../../src/llm/openai-provider.js';
import type { LLMProvider } from '../../src/llm/provider.js';
import { createSqliteStores, type SqliteStoresBundle } from '../../src/storage/factory.js';
import { calculatorTool } from '../../src/tools/calculator.js';
import { createMemoryTool } from '../../src/tools/memory.js';
import { createReadDocsTool } from '../../src/tools/read-docs.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { searchTool } from '../../src/tools/search.js';
import { todoTool } from '../../src/tools/todo.js';
import { weatherTool } from '../../src/tools/weather.js';
import type { StoredMessage } from '../../src/types/messages.js';
import type { TraceSpan } from '../../src/trace/types.js';

export const PROJECT_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export function createLiveProvider(): LLMProvider {
  const apiKey = process.env.LLM_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('LLM_API_KEY is required for live benchmark tests.');
  }
  return new OpenAICompatibleProvider({
    apiKey,
    baseURL: process.env.LLM_BASE_URL?.trim() || undefined,
    model: process.env.LLM_MODEL?.trim() || 'gpt-4o-mini',
  });
}

export async function createBenchStores(prefix: string): Promise<{
  dir: string;
  stores: SqliteStoresBundle;
}> {
  const dir = await mkdtemp(join(tmpdir(), `${prefix}-`));
  return { dir, stores: createSqliteStores(join(dir, 'bench.db')) };
}

export function createFullToolRegistry(stores: SqliteStoresBundle): ToolRegistry {
  return new ToolRegistry()
    .register(calculatorTool)
    .register(searchTool)
    .register(weatherTool)
    .register(todoTool)
    .register(createMemoryTool(stores.memoryStore))
    .register(createReadDocsTool({ workspaceRoot: PROJECT_ROOT }))
    .freeze();
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function latencySummary(samples: readonly number[]): {
  p50: number;
  p95: number;
  p99: number;
  max: number;
} {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: Number(percentile(sorted, 50).toFixed(2)),
    p95: Number(percentile(sorted, 95).toFixed(2)),
    p99: Number(percentile(sorted, 99).toFixed(2)),
    max: Number((sorted.at(-1) ?? 0).toFixed(2)),
  };
}

export function structuralErrors(messages: readonly StoredMessage[]): string[] {
  const errors: string[] = [];
  let expectedToolIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'tool') {
      if (!expectedToolIds.has(msg.toolCallId)) errors.push(`orphan tool message at ${i}`);
      expectedToolIds.delete(msg.toolCallId);
      continue;
    }
    if (expectedToolIds.size > 0) {
      errors.push(`missing tool reply before ${msg.role} at ${i}`);
      expectedToolIds = new Set();
    }
    if (msg.role === 'user' && i > 0 && messages[i - 1]?.role !== 'assistant') {
      errors.push(`non-alternating user message at ${i}`);
    }
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      expectedToolIds = new Set(msg.toolCalls.map((tc) => tc.id));
    }
  }
  if (expectedToolIds.size > 0) errors.push('missing tool reply at end');
  return errors;
}

export interface TraceMetrics {
  llmCalls: number;
  toolCalls: number;
  toolFailures: number;
  compactions: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheHitRatio: number;
  llmLatencyMs: ReturnType<typeof latencySummary>;
}

export function summarizeTraceSpans(spans: readonly TraceSpan[]): TraceMetrics {
  const llm = spans.filter((s): s is Extract<TraceSpan, { kind: 'llm_call' }> => s.kind === 'llm_call');
  const tools = spans.filter((s): s is Extract<TraceSpan, { kind: 'tool_call' }> => s.kind === 'tool_call');
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  for (const span of llm) {
    promptTokens += span.usage?.promptTokens ?? span.estimatedPromptTokens;
    completionTokens += span.usage?.completionTokens ?? 0;
    cachedTokens += span.usage?.cachedTokens ?? 0;
  }
  return {
    llmCalls: llm.length,
    toolCalls: tools.length,
    toolFailures: tools.filter((s) => !s.ok).length,
    compactions: spans.filter((s) => s.kind === 'compaction').length,
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheHitRatio: promptTokens > 0 ? Number((cachedTokens / promptTokens).toFixed(4)) : 0,
    llmLatencyMs: latencySummary(llm.map((s) => s.latencyMs)),
  };
}

export async function writeBenchReport(name: string, report: unknown): Promise<string> {
  const out = process.env.BENCH_OUT ?? join(tmpdir(), `mini-agent-bench-${name}.json`);
  await writeFile(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return out;
}

export async function dbSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

export function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}
