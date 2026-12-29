import OpenAI from 'openai';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import { AgentError } from '../types/errors.js';
import type { LLMMessage, SerializedToolCall } from '../types/messages.js';
import { parseAssistantOutput, ThinkTagStreamSplitter } from './parser.js';
import type {
  LLMCacheDegradation,
  LLMGenerateRequest,
  LLMGenerateResponse,
  LLMProvider,
  LLMToolDefinition,
  LLMUsage,
} from './provider.js';

export interface OpenAIProviderConfig {
  apiKey: string;
  baseURL?: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** 可选注入点，用于确定性的离线测试。 */
  client?: OpenAI;
}

function toOpenAIMessage(msg: LLMMessage): ChatCompletionMessageParam {
  if (msg.role === 'system') {
    return { role: 'system', content: msg.content };
  }
  if (msg.role === 'user') {
    return { role: 'user', content: msg.content };
  }
  if (msg.role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: msg.toolCallId,
      content: msg.content,
    };
  }
  const assistantMsg: ChatCompletionMessageParam & { reasoning_content?: string } = {
    role: 'assistant',
    content: msg.content,
    ...(msg.toolCalls && msg.toolCalls.length > 0
      ? {
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: {
              name: tc.name,
              arguments: tc.arguments,
            },
          })),
        }
      : {}),
  };
  if (msg.reasoningContent) {
    assistantMsg.reasoning_content = msg.reasoningContent;
  }
  return assistantMsg;
}

function toOpenAITool(tool: LLMToolDefinition): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

function extractUsage(rawUsage: unknown): LLMUsage | undefined {
  if (!rawUsage || typeof rawUsage !== 'object') return undefined;
  const u = rawUsage as Record<string, unknown>;
  const details =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : undefined;

  const cachedFromDetails =
    typeof details?.cached_tokens === 'number' ? details.cached_tokens : undefined;
  const cachedFromDeepSeek =
    typeof u.prompt_cache_hit_tokens === 'number' ? u.prompt_cache_hit_tokens : undefined;
  const cachedTokens = cachedFromDetails ?? cachedFromDeepSeek;

  return {
    ...(typeof u.prompt_tokens === 'number' ? { promptTokens: u.prompt_tokens } : {}),
    ...(typeof u.completion_tokens === 'number' ? { completionTokens: u.completion_tokens } : {}),
    ...(typeof u.total_tokens === 'number' ? { totalTokens: u.total_tokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

function extractReasoningText(rawObj: Record<string, unknown> | undefined): string | undefined {
  if (!rawObj) return undefined;
  if (typeof rawObj.reasoning_content === 'string' && rawObj.reasoning_content.length > 0) {
    return rawObj.reasoning_content;
  }
  if (typeof rawObj.reasoning === 'string' && rawObj.reasoning.length > 0) {
    return rawObj.reasoning;
  }
  return undefined;
}

export class OpenAICompatibleProvider implements LLMProvider {
  private readonly client: OpenAI;
  private readonly model: string;
  private supportsStreamOptions = true;
  private supportsToolChoiceNone = true;

  constructor(config: OpenAIProviderConfig) {
    if (!config.client && !config.apiKey.trim()) {
      throw new AgentError('INVALID_CONFIG', 'LLM_API_KEY is required for OpenAICompatibleProvider.');
    }
    this.model = config.model;
    this.client =
      config.client ??
      new OpenAI({
        apiKey: config.apiKey,
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
        timeout: config.timeoutMs ?? 60_000,
        maxRetries: config.maxRetries ?? 2,
      });
  }

  private buildRequestBody(req: LLMGenerateRequest, omitToolsWhenNone = false) {
    const useTools = req.tools.length > 0 && !(omitToolsWhenNone && req.toolChoice === 'none');
    const toolChoice =
      useTools
        ? req.toolChoice && (req.toolChoice !== 'none' || this.supportsToolChoiceNone)
          ? req.toolChoice
          : 'auto'
        : undefined;

    return {
      model: this.model,
      messages: req.messages.map(toOpenAIMessage),
      ...(useTools ? { tools: req.tools.map(toOpenAITool), tool_choice: toolChoice } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
    };
  }

  private isRejectedToolChoiceNone(err: unknown, req: LLMGenerateRequest): boolean {
    return (
      req.toolChoice === 'none' &&
      this.supportsToolChoiceNone &&
      err instanceof OpenAI.APIError &&
      err.status === 400 &&
      /tool_choice/i.test(err.message)
    );
  }

  private makeOmitToolsDegradation(firstOccurrence: boolean): LLMCacheDegradation {
    return {
      code: 'OMIT_TOOLS_CACHE_BUST',
      reason: 'Gateway rejected tool_choice="none"; omitted tools (prefix KV-cache invalidated).',
      firstOccurrence,
    };
  }

  async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    const start = Date.now();
    try {
      const omitToolsForChoiceNone = req.toolChoice === 'none' && !this.supportsToolChoiceNone;
      let cacheDegraded: LLMCacheDegradation | undefined =
        omitToolsForChoiceNone && req.tools.length > 0
          ? this.makeOmitToolsDegradation(false)
          : undefined;

      if (req.onDelta) {
        const onDelta = req.onDelta;
        const openStream = async (withUsageOption: boolean, omitTools: boolean) =>
          this.client.chat.completions.create(
            {
              ...this.buildRequestBody(req, omitTools),
              stream: true,
              ...(withUsageOption ? { stream_options: { include_usage: true } } : {}),
            },
            req.signal ? { signal: req.signal } : undefined,
          );

        let stream;
        let omitTools = omitToolsForChoiceNone;
        let withUsage = this.supportsStreamOptions;

        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            stream = await openStream(withUsage, omitTools);
            break;
          } catch (err) {
            if (
              withUsage &&
              err instanceof OpenAI.APIError &&
              err.status === 400 &&
              /stream_options/i.test(err.message)
            ) {
              this.supportsStreamOptions = false;
              withUsage = false;
              continue;
            }
            if (this.isRejectedToolChoiceNone(err, req)) {
              this.supportsToolChoiceNone = false;
              omitTools = true;
              if (req.tools.length > 0) {
                cacheDegraded = this.makeOmitToolsDegradation(true);
              }
              continue;
            }
            throw err;
          }
        }

        if (!stream) {
          throw new AgentError('LLM_ERROR', 'Failed to open LLM stream.', { retryable: true });
        }

        const splitter = new ThinkTagStreamSplitter((delta) => onDelta(delta));
        const reasoningParts: string[] = [];
        const rawContentParts: string[] = [];
        const toolCallMap = new Map<number, SerializedToolCall>();
        let modelName = this.model;
        let finishReason = 'stop';
        let usage: LLMUsage | undefined;

        for await (const chunk of stream) {
          if (chunk.model) {
            modelName = chunk.model;
          }
          if (chunk.usage) {
            usage = extractUsage(chunk.usage);
          }

          const choice = chunk.choices[0];
          if (!choice) continue;

          if (choice.finish_reason) {
            finishReason = choice.finish_reason;
          }

          const rawDelta = choice.delta as unknown as Record<string, unknown> | undefined;
          const reasoningDelta = extractReasoningText(rawDelta);
          if (reasoningDelta) {
            reasoningParts.push(reasoningDelta);
            onDelta({ type: 'thinking_delta', text: reasoningDelta });
          }

          if (typeof choice.delta?.content === 'string' && choice.delta.content.length > 0) {
            rawContentParts.push(choice.delta.content);
            splitter.push(choice.delta.content);
          }

          if (Array.isArray(choice.delta?.tool_calls)) {
            for (const tc of choice.delta.tool_calls) {
              const existing = toolCallMap.get(tc.index) ?? { id: '', name: '', arguments: '' };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name += tc.function.name;
              if (tc.function?.arguments) existing.arguments += tc.function.arguments;
              toolCallMap.set(tc.index, existing);
            }
          }
        }

        splitter.flush();

        const rawToolCalls = [...toolCallMap.entries()]
          .sort(([a], [b]) => a - b)
          .filter(([, tc]) => tc.name.trim().length > 0)
          .map(([idx, tc]) => ({
            id: tc.id || `call_${idx}`,
            name: tc.name.trim(),
            arguments: tc.arguments,
          }));
        const reasoningContent = reasoningParts.length > 0 ? reasoningParts.join('') : undefined;
        const parsed = parseAssistantOutput(rawContentParts.join(''), reasoningContent, rawToolCalls);

        return {
          content: parsed.content,
          ...(parsed.thinking !== undefined ? { thinking: parsed.thinking } : {}),
          toolCalls: parsed.toolCalls,
          finishReason,
          ...(usage !== undefined ? { usage } : {}),
          ...(cacheDegraded ? { cacheDegraded } : {}),
          model: modelName,
          latencyMs: Date.now() - start,
        };
      }

      let completion;
      try {
        completion = await this.client.chat.completions.create(
          this.buildRequestBody(req, omitToolsForChoiceNone),
          req.signal ? { signal: req.signal } : undefined,
        );
      } catch (err) {
        if (this.isRejectedToolChoiceNone(err, req)) {
          this.supportsToolChoiceNone = false;
          if (req.tools.length > 0) {
            cacheDegraded = this.makeOmitToolsDegradation(true);
          }
          completion = await this.client.chat.completions.create(
            this.buildRequestBody(req, true),
            req.signal ? { signal: req.signal } : undefined,
          );
        } else {
          throw err;
        }
      }

      const choice = completion.choices[0];
      if (!choice) {
        throw new AgentError('LLM_ERROR', 'LLM returned no choices.', { retryable: true });
      }

      const rawMessage = choice.message as unknown as Record<string, unknown> | undefined;
      const reasoningContent = extractReasoningText(rawMessage);

      const rawToolCalls: SerializedToolCall[] = [];
      if (Array.isArray(choice.message.tool_calls)) {
        for (let idx = 0; idx < choice.message.tool_calls.length; idx++) {
          const tc = choice.message.tool_calls[idx]!;
          if (tc.type === 'function' && tc.function.name.trim().length > 0) {
            rawToolCalls.push({
              id: tc.id || `call_${idx}`,
              name: tc.function.name.trim(),
              arguments: tc.function.arguments,
            });
          }
        }
      }

      const parsed = parseAssistantOutput(choice.message.content, reasoningContent, rawToolCalls);
      const usage = extractUsage(completion.usage);

      return {
        content: parsed.content,
        ...(parsed.thinking !== undefined ? { thinking: parsed.thinking } : {}),
        toolCalls: parsed.toolCalls,
        finishReason: choice.finish_reason ?? 'stop',
        ...(usage !== undefined ? { usage } : {}),
        ...(cacheDegraded ? { cacheDegraded } : {}),
        model: completion.model ?? this.model,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      if (err instanceof AgentError) {
        throw err;
      }
      if (req.signal?.aborted) {
        throw new AgentError('ABORTED', 'LLM request was aborted.', { cause: err, retryable: false });
      }
      if (err instanceof OpenAI.APIConnectionTimeoutError) {
        throw new AgentError('LLM_TIMEOUT', `LLM request timed out: ${err.message}`, {
          cause: err,
          retryable: true,
        });
      }
      if (err instanceof OpenAI.APIUserAbortError) {
        throw new AgentError('ABORTED', 'LLM request aborted by caller.', {
          cause: err,
          retryable: false,
        });
      }
      if (err instanceof OpenAI.APIError) {
        const retryable = err.status === 429 || (err.status !== undefined && err.status >= 500);
        throw new AgentError('LLM_ERROR', `LLM API error (${err.status ?? 'unknown'}): ${err.message}`, {
          cause: err,
          retryable,
        });
      }
      throw new AgentError(
        'LLM_ERROR',
        `Unexpected LLM error: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err, retryable: false },
      );
    }
  }
}
