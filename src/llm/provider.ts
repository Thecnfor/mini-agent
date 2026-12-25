import type { LLMMessage, ToolCallRequest } from '../types/messages.js';

export interface LLMToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type LLMStreamDelta =
  | { type: 'thinking_delta'; text: string }
  | { type: 'content_delta'; text: string };

export type LLMToolChoice = 'auto' | 'none' | 'required';

export interface LLMGenerateRequest {
  messages: LLMMessage[];
  tools: readonly LLMToolDefinition[];
  toolChoice?: LLMToolChoice;
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  onDelta?: (delta: LLMStreamDelta) => void;
}

export interface LLMUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
}

export interface LLMGenerateResponse {
  content: string;
  thinking?: string;
  toolCalls: ToolCallRequest[];
  finishReason: string;
  usage?: LLMUsage;
  model: string;
  latencyMs: number;
}

export interface LLMProvider {
  generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse>;
}
