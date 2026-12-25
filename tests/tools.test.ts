import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { calculatorTool } from '../src/tools/calculator.js';
import { ToolExecutor } from '../src/tools/executor.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { createSearchTool, getSearchBackendLabel, isDeepSeekConfig, searchTool } from '../src/tools/search.js';
import { todoTool } from '../src/tools/todo.js';
import type { SessionTodoAccess, ToolContext } from '../src/tools/types.js';
import { createWeatherTool, weatherTool } from '../src/tools/weather.js';
import type { TodoItem } from '../src/types/messages.js';

function makeTodoStore(): SessionTodoAccess {
  const items: TodoItem[] = [];
  let seq = 1;
  const snap = () => items.map((t) => ({ ...t }));
  return {
    list: () => snap(),
    add: (title) => {
      const item: TodoItem = { id: `t${seq++}`, title, status: 'open', createdAt: new Date().toISOString() };
      items.push(item);
      return { item: { ...item }, snapshot: snap() };
    },
    complete: (id) => {
      const found = items.find((t) => t.id === id);
      if (!found) return { snapshot: snap() };
      found.status = 'done';
      found.completedAt = new Date().toISOString();
      return { item: { ...found }, snapshot: snap() };
    },
    remove: (id) => {
      const idx = items.findIndex((t) => t.id === id);
      if (idx === -1) return { removed: false, snapshot: snap() };
      items.splice(idx, 1);
      return { removed: true, snapshot: snap() };
    },
  };
}

function makeCtx(todoStore = makeTodoStore()): ToolContext {
  return {
    userId: 'user-a',
    sessionId: 'win-1',
    turnId: 'turn-1',
    traceId: 'trace-1',
    signal: new AbortController().signal,
    todoStore,
  };
}

describe('ToolRegistry & built-in tools', () => {
  it('freezes and returns tool schemas sorted deterministically by name without $schema', () => {
    const registry = new ToolRegistry()
      .register(weatherTool)
      .register(todoTool)
      .register(calculatorTool)
      .register(searchTool)
      .freeze();

    const schemas = registry.getSchemas();
    expect(schemas.map((s) => s.name)).toEqual(['calculator', 'search', 'todo', 'weather']);
    for (const s of schemas) {
      expect(s.parameters).not.toHaveProperty('$schema');
    }
    expect(() => registry.register(calculatorTool)).toThrow();
  });

  it('evaluates safe math expressions and blocks injection / DoS vectors', async () => {
    const ctx = makeCtx();
    const ok1 = await calculatorTool.execute({ expression: '(23 + 17) * 2.5' }, ctx);
    expect(ok1.data).toEqual({ expression: '(23 + 17) * 2.5', result: 100 });

    const ok2 = await calculatorTool.execute({ expression: 'sqrt(144) + round(pi, 2)' }, ctx);
    expect((ok2.data as { result: number }).result).toBeCloseTo(15.14, 5);

    await expect(calculatorTool.execute({ expression: 'import("fs")' }, ctx)).rejects.toThrow();
    await expect(calculatorTool.execute({ expression: 'ones(1000, 1000)' }, ctx)).rejects.toThrow();
    await expect(calculatorTool.execute({ expression: 'x = 1' }, ctx)).rejects.toThrow();
    await expect(calculatorTool.execute({ expression: '1 / 0' }, ctx)).rejects.toThrow();
  });

  it('supports live Open-Meteo weather lookup and handles CITY_NOT_FOUND', async () => {
    const ctx = makeCtx();
    const calls: string[] = [];
    const fakeWeatherFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('geocoding-api.open-meteo.com')) {
        if (url.includes(encodeURIComponent('广州'))) {
          return new Response(
            JSON.stringify({
              results: [{ name: '广州', country: '中国', latitude: 23.13, longitude: 113.26 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(
        JSON.stringify({
          current: { temperature_2m: 25.4 },
          daily: {
            weather_code: [61, 95],
            temperature_2m_min: [20.8, 19.6],
            temperature_2m_max: [27.2, 26.1],
            precipitation_probability_max: [75, 85],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const customWeather = createWeatherTool({ fetchImpl: fakeWeatherFetch });
    const w = await customWeather.execute({ city: '广州', day: 'today' }, ctx);
    expect(w.text).toContain('广州');
    expect(w.text).toContain('小雨');
    expect(w.text).toContain('21~27°C');
    expect(w.text).toContain('降雨概率 75%');
    expect(calls.some((u) => u.includes('api.open-meteo.com'))).toBe(true);

    await expect(customWeather.execute({ city: 'Mars', day: 'today' }, ctx)).rejects.toThrow(/CITY_NOT_FOUND/);

    const added = await todoTool.execute({ action: 'add', title: '带折叠伞' }, ctx);
    expect(added.text).toContain('t1');
    expect(added.text).toContain('Current todos (1 open, 0 done)');

    const completed = await todoTool.execute({ action: 'complete', id: 't1' }, ctx);
    expect(completed.text).toContain('[x] t1 带折叠伞');
  });

  it('auto-unlocks DeepSeek native web search and falls back cleanly to DuckDuckGo and Wikipedia', async () => {
    const ctx = makeCtx();
    expect(isDeepSeekConfig({ baseURL: 'https://api.deepseek.com' })).toBe(true);
    expect(isDeepSeekConfig({ model: 'deepseek-chat' })).toBe(true);
    expect(isDeepSeekConfig({ baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini' })).toBe(false);
    expect(getSearchBackendLabel({ apiKey: 'k', baseURL: 'https://api.deepseek.com' })).toBe('DeepSeek Search');
    expect(getSearchBackendLabel({ apiKey: 'k', baseURL: 'https://api.openai.com/v1' })).toBe('Web Search');
    expect(getSearchBackendLabel({ baseURL: 'https://api.deepseek.com' })).toBe('Web Search');

    // 1. DeepSeek native /v1/tools/search
    let capturedAuth = '';
    let capturedUrl = '';
    let capturedBody = '';
    const dsSearch = createSearchTool({
      apiKey: 'test-key-value',
      baseURL: 'https://api.deepseek.com',
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        const headers = new Headers(init?.headers);
        capturedAuth = headers.get('authorization') ?? '';
        capturedBody = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            results: [
              { title: 'DeepSeek Docs', url: 'https://api-docs.deepseek.com', snippet: 'Official docs' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const dsRes = await dsSearch.execute({ query: 'DeepSeek search', limit: 2, detail: 'concise' }, ctx);
    expect(capturedUrl).toBe('https://api.deepseek.com/v1/tools/search');
    expect(capturedAuth).toBe('Bearer test-key-value');
    expect(JSON.parse(capturedBody)).toMatchObject({ query: 'DeepSeek search', count: 2, need_content: false });
    expect((dsRes.data as { provider: string }).provider).toBe('deepseek');
    expect(dsRes.text).not.toContain('[provider=');
    expect(dsRes.text).toContain('DeepSeek Docs');

    // 2. Fallback to DuckDuckGo with uddg unwrap when DeepSeek fails
    const ddgHtml = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fguide">KV <b>Cache</b> Guide</a>
      <a class="result__snippet">Prefix stability &amp; reuse tips.</a>
    `;
    const ddgFallback = createSearchTool({
      apiKey: 'test-key-value',
      baseURL: 'https://api.deepseek.com',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('deepseek.com')) return new Response('Not found', { status: 404 });
        return new Response(ddgHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
      },
    });
    const ddgRes = await ddgFallback.execute({ query: 'KV Cache', limit: 2, detail: 'concise' }, ctx);
    expect((ddgRes.data as { provider: string }).provider).toBe('duckduckgo');
    expect(ddgRes.text).not.toContain('[provider=');
    expect(ddgRes.text).toContain('https://example.com/guide');
    expect(ddgRes.text).toContain('Prefix stability & reuse tips.');

    // 3. Fallback to Wikipedia when DuckDuckGo returns no hits
    const wikiFallback = createSearchTool({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('duckduckgo.com')) return new Response('<html></html>', { status: 200 });
        return new Response(
          JSON.stringify({
            query: {
              search: [{ title: '缓存', snippet: '计算机中的<b>缓存</b>机制' }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const wikiRes = await wikiFallback.execute({ query: '缓存', limit: 1, detail: 'concise' }, ctx);
    expect((wikiRes.data as { provider: string }).provider).toBe('wikipedia');
    expect(wikiRes.text).not.toContain('[provider=');
    expect(wikiRes.text).toContain('https://zh.wikipedia.org/wiki/');
    expect(wikiRes.text).toContain('计算机中的缓存机制');
  });

  it('runs read tools concurrently, write tools serially, and preserves original result order', async () => {
    const timeline: string[] = [];
    const slowRead = {
      name: 'slow_read',
      description: 'slow read tool',
      inputSchema: z.object({ id: z.string() }),
      sideEffect: 'read' as const,
      idempotent: true,
      async execute(input: { id: string }) {
        timeline.push(`read-start:${input.id}`);
        await new Promise((r) => setTimeout(r, 40));
        timeline.push(`read-end:${input.id}`);
        return { data: input.id, text: `read:${input.id}` };
      },
    };
    const serialWrite = {
      name: 'serial_write',
      description: 'serial write tool',
      inputSchema: z.object({ id: z.string() }),
      sideEffect: 'write' as const,
      idempotent: false,
      async execute(input: { id: string }) {
        timeline.push(`write-start:${input.id}`);
        await new Promise((r) => setTimeout(r, 20));
        timeline.push(`write-end:${input.id}`);
        return { data: input.id, text: `write:${input.id}` };
      },
    };

    const registry = new ToolRegistry().register(slowRead).register(serialWrite).freeze();
    const executor = new ToolExecutor(registry);

    const results = await executor.executeBatch(
      [
        { id: 'c1', name: 'serial_write', rawArguments: '{"id":"w1"}', parsedArguments: { id: 'w1' } },
        { id: 'c2', name: 'slow_read', rawArguments: '{"id":"r1"}', parsedArguments: { id: 'r1' } },
        { id: 'c3', name: 'slow_read', rawArguments: '{"id":"r2"}', parsedArguments: { id: 'r2' } },
        { id: 'c4', name: 'serial_write', rawArguments: '{"id":"w2"}', parsedArguments: { id: 'w2' } },
      ],
      makeCtx(),
    );

    // Output order matches input order exactly.
    expect(results.map((r) => r.toolCall.id)).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(results.map((r) => r.envelope.text)).toEqual(['write:w1', 'read:r1', 'read:r2', 'write:w2']);

    // Both reads started before either finished.
    expect(timeline.indexOf('read-start:r2')).toBeLessThan(timeline.indexOf('read-end:r1'));
    // Second write started only after first write finished.
    expect(timeline.indexOf('write-end:w1')).toBeLessThan(timeline.indexOf('write-start:w2'));
  });

  it('returns structured self-healing errors for bad args, unknown tools, and timeouts, and truncates long outputs', async () => {
    const noisy = {
      name: 'noisy',
      description: 'returns long output',
      inputSchema: z.object({}),
      sideEffect: 'read' as const,
      idempotency: 'natural' as const,
      maxOutputChars: 50,
      async execute() {
        return { data: {}, text: 'A'.repeat(200) };
      },
    };
    const hanging = {
      name: 'hanging',
      description: 'times out',
      inputSchema: z.object({}),
      sideEffect: 'read' as const,
      idempotency: 'natural' as const,
      timeoutMs: 30,
      async execute() {
        await new Promise((r) => setTimeout(r, 200));
        return { data: {}, text: 'never' };
      },
    };

    const registry = new ToolRegistry().register(noisy).register(hanging).register(calculatorTool).freeze();
    const executor = new ToolExecutor(registry);

    const results = await executor.executeBatch(
      [
        { id: 'u1', name: 'nope', rawArguments: '{}', parsedArguments: {} },
        { id: 'u2', name: 'calculator', rawArguments: '{}', parsedArguments: {} },
        { id: 'u3', name: 'noisy', rawArguments: '{}', parsedArguments: {} },
        { id: 'u4', name: 'hanging', rawArguments: '{}', parsedArguments: {} },
      ],
      makeCtx(),
    );

    expect(results[0]?.envelope).toMatchObject({ ok: false, errorCode: 'UNKNOWN_TOOL' });
    expect(results[1]?.envelope).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(results[2]?.envelope).toMatchObject({ ok: true, truncated: true });
    expect(results[2]?.envelope.text).toContain('truncated');
    expect(results[3]?.envelope).toMatchObject({ ok: false, errorCode: 'TOOL_TIMEOUT' });
  });
});
