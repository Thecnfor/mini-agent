import { newAsyncContext, type QuickJSHandle } from 'quickjs-emscripten';
import { z } from 'zod';
import { AgentError } from '../types/errors.js';
import { ToolError } from './errors.js';
import type { ToolDefinition } from './types.js';

export const codeModeInputSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1)
    .max(20_000)
    .describe(
      'JavaScript statements executed in a sandbox. Tool functions are synchronous and exposed on `tools`, e.g. `const r = tools.read_docs({ action: "list" }); return r;`. Use `return` to return a JSON-serializable result. Only that final result enters the model context.',
    ),
});

export interface CodeModeToolOptions {
  maxExecutionMs?: number;
  memoryLimitBytes?: number;
}

const DEFAULT_MAX_EXECUTION_MS = 10_000;
const DEFAULT_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;

/** QuickJS `dump(errorHandle)` 对 Error 返回普通对象，直接 String() 会退化为 "[object Object]"。 */
export function formatQuickJsError(dumped: unknown): string {
  if (typeof dumped === 'string') return dumped;
  if (dumped && typeof dumped === 'object') {
    const rec = dumped as { name?: unknown; message?: unknown; stack?: unknown };
    const name = typeof rec.name === 'string' && rec.name ? rec.name : 'Error';
    if (typeof rec.message === 'string') return `${name}: ${rec.message}`;
    try {
      return JSON.stringify(dumped);
    } catch {
      return name;
    }
  }
  return String(dumped);
}

/**
 * Programmatic tool calling / Code Mode. Uses QuickJS (WASM isolation) through
 * `quickjs-emscripten`; no Node `vm` and no custom protocol. Every nested tool
 * call goes back through ToolExecutor, so validation/retries/idempotency stay
 * intact, and only the script's final value is returned as a tool result.
 */
export function createCodeModeTool(options: CodeModeToolOptions = {}): ToolDefinition<typeof codeModeInputSchema> {
  const maxExecutionMs = options.maxExecutionMs ?? DEFAULT_MAX_EXECUTION_MS;
  const memoryLimitBytes = options.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES;

  return {
    name: 'run_tools',
    description:
      'Runs a JavaScript snippet in an isolated QuickJS sandbox that can call registered tools via the synchronous `tools` object (e.g. `tools.read_docs({action:"list"})`). Intermediate results stay inside the sandbox; only the returned value enters context. Use `return value` to return a JSON-serializable result. Prefer direct tool calls for one or two simple calls.',
    inputSchema: codeModeInputSchema,
    sideEffect: 'write',
    idempotency: 'non_idempotent',
    idempotent: false,
    timeoutMs: maxExecutionMs + 1_000,
    maxAutoRetries: 0,
    async execute(input, ctx) {
      if (!ctx.invokeTool) {
        throw new ToolError('TOOL_EXECUTION_ERROR', 'Code Mode requires a tool invocation bridge.', {
          retryable: false,
        });
      }
      const allowed = new Set(ctx.availableTools ?? []);
      if (ctx.signal.aborted) {
        throw new AgentError('ABORTED', 'Code Mode execution aborted.', { retryable: false });
      }
      const deadline = Date.now() + maxExecutionMs;
      // newAsyncContext() 创建的 runtime 归 context 所有，context.dispose() 会一并释放，无需额外 runtime.dispose()。
      const context = await newAsyncContext();
      try {
        context.runtime.setMemoryLimit(memoryLimitBytes);
        context.runtime.setMaxStackSize(512 * 1024);
        context.runtime.setInterruptHandler(() => ctx.signal.aborted || Date.now() > deadline);

        const callHandle = context.newAsyncifiedFunction('__callTool', async (nameHandle, argsJsonHandle) => {
          const name = context.getString(nameHandle);
          const argsJson = context.getString(argsJsonHandle);
          if (!allowed.has(name)) {
            return context.newString(
              JSON.stringify({
                ok: false,
                errorCode: 'UNKNOWN_TOOL',
                message: `Tool "${name}" is not callable from run_tools.`,
              }),
            );
          }
          let args: unknown;
          try {
            args = JSON.parse(argsJson || '{}');
          } catch {
            return context.newString(
              JSON.stringify({ ok: false, errorCode: 'INVALID_JSON_ARGUMENTS', message: 'Arguments must be JSON.' }),
            );
          }
          const envelope = await ctx.invokeTool!(
            name,
            args,
            AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]),
          );
          const payload = envelope.ok
            ? { ok: true, data: envelope.data, text: envelope.text }
            : {
                ok: false,
                errorCode: envelope.errorCode ?? 'TOOL_EXECUTION_ERROR',
                message: envelope.message ?? envelope.text,
                retryable: envelope.retryable ?? false,
                ...(envelope.hint ? { hint: envelope.hint } : {}),
              };
          return context.newString(JSON.stringify(payload));
        });
        callHandle.consume((fn) => context.setProp(context.global, '__callTool', fn));

        const names = JSON.stringify(Array.from(allowed));
        const setupCode = `
const __names = ${names};
const __call = __callTool;
delete globalThis.__callTool;
const tools = Object.create(null);
for (const __name of __names) {
  tools[__name] = (args) => {
    const __r = JSON.parse(__call(__name, JSON.stringify(args ?? {})));
    if (!__r.ok) {
      const __e = new Error((__r.errorCode || 'TOOL_ERROR') + ': ' + (__r.message || 'tool failed'));
      __e.code = __r.errorCode;
      throw __e;
    }
    return __r.data !== undefined ? __r.data : __r.text;
  };
}
`;
        const setupResult = await context.evalCodeAsync(setupCode, 'code-mode-setup.js');
        context.unwrapResult(setupResult).dispose();

        const wrapped = `(function() {\n${input.code}\n})()`;
        const evalResult = await context.evalCodeAsync(wrapped, 'run-tools.js');
        if (evalResult.error) {
          const errHandle = evalResult.error;
          let message = 'Code Mode execution failed.';
          try {
            message = formatQuickJsError(context.dump(errHandle));
          } finally {
            errHandle.dispose();
          }
          if (ctx.signal.aborted) {
            throw new AgentError('ABORTED', 'Code Mode execution aborted.', { retryable: false });
          }
          const interrupted = /interrupted/i.test(message);
          throw new ToolError(interrupted ? 'TOOL_TIMEOUT' : 'TOOL_EXECUTION_ERROR', message, {
            retryable: !interrupted,
            hint: interrupted
              ? 'Reduce the work done inside run_tools or split it into multiple calls.'
              : 'Check the JavaScript syntax and tool arguments, then retry.',
          });
        }

        const handle: QuickJSHandle = evalResult.value;
        let dumped: unknown;
        try {
          const state = context.getPromiseState(handle);
          if (state.type === 'fulfilled' && !state.notAPromise) {
            dumped = context.dump(state.value);
            state.value.dispose();
          } else if (state.type === 'fulfilled') {
            dumped = context.dump(handle);
          } else {
            if (state.type === 'rejected') state.error.dispose();
            throw new ToolError(
              'TOOL_EXECUTION_ERROR',
              'Promise/async return values are not supported in run_tools; call the synchronous tools.* functions and return a plain JSON value.',
              { retryable: false },
            );
          }
        } finally {
          handle.dispose();
        }
        if (dumped === undefined) dumped = null;
        const text = typeof dumped === 'string' ? dumped : JSON.stringify(dumped);
        return {
          data: { result: dumped },
          text: text ?? 'null',
        };
      } finally {
        context.dispose();
      }
    },
  };
}
