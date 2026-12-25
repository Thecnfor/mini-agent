import type { MemorySnippet } from '../context/memory.js';

export interface ToolCallRequest {
  id: string;
  name: string;
  rawArguments: string;
  parsedArguments?: unknown;
  parseError?: string;
}

export interface SerializedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type ToolResultEnvelope =
  | {
      ok: true;
      data: unknown;
      text: string;
      truncated?: boolean;
      originalChars?: number;
      replayed?: boolean;
    }
  | {
      ok: false;
      errorCode: string;
      message: string;
      retryable: boolean;
      hint?: string;
      replayed?: boolean;
      text: string;
    };

export interface UserStoredMessage {
  id: string;
  turnId: string;
  role: 'user';
  content: string;
  memoryAttachments?: MemorySnippet[];
  timestamp: string;
}

export interface AssistantStoredMessage {
  id: string;
  turnId: string;
  role: 'assistant';
  content: string;
  thinking?: string;
  toolCalls?: SerializedToolCall[];
  timestamp: string;
}

export interface ToolStoredMessage {
  id: string;
  turnId: string;
  role: 'tool';
  toolCallId: string;
  toolName: string;
  content: string;
  ok: boolean;
  errorCode?: string;
  truncated?: boolean;
  replayed?: boolean;
  timestamp: string;
}

export type StoredMessage = UserStoredMessage | AssistantStoredMessage | ToolStoredMessage;

export type LLMMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      toolCalls?: SerializedToolCall[];
      reasoningContent?: string;
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface TodoItem {
  id: string;
  title: string;
  status: 'open' | 'done';
  createdAt: string;
  completedAt?: string;
}
