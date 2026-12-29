import { describe, expect, it } from 'vitest';
import {
  addCacheUsage,
  cacheHitPct,
  cacheHitPctOfUsage,
  cacheMissTokens,
} from '../src/llm/cache-metrics.js';
import type { LLMGenerateRequest, LLMGenerateResponse, LLMProvider } from '../src/llm/provider.js';
import { AgentRuntime } from '../src/runtime/agent.js';
import { InMemorySessionStore } from '../src/session/memory-store.js';
import { calculatorTool } from '../src/tools/calculator.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { InMemoryTraceSink } from '../src/trace/sinks.js';
import type { AgentEvent } from '../src/types/events.js';

describe('缓存观测性', () => {
  it('累计所有调用（含工具中间步）的 prompt/cached/miss token 与命中率', () => {
    let totals = addCacheUsage(undefined, { promptTokens: 1000, cachedTokens: 400, completionTokens: 10 });
    totals = addCacheUsage(totals, { promptTokens: 2000, cachedTokens: 1900, completionTokens: 20 });
    expect(totals).toEqual({ calls: 2, promptTokens: 3000, cachedTokens: 2300, completionTokens: 30 });
    expect(cacheHitPct(totals)).toBe(77);
    expect(cacheMissTokens(totals)).toBe(700);
    // 缺失 usage 也计一次调用，但不伪造 token。
    expect(addCacheUsage(totals)).toEqual({ ...totals, calls: 3 });
    expect(cacheHitPct({ promptTokens: 0, cachedTokens: 0 })).toBeUndefined();
    expect(cacheHitPctOfUsage({ promptTokens: 200, cachedTokens: 150 })).toBe(75);
  });

  it('每步都发出 llm_response 并带静态/轮次前缀指纹，跨会话静态前缀保持稳定', async () => {
    const registry = new ToolRegistry().register(calculatorTool).freeze();
    const answers: LLMGenerateResponse[] = [
      {
        content: '',
        toolCalls: [{ id: 'c1', name: 'calculator', arguments: '{"expression":"1+1"}' }],
        finishReason: 'tool_calls',
        model: 'test-model',
        latencyMs: 5,
        usage: { promptTokens: 1000, cachedTokens: 600, completionTokens: 20 },
      },
      {
        content: '2',
        toolCalls: [],
        finishReason: 'stop',
        model: 'test-model',
        latencyMs: 4,
        usage: { promptTokens: 1100, cachedTokens: 1000, completionTokens: 2 },
      },
    ];
    const provider: LLMProvider = {
      async generate(_req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
        return answers.shift()!;
      },
    };
    const sessionStore = new InMemorySessionStore();
    const trace = new InMemoryTraceSink();
    const runtime = new AgentRuntime({ llmProvider: provider, toolRegistry: registry, sessionStore, traceSink: trace });
    const events: AgentEvent[] = [];
    await runtime.runTurn({
      userId: 'u1',
      sessionId: 's-cache-1',
      input: '1+1',
      onEvent: (event) => events.push(event),
    });

    const requests = events.filter((e) => e.type === 'llm_request');
    const responses = events.filter((e) => e.type === 'llm_response');
    expect(requests).toHaveLength(2);
    expect(responses).toHaveLength(2);
    const inspection = await runtime.inspectContext('u1', 's-cache-1');
    expect(inspection.staticPrefixHash).toMatch(/^[0-9a-f]{12}$/);
    expect(requests[0]).toMatchObject({ staticPrefixHash: inspection.staticPrefixHash });
    expect(requests[1]).toMatchObject({ staticPrefixHash: inspection.staticPrefixHash });
    expect(responses.map((r) => r.type === 'llm_response' && r.usage?.promptTokens)).toEqual([1000, 1100]);
    const llmSpans = trace.spans.filter((span) => span.kind === 'llm_call');
    expect(llmSpans).toHaveLength(2);
    expect(llmSpans.every((span) => span.kind === 'llm_call' && span.staticPrefixHash === inspection.staticPrefixHash)).toBe(true);

    // 换一个新会话（首条 user 不同）时，轮次前缀变化但静态前缀不变。
    const other = await runtime.inspectContext('u1', 's-cache-empty');
    expect(other.staticPrefixHash).toBe(inspection.staticPrefixHash);
  });
});
