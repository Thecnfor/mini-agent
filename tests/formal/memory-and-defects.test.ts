/**
 * 形式化测试 05：记忆层不变量 + 缺陷回归测试
 *
 * 记忆不变量：
 *   M1 隔离：list/recall 严格按 userId 隔离，跨用户删除无效
 *   M2 去重：同内容（大小写/空白差异）只保留一条
 *   M3 评分：召回分数 = 查询 token 覆盖率（两种存储一致），弱命中 < 0.45 被门限过滤
 *   M4 并列排序：时间戳相同时两种实现的排序方向不同（特征化）
 *   M5 校验分歧：InMemory 不校验 userId 安全性，SQLite 拒绝（特征化）
 *   M6 密钥防护：memory 工具拒绝疑似密钥内容
 *
 * 缺陷回归（对应 issue #1 与本次修复）：
 *   D1 memory save → remove → save 相同内容被幂等缓存重放，记忆未写入
 *   D2 熔断触发时 turn 状态被上报为 max_steps
 *   D3 renameSession 不迁移 memories.session_id
 *   D4 截断后输出长度可超过 maxOutputChars
 *   D5 keyed 读超时后幂等键泄漏（锁不释放）
 *   D6 弱相关记忆仍通过 0.45 召回门限
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import { z } from 'zod';
import { InMemoryMemoryStore } from '../../src/context/memory.js';
import { InMemorySessionStore } from '../../src/session/memory-store.js';
import { AgentRuntime } from '../../src/runtime/agent.js';
import { createSqliteStores } from '../../src/storage/factory.js';
import { ToolExecutor } from '../../src/tools/executor.js';
import { ToolError } from '../../src/tools/errors.js';
import { InMemoryIdempotencyStore } from '../../src/tools/idempotency.js';
import { createMemoryTool } from '../../src/tools/memory.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import type { ToolDefinition, ToolExecutionOutput } from '../../src/tools/types.js';
import type { AgentEvent } from '../../src/types/events.js';
import type { ToolCallRequest } from '../../src/types/messages.js';
import { StubLLMProvider } from '../helpers/stub-llm.js';
import { cleanupTempDirs, makeCtx, makeTempDir, userMsg } from './_helpers.js';

afterEach(async () => {
  await cleanupTempDirs();
});

function call(id: string, name: string, args: unknown = {}): ToolCallRequest {
  return { id, name, rawArguments: JSON.stringify(args), parsedArguments: args };
}

describe('记忆层不变量（M1–M6）', () => {
  it('M1：list / recall 严格按 userId 隔离，跨用户删除无效（两种存储）', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            user: fc.constantFrom('alice', 'bob', 'carol'),
            content: fc.constantFrom('likes coffee', 'uses TypeScript', 'prefers Chinese', 'ships fast'),
          }),
          { minLength: 2, maxLength: 12 },
        ),
        async (writes) => {
          const dir = await makeTempDir();
          const bundle = createSqliteStores(dir);
          const stores = [new InMemoryMemoryStore(), bundle.memoryStore];

          try {
            for (const store of stores) {
              for (const w of writes) await store.remember(w.user, w.content, 'fact');

              for (const user of ['alice', 'bob', 'carol']) {
                const listed = await store.list(user);
                expect(listed.every((e) => e.userId === user)).toBe(true);
                const expected = new Set(writes.filter((w) => w.user === user).map((w) => w.content));
                expect(new Set(listed.map((e) => e.content))).toEqual(expected);

                const hits = await store.recall({
                  userId: user,
                  sessionId: 's1',
                  query: 'coffee TypeScript Chinese',
                  turnIndex: 1,
                });
                expect(hits.every((h) => listed.some((e) => e.id === h.id))).toBe(true);
              }

              const aliceEntries = await store.list('alice');
              if (aliceEntries.length > 0) {
                const bobBefore = (await store.list('bob')).length;
                expect(await store.remove('bob', aliceEntries[0]!.id)).toBe(false);
                expect((await store.list('bob')).length).toBe(bobBefore);
                expect((await store.list('alice')).length).toBe(aliceEntries.length);
              }
            }
          } finally {
            bundle.close();
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  it('M2：同内容（大小写 / 空白差异）重复写入只保留一条（两种存储）', async () => {
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    try {
      for (const store of [new InMemoryMemoryStore(), bundle.memoryStore]) {
        const a = await store.remember('u1', 'Prefers  concise   Chinese answers', 'preference');
        const b = await store.remember('u1', 'prefers concise chinese answers', 'preference');
        expect(b.id).toBe(a.id);
        expect(await store.list('u1')).toHaveLength(1);
      }
    } finally {
      bundle.close();
    }
  });

  it('M3：召回分数 = 平滑 IDF + 停用词降权加权覆盖率（SQLite 与 InMemory 同语料一致，弱命中不过 0.45 门限）', async () => {
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    try {
      await bundle.memoryStore.remember('u1', '我们团队使用飞书协作', 'fact');
      await bundle.memoryStore.remember('u1', '报销流程需要在每月 5 日前提交', 'fact');

      const hits = await bundle.memoryStore.recall({
        userId: 'u1',
        sessionId: 's1',
        query: '我们的项目进度如何',
        turnIndex: 1,
      });

      // 8 个查询 bigram 里只命中停用词「我们」1 个 → 远低于 0.45 门限
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((h) => h.content.includes('飞书'))).toBe(true);
      for (const h of hits) {
        expect(h.score).toBeGreaterThan(0);
        expect(h.score!).toBeLessThan(0.45);
      }

      // 全部 token 覆盖 → 满分
      const strong = await bundle.memoryStore.recall({
        userId: 'u1',
        sessionId: 's1',
        query: '我们团队使用飞书协作',
        turnIndex: 1,
      });
      expect(strong[0]!.score).toBe(1);

      const mem = new InMemoryMemoryStore();
      await mem.remember('u1', '我们团队使用飞书协作', 'fact');
      await mem.remember('u1', '报销流程需要在每月 5 日前提交', 'fact');
      const memHits = await mem.recall({
        userId: 'u1',
        sessionId: 's1',
        query: '我们的项目进度如何',
        turnIndex: 1,
      });
      expect(memHits[0]!.score).toBe(hits[0]!.score);
    } finally {
      bundle.close();
    }
  });

  it('M3：高频泛词 + 稀有实体词混合查询（#7）：命中实体词显著高于仅命中泛词', async () => {
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    const mem = new InMemoryMemoryStore();
    try {
      const docs = [
        '上次那个配置怎么改的已经忘了',
        '上次那个接口怎么改的也记录过',
        '上次那个页面怎么改的文档在这里',
        'PostgreSQL index gin tuning note',
        'how to do the last thing please',
        'what can we do about the last one',
      ];
      for (const store of [bundle.memoryStore, mem]) {
        for (const d of docs) await store.remember('u1', d, 'fact');
      }

      for (const store of [bundle.memoryStore, mem]) {
        const cnHits = await store.recall({
          userId: 'u1',
          sessionId: 's1',
          query: '上次那个 PostgreSQL 怎么改的',
          turnIndex: 1,
        });
        expect(cnHits[0]!.content).toContain('PostgreSQL');

        const enHits = await store.recall({
          userId: 'u1',
          sessionId: 's1',
          query: 'how to do the last PostgreSQL tuning',
          turnIndex: 1,
        });
        expect(enHits[0]!.content).toContain('PostgreSQL');
        expect(enHits[0]!.score!).toBeGreaterThan(enHits[1]?.score ?? 0);
      }
    } finally {
      bundle.close();
    }
  });

  it('M4 特征化：时间戳相同时 list() 的并列排序方向不同（InMemory 插入序 / SQLite rowid 倒序）', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    try {
      const mem = new InMemoryMemoryStore();
      for (const store of [mem, bundle.memoryStore]) {
        await store.remember('u1', 'first', 'fact');
        await store.remember('u1', 'second', 'fact');
        await store.remember('u1', 'third', 'fact');
      }

      expect((await mem.list('u1')).map((e) => e.content)).toEqual(['first', 'second', 'third']);
      expect((await bundle.memoryStore.list('u1')).map((e) => e.content)).toEqual(['third', 'second', 'first']);
    } finally {
      bundle.close();
      vi.useRealTimers();
    }
  });

  it('M5 特征化：InMemory 记忆存储不校验 userId 安全性，SQLite 会拒绝（实现分歧）', async () => {
    const mem = new InMemoryMemoryStore();
    await expect(mem.remember('../etc', 'x', 'fact')).resolves.toBeDefined();

    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    try {
      await expect(bundle.memoryStore.remember('../etc', 'x', 'fact')).rejects.toMatchObject({
        code: 'STORAGE_ERROR',
      });
    } finally {
      bundle.close();
    }
  });

  it('M6：memory 工具拒绝疑似密钥内容，且不落库', async () => {
    const store = new InMemoryMemoryStore();
    const executor = new ToolExecutor(new ToolRegistry().register(createMemoryTool(store)).freeze());

    const [res] = await executor.executeBatch(
      [call('c1', 'memory', { action: 'save', content: 'api_key=sk-1234567890abcdefghijklmnop', source: 'fact' })],
      makeCtx(),
    );

    expect(res!.envelope).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED', retryable: false });
    expect(await store.list('u1')).toHaveLength(0);
  });
});

describe('缺陷回归测试（对应 issue #1 与形式化测试期间发现并修复的缺陷）', () => {
  it('D1：memory save → remove → save 相同内容会重新写入（不再被幂等缓存重放）', async () => {
    const store = new InMemoryMemoryStore();
    const executor = new ToolExecutor(new ToolRegistry().register(createMemoryTool(store)).freeze());
    const ctx = makeCtx();

    await executor.executeBatch(
      [call('s1', 'memory', { action: 'save', content: 'Prefers concise Chinese answers', source: 'preference' })],
      ctx,
    );
    const savedId = (await store.list('u1'))[0]!.id;
    await executor.executeBatch([call('r1', 'memory', { action: 'remove', id: savedId })], ctx);
    expect(await store.list('u1')).toHaveLength(0);

    const [again] = await executor.executeBatch(
      [call('s2', 'memory', { action: 'save', content: 'Prefers concise Chinese answers', source: 'preference' })],
      ctx,
    );

    expect(again!.replayed).toBeUndefined();
    expect(await store.list('u1')).toHaveLength(1);
  });

  it('D2：熔断触发时上报独立的 circuit_breaker turn 状态', async () => {
    const failing: ToolDefinition = {
      name: 'always_fail',
      description: 'always fails with a stable error code',
      inputSchema: z.object({ q: z.string() }),
      sideEffect: 'read',
      idempotency: 'natural',
      maxAutoRetries: 0,
      async execute() {
        throw new ToolError('NOT_FOUND', 'nope', { retryable: false });
      },
    };

    const llm = new StubLLMProvider((req) =>
      req.tools.length > 0
        ? { toolCalls: [{ id: `call_${req.messages.length}`, name: 'always_fail', arguments: { q: 'same' } }] }
        : { content: 'synthesized' },
    );

    const runtime = new AgentRuntime({
      llmProvider: llm,
      toolRegistry: new ToolRegistry().register(failing).freeze(),
      sessionStore: new InMemorySessionStore(),
    });

    const events: AgentEvent[] = [];
    const result = await runtime.runTurn({
      userId: 'u1',
      sessionId: 's1',
      input: 'go',
      onEvent: (e) => events.push(e),
    });

    const turnEnd = events.find((e) => e.type === 'turn_end') as { status?: string } | undefined;
    expect(result.status as string).toBe('circuit_breaker');
    expect(turnEnd?.status).toBe('circuit_breaker');
  });

  it('D3：renameSession 迁移 memories.session_id', async () => {
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    try {
      const s0 = await bundle.sessionStore.getOrCreate('u1', 'old');
      await bundle.sessionStore.append(
        'u1',
        'old',
        { type: 'message', message: userMsg('m1', 't1', 'hi') },
        { expectedVersion: s0.version },
      );
      await bundle.memoryStore.remember('u1', 'remember me', 'fact', 'old');

      await bundle.sessionStore.renameSession('u1', 'old', 'new');

      const memories = await bundle.memoryStore.list('u1');
      expect(memories[0]!.sessionId).toBe('new');
    } finally {
      bundle.close();
    }
  });

  it('D4：截断后的工具输出长度必须 <= maxOutputChars（任意阈值，属性测试）', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 20, max: 3000 }),
        fc.integer({ min: 3001, max: 6000 }),
        async (maxOutputChars, textLength) => {
          const tool: ToolDefinition = {
            name: 'echo',
            description: 'echo long text',
            inputSchema: z.object({}),
            sideEffect: 'read',
            idempotency: 'natural',
            maxOutputChars,
            maxAutoRetries: 0,
            async execute() {
              return { data: {}, text: 'x'.repeat(textLength) };
            },
          };
          const executor = new ToolExecutor(new ToolRegistry().register(tool).freeze());
          const [res] = await executor.executeBatch([call('c1', 'echo')], makeCtx());
          expect(res!.envelope.text.length).toBeLessThanOrEqual(maxOutputChars);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('D5：keyed 读超时后释放幂等键，后续同键调用可正常执行', async () => {
    let executions = 0;
    const keyedRead: ToolDefinition = {
      name: 'keyed_read',
      description: 'keyed read that hangs',
      inputSchema: z.object({ key: z.string() }),
      sideEffect: 'read',
      idempotency: 'keyed',
      timeoutMs: 20,
      maxAutoRetries: 0,
      classifyCall: (input) => ({
        sideEffect: 'read',
        idempotency: 'keyed',
        semanticKey: `r:${(input as { key: string }).key}`,
      }),
      async execute() {
        executions += 1;
        // 只有第一次挂起（超时），之后的调用立即成功
        if (executions === 1) return new Promise<ToolExecutionOutput>(() => {});
        return { data: { ok: true }, text: 'read ok' };
      },
    };

    const executor = new ToolExecutor(new ToolRegistry().register(keyedRead).freeze(), {
      idempotencyStore: new InMemoryIdempotencyStore(),
      retryBaseDelayMs: 1,
    });
    const ctx = makeCtx();

    const [first] = await executor.executeBatch([call('c1', 'keyed_read', { key: 'same' })], ctx);
    expect(first!.envelope.errorCode).toBe('TOOL_TIMEOUT');

    const [second] = await executor.executeBatch([call('c2', 'keyed_read', { key: 'same' })], ctx);
    expect(second!.envelope.ok).toBe(true);
    expect(executions).toBe(2);
  });

  it('D6：弱相关记忆不通过召回门限（1/8 token 命中得 0.13）', async () => {
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    try {
      await bundle.memoryStore.remember('u1', '我们团队使用飞书协作', 'fact');
      const hits = await bundle.memoryStore.recall({
        userId: 'u1',
        sessionId: 's1',
        query: '我们的项目进度如何',
        turnIndex: 1,
      });
      const gate = hits.filter((h) => (h.score ?? 1) >= 0.45);
      expect(gate).toHaveLength(0);
    } finally {
      bundle.close();
    }
  });
});
