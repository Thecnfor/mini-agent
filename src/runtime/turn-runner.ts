import { randomUUID } from 'node:crypto';
import type { ContextEngine } from '../context/engine.js';
import {
  isMemoryStore,
  type MemoryProvider,
  type MemorySnippet,
  type MemorySource,
} from '../context/memory.js';
import type { LLMProvider, LLMToolDefinition } from '../llm/provider.js';
import { buildSynthesisPrompt } from '../prompts/catalog.js';
import type { CompactionRecord, SessionRecord, SessionState, SessionStore } from '../session/types.js';
import type { ToolArtifactStore } from '../tools/artifact-store.js';
import type { ToolExecutor } from '../tools/executor.js';
import { toModelObservation } from '../tools/observation.js';
import { getToolResultMeta } from '../tools/protocol.js';
import type { TraceSink } from '../trace/sinks.js';
import type { TraceSpan } from '../trace/types.js';
import { AgentError, isAgentError } from '../types/errors.js';
import type { AgentEvent } from '../types/events.js';
import type { AssistantStoredMessage, ToolStoredMessage, UserStoredMessage } from '../types/messages.js';
import { ToolLoopCircuitBreaker } from './circuit-breaker.js';
import { createSessionTodoAccess } from './todo-access.js';

export function makeRuntimeId(prefix: string): string {
  return `${prefix}_${randomUUID().slice(0, 8)}`;
}

export interface TurnRunnerDeps {
  llmProvider: LLMProvider;
  frozenTools: readonly LLMToolDefinition[];
  toolExecutor: ToolExecutor;
  sessionStore: SessionStore;
  memoryProvider: MemoryProvider;
  traceSink: TraceSink;
  contextEngine: ContextEngine;
  maxStepsPerTurn: number;
  artifactStore?: ToolArtifactStore;
}

export interface TurnExecutionInput {
  userId: string;
  sessionId: string;
  input: string;
  traceId: string;
  turnId: string;
  signal: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  consumeSteering?: () => string[];
}

export interface TurnExecutionResult {
  traceId: string;
  turnId: string;
  sessionId: string;
  userId: string;
  status: 'completed' | 'max_steps' | 'circuit_breaker' | 'aborted' | 'error';
  finalAnswer: string;
  steps: number;
  totalDurationMs: number;
  compacted?: CompactionRecord;
}

async function safeRecordTrace(sink: TraceSink, span: TraceSpan): Promise<void> {
  try {
    await sink.record(span);
  } catch {
    // 可观测性错误绝不打断用户轮次。
  }
}

export async function executeAgentTurn(
  deps: TurnRunnerDeps,
  req: TurnExecutionInput,
): Promise<TurnExecutionResult> {
  const turnStartMs = Date.now();
  const emit = (event: AgentEvent) => req.onEvent?.(event);

  emit({
    type: 'turn_start',
    traceId: req.traceId,
    turnId: req.turnId,
    sessionId: req.sessionId,
    userId: req.userId,
    input: req.input,
  });

  const state: SessionState = await deps.sessionStore.getOrCreate(req.userId, req.sessionId);
  const todoAccess = createSessionTodoAccess(state);
  let compacted: CompactionRecord | undefined;
  let steps = 0;

  const appendWithCas = async (record: SessionRecord): Promise<void> => {
    const expectedVersion = state.version;
    await deps.sessionStore.append(req.userId, req.sessionId, record, { expectedVersion });
    state.version = expectedVersion + 1;
  };

  /** 原子批量落盘：优先走 store.appendBatch（单事务）；未实现时退化为逐条 CAS 追加。 */
  const appendBatchWithCas = async (records: SessionRecord[]): Promise<void> => {
    if (records.length === 0) return;
    if (!deps.sessionStore.appendBatch) {
      for (const record of records) await appendWithCas(record);
      return;
    }
    const expectedVersion = state.version;
    await deps.sessionStore.appendBatch(req.userId, req.sessionId, records, { expectedVersion });
    state.version = expectedVersion + records.length;
  };

  const maybeRemember = async (content: string, source: MemorySource): Promise<void> => {
    if (!isMemoryStore(deps.memoryProvider)) return;
    try {
      await deps.memoryProvider.remember(req.userId, content, source, req.sessionId);
    } catch {
      // 记忆持久化错误绝不打断用户轮次。
    }
  };

  const injectSteeringIfAny = async (step: number): Promise<boolean> => {
    const pending = (req.consumeSteering?.() ?? [])
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (pending.length === 0) return false;

    for (const text of pending) {
      const steeringMsg: UserStoredMessage = {
        id: makeRuntimeId('msg'),
        turnId: req.turnId,
        role: 'user',
        content: text,
        timestamp: new Date().toISOString(),
      };
      state.messages.push(steeringMsg);
      await appendWithCas({ type: 'message', message: steeringMsg });
    }

    emit({
      type: 'steering_injected',
      traceId: req.traceId,
      turnId: req.turnId,
      step,
      messages: pending,
    });
    return true;
  };

  try {
    // 步骤 1：仅 Turn 1 执行冷启动记忆召回，并持久化在 user 消息上，
    // 使 Turn 2+ 前缀字节一致（后续事实由模型主动调用 `memory` 工具获取）。
    const isColdStartTurn = state.messages.length === 0;
    let recalledMemories: MemorySnippet[] = [];
    if (isColdStartTurn) {
      try {
        const raw = await deps.memoryProvider.recall({
          userId: req.userId,
          sessionId: req.sessionId,
          query: req.input,
          turnIndex: 1,
        });
        recalledMemories = raw.filter((s) => s.score === undefined || s.score >= 0.45).slice(0, 3);
      } catch {
        recalledMemories = [];
      }
    }

    const userMsg: UserStoredMessage = {
      id: makeRuntimeId('msg'),
      turnId: req.turnId,
      role: 'user',
      content: req.input,
      ...(recalledMemories.length > 0 ? { memoryAttachments: recalledMemories } : {}),
      timestamp: new Date().toISOString(),
    };
    const lastCacheActivityMs = Date.parse(state.updatedAt);
    state.messages.push(userMsg);
    await appendWithCas({ type: 'message', message: userMsg });

    if (recalledMemories.length > 0) {
      const chars = recalledMemories.reduce((sum, m) => sum + m.content.length, 0);
      emit({
        type: 'memory_recalled',
        traceId: req.traceId,
        turnId: req.turnId,
        count: recalledMemories.length,
        injectedChars: chars,
        snippets: recalledMemories,
      });
    }

    // 两阶段检查点压缩（阶段 A 零 LLM 掩码 -> 阶段 B 结构化 XML 摘要）
    const compactResult = await deps.contextEngine.compact({
      state,
      llmProvider: deps.llmProvider,
      signal: req.signal,
      ...(Number.isFinite(lastCacheActivityMs)
        ? { cacheIdleMs: Math.max(0, Date.now() - lastCacheActivityMs) }
        : {}),
      onLlmCall: async (info) => {
        await safeRecordTrace(deps.traceSink, {
          kind: 'llm_call',
          phase: 'compaction',
          traceId: req.traceId,
          turnId: req.turnId,
          userId: req.userId,
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          step: 0,
          model: info.model,
          latencyMs: info.latencyMs,
          finishReason: info.finishReason,
          estimatedPromptTokens: info.estimatedPromptTokens,
          ...(info.usage ? { usage: info.usage } : {}),
          ...(info.cacheDegraded ? { cacheDegraded: info.cacheDegraded } : {}),
          toolCallCount: 0,
        });
        if (info.cacheDegraded) {
          emit({
            type: 'cache_degraded',
            traceId: req.traceId,
            turnId: req.turnId,
            step: 0,
            phase: 'compaction',
            code: info.cacheDegraded.code,
            reason: info.cacheDegraded.reason,
            firstOccurrence: info.cacheDegraded.firstOccurrence,
          });
        }
      },
    });

    if (compactResult.maskCheckpoint) {
      const cp = compactResult.maskCheckpoint;
      const seen = new Set(state.maskedMessageIds);
      for (const id of cp.maskedMessageIds) {
        if (!seen.has(id)) {
          seen.add(id);
          state.maskedMessageIds.push(id);
        }
      }
      await appendWithCas({ type: 'mask_checkpoint', checkpoint: cp });
      emit({
        type: 'compaction',
        traceId: req.traceId,
        turnId: req.turnId,
        strategy: 'mask_checkpoint',
        tokensBefore: cp.tokensBefore,
        tokensAfter: cp.tokensAfter,
        compactedMessages: cp.maskedMessageIds.length,
        preservedTodos: state.todos.filter((t) => t.status === 'open').length,
        summary: `已掩码 ${cp.maskedMessageIds.length} 条冗长工具输出（未调用 LLM 摘要）。`,
      });
      await safeRecordTrace(deps.traceSink, {
        kind: 'compaction',
        traceId: req.traceId,
        turnId: req.turnId,
        userId: req.userId,
        sessionId: req.sessionId,
        timestamp: cp.timestamp,
        strategy: 'mask_checkpoint',
        tokensBefore: cp.tokensBefore,
        tokensAfter: cp.tokensAfter,
        compactedMessages: cp.maskedMessageIds.length,
      });
    }

    if (compactResult.compaction) {
      compacted = compactResult.compaction;
      state.latestCompaction = compacted;
      await appendWithCas({ type: 'compaction', compaction: compacted });
      await maybeRemember(compacted.summary.slice(0, 320), 'compaction');
      emit({
        type: 'compaction',
        traceId: req.traceId,
        turnId: req.turnId,
        strategy: compacted.strategy,
        tokensBefore: compacted.tokensBefore,
        tokensAfter: compacted.tokensAfter,
        compactedMessages: compacted.compactedCount,
        preservedTodos: state.todos.filter((t) => t.status === 'open').length,
        summary: compacted.summary,
      });
      await safeRecordTrace(deps.traceSink, {
        kind: 'compaction',
        traceId: req.traceId,
        turnId: req.turnId,
        userId: req.userId,
        sessionId: req.sessionId,
        timestamp: compacted.timestamp,
        strategy: compacted.strategy,
        tokensBefore: compacted.tokensBefore,
        tokensAfter: compacted.tokensAfter,
        compactedMessages: compacted.compactedCount,
      });
    }

    const breaker = new ToolLoopCircuitBreaker(3);
    let stoppedByCircuitBreaker = false;

    for (let step = 1; step <= deps.maxStepsPerTurn; step++) {
      if (req.signal.aborted) {
        throw new AgentError('ABORTED', 'Turn was aborted.');
      }
      steps = step;

      const built = deps.contextEngine.build({ state, currentTurnId: req.turnId });

      emit({
        type: 'llm_request',
        traceId: req.traceId,
        turnId: req.turnId,
        step,
        messageCount: built.messages.length,
        estimatedPromptTokens: built.estimatedPromptTokens,
        staticPrefixHash: built.staticPrefixHash,
        prefixHash: built.prefixHash,
      });

      // 步骤 2：LLM 判断直接回复还是调用工具
      const llmResponse = await deps.llmProvider.generate({
        messages: built.messages,
        tools: deps.frozenTools,
        signal: req.signal,
        onDelta: req.onEvent
          ? (delta) => {
              emit({
                type: delta.type,
                traceId: req.traceId,
                turnId: req.turnId,
                step,
                delta: delta.text,
              });
            }
          : undefined,
      });

      emit({
        type: 'llm_response',
        phase: 'step',
        traceId: req.traceId,
        turnId: req.turnId,
        step,
        model: llmResponse.model,
        latencyMs: llmResponse.latencyMs,
        finishReason: llmResponse.finishReason,
        staticPrefixHash: built.staticPrefixHash,
        prefixHash: built.prefixHash,
        toolCallCount: llmResponse.toolCalls.length,
        ...(llmResponse.usage ? { usage: llmResponse.usage } : {}),
        ...(llmResponse.cacheDegraded ? { cacheDegraded: llmResponse.cacheDegraded } : {}),
      });
      if (llmResponse.cacheDegraded) {
        emit({
          type: 'cache_degraded',
          traceId: req.traceId,
          turnId: req.turnId,
          step,
          phase: 'step',
          code: llmResponse.cacheDegraded.code,
          reason: llmResponse.cacheDegraded.reason,
          firstOccurrence: llmResponse.cacheDegraded.firstOccurrence,
        });
      }

      if (llmResponse.thinking) {
        emit({ type: 'thinking', traceId: req.traceId, turnId: req.turnId, step, text: llmResponse.thinking });
        await safeRecordTrace(deps.traceSink, {
          kind: 'thinking',
          traceId: req.traceId,
          turnId: req.turnId,
          userId: req.userId,
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          step,
          text: llmResponse.thinking,
        });
      }

      await safeRecordTrace(deps.traceSink, {
        kind: 'llm_call',
        phase: 'step',
        traceId: req.traceId,
        turnId: req.turnId,
        userId: req.userId,
        sessionId: req.sessionId,
        timestamp: new Date().toISOString(),
        step,
        model: llmResponse.model,
        latencyMs: llmResponse.latencyMs,
        finishReason: llmResponse.finishReason,
        estimatedPromptTokens: built.estimatedPromptTokens,
        staticPrefixHash: built.staticPrefixHash,
        prefixHash: built.prefixHash,
        ...(llmResponse.usage ? { usage: llmResponse.usage } : {}),
        ...(llmResponse.cacheDegraded ? { cacheDegraded: llmResponse.cacheDegraded } : {}),
        toolCallCount: llmResponse.toolCalls.length,
      });

      // 直接给出最终回复（无工具调用）
      if (llmResponse.toolCalls.length === 0) {
        const assistantMsg: AssistantStoredMessage = {
          id: makeRuntimeId('msg'),
          turnId: req.turnId,
          role: 'assistant',
          content: llmResponse.content,
          ...(llmResponse.thinking ? { thinking: llmResponse.thinking } : {}),
          timestamp: new Date().toISOString(),
        };
        state.messages.push(assistantMsg);
        await appendWithCas({ type: 'message', message: assistantMsg });

        emit({
          type: 'assistant_message',
          traceId: req.traceId,
          turnId: req.turnId,
          step,
          content: llmResponse.content,
          ...(llmResponse.usage ? { usage: llmResponse.usage } : {}),
        });

        if (step < deps.maxStepsPerTurn && (await injectSteeringIfAny(step))) {
          continue;
        }

        const totalDurationMs = Date.now() - turnStartMs;
        emit({
          type: 'turn_end',
          traceId: req.traceId,
          turnId: req.turnId,
          status: 'completed',
          steps,
          totalDurationMs,
          finalAnswer: llmResponse.content,
        });
        await safeRecordTrace(deps.traceSink, {
          kind: 'turn_summary',
          traceId: req.traceId,
          turnId: req.turnId,
          userId: req.userId,
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          status: 'completed',
          steps,
          totalDurationMs,
        });

        return {
          traceId: req.traceId,
          turnId: req.turnId,
          sessionId: req.sessionId,
          userId: req.userId,
          status: 'completed',
          finalAnswer: llmResponse.content,
          steps,
          totalDurationMs,
          ...(compacted ? { compacted } : {}),
        };
      }

      // 步骤 3：持久化 assistant tool_calls，并经屏障分段 ToolExecutor 执行工具
      const assistantToolMsg: AssistantStoredMessage = {
        id: makeRuntimeId('msg'),
        turnId: req.turnId,
        role: 'assistant',
        content: llmResponse.content,
        ...(llmResponse.thinking ? { thinking: llmResponse.thinking } : {}),
        toolCalls: llmResponse.toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: tc.rawArguments,
        })),
        timestamp: new Date().toISOString(),
      };
      state.messages.push(assistantToolMsg);
      await appendWithCas({ type: 'message', message: assistantToolMsg });

      for (const tc of llmResponse.toolCalls) {
        emit({
          type: 'tool_call',
          traceId: req.traceId,
          turnId: req.turnId,
          step,
          toolCallId: tc.id,
          toolName: tc.name,
          rawArguments: tc.rawArguments,
        });
      }

      const toolCtx = {
        userId: req.userId,
        sessionId: req.sessionId,
        turnId: req.turnId,
        traceId: req.traceId,
        signal: req.signal,
        getResource: <T>(key: string): T | undefined =>
          key === 'todo' ? (todoAccess.access as unknown as T) : undefined,
        todoStore: todoAccess.access,
        ...(deps.artifactStore ? { artifactStore: deps.artifactStore } : {}),
      };

      let executed;
      try {
        executed = await deps.toolExecutor.executeBatch(llmResponse.toolCalls, toolCtx);
      } catch (batchErr) {
        // 为每个 tool_call 写入配对的合成 ABORTED 响应（整批原子落盘），避免日志残留悬空 tool_calls。
        const abortedMsgs: ToolStoredMessage[] = llmResponse.toolCalls.map((tc) => ({
          id: makeRuntimeId('msg'),
          turnId: req.turnId,
          role: 'tool',
          toolCallId: tc.id,
          toolName: tc.name,
          content: JSON.stringify({
            ok: false,
            errorCode: 'ABORTED',
            message: 'Tool execution aborted by caller.',
            retryable: false,
          }),
          ok: false,
          errorCode: 'ABORTED',
          timestamp: new Date().toISOString(),
        }));
        await appendBatchWithCas(abortedMsgs.map((message) => ({ type: 'message', message })));
        state.messages.push(...abortedMsgs);
        throw batchErr;
      }

      let shouldBreakLoop = false;
      const pendingResults: Array<{
        result: (typeof executed)[number];
        toolMsg: ToolStoredMessage;
        contentText: string;
        errorCode: string | undefined;
      }> = [];
      for (const result of executed) {
        let contentText = toModelObservation(result.envelope);
        let errorCode: string | undefined;

        if (!result.envelope.ok) {
          const code = result.envelope.errorCode ?? 'TOOL_EXECUTION_ERROR';
          errorCode = code;
          const decision = breaker.recordFailure(
            result.toolCall.name,
            result.toolCall.rawArguments,
            code,
          );
          if (decision.status === 'warn') {
            contentText += decision.note;
          } else if (decision.status === 'trip') {
            contentText += decision.note;
            shouldBreakLoop = true;
          }
        } else {
          breaker.recordSuccess();
        }

        const resultMeta = getToolResultMeta(result.envelope);
        const artifact =
          result.envelope.ok && resultMeta?.truncated ? resultMeta.artifact : undefined;
        const toolMsg: ToolStoredMessage = {
          id: makeRuntimeId('msg'),
          turnId: req.turnId,
          role: 'tool',
          toolCallId: result.toolCall.id,
          toolName: result.toolCall.name,
          content: contentText,
          ok: result.envelope.ok,
          ...(errorCode ? { errorCode } : {}),
          ...(result.envelope.ok && result.envelope.truncated ? { truncated: true } : {}),
          ...(result.replayed ? { replayed: true } : {}),
          ...(artifact ? { artifact } : {}),
          timestamp: new Date().toISOString(),
        };
        pendingResults.push({ result, toolMsg, contentText, errorCode });
      }

      // 整批工具结果在单事务内原子落盘，避免中途失败残留未闭合的 tool_calls。
      await appendBatchWithCas(pendingResults.map((p) => ({ type: 'message', message: p.toolMsg })));
      for (const p of pendingResults) state.messages.push(p.toolMsg);

      for (const { result, contentText, errorCode } of pendingResults) {

        emit({
          type: 'tool_result',
          traceId: req.traceId,
          turnId: req.turnId,
          step,
          toolCallId: result.toolCall.id,
          toolName: result.toolCall.name,
          ok: result.envelope.ok,
          durationMs: result.durationMs,
          truncated: Boolean(result.envelope.ok && result.envelope.truncated),
          ...(result.metrics
            ? {
                rawTokens: result.metrics.rawTokens,
                emittedTokens: result.metrics.emittedTokens,
                savedTokens: result.metrics.savedTokens,
                ...(result.metrics.truncatedBy ? { truncatedBy: result.metrics.truncatedBy } : {}),
                ...(result.metrics.artifactId ? { artifactId: result.metrics.artifactId } : {}),
              }
            : {}),
          ...(result.replayed ? { replayed: true } : {}),
          ...(errorCode ? { errorCode } : {}),
          preview: contentText.replace(/\s+/g, ' ').slice(0, 140),
        });

        await safeRecordTrace(deps.traceSink, {
          kind: 'tool_call',
          traceId: req.traceId,
          turnId: req.turnId,
          userId: req.userId,
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          step,
          toolCallId: result.toolCall.id,
          toolName: result.toolCall.name,
          rawArguments: result.toolCall.rawArguments,
          ok: result.envelope.ok,
          durationMs: result.durationMs,
          truncated: Boolean(result.envelope.ok && result.envelope.truncated),
          ...(result.metrics
            ? {
                rawTokens: result.metrics.rawTokens,
                emittedTokens: result.metrics.emittedTokens,
                savedTokens: result.metrics.savedTokens,
                ...(result.metrics.truncatedBy ? { truncatedBy: result.metrics.truncatedBy } : {}),
                ...(result.metrics.artifactId ? { artifactId: result.metrics.artifactId } : {}),
              }
            : {}),
          ...(result.replayed ? { replayed: true } : {}),
          idempotency: result.idempotency,
          ...(result.retries > 0 ? { retries: result.retries } : {}),
          ...(errorCode ? { errorCode } : {}),
        });
      }

      if (todoAccess.consumeMutated()) {
        await appendWithCas({
          type: 'todo_state',
          turnId: req.turnId,
          timestamp: new Date().toISOString(),
          items: state.todos.map((t) => ({ ...t })),
          nextSeq: state.nextTodoSeq,
        });
      }

      if (shouldBreakLoop) {
        stoppedByCircuitBreaker = true;
        break;
      }
      await injectSteeringIfAny(step);
    }

    // 步骤 4：保留冻结 `tools` 前缀并传 toolChoice: 'none' 做收尾总结。
    let finalAnswer = stoppedByCircuitBreaker
      ? '连续 3 次相同工具调用失败，已停止工具循环。'
      : `已达到最大工具循环步数（${deps.maxStepsPerTurn}），未能生成最终回答。`;
    try {
      const synthContext = deps.contextEngine.build({
        state,
        currentTurnId: req.turnId,
        extraUserMessage: buildSynthesisPrompt(
          stoppedByCircuitBreaker ? 'circuit_breaker' : 'max_steps',
          deps.maxStepsPerTurn,
        ),
      });
      const synthStep = steps + 1;
      const synthResp = await deps.llmProvider.generate({
        messages: synthContext.messages,
        tools: deps.frozenTools,
        toolChoice: 'none',
        signal: req.signal,
        onDelta: req.onEvent
          ? (delta) => {
              emit({
                type: delta.type,
                traceId: req.traceId,
                turnId: req.turnId,
                step: synthStep,
                delta: delta.text,
              });
            }
          : undefined,
      });
      emit({
        type: 'llm_response',
        phase: 'wrap_up',
        traceId: req.traceId,
        turnId: req.turnId,
        step: synthStep,
        model: synthResp.model,
        latencyMs: synthResp.latencyMs,
        finishReason: synthResp.finishReason,
        staticPrefixHash: synthContext.staticPrefixHash,
        prefixHash: synthContext.prefixHash,
        toolCallCount: synthResp.toolCalls.length,
        ...(synthResp.usage ? { usage: synthResp.usage } : {}),
        ...(synthResp.cacheDegraded ? { cacheDegraded: synthResp.cacheDegraded } : {}),
      });
      if (synthResp.cacheDegraded) {
        emit({
          type: 'cache_degraded',
          traceId: req.traceId,
          turnId: req.turnId,
          step: synthStep,
          phase: 'wrap_up',
          code: synthResp.cacheDegraded.code,
          reason: synthResp.cacheDegraded.reason,
          firstOccurrence: synthResp.cacheDegraded.firstOccurrence,
        });
      }
      await safeRecordTrace(deps.traceSink, {
        kind: 'llm_call',
        phase: 'wrap_up',
        traceId: req.traceId,
        turnId: req.turnId,
        userId: req.userId,
        sessionId: req.sessionId,
        timestamp: new Date().toISOString(),
        step: synthStep,
        model: synthResp.model,
        latencyMs: synthResp.latencyMs,
        finishReason: synthResp.finishReason,
        estimatedPromptTokens: synthContext.estimatedPromptTokens,
        staticPrefixHash: synthContext.staticPrefixHash,
        prefixHash: synthContext.prefixHash,
        ...(synthResp.usage ? { usage: synthResp.usage } : {}),
        ...(synthResp.cacheDegraded ? { cacheDegraded: synthResp.cacheDegraded } : {}),
        toolCallCount: synthResp.toolCalls.length,
      });
      if (synthResp.content.trim().length > 0) {
        finalAnswer = synthResp.content.trim();
      }
    } catch (synthErr) {
      // 用户中止必须透传：不写入兜底回复。
      if (req.signal.aborted || (isAgentError(synthErr) && synthErr.code === 'ABORTED')) {
        throw isAgentError(synthErr)
          ? synthErr
          : new AgentError('ABORTED', 'Turn aborted during wrap-up.', { retryable: false, cause: synthErr });
      }
      // 收尾总结失败时保留确定性兜底文案。
    }

    const stopStatus: TurnExecutionResult['status'] = stoppedByCircuitBreaker
      ? 'circuit_breaker'
      : 'max_steps';
    const fallbackMsg: AssistantStoredMessage = {
      id: makeRuntimeId('msg'),
      turnId: req.turnId,
      role: 'assistant',
      content: finalAnswer,
      timestamp: new Date().toISOString(),
    };
    state.messages.push(fallbackMsg);
    await appendWithCas({ type: 'message', message: fallbackMsg });

    const totalDurationMs = Date.now() - turnStartMs;
    emit({
      type: 'turn_end',
      traceId: req.traceId,
      turnId: req.turnId,
      status: stopStatus,
      steps,
      totalDurationMs,
      finalAnswer,
    });
    await safeRecordTrace(deps.traceSink, {
      kind: 'turn_summary',
      traceId: req.traceId,
      turnId: req.turnId,
      userId: req.userId,
      sessionId: req.sessionId,
      timestamp: new Date().toISOString(),
      status: stopStatus,
      steps,
      totalDurationMs,
    });

    return {
      traceId: req.traceId,
      turnId: req.turnId,
      sessionId: req.sessionId,
      userId: req.userId,
      status: stopStatus,
      finalAnswer,
      steps,
      totalDurationMs,
      ...(compacted ? { compacted } : {}),
    };
  } catch (err) {
    const agentErr = isAgentError(err)
      ? err
      : new AgentError('LLM_ERROR', err instanceof Error ? err.message : String(err), { cause: err });

    const status = agentErr.code === 'ABORTED' ? 'aborted' : 'error';
    emit({
      type: 'error',
      traceId: req.traceId,
      turnId: req.turnId,
      code: agentErr.code,
      message: agentErr.message,
      retryable: agentErr.retryable,
    });
    await safeRecordTrace(deps.traceSink, {
      kind: 'error',
      traceId: req.traceId,
      turnId: req.turnId,
      userId: req.userId,
      sessionId: req.sessionId,
      timestamp: new Date().toISOString(),
      code: agentErr.code,
      message: agentErr.message,
      retryable: agentErr.retryable,
    });
    const totalDurationMs = Date.now() - turnStartMs;
    emit({
      type: 'turn_end',
      traceId: req.traceId,
      turnId: req.turnId,
      status,
      steps,
      totalDurationMs,
      finalAnswer: '',
    });
    throw agentErr;
  }
}
