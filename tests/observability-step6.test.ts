import OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OpenAICompatibleProvider } from '../src/llm/openai-provider.js';
import type { LLMGenerateRequest, LLMGenerateResponse, LLMProvider } from '../src/llm/provider.js';
import { AgentRuntime } from '../src/runtime/agent.js';
import { InMemorySessionStore } from '../src/session/memory-store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { InMemoryTraceSink } from '../src/trace/sinks.js';
import type { AgentEvent } from '../src/types/events.js';

describe('Issue #6: Phase B Trace 与 omitTools 缓存降级告警', () => {
  it('Phase B 摘要压缩写入 kind=llm_call phase=compaction Trace', async () => {
    const store = new InMemorySessionStore();
    for (let i = 0; i < 8; i++) {
      const varied = Array.from({ length: 120 }, (_, j) => `word_${i}_${j}`).join(' ');
      await store.append('u1', 's-cmp-trace', {
        type: 'message',
        message: {
          id: `u_${i}`,
          turnId: `t_${i}`,
          role: 'user',
          content: `turn ${i} ${varied}`,
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      });
      await store.append('u1', 's-cmp-trace', {
        type: 'message',
        message: {
          id: `a_${i}`,
          turnId: `t_${i}`,
          role: 'assistant',
          content: `ans ${i} ${varied}`,
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      });
    }
    const trace = new InMemoryTraceSink();
    const llm: LLMProvider = {
      async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
        return {
          content: req.tools.length === 0 ? '<summary>compressed</summary>' : 'final reply',
          toolCalls: [],
          finishReason: 'stop',
          model: 'test-model',
          latencyMs: 7,
          usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0 },
        };
      },
    };
    const runtime = new AgentRuntime({
      llmProvider: llm,
      toolRegistry: new ToolRegistry().freeze(),
      sessionStore: store,
      traceSink: trace,
      compaction: {
        contextBudgetTokens: 2_000,
        mode: 'llm',
        keepRecentFullTurns: 1,
        minKeptTurns: 1,
        maskThresholdChars: 200,
      },
    });
    const events: AgentEvent[] = [];
    await runtime.runTurn({
      userId: 'u1',
      sessionId: 's-cmp-trace',
      input: 'latest question',
      onEvent: (e) => events.push(e),
    });

    const llmSpans = trace.spans.filter((s) => s.kind === 'llm_call');
    const compactionSpan = llmSpans.find((s) => s.kind === 'llm_call' && s.phase === 'compaction');
    const stepSpan = llmSpans.find((s) => s.kind === 'llm_call' && s.phase === 'step');
    expect(compactionSpan).toBeDefined();
    expect(stepSpan).toBeDefined();
    expect(compactionSpan && compactionSpan.kind === 'llm_call' && compactionSpan.usage?.promptTokens).toBe(100);
    // 单步常规 llm_response 不被压缩调用污染
    expect(events.filter((e) => e.type === 'llm_response')).toHaveLength(1);
  });

  it('tool_choice=none 触发 HTTP 400 降级为 omitTools 时上报 cacheDegraded 信号与告警事件', async () => {
    let callIdx = 0;
    const fakeClient = {
      chat: {
        completions: {
          async create(body: Record<string, unknown>) {
            callIdx += 1;
            if (body.tool_choice === 'none') {
              throw new OpenAI.APIError(
                400,
                { message: 'invalid tool_choice value' },
                'invalid tool_choice value',
                new Headers(),
              );
            }
            return {
              id: `id_${callIdx}`,
              model: 'compat-model',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
            };
          },
        },
      },
    } as unknown as OpenAI;

    const provider = new OpenAICompatibleProvider({
      apiKey: 'test',
      model: 'compat-model',
      client: fakeClient,
    });
    const tools = [{ name: 't1', description: 'd', parameters: { type: 'object', properties: {} } }];

    const first = await provider.generate({
      messages: [{ role: 'user', content: 'hi' }],
      tools,
      toolChoice: 'none',
    });
    expect(first.cacheDegraded).toMatchObject({ code: 'OMIT_TOOLS_CACHE_BUST', firstOccurrence: true });

    const second = await provider.generate({
      messages: [{ role: 'user', content: 'hi again' }],
      tools,
      toolChoice: 'none',
    });
    expect(second.cacheDegraded).toMatchObject({ code: 'OMIT_TOOLS_CACHE_BUST', firstOccurrence: false });

    // 验证 turn-runner 在 Step 4 wrap_up 中发出 cache_degraded 事件与 Trace 字段
    const echoTool: ToolDefinition = {
      name: 'echo_z',
      description: 'echo',
      inputSchema: z.object({}),
      sideEffect: 'read',
      idempotency: 'natural',
      async execute() {
        return { data: {}, text: 'ok' };
      },
    };
    const trace = new InMemoryTraceSink();
    const events: AgentEvent[] = [];
    const runtime = new AgentRuntime({
      llmProvider: {
        async generate(req) {
          if (req.toolChoice === 'none') {
            return {
              content: 'wrapped',
              toolCalls: [],
              finishReason: 'stop',
              model: 'm',
              latencyMs: 1,
              cacheDegraded: { code: 'OMIT_TOOLS_CACHE_BUST', reason: 'bust', firstOccurrence: true },
            };
          }
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'echo_z', arguments: '{}' }],
            finishReason: 'tool_calls',
            model: 'm',
            latencyMs: 1,
          };
        },
      },
      toolRegistry: new ToolRegistry().register(echoTool).freeze(),
      sessionStore: new InMemorySessionStore(),
      traceSink: trace,
      maxStepsPerTurn: 1,
    });
    await runtime.runTurn({
      userId: 'u1',
      sessionId: 's-deg',
      input: 'go',
      onEvent: (e) => events.push(e),
    });

    const degEvt = events.find((e) => e.type === 'cache_degraded');
    expect(degEvt).toMatchObject({ type: 'cache_degraded', phase: 'wrap_up', code: 'OMIT_TOOLS_CACHE_BUST' });
    const wrapSpan = trace.spans.find((s) => s.kind === 'llm_call' && s.phase === 'wrap_up');
    expect(wrapSpan && wrapSpan.kind === 'llm_call' && wrapSpan.cacheDegraded?.code).toBe('OMIT_TOOLS_CACHE_BUST');
  });
});
