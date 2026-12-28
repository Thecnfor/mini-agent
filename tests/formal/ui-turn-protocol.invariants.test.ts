/**
 * L0 前端异步/并发协议不变量（fast-check）
 *
 * 针对真实实现 TurnGate / LatestGate：
 *   - 单会话 single-flight：连点提交不会并发发起两个请求，只会入队；
 *   - 过期请求（已结束/已中止/被新请求替换）的事件与迟到收尾不能串台；
 *   - FIFO 队列：收尾后按提交顺序排空；abort 丢弃旧队列但保留 abort 后新提交的输入；
 *   - steering 按 FIFO 取走队列；
 *   - 会话切换 latest-wins：任意回包顺序下，只有最新 token 的提交生效；
 *   - 异步乱序回放：用随机延迟的 Promise 模拟「旧请求慢回包 / 新请求快回包」。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { LatestGate } from '../../src/cli/state/latest-gate.js';
import { TurnGate } from '../../src/cli/state/turn-gate.js';

const SID = 's1';

type GateOp =
  | { type: 'submit' }
  | { type: 'event'; rid: number }
  | { type: 'abort' }
  | { type: 'finishOk' }
  | { type: 'finishAborted' }
  | { type: 'steer' };

const gateOpArb: fc.Arbitrary<GateOp> = fc.oneof(
  fc.constant({ type: 'submit' as const }),
  fc.integer({ min: 0, max: 8 }).map((rid) => ({ type: 'event' as const, rid })),
  fc.constant({ type: 'abort' as const }),
  fc.constant({ type: 'finishOk' as const }),
  fc.constant({ type: 'finishAborted' as const }),
  fc.constant({ type: 'steer' as const }),
);

describe('L0 前端：TurnGate 协议不变量', () => {
  it('T1/T2/T3/T4/T5/T6：随机操作序列下 single-flight / FIFO / abort / steering / 过期事件门控不变量恒成立', () => {
    fc.assert(
      fc.property(fc.array(gateOpArb, { maxLength: 60 }), (ops) => {
        const gate = new TurnGate();
        let promptSeq = 0;
        const submitted: string[] = [];
        const dropped: string[] = [];

        for (const op of ops) {
          const before = gate.snapshot(SID);
          switch (op.type) {
            case 'submit': {
              promptSeq += 1;
              const prompt = `p${promptSeq}`;
              const res = gate.submit(SID, prompt);
              submitted.push(prompt);
              if (before.activeId === 0) {
                expect(res.kind).toBe('started');
              } else {
                expect(res.kind).toBe('queued');
              }
              break;
            }
            case 'event': {
              const accepted = gate.acceptsEvent(SID, op.rid);
              const snap = gate.snapshot(SID);
              const shouldAccept =
                snap.activeId !== 0 && !snap.abortedActive && op.rid === snap.activeId;
              expect(accepted).toBe(shouldAccept);
              break;
            }
            case 'abort': {
              const snap = gate.snapshot(SID);
              const queued = [...snap.queue];
              const res = gate.abort(SID);
              expect(res.droppedQueue).toEqual(queued);
              dropped.push(...res.droppedQueue);
              const after = gate.snapshot(SID);
              expect(after.queue).toEqual([]);
              if (snap.activeId !== 0 && !snap.abortedActive) {
                expect(res.aborted).toBe(true);
                expect(after.abortedActive).toBe(true);
                expect(gate.acceptsEvent(SID, snap.activeId)).toBe(false);
              }
              break;
            }
            case 'finishOk': {
              const snap = gate.snapshot(SID);
              if (snap.activeId === 0 || snap.abortedActive) break;
              const res = gate.finish(SID, snap.activeId, false);
              expect(res.owned).toBe(true);
              break;
            }
            case 'finishAborted': {
              const snap = gate.snapshot(SID);
              if (snap.activeId === 0) break;
              const res = gate.finish(SID, snap.activeId, true);
              expect(res.owned).toBe(true);
              break;
            }
            case 'steer': {
              const snap = gate.snapshot(SID);
              const taken = gate.consumeSteering(SID);
              expect(taken).toEqual(snap.abortedActive ? [] : snap.queue);
              const after = gate.snapshot(SID);
              if (taken.length > 0) {
                expect(after.queue).toEqual([]);
              }
              break;
            }
          }

          const snap = gate.snapshot(SID);
          // single-flight：最多一个 active，且 live 状态只可能属于当前 active
          expect(gate.isRunning(SID)).toBe(snap.activeId !== 0);
          if (snap.activeId === 0) {
            expect(snap.abortedActive).toBe(false);
            expect(snap.activePrompt).toBeNull();
          }
          // started 严格递增（FIFO、无重复启动）
          const startedNums = snap.started.map((p) => Number(p.slice(1)));
          expect(startedNums).toEqual([...startedNums].sort((a, b) => a - b));
          expect(new Set(startedNums).size).toBe(startedNums.length);
          // 每个提交的 prompt 恰好落入 started / queue / steered / dropped 之一（互斥且不丢失）
          const buckets = [...snap.started, ...snap.queue, ...snap.steered, ...dropped];
          expect(new Set(buckets).size).toBe(buckets.length);
          expect(new Set(buckets)).toEqual(new Set(submitted));
        }
      }),
      { numRuns: 150 },
    );
  });

  it('T2：旧请求迟到事件不能写入新请求，迟到 finish 不拥有所有权', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 2, maxLength: 6 }),
        (prompts) => {
          const gate = new TurnGate();
          const first = gate.submit(SID, `p${prompts[0]}`);
          expect(first.kind).toBe('started');
          if (first.kind !== 'started') return;
          for (const p of prompts.slice(1)) {
            const queued = gate.submit(SID, `p${p}`);
            expect(queued.kind).toBe('queued');
          }
          // 旧请求迟到 finish 后，队列 FIFO 启动新请求，旧 requestId 立即失效
          const finish = gate.finish(SID, first.requestId, false);
          expect(finish.owned).toBe(true);
          expect(finish.owned && finish.next?.prompt).toBe(`p${prompts[1]}`);
          expect(gate.acceptsEvent(SID, first.requestId)).toBe(false);
          const duplicateFinish = gate.finish(SID, first.requestId, false);
          expect(duplicateFinish.owned).toBe(false);
          const secondId = gate.snapshot(SID).activeId;
          expect(secondId).not.toBe(first.requestId);
          expect(gate.acceptsEvent(SID, secondId)).toBe(true);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('T4：asyncProperty 模拟旧请求慢回包 / 新请求快回包（随机延迟）', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 30 }), { minLength: 1, maxLength: 8 }),
        async (delays) => {
          const gate = new LatestGate();
          const tokens = delays.map(() => gate.issue());
          const applied: Array<{ token: number; delay: number }> = [];
          const commits = tokens.map(
            (token, idx) =>
              new Promise<void>((resolve) => {
                setTimeout(() => {
                  if (gate.isCurrent(token)) applied.push({ token, delay: delays[idx]! });
                  resolve();
                }, delays[idx]!);
              }),
          );
          await Promise.all(commits);
          // 只有最新 token 能提交，且最多提交一次
          const latest = gate.latest;
          expect(applied.length).toBeLessThanOrEqual(1);
          if (applied.length === 1) expect(applied[0]!.token).toBe(latest);
        },
      ),
      { numRuns: 80 },
    );
  });
});
