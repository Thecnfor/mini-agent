import { encode } from 'gpt-tokenizer';
import { truncate, type TruncateInfo, type TruncateResult } from 'truncate-budget';

export interface ToolOutputBudget {
  maxBytes: number;
  maxLines: number;
  maxTokens: number;
}

export interface FitToolOutputResult {
  text: string;
  truncResult: TruncateResult;
  truncatedBy?: 'bytes' | 'lines' | 'tokens';
}

/**
 * Adaptive budget shaped after OpenClaw/omp/opencode:
 *   - 16k chars for normal contexts, 32k >=100k tokens, 64k >=200k
 *   - errors get a smaller 10k-char cap
 *   - no single result may exceed 30% of context tokens
 *   - a batch may not exceed 50% of context tokens in aggregate
 * Explicit `maxOutputChars` is kept as a hard legacy override for compatibility.
 */
export function computeToolOutputBudget(input: {
  contextBudgetTokens: number;
  explicitMaxChars?: number;
  isError?: boolean;
  batchSize?: number;
}): ToolOutputBudget {
  const contextTokens = Math.max(1_024, Math.floor(input.contextBudgetTokens || 256_000));
  const explicit = input.explicitMaxChars;
  if (explicit !== undefined) {
    return {
      maxBytes: Math.max(1, Math.floor(explicit)),
      maxLines: Number.POSITIVE_INFINITY,
      maxTokens: Number.POSITIVE_INFINITY,
    };
  }

  let capChars = contextTokens >= 200_000 ? 64_000 : contextTokens >= 100_000 ? 32_000 : 16_000;
  if (input.isError) capChars = Math.min(capChars, 10_000);
  const perResultTokenCap = Math.max(128, Math.floor(contextTokens * 0.3));
  const aggregateBytes = Math.max(1, Math.floor(contextTokens * 4 * 0.5));
  const batchSize = Math.max(1, input.batchSize ?? 1);
  const perBatchShare = Math.max(1, Math.floor(aggregateBytes / batchSize));
  const maxBytes = Math.max(1, Math.min(capChars, perBatchShare));
  return {
    maxBytes,
    maxLines: 2_000,
    maxTokens: perResultTokenCap,
  };
}

function maxLinesFor(result: TruncateResult, maxLines: number): boolean {
  return Number.isFinite(maxLines) && result.originalLines > maxLines && result.omittedLines > 0;
}

/**
 * Fit text to the byte/line/token budget using `truncate-budget` (UTF-8-safe,
 * line-aware head-tail truncation). Token limits are checked with the existing
 * `gpt-tokenizer` dependency; no custom token slicing is performed.
 */
export function fitToolOutput(
  text: string,
  budget: ToolOutputBudget,
  marker: (info: TruncateInfo) => string,
  fallbackMarker = ' …[truncated]… ',
): FitToolOutputResult {
  if (!text || text.length === 0) {
    const empty = truncate('', { maxBytes: Math.max(1, budget.maxBytes), mode: 'head-tail', marker });
    return { text: '', truncResult: empty };
  }

  const run = (maxBytes: number, markerFn: (info: TruncateInfo) => string): TruncateResult =>
    truncate(text, {
      maxBytes: Math.max(1, Math.floor(maxBytes)),
      ...(Number.isFinite(budget.maxLines) ? { maxLines: Math.max(1, Math.floor(budget.maxLines)) } : {}),
      mode: 'head-tail',
      marker: markerFn,
    });

  let bytes = Math.max(1, Math.floor(budget.maxBytes));
  let result = run(bytes, marker);

  // If the detailed marker cannot fit a small budget, retry with a compact marker.
  if (result.truncated && result.markerOmitted) {
    result = run(bytes, () => fallbackMarker);
  }

  let truncatedBy: 'bytes' | 'lines' | 'tokens' | undefined;
  if (result.truncated) {
    truncatedBy = maxLinesFor(result, budget.maxLines) ? 'lines' : 'bytes';
  }

  // Token bound: shrink byte budget proportionally and re-run the library.
  if (result.truncated && Number.isFinite(budget.maxTokens)) {
    for (let i = 0; i < 4; i++) {
      const tokens = encode(result.text).length;
      if (tokens <= budget.maxTokens) break;
      const ratio = budget.maxTokens / Math.max(1, tokens);
      bytes = Math.max(1, Math.floor(bytes * ratio * 0.92));
      result = run(bytes, result.markerOmitted ? () => fallbackMarker : marker);
      if (result.markerOmitted) result = run(bytes, () => fallbackMarker);
      truncatedBy = 'tokens';
    }
  }

  return { text: result.text, truncResult: result, ...(truncatedBy ? { truncatedBy } : {}) };
}
