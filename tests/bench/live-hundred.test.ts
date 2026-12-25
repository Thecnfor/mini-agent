import { rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { AgentRuntime } from '../../src/runtime/agent.js';
import { SqliteSessionStore } from '../../src/session/sqlite-store.js';
import {
  createBenchStores,
  createFullToolRegistry,
  createLiveProvider,
  dbSize,
  elapsedMs,
  latencySummary,
  structuralErrors,
  summarizeTraceSpans,
  writeBenchReport,
} from './helpers.js';

const shouldRun = process.env.RUN_LIVE_BENCH === '1' && Boolean(process.env.LLM_API_KEY);
const TURNS = Number(process.env.BENCH_LIVE_TURNS ?? 100);

function promptForTurn(turn: number, runId: string): string {
  switch (turn % 10) {
    case 0:
      return `请调用 calculator 工具计算 (${turn} * 17 + 3) * 2，然后只回复最终数字。`;
    case 2:
      return `请调用 todo 工具添加一条待办，标题为 live-bench-${runId}-turn-${turn}，然后回复“已添加”。`;
    case 4:
      return `请调用 memory 工具保存事实：live benchmark ${runId} turn ${turn} is running，然后回复“已保存”。`;
    case 6:
      return '请调用 read_docs 工具读取 README.md 第 1 到 20 行，并用一句中文总结。';
    case 8:
      return '请调用 todo 工具列出当前会话的待办，并用一句中文说明数量。';
    default:
      return `这是真实压测第 ${turn} 轮（run ${runId}），请用一句简短中文确认在线并复述轮次 ${turn}。`;
  }
}

describe.skipIf(!shouldRun)('bench: live LLM 100-turn serial', () => {
  it(
    'completes 100 real turns with SQLite persistence and prefix-cache metrics',
    async () => {
      const runId = `hundred-${Date.now().toString(36)}`;
      const userId = `bench-user-${runId}`;
      const sessionId = `bench-session-${runId}`;
      const { dir, stores } = await createBenchStores('mini-agent-bench-live-hundred');
      const provider = createLiveProvider();
      const runtime = new AgentRuntime({
        llmProvider: provider,
        toolRegistry: createFullToolRegistry(stores),
        sessionStore: stores.sessionStore,
        idempotencyStore: stores.idempotencyStore,
        memoryProvider: stores.memoryStore,
        traceSink: stores.traceStore,
        traceReader: stores.traceStore,
        compaction: {
          contextBudgetTokens: Number(process.env.BENCH_LIVE_BUDGET ?? 128_000),
          highWaterMarkRatio: 0.75,
          lowWaterMarkRatio: 0.35,
        },
      });

      const latencies: number[] = [];
      const statuses: string[] = [];
      let peakRss = process.memoryUsage().rss;
      const startedAt = performance.now();

      try {
        for (let turn = 1; turn <= TURNS; turn++) {
          const turnStarted = performance.now();
          const result = await runtime.runTurn({
            userId,
            sessionId,
            input: promptForTurn(turn, runId),
          });
          latencies.push(performance.now() - turnStarted);
          statuses.push(result.status);
          peakRss = Math.max(peakRss, process.memoryUsage().rss);
          expect(result.status, `turn ${turn}`).toBe('completed');
          if (turn % 10 === 0 || turn === TURNS) {
            console.log(`[live-hundred] turn=${turn}/${TURNS} elapsedMs=${elapsedMs(startedAt)}`);
          }
        }

        const state = await stores.sessionStore.loadState(userId, sessionId);
        expect(state).toBeDefined();
        expect(structuralErrors(state!.messages)).toEqual([]);
        expect(state!.messages.length).toBeGreaterThanOrEqual(TURNS * 2);

        const reopened = new SqliteSessionStore(stores.dbPath);
        const reloaded = await reopened.loadState(userId, sessionId);
        reopened.close();
        expect(reloaded?.messages).toEqual(state!.messages);
        expect(reloaded?.todos).toEqual(state!.todos);
        expect(reloaded?.latestCompaction).toEqual(state!.latestCompaction);

        const trace = summarizeTraceSpans(stores.traceStore.getBySession(sessionId, 100_000));
        const wallMs = elapsedMs(startedAt);
        const report = {
          name: 'live-hundred',
          status: statuses.every((s) => s === 'completed') ? 'passed' : 'failed',
          config: { turns: TURNS, runId, model: process.env.LLM_MODEL?.trim() || 'gpt-4o-mini' },
          wallMs,
          turnsPerSec: Number((TURNS / (wallMs / 1000)).toFixed(2)),
          turnLatencyMs: latencySummary(latencies),
          trace,
          persistedMessages: state!.messages.length,
          persistedTodos: state!.todos.length,
          diskReloadMatch: true,
          structuralErrors: 0,
          peakRssMb: Number((peakRss / 1024 / 1024).toFixed(1)),
          databaseBytes: await dbSize(stores.dbPath),
        };
        const out = await writeBenchReport('live-hundred', report);
        console.log(`[live-hundred] report=${out}\n${JSON.stringify(report, null, 2)}`);
        expect(trace.llmCalls).toBeGreaterThanOrEqual(TURNS);
      } finally {
        stores.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    30 * 60_000,
  );
});
