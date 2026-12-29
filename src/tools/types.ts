import type { z } from 'zod';
import type { TodoItem, ToolResultEnvelope } from '../types/messages.js';
import type { ToolArtifactStore } from './artifact-store.js';

export type ToolSideEffect = 'read' | 'write';

export type ToolIdempotency = 'natural' | 'keyed' | 'non_idempotent';

export interface ToolCallClassification {
  sideEffect: ToolSideEffect;
  idempotency: ToolIdempotency;
  /** 可选的业务/语义键，用于计算稳定的幂等作用域 key。 */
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
  /** 已落盘工具输出的读取存储。 */
  artifactStore?: ToolArtifactStore;
  /** @deprecated 优先使用 getResource('todo')。 */
  todoStore?: SessionTodoAccess;
  /** Code Mode 等嵌套工具调用入口；由 ToolExecutor 注入。 */
  invokeTool?: (name: string, args: unknown, signal?: AbortSignal) => Promise<ToolResultEnvelope>;
  /** Code Mode 可暴露的工具名（由 ToolExecutor 注入，排除自身）。 */
  availableTools?: readonly string[];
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
  /** 派生的便捷标记（idempotency !== 'non_idempotent' 时为 true）。 */
  idempotent?: boolean;
  classifyCall?: (input: z.infer<TInput>) => ToolCallClassification;
  /** 为 true 时，ToolExecutor 会用 <untrusted_tool_output> 包裹输出文本。 */
  untrustedOutput?: boolean;
  timeoutMs?: number;
  maxOutputChars?: number;
  maxAutoRetries?: number;
  execute(input: z.infer<TInput>, ctx: ToolContext): Promise<ToolExecutionOutput>;
}
