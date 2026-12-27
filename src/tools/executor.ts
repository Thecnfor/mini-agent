import { createHash } from 'node:crypto';
import pRetry from 'p-retry';
import pTimeout, { TimeoutError } from 'p-timeout';
import { wrapUntrustedToolOutput } from '../prompts/catalog.js';
import { AgentError } from '../types/errors.js';
import type { ToolCallRequest, ToolResultEnvelope } from '../types/messages.js';
import {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  DEFAULT_TOOL_MAX_AUTO_RETRIES,
  DEFAULT_TOOL_MAX_OUTPUT_CHARS,
  DEFAULT_TOOL_TIMEOUT_MS,
} from './constants.js';
import { isToolError } from './errors.js';
import { InMemoryIdempotencyStore, type IdempotencyStore } from './idempotency.js';
import type { ToolRegistry } from './registry.js';
import type {
  ToolCallClassification,
  ToolContext,
  ToolDefinition,
  ToolExecutionOutput,
  ToolIdempotency,
} from './types.js';

export interface ExecutedToolCall {
  toolCall: ToolCallRequest;
  envelope: ToolResultEnvelope;
  durationMs: number;
  idempotency: ToolIdempotency;
  retries: number;
  replayed?: boolean;
}

export interface ToolExecutorOptions {
  idempotencyStore?: IdempotencyStore;
  idempotencyTtlMs?: number;
  retryBaseDelayMs?: number;
}

function formatErrorEnvelope(
  errorCode: string,
  message: string,
  retryable: boolean,
  hint?: string,
  replayed?: boolean,
): ToolResultEnvelope {
  const payload = {
    ok: false,
    errorCode,
    message,
    retryable,
    ...(hint ? { hint } : {}),
  };
  return {
    ok: false,
    errorCode,
    message,
    retryable,
    ...(hint ? { hint } : {}),
    ...(replayed ? { replayed: true } : {}),
    text: JSON.stringify(payload),
  };
}

/**
 * Head+tail smart truncation keeping ~75% head and ~20% tail so headers and
 * final summaries/snapshots survive without blowing up the context window.
 */
function truncateText(text: string, maxChars: number): { text: string; truncated: boolean; originalChars: number } {
  const originalChars = text.length;
  if (originalChars <= maxChars) {
    return { text, truncated: false, originalChars };
  }
  const headChars = Math.max(80, Math.floor(maxChars * 0.75));
  const tailChars = Math.max(40, Math.floor(maxChars * 0.2));
  const omitted = Math.max(0, originalChars - headChars - tailChars);
  const head = text.slice(0, headChars);
  const tail = text.slice(originalChars - tailChars);
  return {
    text: `${head}\n...[truncated ${omitted} chars of ${originalChars}; narrow your query or line range if more detail is needed]...\n${tail}`,
    truncated: true,
    originalChars,
  };
}

function computeIdempotencyKey(
  ctx: Pick<ToolContext, 'userId' | 'sessionId' | 'turnId'>,
  toolCall: ToolCallRequest,
  classification: ToolCallClassification,
): string {
  const scope = classification.semanticKey
    ? `${ctx.userId}|${ctx.sessionId}|${toolCall.name}|${classification.semanticKey}`
    : `${ctx.userId}|${ctx.sessionId}|${ctx.turnId}|${toolCall.id}`;
  return `idem_${createHash('sha256').update(scope, 'utf8').digest('hex').slice(0, 24)}`;
}

async function executeWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  parentSignal: AbortSignal,
  timeoutMs: number,
): Promise<T> {
  if (parentSignal.aborted) {
    throw new AgentError('ABORTED', 'Tool execution aborted before start.');
  }
  const combinedSignal = AbortSignal.any([parentSignal, AbortSignal.timeout(timeoutMs)]);
  try {
    return await pTimeout(work(combinedSignal), {
      milliseconds: timeoutMs,
      signal: parentSignal,
    });
  } catch (err) {
    if (parentSignal.aborted) {
      throw new AgentError('ABORTED', 'Tool execution aborted.', { retryable: false, cause: err });
    }
    if (err instanceof TimeoutError) {
      throw new AgentError('TOOL_TIMEOUT', `Tool timed out after ${timeoutMs}ms.`, {
        retryable: true,
        cause: err,
      });
    }
    throw err;
  }
}

interface PreparedCall {
  index: number;
  toolCall: ToolCallRequest;
  tool?: ToolDefinition;
  parsedInput?: unknown;
  classification: ToolCallClassification;
  immediateError?: ExecutedToolCall;
}

export class ToolExecutor {
  private readonly idempotencyStore: IdempotencyStore;
  private readonly idempotencyTtlMs: number;
  private readonly retryBaseDelayMs: number;

  constructor(
    private readonly registry: ToolRegistry,
    options: ToolExecutorOptions = {},
  ) {
    this.idempotencyStore = options.idempotencyStore ?? new InMemoryIdempotencyStore();
    this.idempotencyTtlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 150;
  }

  /**
   * Barrier-chunked causal-order batch scheduling:
   * consecutive read calls execute concurrently; write calls (and validation errors)
   * execute serially as causal barriers so `[todo.add, todo.list]` always sees the write.
   * Returned results strictly match the original toolCalls index order.
   */
  async executeBatch(
    toolCalls: readonly ToolCallRequest[],
    ctx: Omit<ToolContext, 'toolCallId' | 'idempotencyKey'>,
  ): Promise<ExecutedToolCall[]> {
    const results = new Array<ExecutedToolCall>(toolCalls.length);
    const prepared: PreparedCall[] = toolCalls.map((toolCall, index) => this.prepareCall(toolCall, index));

    let pendingReads: PreparedCall[] = [];
    const flushReads = async () => {
      if (pendingReads.length === 0) return;
      const chunk = pendingReads;
      pendingReads = [];
      await Promise.all(
        chunk.map(async (item) => {
          results[item.index] = await this.invokePrepared(item, ctx);
        }),
      );
    };

    for (const item of prepared) {
      if (item.immediateError) {
        await flushReads();
        results[item.index] = item.immediateError;
        continue;
      }
      if (item.classification.sideEffect === 'read') {
        pendingReads.push(item);
      } else {
        await flushReads();
        results[item.index] = await this.invokePrepared(item, ctx);
      }
    }

    await flushReads();
    return results;
  }

  private prepareCall(toolCall: ToolCallRequest, index: number): PreparedCall {
    const start = Date.now();
    const tool = this.registry.get(toolCall.name);

    if (!tool) {
      const available = this.registry.listNames().join(', ');
      return {
        index,
        toolCall,
        classification: { sideEffect: 'write', idempotency: 'non_idempotent' },
        immediateError: {
          toolCall,
          durationMs: Date.now() - start,
          idempotency: 'non_idempotent',
          retries: 0,
          envelope: formatErrorEnvelope(
            'UNKNOWN_TOOL',
            `Tool "${toolCall.name}" is not registered.`,
            true,
            `Available tools: ${available}`,
          ),
        },
      };
    }

    if (toolCall.parseError) {
      return {
        index,
        toolCall,
        tool,
        classification: { sideEffect: tool.sideEffect, idempotency: tool.idempotency },
        immediateError: {
          toolCall,
          durationMs: Date.now() - start,
          idempotency: tool.idempotency,
          retries: 0,
          envelope: formatErrorEnvelope(
            'INVALID_JSON_ARGUMENTS',
            toolCall.parseError,
            true,
            'Return valid JSON matching the tool parameter schema.',
          ),
        },
      };
    }

    const parsed = tool.inputSchema.safeParse(toolCall.parsedArguments);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      return {
        index,
        toolCall,
        tool,
        classification: { sideEffect: tool.sideEffect, idempotency: tool.idempotency },
        immediateError: {
          toolCall,
          durationMs: Date.now() - start,
          idempotency: tool.idempotency,
          retries: 0,
          envelope: formatErrorEnvelope(
            'INVALID_ARGUMENTS',
            `Argument validation failed for "${tool.name}".`,
            true,
            issues,
          ),
        },
      };
    }

    const classification = tool.classifyCall
      ? tool.classifyCall(parsed.data)
      : { sideEffect: tool.sideEffect, idempotency: tool.idempotency };

    return {
      index,
      toolCall,
      tool,
      parsedInput: parsed.data,
      classification,
    };
  }

  private formatSuccessOutput(
    tool: ToolDefinition,
    output: ToolExecutionOutput,
    maxOutputChars: number,
    replayed = false,
  ): ToolResultEnvelope {
    const truncated = truncateText(output.text, maxOutputChars);
    const finalText = tool.untrustedOutput
      ? wrapUntrustedToolOutput(tool.name, truncated.text)
      : truncated.text;
    return {
      ok: true,
      data: output.data,
      text: finalText,
      ...(truncated.truncated ? { truncated: true, originalChars: truncated.originalChars } : {}),
      ...(replayed ? { replayed: true } : {}),
    };
  }

  private async invokePrepared(
    item: PreparedCall,
    ctx: Omit<ToolContext, 'toolCallId' | 'idempotencyKey'>,
  ): Promise<ExecutedToolCall> {
    const start = Date.now();
    const tool = item.tool!;
    const { toolCall, classification } = item;
    const timeoutMs = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const maxOutputChars = tool.maxOutputChars ?? DEFAULT_TOOL_MAX_OUTPUT_CHARS;
    const maxRetries =
      classification.idempotency === 'non_idempotent'
        ? 0
        : Math.max(0, tool.maxAutoRetries ?? DEFAULT_TOOL_MAX_AUTO_RETRIES);
    const idempotencyKey = computeIdempotencyKey(ctx, toolCall, classification);

    const callCtx: ToolContext = {
      ...ctx,
      toolCallId: toolCall.id,
      idempotencyKey,
    };

    // Q4 keyed idempotency guard: replay completed output or block concurrent duplicate execution.
    const isKeyed = classification.idempotency === 'keyed' && Boolean(classification.semanticKey);
    if (isKeyed) {
      const claim = await this.idempotencyStore.claim(idempotencyKey, this.idempotencyTtlMs);
      if (claim.state === 'completed' && claim.record.output) {
        return {
          toolCall,
          durationMs: Date.now() - start,
          idempotency: classification.idempotency,
          retries: 0,
          replayed: true,
          envelope: this.formatSuccessOutput(tool, claim.record.output, maxOutputChars, true),
        };
      }
      if (claim.state === 'in_progress') {
        return {
          toolCall,
          durationMs: Date.now() - start,
          idempotency: classification.idempotency,
          retries: 0,
          envelope: formatErrorEnvelope(
            'AMBIGUOUS_OUTCOME',
            `A matching keyed "${tool.name}" operation is already in progress.`,
            false,
            'Inspect current state before attempting this write again.',
          ),
        };
      }
    }

    const isKeyedWrite =
      classification.sideEffect === 'write' && classification.idempotency === 'keyed';

    const isRetryableError = (err: unknown): boolean => {
      if (classification.idempotency === 'non_idempotent') return false;
      if (err instanceof AgentError && err.code === 'TOOL_TIMEOUT') return !isKeyedWrite;
      return isToolError(err) && err.code === 'UPSTREAM_TRANSIENT' && err.retryable;
    };

    let retries = 0;

    try {
      const output = await pRetry(
        () =>
          executeWithTimeout(
            (signal) => tool.execute(item.parsedInput, { ...callCtx, signal }),
            ctx.signal,
            timeoutMs,
          ),
        {
          retries: maxRetries,
          minTimeout: this.retryBaseDelayMs,
          maxTimeout: Math.max(this.retryBaseDelayMs * 4, 250),
          randomize: true,
          signal: ctx.signal,
          shouldRetry: ({ error }) => isRetryableError(error),
          onFailedAttempt: ({ error, retriesLeft }) => {
            if (retriesLeft > 0 && isRetryableError(error)) {
              retries += 1;
            }
          },
        },
      );

      if (isKeyed) {
        await this.idempotencyStore.complete(idempotencyKey, output, this.idempotencyTtlMs);
      }

      return {
        toolCall,
        durationMs: Date.now() - start,
        idempotency: classification.idempotency,
        retries,
        envelope: this.formatSuccessOutput(tool, output, maxOutputChars),
      };
    } catch (err) {
      if (ctx.signal.aborted || (err instanceof AgentError && err.code === 'ABORTED')) {
        if (isKeyed) {
          await this.idempotencyStore.release(idempotencyKey);
        }
        throw err instanceof AgentError && err.code === 'ABORTED'
          ? err
          : new AgentError('ABORTED', 'Tool execution aborted.', { retryable: false, cause: err });
      }

      if (err instanceof AgentError && err.code === 'TOOL_TIMEOUT') {
        if (classification.idempotency === 'non_idempotent') {
          return {
            toolCall,
            durationMs: Date.now() - start,
            idempotency: classification.idempotency,
            retries,
            envelope: formatErrorEnvelope(
              'AMBIGUOUS_OUTCOME',
              `Non-idempotent tool "${tool.name}" timed out (${timeoutMs}ms); outcome is uncertain.`,
              false,
              'Do NOT blindly retry this write. Inspect current state first to avoid duplicate side effects.',
            ),
          };
        }
        if (isKeyedWrite) {
          return {
            toolCall,
            durationMs: Date.now() - start,
            idempotency: classification.idempotency,
            retries,
            envelope: formatErrorEnvelope(
              'AMBIGUOUS_OUTCOME',
              `Keyed write tool "${tool.name}" timed out (${timeoutMs}ms); outcome is uncertain and key remains locked.`,
              false,
              'Do NOT retry with a new idempotencyKey. Inspect current state first before attempting any compensating action.',
            ),
          };
        }
        return {
          toolCall,
          durationMs: Date.now() - start,
          idempotency: classification.idempotency,
          retries,
          envelope: formatErrorEnvelope(
            'TOOL_TIMEOUT',
            err.message,
            true,
            'Retry with a narrower query or report the timeout to the user.',
          ),
        };
      }

      if (isToolError(err)) {
        if (isKeyed && !err.ambiguous) {
          await this.idempotencyStore.release(idempotencyKey);
        }
        return {
          toolCall,
          durationMs: Date.now() - start,
          idempotency: classification.idempotency,
          retries,
          envelope: formatErrorEnvelope(err.code, err.message, err.retryable, err.hint),
        };
      }

      if (isKeyed) {
        await this.idempotencyStore.release(idempotencyKey);
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        toolCall,
        durationMs: Date.now() - start,
        idempotency: classification.idempotency,
        retries,
        envelope: formatErrorEnvelope(
          'TOOL_EXECUTION_ERROR',
          `Tool "${tool.name}" failed: ${message}`,
          false,
          'Do not repeat the exact same call unless inputs change.',
        ),
      };
    }
  }
}
