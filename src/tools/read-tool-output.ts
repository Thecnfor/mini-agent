import { z } from 'zod';
import { ToolError } from './errors.js';
import type { ToolArtifactStore } from './artifact-store.js';
import type { ToolDefinition, ToolContext } from './types.js';

export const readToolOutputInputSchema = z.object({
  id: z
    .string()
    .trim()
    .min(8)
    .max(80)
    .describe('Artifact id from a truncated tool result marker, e.g. "toolout_xxx".'),
  offset: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('1-indexed starting line for paginated reads. Defaults to 1.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(120)
    .describe('Maximum lines or matches to return. Defaults to 120.'),
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional case-insensitive substring to search for in the saved output.'),
}).meta({
  examples: [
    { id: 'toolout_abc123def456', offset: 1, limit: 120 },
    { id: 'toolout_abc123def456', query: 'error' },
  ],
});

function resolveArtifactStore(ctx: ToolContext): ToolArtifactStore {
  const store =
    ctx.artifactStore ?? ctx.getResource?.<ToolArtifactStore>('toolArtifacts');
  if (!store) {
    throw new ToolError('TOOL_EXECUTION_ERROR', 'Tool output store is not available.', {
      retryable: false,
      hint: 'Truncated tool outputs can only be read when an artifact store is configured.',
    });
  }
  return store;
}

export const readToolOutputTool: ToolDefinition<typeof readToolOutputInputSchema> = {
  name: 'read_tool_output',
  description:
    'Reads the full saved output behind a truncated tool result. Use the artifact id from the marker (e.g. "toolout_xxx"). Supports line ranges with offset/limit and case-insensitive substring search with query. Read-only.',
  inputSchema: readToolOutputInputSchema,
  sideEffect: 'read',
  idempotency: 'natural',
  idempotent: true,
  untrustedOutput: true,
  timeoutMs: 3_000,
  maxAutoRetries: 0,
  async execute(input, ctx) {
    const store = resolveArtifactStore(ctx);
    try {
      const result = await store.read(input.id, {
        ...(ctx.userId ? { userId: ctx.userId } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        limit: input.limit,
        ...(input.query ? { query: input.query } : {}),
      });

      if (input.query) {
        const matches = result.matches ?? [];
        const header = `Artifact ${result.id} (${matches.length} match(es) in ${result.totalLines} lines, ${result.totalBytes} bytes)`;
        const body = matches.map((m) => `${m.number}: ${m.text}`).join('\n');
        return {
          data: { ...result, matches },
          text: body ? `${header}\n${body}` : `${header}\nNo matches for "${input.query}".`,
        };
      }

      const lines = result.lines ?? [];
      const header = `Artifact ${result.id} lines ${result.startLine}-${result.endLine} of ${result.totalLines} (${result.totalBytes} bytes)`;
      const body = lines.map((l) => `${l.number}: ${l.text}`).join('\n');
      const hint = result.nextOffset
        ? `\n[more available: pass offset=${result.nextOffset} or query=...]`
        : '';
      return {
        data: { ...result, lines },
        text: `${header}\n${body}${hint}`,
      };
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError('NOT_FOUND', `Tool output artifact "${input.id}" is unavailable or expired.`, {
        retryable: false,
        hint: 'Re-run the original tool call with a narrower query if you need the data again.',
      });
    }
  },
};
