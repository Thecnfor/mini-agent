/**
 * 形式化测试 04：上下文工程的压缩与前缀不变量
 *
 * 不变量：
 *   C1 配对：线上上下文中 assistant(tool_calls) 与 tool 响应严格成对
 *   C2 结构：system 恒在 index 0；有压缩时 index 1/2 为摘要 user/assistant 对
 *   C3 原子性：压缩锚点存在于原始消息、非合成消息；保留区从 user 消息开始
 *   C4 单调缩小：非强制压缩若产出记录，则 tokensAfter < tokensBefore
 *   C5 掩码：只增长不重复；掩码后内容变短且保留 toolCallId；只掩码超阈值工具输出
 *   C6 待办保全：所有未完成待办 id 一定出现在摘要中（rule 与 llm 两种模式）
 *   C7 修复幂等：sanitizeToolCallPairs(sanitize(x)) == sanitize(x)，且无孤立/悬挂
 *   C8 前缀哈希：仅随 system/tools/压缩/掩码/首条 user 变化，尾部追加不变
 *   C9 无抖动：同一状态连续压缩不会产出相同锚点，且第二次仍严格缩小
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { ContextEngine } from '../../src/context/engine.js';
import { compactIfNeeded } from '../../src/context/compactor.js';
import { formatMaskedToolOutput, sanitizeToolCallPairs, sliceAfterCompaction } from '../../src/context/builder.js';
import { GptTokenEstimator } from '../../src/context/tokenizer.js';
import type { CompactionConfig } from '../../src/context/compactor.js';
import type { SessionState } from '../../src/session/types.js';
import type { LLMMessage, StoredMessage, TodoItem } from '../../src/types/messages.js';
import { StubLLMProvider } from '../helpers/stub-llm.js';
import { assistantMsg, toolMsg, userMsg } from './_helpers.js';

const charArb = fc.constantFrom('a', 'b', 'c', ' ', '1', 'x');
const textArb = (min: number, max: number) =>
  fc.array(charArb, { minLength: min, maxLength: max }).map((chars) => chars.join(''));

const toolCallArb = fc.record({
  name: fc.constantFrom('search', 'weather', 'read_docs'),
  outLen: fc.integer({ min: 0, max: 900 }),
  ok: fc.boolean(),
});

const turnArb = fc.record({
  userText: textArb(1, 60),
  toolCalls: fc.array(toolCallArb, { maxLength: 3 }),
  assistantText: textArb(0, 80),
});

const convoArb = fc.array(turnArb, { minLength: 2, maxLength: 8 });

const configArb: fc.Arbitrary<CompactionConfig> = fc.record({
  contextBudgetTokens: fc.integer({ min: 400, max: 6000 }),
  highWaterMarkRatio: fc.double({ min: 0.5, max: 0.95, noNaN: true }),
  lowWaterMarkRatio: fc.double({ min: 0.15, max: 0.45, noNaN: true }),
  minKeptTurns: fc.integer({ min: 1, max: 3 }),
  keepRecentFullTurns: fc.integer({ min: 1, max: 4 }),
  maskThresholdChars: fc.integer({ min: 40, max: 500 }),
  mode: fc.constantFrom('rule' as const, 'llm' as const),
});

function buildConversation(turns: ReadonlyArray<{
  userText: string;
  toolCalls: ReadonlyArray<{ name: string; outLen: number; ok: boolean }>;
  assistantText: string;
}>): StoredMessage[] {
  const msgs: StoredMessage[] = [];
  turns.forEach((turn, ti) => {
    const turnId = `t${ti}`;
    const ts = `2026-01-01T00:00:${String(ti).padStart(2, '0')}.000Z`;
    msgs.push(userMsg(`u${ti}`, turnId, turn.userText, ts));
    if (turn.toolCalls.length > 0) {
      msgs.push(
        assistantMsg(
          `a${ti}`,
          turnId,
          '',
          turn.toolCalls.map((tc, i) => ({ id: `call_${ti}_${i}`, name: tc.name, arguments: '{}' })),
          ts,
        ),
      );
      turn.toolCalls.forEach((tc, i) => {
        msgs.push(toolMsg(`tool${ti}_${i}`, turnId, `call_${ti}_${i}`, tc.name, 'x'.repeat(tc.outLen), tc.ok, ts));
      });
    }
    msgs.push(assistantMsg(`f${ti}`, turnId, turn.assistantText, undefined, ts));
  });
  return msgs;
}

function makeState(messages: StoredMessage[], todos: TodoItem[] = []): SessionState {
  return {
    sessionId: 's1',
    userId: 'u1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    messages,
    todos,
    nextTodoSeq: todos.length + 1,
    maskedMessageIds: [],
  };
}

function assertWirePairing(wire: readonly LLMMessage[]): void {
  const pending = new Set<string>();
  for (const msg of wire) {
    if (msg.role === 'tool') {
      expect(pending.has(msg.toolCallId)).toBe(true);
      pending.delete(msg.toolCallId);
      continue;
    }
    expect(pending.size).toBe(0);
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) pending.add(tc.id);
    }
  }
  expect(pending.size).toBe(0);
}

function assertStoredPairing(msgs: readonly StoredMessage[]): void {
  const pending = new Set<string>();
  for (const msg of msgs) {
    if (msg.role === 'tool') {
      expect(pending.has(msg.toolCallId)).toBe(true);
      pending.delete(msg.toolCallId);
      continue;
    }
    expect(pending.size).toBe(0);
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) pending.add(tc.id);
    }
  }
  expect(pending.size).toBe(0);
}

const stubLlm = () => new StubLLMProvider([{ content: 'summary' }]);

describe('上下文压缩：结构与配对不变量', () => {
  it('C1 + C2：强制压缩并应用检查点后，线上上下文配对完整且结构正确', async () => {
    await fc.assert(
      fc.asyncProperty(convoArb, configArb, async (turns, config) => {
        const messages = buildConversation(turns);
        const state = makeState(messages);
        const engine = new ContextEngine({ tools: [], compaction: config });

        const res = await engine.compact({ state, llmProvider: stubLlm(), force: true });
        if (res.maskCheckpoint) state.maskedMessageIds.push(...res.maskCheckpoint.maskedMessageIds);
        if (res.compaction) state.latestCompaction = res.compaction;

        const built = engine.build({ state, currentTurnId: 't0' });

        expect(built.messages[0]!.role).toBe('system');
        if (state.latestCompaction) {
          expect(built.messages[1]!.role).toBe('user');
          expect(String(built.messages[1]!.content)).toContain('[Session Summary');
          expect(built.messages[2]!.role).toBe('assistant');
        }
        assertWirePairing(built.messages);
      }),
      { numRuns: 50 },
    );
  });

  it('C3：压缩锚点合法，保留区从 user 消息开始，且保留区内部配对完整', async () => {
    await fc.assert(
      fc.asyncProperty(convoArb, configArb, async (turns, config) => {
        const messages = buildConversation(turns);
        const state = makeState(messages);
        const engine = new ContextEngine({ tools: [], compaction: config });

        const res = await engine.compact({ state, llmProvider: stubLlm(), force: true });
        expect(res.compaction).toBeDefined();
        const compaction = res.compaction!;

        const ids = messages.map((m) => m.id);
        expect(ids).toContain(compaction.upToMessageId);
        expect(compaction.upToMessageId.startsWith('syn_')).toBe(false);

        const kept = sliceAfterCompaction(messages, compaction);
        if (kept.length > 0) expect(kept[0]!.role).toBe('user');
        assertStoredPairing(sanitizeToolCallPairs(kept));
      }),
      { numRuns: 50 },
    );
  });

  it('C4：非强制压缩若产出记录则严格缩小（防抖守卫）', async () => {
    await fc.assert(
      fc.asyncProperty(convoArb, configArb, async (turns, config) => {
        const messages = buildConversation(turns);
        const state = makeState(messages);
        const engine = new ContextEngine({ tools: [], compaction: config });

        const res = await engine.compact({ state, llmProvider: stubLlm(), force: false });
        if (res.compaction) {
          expect(res.compaction.tokensAfter).toBeLessThan(res.compaction.tokensBefore);
        }
      }),
      { numRuns: 50 },
    );
  });

  it('C5：掩码检查点只增长不重复，只作用于超阈值工具输出，且保留 toolCallId', async () => {
    await fc.assert(
      fc.asyncProperty(convoArb, configArb, async (turns, config) => {
        const messages = buildConversation(turns);
        const state = makeState(messages);
        const engine = new ContextEngine({ tools: [], compaction: config });

        const res = await engine.compact({ state, llmProvider: stubLlm(), force: true });
        const masked = res.maskCheckpoint?.maskedMessageIds ?? [];
        expect(new Set(masked).size).toBe(masked.length);

        const toolById = new Map(
          messages.filter((m) => m.role === 'tool').map((m) => [m.id, m as Extract<StoredMessage, { role: 'tool' }>]),
        );
        for (const id of masked) {
          const msg = toolById.get(id);
          expect(msg).toBeDefined();
          expect(msg!.content.length).toBeGreaterThan(config.maskThresholdChars);
        }

        state.maskedMessageIds.push(...masked);
        expect(new Set(state.maskedMessageIds).size).toBe(state.maskedMessageIds.length);
        // 幂等：重复对同一状态构建上下文，结果字节一致
        const builtOnce = engine.build({ state, currentTurnId: 't0' });
        const builtTwice = engine.build({ state, currentTurnId: 't0' });
        expect(builtTwice).toEqual(builtOnce);

        const built = engine.build({ state, currentTurnId: 't0' });
        for (const msg of built.messages) {
          if (msg.role !== 'tool') continue;
          const original = toolById.get(
            messages.find((m) => m.role === 'tool' && m.toolCallId === msg.toolCallId)?.id ?? '',
          );
          if (!original) continue;
          if (masked.includes(original.id)) {
            // 掩码内容是确定性函数：与工具名 + 原始长度一一对应（重复应用结果相同）
            expect(msg.content).toBe(formatMaskedToolOutput(original.toolName, original.content.length));
          }
          expect(msg.toolCallId).toBe(original.toolCallId);
        }
        assertWirePairing(built.messages);
      }),
      { numRuns: 40 },
    );
  });

  it('C6：未完成待办 id 一定出现在摘要中（rule 与 llm 两种模式）', async () => {
    await fc.assert(
      fc.asyncProperty(convoArb, configArb, async (turns, config) => {
        const messages = buildConversation(turns);
        const todos: TodoItem[] = [
          { id: 't1', title: 'open one', status: 'open', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 't2', title: 'open two', status: 'open', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 't3', title: 'done', status: 'done', createdAt: '2026-01-01T00:00:00.000Z' },
        ];
        const state = makeState(messages, todos);
        const engine = new ContextEngine({ tools: [], compaction: config });

        const res = await engine.compact({ state, llmProvider: stubLlm(), force: true });
        expect(res.compaction).toBeDefined();
        expect(res.compaction!.summary).toContain('t1');
        expect(res.compaction!.summary).toContain('t2');
      }),
      { numRuns: 40 },
    );
  });

  it('C7：sanitizeToolCallPairs 幂等，且能修复随机破坏（丢响应 / 孤立 tool）', () => {
    const brokenArb = convoArb.chain((turns) => {
      const msgs = buildConversation(turns);
      return fc
        .record({
          dropIdx: fc.array(fc.integer({ min: 0, max: Math.max(0, msgs.length - 1) }), { maxLength: 3 }),
          orphans: fc.array(fc.record({ id: fc.constantFrom('orphan1', 'orphan2'), toolCallId: fc.constantFrom('ghost1', 'ghost2') }), {
            maxLength: 2,
          }),
        })
        .map(({ dropIdx, orphans }) => {
          const kept = msgs.filter((_, i) => !dropIdx.includes(i));
          const extra = orphans.map((o) => toolMsg(o.id, 'tx', o.toolCallId, 'search', 'stale', true));
          return [...kept, ...extra];
        });
    });

    fc.assert(
      fc.property(brokenArb, (messages) => {
        const once = sanitizeToolCallPairs(messages);
        const twice = sanitizeToolCallPairs(once);
        expect(twice).toEqual(once);
        assertStoredPairing(once);
      }),
      { numRuns: 80 },
    );
  });

  it('C8：prefixHash 只随 system/tools/压缩/掩码/首条 user 变化，尾部追加不变', () => {
    fc.assert(
      fc.property(convoArb, (turns) => {
        const messages = buildConversation(turns);
        const state = makeState(messages);
        const engine = new ContextEngine({ tools: [], systemPrompt: 'static sys' });

        const base = engine.build({ state, currentTurnId: 't0' }).prefixHash;
        expect(engine.build({ state, currentTurnId: 't0' }).prefixHash).toBe(base);

        // 尾部追加一轮：前缀不变
        state.messages.push(userMsg('uExtra', 'tExtra', 'follow up'));
        state.messages.push(assistantMsg('fExtra', 'tExtra', 'reply'));
        const afterTail = engine.build({ state, currentTurnId: 'tExtra' }).prefixHash;
        expect(afterTail).toBe(base);

        // 掩码集合变化：前缀改变
        state.maskedMessageIds.push('tool0_0');
        const afterMask = engine.build({ state, currentTurnId: 'tExtra' }).prefixHash;
        expect(afterMask).not.toBe(base);

        // 压缩检查点变化：前缀改变
        state.latestCompaction = {
          id: 'cmp_1',
          timestamp: '2026-01-01T00:00:00.000Z',
          upToMessageId: 'u0',
          summary: 'compacted summary',
          compactedCount: 1,
          tokensBefore: 100,
          tokensAfter: 50,
          strategy: 'rule_fallback',
        };
        const afterCompaction = engine.build({ state, currentTurnId: 'tExtra' }).prefixHash;
        expect(afterCompaction).not.toBe(afterMask);

        // system prompt 变化：前缀改变
        const other = new ContextEngine({ tools: [], systemPrompt: 'different sys' });
        expect(other.build({ state, currentTurnId: 'tExtra' }).prefixHash).not.toBe(afterCompaction);
      }),
      { numRuns: 40 },
    );
  });

  it('C9：连续压缩不抖动 —— 第二次要么无操作，要么锚点前进且仍严格缩小', async () => {
    await fc.assert(
      fc.asyncProperty(convoArb, configArb, async (turns, config) => {
        const messages = buildConversation(turns);
        const state = makeState(messages);
        const engine = new ContextEngine({ tools: [], compaction: config });

        const first = await engine.compact({ state, llmProvider: stubLlm(), force: true });
        expect(first.compaction).toBeDefined();
        if (first.maskCheckpoint) state.maskedMessageIds.push(...first.maskCheckpoint.maskedMessageIds);
        state.latestCompaction = first.compaction!;

        const second = await engine.compact({ state, llmProvider: stubLlm(), force: false });
        if (second.compaction) {
          expect(second.compaction.upToMessageId).not.toBe(first.compaction!.upToMessageId);
          expect(second.compaction.tokensAfter).toBeLessThan(second.compaction.tokensBefore);
        }
      }),
      { numRuns: 40 },
    );
  });

  it('特征化：sliceAfterCompaction 遇到未知锚点时回退为全量消息', () => {
    const messages = buildConversation([
      { userText: 'q1', toolCalls: [], assistantText: 'a1' },
      { userText: 'q2', toolCalls: [], assistantText: 'a2' },
    ]);
    const sliced = sliceAfterCompaction(messages, {
      id: 'cmp_x',
      timestamp: '2026-01-01T00:00:00.000Z',
      upToMessageId: 'does-not-exist',
      summary: 's',
      compactedCount: 0,
      tokensBefore: 10,
      tokensAfter: 5,
      strategy: 'rule_fallback',
    });
    expect(sliced.map((m) => m.id)).toEqual(messages.map((m) => m.id));
  });

  it('特征化：force 压缩跳过防抖守卫 —— 摘要过长时上下文会变大（/compact 的潜在反向效果）', async () => {
    const messages = buildConversation([
      { userText: 'q1', toolCalls: [], assistantText: 'a1' },
      { userText: 'q2', toolCalls: [], assistantText: 'a2' },
    ]);
    const state = makeState(messages);
    const engine = new ContextEngine({
      tools: [],
      compaction: { contextBudgetTokens: 400, mode: 'llm', minKeptTurns: 1, keepRecentFullTurns: 1 },
    });
    const verboseSummarizer = new StubLLMProvider([{ content: 'y'.repeat(4000) }]);

    const res = await engine.compact({ state, llmProvider: verboseSummarizer, force: true });
    expect(res.compaction).toBeDefined();
    expect(res.compaction!.tokensAfter).toBeGreaterThan(res.compaction!.tokensBefore);
  });

  it('结构基线：tokenizer 与水位线计算自洽（固定开销被扣除后才算动态预算）', () => {
    const tokenizer = new GptTokenEstimator();
    const engine = new ContextEngine({ tools: [] });
    const info = engine.inspect(makeState([]), 's1', true);
    expect(info.fixedTokens).toBeGreaterThan(0);
    expect(info.dynamicBudgetTokens).toBe(Math.max(0, info.contextBudgetTokens - info.fixedTokens));
    expect(info.effectiveHighWaterMark).toBeGreaterThan(info.effectiveLowWaterMark);
    expect(tokenizer.countText('hello world')).toBeGreaterThan(0);
  });

  it('直接调用 compactIfNeeded：单轮对话永不压缩（turns <= 1 早退）', async () => {
    const messages = buildConversation([{ userText: 'only', toolCalls: [], assistantText: 'one' }]);
    const res = await compactIfNeeded({
      messages,
      todos: [],
      systemPrompt: 'sys',
      tools: [],
      llmProvider: stubLlm(),
      tokenizer: new GptTokenEstimator(),
      config: {
        contextBudgetTokens: 200,
        highWaterMarkRatio: 0.5,
        lowWaterMarkRatio: 0.2,
        minKeptTurns: 1,
        keepRecentFullTurns: 1,
        maskThresholdChars: 50,
        mode: 'rule',
      },
      force: true,
    });
    expect(res).toEqual({});
  });
});
