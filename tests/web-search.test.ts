import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/core/config.js';
import { builtinTools } from '../src/core/tools/index.js';
import { parseDuckDuckGoHtml, parseDuckDuckGoLite, webSearch, webSearchTool } from '../src/core/tools/web-search.js';
import type { ToolContext } from '../src/core/tools/types.js';
import type { ProviderProfile } from '../src/core/types.js';

interface Captured { url: string; body: string }

async function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ url: req.url ?? '', body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const saved: Record<string, string | undefined> = {};
const envKeys = ['TAVILY_API_KEY', 'BRAVE_SEARCH_API_KEY', 'BRAVE_API_KEY', 'CODESKAL_TAVILY_URL', 'CODESKAL_BRAVE_SEARCH_URL', 'CODESKAL_DUCKDUCKGO_URL'];
const cleanups: Array<() => Promise<void> | void> = [];

function resetEnv(): void {
  for (const key of envKeys) {
    if (!(key in saved)) saved[key] = process.env[key];
    delete process.env[key];
  }
}

function restoreEnv(): void {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  restoreEnv();
});

function toolCtx(): ToolContext {
  const config = defaultConfig();
  const profile: ProviderProfile = { id: 'mock', name: 'Mock', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm', models: ['m'], reasoningEffort: '' };
  return {
    cwd: process.cwd(),
    config,
    store: {} as ToolContext['store'],
    context: { skills: [], modes: [], commands: [] } as unknown as ToolContext['context'],
    profile,
    mode: { id: 'auto', name: 'Auto', description: '', permission: 'full-auto', builtin: true, source: 'builtin' },
    depth: 0,
  };
}

describe('web_search', () => {
  it('is registered as a network tool', () => {
    const tool = builtinTools.find((t) => t.name === 'web_search');
    expect(tool).toBeTruthy();
    expect(tool?.category).toBe('network');
    expect(tool?.parameters).toMatchObject({ required: ['query'] });
  });

  it('parses DuckDuckGo HTML results and unwraps redirect URLs', () => {
    const html = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=1">First <b>result</b></a>
        <a class="result__snippet" href="#">Snippet one</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://example.org/b">Second</a>
        <div class="result__snippet">Snippet two</div>
      </div>`;
    const hits = parseDuckDuckGoHtml(html);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({ url: 'https://example.com/a', title: 'First result', snippet: 'Snippet one', source: 'example.com' });
    expect(hits[1]).toMatchObject({ url: 'https://example.org/b', title: 'Second', snippet: 'Snippet two', source: 'example.org' });
  });

  it('parses DuckDuckGo lite results', () => {
    const html = `<a class="result-link" href="https://example.com/x">X title</a><td class="result-snippet">X snippet</td>`;
    expect(parseDuckDuckGoLite(html)).toEqual([{ title: 'X title', url: 'https://example.com/x', snippet: 'X snippet', source: 'example.com' }]);
  });

  it('uses Tavily when a key is configured, sends filters and formats the answer', async () => {
    resetEnv();
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answer: 'Short answer', results: [{ title: 'Doc', url: 'https://docs.example.com/a', content: 'Deep snippet' }] }));
    });
    cleanups.push(server.close);
    process.env.TAVILY_API_KEY = 'tavily-secret';
    process.env.CODESKAL_TAVILY_URL = `${server.url}/search`;
    const response = await webSearch({ query: 'node fetch timeout', maxResults: 3, freshness: 'week', site: 'docs.example.com' });
    expect(response.provider).toBe('tavily');
    expect(response.answer).toBe('Short answer');
    expect(response.hits[0]).toMatchObject({ title: 'Doc', url: 'https://docs.example.com/a', snippet: 'Deep snippet' });
    const request = JSON.parse(server.requests[0].body) as Record<string, unknown>;
    expect(request).toMatchObject({ query: 'site:docs.example.com node fetch timeout', max_results: 3, time_range: 'week', api_key: 'tavily-secret' });
  });

  it('uses Brave Search API and maps freshness to its freshness flag', async () => {
    resetEnv();
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ web: { results: [{ title: 'Brave hit', url: 'https://news.example.com/item', description: 'Brave snippet', page_age: '2026-12-01T00:00:00Z' }] } }));
    });
    cleanups.push(server.close);
    process.env.BRAVE_SEARCH_API_KEY = 'brave-secret';
    process.env.CODESKAL_BRAVE_SEARCH_URL = `${server.url}/res/v1/web/search`;
    const response = await webSearch({ query: 'release notes', maxResults: 5, freshness: 'month' });
    expect(response.provider).toBe('brave');
    expect(response.hits).toEqual([{ title: 'Brave hit', url: 'https://news.example.com/item', snippet: 'Brave snippet', source: 'news.example.com', publishedAt: '2026-12-01T00:00:00Z' }]);
    const url = new URL(server.requests[0].url, 'http://localhost');
    expect(url.searchParams.get('q')).toBe('release notes');
    expect(url.searchParams.get('count')).toBe('5');
    expect(url.searchParams.get('freshness')).toBe('pm');
  });

  it('falls back to DuckDuckGo without keys and filters excluded domains in the tool', async () => {
    resetEnv();
    const html = `
      <a class="result__a" href="https://keep.example.com/a">Keep</a><div class="result__snippet">Keep snippet</div>
      <a class="result__a" href="https://drop.example.org/b">Drop</a><div class="result__snippet">Drop snippet</div>`;
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html);
    });
    cleanups.push(server.close);
    process.env.CODESKAL_DUCKDUCKGO_URL = `${server.url}/html/`;
    const result = await webSearchTool.execute({ query: 'example', exclude_domains: ['example.org'] }, toolCtx());
    expect(result.ok).toBe(true);
    expect(result.summary).toContain('duckduckgo');
    expect(result.output).toContain('https://keep.example.com/a');
    expect(result.output).not.toContain('https://drop.example.org/b');
    const url = new URL(server.requests[0].url, 'http://localhost');
    expect(url.searchParams.get('q')).toContain('-site:example.org');
  });

  it('reports a clear failure when search is unavailable', async () => {
    resetEnv();
    const server = await startServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('unavailable');
    });
    cleanups.push(server.close);
    process.env.CODESKAL_DUCKDUCKGO_URL = `${server.url}/html/`;
    const result = await webSearchTool.execute({ query: 'anything' }, toolCtx());
    expect(result.ok).toBe(false);
    expect(result.output).toContain('DuckDuckGo: HTTP 503');
  });

  it('requires a non-empty query', async () => {
    const result = await webSearchTool.execute({ query: '   ' }, toolCtx());
    expect(result.ok).toBe(false);
  });
});
