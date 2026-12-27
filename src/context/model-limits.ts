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
 * 同步解析模型上下文窗口，优先级：
 *   1. 用户显式覆盖（--budget / AGENT_CONTEXT_BUDGET）
 *   2. tokenlens 模型注册表（128k / 256k / 512k / 1M 等）
 *   3. 现代大容量默认值（256k）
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
        // 忽略未知 ID，继续尝试下一个候选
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
 * 尽力而为地异步探测 OpenAI 兼容 GET /models 元数据。
 * 支持暴露精确 context_length 的自建 vLLM/Ollama/OpenRouter/自定义网关。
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

/** 读取接口返回的 created / created_at 元数据并统一为 Unix 秒（缺失时返回 0）。 */
function parseModelCreatedAt(entry: Record<string, unknown>): number {
  const raw = entry.created ?? entry.created_at ?? entry.createdAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw / 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNumber = Number(raw);
    if (Number.isFinite(asNumber)) return asNumber > 1e12 ? asNumber / 1000 : asNumber;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  return 0;
}

/**
 * 从 OpenAI 兼容 GET /models 接口获取可用对话模型，
 * 过滤 embeddings/audio/moderation 模型，按接口 created 元数据由新到旧排序，
 * 并附带上下文窗口大小。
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
    const entries: Array<{ info: DetectedModelInfo; createdAt: number }> = [];

    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id || seen.has(id) || NON_CHAT_MODEL_PATTERN.test(id)) continue;
      seen.add(id);

      const gatewayTokens = extractGatewayContextLength(rec);
      const info: DetectedModelInfo = gatewayTokens
        ? { id, contextTokens: gatewayTokens, source: 'api' }
        : (() => {
            const resolved = resolveModelContextWindowSync({ model: id, baseURL: input.baseURL });
            return { id, contextTokens: resolved.tokens, source: resolved.source };
          })();
      entries.push({ info, createdAt: parseModelCreatedAt(rec) });
    }

    return entries
      .sort(
        (a, b) =>
          b.createdAt - a.createdAt ||
          b.info.contextTokens - a.info.contextTokens ||
          a.info.id.localeCompare(b.info.id),
      )
      .map((entry) => entry.info);
  } catch {
    return [];
  }
}
