import type { LLMProvider, LLMToolDefinition } from '../llm/provider.js';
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
}

export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  contextBudgetTokens: 256_000,
  highWaterMarkRatio: 0.75,
  lowWaterMarkRatio: 0.35,
  minKeptTurns: 2,
  keepRecentFullTurns: 3,
  maskThresholdChars: 240,
  mode: 'llm',
};

export interface CompactionResult {
  maskCheckpoint?: MaskCheckpointRecord;
  compaction?: CompactionRecord;
}

export interface EffectiveWaterMarks {
  fixedTokens: number;
  dynamicBudgetTokens: number;
  effectiveHighWaterMark: number;
  effectiveLowWaterMark: number;
  budgetConstrained: boolean;
}

/**
 * Computes hysteresis watermarks against the dynamic conversation budget
 * (`contextBudgetTokens - fixedTokens`) so system prompt + frozen tool schemas
 * never make the low-water target unreachable.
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
 * Groups messages strictly into indivisible user-turn units so compaction
 * never splits an assistant(tool_calls) message from its matching tool responses.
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
 * Pure helper computing masked turns for preview or standalone testing.
 * Normal runtime requests do NOT call this per turn; they mask only checkpointed IDs.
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
          content: formatMaskedToolOutput(msg.toolName, msg.content.length),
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
 * 2-phase checkpoint compaction:
 *   Phase A (Zero-LLM): persist a `mask_checkpoint` for verbose tool outputs in old turns.
 *     If that alone brings tokens <= lowWaterMark, return without calling the LLM.
 *   Phase B (Structured XML Summary): compact complete atomic turns down toward lowWaterMark,
 *     preserving every open todo short ID and falling back to deterministic rule summary on error.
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

  // Phase A: zero-LLM persistent observation mask checkpoint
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

  // Phase B: structured XML summary compaction across complete atomic turns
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
              ? formatMaskedToolOutput(m.toolName, m.content.length)
              : m.content.slice(0, 400);
            return `TOOL(${m.toolName}): ${body}`;
          }
          const tcNote = m.toolCalls?.length ? ` [calls: ${m.toolCalls.map((c) => c.name).join(', ')}]` : '';
          return `ASSISTANT${tcNote}: ${m.content}`;
        })
        .join('\n');

      const resp = await llmProvider.generate({
        messages: [
          { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
          {
            role: 'user',
            content: buildCompactionPrompt({
              previousSummary: latestCompaction?.summary,
              transcript,
              openTodosBlock: todoBlock || undefined,
            }),
          },
        ],
        tools: [],
        temperature: 0,
        maxTokens: 600,
        signal,
      });

      const trimmed = resp.content.trim();
      if (trimmed.length > 0) {
        const openTodos = todos.filter((t) => t.status === 'open');
        const missingAnyTodo = openTodos.some((t) => !trimmed.includes(t.id));
        summary = todoBlock && missingAnyTodo ? `${trimmed}\n\n${todoBlock}` : trimmed;
        strategy = 'llm';
      }
    } catch {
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

  // Anti-thrashing guard: never persist a compaction checkpoint that fails to shrink the prompt.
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
