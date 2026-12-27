import { describe, expect, it } from 'vitest';
import { formatTokens } from '../src/cli/theme.js';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  fetchAvailableModels,
  probeGatewayContextWindow,
  resolveModelContextWindowSync,
} from '../src/context/model-limits.js';

describe('smart context window auto-detection', () => {
  it('respects explicit override first, then resolves known models via tokenlens, then defaults to 256k', () => {
    const overridden = resolveModelContextWindowSync({
      model: 'gpt-4o-mini',
      overrideTokens: 524_288,
    });
    expect(overridden).toMatchObject({ tokens: 524_288, source: 'override' });

    const ds = resolveModelContextWindowSync({
      model: 'deepseek-chat',
      baseURL: 'https://api.deepseek.com',
    });
    expect(ds.source).toBe('registry');
    expect(ds.tokens).toBeGreaterThanOrEqual(64_000);

    const gpt41 = resolveModelContextWindowSync({
      model: 'gpt-4.1',
      baseURL: 'https://api.openai.com/v1',
    });
    expect(gpt41.source).toBe('registry');
    expect(gpt41.tokens).toBeGreaterThanOrEqual(1_000_000);

    const unknown = resolveModelContextWindowSync({
      model: 'custom-private-model-v99',
      baseURL: 'https://internal.example.com/v1',
    });
    expect(unknown).toMatchObject({
      tokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
      source: 'default',
    });
    expect(DEFAULT_CONTEXT_WINDOW_TOKENS).toBe(256_000);
  });

  it('probes OpenAI-compatible /models metadata for exact context_length and fails gracefully', async () => {
    const okProbe = await probeGatewayContextWindow({
      apiKey: 'test-key',
      baseURL: 'https://gateway.example.com/v1',
      model: 'my-model-512k',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [{ id: 'my-model-512k', context_length: 524_288 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(okProbe).toMatchObject({ tokens: 524_288, source: 'api' });

    const failedProbe = await probeGatewayContextWindow({
      apiKey: 'test-key',
      baseURL: 'https://gateway.example.com/v1',
      model: 'missing',
      fetchImpl: async () => new Response('Not Found', { status: 404 }),
    });
    expect(failedProbe).toBeNull();
  });

  it('formats 128k / 256k / 512k / 1M token sizes cleanly', () => {
    expect(formatTokens(1_000_000)).toBe('1M');
    expect(formatTokens(512_000)).toBe('512k');
    expect(formatTokens(256_000)).toBe('256k');
    expect(formatTokens(128_000)).toBe('128k');
    expect(formatTokens(1_500)).toBe('1.5k');
    expect(formatTokens(719)).toBe('719');
  });

  it('fetches available chat models, filters non-chat entries, and sorts newest first using API created metadata', async () => {
    const models = await fetchAvailableModels({
      apiKey: 'test-key',
      baseURL: 'https://gateway.example.com/v1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: 'text-embedding-3-small' },
              { id: 'whisper-1' },
              { id: 'vendor-legacy', created: 1_700_000_000, context_length: 32_768 },
              { id: 'vendor-latest', created: 1_760_000_000, context_length: 131_072 },
              { id: 'vendor-gamma', created: 1_730_000_000 },
              { id: 'vendor-alpha', created: 1_730_000_000 },
              { id: 'vendor-iso', created_at: '2026-11-01T00:00:00Z', context_length: 200_000 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    expect(models.map((m) => m.id)).toEqual([
      'vendor-iso',
      'vendor-latest',
      'vendor-alpha',
      'vendor-gamma',
      'vendor-legacy',
    ]);
    expect(models[0]?.contextTokens).toBe(200_000);
    expect(models[1]?.contextTokens).toBe(131_072);
    expect(models[2]?.contextTokens).toBe(DEFAULT_CONTEXT_WINDOW_TOKENS);
    expect(models[4]?.contextTokens).toBe(32_768);

    const empty = await fetchAvailableModels({
      apiKey: 'test-key',
      baseURL: 'https://gateway.example.com/v1',
      fetchImpl: async () => new Response('fail', { status: 500 }),
    });
    expect(empty).toEqual([]);
  });
});
