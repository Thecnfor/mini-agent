import type { LLMGenerateRequest, LLMGenerateResponse, LLMProvider } from '../../src/llm/provider.js';
import { AgentError } from '../../src/types/errors.js';
import type { ToolCallRequest } from '../../src/types/messages.js';

export interface StubLLMReply {
  content?: string;
  thinking?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> | string }>;
  finishReason?: string;
  model?: string;
  delayMs?: number;
  error?: Error;
}

export type StubLLMHandler = (
  req: LLMGenerateRequest,
  callIndex: number,
) => StubLLMReply | Promise<StubLLMReply>;

/**
 * Minimal private test double used only inside `tests/`.
 * Production `src/` has zero mock providers.
 */
export class StubLLMProvider implements LLMProvider {
  public readonly requests: LLMGenerateRequest[] = [];
  private readonly queue: StubLLMReply[] = [];
  private readonly handler?: StubLLMHandler;
  private callIndex = 0;

  constructor(repliesOrHandler: StubLLMReply[] | StubLLMHandler) {
    if (typeof repliesOrHandler === 'function') {
      this.handler = repliesOrHandler;
    } else {
      this.queue = [...repliesOrHandler];
    }
  }

  async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    const start = Date.now();
    this.requests.push(req);
    const idx = this.callIndex++;

    const reply = this.handler ? await this.handler(req, idx) : this.queue.shift();
    if (!reply) {
      throw new AgentError('LLM_ERROR', `StubLLMProvider exhausted at call #${idx}.`);
    }

    if (reply.delayMs && reply.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, reply.delayMs);
        if (req.signal) {
          if (req.signal.aborted) {
            clearTimeout(timer);
            reject(new AgentError('ABORTED', 'Stub LLM request aborted.'));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(new AgentError('ABORTED', 'Stub LLM request aborted.'));
          };
          req.signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }

    if (reply.error) {
      throw reply.error;
    }

    if (req.onDelta) {
      if (reply.thinking) {
        const mid = Math.ceil(reply.thinking.length / 2);
        req.onDelta({ type: 'thinking_delta', text: reply.thinking.slice(0, mid) });
        if (mid < reply.thinking.length) {
          req.onDelta({ type: 'thinking_delta', text: reply.thinking.slice(mid) });
        }
      }
      if (reply.content) {
        const mid = Math.ceil(reply.content.length / 2);
        req.onDelta({ type: 'content_delta', text: reply.content.slice(0, mid) });
        if (mid < reply.content.length) {
          req.onDelta({ type: 'content_delta', text: reply.content.slice(mid) });
        }
      }
    }

    const toolCalls: ToolCallRequest[] = (reply.toolCalls ?? []).map((tc) => {
      if (typeof tc.arguments === 'string') {
        try {
          const parsed: unknown = JSON.parse(tc.arguments);
          return { id: tc.id, name: tc.name, rawArguments: tc.arguments, parsedArguments: parsed };
        } catch (err) {
          return {
            id: tc.id,
            name: tc.name,
            rawArguments: tc.arguments,
            parseError: err instanceof Error ? err.message : String(err),
          };
        }
      }
      return {
        id: tc.id,
        name: tc.name,
        rawArguments: JSON.stringify(tc.arguments),
        parsedArguments: tc.arguments,
      };
    });

    return {
      content: reply.content ?? '',
      ...(reply.thinking !== undefined ? { thinking: reply.thinking } : {}),
      toolCalls,
      finishReason: reply.finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
      model: reply.model ?? 'stub-model',
      latencyMs: Date.now() - start,
    };
  }
}
