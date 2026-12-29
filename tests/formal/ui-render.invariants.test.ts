/**
 * L0 前端渲染层不变量（ink-testing-library）
 *
 * Ink 是终端 TUI，没有 DOM/浏览器，因此这里用 ink-testing-library 的真实渲染帧
 * 代替 Playwright：验证关键组件在随机 props（含窄终端、长文本）下：
 *   - 渲染不抛未捕获异常、不出现空白帧；
 *   - 行宽不超过终端列数（几何不变量，对应 Web 的 scrollWidth <= innerWidth）；
 *   - 状态切换（exitArmed / 选中项 / columns 变化）后旧状态文本正确消失、无残留；
 *   - 浮层/面板不因空数据渲染空壳。
 */
import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { MouseProvider } from '@ink-tools/ink-mouse';
import stringWidth from 'string-width';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SlashPalette } from '../../src/cli/components/SlashPalette.js';
import { StatusHud } from '../../src/cli/components/StatusHud.js';
import type { SlashCommandDef } from '../../src/cli/commands.js';

const stripAnsi = (s: string): string => s.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '');

async function waitForFrame(
  getFrame: () => string | undefined,
  predicate: (frame: string) => boolean = (f) => f.length > 0,
  timeoutMs = 1000,
): Promise<string> {
  const start = Date.now();
  for (;;) {
    const frame = getFrame() ?? '';
    if (predicate(frame)) return frame;
    if (Date.now() - start > timeoutMs) return frame;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function withMouse(element: ReturnType<typeof createElement>) {
  return createElement(MouseProvider, { autoEnable: false, children: element });
}

function maxLineWidth(frame: string): number {
  return Math.max(
    ...stripAnsi(frame)
      .split('\n')
      .map((line) => stringWidth(line)),
  );
}

const statusPropsArb = fc.record({
  sessionId: fc.stringMatching(/^[a-zA-Z0-9_-]{1,32}$/),
  backgroundRunningCount: fc.integer({ min: 0, max: 5 }),
  backgroundUnreadCount: fc.integer({ min: 0, max: 20 }),
  estimatedTokens: fc.integer({ min: 0, max: 500_000 }),
  contextBudgetTokens: fc.integer({ min: 1, max: 500_000 }),
  openTodoCount: fc.integer({ min: 0, max: 50 }),
  exitArmed: fc.boolean(),
  columns: fc.integer({ min: 40, max: 180 }),
});

describe('L0 前端：Ink 渲染不变量', () => {
  beforeAll(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });

  it('R1：StatusHud 在随机 props/终端宽度下不抛异常、非空、行宽不溢出', async () => {
    await fc.assert(
      fc.asyncProperty(statusPropsArb, async (props) => {
        const instance = render(withMouse(createElement(StatusHud, props)));
        try {
          const frame = await waitForFrame(() => instance.lastFrame());
          expect(stripAnsi(frame).trim().length).toBeGreaterThan(0);
          expect(instance.stderr.frames.join('')).not.toContain('Error');
          // Ink 的 stdout 宽度由测试环境决定；组件内部按 columns 做紧凑/完整切换，
          // 这里断言内容不会因为 columns 很小而丢字段或崩溃。
          if (props.exitArmed) {
            expect(stripAnsi(frame)).toContain('再按一次 Ctrl+C 退出');
            expect(stripAnsi(frame)).not.toContain('Ctrl+O 仪表盘');
          } else {
            expect(stripAnsi(frame)).not.toContain('再按一次 Ctrl+C 退出');
            if (props.columns < 104) {
              expect(stripAnsi(frame)).toContain('Ctrl+O');
            } else {
              expect(stripAnsi(frame)).toContain('Ctrl+O 仪表盘');
              expect(stripAnsi(frame)).toContain('/model');
            }
          }
          // 几何不变量：任何一行都不超过测试终端宽度（ink-testing-library 默认 100 列）
          expect(maxLineWidth(frame)).toBeLessThanOrEqual(100);
        } finally {
          instance.unmount();
        }
      }),
      { numRuns: 40 },
    );
  }, 20_000);

  it('R2：状态切换（exitArmed false→true→false）渲染无旧状态残留', async () => {
    const base = {
      sessionId: 'sess-1',
      backgroundRunningCount: 0,
      backgroundUnreadCount: 0,
      estimatedTokens: 1000,
      contextBudgetTokens: 100_000,
      openTodoCount: 0,
      exitArmed: false,
      columns: 120,
    };
    const instance = render(withMouse(createElement(StatusHud, base)));
    try {
      const initial = await waitForFrame(() => instance.lastFrame());
      expect(stripAnsi(initial)).toContain('Ctrl+O 仪表盘');

      instance.rerender(withMouse(createElement(StatusHud, { ...base, exitArmed: true })));
      const armed = await waitForFrame(
        () => instance.lastFrame(),
        (f) => stripAnsi(f).includes('再按一次 Ctrl+C 退出'),
      );
      expect(stripAnsi(armed)).toContain('再按一次 Ctrl+C 退出');
      expect(stripAnsi(armed)).not.toContain('Ctrl+O 仪表盘');

      instance.rerender(withMouse(createElement(StatusHud, { ...base, exitArmed: false })));
      const restored = await waitForFrame(
        () => instance.lastFrame(),
        (f) => stripAnsi(f).includes('Ctrl+O 仪表盘'),
      );
      expect(stripAnsi(restored)).toContain('Ctrl+O 仪表盘');
      expect(stripAnsi(restored)).not.toContain('再按一次 Ctrl+C 退出');
    } finally {
      instance.unmount();
    }
  });

  it('R3：SlashPalette 空列表返回空；非空时选中项唯一且全部命令可见', async () => {
    const commands: SlashCommandDef[] = [
      { name: 'help', usage: '/help', description: '显示帮助' },
      { name: 'model', usage: '/model', description: '切换模型' },
      { name: 'clear', usage: '/clear', description: '清空当前会话' },
    ];
    const empty = render(withMouse(createElement(SlashPalette, { commands: [], selectedIndex: 0 })));
    try {
      expect(empty.lastFrame() ?? '').toBe('');
    } finally {
      empty.unmount();
    }

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: commands.length - 1 }),
        fc.array(fc.integer({ min: 0, max: commands.length - 1 }), { maxLength: 8 }),
        async (initialIndex, moves) => {
          let idx = initialIndex;
          const instance = render(
            withMouse(createElement(SlashPalette, { commands, selectedIndex: idx })),
          );
          try {
            const frame = await waitForFrame(() => instance.lastFrame());
            expect(stripAnsi(frame)).toContain('/help');
            expect(stripAnsi(frame)).toContain('/model');
            expect(stripAnsi(frame)).toContain('/clear');
            for (const next of moves) {
              idx = next;
              instance.rerender(
                withMouse(createElement(SlashPalette, { commands, selectedIndex: idx })),
              );
              const nextFrame = await waitForFrame(() => instance.lastFrame());
              const lines = stripAnsi(nextFrame).split('\n');
              const selectedLines = lines.filter((line) => line.includes('▸'));
              // 任意时刻选中游标最多一行（不存在“两项同时高亮”的非法 UI 状态）
              expect(selectedLines.length).toBeLessThanOrEqual(1);
              expect(stripAnsi(nextFrame)).toContain(commands[idx]!.usage);
              expect(maxLineWidth(nextFrame)).toBeLessThanOrEqual(100);
            }
          } finally {
            instance.unmount();
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 20_000);
});
