import { DEFAULT_SYSTEM_PROMPT } from '../prompts/catalog.js';
import type { CompactionRecord } from '../session/types.js';
import type { LLMMessage, StoredMessage } from '../types/messages.js';
import { formatRecalledMemory, type MemorySnippet } from './memory.js';

export { DEFAULT_SYSTEM_PROMPT };

export interface BuildContextInput {
  systemPrompt?: string;
  messages: readonly StoredMessage[];
  latestCompaction?: CompactionRecord;
  /** 显式检查点中需要掩码的消息 ID（检查点之间保持 Append-Only）。 */
  maskedMessageIds?: ReadonlySet<string>;
  /** 旧版/回退钩子；为保证前缀稳定，优先使用持久化的 userMsg.memoryAttachments。 */
  recalledMemories?: readonly MemorySnippet[];
  currentTurnId?: string;
  retainReasoningInTurn?: boolean;
}

export function formatMaskedToolOutput(
  toolName: string,
  originalChars: number,
  artifactId?: string,
): string {
  const recovery = artifactId
    ? `; full output remains recoverable via read_tool_output({ id: "${artifactId}", offset: 1, limit: 120 })`
    : '';
  return `[tool output masked: ${toolName}, ${originalChars} chars${recovery}; relevant facts retained in assistant reply]`;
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

    // 丢弃前面没有对应 assistant(toolCalls) 的孤立 tool 消息。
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
      content: isMasked
        ? formatMaskedToolOutput(msg.toolName, msg.content.length, msg.artifact?.id)
        : msg.content,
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
 * 纯 Append-Only 的线上上下文构建器。
 * 正常轮次不做滑动窗口式观测掩码；仅掩码显式 `mask_checkpoint`
 * 记录中持久化的消息 ID。
 */
export function buildContextMessages(input: BuildContextInput): LLMMessage[] {
  const systemPrompt = input.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  const out: LLMMessage[] = [{ role: 'system', content: systemPrompt }];

  // 压缩摘要以 user/assistant 消息对插入，确保严格要求 system 位于 index 0
  // 的兼容网关同样可用。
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
