export type AgentErrorCode =
  | 'SESSION_BUSY'
  | 'CONCURRENCY_CONFLICT'
  | 'ABORTED'
  | 'LLM_ERROR'
  | 'LLM_TIMEOUT'
  | 'TOOL_TIMEOUT'
  | 'MAX_STEPS_EXCEEDED'
  | 'STORAGE_ERROR'
  | 'INVALID_CONFIG';

export interface AgentErrorOptions {
  retryable?: boolean;
  cause?: unknown;
  details?: Record<string, unknown>;
}

export class AgentError extends Error {
  public readonly code: AgentErrorCode;
  public readonly retryable: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(code: AgentErrorCode, message: string, options: AgentErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AgentError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

export function isAgentError(err: unknown): err is AgentError {
  return err instanceof AgentError;
}
