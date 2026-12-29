import type { MemorySnippet } from '../context/memory.js';
import type { LLMCacheDegradation, LLMCallPhase, LLMUsage } from '../llm/provider.js';

export type AgentEvent =
  | {
      type: 'turn_start';
      traceId: string;
      turnId: string;
      sessionId: string;
      userId: string;
      input: string;
    }
  | {
      type: 'memory_recalled';
      traceId: string;
      turnId: string;
      count: number;
      injectedChars: number;
      snippets: MemorySnippet[];
    }
  | {
      type: 'steering_injected';
      traceId: string;
      turnId: string;
      step: number;
      messages: string[];
    }
  | {
      type: 'compaction';
      traceId: string;
      turnId: string;
      strategy: 'mask_checkpoint' | 'llm' | 'rule_fallback';
      tokensBefore: number;
      tokensAfter: number;
      compactedMessages: number;
      preservedTodos: number;
      summary: string;
    }
  | {
      type: 'llm_request';
      traceId: string;
      turnId: string;
      step: number;
      messageCount: number;
      estimatedPromptTokens: number;
      staticPrefixHash?: string;
      prefixHash?: string;
    }
  | {
      type: 'llm_response';
      phase?: LLMCallPhase;
      traceId: string;
      turnId: string;
      step: number;
      model: string;
      latencyMs: number;
      finishReason: string;
      staticPrefixHash?: string;
      prefixHash?: string;
      toolCallCount: number;
      usage?: LLMUsage;
      cacheDegraded?: LLMCacheDegradation;
    }
  | {
      type: 'cache_degraded';
      traceId: string;
      turnId: string;
      step: number;
      phase: LLMCallPhase;
      code: LLMCacheDegradation['code'];
      reason: string;
      firstOccurrence: boolean;
    }
  | {
      type: 'thinking_delta';
      traceId: string;
      turnId: string;
      step: number;
      delta: string;
    }
  | {
      type: 'content_delta';
      traceId: string;
      turnId: string;
      step: number;
      delta: string;
    }
  | {
      type: 'thinking';
      traceId: string;
      turnId: string;
      step: number;
      text: string;
    }
  | {
      type: 'tool_call';
      traceId: string;
      turnId: string;
      step: number;
      toolCallId: string;
      toolName: string;
      rawArguments: string;
    }
  | {
      type: 'tool_result';
      traceId: string;
      turnId: string;
      step: number;
      toolCallId: string;
      toolName: string;
      ok: boolean;
      durationMs: number;
      truncated: boolean;
      rawTokens?: number;
      emittedTokens?: number;
      savedTokens?: number;
      truncatedBy?: 'bytes' | 'lines' | 'tokens';
      artifactId?: string;
      replayed?: boolean;
      errorCode?: string;
      preview: string;
    }
  | {
      type: 'assistant_message';
      traceId: string;
      turnId: string;
      step: number;
      content: string;
      usage?: LLMUsage;
    }
  | {
      type: 'turn_end';
      traceId: string;
      turnId: string;
      status: 'completed' | 'max_steps' | 'circuit_breaker' | 'aborted' | 'error';
      steps: number;
      totalDurationMs: number;
      finalAnswer: string;
    }
  | {
      type: 'error';
      traceId: string;
      turnId: string;
      code: string;
      message: string;
      retryable: boolean;
    };
