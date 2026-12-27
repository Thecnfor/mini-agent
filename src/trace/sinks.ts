import type { TraceSpan } from './types.js';

export interface TraceSink {
  record(span: TraceSpan): Promise<void>;
}

export interface TraceQueryOptions {
  userId?: string;
  limit?: number;
}

export function normalizeTraceQueryOptions(
  options?: number | TraceQueryOptions,
): TraceQueryOptions {
  if (typeof options === 'number') {
    return { limit: options };
  }
  return options ?? {};
}

export interface TraceReader {
  getBySession(sessionId: string, options?: number | TraceQueryOptions): TraceSpan[];
}

export function isTraceReader(value: unknown): value is TraceReader {
  return Boolean(value && typeof value === 'object' && typeof (value as TraceReader).getBySession === 'function');
}

export interface InMemoryTraceSinkOptions {
  maxSpans?: number;
}

export class InMemoryTraceSink implements TraceSink, TraceReader {
  private readonly spans: TraceSpan[] = [];
  private readonly maxSpans: number;

  constructor(options: InMemoryTraceSinkOptions = {}) {
    this.maxSpans = Math.max(10, options.maxSpans ?? 1_000);
  }

  async record(span: TraceSpan): Promise<void> {
    this.spans.push(span);
    if (this.spans.length > this.maxSpans) {
      this.spans.splice(0, this.spans.length - this.maxSpans);
    }
  }

  getBySession(sessionId: string, options?: number | TraceQueryOptions): TraceSpan[] {
    const { userId, limit } = normalizeTraceQueryOptions(options);
    const filtered = this.spans.filter(
      (s) => s.sessionId === sessionId && (!userId || s.userId === userId),
    );
    if (limit !== undefined) {
      const safeLimit = Math.max(1, Math.floor(limit));
      return filtered.slice(-safeLimit);
    }
    return filtered;
  }

  getByTraceId(traceId: string): TraceSpan[] {
    return this.spans.filter((s) => s.traceId === traceId);
  }

  getAll(): TraceSpan[] {
    return [...this.spans];
  }

  clear(): void {
    this.spans.length = 0;
  }
}

export class ConsoleTraceSink implements TraceSink {
  async record(span: TraceSpan): Promise<void> {
    const prefix = `[trace ${span.traceId} | ${span.sessionId}]`;
    switch (span.kind) {
      case 'llm_call':
        process.stderr.write(
          `${prefix} llm step=${span.step} model=${span.model} latency=${span.latencyMs}ms tools=${span.toolCallCount} estTokens=${span.estimatedPromptTokens}${span.prefixHash ? ` prefix=${span.prefixHash}` : ''}\n`,
        );
        break;
      case 'tool_call':
        process.stderr.write(
          `${prefix} tool step=${span.step} name=${span.toolName} ok=${span.ok} latency=${span.durationMs}ms${span.replayed ? ' replayed=true' : ''}${span.retries ? ` retries=${span.retries}` : ''}${span.errorCode ? ` error=${span.errorCode}` : ''}\n`,
        );
        break;
      case 'compaction':
        process.stderr.write(
          `${prefix} compaction strategy=${span.strategy} ${span.tokensBefore}->${span.tokensAfter} tokens (${span.compactedMessages} msgs)\n`,
        );
        break;
      case 'turn_summary':
        process.stderr.write(
          `${prefix} turn_end status=${span.status} steps=${span.steps} total=${span.totalDurationMs}ms\n`,
        );
        break;
      case 'error':
        process.stderr.write(`${prefix} error code=${span.code} retryable=${span.retryable} msg=${span.message}\n`);
        break;
      case 'thinking':
        break;
    }
  }
}

export class CompositeTraceSink implements TraceSink, TraceReader {
  constructor(private readonly sinks: readonly TraceSink[]) {}

  async record(span: TraceSpan): Promise<void> {
    await Promise.all(
      this.sinks.map(async (sink) => {
        try {
          await sink.record(span);
        } catch {
          // Never allow a failing sink to block sibling sinks or user turns.
        }
      }),
    );
  }

  getBySession(sessionId: string, options?: number | TraceQueryOptions): TraceSpan[] {
    for (const sink of this.sinks) {
      if (isTraceReader(sink)) {
        return sink.getBySession(sessionId, options);
      }
    }
    return [];
  }
}
