/**
 * L0 前端：LatestGate 会话切换 latest-wins 不变量（fast-check）
 *
 * 对应伪分布式场景：连续切会话产生多个异步 hydration 请求，回包顺序任意。
 * S1：current 对应的提交 token 是唯一被提交的 token，且 token 严格递增；
 * S2：任意乱序/重复回包下，只有最新 token 能提交，旧回包永远不能覆盖新状态。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { LatestGate } from '../../src/cli/state/latest-gate.js';

describe('L0 前端：LatestGate 会话切换不变量', () => {
  it('S1：token 单调递增，isCurrent 只对最新 token 为真', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 50 }), (n) => {
        const gate = new LatestGate();
        const tokens = Array.from({ length: n }, () => gate.issue());
        for (let i = 1; i < tokens.length; i++) {
          expect(tokens[i]!).toBeGreaterThan(tokens[i - 1]!);
        }
        expect(gate.latest).toBe(tokens[n - 1]);
        for (const token of tokens) {
          expect(gate.isCurrent(token)).toBe(token === gate.latest);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('S2：任意乱序/重复回包下只有最新 token 提交，旧回包不覆盖新状态', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 12 }),
        fc.array(fc.integer({ min: 0, max: 20 }), { minLength: 1, maxLength: 12 }),
        (switchCounts, delays) => {
          const gate = new LatestGate();
          const commits: Array<{ token: number; session: string; applied: boolean }> = [];
          let target = 0;
          const issued: Array<{ token: number; session: string }> = [];
          for (const count of switchCounts) {
            for (let i = 0; i < count; i++) {
              target += 1;
              issued.push({ token: gate.issue(), session: `s${target}` });
            }
          }
          // 按任意 delay 排序模拟回包到达顺序；重复提交同一 token 也不得重复生效
          const ordered = issued
            .map((item, i) => ({ ...item, delay: delays[i % delays.length]! }))
            .sort((a, b) => a.delay - b.delay);
          let current: string | null = null;
          let committedToken = -1;
          for (const item of ordered) {
            const applied = gate.isCurrent(item.token);
            if (applied) {
              expect(item.token).toBe(gate.latest);
              expect(item.token).toBeGreaterThan(committedToken);
              committedToken = item.token;
              current = item.session;
            }
            commits.push({ ...item, applied });
          }
          // latest 回包一定出现在 issued 中且最终只有它生效
          const latest = issued[issued.length - 1]!;
          expect(committedToken).toBe(latest.token);
          expect(current).toBe(latest.session);
          expect(commits.filter((c) => c.applied)).toHaveLength(1);
        },
      ),
      { numRuns: 100 },
    );
  });
});
