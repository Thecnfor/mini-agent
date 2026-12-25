import { z } from 'zod';
import type { MemoryStore } from '../context/memory.js';
import { ToolError } from './errors.js';
import type { ToolDefinition } from './types.js';

const SECRET_LIKE_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9]{16,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
  /\b(?:api[_-]?key|secret|password|access[_-]?token)\s*[:=]\s*[^\s]{8,}/i,
];

function containsSecretLikeText(text: string): boolean {
  return SECRET_LIKE_PATTERNS.some((pattern) => pattern.test(text));
}

export const memoryInputSchema = z
  .object({
    action: z
      .enum(['search', 'save', 'list', 'remove'])
      .describe('Operation on durable cross-session memory for the current user.'),
    query: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .optional()
      .describe('Required when action is "search". Keywords to match against saved memories.'),
    content: z
      .string()
      .trim()
      .min(2)
      .max(240)
      .optional()
      .describe('Required when action is "save". Concise durable fact or preference to remember.'),
    source: z
      .enum(['preference', 'fact'])
      .default('fact')
      .describe('Category for action="save": "preference" or "fact".'),
    id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe('Required when action is "remove". Memory ID returned by list/search.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(5)
      .describe('Maximum entries returned for action="search" or "list".'),
  })
  .superRefine((val, ctx) => {
    if (val.action === 'search' && !val.query) {
      ctx.addIssue({
        code: 'custom',
        path: ['query'],
        message: 'Required when action is "search".',
      });
    }
    if (val.action === 'save' && !val.content) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Required when action is "save".',
      });
    }
    if (val.action === 'remove' && !val.id) {
      ctx.addIssue({
        code: 'custom',
        path: ['id'],
        message: 'Required when action is "remove".',
      });
    }
  });

export function createMemoryTool(store: MemoryStore): ToolDefinition<typeof memoryInputSchema> {
  return {
    name: 'memory',
    description:
      'Manages durable cross-session user memory (preferences and long-term facts). Use action="search" on demand instead of assuming prior facts, action="save" for explicit preferences/facts (never store secrets or API keys), action="list" to inspect stored items, or action="remove" by ID.',
    inputSchema: memoryInputSchema,
    sideEffect: 'write',
    idempotency: 'natural',
    idempotent: true,
    timeoutMs: 2_000,
    maxOutputChars: 1_800,
    classifyCall(input) {
      if (input.action === 'search' || input.action === 'list') {
        return { sideEffect: 'read', idempotency: 'natural' };
      }
      if (input.action === 'save') {
        const normalized = (input.content ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
        return {
          sideEffect: 'write',
          idempotency: 'keyed',
          semanticKey: `save:${normalized}`,
        };
      }
      return { sideEffect: 'write', idempotency: 'natural' };
    },
    async execute(input, ctx) {
      switch (input.action) {
        case 'search': {
          const hits = await store.recall({
            userId: ctx.userId,
            sessionId: ctx.sessionId,
            query: input.query!,
            turnIndex: 1,
          });
          const sliced = hits.slice(0, input.limit);
          if (sliced.length === 0) {
            return {
              data: { action: 'search', query: input.query, items: [] },
              text: `No saved memories matched "${input.query}".`,
            };
          }
          const lines = sliced.map(
            (h) => `- ${h.id} [${h.source}]${h.score !== undefined ? ` (score ${h.score.toFixed(2)})` : ''} ${h.content}`,
          );
          return {
            data: { action: 'search', query: input.query, items: sliced },
            text: `Matched ${sliced.length} memory item(s):\n${lines.join('\n')}`,
          };
        }
        case 'list': {
          const entries = await store.list(ctx.userId);
          const sliced = entries.slice(0, input.limit);
          if (sliced.length === 0) {
            return {
              data: { action: 'list', items: [] },
              text: 'No durable memories saved for this user.',
            };
          }
          const lines = sliced.map((e) => `- ${e.id} [${e.source}] ${e.content}`);
          return {
            data: { action: 'list', items: sliced, total: entries.length },
            text: `Saved memories (showing ${sliced.length} of ${entries.length}):\n${lines.join('\n')}`,
          };
        }
        case 'save': {
          const content = input.content!;
          if (containsSecretLikeText(content)) {
            throw new ToolError(
              'PERMISSION_DENIED',
              'Refused to store secret-like content (API key, token, or password) in memory.',
              { retryable: false, hint: 'Save only non-sensitive facts and preferences.' },
            );
          }
          const entry = await store.remember(ctx.userId, content, input.source, ctx.sessionId);
          return {
            data: { action: 'save', entry },
            text: `Saved memory ${entry.id} [${entry.source}]: ${entry.content}`,
          };
        }
        case 'remove': {
          const removed = await store.remove(ctx.userId, input.id!);
          if (!removed) {
            throw new ToolError(
              'NOT_FOUND',
              `Memory "${input.id}" not found for this user.`,
              { retryable: true, hint: 'Call action="list" to check valid memory IDs.' },
            );
          }
          return {
            data: { action: 'remove', id: input.id, removed: true },
            text: `Removed memory ${input.id}.`,
          };
        }
      }
    },
  };
}
