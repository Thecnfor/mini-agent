import { describe, expect, it } from 'vitest';
import { compactIfNeeded, computeEffectiveWaterMarks } from '../src/context/compactor.js';
import { storedToWireMessage } from '../src/context/builder.js';
import { GptTokenEstimator } from '../src/context/tokenizer.js';
import type { StoredMessage } from '../src/types/messages.js';
import { StubLLMProvider } from './helpers/stub-llm.js';

const messages: StoredMessage[] = [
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

const tokenizer = new GptTokenEstimator();
const fixedTokens = tokenizer.countText('sys') + 8;
const tokensBefore = fixedTokens + tokenizer.countMessages(messages.map((m) => storedToWireMessage(m)));

const baseConfig = {
  highWaterMarkRatio: 0.75,
  lowWaterMarkRatio: 0.35,
  minKeptTurns: 1,
  keepRecentFullTurns: 1,
  maskThresholdChars: 200,
  mode: 'llm' as const,
  cacheTtlMs: 300_000,
};

describe('TTL-aware cache pruning', () => {
  it('defers masking while prompt cache is hot, then prunes after TTL expiry', async () => {
    const tokensForHotBudget = Math.ceil(tokensBefore / 0.85);
    const budget = tokensForHotBudget;
    const wm = computeEffectiveWaterMarks(fixedTokens, { ...baseConfig, contextBudgetTokens: budget });
    expect(tokensBefore).toBeGreaterThan(wm.effectiveHighWaterMark);
    expect(tokensBefore).toBeLessThan(Math.max(wm.effectiveHighWaterMark, Math.floor(budget * 0.92)));

    const hot = await compactIfNeeded({
      messages,
      todos: [],
      systemPrompt: 'sys',
      tools: [],
      llmProvider: new StubLLMProvider([]),
      tokenizer,
      config: { ...baseConfig, contextBudgetTokens: budget },
      cacheIdleMs: 1_000,
    });
    expect(hot).toEqual({ deferredForCache: true });

    const cooled = await compactIfNeeded({
      messages,
      todos: [],
      systemPrompt: 'sys',
      tools: [],
      llmProvider: new StubLLMProvider([]),
      tokenizer,
      config: { ...baseConfig, contextBudgetTokens: budget },
      cacheIdleMs: 300_001,
    });
    expect(cooled.maskCheckpoint?.maskedMessageIds).toEqual(['tool1']);
  });

  it('bypasses TTL protection when approaching the hard context limit', async () => {
    const budget = Math.ceil(tokensBefore / 0.95);
    const emergency = Math.floor(budget * 0.92);
    expect(tokensBefore).toBeGreaterThanOrEqual(emergency);

    const res = await compactIfNeeded({
      messages,
      todos: [],
      systemPrompt: 'sys',
      tools: [],
      llmProvider: new StubLLMProvider([]),
      tokenizer,
      config: { ...baseConfig, contextBudgetTokens: budget },
      cacheIdleMs: 1_000,
    });
    expect(res.deferredForCache).toBeUndefined();
    expect(res.maskCheckpoint?.maskedMessageIds).toEqual(['tool1']);
  });

  it('force compaction ignores the TTL window', async () => {
    const budget = Math.ceil(tokensBefore / 0.85);
    const res = await compactIfNeeded({
      messages,
      todos: [],
      systemPrompt: 'sys',
      tools: [],
      llmProvider: new StubLLMProvider([]),
      tokenizer,
      config: { ...baseConfig, contextBudgetTokens: budget },
      cacheIdleMs: 1,
      force: true,
    });
    expect(res.deferredForCache).toBeUndefined();
    expect(res.maskCheckpoint ?? res.compaction).toBeDefined();
  });
});