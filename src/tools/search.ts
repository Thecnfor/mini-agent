import { load } from 'cheerio';
import { z } from 'zod';
import { getSearchBackendLabel, isDeepSeekConfig } from '../llm/provider-detection.js';
import { ToolError } from './errors.js';
import type { ToolDefinition } from './types.js';

export { getSearchBackendLabel, isDeepSeekConfig };

export interface SearchToolConfig {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  content?: string;
}

function stripHtml(raw: string): string {
  return load(raw).text().replace(/\s+/g, ' ').trim();
}

function unwrapDuckDuckGoUrl(href: string): string {
  const normalized = href.trim().startsWith('//') ? `https:${href.trim()}` : href.trim();
  try {
    const parsed = new URL(normalized);
    if (parsed.hostname.includes('duckduckgo.com') && parsed.pathname.startsWith('/l/')) {
      const uddg = parsed.searchParams.get('uddg');
      if (uddg) return uddg;
    }
    return normalized;
  } catch {
    return href.trim();
  }
}

function resolveDeepSeekSearchEndpoint(baseURL?: string): string {
  const cleaned = (baseURL?.trim() || 'https://api.deepseek.com').replace(/\/+$/, '');
  if (cleaned.endsWith('/v1')) {
    return `${cleaned}/tools/search`;
  }
  return `${cleaned}/v1/tools/search`;
}

function extractItemsArray(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== 'object') return [];
  const obj = json as Record<string, unknown>;
  if (Array.isArray(obj.results)) return obj.results;
  if (Array.isArray(obj.web_pages)) return obj.web_pages;
  if (Array.isArray(obj.items)) return obj.items;
  if (Array.isArray(obj.data)) return obj.data;
  if (obj.data && typeof obj.data === 'object') {
    const nested = obj.data as Record<string, unknown>;
    if (Array.isArray(nested.results)) return nested.results;
    if (Array.isArray(nested.web_pages)) return nested.web_pages;
    if (Array.isArray(nested.items)) return nested.items;
  }
  return [];
}

async function searchWithDeepSeek(
  query: string,
  limit: number,
  detailed: boolean,
  config: { apiKey: string; baseURL?: string },
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const endpoint = resolveDeepSeekSearchEndpoint(config.baseURL);
  const resp = await fetchFn(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      count: limit,
      need_content: detailed,
    }),
    signal,
  });

  if (!resp.ok) {
    throw new Error(`DeepSeek search HTTP ${resp.status}`);
  }

  const json: unknown = await resp.json();
  const rawItems = extractItemsArray(json);
  const results: WebSearchResultItem[] = [];

  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const url =
      typeof rec.url === 'string'
        ? rec.url.trim()
        : typeof rec.link === 'string'
          ? rec.link.trim()
          : '';
    const snippet =
      typeof rec.snippet === 'string'
        ? rec.snippet.trim()
        : typeof rec.summary === 'string'
          ? rec.summary.trim()
          : typeof rec.description === 'string'
            ? rec.description.trim()
            : '';
    const content = typeof rec.content === 'string' ? rec.content.trim() : undefined;

    if (!title && !url && !snippet) continue;
    results.push({
      title: title || url || 'Untitled',
      url,
      snippet: snippet || (content ? content.slice(0, 180) : ''),
      ...(content ? { content } : {}),
    });
    if (results.length >= limit) break;
  }

  return results;
}

async function searchWithDuckDuckGo(
  query: string,
  limit: number,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const resp = await fetchFn(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; mini-agent/0.1; +https://github.com)',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    signal,
  });

  if (!resp.ok) {
    throw new Error(`DuckDuckGo search HTTP ${resp.status}`);
  }

  const html = await resp.text();
  const $ = load(html);
  const links = $('a.result__a');
  const snippets = $('.result__snippet');
  const results: WebSearchResultItem[] = [];

  links.each((i, el) => {
    if (results.length >= limit) return false;
    const anchor = $(el);
    const href = anchor.attr('href') ?? '';
    const title = anchor.text().replace(/\s+/g, ' ').trim();
    const unwrapped = unwrapDuckDuckGoUrl(href);
    const snippet = snippets.eq(i).text().replace(/\s+/g, ' ').trim();
    results.push({
      title: title || unwrapped,
      url: unwrapped,
      snippet,
    });
    return true;
  });

  return results;
}

async function searchWithWikipedia(
  query: string,
  limit: number,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const lang = /[\u4e00-\u9fff]/.test(query) ? 'zh' : 'en';
  const url =
    `https://${lang}.wikipedia.org/w/api.php` +
    `?action=query&list=search&srsearch=${encodeURIComponent(query)}` +
    `&srlimit=${encodeURIComponent(String(limit))}&format=json&utf8=1`;

  const resp = await fetchFn(url, {
    headers: {
      'User-Agent': 'mini-agent/0.1 (web search fallback)',
    },
    signal,
  });

  if (!resp.ok) {
    throw new Error(`Wikipedia search HTTP ${resp.status}`);
  }

  const json = (await resp.json()) as {
    query?: { search?: Array<{ title?: string; snippet?: string }> };
  };
  const hits = json.query?.search ?? [];

  return hits.slice(0, limit).map((hit) => {
    const title = hit.title ?? 'Untitled';
    return {
      title,
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
      snippet: stripHtml(hit.snippet ?? ''),
    };
  });
}

export const searchInputSchema = z.object({
  query: z.string().trim().min(1).max(200).describe('Keywords or natural language web search query.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(5)
    .default(3)
    .describe('Maximum number of matching web results to return (1-5).'),
  detail: z
    .enum(['concise', 'detailed'])
    .default('concise')
    .describe('Return concise snippets (default) or fuller excerpts when supported.'),
});

export function createSearchTool(config?: SearchToolConfig): ToolDefinition<typeof searchInputSchema> {
  const fetchFn = config?.fetchImpl ?? globalThis.fetch;
  const backendLabel = getSearchBackendLabel(config);
  const canUseDeepSeek = Boolean(config?.apiKey?.trim()) && isDeepSeekConfig(config);

  return {
    name: 'search',
    description:
      backendLabel === 'DeepSeek Search'
        ? 'Searches the live web via DeepSeek native Search API (with automatic public web fallback) for up-to-date facts, documentation, news, and templates. Set detail="concise" by default to save context tokens.'
        : 'Searches the live web (DuckDuckGo / Wikipedia) for up-to-date facts, documentation, news, and templates. Set detail="concise" by default to save context tokens.',
    inputSchema: searchInputSchema,
    sideEffect: 'read',
    idempotency: 'natural',
    idempotent: true,
    untrustedOutput: true,
    timeoutMs: 12_000,
    maxOutputChars: 2_800,
    maxAutoRetries: 1,
    async execute(input, ctx) {
      const detailed = input.detail === 'detailed';
      const errors: string[] = [];
      let succeededOnce = false;
      let usedProvider: 'deepseek' | 'duckduckgo' | 'wikipedia' | 'none' = 'none';
      let results: WebSearchResultItem[] = [];

      const tryProvider = async (
        name: 'deepseek' | 'duckduckgo' | 'wikipedia',
        fn: () => Promise<WebSearchResultItem[]>,
      ): Promise<boolean> => {
        try {
          const items = await fn();
          succeededOnce = true;
          if (items.length > 0) {
            usedProvider = name;
            results = items;
            return true;
          }
          return false;
        } catch (err) {
          if (ctx.signal.aborted) {
            throw err;
          }
          errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      };

      let found = false;
      if (canUseDeepSeek && config?.apiKey) {
        found = await tryProvider('deepseek', () =>
          searchWithDeepSeek(
            input.query,
            input.limit,
            detailed,
            { apiKey: config.apiKey!, baseURL: config.baseURL },
            fetchFn,
            ctx.signal,
          ),
        );
      }

      if (!found) {
        found = await tryProvider('duckduckgo', () =>
          searchWithDuckDuckGo(input.query, input.limit, fetchFn, ctx.signal),
        );
      }

      if (!found) {
        await tryProvider('wikipedia', () =>
          searchWithWikipedia(input.query, input.limit, fetchFn, ctx.signal),
        );
      }

      if (!succeededOnce && errors.length > 0) {
        throw new ToolError(
          'UPSTREAM_TRANSIENT',
          `WEB_SEARCH_FAILED: All search providers failed (${errors.join('; ')}).`,
          { retryable: true, hint: 'Temporary search provider failure; retry with simpler keywords.' },
        );
      }

      if (results.length === 0) {
        return {
          data: { provider: usedProvider, query: input.query, results: [] },
          text: `No web results found for "${input.query}". Try broader or alternative keywords.`,
        };
      }

      const formatted = results.map((item, idx) => {
        const lines = [`${idx + 1}. ${item.title}`];
        if (item.url) lines.push(`   ${item.url}`);
        if (item.snippet) lines.push(`   ${item.snippet}`);
        if (detailed && item.content && item.content !== item.snippet) {
          lines.push(`   ${item.content.slice(0, 400)}`);
        }
        return lines.join('\n');
      });

      return {
        data: {
          provider: usedProvider,
          query: input.query,
          results,
        },
        text: formatted.join('\n'),
      };
    },
  };
}

export const searchTool = createSearchTool();
