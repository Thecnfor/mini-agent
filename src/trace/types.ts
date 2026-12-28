import type { LLMUsage } from '../llm/provider.js';

interface BaseSpan {
  traceId: string;
  turnId: string;
  userId: string;
  sessionId: string;
  timestamp: string;
}

export type TraceSpan =
  | (BaseSpan & {
      kind: 'llm_call';
      step: number;
      model: string;
      latencyMs: number;
      finishReason: string;
      estimatedPromptTokens: number;
      prefixHash?: string;
      usage?: LLMUsage;
      toolCallCount: number;
    })
  | (BaseSpan & {
      kind: 'thinking';
      step: number;
      text: string;
    })
  | (BaseSpan & {
      kind: 'tool_call';
      step: number;
      toolCallId: string;
      toolName: string;
      rawArguments: string;
      ok: boolean;
      durationMs: number;
      truncated: boolean;
      errorCode?: string;
      replayed?: boolean;
      idempotency?: 'natural' | 'keyed' | 'non_idempotent';
      retries?: number;
    })
  | (BaseSpan & {
      kind: 'compaction';
      strategy: 'mask_checkpoint' | 'llm' | 'rule_fallback';
      tokensBefore: number;
      tokensAfter: number;
      compactedMessages: number;
    })
  | (BaseSpan & {
      kind: 'turn_summary';
      status: 'completed' | 'max_steps' | 'circuit_breaker' | 'aborted' | 'error';
      steps: number;
      totalDurationMs: number;
    })
  | (BaseSpan & {
      kind: 'error';
      code: string;
      message: string;
      retryable: boolean;
    });
