import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { discoverProviderModels } from '../src/core/provider-models.js';

interface Captured {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function startMock(handler: (req: Captured, res: http.ServerResponse, url: URL) => void): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const captured: Captured = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(captured);
      handler(captured, res, new URL(req.url ?? '/', 'http://127.0.0.1'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

function json(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('provider model discovery', () => {
  it('reads OpenAI-compatible /v1/models, classifies modalities/tools and keeps valid current choices', async () => {
    const mock = await startMock((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        if (req.headers.authorization !== 'Bearer test-key') return json(res, { error: { message: 'unauthorized' } }, 401);
        return json(res, {
          object: 'list',
          data: [
            { id: 'text-embedding-3-small', object: 'model', owned_by: 'openai' },
            { id: 'gpt-4o-audio-preview', object: 'model', owned_by: 'openai', architecture: { input_modalities: ['text', 'audio'], output_modalities: ['text'] }, supported_parameters: ['tools'] },
            { id: 'gpt-4o-mini', object: 'model', owned_by: 'openai', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools'] },
            { id: 'gpt-4o', object: 'model', owned_by: 'openai', context_length: 128000, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools'] },
            { id: 'gpt-4o-realtime-preview', object: 'model', owned_by: 'openai', architecture: { input_modalities: ['text', 'audio'] } },
            { id: 'o3-mini', object: 'model', owned_by: 'openai', supported_parameters: ['tools', 'reasoning'] },
            { id: 'whisper-1', object: 'model', owned_by: 'openai' },
            { id: 'tts-1', object: 'model', owned_by: 'openai' },
            { id: 'dall-e-3', object: 'model', owned_by: 'openai' },
            { id: 'text-embedding-3-large', object: 'model', owned_by: 'openai' },
          ],
        });
      }
      return json(res, { error: 'not found' }, 404);
    });
    try {
      const result = await discoverProviderModels({ kind: 'openai-compatible', baseUrl: `${mock.url}/v1`, apiKey: 'test-key' });
      expect(result.source).toBe('openai-compatible');
      expect(result.endpoint).toBe(`${mock.url}/v1/models`);
      expect(result.ids).toHaveLength(10);
      expect(result.ids).toEqual(expect.arrayContaining(['gpt-4o', 'o3-mini', 'gpt-4o-audio-preview', 'text-embedding-3-small', 'whisper-1', 'tts-1', 'dall-e-3']));
      expect(result.textModels).toContain('gpt-4o');
      expect(result.textModels).toContain('o3-mini');
      expect(result.textModels).toContain('gpt-4o-audio-preview');
      for (const nonChat of ['text-embedding-3-small', 'text-embedding-3-large', 'whisper-1', 'tts-1', 'dall-e-3', 'gpt-4o-realtime-preview']) {
        expect(result.textModels).not.toContain(nonChat);
      }
      const byId = new Map(result.models.map((model) => [model.id, model]));
      expect(byId.get('gpt-4o')!.capabilities).toMatchObject({ chat: true, vision: true, audio: false, tools: true });
      expect(byId.get('gpt-4o')!.capabilitySource).toBe('metadata');
      expect(byId.get('gpt-4o-mini')!.capabilities.vision).toBe(true);
      expect(byId.get('gpt-4o-audio-preview')!.capabilities).toMatchObject({ chat: true, vision: false, audio: true, tools: true });
      expect(byId.get('o3-mini')!.capabilities).toMatchObject({ chat: true, reasoning: true, tools: true });
      expect(byId.get('text-embedding-3-small')!.capabilities.chat).toBe(false);
      expect(byId.get('whisper-1')!.capabilities.chat).toBe(false);
      expect(byId.get('dall-e-3')!.capabilities.chat).toBe(false);
      expect(result.recommended.model).toBe('gpt-4o');
      expect(result.visionModels).toEqual(expect.arrayContaining(['gpt-4o', 'gpt-4o-mini']));
      expect(result.visionModels).not.toContain('gpt-4o-audio-preview');
      expect(result.audioModels).toEqual(['gpt-4o-audio-preview']);
      expect(result.recommended.visionModel).toBe('gpt-4o');
      expect(result.recommended.audioModel).toBe('gpt-4o-audio-preview');
      expect(result.reasoningModels).toContain('o3-mini');
      // OpenAI-compatible with no explicit modality metadata falls back to name heuristics.
      expect(byId.get('gpt-4o-realtime-preview')!.capabilitySource).toBe('metadata'); // has input modalities

      const keep = await discoverProviderModels({
        kind: 'openai-compatible', baseUrl: `${mock.url}/v1`, apiKey: 'test-key',
        currentModel: 'o3-mini', currentVisionModel: 'gpt-4o-mini', currentAudioModel: 'gpt-4o-audio-preview',
      });
      expect(keep.recommended).toEqual({ model: 'o3-mini', visionModel: 'gpt-4o-mini', audioModel: 'gpt-4o-audio-preview' });
      const replace = await discoverProviderModels({
        kind: 'openai-compatible', baseUrl: `${mock.url}/v1`, apiKey: 'test-key',
        currentModel: 'deleted-model', currentVisionModel: 'whisper-1', currentAudioModel: 'deleted-audio',
      });
      expect(replace.recommended).toEqual({ model: 'gpt-4o', visionModel: 'gpt-4o', audioModel: 'gpt-4o-audio-preview' });
      expect(mock.requests.every((r) => r.headers.authorization === 'Bearer test-key')).toBe(true);
    } finally {
      await mock.close();
    }
  });

  it('falls back to /v1/models when /models is absent and uses heuristics when metadata is missing', async () => {
    const mock = await startMock((req, res, url) => {
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        return json(res, { data: [
          { id: 'deepseek-chat' },
          { id: 'deepseek-reasoner' },
          { id: 'qwen2.5-vl:7b' },
          { id: 'llama3.2-vision:11b' },
          { id: 'gpt-4o-mini-audio-preview' },
          { id: 'nomic-embed-text' },
          { id: 'qwen2.5-coder:7b' },
        ] });
      }
      return json(res, { error: 'not found' }, 404);
    });
    try {
      const result = await discoverProviderModels({ baseUrl: mock.url, apiKey: '' });
      expect(result.endpoint).toBe(`${mock.url}/v1/models`);
      const modelCalls = mock.requests.filter((r) => r.url.includes('/models')).map((r) => r.url);
      expect(modelCalls).toEqual(['/models', '/v1/models']);
      expect(result.models.find((m) => m.id === 'qwen2.5-vl:7b')!.capabilities.vision).toBe(true);
      expect(result.models.find((m) => m.id === 'llama3.2-vision:11b')!.capabilities.vision).toBe(true);
      expect(result.models.find((m) => m.id === 'gpt-4o-mini-audio-preview')!.capabilities.audio).toBe(true);
      expect(result.models.find((m) => m.id === 'nomic-embed-text')!.capabilities.chat).toBe(false);
      expect(result.recommended.model).toBe('deepseek-chat');
      expect(result.visionModels).toContain('qwen2.5-vl:7b');
      expect(result.visionModels).toContain('llama3.2-vision:11b');
      expect(result.audioModels).toEqual(['gpt-4o-mini-audio-preview']);
      expect(result.models.find((m) => m.id === 'deepseek-reasoner')!.capabilities.reasoning).toBe(true);
    } finally {
      await mock.close();
    }
  });

  it('uses native Ollama /api/tags and /api/show capabilities when /v1/models is unavailable', async () => {
    const mock = await startMock((req, res, url) => {
      if (req.method === 'GET' && url.pathname === '/api/tags') {
        return json(res, { models: [
          { name: 'qwen3:8b', details: { families: ['qwen3'] } },
          { name: 'gemma3:4b', details: { families: ['gemma3'] } },
          { name: 'llava:7b', details: { families: ['llama', 'clip'] } },
          { name: 'nomic-embed-text:latest', details: { families: ['nomic-bert'] } },
        ] });
      }
      if (req.method === 'POST' && url.pathname === '/api/show') {
        const wanted = String((JSON.parse(req.body) as { name?: string }).name);
        const capabilities: Record<string, string[]> = {
          'qwen3:8b': ['completion', 'tools', 'thinking'],
          'gemma3:4b': ['completion', 'vision', 'tools'],
          'llava:7b': ['completion', 'vision'],
          'nomic-embed-text:latest': ['completion', 'embedding'],
        };
        return json(res, { capabilities: capabilities[wanted] ?? [] });
      }
      return json(res, { error: 'not found' }, 404);
    });
    try {
      const result = await discoverProviderModels({ kind: 'openai-compatible', baseUrl: `${mock.url}/v1`, providerId: 'ollama' });
      expect(result.source).toBe('ollama-native');
      expect(result.endpoint).toBe(`${mock.url}/api/tags`);
      expect(result.ids).toEqual(expect.arrayContaining(['qwen3:8b', 'gemma3:4b', 'llava:7b', 'nomic-embed-text:latest']));
      const byId = new Map(result.models.map((m) => [m.id, m]));
      expect(byId.get('qwen3:8b')!.capabilities).toMatchObject({ chat: true, tools: true, reasoning: true, vision: false });
      expect(byId.get('gemma3:4b')!.capabilities).toMatchObject({ chat: true, tools: true, vision: true, reasoning: false });
      expect(byId.get('llava:7b')!.capabilities).toMatchObject({ chat: true, tools: false, vision: true });
      expect(byId.get('nomic-embed-text:latest')!.capabilities.chat).toBe(false);
      expect(byId.get('gemma3:4b')!.capabilitySource).toBe('ollama');
      expect(result.recommended.model).toBe('qwen3:8b');
      expect(result.recommended.visionModel).toBe('gemma3:4b');
      expect(result.recommended.audioModel).toBeUndefined();
      expect(mock.requests.some((r) => r.method === 'POST' && r.url === '/api/show')).toBe(true);
    } finally {
      await mock.close();
    }
  });

  it('paginates Anthropic /v1/models with x-api-key and picks the strongest Claude chat model', async () => {
    const mock = await startMock((req, res, url) => {
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        if (req.headers['x-api-key'] !== 'anthropic-key' || req.headers['anthropic-version'] !== '2023-06-01') return json(res, { error: { message: 'auth' } }, 401);
        if (url.searchParams.get('after_id') === 'claude-sonnet-4-5-20250929') {
          return json(res, { data: [{ id: 'claude-opus-4-1-20250805', display_name: 'Claude Opus 4.1', type: 'model' }], has_more: false });
        }
        return json(res, {
          data: [
            { id: 'claude-haiku-4-5-20251001', display_name: 'Claude Haiku 4.5', type: 'model' },
            { id: 'claude-sonnet-4-5-20250929', display_name: 'Claude Sonnet 4.5', type: 'model' },
          ],
          has_more: true,
          last_id: 'claude-sonnet-4-5-20250929',
        });
      }
      return json(res, { error: 'not found' }, 404);
    });
    try {
      const result = await discoverProviderModels({ kind: 'anthropic', baseUrl: mock.url, apiKey: 'anthropic-key' });
      expect(result.source).toBe('anthropic');
      expect(result.endpoint).toBe(`${mock.url}/v1/models`);
      expect(result.ids).toHaveLength(3);
      expect(result.recommended.model).toBe('claude-sonnet-4-5-20250929');
      expect(result.visionModels).toHaveLength(3);
      expect(result.recommended.visionModel).toBe('claude-sonnet-4-5-20250929');
      expect(result.audioModels).toEqual([]);
      expect(result.recommended.audioModel).toBeUndefined();
      expect(result.models.find((m) => m.id === 'claude-opus-4-1-20250805')!.name).toBe('Claude Opus 4.1');
      const modelCalls = mock.requests.filter((r) => r.url.startsWith('/v1/models'));
      expect(modelCalls).toHaveLength(2);
      expect(modelCalls.every((r) => r.headers['x-api-key'] === 'anthropic-key' && r.headers['anthropic-version'] === '2023-06-01')).toBe(true);
      expect(modelCalls[1].url).toContain('after_id=claude-sonnet-4-5-20250929');
    } finally {
      await mock.close();
    }
  });

  it('returns actionable errors for rejected keys, empty lists and bad URLs', async () => {
    const mock = await startMock((req, res, url) => {
      if (url.pathname === '/empty/models') return json(res, { data: [] });
      if (url.pathname === '/reject/models') return json(res, { error: { message: 'bad key' } }, 401);
      return json(res, { error: 'not found' }, 404);
    });
    try {
      await expect(discoverProviderModels({ baseUrl: `${mock.url}/reject`, apiKey: 'wrong' })).rejects.toThrow(/401|отклонил ключ|Проверьте API-ключ/i);
      await expect(discoverProviderModels({ baseUrl: `${mock.url}/empty`, apiKey: 'k' })).rejects.toThrow(/список моделей пуст/i);
      await expect(discoverProviderModels({ baseUrl: `${mock.url}/missing` })).rejects.toThrow(/Список моделей не найден|404/i);
      await expect(discoverProviderModels({ baseUrl: 'ftp://example.com/v1' })).rejects.toThrow(/http/i);
      await expect(discoverProviderModels({ baseUrl: 'not a url' })).rejects.toThrow(/Некорректный Base URL/i);
    } finally {
      await mock.close();
    }
  });
});
