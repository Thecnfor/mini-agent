import { createHash } from 'node:crypto';
import pRetry from 'p-retry';
import pTimeout, { TimeoutError } from 'p-timeout';
import { encode } from 'gpt-tokenizer';
import { countLines, utf8ByteLength } from 'truncate-budget';
import { wrapUntrustedToolOutput } from '../prompts/catalog.js';
import { AgentError } from '../types/errors.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ToolCallRequest, ToolResultEnvelope } from '../types/messages.js';
import {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  DEFAULT_TOOL_MAX_AUTO_RETRIES,
  DEFAULT_TOOL_TIMEOUT_MS,
} from './constants.js';
import type { ToolArtifactStore, StoredToolArtifact } from './artifact-store.js';
import { isToolError } from './errors.js';
import { InMemoryIdempotencyStore, type IdempotencyStore } from './idempotency.js';
import type { ToolRegistry } from './registry.js';
import { computeToolOutputBudget, fitToolOutput, type ToolOutputBudget } from './output-policy.js';
import {
  textContent,
  toStructuredContent,
  withToolMeta,
  type ToolResultMeta,
  type ToolResultMetrics,
} from './protocol.js';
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
  metrics?: ToolResultMetrics;
}

export interface ToolExecutorOptions {
  idempotencyStore?: IdempotencyStore;
  idempotencyTtlMs?: number;
  retryBaseDelayMs?: number;
  contextBudgetTokens?: number;
  getContextBudgetTokens?: () => number;
  artifactStore?: ToolArtifactStore;
}

function emptyMeta(): ToolResultMeta {
  return {
    truncated: false,
    originalBytes: 0,
    keptBytes: 0,
    originalLines: 0,
    keptLines: 0,
    omittedBytes: 0,
    omittedLines: 0,
  };
}

function formatErrorEnvelope(
  errorCode: string,
  message: string,
  retryable: boolean,
  hint?: string,
  replayed?: boolean,
): ToolResultEnvelope {
  const payload = {
    errorCode,
    message,
    retryable,
    ...(hint ? { hint } : {}),
  };
  const text = `ERROR[${errorCode}] ${message}${retryable ? ' | retryable' : ''}${hint ? ` | hint: ${hint}` : ''}`;
  const meta: ToolResultMeta = {
    ...emptyMeta(),
    originalBytes: utf8ByteLength(text),
    keptBytes: utf8ByteLength(text),
    originalLines: countLines(text),
    keptLines: countLines(text),
    ...(replayed ? { replayed: true } : {}),
  };
  const result: CallToolResult = {
    content: textContent(text),
    structuredContent: payload,
    isError: true,
  };
  return {
    ...withToolMeta(result, meta),
    ok: false,
    text,
    data: payload,
    errorCode,
    message,
    retryable,
    ...(hint ? { hint } : {}),
    ...(replayed ? { replayed: true } : {}),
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
  private readonly contextBudgetTokens: number;
  private readonly getContextBudgetTokensFn?: () => number;
  private readonly artifactStore?: ToolArtifactStore;

  constructor(
    private readonly registry: ToolRegistry,
    options: ToolExecutorOptions = {},
  ) {
    this.idempotencyStore = options.idempotencyStore ?? new InMemoryIdempotencyStore();
    this.idempotencyTtlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 150;
    this.contextBudgetTokens = options.contextBudgetTokens ?? 256_000;
    this.getContextBudgetTokensFn = options.getContextBudgetTokens;
    this.artifactStore = options.artifactStore;
  }

  /**
   * 屏障分段因果调度：
   * 连续 read 调用并发执行；write 调用（及校验失败）作为因果屏障串行执行，
   * 确保 `[todo.add, todo.list]` 必定看到写入结果。
   * 返回结果严格保持原始 toolCalls 下标顺序。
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
          results[item.index] = await this.invokePrepared(item, ctx, toolCalls.length);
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
        results[item.index] = await this.invokePrepared(item, ctx, toolCalls.length);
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
            `Fix these fields and retry: ${issues}`,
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

  private getContextBudgetTokens(): number {
    return this.getContextBudgetTokensFn?.() ?? this.contextBudgetTokens;
  }

  private async formatSuccessOutput(
    tool: ToolDefinition,
    output: ToolExecutionOutput,
    batchSize: number,
    replayed = false,
    userId?: string,
  ): Promise<{ envelope: ToolResultEnvelope; metrics: ToolResultMetrics }> {
    const rawText = output.text;
    const wrapperOverhead = tool.untrustedOutput ? wrapUntrustedToolOutput(tool.name, '').length : 0;
    const budget = computeToolOutputBudget({
      contextBudgetTokens: this.getContextBudgetTokens(),
      ...(tool.maxOutputChars !== undefined ? { explicitMaxChars: tool.maxOutputChars } : {}),
      batchSize,
    });
    // 不可信包裹的标签开销也落在输出预算之内（ASCII 字节数 === 字符数）。
    const textBudget: ToolOutputBudget = {
      ...budget,
      maxBytes: Math.max(1, budget.maxBytes - wrapperOverhead),
    };

    const rawTokens = encode(rawText).length;
    const rawBytes = utf8ByteLength(rawText);
    const rawLines = countLines(rawText);
    const wouldTruncate =
      rawBytes > textBudget.maxBytes ||
      (Number.isFinite(textBudget.maxLines) && rawLines > textBudget.maxLines);

    let artifact: StoredToolArtifact | undefined;
    if (wouldTruncate && this.artifactStore) {
      try {
        artifact = await this.artifactStore.store(rawText, userId ? { userId } : {});
      } catch {
        // Spill failure degrades to bounded inline output; never fail the tool call.
        artifact = undefined;
      }
    }

    const marker = (info: { omittedBytes: number; omittedLines: number; originalBytes: number; originalLines: number }): string => {
      const base = `\n...[truncated ${info.omittedBytes} bytes / ${info.omittedLines} lines of ${info.originalBytes} bytes / ${info.originalLines} lines`;
      return artifact
        ? `${base}; full output: ${artifact.uri} (id="${artifact.id}")]...\n`
        : `${base}; narrow your query or line range if more detail is needed]...\n`;
    };
    const compactMarker = artifact
      ? ` …[truncated; full output: ${artifact.uri}]… `
      : ' …[truncated]… ';

    const fit = fitToolOutput(rawText, textBudget, marker, compactMarker);
    const truncated = fit.truncResult.truncated;
    const finalText = tool.untrustedOutput
      ? wrapUntrustedToolOutput(tool.name, fit.text)
      : fit.text;

    const meta: ToolResultMeta = {
      truncated,
      ...(fit.truncatedBy ? { truncatedBy: fit.truncatedBy } : {}),
      originalBytes: fit.truncResult.originalBytes,
      keptBytes: fit.truncResult.keptBytes + (tool.untrustedOutput ? wrapperOverhead : 0),
      originalLines: fit.truncResult.originalLines,
      keptLines: fit.truncResult.keptLines,
      omittedBytes: fit.truncResult.omittedBytes,
      omittedLines: fit.truncResult.omittedLines,
      originalChars: rawText.length,
      ...(artifact
        ? {
            artifact: {
              id: artifact.id,
              uri: artifact.uri,
              bytes: artifact.bytes,
              lines: artifact.lines,
              ...(artifact.elidedBytes ? { elidedBytes: artifact.elidedBytes } : {}),
            },
          }
        : {}),
      ...(replayed ? { replayed: true } : {}),
    };

    const structuredContent = toStructuredContent(output.data);
    const result: CallToolResult = {
      content: textContent(finalText),
      ...(structuredContent ? { structuredContent } : {}),
      isError: false,
    };
    const envelope: ToolResultEnvelope = {
      ...withToolMeta(result, meta),
      ok: true,
      text: finalText,
      data: output.data,
      ...(truncated ? { truncated: true, originalChars: rawText.length } : {}),
      ...(replayed ? { replayed: true } : {}),
    };
    const emittedTokens = encode(finalText).length;
    return {
      envelope,
      metrics: {
        rawTokens,
        emittedTokens,
        savedTokens: Math.max(0, rawTokens - emittedTokens),
        rawBytes,
        keptBytes: fit.truncResult.keptBytes,
        ...(fit.truncatedBy ? { truncatedBy: fit.truncatedBy } : {}),
        ...(artifact ? { artifactId: artifact.id } : {}),
      },
    };
  }

  private async invokePrepared(
    item: PreparedCall,
    ctx: Omit<ToolContext, 'toolCallId' | 'idempotencyKey'>,
    batchSize: number,
  ): Promise<ExecutedToolCall> {
    const start = Date.now();
    const tool = item.tool!;
    const { toolCall, classification } = item;
    const timeoutMs = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const maxRetries =
      classification.idempotency === 'non_idempotent'
        ? 0
        : Math.max(0, tool.maxAutoRetries ?? DEFAULT_TOOL_MAX_AUTO_RETRIES);
    const idempotencyKey = computeIdempotencyKey(ctx, toolCall, classification);

    const callCtx: ToolContext = {
      ...ctx,
      toolCallId: toolCall.id,
      idempotencyKey,
      ...(!ctx.artifactStore && this.artifactStore ? { artifactStore: this.artifactStore } : {}),
      availableTools: this.registry.listNames().filter((name) => name !== tool.name),
      invokeTool: async (name, args, signal) => {
        if (this.registry.get(name) === undefined) {
          return formatErrorEnvelope('UNKNOWN_TOOL', `Tool "${name}" is not registered.`, true);
        }
        const childCall: ToolCallRequest = {
          id: `${toolCall.id}:nested_${Math.random().toString(36).slice(2, 8)}`,
          name,
          rawArguments: JSON.stringify(args ?? {}),
          parsedArguments: args ?? {},
        };
        const nested = await this.executeBatch([childCall], {
          ...ctx,
          signal: signal ?? callCtx.signal,
        });
        return nested[0]!.envelope;
      },
    };

    // keyed 幂等守卫：回放已完成输出，或阻止并发的重复执行。
    const isKeyed = classification.idempotency === 'keyed' && Boolean(classification.semanticKey);
    if (isKeyed) {
      // 调用前已中止：不抢锁，直接中止（工具体尚未执行，不存在歧义）。
      if (ctx.signal.aborted) {
        throw new AgentError('ABORTED', 'Tool execution aborted.', { retryable: false });
      }
      const claim = await this.idempotencyStore.claim(idempotencyKey, this.idempotencyTtlMs);
      if (claim.state === 'completed' && claim.record.output) {
        return {
          toolCall,
          durationMs: Date.now() - start,
          idempotency: classification.idempotency,
          retries: 0,
          replayed: true,
          ...(await this.formatSuccessOutput(tool, claim.record.output, batchSize, true, ctx.userId)),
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
        try {
          await this.idempotencyStore.complete(idempotencyKey, output, this.idempotencyTtlMs);
        } catch (completeErr) {
          // 工具体已执行成功但结果未能落库：keyed 写的真实结果已不可知地生效，
          // 必须保留 in_progress 锁，禁止同键重试造成重复写入；keyed 读则释放键。
          const reason = completeErr instanceof Error ? completeErr.message : String(completeErr);
          if (!isKeyedWrite) {
            await this.idempotencyStore.release(idempotencyKey).catch(() => {});
            return {
              toolCall,
              durationMs: Date.now() - start,
              idempotency: classification.idempotency,
              retries,
              envelope: formatErrorEnvelope(
                'TOOL_EXECUTION_ERROR',
                `Tool "${tool.name}" ran but its result could not be recorded: ${reason}`,
                true,
                'This read can be retried safely.',
              ),
            };
          }
          return {
            toolCall,
            durationMs: Date.now() - start,
            idempotency: classification.idempotency,
            retries,
            envelope: formatErrorEnvelope(
              'AMBIGUOUS_OUTCOME',
              `Keyed write tool "${tool.name}" executed but its outcome could not be recorded (${reason}); key remains locked.`,
              false,
              'Do NOT retry with a new idempotencyKey. Inspect current state first before attempting any compensating action.',
            ),
          };
        }
      }

      return {
        toolCall,
        durationMs: Date.now() - start,
        idempotency: classification.idempotency,
        retries,
        ...(await this.formatSuccessOutput(tool, output, batchSize, false, ctx.userId)),
      };
    } catch (err) {
      if (ctx.signal.aborted || (err instanceof AgentError && err.code === 'ABORTED')) {
        // keyed 写可能已发出外部请求但未拿到响应：保留 in_progress 锁，后续同键调用判为 AMBIGUOUS_OUTCOME。
        // keyed 读无副作用，可安全释放。
        if (isKeyed && !isKeyedWrite) {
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
        // keyed 但只读（sideEffect === 'read'）：超时不构成歧义，释放幂等键后可安全重试。
        // 否则键会在 TTL 内停留在 in_progress，后续同键调用全部被判 AMBIGUOUS_OUTCOME。
        if (isKeyed && !isKeyedWrite) {
          await this.idempotencyStore.release(idempotencyKey);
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
