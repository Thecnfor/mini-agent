/**
 * 形式化测试 02：会话锁的互斥、FIFO 与中止语义
 *
 * 不变量：
 *   L1 互斥：同一 (userId, sessionId) 任意时刻至多一个任务处于临界区
 *   L2 FIFO：queue 策略下完成顺序 == 提交顺序
 *   L3 快速失败：reject 策略下并发提交只有一个成功，其余为 SESSION_BUSY(retryable)
 *   L4 隔离：不同 sessionId 之间互不阻塞
 *   L5 收尾：所有任务 settle 后 isBusy == false，且仍可获取锁
 *   L6 中止语义：排队中被中止 -> ABORTED，且不破坏后续队列；运行中被中止 -> 信号触发、锁释放
 */
import { describe, expect, it } from 'vitest';
import * as fc from './_prop.js';
import { SessionLockManager } from '../../src/session/lock.js';
import { AgentError } from '../../src/types/errors.js';
import { expectRejectCode, sleep } from './_helpers.js';

describe('会话锁：互斥、FIFO 与中止语义', () => {
  it('L1 + L2：queue 策略下严格互斥且按提交顺序 FIFO 完成', async () => {
    const lock = new SessionLockManager('queue');
    const order: number[] = [];
    let inCritical = 0;
    let maxConcurrent = 0;
    const delays = [12, 3, 8, 1, 15, 5];

    await Promise.all(
      delays.map((d, i) =>
        lock.run('u1', 's1', undefined, async () => {
          inCritical += 1;
          maxConcurrent = Math.max(maxConcurrent, inCritical);
          await sleep(d);
          order.push(i);
          inCritical -= 1;
        }),
      ),
    );

    expect(maxConcurrent).toBe(1);
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
    expect(lock.isBusy('u1', 's1')).toBe(false);
  });

  it('L3：reject 策略下并发提交只有一个成功，其余快速失败 SESSION_BUSY', async () => {
    const lock = new SessionLockManager('reject');
    let inCritical = 0;
    let maxConcurrent = 0;

    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        lock.run('u1', 's1', undefined, async () => {
          inCritical += 1;
          maxConcurrent = Math.max(maxConcurrent, inCritical);
          await sleep(10);
          inCritical -= 1;
          return i;
        }),
      ),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(5);
    for (const f of failed) {
      const err = (f as PromiseRejectedResult).reason;
      expect(err).toBeInstanceOf(AgentError);
      expect((err as AgentError).code).toBe('SESSION_BUSY');
      expect((err as AgentError).retryable).toBe(true);
    }
    expect(maxConcurrent).toBe(1);
  });

  it('L4：不同会话互不阻塞', async () => {
    const lock = new SessionLockManager('reject');
    let inCritical = 0;
    let maxConcurrent = 0;

    await Promise.all(
      ['s1', 's2', 's3'].map((sid) =>
        lock.run('u1', sid, undefined, async () => {
          inCritical += 1;
          maxConcurrent = Math.max(maxConcurrent, inCritical);
          await sleep(10);
          inCritical -= 1;
        }),
      ),
    );

    expect(maxConcurrent).toBeGreaterThan(1);
  });

  it('L6a：排队中被中止 -> ABORTED，且不破坏后续队列', async () => {
    const lock = new SessionLockManager('queue');
    const events: string[] = [];

    const a = lock.run('u1', 's1', undefined, async () => {
      events.push('A-start');
      await sleep(20);
      events.push('A-end');
    });
    const ctrl = new AbortController();
    const b = lock.run('u1', 's1', ctrl.signal, async () => {
      events.push('B-start');
    });
    const c = lock.run('u1', 's1', undefined, async () => {
      events.push('C-start');
    });

    await sleep(5);
    ctrl.abort();

    await expectRejectCode(b, 'ABORTED');
    await a;
    await c;

    expect(events).toEqual(['A-start', 'A-end', 'C-start']);
    expect(lock.isBusy('u1', 's1')).toBe(false);
  });

  it('L6b：中止运行中的任务 -> 信号触发、锁释放、后续任务可继续', async () => {
    const lock = new SessionLockManager('queue');
    let abortedInside = false;

    const running = lock.run('u1', 's1', undefined, async (signal) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 200);
        signal.addEventListener(
          'abort',
          () => {
            abortedInside = true;
            clearTimeout(timer);
            reject(new Error('aborted-inside'));
          },
          { once: true },
        );
      });
    });

    await sleep(5);
    expect(lock.isBusy('u1', 's1')).toBe(true);
    expect(lock.abort('u1', 's1', 'test')).toBe(true);

    await expect(running).rejects.toThrow('aborted-inside');
    expect(abortedInside).toBe(true);
    expect(lock.isBusy('u1', 's1')).toBe(false);
    await expect(lock.run('u1', 's1', undefined, async () => 'ok')).resolves.toBe('ok');
  });

  it('特征化：isBusy 在仅有排队等待者时也为 true（activeCount 统计包含排队）', async () => {
    const lock = new SessionLockManager('queue');
    const a = lock.run('u1', 's1', undefined, async () => {
      await sleep(20);
    });
    const b = lock.run('u1', 's1', undefined, async () => 'b');

    expect(lock.isBusy('u1', 's1')).toBe(true);
    await a;
    await b;
    expect(lock.isBusy('u1', 's1')).toBe(false);
  });

  it('属性：随机策略 / 延迟 / 中止组合下 L1、L5 恒成立，且失败只可能是 SESSION_BUSY 或 ABORTED', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          policy: fc.constantFrom('reject' as const, 'queue' as const),
          delays: fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 2, maxLength: 6 }),
          abortIdx: fc.array(fc.integer({ min: 0, max: 5 }), { maxLength: 3 }),
          abortDelay: fc.integer({ min: 0, max: 4 }),
        }),
        async ({ policy, delays, abortIdx, abortDelay }) => {
          const lock = new SessionLockManager(policy);
          const counters = { inCritical: 0, max: 0 };
          const ctrls = delays.map(() => new AbortController());

          const promises = delays.map((d, i) =>
            lock
              .run('u1', 's1', ctrls[i]!.signal, async () => {
                counters.inCritical += 1;
                counters.max = Math.max(counters.max, counters.inCritical);
                await sleep(d);
                counters.inCritical -= 1;
                return i;
              })
              .then(
                () => 'ok' as const,
                (err: unknown) => (err instanceof AgentError ? err.code : 'OTHER'),
              ),
          );

          if (abortIdx.length > 0) {
            await sleep(abortDelay);
            for (const idx of new Set(abortIdx)) ctrls[idx]?.abort();
          }

          const outcomes = await Promise.all(promises);

          // L1：互斥
          expect(counters.max).toBeLessThanOrEqual(1);
          // 失败只可能是两种合法错误
          for (const outcome of outcomes) {
            expect(['ok', 'SESSION_BUSY', 'ABORTED']).toContain(outcome);
          }
          // L5：收尾
          expect(lock.isBusy('u1', 's1')).toBe(false);
          await expect(lock.run('u1', 's1', undefined, async () => 'final')).resolves.toBe('final');
        },
      ),
      { numRuns: 40 },
    );
  });
});
