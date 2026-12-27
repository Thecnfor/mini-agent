import { describe, expect, it } from 'vitest';
import { buildContextMessages, sanitizeToolCallPairs } from '../src/context/builder.js';
import {
  compactIfNeeded,
  computeEffectiveWaterMarks,
  groupIntoAtomicTurns,
  maskOldObservations,
  sliceAfterCompaction,
} from '../src/context/compactor.js';
import { ContextEngine } from '../src/context/engine.js';
import { GptTokenEstimator } from '../src/context/tokenizer.js';
import type { MemoryProvider } from '../src/context/memory.js';
import { StubLLMProvider } from './helpers/stub-llm.js';
import { AgentRuntime } from '../src/runtime/agent.js';
import { InMemorySessionStore } from '../src/session/memory-store.js';
import { calculatorTool } from '../src/tools/calculator.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { todoTool } from '../src/tools/todo.js';
import { weatherTool } from '../src/tools/weather.js';
import type { StoredMessage } from '../src/types/messages.js';

function makeRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(calculatorTool)
    .register(weatherTool)
    .register(todoTool)
    .freeze();
}

describe('Context engineering, prefix stability, memory placement, and compaction', () => {
  it('persists cold-start Turn 1 memory, keeps prefix byte-identical on Turn 2, and strips thinking across turns', async () => {
    const mock = new StubLLMProvider([
      { thinking: 'Secret reasoning turn 1', content: '你好，我是助手。' },
      { content: '第二轮回答。' },
    ]);

    let recallCalls = 0;
    const memory: MemoryProvider = {
      async recall({ turnIndex }) {
        recallCalls += 1;
        return turnIndex === 1
          ? [{ id: 'm1', content: '用户偏好简洁答复', source: 'preference', score: 0.91 }]
          : [{ id: 'm2', content: '不应在第二轮自动注入', source: 'fact', score: 0.95 }];
      },
    };

    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      memoryProvider: memory,
    });

    await runtime.runTurn({ userId: 'user-a', sessionId: 'ctx-1', input: '第一句' });
    await runtime.runTurn({ userId: 'user-a', sessionId: 'ctx-1', input: '第二句追问' });

    expect(recallCalls).toBe(1);

    const req1 = mock.requests[0]!;
    const req2 = mock.requests[1]!;

    expect(req1.messages[0]).toEqual(req2.messages[0]);
    expect(JSON.stringify(req1.tools)).toBe(JSON.stringify(req2.tools));

    // Thinking from turn 1 must NOT appear in turn 2 wire messages.
    expect(JSON.stringify(req2.messages)).not.toContain('Secret reasoning turn 1');

    // Cold-start memory stays attached to Turn 1 user message (never system prompt, never mutated on Turn 2).
    expect(req1.messages[0]?.content).not.toContain('用户偏好简洁答复');
    expect(req1.messages[1]?.content).toContain('<recalled_memory');
    expect(req1.messages[1]?.content).toContain('用户偏好简洁答复');
    expect(req2.messages[1]).toEqual(req1.messages[1]);
    expect(JSON.stringify(req2.messages)).not.toContain('不应在第二轮自动注入');
  });

  it('masks verbose old tool outputs while preserving toolCallId pairing', () => {
    const msgs: StoredMessage[] = [
      { id: '1', turnId: 't1', role: 'user', content: 'old question', timestamp: '2026-01-01T00:00:00Z' },
      {
        id: '2',
        turnId: 't1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_1', name: 'search', arguments: '{}' }],
        timestamp: '2026-01-01T00:00:01Z',
      },
      {
        id: '3',
        turnId: 't1',
        role: 'tool',
        toolCallId: 'call_1',
        toolName: 'search',
        content: 'X'.repeat(500),
        ok: true,
        timestamp: '2026-01-01T00:00:02Z',
      },
      { id: '4', turnId: 't1', role: 'assistant', content: 'summary', timestamp: '2026-01-01T00:00:03Z' },
      { id: '5', turnId: 't2', role: 'user', content: 'recent question', timestamp: '2026-01-01T00:01:00Z' },
    ];

    const turns = groupIntoAtomicTurns(msgs);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toHaveLength(4);

    const masked = maskOldObservations(turns, 1, 100);
    const oldTool = masked[0]?.[2];
    expect(oldTool?.role).toBe('tool');
    if (oldTool?.role === 'tool') {
      expect(oldTool.toolCallId).toBe('call_1');
      expect(oldTool.content).toContain('[tool output masked: search, 500 chars');
    }
  });

  it('triggers hysteresis compaction on atomic turn boundaries and falls back cleanly on LLM summary failure', async () => {
    const mock = new StubLLMProvider((req) => {
      // Summary request has no tools -> simulate failure to exercise deterministic rule fallback.
      if (req.tools.length === 0) {
        return { error: new Error('summary service down') };
      }
      if (req.messages.some((m) => m.role === 'user' && m.content.includes('记待办'))) {
        const last = req.messages[req.messages.length - 1];
        if (last?.role !== 'tool') {
          return { toolCalls: [{ id: 'tc_todo', name: 'todo', arguments: { action: 'add', title: '保留重要待办' } }] };
        }
      }
      return { content: 'OK ' + '内容'.repeat(60) };
    });

    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      compaction: {
        contextBudgetTokens: 450,
        highWaterMarkRatio: 0.7,
        lowWaterMarkRatio: 0.35,
        minKeptTurns: 1,
        keepRecentFullTurns: 1,
        mode: 'llm',
      },
    });

    await runtime.runTurn({ userId: 'user-a', sessionId: 'cmp-1', input: '记待办 保留重要待办' });
    await runtime.runTurn({ userId: 'user-a', sessionId: 'cmp-1', input: '第二轮 ' + '说明'.repeat(80) });
    const r3 = await runtime.runTurn({ userId: 'user-a', sessionId: 'cmp-1', input: '第三轮追问' });

    expect(r3.compacted).toBeDefined();
    expect(r3.compacted?.strategy).toBe('rule_fallback');
    expect(r3.compacted?.summary).toContain('t1 保留重要待办');

    // Verify no orphaned tool messages exist in the wire context sent to the LLM.
    for (const req of mock.requests) {
      const seenCallIds = new Set<string>();
      for (const msg of req.messages) {
        if (msg.role === 'assistant' && msg.toolCalls) {
          for (const tc of msg.toolCalls) seenCallIds.add(tc.id);
        }
        if (msg.role === 'tool') {
          expect(seenCallIds.has(msg.toolCallId)).toBe(true);
        }
      }
    }

    const rebuilt = buildContextMessages({
      messages: await runtime.getHistory('user-a', 'cmp-1'),
      latestCompaction: r3.compacted,
    });
    expect(rebuilt[1]?.content).toContain('[Session Summary');
  });

  it('computes dynamic watermarks and avoids pointless compaction when Phase A suffices or Phase B cannot shrink', async () => {
    const wm = computeEffectiveWaterMarks(2000, {
      contextBudgetTokens: 4000,
      highWaterMarkRatio: 0.75,
      lowWaterMarkRatio: 0.35,
    });
    expect(wm.dynamicBudgetTokens).toBe(2000);
    expect(wm.effectiveLowWaterMark).toBe(2700);
    expect(wm.effectiveHighWaterMark).toBe(3500);
    expect(wm.budgetConstrained).toBe(false);

    const tightWm = computeEffectiveWaterMarks(2000, {
      contextBudgetTokens: 2300,
      highWaterMarkRatio: 0.75,
      lowWaterMarkRatio: 0.35,
    });
    expect(tightWm.budgetConstrained).toBe(true);

    let llmSummaryCalls = 0;
    const mock = new StubLLMProvider(async () => {
      llmSummaryCalls += 1;
      return { content: 'summary' };
    });

    const msgs: StoredMessage[] = [
      { id: 'u1', turnId: 't1', role: 'user', content: 'q1', timestamp: '2026-01-01T00:00:00Z' },
      {
        id: 'a1',
        turnId: 't1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{}' }],
        timestamp: '2026-01-01T00:00:01Z',
      },
      {
        id: 'tool1',
        turnId: 't1',
        role: 'tool',
        toolCallId: 'c1',
        toolName: 'search',
        content: 'X '.repeat(800),
        ok: true,
        timestamp: '2026-01-01T00:00:02Z',
      },
      { id: 'a1f', turnId: 't1', role: 'assistant', content: 'ok', timestamp: '2026-01-01T00:00:03Z' },
      { id: 'u2', turnId: 't2', role: 'user', content: 'q2', timestamp: '2026-01-01T00:01:00Z' },
      { id: 'a2', turnId: 't2', role: 'assistant', content: 'ok2', timestamp: '2026-01-01T00:01:01Z' },
    ];

    const res = await compactIfNeeded({
      messages: msgs,
      todos: [],
      systemPrompt: 'sys',
      tools: [],
      llmProvider: mock,
      tokenizer: new GptTokenEstimator(),
      config: {
        contextBudgetTokens: 800,
        highWaterMarkRatio: 0.7,
        lowWaterMarkRatio: 0.35,
        minKeptTurns: 1,
        keepRecentFullTurns: 1,
        maskThresholdChars: 200,
        mode: 'llm',
      },
    });
    expect(res.maskCheckpoint?.maskedMessageIds).toEqual(['tool1']);
    expect(res.compaction).toBeUndefined();
    expect(llmSummaryCalls).toBe(0);
  });

  it('sanitizeToolCallPairs repairs dangling assistant tool_calls and drops orphaned tool messages', () => {
    const broken: StoredMessage[] = [
      {
        id: 'orphan',
        turnId: 't0',
        role: 'tool',
        toolCallId: 'ghost',
        toolName: 'weather',
        content: 'stale',
        ok: true,
        timestamp: '2026-01-01T00:00:00Z',
      },
      { id: 'u1', turnId: 't1', role: 'user', content: 'hi', timestamp: '2026-01-01T00:00:01Z' },
      {
        id: 'a1',
        turnId: 't1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'weather', arguments: '{}' }],
        timestamp: '2026-01-01T00:00:02Z',
      },
      // Missing tool reply for c1 before next user message!
      { id: 'u2', turnId: 't2', role: 'user', content: 'next turn', timestamp: '2026-01-01T00:00:03Z' },
    ];

    const repaired = sanitizeToolCallPairs(broken);
    expect(repaired.find((m) => m.id === 'orphan')).toBeUndefined();
    const synthetic = repaired.find((m) => m.role === 'tool' && m.toolCallId === 'c1');
    expect(synthetic?.role).toBe('tool');
    if (synthetic?.role === 'tool') {
      expect(synthetic.errorCode).toBe('INTERRUPTED');
    }
  });

  it('skips synthetic syn_* messages when choosing compaction upToMessageId anchor', async () => {
    const msgs: StoredMessage[] = [
      { id: 'u1', turnId: 't1', role: 'user', content: 'old question '.repeat(30), timestamp: '2026-01-01T00:00:00Z' },
      {
        id: 'a1',
        turnId: 't1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'weather', arguments: '{}' }],
        timestamp: '2026-01-01T00:00:01Z',
      },
      // Missing tool response -> sanitizeToolCallPairs injects syn_a1_c1
      { id: 'u2', turnId: 't2', role: 'user', content: 'follow up', timestamp: '2026-01-01T00:01:00Z' },
      { id: 'a2', turnId: 't2', role: 'assistant', content: 'ok', timestamp: '2026-01-01T00:01:01Z' },
    ];

    const res = await compactIfNeeded({
      messages: msgs,
      todos: [],
      systemPrompt: 'sys',
      tools: [],
      llmProvider: new StubLLMProvider([{ content: 'summary' }]),
      tokenizer: new GptTokenEstimator(),
      config: {
        contextBudgetTokens: 1200,
        highWaterMarkRatio: 0.75,
        lowWaterMarkRatio: 0.35,
        minKeptTurns: 1,
        keepRecentFullTurns: 1,
        maskThresholdChars: 240,
        mode: 'rule',
      },
      force: true,
    });

    expect(res.compaction).toBeDefined();
    expect(res.compaction!.upToMessageId.startsWith('syn_')).toBe(false);
    expect(res.compaction!.upToMessageId).toBe('a1');
    expect(res.compaction!.compactedCount).toBe(2);

    const after = sliceAfterCompaction(msgs, res.compaction);
    expect(after.map((m) => m.id)).toEqual(['u2', 'a2']);
  });

  it('keeps prefixHash stable across Turn 1 reasoning steps and Turn 2 stripping until checkpoint', () => {
    const engine = new ContextEngine({
      systemPrompt: 'static sys',
      tools: makeRegistry().getSchemas(),
      retainReasoningInTurn: true,
    });

    const baseState = {
      sessionId: 's-hash',
      userId: 'u1',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      version: 1,
      todos: [],
      nextTodoSeq: 1,
      maskedMessageIds: [] as string[],
      messages: [
        { id: 'u1', turnId: 't1', role: 'user' as const, content: 'hello', timestamp: '2026-01-01T00:00:00Z' },
      ],
    };

    const t1s1 = engine.build({ state: baseState, currentTurnId: 't1' });

    baseState.messages.push(
      {
        id: 'a1',
        turnId: 't1',
        role: 'assistant' as const,
        thinking: 'internal reasoning',
        content: 'answer',
        timestamp: '2026-01-01T00:00:01Z',
      } as StoredMessage,
    );
    const t1s2 = engine.build({ state: baseState, currentTurnId: 't1' });

    baseState.messages.push({
      id: 'u2',
      turnId: 't2',
      role: 'user' as const,
      content: 'follow up',
      timestamp: '2026-01-01T00:00:02Z',
    });
    const t2s1 = engine.build({ state: baseState, currentTurnId: 't2' });

    expect(t1s1.prefixHash).toBe(t1s2.prefixHash);
    expect(t1s2.prefixHash).toBe(t2s1.prefixHash);

    baseState.maskedMessageIds.push('tool_old');
    const afterMask = engine.build({ state: baseState, currentTurnId: 't2' });
    expect(afterMask.prefixHash).not.toBe(t2s1.prefixHash);

    const afterCompaction = engine.build({
      state: {
        ...baseState,
        latestCompaction: {
          id: 'cmp_1',
          timestamp: '2026-01-01T00:00:03Z',
          upToMessageId: 'a1',
          summary: 'compacted summary',
          compactedCount: 2,
          tokensBefore: 100,
          tokensAfter: 50,
          strategy: 'rule_fallback',
        },
      },
      currentTurnId: 't2',
    });
    expect(afterCompaction.prefixHash).not.toBe(afterMask.prefixHash);
  });
});
