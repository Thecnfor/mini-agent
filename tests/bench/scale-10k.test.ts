import { rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type {
  LLMGenerateRequest,
  LLMGenerateResponse,
  LLMProvider,
} from '../../src/llm/provider.js';
import { AgentRuntime } from '../../src/runtime/agent.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import type { AgentEvent } from '../../src/types/events.js';
import {
  createBenchStores,
  dbSize,
  elapsedMs,
  latencySummary,
  structuralErrors,
  writeBenchReport,
} from './helpers.js';

const shouldRun = process.env.RUN_BENCH_SCALE === '1';
const TURNS = Number(process.env.BENCH_SCALE_TURNS ?? 10_000);
const BUDGET = Number(process.env.BENCH_SCALE_BUDGET ?? 500_000);
const WORDS_PER_TURN = Number(process.env.BENCH_SCALE_WORDS ?? 1_200);
const HIGH = Number(process.env.BENCH_SCALE_HIGH ?? 0.98);
const LOW = Number(process.env.BENCH_SCALE_LOW ?? 0.9);
const CHECKPOINT_EVERY = Number(process.env.BENCH_SCALE_CHECKPOINT ?? 500);

const VOCAB = (
  'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega ' +
  'agent context session memory token prompt tool trace storage sqlite cache compact benchmark latency throughput stable prefix'
).split(' ');

function makeInput(turn: number): string {
  const words = new Array<string>(WORDS_PER_TURN);
  for (let i = 0; i < WORDS_PER_TURN; i++) {
    words[i] = VOCAB[(i * 17 + turn * 13) % VOCAB.length]!;
  }
  return `turn ${turn}: ${words.join(' ')}`;
}

class DeterministicBenchLLM implements LLMProvider {
  calls = 0;

  async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    this.calls += 1;
    const started = performance.now();
    void req.messages.length;
    void req.tools.length;
    return {
      content: 'ok',
      toolCalls: [],
      finishReason: 'stop',
      model: 'deterministic-bench-stub',
      latencyMs: performance.now() - started,
    };
  }
}

describe.skipIf(!shouldRun)('bench: deterministic 10k turns at 500k context', () => {
  it(
    'runs 10,000 turns against real SQLite + real tokenizer at 500k budget',
    async () => {
      const { dir, stores } = await createBenchStores('mini-agent-bench-scale');
      const llm = new DeterministicBenchLLM();
      const runtime = new AgentRuntime({
        llmProvider: llm,
        toolRegistry: new ToolRegistry(),
        sessionStore: stores.sessionStore,
        idempotencyStore: stores.idempotencyStore,
        traceSink: stores.traceStore,
        traceReader: stores.traceStore,
        systemPrompt: 'You are a deterministic benchmark agent.',
        compaction: {
          contextBudgetTokens: BUDGET,
          highWaterMarkRatio: HIGH,
          lowWaterMarkRatio: LOW,
          minKeptTurns: 2,
          keepRecentFullTurns: 2,
          maskThresholdChars: 240,
          mode: 'llm',
        },
      });

      const userId = 'bench-scale-user';
      const sessionId = 'bench-scale-session';
      const latencies: number[] = [];
      const promptTokens: number[] = [];
      let compactions = 0;
      let peakRss = process.memoryUsage().rss;
      let peakHeap = process.memoryUsage().heapUsed;
      let maxPromptTokens = 0;
      const startedAt = performance.now();

      try {
        for (let turn = 1; turn <= TURNS; turn++) {
          const turnStarted = performance.now();
          const result = await runtime.runTurn({
            userId,
            sessionId,
            input: makeInput(turn),
            onEvent: (event: AgentEvent) => {
              if (event.type === 'llm_request') {
                promptTokens.push(event.estimatedPromptTokens);
                maxPromptTokens = Math.max(maxPromptTokens, event.estimatedPromptTokens);
              } else if (event.type === 'compaction' && event.strategy !== 'mask_checkpoint') {
                compactions += 1;
              }
            },
          });
          expect(result.status, `turn ${turn}`).toBe('completed');
          latencies.push(performance.now() - turnStarted);
          const mem = process.memoryUsage();
          peakRss = Math.max(peakRss, mem.rss);
          peakHeap = Math.max(peakHeap, mem.heapUsed);

          if (turn % CHECKPOINT_EVERY === 0 || turn === TURNS) {
            const state = await stores.sessionStore.loadState(userId, sessionId);
            expect(state, `turn ${turn}`).toBeDefined();
            expect(state!.messages.length, `turn ${turn}`).toBe(turn * 2);
            expect(structuralErrors(state!.messages), `turn ${turn}`).toEqual([]);
            console.log(
              `[scale] turn=${turn}/${TURNS} elapsedMs=${elapsedMs(startedAt)} ` +
                `promptTokens=${promptTokens.at(-1)} compactions=${compactions} ` +
                `rssMb=${(mem.rss / 1024 / 1024).toFixed(1)}`,
            );
          }
        }

        const sortedPrompts = [...promptTokens].sort((a, b) => a - b);
        const report = {
          name: 'scale-10k',
          status: 'passed',
          config: { turns: TURNS, budget: BUDGET, wordsPerTurn: WORDS_PER_TURN, high: HIGH, low: LOW },
          elapsedMs: elapsedMs(startedAt),
          turnsPerSec: Number((TURNS / (elapsedMs(startedAt) / 1000)).toFixed(2)),
          turnLatencyMs: latencySummary(latencies),
          earlyAvgMs: Number(
            (latencies.slice(0, Math.max(1, Math.floor(TURNS * 0.1))).reduce((a, b) => a + b, 0) /
              Math.max(1, Math.floor(TURNS * 0.1))).toFixed(2),
          ),
          lateAvgMs: Number(
            (latencies.slice(Math.floor(TURNS * 0.9)).reduce((a, b) => a + b, 0) /
              Math.max(1, latencies.length - Math.floor(TURNS * 0.9))).toFixed(2),
          ),
          promptTokens: {
            min: sortedPrompts[0] ?? 0,
            p50: sortedPrompts[Math.floor(sortedPrompts.length * 0.5)] ?? 0,
            p95: sortedPrompts[Math.floor(sortedPrompts.length * 0.95)] ?? 0,
            max: maxPromptTokens,
          },
          compactions,
          llmCalls: llm.calls,
          memory: {
            peakRssMb: Number((peakRss / 1024 / 1024).toFixed(1)),
            peakHeapMb: Number((peakHeap / 1024 / 1024).toFixed(1)),
          },
          databaseBytes: await dbSize(stores.dbPath),
        };
        const out = await writeBenchReport('scale-10k', report);
        console.log(`[scale] report=${out}\n${JSON.stringify(report, null, 2)}`);

        expect(maxPromptTokens).toBeLessThanOrEqual(BUDGET);
        if (TURNS * WORDS_PER_TURN > BUDGET) {
          expect(compactions).toBeGreaterThan(0);
        }
        expect(llm.calls).toBeGreaterThanOrEqual(TURNS);
      } finally {
        stores.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    60 * 60_000,
  );
});
