import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ContextEngine } from '../src/context/engine.js';
import type { LLMGenerateRequest, LLMGenerateResponse, LLMProvider } from '../src/llm/provider.js';
import { AgentRuntime } from '../src/runtime/agent.js';
import { InMemorySessionStore } from '../src/session/memory-store.js';
import type { AppendOptions, SessionRecord } from '../src/session/types.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { AgentError } from '../src/types/errors.js';

const echoTool: ToolDefinition = {
  name: 'echo_x',
  description: 'echo',
  inputSchema: z.object({ v: z.string() }),
  sideEffect: 'read',
  idempotency: 'natural',
  async execute(input) {
    return { data: input, text: String((input as { v: string }).v) };
  },
};

describe('Issue #4: 原子批量落盘与 AbortError 透传', () => {
  it('工具批量落盘失败时不会产生部分 tool 结果，内存与存储均无半落盘', async () => {
    class FailBatchStore extends InMemorySessionStore {
      override async appendBatch(
        _userId: string,
        _sessionId: string,
        _records: readonly SessionRecord[],
        _options?: AppendOptions,
      ): Promise<void> {
        throw new AgentError('STORAGE_ERROR', 'injected batch write failure');
      }
    }
    const store = new FailBatchStore();
    const llm: LLMProvider = {
      async generate(): Promise<LLMGenerateResponse> {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', name: 'echo_x', arguments: '{"v":"a"}' },
            { id: 'c2', name: 'echo_x', arguments: '{"v":"b"}' },
          ],
          finishReason: 'tool_calls',
          model: 'stub',
          latencyMs: 1,
        };
      },
    };
    const runtime = new AgentRuntime({
      llmProvider: llm,
      toolRegistry: new ToolRegistry().register(echoTool).freeze(),
      sessionStore: store,
    });

    await expect(
      runtime.runTurn({ userId: 'u1', sessionId: 's1', input: 'run two' }),
    ).rejects.toMatchObject({ code: 'STORAGE_ERROR' });

    const persisted = (await store.loadState('u1', 's1'))!;
    expect(persisted.messages.filter((m) => m.role === 'tool')).toHaveLength(0);
  });

  it('Step 4 收尾总结遇到 AbortError 时直接抛出 ABORTED，不写入兜底助手回复', async () => {
    const store = new InMemorySessionStore();
    const ac = new AbortController();
    let calls = 0;
    const llm: LLMProvider = {
      async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
        calls += 1;
        if (req.toolChoice === 'none') {
          ac.abort();
          throw new AgentError('ABORTED', 'aborted in wrap-up', { retryable: false });
        }
        return {
          content: '',
          toolCalls: [{ id: `c_${calls}`, name: 'echo_x', arguments: '{"v":"hi"}' }],
          finishReason: 'tool_calls',
          model: 'stub',
          latencyMs: 1,
        };
      },
    };
    const runtime = new AgentRuntime({
      llmProvider: llm,
      toolRegistry: new ToolRegistry().register(echoTool).freeze(),
      sessionStore: store,
      maxStepsPerTurn: 1,
    });

    await expect(
      runtime.runTurn({ userId: 'u1', sessionId: 's-abort-wrap', input: 'go', signal: ac.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    const persisted = (await store.loadState('u1', 's-abort-wrap'))!;
    const last = persisted.messages.at(-1)!;
    // 最后一条应是工具结果，而不是兜底 assistant 回复。
    expect(last.role).toBe('tool');
  });

  it('Phase B 摘要压缩遇到 AbortError 时直接抛出 ABORTED，不降级为 rule_fallback', async () => {
    const ac = new AbortController();
    const llm: LLMProvider = {
      async generate(): Promise<LLMGenerateResponse> {
        ac.abort();
        throw new AgentError('ABORTED', 'aborted in compaction', { retryable: false });
      },
    };
    const engine = new ContextEngine({
      systemPrompt: 'sys',
      tools: [],
      contextBudgetTokens: 2_000,
      compaction: { mode: 'llm', keepRecentFullTurns: 1, minKeptTurns: 1, maskThresholdChars: 200 },
    });
    const store = new InMemorySessionStore();
    const state = await store.getOrCreate('u1', 's-cmp');
    for (let i = 0; i < 6; i++) {
      await store.append('u1', 's-cmp', {
        type: 'message',
        message: {
          id: `u_${i}`,
          turnId: `t_${i}`,
          role: 'user',
          content: `turn ${i} ` + 'x'.repeat(600),
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      });
      await store.append('u1', 's-cmp', {
        type: 'message',
        message: {
          id: `a_${i}`,
          turnId: `t_${i}`,
          role: 'assistant',
          content: `reply ${i} ` + 'y'.repeat(600),
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      });
    }
    const loaded = (await store.loadState('u1', 's-cmp'))!;
    void state;
    await expect(
      engine.compact({ state: loaded, llmProvider: llm, force: true, signal: ac.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
  });
});
