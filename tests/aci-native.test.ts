import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { formatMaskedToolOutput } from '../src/context/builder.js';
import { AgentRuntime } from '../src/runtime/agent.js';
import { InMemorySessionStore } from '../src/session/memory-store.js';
import { ToolArtifactStore } from '../src/tools/artifact-store.js';
import { ToolExecutor } from '../src/tools/executor.js';
import { toModelObservation } from '../src/tools/observation.js';
import { createMemoryTool } from '../src/tools/memory.js';
import { createReadDocsTool } from '../src/tools/read-docs.js';
import { readToolOutputTool } from '../src/tools/read-tool-output.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { todoTool } from '../src/tools/todo.js';
import { InMemoryMemoryStore } from '../src/context/memory.js';
import { StubLLMProvider } from './helpers/stub-llm.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const baseCtx = {
  userId: 'u1',
  sessionId: 's1',
  turnId: 't1',
  traceId: 'tr1',
  signal: new AbortController().signal,
};

const bigTool = {
  name: 'big_output',
  description: 'returns a large text body',
  inputSchema: z.object({}),
  sideEffect: 'read' as const,
  idempotency: 'natural' as const,
  idempotent: true,
  async execute() {
    return {
      data: { kind: 'big' },
      text: Array.from({ length: 3000 }, (_, i) => `row ${i + 1}: ${'y'.repeat(24)}`).join('\n'),
    };
  },
};

describe('native ACI observations', () => {
  it('formats errors and truncated outputs into actionable model observations', async () => {
    const registry = new ToolRegistry().register(todoTool).register(readToolOutputTool).freeze();
    const executor = new ToolExecutor(registry);

    const [bad] = await executor.executeBatch(
      [{ id: 'bad', name: 'todo', rawArguments: '{}', parsedArguments: { action: 'add' } }],
      baseCtx,
    );
    const errObs = toModelObservation(bad!.envelope);
    expect(errObs).toContain('ERROR[INVALID_ARGUMENTS]');
    expect(errObs).toContain('retryable: yes');
    expect(errObs).toContain('action="add" requires "title"');
    expect(errObs).toContain('Fix these fields and retry');

    const [unknown] = await executor.executeBatch(
      [{ id: 'u', name: 'missing_tool', rawArguments: '{}', parsedArguments: {} }],
      baseCtx,
    );
    const unknownObs = toModelObservation(unknown!.envelope);
    expect(unknownObs).toContain('ERROR[UNKNOWN_TOOL]');
    expect(unknownObs).toContain('hint: Available tools:');
  });

  it('persists artifact pointers and emits an explicit read_tool_output next action in runtime', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-aci-'));
    tempDirs.push(dir);
    const artifactStore = new ToolArtifactStore({ rootDir: dir });
    const registry = new ToolRegistry().register(bigTool).freeze();
    const llm = new StubLLMProvider([
      { toolCalls: [{ id: 'c1', name: 'big_output', arguments: {} }] },
      { content: 'done' },
    ]);
    const runtime = new AgentRuntime({
      llmProvider: llm,
      toolRegistry: registry,
      sessionStore: new InMemorySessionStore(),
      artifactStore,
      compaction: { contextBudgetTokens: 1024, cacheTtlMs: 0 },
    });

    await runtime.runTurn({ userId: 'u1', sessionId: 's1', input: 'go' });
    const history = await runtime.getHistory('u1', 's1');
    const toolMsg = history.find((m) => m.role === 'tool');
    expect(toolMsg).toBeDefined();
    if (!toolMsg || toolMsg.role !== 'tool') throw new Error('missing tool message');
    expect(toolMsg.artifact?.id).toMatch(/^toolout_/);
    expect(toolMsg.content).toContain('[ACI next]');
    expect(toolMsg.content).toContain(`read_tool_output({ id: "${toolMsg.artifact!.id}"`);

    // 第二次 LLM 请求看到的是原生 observation，而不是旧内部镜像字段。
    const secondReq = llm.requests[1]!;
    const wireTool = secondReq.messages.find((m) => m.role === 'tool');
    expect(wireTool?.content).toContain('[ACI next]');
    expect(wireTool?.content).toContain(toolMsg.artifact!.id);

    // TTL 掩码后仍保留可恢复指针。
    expect(formatMaskedToolOutput('big_output', 5000, toolMsg.artifact!.id)).toContain(
      `read_tool_output({ id: "${toolMsg.artifact!.id}"`,
    );
  });

  it('publishes usage examples in tool schemas for multi-action tools', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mini-agent-docs-'));
    tempDirs.push(root);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(root, 'README.md'), '# docs\n', 'utf8');

    const registry = new ToolRegistry()
      .register(todoTool)
      .register(createMemoryTool(new InMemoryMemoryStore()))
      .register(createReadDocsTool({ workspaceRoot: root, allowedPaths: ['README.md'] }))
      .register(readToolOutputTool)
      .freeze();

    const schemas = new Map(registry.getSchemas().map((s) => [s.name, s]));
    for (const name of ['todo', 'memory', 'read_docs', 'read_tool_output']) {
      expect(Array.isArray(schemas.get(name)!.parameters.examples)).toBe(true);
    }
    expect(JSON.stringify(schemas.get('todo')!.parameters.examples)).toContain('idempotencyKey');
  });
});