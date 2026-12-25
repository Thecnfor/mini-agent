import { DEFAULT_SYSTEM_PROMPT } from '../prompts/catalog.js';
import type { CompactionRecord } from '../session/types.js';
import type { LLMMessage, StoredMessage } from '../types/messages.js';
import { formatRecalledMemory, type MemorySnippet } from './memory.js';

export { DEFAULT_SYSTEM_PROMPT };

export interface BuildContextInput {
  systemPrompt?: string;
  messages: readonly StoredMessage[];
  latestCompaction?: CompactionRecord;
  /** Explicit checkpointed message IDs to mask (append-only between checkpoints). */
  maskedMessageIds?: ReadonlySet<string>;
  /** Legacy/fallback hook; prefer persisted userMsg.memoryAttachments for prefix stability. */
  recalledMemories?: readonly MemorySnippet[];
  currentTurnId?: string;
  retainReasoningInTurn?: boolean;
}

export function formatMaskedToolOutput(toolName: string, originalChars: number): string {
  return `[tool output masked: ${toolName}, ${originalChars} chars; relevant facts retained in assistant reply]`;
}

export function sliceAfterCompaction(
  messages: readonly StoredMessage[],
  latestCompaction: CompactionRecord | undefined,
): StoredMessage[] {
  if (!latestCompaction) {
    return [...messages];
  }
  const idx = messages.findIndex((m) => m.id === latestCompaction.upToMessageId);
  if (idx === -1) {
    return [...messages];
  }
  return messages.slice(idx + 1);
}

export function sanitizeToolCallPairs(messages: readonly StoredMessage[]): StoredMessage[] {
  const result: StoredMessage[] = [];
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i]!;

    // Drop any stray orphaned tool message that does not follow an assistant(toolCalls).
    if (msg.role === 'tool') {
      i += 1;
      continue;
    }

    result.push(msg);

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const expectedIds = new Set(msg.toolCalls.map((tc) => tc.id));
      const matched = new Map<string, StoredMessage>();

      let j = i + 1;
      while (j < messages.length && messages[j]?.role === 'tool') {
        const toolMsg = messages[j]!;
        if (toolMsg.role === 'tool' && expectedIds.has(toolMsg.toolCallId) && !matched.has(toolMsg.toolCallId)) {
          matched.set(toolMsg.toolCallId, toolMsg);
        }
        j += 1;
      }

      for (const tc of msg.toolCalls) {
        const existing = matched.get(tc.id);
        if (existing) {
          result.push(existing);
        } else {
          result.push({
            id: `syn_${msg.id}_${tc.id}`,
            turnId: msg.turnId,
            role: 'tool',
            toolCallId: tc.id,
            toolName: tc.name,
            content: JSON.stringify({
              ok: false,
              errorCode: 'INTERRUPTED',
              message: 'Tool execution was interrupted before completing.',
            }),
            ok: false,
            errorCode: 'INTERRUPTED',
            timestamp: msg.timestamp,
          });
        }
      }

      i = j;
      continue;
    }

    i += 1;
  }

  return result;
}

export function storedToWireMessage(
  msg: StoredMessage,
  opts?: {
    maskedMessageIds?: ReadonlySet<string>;
    fallbackMemoryBlock?: string;
    retainReasoningInTurn?: boolean;
    currentTurnId?: string;
  },
): LLMMessage {
  if (msg.role === 'user') {
    if (msg.memoryAttachments && msg.memoryAttachments.length > 0) {
      return { role: 'user', content: `${msg.content}\n\n${formatRecalledMemory(msg.memoryAttachments)}` };
    }
    if (opts?.fallbackMemoryBlock) {
      return { role: 'user', content: `${msg.content}\n\n${opts.fallbackMemoryBlock}` };
    }
    return { role: 'user', content: msg.content };
  }

  if (msg.role === 'tool') {
    const isMasked = opts?.maskedMessageIds?.has(msg.id) ?? false;
    return {
      role: 'tool',
      toolCallId: msg.toolCallId,
      name: msg.toolName,
      content: isMasked ? formatMaskedToolOutput(msg.toolName, msg.content.length) : msg.content,
    };
  }

  const includeReasoning =
    Boolean(opts?.retainReasoningInTurn) &&
    opts?.currentTurnId !== undefined &&
    msg.turnId === opts.currentTurnId &&
    Boolean(msg.thinking);

  return {
    role: 'assistant',
    content: msg.content.length > 0 ? msg.content : msg.toolCalls && msg.toolCalls.length > 0 ? null : '',
    ...(msg.toolCalls && msg.toolCalls.length > 0 ? { toolCalls: msg.toolCalls } : {}),
    ...(includeReasoning && msg.thinking ? { reasoningContent: msg.thinking } : {}),
  };
}

/**
 * Pure append-only wire context builder.
 * Does NOT apply sliding observation masks during normal turns; masks only
 * message IDs persisted in explicit `mask_checkpoint` records.
 */
export function buildContextMessages(input: BuildContextInput): LLMMessage[] {
  const systemPrompt = input.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  const out: LLMMessage[] = [{ role: 'system', content: systemPrompt }];

  // Insert compacted summary as a user/assistant pair so strict OpenAI-compatible
  // providers (single system message at index 0) stay 100% compatible.
  if (input.latestCompaction) {
    out.push({
      role: 'user',
      content: `[Session Summary — earlier turns compacted]\n${input.latestCompaction.summary}`,
    });
    out.push({
      role: 'assistant',
      content: 'Understood. I will continue from this summary.',
    });
  }

  const activeMessages = sanitizeToolCallPairs(sliceAfterCompaction(input.messages, input.latestCompaction));

  let lastUserIndex = -1;
  const legacyMemoryBlock =
    input.recalledMemories && input.recalledMemories.length > 0
      ? formatRecalledMemory(input.recalledMemories)
      : '';
  if (legacyMemoryBlock) {
    for (let i = activeMessages.length - 1; i >= 0; i--) {
      if (activeMessages[i]?.role === 'user') {
        lastUserIndex = i;
        break;
      }
    }
  }

  for (let i = 0; i < activeMessages.length; i++) {
    const msg = activeMessages[i]!;
    out.push(
      storedToWireMessage(msg, {
        maskedMessageIds: input.maskedMessageIds,
        fallbackMemoryBlock: i === lastUserIndex ? legacyMemoryBlock : undefined,
        retainReasoningInTurn: input.retainReasoningInTurn,
        currentTurnId: input.currentTurnId,
      }),
    );
  }

  return out;
}
