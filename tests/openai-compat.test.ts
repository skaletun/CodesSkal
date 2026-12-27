import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAiCompatibleAdapter, loadRequestDialect, sanitizeOpenAiMessages } from '../src/core/providers/openai.js';
import { collectCompletion } from '../src/core/providers/index.js';
import { fastServiceTier } from '../src/core/providers/speed.js';
import { quickCompletion } from '../src/core/agent.js';
import { ComputerController, type DesktopRect } from '../src/core/computer.js';
import { computerUseTool, normalizeComputerToolAction, setComputerUseControllerFactory, type ComputerUseControllerLike } from '../src/core/tools/computer.js';
import { builtinTools } from '../src/core/tools/index.js';
import { defaultConfig } from '../src/core/config.js';
import type { ProviderAdapter, ProviderDelta, ProviderProfile, ProviderRequest, ComputerAction, ToolResult } from '../src/core/types.js';
import type { ToolContext } from '../src/core/tools/types.js';

interface Captured { body: Record<string, unknown>; url: string; headers: http.IncomingHttpHeaders }

async function startMock(handler: (req: Captured, res: http.ServerResponse) => void): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>; } catch { /* empty */ }
      const captured = { body, url: req.url ?? '', headers: req.headers };
      requests.push(captured);
      handler(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function sseOk(res: http.ServerResponse, text = 'ok'): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const savedHome = process.env.CODESKAL_HOME;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  if (savedHome === undefined) delete process.env.CODESKAL_HOME; else process.env.CODESKAL_HOME = savedHome;
});
function tempHome(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-request-dialect-'));
  process.env.CODESKAL_HOME = root;
  cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ } });
  return root;
}

function request(baseUrl: string, profileOverrides: Partial<ProviderProfile> = {}, overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  const profile: ProviderProfile = { id: 'mock', name: 'Mock Gateway', kind: 'openai-compatible', baseUrl, apiKey: 'secret-key', model: 'mock-model', models: ['mock-model'], reasoningEffort: '', ...profileOverrides };
  return {
    profile,
    model: profile.model,
    system: 'System',
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [],
    maxTokens: 512,
    temperature: null,
    ...overrides,
  };
}

describe('OpenAI-compatible automatic request adaptation', () => {
  it('only offers fast processing on documented endpoints or opted-in gateways', () => {
    const profile = request('https://api.openai.com/v1').profile;
    expect(fastServiceTier(profile, 'gpt-5.4-2026-03-05')).toBe('fast');
    expect(fastServiceTier(profile, 'gpt-5.4-mini')).toBeUndefined();
    expect(fastServiceTier({ ...profile, baseUrl: 'https://api.openai.com.example.net' }, 'gpt-5.4')).toBeUndefined();
    expect(fastServiceTier({ ...profile, baseUrl: 'https://openrouter.ai/api/v1' }, 'openai/gpt-5.4')).toBe('priority');
    expect(fastServiceTier({ ...profile, baseUrl: 'https://gateway.example', fastServiceTier: 'fast' }, 'coding-model')).toBe('fast');
  });

  it('requests the selected service tier and reports the tier the provider actually used', async () => {
    tempHome();
    const mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"service_tier":"default","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    cleanups.push(mock.close);
    const adapter = new OpenAiCompatibleAdapter();
    const deltas = [];
    for await (const delta of adapter.stream(request(mock.url, {}, { serviceTier: 'priority' }))) deltas.push(delta);
    expect(deltas).toContainEqual({ type: 'service_tier', tier: 'default' });
    expect(mock.requests[0].body).toHaveProperty('service_tier', 'priority');
    await collectCompletion(adapter, request(mock.url, {}, { serviceTier: 'default' }));
    expect(mock.requests[1].body).toHaveProperty('service_tier', 'default');
    await collectCompletion(adapter, request(mock.url));
    expect(mock.requests[2].body).not.toHaveProperty('service_tier');
  });

  it('surfaces a rejected fast tier without silently retrying at another tier', async () => {
    tempHome();
    const mock = await startMock((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { param: 'service_tier', message: 'Fast tier is unsupported' } }));
    });
    cleanups.push(mock.close);
    await expect(collectCompletion(new OpenAiCompatibleAdapter(), request(mock.url, {}, { serviceTier: 'priority' }))).rejects.toThrow('Fast tier is unsupported');
    expect(mock.requests).toHaveLength(1);
  });

  it('repairs interrupted tool turns and orphan tool results before sending', () => {
    const input = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'Работаю', tool_calls: [
        { id: 'a', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        { type: 'function', function: { name: 'run_command', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'a', content: 'ok' },
      { role: 'tool', tool_call_id: 'ghost', content: 'orphan' },
      { role: 'user', content: 'Ты здесь?' },
    ];
    const { messages, repaired } = sanitizeOpenAiMessages(input as Array<Record<string, unknown>>);
    expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'user']);
    expect(messages[4]).toMatchObject({ role: 'tool', content: expect.stringContaining('прерван') });
    expect((messages[4].tool_call_id as string).startsWith('call_repaired_')).toBe(true);
    expect(repaired).toBeGreaterThanOrEqual(2);
    // A dangling tool call at the very end is closed as well.
    const tail = sanitizeOpenAiMessages([{ role: 'user', content: 'go' }, { role: 'assistant', content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 't', arguments: '{}' } }] }]);
    expect(tail.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'x' });
  });

  it('sends a valid interrupted-turn history to the gateway (TookenClub regression)', async () => {
    tempHome();
    const mock = await startMock((_req, res) => sseOk(res, 'Живой.'));
    cleanups.push(mock.close);
    const adapter = new OpenAiCompatibleAdapter();
    const result = await collectCompletion(adapter, request(mock.url, {}, {
      messages: [
        { role: 'user', content: 'Открой loopMIDI' },
        { role: 'assistant', content: 'Запускаю…', toolCalls: [{ id: 'call_a', name: 'run_command', arguments: { command: 'start loopMIDI' } }, { id: 'call_b', name: 'read_file', arguments: { path: 'x' } }] },
        { role: 'tool', toolCallId: 'call_a', toolName: 'run_command', content: 'done' },
        { role: 'user', content: 'Что завис?' },
      ],
    }));
    expect(result.text).toBe('Живой.');
    const sent = mock.requests[0].body.messages as Array<Record<string, unknown>>;
    const assistantIndex = sent.findIndex((m) => m.role === 'assistant');
    expect(sent[assistantIndex + 1]).toMatchObject({ role: 'tool', tool_call_id: 'call_a', content: 'done' });
    expect(sent[assistantIndex + 2]).toMatchObject({ role: 'tool', tool_call_id: 'call_b', content: expect.stringContaining('прерван') });
    expect(sent[assistantIndex + 3]).toMatchObject({ role: 'user', content: 'Что завис?' });
  });

  it('learns unsupported parameters from a strict gateway and remembers them next time', async () => {
    tempHome();
    const mock = await startMock((req, res) => {
      if (mock.requests.length === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temperature is not supported for this model', param: 'temperature', error_code: 'unsupported_parameter' } }));
        return;
      }
      if (mock.requests.length === 2 && 'reasoning_effort' in req.body) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort', param: 'reasoning_effort' } }));
        return;
      }
      sseOk(res, 'ok');
    });
    cleanups.push(mock.close);
    const profile = { reasoningEffort: 'high' as const };
    const first = await collectCompletion(new OpenAiCompatibleAdapter(), request(mock.url, profile, { temperature: 0.5 }));
    expect(first.text).toBe('ok');
    expect(mock.requests.map((r) => Object.keys(r.body))).toEqual([
      expect.arrayContaining(['temperature', 'reasoning_effort']),
      expect.arrayContaining(['reasoning_effort']),
      expect.arrayContaining(['max_tokens', 'stream_options']),
    ]);
    expect(mock.requests[1].body).not.toHaveProperty('temperature');
    expect(mock.requests[2].body).not.toHaveProperty('reasoning_effort');
    const learned = loadRequestDialect(mock.url, 'mock-model');
    expect(learned).toMatchObject({ temperature: false, reasoningEffort: false });
    // Second request starts from the learned dialect: no temperature/reasoning_effort, no extra retries.
    const before = mock.requests.length;
    await collectCompletion(new OpenAiCompatibleAdapter(), request(mock.url, profile, { temperature: 0.5 }));
    expect(mock.requests).toHaveLength(before + 1);
    expect(mock.requests.at(-1)!.body).not.toHaveProperty('temperature');
    expect(mock.requests.at(-1)!.body).not.toHaveProperty('reasoning_effort');
  });

  it('does not misinterpret a generic error that merely mentions max_tokens', async () => {
    tempHome();
    const mock = await startMock((req, res) => {
      if (mock.requests.length === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Параметры запроса не подходят выбранной модели. Проверьте формат, размер контекста, max_tokens и возможности модели.', param: 'messages[154]', error_code: 'interrupted_tool_turn' } }));
        return;
      }
      sseOk(res, 'ok');
    });
    cleanups.push(mock.close);
    const result = await collectCompletion(new OpenAiCompatibleAdapter(), request(mock.url, { reasoningEffort: 'medium' }, { temperature: 0.2 }));
    expect(result.text).toBe('ok');
    // Specific token parameter must stay max_tokens until the model actually rejects it.
    expect(mock.requests[1].body).toHaveProperty('max_tokens', 512);
    expect(mock.requests[1].body).not.toHaveProperty('max_completion_tokens');
    // Other optional knobs may be shed by the generic fallback.
    expect(mock.requests).toHaveLength(2);
    expect(mock.requests[1].body).not.toHaveProperty('temperature');
  });

  it('retries compaction once with reasoning disabled when a reasoning model returns an empty summary', async () => {
    const seen: Array<{ reasoningEffort: string | undefined; maxTokens: number | undefined; system: string }> = [];
    const factory = (_profile: ProviderProfile): ProviderAdapter => ({
      async *stream(req): AsyncGenerator<ProviderDelta> {
        seen.push({ reasoningEffort: req.profile.reasoningEffort, maxTokens: req.maxTokens, system: req.system });
        if (seen.length === 1) yield { type: 'reasoning', delta: 'Долгие размышления…' };
        else yield { type: 'text', delta: '## Цель\nГотовое резюме.' };
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
        yield { type: 'done', finishReason: 'stop' };
      },
    });
    const config = defaultConfig();
    const profile: ProviderProfile = { id: 'r', name: 'Reasoner', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', apiKey: 'x', model: 'reasoner', models: ['reasoner'], reasoningEffort: 'medium' };
    const res = await quickCompletion({ config, adapterFactory: factory }, { profile, system: 'Сожми', messages: [{ role: 'user', content: 'История' }], maxTokens: 2400, purpose: 'compact' });
    expect(res.text).toContain('Готовое резюме');
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ reasoningEffort: 'medium', maxTokens: 2400 });
    expect(seen[1].reasoningEffort).toBe('');
    expect(seen[1].maxTokens).toBe(4800);
    expect(seen[1].system).toContain('не трать ответ на рассуждения');
    expect(res.usage?.totalTokens).toBe(30);
  });
});

describe('ComputerUse tool for ordinary sessions', () => {
  class FakeToolComputer implements ComputerUseControllerLike {
    executed: ComputerAction[] = [];
    failOn?: string;
    configure(): void {}
    async screenInfo() { return { width: 1920, height: 1080 }; }
    async execute(action: ComputerAction) {
      if (this.failOn === action.type) throw new Error('synthetic failure');
      this.executed.push(action);
    }
    async capture() {
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      return { dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`, base64: jpeg.toString('base64'), jpeg, screenWidth: 1920, screenHeight: 1080, width: 1368, height: 770, capturedAt: new Date().toISOString() };
    }
  }
  function context(sessionId?: string): ToolContext {
    const config = defaultConfig();
    return { cwd: os.tmpdir(), sessionId, config, mode: { id: 'agent', name: 'Agent', description: '', permission: 'ask', systemPrompt: '' }, profile: config.profiles.deepseek!, depth: 0 } as unknown as ToolContext;
  }
  it('normalises Claude/UI-TARS style action aliases into ComputerUse actions', () => {
    expect(builtinTools.some((tool) => tool.name === 'computer_use' && tool.title === 'ComputerUse')).toBe(true);
    expect(normalizeComputerToolAction({ type: 'left_click', x: '500', y: 250 })).toMatchObject({ type: 'click', x: 500, y: 250 });
    expect(normalizeComputerToolAction({ action: 'input', text: 'Привет' })).toEqual({ type: 'type', text: 'Привет' });
    expect(normalizeComputerToolAction({ type: 'shortcut', keys: 'CTRL + C' })).toMatchObject({ type: 'hotkey', keys: ['CTRL', 'C'] });
    expect(normalizeComputerToolAction({ type: 'press_key', key: 'ENTER' })).toMatchObject({ type: 'key', key: 'ENTER' });
    expect(normalizeComputerToolAction({ action: 'scroll_down', amount: '4', x: 500, y: 500 })).toMatchObject({ type: 'scroll', direction: 'down', amount: 4, x: 500, y: 500 });
    expect(normalizeComputerToolAction({ type: 'click', x: 'unknown', y: null })).toBeUndefined();
    expect(normalizeComputerToolAction('unknown')).toBeUndefined();
  });
  it('executes a batch of real actions quickly and returns a fresh screenshot as attached media', async () => {
    tempHome();
    const fake = new FakeToolComputer();
    setComputerUseControllerFactory(() => fake);
    cleanups.push(() => setComputerUseControllerFactory(() => new ComputerController()));
    const progress: string[] = [];
    const result: ToolResult = await computerUseTool.execute({
      actions: [
        { type: 'click', x: 500, y: 500 },
        { type: 'type', text: 'Привет' },
        { type: 'key', key: 'ENTER' },
      ],
      settle_ms: 0,
    }, { ...context(), progress: (message) => progress.push(message) });
    expect(result.ok).toBe(true);
    expect(fake.executed.map((a) => a.type)).toEqual(['click', 'type', 'key']);
    expect(progress).toContain('Вводит текст (2/3)');
    expect(progress.at(-1)).toBe('Снимает экран');
    expect(progress.join('\n')).not.toContain('Привет');
    expect(result.output).toContain('ComputerUse выполнил 3 из 3');
    expect(result.summary).toContain('ComputerUse');
    expect(result.media).toHaveLength(1);
    const part = result.media![0];
    expect(part.type).toBe('image');
    if (part.type === 'image') expect(fs.existsSync(part.path!)).toBe(true);
    expect(result.metadata).toMatchObject({ tool: 'ComputerUse', mode: 'act', executed: 3, requested: 3, screen: { width: 1920, height: 1080 } });
  });

  it('reports the completed actions when the user stops the batch', async () => {
    const stop = new AbortController();
    const fake = new class extends FakeToolComputer {
      async execute(action: ComputerAction) {
        await super.execute(action);
        stop.abort();
      }
    }();
    setComputerUseControllerFactory(() => fake);
    cleanups.push(() => setComputerUseControllerFactory(() => new ComputerController()));
    const result = await computerUseTool.execute({ actions: [{ type: 'click' }, { type: 'click' }] },
      { ...context(), signal: stop.signal });
    expect(fake.executed).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(result.metadata).toMatchObject({ cancelled: true, executed: 1, requested: 2 });
    expect(result.media).toBeUndefined();
  });
  it('uses pixel coordinates when requested and supports dry-run, guide and observe-only modes', async () => {
    tempHome();
    const fake = new FakeToolComputer();
    setComputerUseControllerFactory(() => fake);
    cleanups.push(() => setComputerUseControllerFactory(() => new ComputerController()));
    const pixelResult = await computerUseTool.execute({ actions: [{ type: 'click', x: 960, y: 540 }], coordinate_space: 'pixels', settle_ms: 0 }, context());
    expect(pixelResult.ok).toBe(true);
    expect(fake.executed[0]).toMatchObject({ type: 'click', x: 500, y: 500 });
    fake.executed = [];
    const dry = await computerUseTool.execute({ actions: [{ type: 'click', x: 100, y: 200 }, { type: 'type', text: 'план' }], mode: 'dry-run', settle_ms: 0 }, context());
    expect(dry.ok).toBe(true);
    expect(fake.executed).toEqual([]);
    expect(dry.output).toContain('запланировано 2 действий');
    expect(dry.media).toHaveLength(1);
    const guide = await computerUseTool.execute({ actions: [{ type: 'click', x: 750, y: 250 }], mode: 'guide', settle_ms: 0 }, context());
    expect(guide.ok).toBe(true);
    expect(fake.executed).toEqual([]);
    expect(guide.media).toHaveLength(1);
    const observe = await computerUseTool.execute({}, context());
    expect(observe.ok).toBe(true);
    expect(observe.output).toContain('снимок экрана 1920×1080');
    expect(observe.media).toHaveLength(1);
  });
  it('reports an action error, stops the batch and still returns the screenshot for verification', async () => {
    tempHome();
    const fake = new FakeToolComputer();
    fake.failOn = 'type';
    setComputerUseControllerFactory(() => fake);
    cleanups.push(() => setComputerUseControllerFactory(() => new ComputerController()));
    const result = await computerUseTool.execute({ actions: [{ type: 'click', x: 100, y: 100 }, { type: 'type', text: 'x' }, { type: 'key', key: 'ENTER' }], settle_ms: 0 }, context());
    expect(result.ok).toBe(false);
    expect(result.output).toContain('synthetic failure');
    expect(fake.executed.map((a) => a.type)).toEqual(['click']);
    expect(result.media).toHaveLength(1);
  });

  it('uses window-relative frames and rejects stale elements and cross-chat input', async () => {
    tempHome();
    class WindowDriver extends FakeToolComputer {
      window = { id: '10', title: 'Test window', active: true, bounds: { left: 250, top: 100, width: 800, height: 600 } };
      button = { name: 'Submit', role: 'Button', focused: false, bounds: { left: 350, top: 200, width: 40, height: 20 } };
      capturedRegion?: DesktopRect;
      async windowInfo() { return this.window; }
      async listElements() { return [this.button]; }
      async capture(options?: { region?: DesktopRect }) {
        this.capturedRegion = options?.region;
        return { ...(await super.capture()), width: 400, height: 300, screenWidth: 800, screenHeight: 600 };
      }
    }
    const fake = new WindowDriver();
    setComputerUseControllerFactory(() => fake);
    cleanups.push(() => setComputerUseControllerFactory(() => new ComputerController()));
    const owner = context('first');
    const inspect = await computerUseTool.execute({ operation: 'inspect', window_id: '10' }, owner);
    expect(inspect.ok).toBe(true);
    expect(inspect.output).toContain('e1 [Button] Submit');
    expect(fake.capturedRegion).toEqual(fake.window.bounds);
    const frame_id = inspect.metadata?.frameId;
    const pixelClick = { frame_id, coordinate_space: 'screenshot', action: { type: 'click', x: 200, y: 150 }, observe: false };
    expect((await computerUseTool.execute(pixelClick, context('second'))).ok).toBe(false);
    expect((await computerUseTool.execute(pixelClick, owner)).ok).toBe(true);
    const elementClick = { frame_id, action: { type: 'click', element_id: 'e1' }, observe: false };
    expect((await computerUseTool.execute(elementClick, owner)).ok).toBe(true);
    fake.button = { ...fake.button, bounds: { ...fake.button.bounds, left: 500 } };
    expect((await computerUseTool.execute(elementClick, owner)).ok).toBe(false);
    fake.window = { ...fake.window, bounds: { ...fake.window.bounds, left: 300 } };
    expect((await computerUseTool.execute(pixelClick, owner)).ok).toBe(false);
    expect(fake.executed).toMatchObject([{ type: 'click', x: 500, y: 500 }, { type: 'click', x: 150 }]);
  });

  it('keeps desktop input ordered across chats and skips a cancelled request in the queue', async () => {
    const fake = new FakeToolComputer();
    const trace: string[] = [];
    let release!: () => void;
    const block = new Promise<void>((resolve) => { release = resolve; });
    fake.execute = async (action) => {
      trace.push(`start ${action.text}`);
      if (action.text === 'one') await block;
      trace.push(`end ${action.text}`);
    };
    setComputerUseControllerFactory(() => fake);
    cleanups.push(() => setComputerUseControllerFactory(() => new ComputerController()));
    const args = (text: string) => ({ action: { type: 'type', text }, observe: false });
    const signal = new AbortController();
    const first = computerUseTool.execute(args('one'), context('first'));
    const cancelled = computerUseTool.execute(args('cancelled'), { ...context('second'), signal: signal.signal });
    const third = computerUseTool.execute(args('three'), context('third'));
    signal.abort();
    expect((await cancelled).ok).toBe(false);
    release();
    expect((await first).ok).toBe(true);
    expect((await third).ok).toBe(true);
    expect(trace).toEqual(['start one', 'end one', 'start three', 'end three']);
  });
});
