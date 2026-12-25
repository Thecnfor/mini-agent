import type { z } from 'zod';
import type { TodoItem } from '../types/messages.js';

export type ToolSideEffect = 'read' | 'write';

export type ToolIdempotency = 'natural' | 'keyed' | 'non_idempotent';

export interface ToolCallClassification {
  sideEffect: ToolSideEffect;
  idempotency: ToolIdempotency;
  /** Optional business/semantic key used to compute a stable idempotency scope key. */
  semanticKey?: string;
}

export interface SessionTodoAccess {
  list(): TodoItem[];
  add(title: string): { item: TodoItem; snapshot: TodoItem[] };
  complete(id: string): { item?: TodoItem; snapshot: TodoItem[] };
  remove(id: string): { removed: boolean; snapshot: TodoItem[] };
  toggle?(id: string): { item?: TodoItem; snapshot: TodoItem[] };
}

export interface ToolContext {
  userId: string;
  sessionId: string;
  turnId: string;
  traceId: string;
  toolCallId: string;
  idempotencyKey: string;
  signal: AbortSignal;
  getResource?<T>(key: string): T | undefined;
  /** @deprecated Prefer getResource('todo'). */
  todoStore?: SessionTodoAccess;
}

export interface ToolExecutionOutput {
  data: unknown;
  text: string;
}

export interface ToolDefinition<TInput extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  inputSchema: TInput;
  sideEffect: ToolSideEffect;
  idempotency: ToolIdempotency;
  /** Derived convenience flag (true when idempotency !== 'non_idempotent'). */
  idempotent?: boolean;
  classifyCall?: (input: z.infer<TInput>) => ToolCallClassification;
  /** When true, ToolExecutor wraps output text in <untrusted_tool_output>. */
  untrustedOutput?: boolean;
  timeoutMs?: number;
  maxOutputChars?: number;
  maxAutoRetries?: number;
  execute(input: z.infer<TInput>, ctx: ToolContext): Promise<ToolExecutionOutput>;
}
