/**
 * 形式化测试共享工具。
 *
 * 约定：本目录下的测试只依赖公开接口，不修改 src/。
 * 运行：pnpm vitest run tests/formal（零额外依赖，属性测试见 ./_prop.ts）
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from '../../src/tools/types.js';
import type { StoredMessage } from '../../src/types/messages.js';

const tempDirs: string[] = [];

export async function makeTempDir(prefix = 'mini-agent-formal-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export async function cleanupTempDirs(): Promise<void> {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 工具执行上下文（省略 executor 注入的 toolCallId / idempotencyKey）。 */
export function makeCtx(
  overrides: Partial<Omit<ToolContext, 'toolCallId' | 'idempotencyKey'>> = {},
): Omit<ToolContext, 'toolCallId' | 'idempotencyKey'> {
  return {
    userId: 'u1',
    sessionId: 's1',
    turnId: 't1',
    traceId: 'tr1',
    signal: new AbortController().signal,
    ...overrides,
  };
}

export function userMsg(
  id: string,
  turnId: string,
  content: string,
  timestamp = '2026-01-01T00:00:00.000Z',
): StoredMessage {
  return { id, turnId, role: 'user', content, timestamp };
}

export function assistantMsg(
  id: string,
  turnId: string,
  content: string,
  toolCalls?: Array<{ id: string; name: string; arguments: string }>,
  timestamp = '2026-01-01T00:00:00.000Z',
): StoredMessage {
  return {
    id,
    turnId,
    role: 'assistant',
    content,
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    timestamp,
  };
}

export function toolMsg(
  id: string,
  turnId: string,
  toolCallId: string,
  toolName: string,
  content: string,
  ok = true,
  timestamp = '2026-01-01T00:00:00.000Z',
): StoredMessage {
  return { id, turnId, role: 'tool', toolCallId, toolName, content, ok, timestamp };
}

/** 断言：promise 以指定 AgentError code 拒绝。 */
export async function expectRejectCode(promise: Promise<unknown>, code: string): Promise<void> {
  let threw: unknown;
  let resolved = false;
  try {
    await promise;
    resolved = true;
  } catch (err) {
    threw = err;
  }
  if (resolved) {
    throw new Error(`expected rejection with code "${code}", but the promise resolved`);
  }
  const actual = (threw as { code?: unknown } | undefined)?.code;
  if (actual !== code) {
    throw new Error(`expected rejection code "${code}", got "${String(actual)}" (${String(threw)})`);
  }
}
