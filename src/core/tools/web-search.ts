import { truncate } from '../util.js';
import { fail, ok, num, str } from './types.js';
import type { ToolDefinition } from './types.js';
import { htmlToText } from './shell.js';

export type WebSearchFreshness = 'any' | 'day' | 'week' | 'month' | 'year';

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  source?: string;
  publishedAt?: string;
}

export interface WebSearchResponse {
  query: string;
  provider: string;
  hits: WebSearchHit[];
  answer?: string;
  queries?: string[];
  warnings?: string[];
}

export interface WebSearchOptions {
  query: string;
  maxResults?: number;
  freshness?: WebSearchFreshness;
  site?: string;
  signal?: AbortSignal;
  /** Optional override (used by tests and settings). */
  endpoint?: string;
  apiKey?: string;
  provider?: WebSearchProvider;
}

export type WebSearchProvider = 'auto' | 'tavily' | 'brave' | 'duckduckgo';

const FRESHNESS_DAYS: Record<WebSearchFreshness, number> = { any: 0, day: 1, week: 7, month: 31, year: 366 };

function isFresh(hit: WebSearchHit, freshness: WebSearchFreshness, now = Date.now()): boolean {
  const days = FRESHNESS_DAYS[freshness];
  if (!days || !hit.publishedAt) return true;
  const time = Date.parse(hit.publishedAt);
  if (!Number.isFinite(time)) return true;
  return now - time <= days * 86_400_000;
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function withSite(query: string, site?: string): string {
  const clean = site?.trim();
  if (!clean) return query;
  return /\bsite:/i.test(query) ? query : `site:${clean} ${query}`;
}

async function fetchJson(url: string, init: RequestInit, label: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if ((error as Error).name === 'TimeoutError' || (error as Error).name === 'AbortError') throw new Error(`${label}: таймаут или отмена запроса`);
    throw new Error(`${label}: ${(error as Error).message}`);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status} ${truncate(htmlToText(text), 240)}`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label}: ответ не является JSON`);
  }
}

async function searchTavily(query: string, maxResults: number, options: WebSearchOptions, signal: AbortSignal): Promise<WebSearchResponse> {
  const apiKey = options.apiKey?.trim() || process.env.TAVILY_API_KEY?.trim();
  if (!apiKey) throw new Error('Tavily: не задан API-ключ (TAVILY_API_KEY).');
  const endpoint = options.endpoint || process.env.CODESKAL_TAVILY_URL || 'https://api.tavily.com/search';
  const body: Record<string, unknown> = {
    api_key: apiKey,
    query,
    max_results: maxResults,
    search_depth: 'basic',
    include_answer: true,
    include_raw_content: false,
  };
  const freshness = options.freshness ?? 'any';
  if (freshness !== 'any') body.time_range = freshness;
  const payload = (await fetchJson(
    endpoint,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    },
    'Tavily',
  )) as { results?: Array<Record<string, unknown>>; answer?: unknown };
  const hits: WebSearchHit[] = [];
  for (const raw of payload.results ?? []) {
    const url = cleanText(raw.url);
    if (!url) continue;
    const hit: WebSearchHit = {
      title: cleanText(raw.title) || hostOf(url) || url,
      url,
      snippet: cleanText(raw.content) || cleanText(raw.snippet),
      source: hostOf(url) || undefined,
    };
    const published = cleanText(raw.published_date) || cleanText(raw.published_at);
    if (published) hit.publishedAt = published;
    hits.push(hit);
  }
  const answer = cleanText(payload.answer);
  return { query, provider: 'tavily', hits, ...(answer ? { answer } : {}) };
}

async function searchBrave(query: string, maxResults: number, options: WebSearchOptions, signal: AbortSignal): Promise<WebSearchResponse> {
  const apiKey = options.apiKey?.trim() || process.env.BRAVE_SEARCH_API_KEY?.trim() || process.env.BRAVE_API_KEY?.trim();
  if (!apiKey) throw new Error('Brave Search: не задан API-ключ (BRAVE_SEARCH_API_KEY).');
  const base = options.endpoint || process.env.CODESKAL_BRAVE_SEARCH_URL || 'https://api.search.brave.com/res/v1/web/search';
  const url = new URL(base);
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(Math.min(20, Math.max(1, maxResults))));
  url.searchParams.set('text_decorations', 'false');
  url.searchParams.set('spellcheck', 'false');
  const freshness = options.freshness ?? 'any';
  if (freshness !== 'any') url.searchParams.set('freshness', freshness === 'day' ? 'pd' : freshness === 'week' ? 'pw' : freshness === 'month' ? 'pm' : 'py');
  const payload = (await fetchJson(
    url.href,
    {
      method: 'GET',
      headers: { accept: 'application/json', 'x-subscription-token': apiKey, 'user-agent': 'CodesSkal web_search/1.0' },
      signal,
    },
    'Brave Search',
  )) as { web?: { results?: Array<Record<string, unknown>> } };
  const hits: WebSearchHit[] = [];
  for (const raw of payload.web?.results ?? []) {
    const link = cleanText(raw.url);
    if (!link) continue;
    const hit: WebSearchHit = {
      title: cleanText(raw.title) || hostOf(link) || link,
      url: link,
      snippet: cleanText(raw.description) || cleanText(Array.isArray(raw.extra_snippets) ? String(raw.extra_snippets[0] ?? '') : ''),
      source: hostOf(link) || undefined,
    };
    if (cleanText(raw.page_age)) hit.publishedAt = cleanText(raw.page_age);
    hits.push(hit);
  }
  return { query, provider: 'brave', hits };
}

function decodeDuckUrl(raw: string): string {
  try {
    const url = new URL(raw, 'https://duckduckgo.com');
    const target = url.searchParams.get('uddg');
    if (target) return decodeURIComponent(target);
    return url.href;
  } catch {
    return raw;
  }
}

/** Parse DuckDuckGo HTML endpoint. Exported for unit tests. */
export function parseDuckDuckGoHtml(html: string): WebSearchHit[] {
  const results: WebSearchHit[] = [];
  const seen = new Set<string>();
  const anchor = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchor.exec(html))) {
    const url = decodeDuckUrl(match[1]);
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    results.push({ title: cleanText(htmlToText(match[2])) || hostOf(url) || url, url, snippet: '', source: hostOf(url) || undefined });
  }
  const snippetRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
  let index = 0;
  while ((match = snippetRe.exec(html)) && index < results.length) {
    const text = cleanText(htmlToText(match[1] ?? match[2] ?? ''));
    if (text) results[index].snippet = text;
    index++;
  }
  return results;
}

/** Parse DuckDuckGo lite endpoint (plain HTML table rows). Exported for unit tests. */
export function parseDuckDuckGoLite(html: string): WebSearchHit[] {
  const results: WebSearchHit[] = [];
  const seen = new Set<string>();
  const linkRe = /<a[^>]*class="result-link"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<td[^>]*class="result-snippet"[^>]*>([\s\S]*?)<\/td>/gi;
  const snippets: string[] = [];
  let snip: RegExpExecArray | null;
  while ((snip = snippetRe.exec(html))) snippets.push(cleanText(htmlToText(snip[1])));
  let match: RegExpExecArray | null;
  let i = 0;
  while ((match = linkRe.exec(html))) {
    const url = decodeDuckUrl(match[1]);
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    results.push({
      title: cleanText(htmlToText(match[2])) || hostOf(url) || url,
      url,
      snippet: snippets[i] ?? '',
      source: hostOf(url) || undefined,
    });
    i++;
  }
  return results;
}

async function searchDuckDuckGo(query: string, maxResults: number, options: WebSearchOptions, signal: AbortSignal): Promise<WebSearchResponse> {
  const endpoint = options.endpoint || process.env.CODESKAL_DUCKDUCKGO_URL || 'https://html.duckduckgo.com/html/';
  const url = new URL(endpoint);
  url.searchParams.set('q', query);
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      accept: 'text/html,application/xhtml+xml',
      'user-agent': 'Mozilla/5.0 (compatible; CodesSkal web_search/1.0; +local)',
    },
    signal,
  });
  if (!response.ok) throw new Error(`DuckDuckGo: HTTP ${response.status}`);
  const html = await response.text();
  let hits = parseDuckDuckGoHtml(html);
  if (!hits.length) hits = parseDuckDuckGoLite(html);
  const freshness = options.freshness ?? 'any';
  const filtered = freshness === 'any' ? hits : hits.filter((hit) => isFresh(hit, freshness));
  return { query, provider: 'duckduckgo', hits: filtered.slice(0, maxResults) };
}

function resolveProvider(options: WebSearchOptions): WebSearchProvider {
  if (options.provider && options.provider !== 'auto') return options.provider;
  if (options.apiKey || process.env.TAVILY_API_KEY) return 'tavily';
  if (process.env.BRAVE_SEARCH_API_KEY || process.env.BRAVE_API_KEY) return 'brave';
  return 'duckduckgo';
}

export async function webSearch(options: WebSearchOptions): Promise<WebSearchResponse> {
  const query = withSite(options.query.trim(), options.site);
  if (!query) throw new Error('Поисковый запрос пуст.');
  const maxResults = Math.min(20, Math.max(1, Math.trunc(options.maxResults ?? 8)));
  const timeout = AbortSignal.timeout(20_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const order: WebSearchProvider[] = resolveProvider(options) === 'tavily'
    ? ['tavily', 'brave', 'duckduckgo']
    : resolveProvider(options) === 'brave'
      ? ['brave', 'duckduckgo']
      : ['duckduckgo'];
  const warnings: string[] = [];
  for (const candidate of order) {
    try {
      const result =
        candidate === 'tavily'
          ? await searchTavily(query, maxResults, options, signal)
          : candidate === 'brave'
            ? await searchBrave(query, maxResults, options, signal)
            : await searchDuckDuckGo(query, maxResults, options, signal);
      result.hits = result.hits.slice(0, maxResults);
      if (warnings.length) result.warnings = warnings;
      return result;
    } catch (error) {
      warnings.push((error as Error).message);
    }
  }
  throw new Error(warnings.join('; ') || 'Веб-поиск не вернул результатов.');
}

export function formatWebSearch(response: WebSearchResponse): string {
  const lines: string[] = [`Поиск: ${response.query} · провайдер ${response.provider}`];
  if (response.answer) lines.push('', `Краткий ответ: ${response.answer}`);
  if (!response.hits.length) {
    lines.push('', 'Ничего не найдено.');
  } else {
    lines.push('');
    response.hits.forEach((hit, i) => {
      lines.push(`${i + 1}. ${hit.title}`);
      lines.push(`   ${hit.url}`);
      if (hit.snippet) lines.push(`   ${truncate(hit.snippet, 400)}`);
      if (hit.publishedAt) lines.push(`   Дата: ${hit.publishedAt}`);
    });
  }
  if (response.warnings?.length) lines.push('', `Предупреждения: ${response.warnings.join('; ')}`);
  return lines.join('\n');
}

export const webSearchTool: ToolDefinition = {
  name: 'web_search',
  description:
    'Search the public web and return ranked results (title, URL, snippet). Use it for fresh facts, news, docs and anything not present in the workspace; follow up with fetch_url to read a promising page. Supports Tavily (TAVILY_API_KEY) or Brave (BRAVE_SEARCH_API_KEY); DuckDuckGo HTML works without a key.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query in natural language or keywords.' },
      max_results: { type: 'integer', description: 'Number of results (1–20). Default 8.' },
      freshness: { type: 'string', enum: ['any', 'day', 'week', 'month', 'year'], description: 'Prefer recent results. Default any.' },
      site: { type: 'string', description: 'Optional domain filter, e.g. "docs.python.org".' },
      include_domains: { type: 'array', items: { type: 'string' }, description: 'Optional list of allowed domains (appended as site: filters when supported).' },
      exclude_domains: { type: 'array', items: { type: 'string' }, description: 'Optional list of domains to exclude.' },
    },
    required: ['query'],
    additionalProperties: false,
  },
  category: 'network',
  title: 'Веб-поиск',
  async execute(args, ctx) {
    const rawQuery = str(args, 'query').trim();
    if (!rawQuery) return fail('Укажи поисковый запрос.');
    const includeDomains = Array.isArray(args.include_domains) ? args.include_domains.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
    const excludeDomains = Array.isArray(args.exclude_domains) ? args.exclude_domains.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
    const site = str(args, 'site').trim() || includeDomains[0]?.trim();
    let query = rawQuery;
    if (includeDomains.length > 1) query += ' (' + includeDomains.slice(1).map((d) => `site:${d.trim()}`).join(' OR ') + ')';
    for (const domain of excludeDomains) query += ` -site:${domain.trim()}`;
    const freshnessRaw = str(args, 'freshness', 'any');
    const freshness: WebSearchFreshness = ['any', 'day', 'week', 'month', 'year'].includes(freshnessRaw) ? (freshnessRaw as WebSearchFreshness) : 'any';
    const maxResults = Math.min(20, Math.max(1, Math.trunc(num(args, 'max_results', 8))));
    const started = Date.now();
    try {
      const response = await webSearch({ query, maxResults, freshness, site: site || undefined, signal: ctx.signal });
      const filtered = excludeDomains.length
        ? { ...response, hits: response.hits.filter((hit) => !excludeDomains.some((domain) => (hit.source ?? hostOf(hit.url)).toLowerCase().endsWith(domain.trim().toLowerCase()))) }
        : response;
      const output = formatWebSearch(filtered);
      return ok(output, {
        summary: `${filtered.provider} · ${filtered.hits.length} ${filtered.hits.length === 1 ? 'результат' : 'результатов'} · ${truncate(rawQuery, 60, '…')}`,
        durationMs: Date.now() - started,
        metadata: {
          query: filtered.query,
          provider: filtered.provider,
          answer: filtered.answer,
          hits: filtered.hits,
          warnings: filtered.warnings,
        },
      });
    } catch (error) {
      return fail(`Веб-поиск не удался: ${(error as Error).message}`, { durationMs: Date.now() - started });
    }
  },
};
