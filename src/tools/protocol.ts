import type { CallToolResult, ContentBlock } from '@modelcontextprotocol/sdk/types.js';

/**
 * Tool result metadata stored under MCP's reserved `_meta` field.
 * The result itself follows MCP `CallToolResult` (content / structuredContent /
 * isError / _meta) rather than inventing a new wire shape.
 */
export interface ToolResultMeta {
  truncated: boolean;
  truncatedBy?: 'bytes' | 'lines' | 'tokens';
  originalBytes: number;
  keptBytes: number;
  originalLines: number;
  keptLines: number;
  omittedBytes: number;
  omittedLines: number;
  originalChars?: number;
  artifact?: {
    id: string;
    uri: string;
    bytes: number;
    lines: number;
    elidedBytes?: number;
  };
  replayed?: boolean;
}

export interface ToolResultMetrics {
  rawTokens: number;
  emittedTokens: number;
  savedTokens: number;
  rawBytes: number;
  keptBytes: number;
  truncatedBy?: 'bytes' | 'lines' | 'tokens';
  artifactId?: string;
}

/**
 * Backwards-compatible executor envelope: a valid MCP CallToolResult plus
 * convenience mirrors (`ok`, `text`, `data`, error code fields) used by
 * existing runtime/UI/tests. The canonical fields are `content`,
 * `structuredContent`, `isError`, and `_meta`.
 */
export type ToolResultEnvelope = CallToolResult & {
  ok: boolean;
  text: string;
  data?: unknown;
  errorCode?: string;
  message?: string;
  retryable?: boolean;
  hint?: string;
  truncated?: boolean;
  originalChars?: number;
  replayed?: boolean;
};

const META_KEY = 'mini-agent/tool-output';

export function textContent(text: string): ContentBlock[] {
  return [{ type: 'text', text }];
}

export function toStructuredContent(data: unknown): Record<string, unknown> | undefined {
  if (data === undefined) return undefined;
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  // MCP requires structuredContent to be a JSON object.
  return { value: data };
}

export function withToolMeta(result: CallToolResult, meta: ToolResultMeta): ToolResultEnvelope {
  const box = { ...meta };
  return {
    ...result,
    isError: result.isError ?? false,
    _meta: { [META_KEY]: box } as CallToolResult['_meta'],
    ok: !(result.isError ?? false),
    text: extractText(result),
    data: result.structuredContent,
  } as ToolResultEnvelope;
}

export function extractText(result: CallToolResult): string {
  const parts: string[] = [];
  for (const block of result.content ?? []) {
    if (block.type === 'text') parts.push(block.text);
  }
  return parts.join('\n');
}

export function getToolResultMeta(envelope: ToolResultEnvelope): ToolResultMeta | undefined {
  const meta = envelope._meta as Record<string, unknown> | undefined;
  const value = meta?.[META_KEY];
  if (!value || typeof value !== 'object') return undefined;
  return value as ToolResultMeta;
}
