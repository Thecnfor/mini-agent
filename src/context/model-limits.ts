import { getContextWindow } from 'tokenlens';

export type ContextWindowSource = 'override' | 'api' | 'registry' | 'default';

export interface ResolvedContextWindow {
  tokens: number;
  source: ContextWindowSource;
  label: string;
}

export interface DetectedModelInfo {
  id: string;
  contextTokens: number;
  source: ContextWindowSource;
}

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 256_000;

const NON_CHAT_MODEL_PATTERN =
  /^(?:text-embedding|embedding|whisper|tts-|dall-e|omni-moderation|text-moderation|babbage|davinci|rerank|bge-|jina-embeddings)/i;

const PRIORITY_MODEL_PREFIXES = [
  'deepseek-chat',
  'deepseek-reasoner',
  'deepseek-v3',
  'deepseek-r1',
  'gpt-4.1',
  'gpt-4o',
  'o4-mini',
  'o3-mini',
  'o3',
  'claude-',
  'gemini-',
  'qwen',
] as const;

function modelPriorityRank(id: string): number {
  const lower = id.toLowerCase();
  const idx = PRIORITY_MODEL_PREFIXES.findIndex((prefix) => lower.startsWith(prefix));
  return idx === -1 ? PRIORITY_MODEL_PREFIXES.length : idx;
}

function inferProviderPrefix(baseURL?: string, model?: string): string | undefined {
  const url = baseURL?.trim().toLowerCase() ?? '';
  const name = model?.trim().toLowerCase() ?? '';
  if (url.includes('deepseek.com') || name.startsWith('deepseek')) return 'deepseek';
  if (url.includes('openai.com') || name.startsWith('gpt-') || name.startsWith('o1') || name.startsWith('o3') || name.startsWith('o4')) {
    return 'openai';
  }
  if (url.includes('anthropic.com') || name.startsWith('claude')) return 'anthropic';
  if (url.includes('generativelanguage.googleapis.com') || name.startsWith('gemini')) return 'google';
  if (url.includes('dashscope') || name.startsWith('qwen')) return 'alibaba';
  if (url.includes('moonshot') || name.startsWith('kimi') || name.startsWith('moonshot')) return 'moonshotai';
  if (url.includes('bigmodel') || name.startsWith('glm')) return 'zhipu';
  return undefined;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1_024) {
    return Math.round(value);
  }
  return undefined;
}

/**
 * Synchronously resolves a model's context window using:
 *   1. Explicit user override (--budget / AGENT_CONTEXT_BUDGET)
 *   2. tokenlens model registry (128k / 256k / 512k / 1M, etc.)
 *   3. Modern high-capacity default (256k)
 */
export function resolveModelContextWindowSync(input: {
  model: string;
  baseURL?: string;
  overrideTokens?: number;
}): ResolvedContextWindow {
  const override = positiveInt(input.overrideTokens);
  if (override) {
    return { tokens: override, source: 'override', label: '手动指定' };
  }

  const rawModel = input.model.trim();
  if (rawModel) {
    const inferred = inferProviderPrefix(input.baseURL, rawModel);
    const candidates = Array.from(
      new Set(
        [
          rawModel,
          inferred ? `${inferred}:${rawModel}` : '',
          `deepseek:${rawModel}`,
          `openai:${rawModel}`,
          `anthropic:${rawModel}`,
          `google:${rawModel}`,
        ].filter(Boolean),
      ),
    );

    for (const candidate of candidates) {
      try {
        const win = getContextWindow(candidate) as {
          combinedMax?: number;
          totalMax?: number;
          inputMax?: number;
        };
        const tokens =
          positiveInt(win?.totalMax) ??
          positiveInt(win?.combinedMax) ??
          positiveInt(win?.inputMax);
        if (tokens) {
          return { tokens, source: 'registry', label: '模型库自动识别' };
        }
      } catch {
        // Ignore unknown IDs and try next candidate
      }
    }
  }

  return {
    tokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
    source: 'default',
    label: '默认 256k',
  };
}

function resolveModelsEndpoint(baseURL?: string): string {
  const cleaned = (baseURL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (cleaned.endsWith('/models')) return cleaned;
  return `${cleaned}/models`;
}

function extractGatewayContextLength(entry: Record<string, unknown>): number | undefined {
  const topProvider =
    entry.top_provider && typeof entry.top_provider === 'object'
      ? (entry.top_provider as Record<string, unknown>)
      : undefined;

  return (
    positiveInt(entry.context_length) ??
    positiveInt(entry.context_window) ??
    positiveInt(entry.max_context_length) ??
    positiveInt(entry.max_model_len) ??
    positiveInt(entry.input_token_limit) ??
    positiveInt(topProvider?.context_length)
  );
}

/**
 * Best-effort async probe against OpenAI-compatible GET /models metadata.
 * Supports self-hosted vLLM/Ollama/OpenRouter/custom gateways that expose exact context_length.
 */
export async function probeGatewayContextWindow(input: {
  apiKey: string;
  baseURL?: string;
  model: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ResolvedContextWindow | null> {
  const apiKey = input.apiKey.trim();
  const model = input.model.trim();
  if (!apiKey || !model) return null;

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const endpoint = resolveModelsEndpoint(input.baseURL);

  try {
    const resp = await fetchFn(endpoint, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(input.timeoutMs ?? 3_000),
    });
    if (!resp.ok) return null;

    const json: unknown = await resp.json();
    const list: unknown[] = Array.isArray(json)
      ? json
      : json && typeof json === 'object' && Array.isArray((json as Record<string, unknown>).data)
        ? ((json as Record<string, unknown>).data as unknown[])
        : [];

    const normalizedModel = model.toLowerCase();
    let matched: Record<string, unknown> | undefined;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.toLowerCase() : '';
      if (id === normalizedModel) {
        matched = rec;
        break;
      }
      if (!matched && (id.endsWith(`/${normalizedModel}`) || id.endsWith(`:${normalizedModel}`))) {
        matched = rec;
      }
    }

    if (!matched) return null;
    const tokens = extractGatewayContextLength(matched);
    if (!tokens) return null;

    return {
      tokens,
      source: 'api',
      label: '网关自动识别',
    };
  } catch {
    return null;
  }
}

/**
 * Fetches available chat models from an OpenAI-compatible GET /models endpoint,
 * filtering out embeddings/audio/moderation models and attaching context sizes.
 */
export async function fetchAvailableModels(input: {
  apiKey: string;
  baseURL?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<DetectedModelInfo[]> {
  const apiKey = input.apiKey.trim();
  if (!apiKey) return [];

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const endpoint = resolveModelsEndpoint(input.baseURL);

  try {
    const resp = await fetchFn(endpoint, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(input.timeoutMs ?? 5_000),
    });
    if (!resp.ok) return [];

    const json: unknown = await resp.json();
    const list: unknown[] = Array.isArray(json)
      ? json
      : json && typeof json === 'object' && Array.isArray((json as Record<string, unknown>).data)
        ? ((json as Record<string, unknown>).data as unknown[])
        : [];

    const seen = new Set<string>();
    const models: DetectedModelInfo[] = [];

    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id || seen.has(id) || NON_CHAT_MODEL_PATTERN.test(id)) continue;
      seen.add(id);

      const gatewayTokens = extractGatewayContextLength(rec);
      if (gatewayTokens) {
        models.push({ id, contextTokens: gatewayTokens, source: 'api' });
      } else {
        const resolved = resolveModelContextWindowSync({ model: id, baseURL: input.baseURL });
        models.push({ id, contextTokens: resolved.tokens, source: resolved.source });
      }
    }

    return models.sort((a, b) => {
      const rankDiff = modelPriorityRank(a.id) - modelPriorityRank(b.id);
      if (rankDiff !== 0) return rankDiff;
      return a.id.localeCompare(b.id);
    });
  } catch {
    return [];
  }
}
