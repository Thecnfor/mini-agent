import { randomUUID } from 'node:crypto';
import type { ContextEngine } from '../context/engine.js';
import {
  extractMemorableNote,
  isMemoryStore,
  type MemoryProvider,
  type MemorySnippet,
  type MemorySource,
} from '../context/memory.js';
import type { LLMProvider, LLMToolDefinition } from '../llm/provider.js';
import { buildSynthesisPrompt } from '../prompts/catalog.js';
import type { CompactionRecord, SessionRecord, SessionState, SessionStore } from '../session/types.js';
import type { ToolExecutor } from '../tools/executor.js';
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
  status: 'completed' | 'max_steps' | 'aborted' | 'error';
  finalAnswer: string;
  steps: number;
  totalDurationMs: number;
  compacted?: CompactionRecord;
}

async function safeRecordTrace(sink: TraceSink, span: TraceSpan): Promise<void> {
  try {
    await sink.record(span);
  } catch {
    // Never allow observability errors to break user turns.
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

  const maybeRemember = async (content: string, source: MemorySource): Promise<void> => {
    if (!isMemoryStore(deps.memoryProvider)) return;
    try {
      await deps.memoryProvider.remember(req.userId, content, source, req.sessionId);
    } catch {
      // Never allow memory persistence errors to break user turns.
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
    // Step 1: Cold-start memory recall ONLY on Turn 1; persisted on the user message
    // so Turn 2+ prefixes stay byte-identical (later facts are pulled via the `memory` tool).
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

    // Optional auto-capture of explicit preference/fact statements
    const extractedNote = extractMemorableNote(req.input);
    if (extractedNote) {
      await maybeRemember(extractedNote.content, extractedNote.source);
    }

    // 2-phase checkpoint compaction (Phase A zero-LLM mask -> Phase B structured XML summary)
    const compactResult = await deps.contextEngine.compact({
      state,
      llmProvider: deps.llmProvider,
      signal: req.signal,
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
        summary: `Masked ${cp.maskedMessageIds.length} verbose tool output(s) without LLM summarization.`,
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
        prefixHash: built.prefixHash,
      });

      // Step 2: LLM decides direct answer vs tool calls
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
        prefixHash: built.prefixHash,
        ...(llmResponse.usage ? { usage: llmResponse.usage } : {}),
        toolCallCount: llmResponse.toolCalls.length,
      });

      // Direct final reply (no tool calls)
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

      // Step 3: persist assistant tool_calls and execute tools via barrier-chunked ToolExecutor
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
      };

      let executed;
      try {
        executed = await deps.toolExecutor.executeBatch(llmResponse.toolCalls, toolCtx);
      } catch (batchErr) {
        // Persist balanced synthetic ABORTED replies so logs never hold dangling tool_calls.
        for (const tc of llmResponse.toolCalls) {
          const abortedToolMsg: ToolStoredMessage = {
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
          };
          state.messages.push(abortedToolMsg);
          await appendWithCas({ type: 'message', message: abortedToolMsg });
        }
        throw batchErr;
      }

      let shouldBreakLoop = false;
      for (const result of executed) {
        let contentText = result.envelope.text;
        let errorCode: string | undefined;

        if (!result.envelope.ok) {
          errorCode = result.envelope.errorCode;
          const decision = breaker.recordFailure(
            result.toolCall.name,
            result.toolCall.rawArguments,
            errorCode,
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
          timestamp: new Date().toISOString(),
        };
        state.messages.push(toolMsg);
        await appendWithCas({ type: 'message', message: toolMsg });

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

    // Step 4: synthesis pass preserving frozen `tools` prefix via toolChoice: 'none'.
    let finalAnswer = stoppedByCircuitBreaker
      ? 'Stopped tool loop after 3 consecutive identical failing calls.'
      : `Reached maximum tool loop steps (${deps.maxStepsPerTurn}) without a final answer.`;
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
      if (synthResp.content.trim().length > 0) {
        finalAnswer = synthResp.content.trim();
      }
    } catch {
      // Keep deterministic fallback message when synthesis fails.
    }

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
      status: 'max_steps',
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
      status: 'max_steps',
      steps,
      totalDurationMs,
    });

    return {
      traceId: req.traceId,
      turnId: req.turnId,
      sessionId: req.sessionId,
      userId: req.userId,
      status: 'max_steps',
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
