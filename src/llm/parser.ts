import type { SerializedToolCall, ToolCallRequest } from '../types/messages.js';

export interface ParsedAssistantOutput {
  thinking?: string;
  content: string;
  toolCalls: ToolCallRequest[];
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

function trailingPartialTagLength(buffer: string, tag: string): number {
  const maxLen = Math.min(buffer.length, tag.length - 1);
  for (let len = maxLen; len > 0; len--) {
    if (buffer.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Incremental splitter for `<think>...</think>` blocks split across SSE chunks.
 * Buffers only the minimal suffix needed to avoid leaking partial tag prefixes.
 */
export class ThinkTagStreamSplitter {
  private inThink = false;
  private pending = '';

  constructor(
    private readonly onEmit: (delta: { type: 'thinking_delta' | 'content_delta'; text: string }) => void,
  ) {}

  push(chunk: string): void {
    if (!chunk) return;
    this.pending += chunk;

    while (this.pending.length > 0) {
      const targetTag = this.inThink ? THINK_CLOSE : THINK_OPEN;
      const emitType = this.inThink ? 'thinking_delta' : 'content_delta';
      const idx = this.pending.indexOf(targetTag);

      if (idx !== -1) {
        if (idx > 0) {
          this.onEmit({ type: emitType, text: this.pending.slice(0, idx) });
        }
        this.pending = this.pending.slice(idx + targetTag.length);
        this.inThink = !this.inThink;
        continue;
      }

      const holdLen = trailingPartialTagLength(this.pending, targetTag);
      const safeLen = this.pending.length - holdLen;
      if (safeLen > 0) {
        this.onEmit({ type: emitType, text: this.pending.slice(0, safeLen) });
        this.pending = this.pending.slice(safeLen);
      }
      break;
    }
  }

  flush(): void {
    if (this.pending.length > 0) {
      this.onEmit({
        type: this.inThink ? 'thinking_delta' : 'content_delta',
        text: this.pending,
      });
      this.pending = '';
    }
  }
}

function stripThinkBlocks(raw: string): { content: string; extractedThinking: string[] } {
  const extractedThinking: string[] = [];
  let cursor = 0;
  let contentOut = '';

  while (cursor < raw.length) {
    const openIdx = raw.indexOf(THINK_OPEN, cursor);
    if (openIdx === -1) {
      contentOut += raw.slice(cursor);
      break;
    }

    contentOut += raw.slice(cursor, openIdx);
    const innerStart = openIdx + THINK_OPEN.length;
    const closeIdx = raw.indexOf(THINK_CLOSE, innerStart);

    if (closeIdx === -1) {
      // Unclosed <think> block: treat remainder as thinking so it never leaks to user content.
      const tail = raw.slice(innerStart).trim();
      if (tail) {
        extractedThinking.push(tail);
      }
      cursor = raw.length;
      break;
    }

    const inner = raw.slice(innerStart, closeIdx).trim();
    if (inner) {
      extractedThinking.push(inner);
    }
    cursor = closeIdx + THINK_CLOSE.length;
  }

  return {
    content: contentOut.trim(),
    extractedThinking,
  };
}

function parseToolCall(tc: SerializedToolCall): ToolCallRequest {
  const trimmed = tc.arguments.trim();
  if (!trimmed) {
    return {
      id: tc.id,
      name: tc.name,
      rawArguments: tc.arguments,
      parsedArguments: {},
    };
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    return {
      id: tc.id,
      name: tc.name,
      rawArguments: tc.arguments,
      parsedArguments: parsed,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      id: tc.id,
      name: tc.name,
      rawArguments: tc.arguments,
      parseError: `Invalid JSON arguments: ${msg}`,
    };
  }
}

export function parseAssistantOutput(
  rawContent: string | null | undefined,
  reasoningContent: string | null | undefined,
  rawToolCalls?: readonly SerializedToolCall[],
): ParsedAssistantOutput {
  const thinkingParts: string[] = [];

  if (typeof reasoningContent === 'string' && reasoningContent.trim().length > 0) {
    thinkingParts.push(reasoningContent.trim());
  }

  const { content, extractedThinking } = stripThinkBlocks(rawContent ?? '');
  thinkingParts.push(...extractedThinking);

  const toolCalls = (rawToolCalls ?? []).map(parseToolCall);
  const thinking = thinkingParts.length > 0 ? thinkingParts.join('\n\n') : undefined;

  return {
    ...(thinking !== undefined ? { thinking } : {}),
    content,
    toolCalls,
  };
}
