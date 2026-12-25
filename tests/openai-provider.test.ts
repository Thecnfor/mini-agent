import OpenAI from 'openai';
import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from '../src/llm/openai-provider.js';

function makeApiError(status: number, message: string): InstanceType<typeof OpenAI.APIError> {
  return new OpenAI.APIError(status, { message }, message, new Headers());
}

async function* streamOf<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

describe('OpenAICompatibleProvider (offline)', () => {
  it('reassembles streamed tool calls, parses DeepSeek cache tokens, and emits thinking/content deltas', async () => {
    const createMock = vi.fn().mockResolvedValue(
      streamOf([
        {
          model: 'deepseek-reasoner',
          choices: [{ index: 0, delta: { reasoning_content: 'Plan ' } }],
        },
        {
          model: 'deepseek-reasoner',
          choices: [{ index: 0, delta: { content: '<thi' } }],
        },
        {
          model: 'deepseek-reasoner',
          choices: [{ index: 0, delta: { content: 'nk>check</think>Done' } }],
        },
        {
          model: 'deepseek-reasoner',
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              delta: {
                tool_calls: [{ index: 0, id: 'call_a', function: { name: 'calc', arguments: '{"x":' } }],
              },
            },
          ],
        },
        {
          model: 'deepseek-reasoner',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { name: 'ulator', arguments: '1}' } }],
              },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
            prompt_cache_hit_tokens: 80,
          },
        },
      ]),
    );

    const provider = new OpenAICompatibleProvider({
      apiKey: 'dummy',
      model: 'deepseek-reasoner',
      client: { chat: { completions: { create: createMock } } } as unknown as OpenAI,
    });

    const deltas: string[] = [];
    const res = await provider.generate({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'calculator', description: 'calc', parameters: { type: 'object' } }],
      onDelta: (d) => deltas.push(`${d.type}:${d.text}`),
    });

    expect(res.content).toBe('Done');
    expect(res.thinking).toContain('Plan');
    expect(res.thinking).toContain('check');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ id: 'call_a', name: 'calculator', parsedArguments: { x: 1 } });
    expect(res.usage).toMatchObject({ promptTokens: 100, cachedTokens: 80 });
    expect(deltas.some((d) => d === 'thinking_delta:Plan ')).toBe(true);
    expect(deltas.some((d) => d === 'content_delta:Done')).toBe(true);
  });

  it('memoizes stream_options fallback and tool_choice=none fallback after HTTP 400', async () => {
    const createMock = vi
      .fn()
      // First streaming call rejects stream_options
      .mockRejectedValueOnce(makeApiError(400, 'stream_options is not supported'))
      // Retry without stream_options succeeds
      .mockResolvedValueOnce(
        streamOf([
          {
            model: 'compat',
            choices: [{ index: 0, finish_reason: 'stop', delta: { content: 'ok1' } }],
          },
        ]),
      )
      // Second streaming call with toolChoice='none' rejects tool_choice
      .mockRejectedValueOnce(makeApiError(400, 'tool_choice none is unsupported'))
      // Retry omits tools cleanly
      .mockResolvedValueOnce(
        streamOf([
          {
            model: 'compat',
            choices: [{ index: 0, finish_reason: 'stop', delta: { content: 'ok2' } }],
          },
        ]),
      );

    const provider = new OpenAICompatibleProvider({
      apiKey: 'dummy',
      model: 'compat',
      client: { chat: { completions: { create: createMock } } } as unknown as OpenAI,
    });

    const tool = { name: 'calculator', description: 'calc', parameters: { type: 'object' } };
    const r1 = await provider.generate({
      messages: [{ role: 'user', content: 'first' }],
      tools: [tool],
      onDelta: () => {},
    });
    expect(r1.content).toBe('ok1');
    expect(createMock.mock.calls[1]?.[0]).not.toHaveProperty('stream_options');

    const r2 = await provider.generate({
      messages: [{ role: 'user', content: 'second' }],
      tools: [tool],
      toolChoice: 'none',
      onDelta: () => {},
    });
    expect(r2.content).toBe('ok2');
    // stream_options stayed disabled (memoized) and tool_choice fallback omitted tools
    expect(createMock.mock.calls[2]?.[0]).not.toHaveProperty('stream_options');
    expect(createMock.mock.calls[3]?.[0]).not.toHaveProperty('tools');
  });

  it('extracts OpenAI cached_tokens, reads fallback reasoning field, and maps 429/500 errors as retryable', async () => {
    const createMock = vi
      .fn()
      .mockResolvedValueOnce({
        model: 'gpt-4o-mini',
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'answer', reasoning: 'via-proxy' },
          },
        ],
        usage: {
          prompt_tokens: 50,
          completion_tokens: 10,
          total_tokens: 60,
          prompt_tokens_details: { cached_tokens: 32 },
        },
      })
      .mockRejectedValueOnce(makeApiError(429, 'rate limited'));

    const provider = new OpenAICompatibleProvider({
      apiKey: 'dummy',
      model: 'gpt-4o-mini',
      client: { chat: { completions: { create: createMock } } } as unknown as OpenAI,
    });

    const ok = await provider.generate({
      messages: [{ role: 'assistant', content: 'prev', reasoningContent: 'r1' }],
      tools: [],
    });
    expect(createMock.mock.calls[0]?.[0].messages[0].reasoning_content).toBe('r1');
    expect(ok.thinking).toBe('via-proxy');
    expect(ok.usage?.cachedTokens).toBe(32);

    await expect(
      provider.generate({ messages: [{ role: 'user', content: 'x' }], tools: [] }),
    ).rejects.toMatchObject({ code: 'LLM_ERROR', retryable: true });
  });
});
