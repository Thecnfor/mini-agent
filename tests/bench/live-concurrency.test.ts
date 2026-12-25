import { rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { AgentRuntime } from '../../src/runtime/agent.js';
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
const SESSIONS = Number(process.env.BENCH_CONCURRENT_SESSIONS ?? 10);
const TURNS_PER_SESSION = Number(process.env.BENCH_CONCURRENT_TURNS ?? 10);

function promptForTurn(sessionIndex: number, turn: number, runId: string): string {
  if (turn === 1) {
    return `请调用 todo 工具列出当前会话的待办，并用一句中文确认你看到了 seed-${runId}-s${sessionIndex}。`;
  }
  if (turn === 5) {
    return `请调用 todo 工具添加一条待办，标题为 conc-${runId}-s${sessionIndex}-t${turn}，然后回复“已添加”。`;
  }
  return `并发压测会话 ${sessionIndex} 第 ${turn} 轮（run ${runId}），请用一句简短中文确认在线。`;
}

describe.skipIf(!shouldRun)('bench: live LLM concurrent sessions', () => {
  it(
    'runs concurrent real sessions with isolated SQLite todos and traces',
    async () => {
      const runId = `conc-${Date.now().toString(36)}`;
      const userId = `bench-user-${runId}`;
      const sessionIds = Array.from({ length: SESSIONS }, (_, i) => `bench-conc-${runId}-s${i}`);
      const { dir, stores } = await createBenchStores('mini-agent-bench-live-concurrency');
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

      const perSessionLatencies: number[][] = sessionIds.map(() => []);
      let peakRss = process.memoryUsage().rss;
      const startedAt = performance.now();

      try {
        for (let i = 0; i < SESSIONS; i++) {
          await runtime.mutateTodo(userId, sessionIds[i]!, {
            action: 'add',
            title: `seed-${runId}-s${i}`,
          });
        }

        const results = await Promise.all(
          sessionIds.map(async (sessionId, i) => {
            const statuses: string[] = [];
            for (let turn = 1; turn <= TURNS_PER_SESSION; turn++) {
              const turnStarted = performance.now();
              const result = await runtime.runTurn({
                userId,
                sessionId,
                input: promptForTurn(i, turn, runId),
              });
              perSessionLatencies[i]!.push(performance.now() - turnStarted);
              statuses.push(result.status);
              peakRss = Math.max(peakRss, process.memoryUsage().rss);
              expect(result.status, `session ${i} turn ${turn}`).toBe('completed');
            }
            return statuses;
          }),
        );

        const wallMs = elapsedMs(startedAt);
        const statuses = results.flat();
        const sessionReports = [];
        for (let i = 0; i < SESSIONS; i++) {
          const sessionId = sessionIds[i]!;
          const state = await stores.sessionStore.loadState(userId, sessionId);
          expect(state, `session ${i}`).toBeDefined();
          expect(structuralErrors(state!.messages)).toEqual([]);
          expect(state!.messages.length).toBeGreaterThanOrEqual(TURNS_PER_SESSION * 2);

          const ownMarker = `seed-${runId}-s${i}`;
          const titles = state!.todos.map((t) => t.title);
          expect(titles).toContain(ownMarker);
          for (let other = 0; other < SESSIONS; other++) {
            if (other === i) continue;
            expect(titles.join('\n')).not.toContain(`seed-${runId}-s${other}`);
          }

          const trace = summarizeTraceSpans(stores.traceStore.getBySession(sessionId, 100_000));
          sessionReports.push({
            sessionId,
            turns: TURNS_PER_SESSION,
            messages: state!.messages.length,
            todoCount: state!.todos.length,
            isolated: true,
            latencyMs: latencySummary(perSessionLatencies[i]!),
            llmCalls: trace.llmCalls,
            toolCalls: trace.toolCalls,
          });
        }

        const allSpans = sessionIds.flatMap((id) => stores.traceStore.getBySession(id, 100_000));
        const trace = summarizeTraceSpans(allSpans);
        const totalTurns = SESSIONS * TURNS_PER_SESSION;
        const report = {
          name: 'live-concurrency',
          status: statuses.every((s) => s === 'completed') ? 'passed' : 'failed',
          config: {
            sessions: SESSIONS,
            turnsPerSession: TURNS_PER_SESSION,
            totalTurns,
            runId,
            model: process.env.LLM_MODEL?.trim() || 'gpt-4o-mini',
          },
          wallMs,
          turnsPerSec: Number((totalTurns / (wallMs / 1000)).toFixed(2)),
          turnLatencyMs: latencySummary(perSessionLatencies.flat()),
          trace,
          sessionReports,
          peakRssMb: Number((peakRss / 1024 / 1024).toFixed(1)),
          databaseBytes: await dbSize(stores.dbPath),
        };
        const out = await writeBenchReport('live-concurrency', report);
        console.log(`[live-concurrency] report=${out}\n${JSON.stringify(report, null, 2)}`);
        expect(trace.llmCalls).toBeGreaterThanOrEqual(totalTurns);
      } finally {
        stores.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    30 * 60_000,
  );
});
