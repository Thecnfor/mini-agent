import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ToolArtifactStore } from '../src/tools/artifact-store.js';
import { createCodeModeTool } from '../src/tools/code-mode.js';
import { ToolExecutor } from '../src/tools/executor.js';
import { computeToolOutputBudget } from '../src/tools/output-policy.js';
import { readToolOutputTool } from '../src/tools/read-tool-output.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../src/tools/types.js';
import { getToolResultMeta } from '../src/tools/protocol.js';

function ctx(): ToolContext {
  return {
    userId: 'u1',
    sessionId: 's1',
    turnId: 't1',
    traceId: 'tr1',
    toolCallId: 'c1',
    idempotencyKey: 'k1',
    signal: new AbortController().signal,
  };
}

const longTool: ToolDefinition<z.ZodObject<{ n: z.ZodNumber }>> = {
  name: 'long_output',
  description: 'returns many lines',
  inputSchema: z.object({ n: z.number().int().min(1) }),
  sideEffect: 'read',
  idempotency: 'natural',
  idempotent: true,
  async execute(input) {
    const rows = Array.from({ length: input.n }, (_, i) => `line ${i + 1}: ${'x'.repeat(20)}`).join('\n');
    return { data: { count: input.n }, text: `HEAD\n${rows}\nTAIL` };
  },
};

const echoTool: ToolDefinition<z.ZodObject<{ value: z.ZodNumber }>> = {
  name: 'echo_value',
  description: 'echoes value',
  inputSchema: z.object({ value: z.number() }),
  sideEffect: 'read',
  idempotency: 'natural',
  idempotent: true,
  async execute(input) {
    return { data: { echo: input.value }, text: String(input.value) };
  },
};

describe('MCP tool result protocol and artifact spill', () => {
  it('returns MCP content/structuredContent/isError/_meta and spills truncated full text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-toolout-'));
    try {
      const store = new ToolArtifactStore({ rootDir: dir });
      const registry = new ToolRegistry().register(longTool).register(readToolOutputTool).freeze();
      const executor = new ToolExecutor(registry, { artifactStore: store, contextBudgetTokens: 64_000 });
      const [res] = await executor.executeBatch(
        [{ id: 'call1', name: 'long_output', rawArguments: '{"n": 3000}', parsedArguments: { n: 3000 } }],
        ctx(),
      );
      const env = res!.envelope;
      expect(env.ok).toBe(true);
      expect(env.isError).toBe(false);
      expect(Array.isArray(env.content)).toBe(true);
      expect(env.content[0]).toMatchObject({ type: 'text' });
      expect(env.structuredContent).toEqual({ count: 3000 });
      const meta = getToolResultMeta(env);
      expect(meta?.truncated).toBe(true);
      expect(meta?.artifact?.id).toMatch(/^toolout_/);
      expect(env.text).toContain('full output: toolout://');
      expect(env.truncated).toBe(true);
      expect(env.text.length).toBeLessThanOrEqual(16_000);

      const [readRes] = await executor.executeBatch(
        [
          {
            id: 'call2',
            name: 'read_tool_output',
            rawArguments: JSON.stringify({ id: meta!.artifact!.id, limit: 3 }),
            parsedArguments: { id: meta!.artifact!.id, limit: 3 },
          },
        ],
        ctx(),
      );
      expect(readRes!.envelope.ok).toBe(true);
      expect(readRes!.envelope.text).toContain('line 1:');
      expect(readRes!.envelope.text).toContain('lines 1-3');
      expect((readRes!.envelope.data as { totalLines: number }).totalLines).toBe(3002);

      const [searchRes] = await executor.executeBatch(
        [
          {
            id: 'call3',
            name: 'read_tool_output',
            rawArguments: JSON.stringify({ id: meta!.artifact!.id, query: 'line 776' }),
            parsedArguments: { id: meta!.artifact!.id, query: 'line 776' },
          },
        ],
        ctx(),
      );
      expect(searchRes!.envelope.text).toContain('777: line 776:');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('formats errors as MCP isError results with structured payload', async () => {
    const registry = new ToolRegistry().register(longTool).freeze();
    const executor = new ToolExecutor(registry);
    const [res] = await executor.executeBatch(
      [{ id: 'bad', name: 'nope', rawArguments: '{}', parsedArguments: {} }],
      ctx(),
    );
    expect(res!.envelope.ok).toBe(false);
    expect(res!.envelope.isError).toBe(true);
    expect(res!.envelope.structuredContent).toMatchObject({ errorCode: 'UNKNOWN_TOOL', retryable: true });
    expect(res!.envelope.text).toContain('ERROR[UNKNOWN_TOOL]');
  });

  it('applies adaptive budgets instead of tiny fixed per-tool caps', () => {
    expect(computeToolOutputBudget({ contextBudgetTokens: 64_000 }).maxBytes).toBe(16_000);
    expect(computeToolOutputBudget({ contextBudgetTokens: 128_000 }).maxBytes).toBe(32_000);
    expect(computeToolOutputBudget({ contextBudgetTokens: 256_000 }).maxBytes).toBe(64_000);
    expect(computeToolOutputBudget({ contextBudgetTokens: 256_000, isError: true }).maxBytes).toBe(10_000);
  });

  it('runs nested tool calls in QuickJS and returns only the final value', async () => {
    const registry = new ToolRegistry()
      .register(echoTool)
      .register(createCodeModeTool({ maxExecutionMs: 3_000 }))
      .freeze();
    const executor = new ToolExecutor(registry);
    const [res] = await executor.executeBatch(
      [
        {
          id: 'cm1',
          name: 'run_tools',
          rawArguments: JSON.stringify({
            code: 'const a = tools.echo_value({ value: 20 }); const b = tools.echo_value({ value: 22 }); return { sum: a.echo + b.echo };',
          }),
          parsedArguments: {
            code: 'const a = tools.echo_value({ value: 20 }); const b = tools.echo_value({ value: 22 }); return { sum: a.echo + b.echo };',
          },
        },
      ],
      ctx(),
    );
    expect(res!.envelope.ok).toBe(true);
    expect(res!.envelope.structuredContent).toEqual({ result: { sum: 42 } });
    expect(res!.envelope.text).toBe('{"sum":42}');
  });

  it('fails Code Mode with a model-actionable error on syntax/runtime errors and blocks recursive calls', async () => {
    const registry = new ToolRegistry()
      .register(echoTool)
      .register(createCodeModeTool({ maxExecutionMs: 2_000 }))
      .freeze();
    const executor = new ToolExecutor(registry);
    const [bad] = await executor.executeBatch(
      [
        {
          id: 'cm2',
          name: 'run_tools',
          rawArguments: JSON.stringify({ code: 'throw new Error("boom")' }),
          parsedArguments: { code: 'throw new Error("boom")' },
        },
      ],
      ctx(),
    );
    expect(bad!.envelope.ok).toBe(false);
    expect(bad!.envelope.errorCode).toBe('TOOL_EXECUTION_ERROR');

    const [recursive] = await executor.executeBatch(
      [
        {
          id: 'cm3',
          name: 'run_tools',
          rawArguments: JSON.stringify({ code: 'return tools.run_tools({ code: "return 1" });' }),
          parsedArguments: { code: 'return tools.run_tools({ code: "return 1" });' },
        },
      ],
      ctx(),
    );
    expect(recursive!.envelope.ok).toBe(false);
  });
});
