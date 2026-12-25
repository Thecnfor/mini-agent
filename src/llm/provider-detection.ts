export interface ProviderDetectionInput {
  apiKey?: string;
  baseURL?: string;
  model?: string;
}

export function isDeepSeekConfig(config?: { baseURL?: string; model?: string }): boolean {
  const baseURL = config?.baseURL?.trim().toLowerCase() ?? '';
  if (baseURL.includes('deepseek.com')) {
    return true;
  }
  if (!baseURL && config?.model?.trim().toLowerCase().startsWith('deepseek')) {
    return true;
  }
  return false;
}

export function getSearchBackendLabel(config?: ProviderDetectionInput): 'DeepSeek Search' | 'Web Search' {
  if (config?.apiKey?.trim() && isDeepSeekConfig(config)) {
    return 'DeepSeek Search';
  }
  return 'Web Search';
}

const REASONING_MODEL_PATTERNS: readonly RegExp[] = [
  /deepseek-reasoner/i,
  /\br1\b/i,
  /\bo1(?:[-_]|$)/i,
  /\bo3(?:[-_]|$)/i,
  /\bo4(?:[-_]|$)/i,
  /\bqwq\b/i,
  /thinking/i,
];

export function isReasoningModel(model: string): boolean {
  const normalized = model.trim();
  if (!normalized) return false;
  return REASONING_MODEL_PATTERNS.some((pattern) => pattern.test(normalized));
}
