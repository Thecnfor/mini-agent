import type { LLMUsage } from './provider.js';

/**
 * 累计的 LLM 提示词缓存统计。
 * 统计所有调用（包括工具循环中间步与收尾总结），避免只看最终步而低估真实用量。
 */
export interface CacheUsageTotals {
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
}

export const EMPTY_CACHE_USAGE_TOTALS: Readonly<CacheUsageTotals> = Object.freeze({
  calls: 0,
  promptTokens: 0,
  cachedTokens: 0,
  completionTokens: 0,
});

export function addCacheUsage(
  prev: CacheUsageTotals | undefined,
  usage?: LLMUsage,
): CacheUsageTotals {
  const base = prev ?? EMPTY_CACHE_USAGE_TOTALS;
  return {
    calls: base.calls + 1,
    promptTokens: base.promptTokens + (usage?.promptTokens ?? 0),
    cachedTokens: base.cachedTokens + (usage?.cachedTokens ?? 0),
    completionTokens: base.completionTokens + (usage?.completionTokens ?? 0),
  };
}

export function cacheMissTokens(totals: Pick<CacheUsageTotals, 'promptTokens' | 'cachedTokens'>): number {
  return Math.max(0, totals.promptTokens - totals.cachedTokens);
}

export function cacheHitPct(
  totals: Pick<CacheUsageTotals, 'promptTokens' | 'cachedTokens'> | undefined,
): number | undefined {
  if (!totals || totals.promptTokens <= 0) return undefined;
  return Math.round((Math.min(totals.cachedTokens, totals.promptTokens) / totals.promptTokens) * 100);
}

export function cacheHitPctOfUsage(usage: LLMUsage | undefined): number | undefined {
  if (!usage || !usage.promptTokens || usage.cachedTokens === undefined) return undefined;
  return cacheHitPct({ promptTokens: usage.promptTokens, cachedTokens: usage.cachedTokens });
}