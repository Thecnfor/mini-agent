import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider } from '../src/llm/openai-provider.js';
import { AgentRuntime } from '../src/runtime/agent.js';
import { InMemorySessionStore } from '../src/session/memory-store.js';
import { calculatorTool } from '../src/tools/calculator.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { searchTool } from '../src/tools/search.js';
import { todoTool } from '../src/tools/todo.js';
import { weatherTool } from '../src/tools/weather.js';

const shouldRun = process.env.RUN_LIVE_LLM_TESTS === '1' && Boolean(process.env.LLM_API_KEY);

describe.skipIf(!shouldRun)('live LLM smoke test', () => {
  it('completes a real tool-calling turn against an OpenAI-compatible endpoint', async () => {
    const provider = new OpenAICompatibleProvider({
      apiKey: process.env.LLM_API_KEY!,
      baseURL: process.env.LLM_BASE_URL || undefined,
      model: process.env.LLM_MODEL || 'gpt-4o-mini',
    });

    const registry = new ToolRegistry()
      .register(calculatorTool)
      .register(searchTool)
      .register(weatherTool)
      .register(todoTool)
      .freeze();

    const runtime = new AgentRuntime({
      llmProvider: provider,
      toolRegistry: registry,
      sessionStore: new InMemorySessionStore(),
    });

    const res = await runtime.runTurn({
      userId: 'smoke-user',
      sessionId: 'smoke-session',
      input: 'Calculate (19 * 23) + 7 using the calculator tool and reply with the number.',
    });

    expect(res.status).toBe('completed');
    expect(res.finalAnswer).toContain('444');
  }, 30_000);
});
