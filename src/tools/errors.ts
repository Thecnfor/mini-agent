export type ToolErrorCode =
  | 'UNKNOWN_TOOL'
  | 'INVALID_JSON_ARGUMENTS'
  | 'INVALID_ARGUMENTS'
  | 'TOOL_TIMEOUT'
  | 'AMBIGUOUS_OUTCOME'
  | 'UPSTREAM_TRANSIENT'
  | 'NOT_FOUND'
  | 'PERMISSION_DENIED'
  | 'TOOL_EXECUTION_ERROR';

export interface ToolErrorOptions {
  retryable?: boolean;
  hint?: string;
  ambiguous?: boolean;
  cause?: unknown;
}

export class ToolError extends Error {
  public readonly code: ToolErrorCode;
  public readonly retryable: boolean;
  public readonly hint?: string;
  public readonly ambiguous: boolean;

  constructor(code: ToolErrorCode, message: string, options: ToolErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ToolError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.hint = options.hint;
    this.ambiguous = options.ambiguous ?? code === 'AMBIGUOUS_OUTCOME';
  }
}

export function isToolError(err: unknown): err is ToolError {
  return err instanceof ToolError;
}
