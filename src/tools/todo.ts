import { z } from 'zod';
import type { TodoItem } from '../types/messages.js';
import { ToolError } from './errors.js';
import type { SessionTodoAccess, ToolDefinition } from './types.js';

export const todoInputSchema = z
  .object({
    action: z
      .enum(['add', 'list', 'complete', 'remove'])
      .describe('Operation to run on the current session todo list.'),
    title: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe('Required when action is "add". Short actionable todo text.'),
    id: z
      .string()
      .trim()
      .min(1)
      .max(16)
      .optional()
      .describe('Required when action is "complete" or "remove". Use short ID like "t1", "t2".'),
    idempotencyKey: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe('Optional deduplication key for action="add" to prevent duplicate items on retry.'),
  })
  .superRefine((val, ctx) => {
    if (val.action === 'add' && !val.title) {
      ctx.addIssue({
        code: 'custom',
        path: ['title'],
        message: 'action="add" requires "title".',
      });
    }
    if ((val.action === 'complete' || val.action === 'remove') && !val.id) {
      ctx.addIssue({
        code: 'custom',
        path: ['id'],
        message: `action="${val.action}" requires "id" from action="list".`,
      });
    }
  })
  .meta({
    examples: [
      { action: 'list' },
      { action: 'add', title: '提交周报', idempotencyKey: 'weekly-report-1' },
      { action: 'complete', id: 't1' },
    ],
  });

function formatSnapshot(items: readonly TodoItem[]): string {
  if (items.length === 0) {
    return 'Current todos: (empty)';
  }
  const openCount = items.filter((item) => item.status === 'open').length;
  const doneCount = items.length - openCount;
  const lines = items.map((item) => `- [${item.status === 'done' ? 'x' : ' '}] ${item.id} ${item.title}`);
  return `Current todos (${openCount} open, ${doneCount} done):\n${lines.join('\n')}`;
}

function resolveTodoStore(ctx: {
  getResource?<T>(key: string): T | undefined;
  todoStore?: SessionTodoAccess;
}): SessionTodoAccess {
  const store = ctx.getResource?.<SessionTodoAccess>('todo') ?? ctx.todoStore;
  if (!store) {
    throw new ToolError('TOOL_EXECUTION_ERROR', 'Session todo store resource is not available.', {
      retryable: false,
    });
  }
  return store;
}

/**
 * 严格作用于当前会话的单 todo 工具。
 * 按动作分级：
 *   - list：read + natural 幂等（在只读批次中并发执行）
 *   - complete / remove：write + 按短 ID 的 natural 幂等
 *   - add：write + keyed 幂等（提供 idempotencyKey 时去重）
 */
export const todoTool: ToolDefinition<typeof todoInputSchema> = {
  name: 'todo',
  description:
    'Manage the todo list scoped strictly to this conversation session. Workflow: call action="list" first if unsure of an ID; never invent IDs. Use action="add" with title (pass idempotencyKey when retrying a write), action="complete" with the exact short id (e.g. "t1"), or action="remove" with the exact short id. Every mutation returns a compact checklist snapshot for verification.',
  inputSchema: todoInputSchema,
  sideEffect: 'write',
  idempotency: 'non_idempotent',
  idempotent: false,
  timeoutMs: 2_000,
  classifyCall(input) {
    if (input.action === 'list') {
      return { sideEffect: 'read', idempotency: 'natural' };
    }
    if (input.action === 'complete' || input.action === 'remove') {
      return { sideEffect: 'write', idempotency: 'natural' };
    }
    return input.idempotencyKey
      ? {
          sideEffect: 'write',
          idempotency: 'keyed',
          semanticKey: `add:${input.idempotencyKey}`,
        }
      : { sideEffect: 'write', idempotency: 'non_idempotent' };
  },
  async execute(input, ctx) {
    const todoStore = resolveTodoStore(ctx);
    switch (input.action) {
      case 'list': {
        const items = todoStore.list();
        return {
          data: { action: 'list', items },
          text: formatSnapshot(items),
        };
      }
      case 'add': {
        const { item, snapshot } = todoStore.add(input.title!);
        return {
          data: { action: 'add', item, items: snapshot },
          text: `Added todo ${item.id}: ${item.title}\n${formatSnapshot(snapshot)}`,
        };
      }
      case 'complete': {
        const { item, snapshot } = todoStore.complete(input.id!);
        if (!item) {
          throw new ToolError(
            'NOT_FOUND',
            `Todo "${input.id}" not found in this session.`,
            {
              retryable: true,
              hint: `Check the exact short ID from the current list. ${formatSnapshot(snapshot)}`,
            },
          );
        }
        return {
          data: { action: 'complete', item, items: snapshot },
          text: `Completed todo ${item.id}: ${item.title}\n${formatSnapshot(snapshot)}`,
        };
      }
      case 'remove': {
        const { removed, snapshot } = todoStore.remove(input.id!);
        if (!removed) {
          throw new ToolError(
            'NOT_FOUND',
            `Todo "${input.id}" not found in this session.`,
            {
              retryable: true,
              hint: `Check the exact short ID from the current list. ${formatSnapshot(snapshot)}`,
            },
          );
        }
        return {
          data: { action: 'remove', id: input.id, items: snapshot },
          text: `Removed todo ${input.id}\n${formatSnapshot(snapshot)}`,
        };
      }
    }
  },
};
