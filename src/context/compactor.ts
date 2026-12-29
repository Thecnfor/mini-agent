import { AgentError } from '../types/errors.js';
import type { LLMCacheDegradation, LLMProvider, LLMToolDefinition, LLMUsage } from '../llm/provider.js';
import { buildCompactionPrompt, COMPACTION_SYSTEM_PROMPT } from '../prompts/catalog.js';
import type { CompactionRecord, MaskCheckpointRecord } from '../session/types.js';
import type { StoredMessage, TodoItem } from '../types/messages.js';
import {
  formatMaskedToolOutput,
  sanitizeToolCallPairs,
  sliceAfterCompaction,
  storedToWireMessage,
} from './builder.js';
import type { TokenEstimator } from './tokenizer.js';

export { sliceAfterCompaction };

export interface CompactionConfig {
  contextBudgetTokens: number;
  highWaterMarkRatio: number;
  lowWaterMarkRatio: number;
  minKeptTurns: number;
  keepRecentFullTurns: number;
  maskThresholdChars: number;
  mode: 'llm' | 'rule';
  /**
   * 前缀缓存 TTL 保护窗口：距上次模型活动不足该值时，除非逼近硬上限，
   * 否则推迟掩码/压缩，避免改写历史前缀导致 KV-Cache 全量重算。
   * 设为 0 关闭 TTL 保护。
   */
  cacheTtlMs: number;
}

export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  contextBudgetTokens: 256_000,
  highWaterMarkRatio: 0.75,
  lowWaterMarkRatio: 0.35,
  minKeptTurns: 2,
  keepRecentFullTurns: 3,
  maskThresholdChars: 240,
  mode: 'llm',
  cacheTtlMs: 300_000,
};

export interface CompactionResult {
  maskCheckpoint?: MaskCheckpointRecord;
  compaction?: CompactionRecord;
  /** 因缓存仍在 TTL 内而主动推迟压缩（未修改上下文前缀）。 */
  deferredForCache?: boolean;
}

export interface EffectiveWaterMarks {
  fixedTokens: number;
  dynamicBudgetTokens: number;
  effectiveHighWaterMark: number;
  effectiveLowWaterMark: number;
  budgetConstrained: boolean;
}

/**
 * 基于动态对话预算（`contextBudgetTokens - fixedTokens`）计算滞回水位线，
 * 避免 system prompt 与冻结工具 Schema 占满预算后低水位永远不可达。
 */
export function computeEffectiveWaterMarks(
  fixedTokens: number,
  config: Pick<CompactionConfig, 'contextBudgetTokens' | 'highWaterMarkRatio' | 'lowWaterMarkRatio'>,
): EffectiveWaterMarks {
  const dynamicBudgetTokens = Math.max(0, config.contextBudgetTokens - fixedTokens);
  const budgetConstrained = dynamicBudgetTokens < 512;

  if (dynamicBudgetTokens > 0) {
    return {
      fixedTokens,
      dynamicBudgetTokens,
      effectiveHighWaterMark: fixedTokens + Math.floor(dynamicBudgetTokens * config.highWaterMarkRatio),
      effectiveLowWaterMark: fixedTokens + Math.floor(dynamicBudgetTokens * config.lowWaterMarkRatio),
      budgetConstrained,
    };
  }

  return {
    fixedTokens,
    dynamicBudgetTokens: 0,
    effectiveHighWaterMark: Math.floor(config.contextBudgetTokens * config.highWaterMarkRatio),
    effectiveLowWaterMark: Math.floor(config.contextBudgetTokens * config.lowWaterMarkRatio),
    budgetConstrained: true,
  };
}

/**
 * 严格按不可拆分的用户轮次分组，确保压缩不会把
 * assistant(tool_calls) 与其对应 tool 响应拆开。
 */
export function groupIntoAtomicTurns(messages: readonly StoredMessage[]): StoredMessage[][] {
  const groups: StoredMessage[][] = [];
  let current: StoredMessage[] = [];

  for (const msg of messages) {
    if (msg.role === 'user' && current.length > 0) {
      groups.push(current);
      current = [];
    }
    current.push(msg);
  }

  if (current.length > 0) {
    groups.push(current);
  }

  return groups;
}

/**
 * 纯函数辅助工具，用于预览或独立测试计算掩码轮次。
 * 正常运行时请求不逐轮调用；只掩码已写入检查点的消息 ID。
 */
export function maskOldObservations(
  turns: readonly StoredMessage[][],
  keepRecentFullTurns: number,
  maskThresholdChars: number,
): StoredMessage[][] {
  const cutoff = Math.max(0, turns.length - keepRecentFullTurns);
  return turns.map((turn, idx) => {
    if (idx >= cutoff) {
      return [...turn];
    }
    return turn.map((msg) => {
      if (msg.role === 'tool' && msg.content.length > maskThresholdChars) {
        return {
          ...msg,
          content: formatMaskedToolOutput(msg.toolName, msg.content.length, msg.artifact?.id),
        };
      }
      return msg;
    });
  });
}

function formatTodosForSummary(todos: readonly TodoItem[]): string {
  const open = todos.filter((t) => t.status === 'open');
  if (open.length === 0) return '';
  return `Active todos:\n${open.map((t) => `- [ ] ${t.id} ${t.title}`).join('\n')}`;
}

export function buildRuleFallbackSummary(
  previousSummary: string | undefined,
  droppedTurns: readonly StoredMessage[][],
  todos: readonly TodoItem[],
): string {
  const lines: string[] = [];
  if (previousSummary) {
    lines.push('Prior summary:', previousSummary.trim());
  }

  lines.push('Key facts from compacted turns:');
  for (const turn of droppedTurns) {
    const userMsg = turn.find((m) => m.role === 'user');
    const finalAssistant = [...turn].reverse().find((m) => m.role === 'assistant' && m.content.trim().length > 0);
    const toolNames = Array.from(new Set(turn.filter((m) => m.role === 'tool').map((m) => m.toolName)));

    const userSnippet = userMsg ? userMsg.content.replace(/\s+/g, ' ').slice(0, 120) : '(no user text)';
    const assistantSnippet = finalAssistant
      ? finalAssistant.content.replace(/\s+/g, ' ').slice(0, 160)
      : '(no final reply)';
    const toolSuffix = toolNames.length > 0 ? ` [tools: ${toolNames.join(', ')}]` : '';
    lines.push(`- User: ${userSnippet}${toolSuffix} -> Assistant: ${assistantSnippet}`);
  }

  const todoSection = formatTodosForSummary(todos);
  if (todoSection) {
    lines.push(todoSection);
  }

  return lines.join('\n');
}

export interface CompactionLlmCallInfo {
  model: string;
  latencyMs: number;
  finishReason: string;
  estimatedPromptTokens: number;
  usage?: LLMUsage;
  cacheDegraded?: LLMCacheDegradation;
}

export interface CompactCheckInput {
  messages: readonly StoredMessage[];
  todos: readonly TodoItem[];
  maskedMessageIds?: readonly string[];
  latestCompaction?: CompactionRecord;
  systemPrompt: string;
  tools: readonly LLMToolDefinition[];
  llmProvider: LLMProvider;
  tokenizer: TokenEstimator;
  config: CompactionConfig;
  signal?: AbortSignal;
  force?: boolean;
  /** 距上次模型活动的毫秒数；缺省表示不做 TTL 判定。 */
  cacheIdleMs?: number;
  /** 可选：阶段 B 摘要调用 LLM 后的观测回调，用于写入 traceSink。 */
  onLlmCall?: (info: CompactionLlmCallInfo) => void | Promise<void>;
}

function collectNewMaskableIds(
  turns: readonly StoredMessage[][],
  alreadyMasked: ReadonlySet<string>,
  keepRecentFullTurns: number,
  maskThresholdChars: number,
): string[] {
  const cutoff = Math.max(0, turns.length - keepRecentFullTurns);
  const newIds: string[] = [];
  for (let i = 0; i < cutoff; i++) {
    for (const msg of turns[i]!) {
      if (msg.role === 'tool' && msg.content.length > maskThresholdChars && !alreadyMasked.has(msg.id)) {
        newIds.push(msg.id);
      }
    }
  }
  return newIds;
}

/**
 * 两阶段检查点压缩：
 *   阶段 A（零 LLM）：为旧轮次中的冗长工具输出写入 `mask_checkpoint`。
 *     若 Token 已降至 <= lowWaterMark，则直接返回，不调用 LLM。
 *   阶段 B（结构化 XML 摘要）：按完整原子轮次压缩至接近 lowWaterMark，
 *     保留全部未完成待办的短 ID，异常时回退确定性规则摘要。
 */
export async function compactIfNeeded(input: CompactCheckInput): Promise<CompactionResult> {
  const {
    messages,
    todos,
    maskedMessageIds = [],
    latestCompaction,
    systemPrompt,
    tools,
    llmProvider,
    tokenizer,
    config,
    signal,
    force = false,
    cacheIdleMs,
    onLlmCall,
  } = input;

  const activeMessages = sanitizeToolCallPairs(sliceAfterCompaction(messages, latestCompaction));
  const turns = groupIntoAtomicTurns(activeMessages);
  if (turns.length <= 1) {
    return {};
  }

  const fixedTokens = tokenizer.countText(systemPrompt) + tokenizer.countTools(tools) + 8;
  const summaryTokens = latestCompaction ? tokenizer.countText(latestCompaction.summary) + 20 : 0;
  const existingMaskSet = new Set(maskedMessageIds);

  const countTurnsTokens = (targetTurns: readonly StoredMessage[][], maskSet: ReadonlySet<string>): number => {
    const wire = targetTurns.flat().map((m) => storedToWireMessage(m, { maskedMessageIds: maskSet }));
    return fixedTokens + summaryTokens + tokenizer.countMessages(wire);
  };

  const tokensBefore = countTurnsTokens(turns, existingMaskSet);
  const waterMarks = computeEffectiveWaterMarks(fixedTokens, config);
  const highWaterMark = waterMarks.effectiveHighWaterMark;
  const lowWaterMark = waterMarks.effectiveLowWaterMark;

  if (!force && tokensBefore <= highWaterMark) {
    return {};
  }

  // TTL-aware 保护：缓存仍热时不做无谓的前缀改写，逼近上下文硬上限才强制压缩。
  if (
    !force &&
    config.cacheTtlMs > 0 &&
    cacheIdleMs !== undefined &&
    cacheIdleMs < config.cacheTtlMs
  ) {
    const emergencyThreshold = Math.min(
      config.contextBudgetTokens,
      Math.max(highWaterMark, Math.floor(config.contextBudgetTokens * 0.92)),
    );
    if (tokensBefore < emergencyThreshold) {
      return { deferredForCache: true };
    }
  }

  // 阶段 A：零 LLM 的持久化观测掩码检查点
  const newMaskIds = collectNewMaskableIds(
    turns,
    existingMaskSet,
    config.keepRecentFullTurns,
    config.maskThresholdChars,
  );
  const combinedMaskSet = new Set([...existingMaskSet, ...newMaskIds]);
  let maskCheckpoint: MaskCheckpointRecord | undefined;
  let tokensAfterMask = tokensBefore;

  if (newMaskIds.length > 0) {
    tokensAfterMask = countTurnsTokens(turns, combinedMaskSet);
    if (tokensAfterMask < tokensBefore) {
      maskCheckpoint = {
        id: `msk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        timestamp: new Date().toISOString(),
        maskedMessageIds: newMaskIds,
        tokensBefore,
        tokensAfter: tokensAfterMask,
      };
      const savedRatio = (tokensBefore - tokensAfterMask) / Math.max(1, tokensBefore - lowWaterMark);
      if (!force && (tokensAfterMask <= lowWaterMark || (tokensAfterMask <= highWaterMark && savedRatio >= 0.3))) {
        return { maskCheckpoint };
      }
    }
  }

  // 阶段 B：跨完整原子轮次的结构化 XML 摘要压缩
  const keepFloor = force
    ? 1
    : Math.min(Math.max(1, config.minKeptTurns), Math.max(1, turns.length - 1));
  let dropCount = 0;

  while (turns.length - dropCount > keepFloor) {
    const remaining = turns.slice(dropCount);
    const remainingTokens = countTurnsTokens(remaining, combinedMaskSet);
    if (!force && remainingTokens <= lowWaterMark) {
      break;
    }
    dropCount += 1;
    if (force && dropCount >= turns.length - keepFloor) {
      break;
    }
  }

  if (dropCount === 0) {
    return maskCheckpoint ? { maskCheckpoint } : {};
  }

  const droppedTurns = turns.slice(0, dropCount);
  const keptTurns = turns.slice(dropCount);
  const persistedIds = new Set(messages.map((m) => m.id));
  let lastDroppedMsg: StoredMessage | undefined;
  for (let t = droppedTurns.length - 1; t >= 0 && !lastDroppedMsg; t--) {
    const turn = droppedTurns[t]!;
    for (let m = turn.length - 1; m >= 0; m--) {
      const candidate = turn[m]!;
      if (!candidate.id.startsWith('syn_') && persistedIds.has(candidate.id)) {
        lastDroppedMsg = candidate;
        break;
      }
    }
  }
  if (!lastDroppedMsg) {
    return maskCheckpoint ? { maskCheckpoint } : {};
  }
  const compactedCount = droppedTurns.reduce(
    (sum, turn) => sum + turn.filter((m) => persistedIds.has(m.id)).length,
    0,
  );

  let summary = '';
  let strategy: 'llm' | 'rule_fallback' = 'rule_fallback';

  if (config.mode === 'llm') {
    try {
      const todoBlock = formatTodosForSummary(todos);
      const transcript = droppedTurns
        .flat()
        .map((m) => {
          if (m.role === 'user') return `USER: ${m.content}`;
          if (m.role === 'tool') {
            const body = combinedMaskSet.has(m.id)
              ? formatMaskedToolOutput(m.toolName, m.content.length, m.artifact?.id)
              : m.content.slice(0, 400);
            return `TOOL(${m.toolName}): ${body}`;
          }
          const tcNote = m.toolCalls?.length ? ` [calls: ${m.toolCalls.map((c) => c.name).join(', ')}]` : '';
          return `ASSISTANT${tcNote}: ${m.content}`;
        })
        .join('\n');

      const compactionUserPrompt = buildCompactionPrompt({
        previousSummary: latestCompaction?.summary,
        transcript,
        openTodosBlock: todoBlock || undefined,
      });
      const resp = await llmProvider.generate({
        messages: [
          { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
          { role: 'user', content: compactionUserPrompt },
        ],
        tools: [],
        temperature: 0,
        maxTokens: 600,
        signal,
      });

      await onLlmCall?.({
        model: resp.model,
        latencyMs: resp.latencyMs,
        finishReason: resp.finishReason,
        estimatedPromptTokens:
          tokenizer.countText(COMPACTION_SYSTEM_PROMPT) + tokenizer.countText(compactionUserPrompt),
        ...(resp.usage ? { usage: resp.usage } : {}),
        ...(resp.cacheDegraded ? { cacheDegraded: resp.cacheDegraded } : {}),
      });

      const trimmed = resp.content.trim();
      if (trimmed.length > 0) {
        const openTodos = todos.filter((t) => t.status === 'open');
        const missingAnyTodo = openTodos.some((t) => !trimmed.includes(t.id));
        summary = todoBlock && missingAnyTodo ? `${trimmed}\n\n${todoBlock}` : trimmed;
        strategy = 'llm';
      }
    } catch (summaryErr) {
      // 用户中止必须透传：不降级为 rule_fallback，也不落盘压缩检查点。
      if (signal?.aborted || (summaryErr instanceof AgentError && summaryErr.code === 'ABORTED')) {
        throw summaryErr instanceof AgentError
          ? summaryErr
          : new AgentError('ABORTED', 'Compaction aborted.', { retryable: false, cause: summaryErr });
      }
      strategy = 'rule_fallback';
    }
  }

  if (!summary) {
    summary = buildRuleFallbackSummary(latestCompaction?.summary, droppedTurns, todos);
    strategy = 'rule_fallback';
  }

  const keptWire = keptTurns.flat().map((m) => storedToWireMessage(m, { maskedMessageIds: combinedMaskSet }));
  const tokensAfter =
    fixedTokens +
    tokenizer.countText(summary) +
    20 +
    tokenizer.countMessages(keptWire);

  // 防抖动守卫：压缩后提示词未缩小时绝不写入检查点。
  if (!force && tokensAfter >= tokensAfterMask) {
    return maskCheckpoint ? { maskCheckpoint } : {};
  }

  const compaction: CompactionRecord = {
    id: `cmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    upToMessageId: lastDroppedMsg.id,
    summary,
    compactedCount,
    tokensBefore: tokensAfterMask,
    tokensAfter,
    strategy,
  };

  return {
    ...(maskCheckpoint ? { maskCheckpoint } : {}),
    compaction,
  };
}
