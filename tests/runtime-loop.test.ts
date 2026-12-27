import { describe, expect, it } from 'vitest';
import { StubLLMProvider } from './helpers/stub-llm.js';
import { AgentRuntime } from '../src/runtime/agent.js';
import { InMemorySessionStore } from '../src/session/memory-store.js';
import { calculatorTool } from '../src/tools/calculator.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { createSearchTool, getSearchBackendLabel, isDeepSeekConfig } from '../src/tools/search.js';
import { todoTool } from '../src/tools/todo.js';
import { createWeatherTool } from '../src/tools/weather.js';
import { InMemoryTraceSink } from '../src/trace/sinks.js';
import type { AgentEvent } from '../src/types/events.js';

const offlineWeatherFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.includes('geocoding-api.open-meteo.com')) {
    if (url.includes(encodeURIComponent('厦门')) || url.includes(encodeURIComponent('广州'))) {
      return new Response(
        JSON.stringify({
          results: [{ name: url.includes(encodeURIComponent('厦门')) ? '厦门' : '广州', country: '中国', latitude: 24.48, longitude: 118.09 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(
    JSON.stringify({
      current: { temperature_2m: 22 },
      daily: {
        weather_code: [1, 2],
        temperature_2m_min: [19, 18],
        temperature_2m_max: [25, 24],
        precipitation_probability_max: [20, 30],
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
};

function makeRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(calculatorTool)
    .register(createSearchTool())
    .register(createWeatherTool({ fetchImpl: offlineWeatherFetch }))
    .register(todoTool)
    .freeze();
}

describe('AgentRuntime 4-step loop', () => {
  it('handles direct replies and records trace spans', async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new AgentRuntime({
      llmProvider: new StubLLMProvider([{ thinking: 'Simple greeting', content: '你好！' }]),
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      traceSink: trace,
    });

    const result = await runtime.runTurn({ userId: 'u1', sessionId: 's1', input: 'hi' });
    expect(result.status).toBe('completed');
    expect(result.finalAnswer).toBe('你好！');
    expect(trace.spans.map((s) => s.kind)).toEqual(['thinking', 'llm_call', 'turn_summary']);
  });

  it('recovers from invalid tool arguments via structured self-healing envelope', async () => {
    const trace = new InMemoryTraceSink();
    const mock = new StubLLMProvider([
      // Step 1: bad city argument (missing required field)
      { toolCalls: [{ id: 'bad1', name: 'weather', arguments: '{}' }] },
      // Step 2: corrected call
      { toolCalls: [{ id: 'ok1', name: 'weather', arguments: { city: '厦门', day: 'today' } }] },
      // Step 3: final answer
      { content: '厦门今天晴间多云，19~25°C。' },
    ]);

    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      traceSink: trace,
    });

    const result = await runtime.runTurn({ userId: 'u1', sessionId: 's-heal', input: '厦门今天天气' });
    expect(result.status).toBe('completed');
    expect(result.steps).toBe(3);

    const toolSpans = trace.spans.filter((s) => s.kind === 'tool_call');
    expect(toolSpans).toHaveLength(2);
    expect(toolSpans[0]).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(toolSpans[1]).toMatchObject({ ok: true });
  });

  it('stops runaway loops with maxStepsPerTurn and synthesizes a final answer with toolChoice=none', async () => {
    const mock = new StubLLMProvider((req) => {
      if (req.toolChoice === 'none') {
        expect(req.tools.length).toBeGreaterThan(0);
        return { content: '已达到最大轮次，以下是当前汇总。' };
      }
      return { toolCalls: [{ id: `c_${Date.now()}`, name: 'calculator', arguments: { expression: '1+1' } }] };
    });

    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      maxStepsPerTurn: 2,
    });

    const result = await runtime.runTurn({ userId: 'u1', sessionId: 's-max', input: 'loop forever' });
    expect(result.status).toBe('max_steps');
    expect(result.steps).toBe(2);
    expect(result.finalAnswer).toContain('最大轮次');
  });

  it('trips the circuit breaker after 3 consecutive identical failing tool calls', async () => {
    const mock = new StubLLMProvider((req) => {
      if (req.toolChoice === 'none') {
        expect(req.tools.length).toBeGreaterThan(0);
        return { content: '检测到重复失败，已终止工具调用。' };
      }
      return { toolCalls: [{ id: 'same_fail', name: 'weather', arguments: { city: 'Atlantis' } }] };
    });

    const runtime = new AgentRuntime({
      llmProvider: mock,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      maxStepsPerTurn: 8,
    });

    const result = await runtime.runTurn({ userId: 'u1', sessionId: 's-cb', input: 'check Atlantis' });
    expect(result.status).toBe('max_steps');
    expect(result.steps).toBe(3);
    expect(result.finalAnswer).toContain('终止');
  });

  it('persists todo_state only on steps that mutate todos and reports circuit breaker accurately when synthesis fails', async () => {
    const store = new InMemorySessionStore();
    const records: string[] = [];
    const origAppend = store.append.bind(store);
    store.append = async (userId, sessionId, record) => {
      records.push(record.type);
      return origAppend(userId, sessionId, record);
    };

    const runtime = new AgentRuntime({
      llmProvider: new StubLLMProvider([
        { toolCalls: [{ id: 't1', name: 'todo', arguments: { action: 'add', title: 'step1 todo' } }] },
        { toolCalls: [{ id: 'w1', name: 'weather', arguments: { city: '广州', day: 'today' } }] },
        { content: 'done' },
      ]),
      toolRegistry: makeRegistry(),
      sessionStore: store,
    });

    await runtime.runTurn({ userId: 'u1', sessionId: 's-todo-once', input: 'add todo then check weather' });
    expect(records.filter((t) => t === 'todo_state')).toHaveLength(1);

    let synthAttempted = false;
    const cbRuntime = new AgentRuntime({
      llmProvider: new StubLLMProvider((req) => {
        if (req.toolChoice === 'none') {
          synthAttempted = true;
          return { error: new Error('synth down') };
        }
        return { toolCalls: [{ id: 'same_fail', name: 'weather', arguments: { city: 'Atlantis' } }] };
      }),
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
      maxStepsPerTurn: 8,
    });
    const cbRes = await cbRuntime.runTurn({ userId: 'u1', sessionId: 's-cb-msg', input: 'Atlantis' });
    expect(synthAttempted).toBe(true);
    expect(cbRes.finalAnswer).toContain('3 consecutive identical failing calls');
  });

  it('emits streaming thinking_delta and content_delta events in order', async () => {
    const events: AgentEvent[] = [];
    const runtime = new AgentRuntime({
      llmProvider: new StubLLMProvider([{ thinking: 'Plan step', content: 'Hello stream' }]),
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
    });

    const result = await runtime.runTurn({
      userId: 'u1',
      sessionId: 's-stream',
      input: 'hi',
      onEvent: (ev) => events.push(ev),
    });

    expect(result.finalAnswer).toBe('Hello stream');
    const thinkingDeltas = events.filter((e) => e.type === 'thinking_delta').map((e) => e.delta).join('');
    const contentDeltas = events.filter((e) => e.type === 'content_delta').map((e) => e.delta).join('');
    expect(thinkingDeltas).toBe('Plan step');
    expect(contentDeltas).toBe('Hello stream');
    expect(isDeepSeekConfig({ baseURL: 'https://api.deepseek.com' })).toBe(true);
    expect(getSearchBackendLabel({ apiKey: 'k', baseURL: 'https://api.deepseek.com' })).toBe('DeepSeek Search');
  });

  it('injects mid-turn human-in-the-loop steering between steps and emits steering_injected', async () => {
    const events: AgentEvent[] = [];
    let steeringDelivered = false;
    const stub = new StubLLMProvider((req, idx) => {
      if (idx === 0) {
        return { toolCalls: [{ id: 'c1', name: 'calculator', arguments: { expression: '2 + 3' } }] };
      }
      const userTexts = req.messages.filter((m) => m.role === 'user').map((m) => m.content);
      return { content: userTexts.some((t) => t.includes('改成英文')) ? 'The result is 5.' : '结果是 5。' };
    });

    const runtime = new AgentRuntime({
      llmProvider: stub,
      toolRegistry: makeRegistry(),
      sessionStore: new InMemorySessionStore(),
    });

    const res = await runtime.runTurn({
      userId: 'u1',
      sessionId: 's-steer',
      input: '算一下 2+3',
      onEvent: (ev) => events.push(ev),
      consumeSteering: () => {
        if (steeringDelivered) return [];
        steeringDelivered = true;
        return ['补充：改成英文回答'];
      },
    });

    expect(res.finalAnswer).toBe('The result is 5.');
    const steerEvent = events.find((e) => e.type === 'steering_injected');
    expect(steerEvent).toMatchObject({
      type: 'steering_injected',
      messages: ['改成英文回答'.includes('补充') ? '补充：改成英文回答' : '补充：改成英文回答'],
    });
    const history = await runtime.getHistory('u1', 's-steer');
    expect(history.some((m) => m.role === 'user' && m.content.includes('改成英文'))).toBe(true);
  });
});
