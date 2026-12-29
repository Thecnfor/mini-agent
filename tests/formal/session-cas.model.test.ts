/**
 * 形式化测试 01：会话存储的乐观 CAS（模型测试）
 *
 * 方法：显式参考模型 + fast-check 随机操作序列（失败时 fast-check 输出 seed 与反例）。
 *
 * 不变量：
 *   I1 append-only：已存消息序列 == 参考模型日志（无丢失、无重复、无乱序）
 *   I2 版本记账：store.version == 参考模型 version（每次成功追加恰好 +1）
 *   I3 过期 expectedVersion 必须被拒绝（CONCURRENCY_CONFLICT）且不产生任何副作用
 *   I4 版本单调不减
 *   I5 无 CAS 追加（last-writer-wins）会让其他 handle 的缓存版本失效，但不破坏 I1/I2
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { InMemorySessionStore } from '../../src/session/memory-store.js';
import { createSqliteStores } from '../../src/storage/factory.js';
import type { SessionRecord, SessionStore } from '../../src/session/types.js';
import { AgentError } from '../../src/types/errors.js';
import { cleanupTempDirs, makeTempDir, userMsg } from './_helpers.js';

afterEach(async () => {
  await cleanupTempDirs();
});

type Op =
  | { kind: 'append'; handle: 0 | 1 }
  | { kind: 'stale'; handle: 0 | 1; back: number }
  | { kind: 'reload'; handle: 0 | 1 }
  | { kind: 'appendNoCas'; handle: 0 | 1 };

const handleArb = fc.constantFrom(0 as const, 1 as const);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant('append' as const), handle: handleArb }),
  fc.record({ kind: fc.constant('stale' as const), handle: handleArb, back: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ kind: fc.constant('reload' as const), handle: handleArb }),
  fc.record({ kind: fc.constant('appendNoCas' as const), handle: handleArb }),
);

function isConflict(err: unknown): boolean {
  return err instanceof AgentError && err.code === 'CONCURRENCY_CONFLICT';
}

function messageRecord(id: string): SessionRecord {
  return { type: 'message', message: userMsg(id, 't1', `content-${id}`) };
}

/**
 * 在两个 handle（可以是同一存储的两个视图，也可以是两个独立 SQLite 连接）上执行脚本，
 * 每步之后校验 I1–I4。
 */
async function runScript(stores: readonly [SessionStore, SessionStore], ops: readonly Op[]): Promise<void> {
  const initial = await stores[0].getOrCreate('u1', 's1');
  const model = { version: initial.version, log: [] as string[] };
  const cached: [number, number] = [initial.version, initial.version];
  let prevVersion = initial.version;
  let counter = 0;

  const checkInvariants = async (): Promise<void> => {
    const state = await stores[0].loadState('u1', 's1');
    expect(state).toBeDefined();
    // I1
    expect(state!.messages.map((m) => m.id)).toEqual(model.log);
    // I2
    expect(state!.version).toBe(model.version);
    // I4
    expect(state!.version).toBeGreaterThanOrEqual(prevVersion);
    prevVersion = state!.version;
  };

  for (const op of ops) {
    const store = stores[op.handle];

    if (op.kind === 'append') {
      const id = `m${counter++}`;
      try {
        await store.append('u1', 's1', messageRecord(id), { expectedVersion: cached[op.handle] });
        model.version += 1;
        model.log.push(id);
        cached[op.handle] = model.version;
      } catch (err) {
        // I3：只有冲突这一种合法失败，且状态不变
        expect(isConflict(err)).toBe(true);
        const current = await stores[0].loadState('u1', 's1');
        expect(current!.version).toBe(model.version);
        expect(current!.messages.map((m) => m.id)).toEqual(model.log);
        cached[op.handle] = current!.version;
      }
    } else if (op.kind === 'stale') {
      if (model.version >= 1) {
        const expected = model.version - op.back; // 必然小于当前版本
        const id = `m${counter++}`;
        let threw: unknown;
        let resolved = false;
        try {
          await store.append('u1', 's1', messageRecord(id), { expectedVersion: expected });
          resolved = true;
        } catch (err) {
          threw = err;
        }
        expect(resolved).toBe(false);
        expect(isConflict(threw)).toBe(true);
        expect(model.log).not.toContain(id);
      }
    } else if (op.kind === 'reload') {
      const current = await store.loadState('u1', 's1');
      cached[op.handle] = current!.version;
    } else {
      const id = `m${counter++}`;
      await store.append('u1', 's1', messageRecord(id)); // 无 CAS：必然成功
      model.version += 1;
      model.log.push(id);
      // I5：两个 handle 的缓存版本都过期了，后续 append 必须冲突或先 reload
    }

    await checkInvariants();
  }
}

describe('会话存储：乐观 CAS 的模型测试', () => {
  it('I1 + I2 + I4 + I5：InMemorySessionStore 随机操作序列下不变量恒成立', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 30 }), async (ops) => {
        const store = new InMemorySessionStore();
        await runScript([store, store], ops);
      }),
      { numRuns: 80 },
    );
  });

  it('I1 + I2 + I4 + I5：SqliteSessionStore（两个独立连接）随机操作序列下不变量恒成立', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 25 }), async (ops) => {
        const dir = await makeTempDir();
        const a = createSqliteStores(dir);
        const b = createSqliteStores(dir);
        try {
          await runScript([a.sessionStore, b.sessionStore], ops);
        } finally {
          a.close();
          b.close();
        }
      }),
      { numRuns: 30 },
    );
  });

  it('I3：过期 expectedVersion 被拒绝且不产生副作用（两种存储一致）', async () => {
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    const stores: SessionStore[] = [new InMemorySessionStore(), bundle.sessionStore];

    for (const store of stores) {
      const s0 = await store.getOrCreate('u1', 's1');
      await store.append('u1', 's1', messageRecord('m1'), { expectedVersion: s0.version });
      const before = await store.loadState('u1', 's1');

      let threw: unknown;
      let resolved = false;
      try {
        await store.append('u1', 's1', messageRecord('m2'), { expectedVersion: s0.version });
        resolved = true;
      } catch (err) {
        threw = err;
      }

      expect(resolved).toBe(false);
      expect(isConflict(threw)).toBe(true);
      const after = await store.loadState('u1', 's1');
      expect(after!.version).toBe(before!.version);
      expect(after!.messages.map((m) => m.id)).toEqual(['m1']);
    }

    bundle.close();
  });

  it('I3：删除会话后用旧版本号追加必须冲突，且会话保持不存在（两种存储一致）', async () => {
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    const stores: SessionStore[] = [new InMemorySessionStore(), bundle.sessionStore];

    for (const store of stores) {
      const s0 = await store.getOrCreate('u1', 's1');
      await store.append('u1', 's1', messageRecord('m1'), { expectedVersion: s0.version });
      expect(await store.deleteSession!('u1', 's1')).toBe(true);

      let threw: unknown;
      let resolved = false;
      try {
        await store.append('u1', 's1', messageRecord('m2'), { expectedVersion: s0.version + 1 });
        resolved = true;
      } catch (err) {
        threw = err;
      }
      expect(resolved).toBe(false);
      expect(isConflict(threw)).toBe(true);
      expect(await store.loadState('u1', 's1')).toBeUndefined();
    }

    bundle.close();
  });

  it('事件日志与状态一致：version 连续、message 事件行数 == 已存消息数、摘要计数一致', async () => {
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    try {
      const s0 = await bundle.sessionStore.getOrCreate('u1', 's1');
      for (let i = 0; i < 5; i++) {
        await bundle.sessionStore.append('u1', 's1', messageRecord(`m${i}`), {
          expectedVersion: s0.version + i,
        });
      }

      const rows = bundle.db
        .getDb()
        .prepare(
          `SELECT version, record_type FROM session_events
           WHERE user_id = ? AND session_id = ? ORDER BY version ASC`,
        )
        .all('u1', 's1') as Array<{ version: number; record_type: string }>;

      expect(rows.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(rows[0]!.record_type).toBe('meta');
      expect(rows.filter((r) => r.record_type === 'message')).toHaveLength(5);

      const state = await bundle.sessionStore.loadState('u1', 's1');
      expect(state!.version).toBe(6);
      expect(state!.messages).toHaveLength(5);

      const summary = (await bundle.sessionStore.listSessions('u1'))[0]!;
      expect(summary.messageCount).toBe(5);
    } finally {
      bundle.close();
    }
  });

  it('特征化：新建会话的初始 version 因存储实现而异（InMemory=0，SQLite=1）', async () => {
    const mem = new InMemorySessionStore();
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    try {
      const m0 = await mem.getOrCreate('u1', 's1');
      const q0 = await bundle.sessionStore.getOrCreate('u1', 's1');
      // SQLite 的 getOrCreate 会写入一条 meta 事件并把 version 置为 1；
      // InMemory 只创建空状态（version 0）。跨存储的可移植不变量因此不成立。
      expect(m0.version).toBe(0);
      expect(q0.version).toBe(1);
    } finally {
      bundle.close();
    }
  });

  it('I6：appendBatch 整批原子提交，版本冲突与空批均保持零副作用（memory & sqlite）', async () => {
    const dir = await makeTempDir();
    const bundle = createSqliteStores(dir);
    const mem = new InMemorySessionStore();
    try {
      for (const store of [mem, bundle.sessionStore]) {
        const s0 = await store.getOrCreate('u1', 's-batch');
        await store.appendBatch!('u1', 's-batch', [], { expectedVersion: s0.version });
        expect((await store.loadState('u1', 's-batch'))!.version).toBe(s0.version);

        await expect(
          store.appendBatch!('u1', 's-batch', [], { expectedVersion: s0.version + 9 }),
        ).rejects.toMatchObject({ code: 'CONCURRENCY_CONFLICT' });

        await store.appendBatch!(
          'u1',
          's-batch',
          [messageRecord('b1'), messageRecord('b2'), messageRecord('b3')],
          { expectedVersion: s0.version },
        );
        const after = (await store.loadState('u1', 's-batch'))!;
        expect(after.version).toBe(s0.version + 3);
        expect(after.messages.map((m) => m.id)).toEqual(['b1', 'b2', 'b3']);

        await expect(
          store.appendBatch!(
            'u1',
            's-batch',
            [messageRecord('bad1'), messageRecord('bad2')],
            { expectedVersion: s0.version },
          ),
        ).rejects.toMatchObject({ code: 'CONCURRENCY_CONFLICT' });
        const untouched = (await store.loadState('u1', 's-batch'))!;
        expect(untouched.version).toBe(s0.version + 3);
        expect(untouched.messages.map((m) => m.id)).toEqual(['b1', 'b2', 'b3']);
      }
    } finally {
      bundle.close();
    }
  });
});
