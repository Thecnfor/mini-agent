import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TurnGate } from '../src/cli/state/turn-gate.js';
import { ToolArtifactStore } from '../src/tools/artifact-store.js';
import { createCodeModeTool, formatQuickJsError } from '../src/tools/code-mode.js';
import { ToolExecutor } from '../src/tools/executor.js';
import { readToolOutputTool } from '../src/tools/read-tool-output.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { getToolResultMeta } from '../src/tools/protocol.js';
import { z } from 'zod';
import type { ToolContext } from '../src/tools/types.js';

function toolCtx(signal: AbortSignal, userId = 'u1'): ToolContext {
  return {
    userId,
    sessionId: 's1',
    turnId: 't1',
    traceId: 'tr1',
    toolCallId: 'c1',
    idempotencyKey: 'k1',
    signal,
    availableTools: [],
    invokeTool: async () => {
      throw new Error('not expected');
    },
  };
}

describe('PR#2 review hardening: ToolArtifactStore 多租户隔离', () => {
  it('同一 userId 可读，其他 userId 按不存在处理', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-art-'));
    try {
      const store = new ToolArtifactStore({ rootDir: dir });
      const art = await store.store('alpha\nbeta', { userId: 'alice' });
      const ok = await store.read(art.id, { userId: 'alice' });
      expect(ok.totalLines).toBe(2);
      await expect(store.read(art.id, { userId: 'bob' })).rejects.toThrow(/not found/i);
      await expect(store.read(art.id)).rejects.toThrow(/not found/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('无归属标记的历史产物保持向后兼容', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-art-'));
    try {
      const store = new ToolArtifactStore({ rootDir: dir });
      const art = await store.store('legacy');
      const res = await store.read(art.id, { userId: 'anyone' });
      expect(res.totalLines).toBe(1);
      expect((await readdir(dir)).sort()).toEqual([`${art.id}.json`, `${art.id}.txt`]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('PR#2 review hardening: 端到端多租户产物隔离', () => {
  it('alice 触发溢出的产物，bob 经 read_tool_output 读取被拒，alice 可读', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-art-e2e-'));
    try {
      const longTool = {
        name: 'long_output',
        description: 'returns many lines',
        inputSchema: z.object({ n: z.number().int().min(1) }),
        sideEffect: 'read' as const,
        idempotency: 'natural' as const,
        idempotent: true,
        async execute(input: { n: number }) {
          const rows = Array.from({ length: input.n }, (_, i) => `line ${i + 1}: ${'x'.repeat(20)}`).join('\n');
          return { data: { count: input.n }, text: rows };
        },
      };
      const store = new ToolArtifactStore({ rootDir: dir });
      const registry = new ToolRegistry().register(longTool).register(readToolOutputTool).freeze();
      const executor = new ToolExecutor(registry, { artifactStore: store, contextBudgetTokens: 64_000 });
      const base = { sessionId: 's1', turnId: 't1', traceId: 'tr1', signal: new AbortController().signal };
      const [spill] = await executor.executeBatch(
        [{ id: 'c1', name: 'long_output', rawArguments: '{"n":3000}', parsedArguments: { n: 3000 } }],
        { userId: 'alice', ...base },
      );
      const artifactId = getToolResultMeta(spill!.envelope)?.artifact?.id;
      expect(artifactId).toMatch(/^toolout_/);

      const readArgs = { id: artifactId!, limit: 3 };
      const [bobRead] = await executor.executeBatch(
        [{ id: 'c2', name: 'read_tool_output', rawArguments: JSON.stringify(readArgs), parsedArguments: readArgs }],
        { userId: 'bob', ...base },
      );
      expect(bobRead!.envelope.ok).toBe(false);
      expect(bobRead!.envelope.errorCode).toBe('NOT_FOUND');

      const [aliceRead] = await executor.executeBatch(
        [{ id: 'c3', name: 'read_tool_output', rawArguments: JSON.stringify(readArgs), parsedArguments: readArgs }],
        { userId: 'alice', ...base },
      );
      expect(aliceRead!.envelope.ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('PR#2 review hardening: code-mode', () => {
  it('formatQuickJsError 不会退化为 [object Object]', () => {
    expect(formatQuickJsError({ name: 'TypeError', message: 'x is not a function' })).toBe(
      'TypeError: x is not a function',
    );
    expect(formatQuickJsError({ message: 'boom' })).toBe('Error: boom');
    expect(formatQuickJsError('plain')).toBe('plain');
  });

  it('运行时错误信息携带真实 message', async () => {
    const tool = createCodeModeTool({ maxExecutionMs: 2_000 });
    const ac = new AbortController();
    await expect(tool.execute({ code: 'throw new Error("boom")' }, toolCtx(ac.signal))).rejects.toMatchObject({
      message: expect.stringContaining('boom'),
    });
  });

  it('执行前已中止则直接抛 ABORTED', async () => {
    const tool = createCodeModeTool();
    const ac = new AbortController();
    ac.abort();
    await expect(tool.execute({ code: 'return 1' }, toolCtx(ac.signal))).rejects.toMatchObject({
      code: 'ABORTED',
    });
  });

  it('嵌套工具调用期间收到中止信号后，后续死循环立即以 ABORTED 终止（而非等到超时）', async () => {
    const tool = createCodeModeTool({ maxExecutionMs: 8_000 });
    const ac = new AbortController();
    const started = Date.now();
    const ctx = toolCtx(ac.signal);
    ctx.availableTools = ['slow'];
    ctx.invokeTool = async () => {
      ac.abort();
      return {
        ok: true,
        text: 'done',
        content: [{ type: 'text', text: 'done' }],
      } as Awaited<ReturnType<NonNullable<ToolContext['invokeTool']>>>;
    };
    await expect(
      tool.execute({ code: 'tools.slow({}); while (true) {}' }, ctx),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it('async/Promise 返回值给出明确错误而非静默返回空对象', async () => {
    const tool = createCodeModeTool({ maxExecutionMs: 2_000 });
    const ac = new AbortController();
    await expect(
      tool.execute({ code: 'return new Promise(() => {});' }, toolCtx(ac.signal)),
    ).rejects.toMatchObject({ message: expect.stringMatching(/Promise/i) });
  });
});

describe('PR#2 review hardening: TurnGate trackHistory', () => {
  it('trackHistory=false 时协议行为一致且历史数组不增长', () => {
    const tracked = new TurnGate();
    const lean = new TurnGate({ trackHistory: false });
    for (const gate of [tracked, lean]) {
      const first = gate.submit('s', 'p1');
      expect(first.kind).toBe('started');
      expect(gate.submit('s', 'p2')).toMatchObject({ kind: 'queued', queueLength: 1 });
      expect(gate.consumeSteering('s')).toEqual(['p2']);
      gate.submit('s', 'p3');
      const fin = gate.finish('s', 1, false);
      expect(fin).toMatchObject({ owned: true });
    }
    expect(tracked.snapshot('s').started.length).toBeGreaterThan(0);
    const snap = lean.snapshot('s');
    expect(snap.started).toEqual([]);
    expect(snap.completed).toEqual([]);
    expect(snap.abortedPrompts).toEqual([]);
    expect(snap.steered).toEqual([]);
    expect(snap.activeId).toBe(tracked.snapshot('s').activeId);
    expect(snap.queue).toEqual(tracked.snapshot('s').queue);
  });
});
