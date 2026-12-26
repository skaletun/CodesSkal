import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AnthropicAdapter } from '../src/core/providers/anthropic.js';
import { OpenAiCompatibleAdapter } from '../src/core/providers/openai.js';
import { collectCompletion, prepareProviderRequest } from '../src/core/providers/index.js';
import { defaultConfig } from '../src/core/config.js';
import type { ProviderRequest, ProviderProfile } from '../src/core/types.js';

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function startMock(handler: (req: CapturedRequest, res: http.ServerResponse) => void): Promise<{ url: string; requests: CapturedRequest[]; close: () => Promise<void> }> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = {};
      }
      const captured: CapturedRequest = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      requests.push(captured);
      handler(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function openAiRequest(baseUrl: string, overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  const profile: ProviderProfile = {
    id: 'mock', name: 'Mock OpenAI', kind: 'openai-compatible', baseUrl, apiKey: 'secret-key', model: 'mock-model', models: ['mock-model'], reasoningEffort: '',
  };
  return {
    profile,
    model: 'mock-model',
    system: 'You are CodesSkal.',
    messages: [
      { role: 'user', content: 'Прочитай a.txt' },
      { role: 'assistant', content: 'Читаю.', toolCalls: [{ id: 'call_0', name: 'read_file', arguments: { path: 'a.txt' } }] },
      { role: 'tool', content: '1│ hello', toolCallId: 'call_0', toolName: 'read_file' },
    ],
    tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
    maxTokens: 512,
    temperature: null,
    ...overrides,
  };
}

describe('OpenAI-compatible adapter', () => {
  it('distinguishes a truncated text stream from a final CRLF-framed completion', async () => {
    const mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mock.requests.length === 1) {
        res.end('data: {"choices":[{"delta":{"content":"Partial answer"}}]}\n\n');
        return;
      }
      res.write('data: {"choices":[{"delta":{"content":"Complete answer"},"finish_reason":"stop"}]}\r');
      setTimeout(() => res.end('\n\r\n'), 20);
    });
    cleanups.push(mock.close);
    const adapter = new OpenAiCompatibleAdapter();
    const request = openAiRequest(mock.url);
    await expect(collectCompletion(adapter, request)).rejects.toThrow('Поток ответа оборвался');
    await expect(collectCompletion(adapter, request)).resolves.toMatchObject({ text: 'Complete answer', finishReason: 'stop' });
  });

  it('streams reasoning, text, multiple tool calls and usage over SSE', async () => {
    const mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      const send = (data: unknown) => res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
      send({ choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Сначала ' } }] });
      send({ choices: [{ index: 0, delta: { reasoning_content: 'прочитаю файл.' } }] });
      send({ choices: [{ index: 0, delta: { content: 'Привет, ' } }] });
      send({ choices: [{ index: 0, delta: { content: 'мир!' } }] });
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"pa' } }] } }] });
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] } }] });
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'list_files', arguments: '{}' } }] } }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      send({ choices: [], usage: { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133, prompt_tokens_details: { cached_tokens: 40 } } });
      send('[DONE]');
      res.end();
    });
    cleanups.push(mock.close);
    const adapter = new OpenAiCompatibleAdapter();
    const result = await collectCompletion(adapter, openAiRequest(`${mock.url}/v1`));
    expect(result.text).toBe('Привет, мир!');
    expect(result.reasoning).toBe('Сначала прочитаю файл.');
    expect(result.toolCalls).toEqual([
      { id: 'call_1', name: 'read_file', arguments: { path: 'a.txt' } },
      { id: 'call_2', name: 'list_files', arguments: {} },
    ]);
    expect(result.usage).toMatchObject({ inputTokens: 111, outputTokens: 22, totalTokens: 133, cachedTokens: 40 });
    expect(result.finishReason).toBe('tool_calls');

    expect(mock.requests).toHaveLength(1);
    const sent = mock.requests[0];
    expect(sent.url).toBe('/v1/chat/completions');
    expect(sent.headers.authorization).toBe('Bearer secret-key');
    expect(sent.body.model).toBe('mock-model');
    expect(sent.body.stream).toBe(true);
    expect(sent.body.max_tokens).toBe(512);
    expect(sent.body).not.toHaveProperty('temperature');
    const messages = sent.body.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ role: 'system', content: 'You are CodesSkal.' });
    expect(messages[2]).toMatchObject({ role: 'assistant', content: 'Читаю.' });
    expect((messages[2].tool_calls as Array<Record<string, unknown>>)[0]).toMatchObject({ id: 'call_0', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } });
    expect(messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_0', content: '1│ hello' });
    expect(sent.body.tool_choice).toBe('auto');
    expect((sent.body.tools as Array<Record<string, unknown>>)[0]).toMatchObject({ type: 'function', function: { name: 'read_file' } });
  });

  it('retries with max_completion_tokens and without stream_options when a gateway rejects them', async () => {
    const mock = await startMock((req, res) => {
      if (mock.requests.length === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported parameter: max_tokens. Use max_completion_tokens instead.' } }));
        return;
      }
      if (mock.requests.length === 2) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stream_options is not supported by this provider' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cleanups.push(mock.close);
    const adapter = new OpenAiCompatibleAdapter();
    const result = await collectCompletion(adapter, openAiRequest(mock.url));
    expect(result.text).toBe('ok');
    expect(mock.requests).toHaveLength(3);
    expect(mock.requests[0].body).toHaveProperty('max_tokens');
    expect(mock.requests[0].body).toHaveProperty('stream_options');
    expect(mock.requests[1].body).toHaveProperty('max_completion_tokens', 512);
    expect(mock.requests[1].body).not.toHaveProperty('max_tokens');
    expect(mock.requests[1].body).toHaveProperty('stream_options');
    expect(mock.requests[2].body).not.toHaveProperty('stream_options');
    expect(mock.requests[2].body).toHaveProperty('max_completion_tokens', 512);
  });

  it('handles non-stream JSON responses and descriptive HTTP errors', async () => {
    const mock = await startMock((req, res) => {
      if (req.url?.includes('/bad/')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Целый ответ', reasoning_content: 'Ход мысли', tool_calls: [{ id: 'x', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }));
    });
    cleanups.push(mock.close);
    const adapter = new OpenAiCompatibleAdapter();
    const result = await collectCompletion(adapter, openAiRequest(mock.url));
    expect(result.text).toBe('Целый ответ');
    expect(result.reasoning).toBe('Ход мысли');
    expect(result.toolCalls[0]).toMatchObject({ id: 'x', name: 'read_file', arguments: { path: 'README.md' } });
    expect(result.usage).toMatchObject({ totalTokens: 15 });

    const badReq = openAiRequest(`${mock.url}/bad`);
    await expect(collectCompletion(adapter, badReq)).rejects.toThrow(/401.*Incorrect API key provided.*Проверьте API-ключ/s);
  });

  it('materialises local image and audio parts into multimodal content blocks', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-parts-'));
    const png = path.join(dir, 'a.png');
    const wav = path.join(dir, 'b.wav');
    fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a', 'hex'));
    fs.writeFileSync(wav, Buffer.from('524946460000000057415645', 'hex'));
    const mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'вижу' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cleanups.push(mock.close);
    const config = defaultConfig();
    const request = openAiRequest(mock.url, {
      messages: [{
        role: 'user',
        content: 'Что на картинке и что в аудио?',
        parts: [
          { type: 'image', path: png, mimeType: 'image/png' },
          { type: 'audio', path: wav, mimeType: 'audio/wav', format: 'wav' },
        ],
      }],
    });
    const prepared = await prepareProviderRequest(request, config);
    const result = await collectCompletion(new OpenAiCompatibleAdapter(), prepared);
    expect(result.text).toBe('вижу');
    const messages = mock.requests[0].body.messages as Array<{ role: string; content: unknown }>;
    const content = messages[1].content as Array<Record<string, unknown>>;
    expect(content[0]).toMatchObject({ type: 'text', text: 'Что на картинке и что в аудио?' });
    expect(content[1]).toMatchObject({ type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } });
    expect(content[2]).toMatchObject({ type: 'input_audio', input_audio: { format: 'wav' } });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('Anthropic adapter', () => {
  it('surfaces a stream cut off during ordinary text without an end marker', async () => {
    const mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Partial answer"}}\n\n');
    });
    cleanups.push(mock.close);
    const request = openAiRequest(mock.url);
    await expect(collectCompletion(new AnthropicAdapter(), { ...request, profile: { ...request.profile, kind: 'anthropic' } })).rejects.toThrow('Поток ответа оборвался');
  });

  it('keeps the IDs of malformed tool arguments and continues decoding sibling calls', async () => {
    const mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      send({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bad', name: 'write_file', input: {} } });
      send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"content":"unfinished' } });
      send({ type: 'content_block_stop', index: 0 });
      send({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_good', name: 'read_file', input: { path: 'README.md' } } });
      send({ type: 'content_block_stop', index: 1 });
      send({ type: 'message_delta', delta: { stop_reason: 'tool_use' } });
      send({ type: 'message_stop' });
      res.end();
    });
    cleanups.push(mock.close);
    const request = openAiRequest(mock.url);
    const result = await collectCompletion(new AnthropicAdapter(), { ...request, profile: { ...request.profile, kind: 'anthropic' } });
    expect(result.toolCalls).toEqual([
      { id: 'toolu_bad', name: 'write_file', arguments: {}, argumentError: true },
      { id: 'toolu_good', name: 'read_file', arguments: { path: 'README.md' } },
    ]);
  });

  it('streams thinking, text, tool_use input_json deltas and usage; converts messages and tools', async () => {
    const mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send('message_start', { type: 'message_start', message: { usage: { input_tokens: 90, output_tokens: 1, cache_read_input_tokens: 20 } } });
      send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
      send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Размышляю.' } });
      send('content_block_stop', { type: 'content_block_stop', index: 0 });
      send('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Смотрю ' } });
      send('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'файл.' } });
      send('content_block_stop', { type: 'content_block_stop', index: 1 });
      send('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } });
      send('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } });
      send('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"src/a.ts"}' } });
      send('content_block_stop', { type: 'content_block_stop', index: 2 });
      send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 33 } });
      send('message_stop', { type: 'message_stop' });
      res.end();
    });
    cleanups.push(mock.close);
    const profile: ProviderProfile = { id: 'anthropic-mock', name: 'Anthropic Mock', kind: 'anthropic', baseUrl: mock.url, apiKey: 'anthropic-key', model: 'claude-test', models: ['claude-test'], reasoningEffort: 'high' };
    const request: ProviderRequest = {
      profile,
      model: 'claude-test',
      system: 'Ты — CodesSkal.',
      messages: [
        { role: 'user', content: 'Прочитай файл' },
        { role: 'assistant', content: 'Читаю.', toolCalls: [{ id: 'toolu_0', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
        { role: 'tool', content: '1│ export const x = 1;', toolCallId: 'toolu_0', toolName: 'read_file' },
        { role: 'user', content: 'Медиа из результата инструмента view_image', parts: [{ type: 'image', dataUrl: 'data:image/png;base64,aGVsbG8=', mimeType: 'image/png' }, { type: 'text', text: 'Медиа из результата инструмента view_image' }] },
      ],
      tools: [{ name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
      maxTokens: 1024,
    };
    const result = await collectCompletion(new AnthropicAdapter(), request);
    expect(result.text).toBe('Смотрю файл.');
    expect(result.reasoning).toBe('Размышляю.');
    expect(result.toolCalls).toEqual([{ id: 'toolu_1', name: 'read_file', arguments: { path: 'src/a.ts' } }]);
    expect(result.usage).toMatchObject({ inputTokens: 90, outputTokens: 33, totalTokens: 123, cachedTokens: 20 });
    expect(result.finishReason).toBe('tool_use');

    const sent = mock.requests[0];
    expect(sent.url).toBe('/v1/messages');
    expect(sent.headers['x-api-key']).toBe('anthropic-key');
    expect(sent.headers['anthropic-version']).toBe('2023-06-01');
    expect(sent.body.model).toBe('claude-test');
    expect(sent.body.system).toBe('Ты — CodesSkal.');
    expect(sent.body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect(sent.body).not.toHaveProperty('temperature');
    expect(sent.body.max_tokens).toBeGreaterThan(8192);
    expect(sent.body.tools).toEqual([{ name: 'read_file', description: 'Read file', input_schema: request.tools[0].parameters }]);
    const messages = sent.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    // user → assistant(tool_use) → merged user(tool_result + image + text)
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[1].content).toEqual([
      { type: 'text', text: 'Читаю.' },
      { type: 'tool_use', id: 'toolu_0', name: 'read_file', input: { path: 'src/a.ts' } },
    ]);
    expect(messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_0', content: [{ type: 'text', text: '1│ export const x = 1;' }] });
    expect(messages[2].content[1]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } });
    expect(messages[2].content.some((b) => b.type === 'text' && b.text === 'Медиа из результата инструмента view_image')).toBe(true);
  });

  it('surfaces Anthropic error events and non-OK HTTP responses', async () => {
    const mock = await startMock((req, res) => {
      if (req.url?.includes('/v1/messages')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');
        res.end();
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    });
    cleanups.push(mock.close);
    const profile: ProviderProfile = { id: 'a', name: 'Anthropic', kind: 'anthropic', baseUrl: mock.url, apiKey: 'bad', model: 'claude-test', models: [] };
    await expect(collectCompletion(new AnthropicAdapter(), { profile, model: 'claude-test', system: '', messages: [{ role: 'user', content: 'hi' }], tools: [] })).rejects.toThrow(/Overloaded/);
    const httpMock = await startMock((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    });
    cleanups.push(httpMock.close);
    await expect(collectCompletion(new AnthropicAdapter(), { profile: { ...profile, baseUrl: httpMock.url }, model: 'claude-test', system: '', messages: [{ role: 'user', content: 'hi' }], tools: [] })).rejects.toThrow(/invalid x-api-key.*Проверьте API-ключ/s);
  });
});
