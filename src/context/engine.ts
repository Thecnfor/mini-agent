import type { LLMProvider, LLMToolDefinition } from '../llm/provider.js';
import {
  computePromptFingerprint,
  DEFAULT_SYSTEM_PROMPT,
  PROMPT_CATALOG_VERSION,
} from '../prompts/catalog.js';
import type { SessionState } from '../session/types.js';
import type { LLMMessage } from '../types/messages.js';
import { buildContextMessages, sanitizeToolCallPairs, sliceAfterCompaction } from './builder.js';
import {
  compactIfNeeded,
  computeEffectiveWaterMarks,
  DEFAULT_COMPACTION_CONFIG,
  groupIntoAtomicTurns,
  type CompactionConfig,
  type CompactionLlmCallInfo,
  type CompactionResult,
} from './compactor.js';
import { GptTokenEstimator, type TokenEstimator } from './tokenizer.js';

export interface ContextInspection {
  sessionId: string;
  systemTokens: number;
  toolsTokens: number;
  summaryTokens: number;
  turnsTokens: number;
  totalEstimatedTokens: number;
  contextBudgetTokens: number;
  highWaterMarkRatio: number;
  lowWaterMarkRatio: number;
  fixedTokens: number;
  dynamicBudgetTokens: number;
  effectiveHighWaterMark: number;
  effectiveLowWaterMark: number;
  budgetConstrained: boolean;
  totalMessages: number;
  activeTurns: number;
  maskedToolOutputs: number;
  hasCompaction: boolean;
  compactionSummary?: string;
  compactionStrategy?: 'llm' | 'rule_fallback';
  compactedCount?: number;
  openTodoCount: number;
  doneTodoCount: number;
  frozenPrefixStable: boolean;
  promptVersion: string;
  promptFingerprint: string;
  /** 跨轮/跨会话共享的静态前缀指纹（system + sorted tools）。 */
  staticPrefixHash: string;
  /** 当前会话轮次前缀指纹（静态前缀 + 检查点 + 首条 user 锚点）。 */
  prefixHash: string;
}

export interface ContextEngineConfig {
  systemPrompt?: string;
  promptVersion?: string;
  tools: readonly LLMToolDefinition[];
  tokenizer?: TokenEstimator;
  compaction?: Partial<CompactionConfig>;
  retainReasoningInTurn?: boolean;
}

export interface BuiltContext {
  messages: LLMMessage[];
  estimatedPromptTokens: number;
  staticPrefixHash: string;
  prefixHash: string;
}

/**
 * 核心模块：负责提示词装配、Append-Only 前缀哈希、
 * 两阶段检查点压缩与精确 Token 检查。
 */
export class ContextEngine {
  readonly systemPrompt: string;
  readonly promptVersion: string;
  readonly promptFingerprint: string;
  readonly compactionConfig: CompactionConfig;
  private readonly tools: readonly LLMToolDefinition[];
  private readonly tokenizer: TokenEstimator;
  private readonly retainReasoningInTurn: boolean;
  private readonly staticPrefixHash: string;

  constructor(config: ContextEngineConfig) {
    this.systemPrompt = config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.promptVersion = config.promptVersion ?? PROMPT_CATALOG_VERSION;
    this.promptFingerprint = computePromptFingerprint(this.systemPrompt);
    this.tools = config.tools;
    this.tokenizer = config.tokenizer ?? new GptTokenEstimator();
    this.retainReasoningInTurn = config.retainReasoningInTurn ?? false;
    this.compactionConfig = {
      ...DEFAULT_COMPACTION_CONFIG,
      ...config.compaction,
    };
    this.staticPrefixHash = computePromptFingerprint(
      `${this.systemPrompt}\n---\n${JSON.stringify(this.tools)}`,
    );
  }

  getPrefixFingerprint(): string {
    return this.staticPrefixHash;
  }

  getBudget(): number {
    return this.compactionConfig.contextBudgetTokens;
  }

  setBudget(tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.compactionConfig.contextBudgetTokens = Math.max(1_024, Math.round(tokens));
  }

  build(input: {
    state: SessionState;
    currentTurnId?: string;
    extraUserMessage?: string;
  }): BuiltContext {
    const maskSet = new Set(input.state.maskedMessageIds);
    const messages = buildContextMessages({
      systemPrompt: this.systemPrompt,
      messages: input.state.messages,
      latestCompaction: input.state.latestCompaction,
      maskedMessageIds: maskSet,
      currentTurnId: input.currentTurnId,
      retainReasoningInTurn: this.retainReasoningInTurn,
    });

    if (input.extraUserMessage) {
      messages.push({ role: 'user', content: input.extraUserMessage });
    }

    const estimatedPromptTokens =
      this.tokenizer.countMessages(messages) + this.tokenizer.countTools(this.tools);
    const compactionAnchor = input.state.latestCompaction
      ? `${input.state.latestCompaction.id}:${computePromptFingerprint(input.state.latestCompaction.summary)}`
      : 'none';
    const maskAnchor =
      input.state.maskedMessageIds.length > 0
        ? computePromptFingerprint([...input.state.maskedMessageIds].sort().join(','))
        : 'none';
    const firstUserMsg = messages[input.state.latestCompaction ? 3 : 1];
    const firstUserAnchor =
      firstUserMsg && firstUserMsg.role === 'user' && typeof firstUserMsg.content === 'string'
        ? firstUserMsg.content
        : '';
    const prefixHash = computePromptFingerprint(
      `${this.staticPrefixHash}\n${compactionAnchor}\n${maskAnchor}\n${firstUserAnchor}`,
    );

    return {
      messages,
      estimatedPromptTokens,
      staticPrefixHash: this.staticPrefixHash,
      prefixHash,
    };
  }

  async compact(input: {
    state: SessionState;
    llmProvider: LLMProvider;
    signal?: AbortSignal;
    force?: boolean;
    cacheIdleMs?: number;
    onLlmCall?: (info: CompactionLlmCallInfo) => void | Promise<void>;
  }): Promise<CompactionResult> {
    return compactIfNeeded({
      messages: input.state.messages,
      todos: input.state.todos,
      maskedMessageIds: input.state.maskedMessageIds,
      latestCompaction: input.state.latestCompaction,
      systemPrompt: this.systemPrompt,
      tools: this.tools,
      llmProvider: input.llmProvider,
      tokenizer: this.tokenizer,
      config: this.compactionConfig,
      signal: input.signal,
      force: input.force,
      ...(input.cacheIdleMs !== undefined ? { cacheIdleMs: input.cacheIdleMs } : {}),
      ...(input.onLlmCall ? { onLlmCall: input.onLlmCall } : {}),
    });
  }

  inspect(state: SessionState | undefined, sessionId: string, toolsFrozen: boolean): ContextInspection {
    const systemTokens = this.tokenizer.countMessages([{ role: 'system', content: this.systemPrompt }]);
    const toolsTokens = this.tokenizer.countTools(this.tools);
    const fixedTokens = systemTokens + toolsTokens;
    const wm = computeEffectiveWaterMarks(fixedTokens, this.compactionConfig);

    if (!state) {
      return {
        sessionId,
        systemTokens,
        toolsTokens,
        summaryTokens: 0,
        turnsTokens: 0,
        totalEstimatedTokens: fixedTokens,
        contextBudgetTokens: this.compactionConfig.contextBudgetTokens,
        highWaterMarkRatio: this.compactionConfig.highWaterMarkRatio,
        lowWaterMarkRatio: this.compactionConfig.lowWaterMarkRatio,
        fixedTokens: wm.fixedTokens,
        dynamicBudgetTokens: wm.dynamicBudgetTokens,
        effectiveHighWaterMark: wm.effectiveHighWaterMark,
        effectiveLowWaterMark: wm.effectiveLowWaterMark,
        budgetConstrained: wm.budgetConstrained,
        totalMessages: 0,
        activeTurns: 0,
        maskedToolOutputs: 0,
        hasCompaction: false,
        openTodoCount: 0,
        doneTodoCount: 0,
        frozenPrefixStable: toolsFrozen,
        promptVersion: this.promptVersion,
        promptFingerprint: this.promptFingerprint,
        staticPrefixHash: this.staticPrefixHash,
        prefixHash: this.staticPrefixHash,
      };
    }

    const maskSet = new Set(state.maskedMessageIds);
    const activeMessages = sanitizeToolCallPairs(sliceAfterCompaction(state.messages, state.latestCompaction));
    const maskedToolOutputs = activeMessages.filter((m) => m.role === 'tool' && maskSet.has(m.id)).length;
    const built = this.build({ state, currentTurnId: '' });

    const hasCompaction = Boolean(state.latestCompaction && built.messages.length >= 3);
    const summarySlice = hasCompaction ? built.messages.slice(1, 3) : [];
    const turnsSlice = hasCompaction ? built.messages.slice(3) : built.messages.slice(1);
    const summaryTokens = summarySlice.length > 0 ? this.tokenizer.countMessages(summarySlice) : 0;
    const turnsTokens = turnsSlice.length > 0 ? this.tokenizer.countMessages(turnsSlice) : 0;
    const activeTurns = groupIntoAtomicTurns(activeMessages).length;
    const openTodoCount = state.todos.filter((t) => t.status === 'open').length;
    const doneTodoCount = state.todos.length - openTodoCount;

    return {
      sessionId,
      systemTokens,
      toolsTokens,
      summaryTokens,
      turnsTokens,
      totalEstimatedTokens: systemTokens + toolsTokens + summaryTokens + turnsTokens,
      contextBudgetTokens: this.compactionConfig.contextBudgetTokens,
      highWaterMarkRatio: this.compactionConfig.highWaterMarkRatio,
      lowWaterMarkRatio: this.compactionConfig.lowWaterMarkRatio,
      fixedTokens: wm.fixedTokens,
      dynamicBudgetTokens: wm.dynamicBudgetTokens,
      effectiveHighWaterMark: wm.effectiveHighWaterMark,
      effectiveLowWaterMark: wm.effectiveLowWaterMark,
      budgetConstrained: wm.budgetConstrained,
      totalMessages: state.messages.length,
      activeTurns,
      maskedToolOutputs,
      hasCompaction: Boolean(state.latestCompaction),
      ...(state.latestCompaction
        ? {
            compactionSummary: state.latestCompaction.summary,
            compactionStrategy: state.latestCompaction.strategy,
            compactedCount: state.latestCompaction.compactedCount,
          }
        : {}),
      openTodoCount,
      doneTodoCount,
      frozenPrefixStable: toolsFrozen,
      promptVersion: this.promptVersion,
      promptFingerprint: this.promptFingerprint,
      staticPrefixHash: this.staticPrefixHash,
      prefixHash: built.prefixHash,
    };
  }
}
