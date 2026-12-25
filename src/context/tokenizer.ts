import { encode } from 'gpt-tokenizer';
import type { LLMToolDefinition } from '../llm/provider.js';
import type { LLMMessage } from '../types/messages.js';

export interface TokenEstimator {
  countText(text: string): number;
  countMessage(msg: LLMMessage): number;
  countMessages(messages: readonly LLMMessage[]): number;
  countTools(tools: readonly LLMToolDefinition[]): number;
}

const MESSAGE_OVERHEAD_TOKENS = 4;

export class GptTokenEstimator implements TokenEstimator {
  countText(text: string): number {
    if (!text) return 0;
    return encode(text).length;
  }

  countMessage(msg: LLMMessage): number {
    let tokens = MESSAGE_OVERHEAD_TOKENS;
    if (msg.role === 'assistant') {
      if (msg.content) tokens += this.countText(msg.content);
      if (msg.reasoningContent) tokens += this.countText(msg.reasoningContent);
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          tokens += this.countText(tc.name) + this.countText(tc.arguments) + 4;
        }
      }
      return tokens;
    }
    if (msg.role === 'tool') {
      tokens += this.countText(msg.name) + this.countText(msg.content);
      return tokens;
    }
    tokens += this.countText(msg.content);
    return tokens;
  }

  countMessages(messages: readonly LLMMessage[]): number {
    let total = 2; // Assistant reply priming overhead
    for (const msg of messages) {
      total += this.countMessage(msg);
    }
    return total;
  }

  countTools(tools: readonly LLMToolDefinition[]): number {
    if (tools.length === 0) return 0;
    return this.countText(JSON.stringify(tools));
  }
}
