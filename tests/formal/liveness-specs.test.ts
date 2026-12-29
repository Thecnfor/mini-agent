/**
 * TLA+ 活性/公平性规格的 L0 结构不变量（不启动 JVM）：
 * 验证三份 Quint 规格都采用「参数化 core + 安全实例 + 小边界 liveness 实例 + stutter」模式，
 * 并显式写入弱公平性（weakFair）与 leadsTo，避免 liveness 定义被误删或退化成永真。
 * 真正的模型检验在 `pnpm formal:liveness` / `pnpm formal:verify`（quint verify --backend tlc）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function spec(name: string): string {
  return readFileSync(path.resolve('spec/quint', name), 'utf8');
}

describe('TLA+ 活性规格结构（Quint temporal → TLC）', () => {
  it('LOCK-LIV1：session_lock 有界 liveness 模块、service 弱公平性与 leadsTo', () => {
    const source = spec('session_lock.qnt');
    expect(source).toContain('module session_lock_liveness');
    expect(source).toContain('import session_lock_core(HANDLES = Set(0, 1, 2)).*');
    expect(source).toContain('action service = {');
    expect(source).toContain('service.weakFair(vars) implies');
    expect(source).toContain('leadsTo');
    expect(source).toContain('action stutter = all {');
  });

  it('TURN-LIV1：ui_turn 有界 liveness 模块、finish 弱公平性与全部终态分区', () => {
    const source = spec('ui_turn.qnt');
    expect(source).toContain('module ui_turn_liveness');
    expect(source).toContain('import ui_turn_core(MAX_PROMPTS = 2, MAX_EVENTS = 0).*');
    expect(source).toContain('action finish = any {');
    expect(source).toContain('finish.weakFair(vars) implies');
    for (const terminal of ['completed', 'abortedPrompts', 'steered', 'dropped']) {
      expect(source).toContain(`members(${terminal})`);
    }
    expect(source).toContain('action stutter = all {');
  });

  it('SWITCH-LIV1：ui_switch 有界 liveness 模块、complete 弱公平性与 pending 清空/最新提交', () => {
    const source = spec('ui_switch.qnt');
    expect(source).toContain('module ui_switch_liveness');
    expect(source).toContain('import ui_switch_core(SESSIONS = Set(1, 2), MAX_TOKEN = 2).*');
    expect(source).toContain('action complete = {');
    expect(source).toContain('complete.weakFair(vars) implies');
    expect(source).toContain('pending.contains(t) == false');
    expect(source).toContain('lastCommittedToken == nextToken');
    expect(source).toContain('action stutter = all {');
  });
});
