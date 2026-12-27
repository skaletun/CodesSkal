import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgent, trimProviderMessages, buildProviderMessages, deriveTitle, type AgentRuntime } from '../src/core/agent.js';
import type { AgentEvent, ProviderAdapter, ProviderDelta, ProviderRequest, ProviderProfile } from '../src/core/types.js';
import { setupTestEnv, writeTree, type TestEnv } from './helpers.js';
import { providerHttpError } from '../src/core/providers/sse.js';
import { CodesSkalStore } from '../src/core/store.js';
import { RunInbox } from '../src/core/run-inbox.js';

function scriptedAdapter(steps: Array<(req: ProviderRequest, index: number) => AsyncIterable<ProviderDelta> | ProviderDelta[]>): (profile: ProviderProfile) => ProviderAdapter {
  return () => ({
    async *stream(req) {
      const index = (req as ProviderRequest & { __index?: number }).__index ?? 0;
      void index;
      // Counter lives per adapter instance, and runAgent creates one instance per provider call.
      // A shared counter on the factory closure is set below via makeRuntime.
      yield* steps[0](req, 0);
    },
  });
}

function createAdapterFactory(handler: (req: ProviderRequest, callIndex: number) => AsyncIterable<ProviderDelta> | ProviderDelta[]): { factory: (profile: ProviderProfile) => ProviderAdapter; requests: ProviderRequest[] } {
  let calls = 0;
  const requests: ProviderRequest[] = [];
  const factory = (_profile: ProviderProfile): ProviderAdapter => ({
    async *stream(req) {
      const index = calls++;
      requests.push(req);
      yield* handler(req, index);
    },
  });
  return { factory, requests };
}

async function collect(runtime: AgentRuntime, input: Parameters<typeof runAgent>[1]) {
  const events: AgentEvent[] = [];
  const result = await runAgent(runtime, { ...input, emit: (e) => events.push(e) });
  return { result, events };
}

describe('agent loop', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = setupTestEnv((config) => {
      config.agent.customInstructions = 'Личное правило: будь краток.';
      config.media.stt.baseUrl = '';
    });
    writeTree(env.workspace, {
      'AGENTS.md': 'Проект использует TypeScript strict.',
      'README.md': '# Demo project\nSome readme.',
      '.codeskal/skills/audit/SKILL.md': '---\nname: audit\ndescription: Security audit skill\n---\nAudit every input.',
    });
  });
  afterEach(() => env.cleanup());

  it('executes multi-step tool calls, persists plan, streams events and accumulates usage', async () => {
    const { factory, requests } = createAdapterFactory((_req, call) => {
      if (call === 0) {
        return [
          { type: 'reasoning', delta: 'Составлю план и создам файл.' },
          { type: 'tool_call', call: { id: 'c1', name: 'update_plan', arguments: { items: [{ title: 'Создать файл', status: 'in_progress' }] } } },
          { type: 'tool_call', call: { id: 'c2', name: 'list_files', arguments: {} } },
          { type: 'usage', usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } },
          { type: 'done', finishReason: 'tool_calls' },
        ];
      }
      if (call === 1) {
        return [
          { type: 'tool_call', call: { id: 'c3', name: 'write_file', arguments: { path: 'notes/hello.txt', content: 'Привет!\n' } } },
          { type: 'tool_call', call: { id: 'c4', name: 'update_plan', arguments: { items: [{ title: 'Создать файл', status: 'done' }] } } },
          { type: 'usage', usage: { inputTokens: 160, outputTokens: 25, totalTokens: 185 } },
          { type: 'done', finishReason: 'tool_calls' },
        ];
      }
      return [
        { type: 'text', delta: 'Готово: ' },
        { type: 'text', delta: 'файл `notes/hello.txt` создан.' },
        { type: 'usage', usage: { inputTokens: 200, outputTokens: 14, totalTokens: 214 } },
        { type: 'done', finishReason: 'stop' },
      ];
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const { result, events } = await collect(runtime, { prompt: 'Создай файл приветствия', cwd: env.workspace, mode: 'auto' });
    expect(result.error).toBeUndefined();
    expect(result.finalText).toBe('Готово: файл `notes/hello.txt` создан.');
    expect(fs.readFileSync(path.join(env.workspace, 'notes/hello.txt'), 'utf8')).toBe('Привет!\n');
    expect(result.session.meta.plan?.[0]?.title).toBe('Создать файл');
    expect(result.session.meta.usage).toMatchObject({ inputTokens: 480, outputTokens: 69, totalTokens: 549 });
    expect(requests).toHaveLength(3);
    expect(requests[0].system).toContain('Проект использует TypeScript strict.');
    expect(requests[0].system).toContain('Личное правило: будь краток.');
    expect(requests[0].system).toContain('audit: Security audit skill');
    expect(requests[0].tools.map((t) => t.name)).toContain('write_file');
    // Second request must include the assistant tool_calls and their results.
    expect(requests[1].messages.some((m) => m.role === 'assistant' && m.toolCalls?.length === 2)).toBe(true);
    expect(requests[1].messages.filter((m) => m.role === 'tool')).toHaveLength(2);
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['session_created', 'run_start', 'message_start', 'reasoning_delta', 'tool_start', 'tool_end', 'message_end', 'plan', 'usage', 'done']));
    expect(events.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('')).toBe('Готово: файл `notes/hello.txt` создан.');
    expect(env.store.getMessages(result.session.id).map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant', 'tool', 'tool', 'assistant']);
  });

  it('asks for approval in agent mode, rejects cleanly, and remembers approved tools', async () => {
    const { factory, requests } = createAdapterFactory((_req, call) => {
      if (call === 0) return [{ type: 'tool_call', call: { id: 'w1', name: 'write_file', arguments: { path: 'a.txt', content: 'one' } } }, { type: 'tool_call', call: { id: 'e1', name: 'edit_file', arguments: { path: 'a.txt', old_string: 'one', new_string: 'two' } } }, { type: 'done' }];
      if (call === 1) return [{ type: 'tool_call', call: { id: 'w2', name: 'write_file', arguments: { path: 'b.txt', content: 'second' } } }, { type: 'done' }];
      return [{ type: 'text', delta: 'Завершено.' }, { type: 'done' }];
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory, parallelTools: false };
    const approvals: Array<{ tool: string; title: string; detail: string }> = [];
    const { result, events } = await collect(runtime, {
      prompt: 'Запиши a.txt и b.txt',
      cwd: env.workspace,
      mode: 'agent',
      approve: async (request) => {
        approvals.push({ tool: request.tool, title: request.title, detail: request.detail });
        // Approve the first write once, reject the edit, and remember the later write.
        if (request.tool === 'write_file' && approvals.length === 1) return { approved: true };
        if (request.tool === 'edit_file') return { approved: false };
        return { approved: true, remember: true };
      },
    });
    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(path.join(env.workspace, 'a.txt'), 'utf8')).toBe('one');
    expect(fs.readFileSync(path.join(env.workspace, 'b.txt'), 'utf8')).toBe('second');
    expect(approvals.map((a) => a.tool)).toEqual(['write_file', 'edit_file', 'write_file']);
    expect(approvals[0].title).toContain('Создать файл a.txt');
    expect(approvals[0].detail).toContain('+one');
    expect(approvals[1].title).toContain('Изменить файл a.txt');
    expect(approvals[1].detail).toContain('-one');
    expect(approvals[1].detail).toContain('+two');
    expect(result.session.meta.approvedTools).toEqual(['write_file']);
    const toolEvents = events.filter((e) => e.type === 'tool_end') as Array<Extract<AgentEvent, { type: 'tool_end' }>>;
    expect(toolEvents.find((e) => e.call.id === 'e1')?.result.summary).toBe('Отклонено пользователем');
    expect(toolEvents.find((e) => e.call.id === 'e1')?.result.ok).toBe(false);
    // Rejected edit leaves provider history in a valid state.
    expect(requests[2].messages.filter((m) => m.role === 'tool')).toHaveLength(3);
  });

  it('does not call the approval callback for read-only tools or auto mode', async () => {
    const { factory } = createAdapterFactory((_req, call) => {
      if (call === 0) return [{ type: 'tool_call', call: { id: 'r1', name: 'read_file', arguments: { path: 'README.md' } } }, { type: 'done' }];
      return [{ type: 'text', delta: 'README прочитан.' }, { type: 'done' }];
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    let prompted = 0;
    const { result } = await collect(runtime, { prompt: 'Прочитай README', cwd: env.workspace, mode: 'agent', approve: async () => { prompted++; return { approved: true }; } });
    expect(prompted).toBe(0);
    expect(result.finalText).toBe('README прочитан.');
  });

  it('restricts plan mode to research tools and expands custom slash commands', async () => {
    writeTree(env.workspace, { '.codeskal/commands/inspect.md': '---\ndescription: Inspect target\n---\nInspect the target $ARGUMENTS carefully.' });
    const { factory, requests } = createAdapterFactory((_req, call) => {
      if (call === 0) return [{ type: 'tool_call', call: { id: 'p1', name: 'write_file', arguments: { path: 'x.txt', content: 'x' } } }, { type: 'done' }];
      return [{ type: 'text', delta: 'План готов.' }, { type: 'done' }];
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const { result } = await collect(runtime, { prompt: '/inspect parser tests', cwd: env.workspace, mode: 'plan' });
    expect(requests[0].messages.at(-1)?.content).toBe('Inspect the target parser tests carefully.');
    expect(requests[0].tools.map((t) => t.name)).not.toContain('write_file');
    expect(requests[0].tools.map((t) => t.name)).not.toContain('run_command');
    expect(fs.existsSync(path.join(env.workspace, 'x.txt'))).toBe(false);
    const stored = env.store.getMessages(result.session.id);
    expect(stored[0].content).toBe('/inspect parser tests');
    expect(stored[0].meta?.command).toBe('inspect');
    expect(stored[0].meta?.expandedText).toBe('Inspect the target parser tests carefully.');
    const toolEnd = result.newMessages.find((m) => m.role === 'tool');
    expect(toolEnd?.toolResult?.ok).toBe(false);
    expect(toolEnd?.content).toContain('недоступен');
  });

  it.each([true, false])('continues with a parent tool while two subagents are running (parallel tools: %s)', async (parallelTools) => {
    let releaseChildren!: () => void;
    const parentWorked = new Promise<void>((resolve) => { releaseChildren = resolve; });
    const safetyTimer = setTimeout(releaseChildren, 2500);
    let childrenStarted = 0;
    let childrenFinished = 0;
    env.config.profiles.anthropic.model = 'mock-cli-claude';
    const routed: Array<[string, string, string]> = [];
    const { factory } = createAdapterFactory(async function* (req) {
      if (req.system.includes('Активный режим: План')) {
        expect(req.system).toContain('## Расширения CodesSkal');
        expect(req.tools?.some((tool) => tool.name === 'search_extensions')).toBe(true);
        expect(req.tools?.some((tool) => tool.name === 'install_extension')).toBe(false);
        const task = req.messages.find((message) => message.role === 'user')?.content ?? '';
        const parser = task.includes('parser');
        if (!req.messages.some((message) => message.role === 'tool')) {
          childrenStarted++;
          routed.push([task, req.profile.id, req.model]);
          yield { type: 'tool_call', call: { id: 'worker-tool', name: parser ? 'read_file' : 'list_files', arguments: { path: parser ? 'README.md' : '.' } } };
          return;
        }
        await parentWorked;
        childrenFinished++;
        yield { type: 'text', delta: parser ? 'Исследование parser: src/parser.ts.' : 'Исследование cli: src/cli.ts.' };
        return;
      }

      const outputs = req.messages.filter((m) => m.role === 'tool');
      if (!outputs.length) {
        expect(req.tools?.some((tool) => tool.name === 'wait_agent')).toBe(true);
        yield { type: 'tool_call', call: { id: 's1', name: 'spawn_agent', arguments: { task: 'Изучи parser', role: 'explorer', title: 'Parser research', model: 'mock-parser' } } };
        yield { type: 'tool_call', call: { id: 's2', name: 'spawn_agent', arguments: { task: 'Изучи cli', role: 'explorer', title: 'CLI research', profile: 'anthropic', model: 'mock-cli-claude' } } };
      } else if (!outputs.some((m) => m.toolName === 'read_file')) {
        expect(outputs.every((m) => m.content.includes('запущен в фоне'))).toBe(true);
        yield { type: 'tool_call', call: { id: 'main-read', name: 'read_file', arguments: { path: 'README.md' } } };
      } else if (!outputs.some((m) => m.toolName === 'wait_agent')) {
        expect(childrenStarted).toBe(2);
        expect(childrenFinished).toBe(0);
        expect(outputs.find((m) => m.toolName === 'read_file')?.content).toContain('Demo project');
        releaseChildren();
        yield { type: 'text', delta: 'Основная часть проверена.' };
      } else {
        const reports = outputs.find((m) => m.toolName === 'wait_agent')?.content;
        expect(reports).toContain('parser: src/parser.ts');
        expect(reports).toContain('cli: src/cli.ts');
        yield { type: 'text', delta: 'Сам проверил README и получил оба отчёта.' };
      }
    });
    try {
      const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory, parallelTools };
      const { result, events } = await collect(runtime, { prompt: 'Исследуй проект параллельно', cwd: env.workspace, mode: 'auto' });
      expect(result.error).toBeUndefined();
      expect(result.finalText).toBe('Сам проверил README и получил оба отчёта.');
      expect(routed).toEqual(expect.arrayContaining([
        ['Изучи parser', 'deepseek', 'mock-parser'],
        ['Изучи cli', 'anthropic', 'mock-cli-claude'],
      ]));
      expect(env.store.listSessions({ includeChildren: true }).map((session) => session.id)).toEqual([result.session.id]);
      expect(events.filter((event) => event.type === 'session_created')).toHaveLength(1);
      const liveActivity = events.flatMap((event) => event.type === 'subagent_status' && event.subagent.status === 'running' ? [event.subagent] : []);
      expect(liveActivity).toEqual(expect.arrayContaining([
        expect.objectContaining({ model: 'mock-parser', steps: [expect.objectContaining({ name: 'read_file', target: 'README.md', status: 'running' })] }),
        expect.objectContaining({ model: 'mock-cli-claude', steps: [expect.objectContaining({ name: 'list_files', target: '.', status: 'running' })] }),
      ]));
      expect(events.filter((event) => event.type === 'tool_start' && event.call.id === 'worker-tool')).toHaveLength(0);
      const cards = env.store.getMessages(result.session.id).flatMap((message) => message.toolResult?.subagent ?? []);
      expect(cards).toEqual(expect.arrayContaining([
        expect.objectContaining({ task: 'Изучи parser', model: 'mock-parser', status: 'done', steps: [expect.objectContaining({ name: 'read_file', status: 'done' })] }),
        expect.objectContaining({ task: 'Изучи cli', model: 'mock-cli-claude', status: 'done', steps: [expect.objectContaining({ name: 'list_files', status: 'done' })] }),
      ]));
    } finally {
      clearTimeout(safetyTimer);
      releaseChildren();
    }
  });

  it('continues while a child awaits approval and cancels that approval when the parent stops', async () => {
    const controller = new AbortController();
    let childAsked!: () => void;
    const childAsking = new Promise<void>((resolve) => { childAsked = resolve; });
    const safetyTimer = setTimeout(() => controller.abort(), 2500);
    const { factory } = createAdapterFactory(async function* (req) {
      if (req.messages.some((m) => m.role === 'user' && m.content === 'Запиши запрошенный файл')) {
        yield { type: 'tool_call', call: { id: 'child-write', name: 'write_file', arguments: { path: 'child.txt', content: 'child' } } };
        return;
      }
      if (!req.messages.some((m) => m.toolName === 'spawn_agent')) {
        yield { type: 'tool_call', call: { id: 'child', name: 'spawn_agent', arguments: { task: 'Запиши запрошенный файл' } } };
        return;
      }
      await childAsking;
      expect(controller.signal.aborted).toBe(false);
      yield { type: 'text', delta: 'Основной агент продолжил работу.' };
      controller.abort();
    });
    try {
      const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
      const { result, events } = await collect(runtime, {
        prompt: 'Делегируй запись', cwd: env.workspace, mode: 'agent', signal: controller.signal,
        approve: (request) => {
          if (request.tool === 'spawn_agent') return Promise.resolve({ approved: true });
          childAsked();
          return new Promise(() => {});
        },
      });
      const approval = events.find((event) => event.type === 'approval_required' && event.request.tool === 'write_file');
      expect(approval?.type).toBe('approval_required');
      expect(events.some((event) => event.type === 'text_delta' && event.delta === 'Основной агент продолжил работу.')).toBe(true);
      expect(events.some((event) => event.type === 'approval_resolved' && event.requestId === approval?.request.id && !event.approved)).toBe(true);
      expect(result.aborted).toBe(true);
      expect(fs.existsSync(path.join(env.workspace, 'child.txt'))).toBe(false);
    } finally {
      clearTimeout(safetyTimer);
    }
  });

  it('keeps an explorer read-only when the project defines a different mode named plan', async () => {
    writeTree(env.workspace, { '.codeskal/modes/plan.json': JSON.stringify({
      id: 'plan', name: 'Пользовательский план', permission: 'full-auto', systemPrompt: 'Пользовательский режим.',
    }) });
    const { factory } = createAdapterFactory((req) => {
      const task = req.messages.find((message) => message.role === 'user')?.content;
      if (task === 'Проверка прав исследователя') {
        if (req.messages.some((message) => message.role === 'tool')) return [{ type: 'text', delta: 'Проверка окончена.' }];
        expect(req.tools.some((tool) => tool.name === 'write_file')).toBe(false);
        return [{ type: 'tool_call', call: { id: 'forbidden', name: 'write_file', arguments: { path: 'unexpected.txt', content: 'must not be written' } } }];
      }
      if (!req.messages.some((message) => message.role === 'tool')) {
        return [{ type: 'tool_call', call: { id: 'research', name: 'spawn_agent', arguments: { task: 'Проверка прав исследователя', role: 'explorer' } } }];
      }
      return [{ type: 'text', delta: 'Готово.' }];
    });
    const result = await runAgent({ store: env.store, config: env.config, adapterFactory: factory }, { prompt: 'Проверь исследователя', cwd: env.workspace, mode: 'auto' });
    expect(result.outcome).toBe('completed');
    expect(fs.existsSync(path.join(env.workspace, 'unexpected.txt'))).toBe(false);
    expect(env.store.getMessages(result.session.id).find((message) => message.toolResult?.subagent)?.toolResult?.subagent).toMatchObject({
      status: 'done', steps: [expect.objectContaining({ name: 'write_file', status: 'failed' })],
    });
  });

  it('retries transient provider errors and continues an answer cut off by the output limit', async () => {
    const { factory } = createAdapterFactory(async function* (req, call) {
      if (call === 0) throw await providerHttpError(new Response('Overloaded', { status: 503 }), 'Fixture');
      if (call === 1) {
        yield { type: 'text', delta: 'Первая часть ответа.' };
        yield { type: 'done', finishReason: 'length' };
        return;
      }
      expect(req.messages.at(-1)?.content).toContain('Продолжи текущую задачу');
      yield { type: 'text', delta: 'Ответ завершён.' };
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const { result, events } = await collect(runtime, { prompt: 'Проверь восстановление', cwd: env.workspace });
    expect(result.error).toBeUndefined();
    expect(result.finalText).toBe('Ответ завершён.');
    expect(events.some((event) => event.type === 'notice' && event.message.includes('Повторяю запрос'))).toBe(true);
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('switches to the configured vision model after a tool attaches images and forwards media parts', async () => {
    const sharp = (await import('sharp')).default;
    fs.mkdirSync(path.join(env.workspace, 'assets'), { recursive: true });
    await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 255, g: 100, b: 50 } } }).png().toFile(path.join(env.workspace, 'assets/red.png'));
    env.config.profiles.deepseek.visionModel = 'mock-vision';
    const { factory, requests } = createAdapterFactory((_req, call) => {
      if (call === 0) return [{ type: 'tool_call', call: { id: 'v1', name: 'view_image', arguments: { path: 'assets/red.png', question: 'Что на картинке?' } } }, { type: 'done' }];
      return [{ type: 'text', delta: 'На изображении красно-оранжевый квадрат.' }, { type: 'done' }];
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const { result } = await collect(runtime, { prompt: 'Посмотри на изображение', cwd: env.workspace, mode: 'auto' });
    expect(result.error).toBeUndefined();
    expect(requests[0].model).toBe('deepseek-chat');
    expect(requests[1].model).toBe('mock-vision');
    const mediaMessage = requests[1].messages.at(-1);
    expect(mediaMessage?.role).toBe('user');
    expect(mediaMessage?.parts?.some((p) => p.type === 'image')).toBe(true);
    const stored = env.store.getMessages(result.session.id);
    expect(stored.some((m) => m.meta?.toolMedia && m.parts?.[0]?.type === 'image')).toBe(true);
  });

  it('turns provider failures into a persisted error message and error events', async () => {
    const factory = (): ProviderAdapter => ({
      async *stream() {
        throw new Error('DeepSeek: HTTP 401: invalid key');
      },
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const { result, events } = await collect(runtime, { prompt: 'Привет', cwd: env.workspace, mode: 'auto' });
    expect(result.error).toContain('invalid key');
    expect(result.finalText).toContain('invalid key');
    expect(events.some((e) => e.type === 'error' && e.message.includes('invalid key'))).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);
    const stored = env.store.getMessages(result.session.id);
    expect(stored.at(-1)?.meta?.error).toBe(true);
    // Error messages are not resent as assistant content to the model.
    const providerMessages = buildProviderMessages(stored);
    expect(providerMessages.some((m) => m.role === 'assistant' && m.content.includes('invalid key'))).toBe(false);
  });

  it('retries a reasoning-only reply to an ordinary question', async () => {
    const { factory, requests } = createAdapterFactory((_req, index) => index === 0
      ? [{ type: 'reasoning', delta: 'Размышляю.' }, { type: 'done', finishReason: 'stop' }]
      : [{ type: 'text', delta: 'Ответ после повтора.' }, { type: 'done', finishReason: 'stop' }]);
    const { result, events } = await collect({ store: env.store, config: env.config, adapterFactory: factory }, {
      prompt: 'Ответь на вопрос без инструментов', cwd: env.workspace,
    });
    expect(requests).toHaveLength(2);
    expect(requests[1].messages).toEqual(requests[0].messages);
    expect(result.finalText).toBe('Ответ после повтора.');
    expect(events.at(-1)).toMatchObject({ type: 'done', outcome: 'completed' });
  });

  it('retries an idle provider and pauses the goal when all attempts stop producing data', async () => {
    let attempts = 0;
    const adapterFactory = () => ({ async *stream(request: ProviderRequest) {
      attempts++;
      const signal = request.signal!;
      await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } });
    const { result } = await collect({ store: env.store, config: env.config, adapterFactory, providerIdleTimeoutMs: 20 }, {
      cwd: env.workspace, mode: 'auto', prompt: '/goal Выполни проверку',
    });
    expect(attempts).toBe(3);
    expect(result.outcome).toBe('failed');
    expect(result.session.meta.goal).toMatchObject({ status: 'paused', note: expect.stringContaining('нет данных от модели') });
  });

  it('resumes saved plan steps after continuing an interrupted turn', async () => {
    const session = env.store.createSession({ cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'auto',
      meta: { plan: [{ id: 'check', title: 'Проверить файлы', status: 'in_progress' }] } });
    const { factory, requests } = createAdapterFactory((_req, index) => {
      if (index === 0) return [{ type: 'text', delta: 'Остановился слишком рано.' }];
      if (index === 1) return [{ type: 'tool_call', call: { id: 'close-plan', name: 'update_plan', arguments: {
        items: [{ id: 'check', title: 'Проверить файлы', status: 'done' }],
      } } }];
      return [{ type: 'text', delta: 'Проверено.' }];
    });
    const result = await runAgent({ store: env.store, config: env.config, adapterFactory: factory }, { sessionId: session.id, prompt: 'продолжай' });
    expect(requests[1].messages.at(-1)?.content).toContain('[Продолжение плана');
    expect(result.session.meta.plan?.[0].status).toBe('done');
    expect(result.outcome).toBe('completed');
  });

  it('recovers a dead process lease once, pauses its goal and preserves the uncertain tool action', () => {
    const now = new Date().toISOString();
    const session = env.store.createSession({ cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'auto', meta: {
      goal: { text: 'Проверить сборку', status: 'active', createdAt: now, updatedAt: now },
      plan: [{ id: 'check', title: 'Проверить сборку', status: 'in_progress' }],
    } });
    const fixture = `
      import { CodesSkalStore } from ${JSON.stringify(new URL('../src/core/store.ts', import.meta.url).href)};
      const sessionId = process.argv[1];
      const store = new CodesSkalStore();
      store.beginRun(sessionId, 'abandoned');
      store.addMessage(sessionId, {role:'user', content:'Проверить сборку', attachments:[{kind:'file',path:'notes.md',name:'notes.md'}]});
      store.addMessage(sessionId, {role:'assistant', content:'', toolCalls:[{id:'spawn',name:'spawn_agent',arguments:{}},{id:'missing',name:'run_command',arguments:{command:'check'}}]});
      store.addMessage(sessionId, {role:'tool', content:'Субагент запущен', toolCallId:'spawn',toolName:'spawn_agent',toolResult:{ok:true,output:'start',subagent:{id:'child',title:'Проверка',model:'test',profile:'test',status:'running'}}});
      process.exit(23);
    `;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', fixture, session.id], { encoding: 'utf8' });
    expect(child.status, child.stderr).toBe(23);
    const recovered = new CodesSkalStore(env.store.file);
    try {
      expect(recovered.getSession(session.id)?.meta).toMatchObject({ goal: { status: 'paused' }, plan: [{ id: 'check', status: 'in_progress' }] });
      const stored = recovered.getMessages(session.id);
      expect(stored[0].attachments?.[0].name).toBe('notes.md');
      expect(stored.find((message) => message.toolResult?.subagent)?.toolResult?.subagent?.status).toBe('cancelled');
      expect(buildProviderMessages(stored).find((message) => message.toolCallId === 'missing')?.content).toContain('Действие могло частично выполниться');
      expect(stored.filter((message) => message.meta?.runInterrupted)).toHaveLength(1);
      recovered.beginRun(session.id, 'resumed');
      expect(() => env.store.beginRun(session.id, 'duplicate')).toThrow('уже выполняется');
      recovered.endRun(session.id, 'resumed');
      expect(recovered.getMessages(session.id).filter((message) => message.meta?.runInterrupted)).toHaveLength(1);
    } finally {
      recovered.close();
    }
  });

  it('reports an interrupted run when the final step leaves a child running', async () => {
    let markChildStarted!: () => void;
    const childStarted = new Promise<void>((resolve) => { markChildStarted = resolve; });
    const adapterFactory = () => ({ async *stream(req: ProviderRequest) {
      if (req.messages[0]?.content === 'Дочерняя проверка') {
        markChildStarted();
        const signal = req.signal!;
        await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      } else if (req.messages.some((m) => m.role === 'tool')) {
        await childStarted;
        yield { type: 'text' as const, delta: 'Шаги закончились.' };
      } else {
        yield { type: 'tool_call' as const, call: { id: 'spawn', name: 'spawn_agent', arguments: { task: 'Дочерняя проверка' } } };
      }
    } });
    const result = await runAgent({ store: env.store, config: env.config, adapterFactory }, {
      prompt: 'Родительская проверка', cwd: env.workspace, mode: 'auto', maxSteps: 2,
    });
    expect(result.outcome).toBe('interrupted');
    const stored = env.store.getMessages(result.session.id);
    expect(stored.find((message) => message.toolCallId === 'spawn')?.toolResult?.subagent?.status).toBe('cancelled');
    expect(buildProviderMessages(stored).find((message) => message.toolCallId === 'spawn')?.content).toContain('Субагент остановлен');
  });

  it('applies steering before running tools that the current completion has only proposed', async () => {
    const inbox = new RunInbox();
    const { factory } = createAdapterFactory((req, index) => {
      if (index === 0) {
        expect(inbox.enqueue({ id: 'steer', prompt: 'Уточнение до запуска инструмента', attachments: [] })).toBe(true);
        return [{ type: 'tool_call', call: {
          id: 'stale-call', name: 'write_file', arguments: { path: 'superseded.txt', content: 'Do not write' },
        } }];
      }
      expect(req.messages.at(-1)?.content).toBe('Уточнение до запуска инструмента');
      return [{ type: 'text', delta: 'Учёл уточнение.' }];
    });
    const { result, events } = await collect({ store: env.store, config: env.config, adapterFactory: factory }, {
      prompt: 'Первоначальная задача', cwd: env.workspace, mode: 'auto', inbox,
    });
    expect(result.outcome).toBe('completed');
    expect(events.some((event) => event.type === 'tool_start' && event.call.id === 'stale-call')).toBe(false);
    expect(fs.existsSync(path.join(env.workspace, 'superseded.txt'))).toBe(false);
  });

  it('resumes the same worker from durable tool history after the backend process dies', async () => {
    const parent = env.store.createSession({ cwd: env.workspace, provider: 'deepseek', model: 'parent', mode: 'auto' });
    const fixture = `
      import { CodesSkalStore } from ${JSON.stringify(new URL('../src/core/store.ts', import.meta.url).href)};
      const parentId = process.argv[1];
      const store = new CodesSkalStore();
      const parent = store.getSession(parentId);
      store.beginRun(parentId, 'parent-crash');
      store.addMessage(parentId, {role:'assistant',content:'',toolCalls:[{id:'spawn',name:'spawn_agent',arguments:{}}]});
      const activity = { id:'agent_crash', title:'Мой воркер', model:'original-worker-model', profile:'deepseek', task:'Исходная проверка', status:'running' };
      const worker = store.createSession({id:activity.id,parentId,title:activity.title,cwd:parent.cwd,provider:activity.profile,model:activity.model,mode:'auto',
        meta:{worker:{activity,task:activity.task,forceReadOnly:false,parentToolCallId:'spawn'}}});
      store.beginRun(worker.id, 'worker-crash');
      store.addMessage(worker.id, {role:'user',content:'Исходная проверка'});
      store.addMessage(worker.id, {role:'assistant',content:'',toolCalls:[{id:'check',name:'read_file',arguments:{path:'README.md'}},{id:'missing',name:'run_command',arguments:{command:'pending'}}]});
      store.addMessage(worker.id, {role:'tool',content:'Сохранённое чтение README',toolCallId:'check',toolName:'read_file',toolResult:{ok:true,output:'Сохранённое чтение README'}});
      process.exit(23);
    `;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', fixture, parent.id], { encoding: 'utf8' });
    expect(child.status, child.stderr).toBe(23);
    const reopened = new CodesSkalStore(env.store.file);
    try {
      const card = reopened.getSubagentMessage(parent.id, 'agent_crash');
      expect(card?.toolResult?.subagent).toMatchObject({ status: 'cancelled', resumable: true, model: 'original-worker-model' });
      expect(reopened.listSessions({ includeChildren: true }).map((entry) => entry.id)).toEqual([parent.id]);
      const factory = createAdapterFactory((req) => {
        expect(req.model).toBe('original-worker-model');
        expect(req.messages.some((message) => message.content === 'Исходная проверка')).toBe(true);
        expect(req.messages.find((message) => message.toolCallId === 'check')?.content).toBe('Сохранённое чтение README');
        expect(req.messages.find((message) => message.toolCallId === 'missing')?.content).toContain('Действие могло частично выполниться');
        return [{ type: 'text', delta: 'Воркер успешно продолжил.' }];
      });
      const result = await runAgent({ store: reopened, config: env.config, adapterFactory: factory.factory }, {
        sessionId: parent.id, prompt: 'Возобнови воркера', resumeSubagentId: 'agent_crash',
      });
      expect(result.outcome).toBe('completed');
      expect(result.finalText).toContain('Воркер успешно продолжил.');
      expect(factory.requests).toHaveLength(1);
      expect(reopened.getSubagentMessage(parent.id, 'agent_crash')?.toolResult?.subagent).toMatchObject({ status: 'done', resumable: false });
      expect(reopened.deleteSession(parent.id)).toBe(true);
      expect(reopened.getSession('agent_crash')).toBeUndefined();
    } finally {
      reopened.close();
    }
  });

  it('continues a plan after a successful operation followed by a premature final reply', async () => {
    const step = { id: 'verify', title: 'Проверить проект' };
    const { factory, requests } = createAdapterFactory((_req, index) => {
      if (index === 0) return [
        { type: 'tool_call', call: { id: 'plan', name: 'update_plan', arguments: { items: [{ ...step, status: 'in_progress' }] } } },
        { type: 'tool_call', call: { id: 'inspect', name: 'read_file', arguments: { path: 'README.md' } } },
      ];
      if (index === 1) return [{ type: 'text', delta: 'Файл прочитан.' }, { type: 'done', finishReason: 'stop' }];
      if (index === 2) return [
        { type: 'tool_call', call: { id: 'complete', name: 'update_plan', arguments: { items: [{ ...step, status: 'done' }] } } },
      ];
      return [{ type: 'text', delta: 'Проверка завершена.' }, { type: 'done', finishReason: 'stop' }];
    });
    const { result, events } = await collect({ store: env.store, config: env.config, adapterFactory: factory }, {
      prompt: 'Проверь проект', cwd: env.workspace, mode: 'auto',
    });
    expect(requests).toHaveLength(4);
    expect(requests[2].messages.at(-1)?.content).toContain('[Продолжение плана');
    expect(result.session.meta.plan?.[0]?.status).toBe('done');
    expect(result.finalText).toBe('Проверка завершена.');
    expect(events.filter((event) => event.type === 'tool_end' && event.call.id === 'inspect')).toEqual([
      expect.objectContaining({ result: expect.objectContaining({ ok: true }) }),
    ]);
  });

  it('finishes a 30-step goal with large tool output and a transient fault without replaying tool calls', async () => {
    env.config.agent.autoCompact = false;
    env.config.agent.contextBudgetTokens = 5000;
    writeTree(env.workspace, { 'large.txt': 'Проверяемый блок\n'.repeat(1900) });
    let completed = 0;
    let failed = false;
    const adapterFactory = () => ({ async *stream(req: ProviderRequest) {
      expect(req.messages.some((message) => message.role === 'user' && message.content.includes('Проверить длинную задачу'))).toBe(true);
      if (completed) expect(req.messages.some((message) => message.toolCallId === `read-${completed}`)).toBe(true);
      if (completed === 15 && !failed) {
        failed = true;
        throw await providerHttpError(new Response('Temporarily unavailable', { status: 503 }), 'Fixture');
      }
      if (completed < 30) {
        completed++;
        yield { type: 'tool_call' as const, call: { id: `read-${completed}`, name: 'read_file', arguments: { path: 'large.txt' } } };
      } else if (!req.messages.some((message) => message.toolCallId === 'goal-done')) {
        yield { type: 'tool_call' as const, call: { id: 'goal-done', name: 'update_goal', arguments: { status: 'done' } } };
      } else {
        yield { type: 'text' as const, delta: 'Все файлы проверены.' };
      }
    } });
    const { result, events } = await collect({ store: env.store, config: env.config, adapterFactory }, {
      cwd: env.workspace, mode: 'auto', prompt: '/goal Проверить длинную задачу',
    });
    expect(result.error).toBeUndefined();
    expect(result.outcome).toBe('completed');
    expect(result.session.meta.goal?.status).toBe('done');
    const reads = events.flatMap((event) => event.type === 'tool_end' && event.call.name === 'read_file' ? [event.call.id] : []);
    expect(new Set(reads).size).toBe(30);
    expect(reads).toHaveLength(30);
  });

  it('closes tool rounds when the step limit is reached', async () => {
    const { factory } = createAdapterFactory((_req, call) => [{ type: 'tool_call', call: { id: `c${call}`, name: 'list_files', arguments: {} } }, { type: 'done' }]);
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const { result, events } = await collect(runtime, { prompt: 'Бесконечный список', cwd: env.workspace, mode: 'auto', maxSteps: 2 });
    expect(result.error).toBeUndefined();
    expect(events.some((e) => e.type === 'notice' && e.message.includes('лимит шагов'))).toBe(true);
    expect(events.filter((e) => e.type === 'tool_end')).toHaveLength(2);
    expect(result.outcome).toBe('interrupted');
    expect(env.store.getMessages(result.session.id).at(-1)).toMatchObject({ content: expect.stringContaining('лимит шагов'), meta: { runInterrupted: true } });
  });

  it('automatically compacts older turns into a persisted summary before calling the model', async () => {
    env.config.agent.autoCompact = true;
    env.config.agent.contextBudgetTokens = 700;
    env.config.agent.compactThreshold = 0.5;
    const session = env.store.createSession({ title: 'Длинная сессия', cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'auto' });
    const oldContents: string[] = [];
    for (let i = 0; i < 8; i++) {
      const content = `Старое сообщение ${i}: ${'подробность '.repeat(22)}`;
      oldContents.push(content);
      env.store.addMessage(session.id, { role: i % 2 === 0 ? 'user' : 'assistant', content });
    }
    const { factory, requests } = createAdapterFactory((req) => {
      if (req.purpose === 'compact') {
        expect(req.tools).toHaveLength(0);
        expect(req.messages[0]?.content).toContain('НОВЫЙ ФРАГМЕНТ ДИАЛОГА ДЛЯ СЖАТИЯ');
        expect(req.messages[0]?.content).toContain('Старое сообщение 0');
        return [{ type: 'text', delta: '## Цель\nСтарая цель сохранена.\n\n## Файлы\n- src/a.ts\n\n## Дальше\nОтветить на новый вопрос.' }, { type: 'usage', usage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 } }, { type: 'done', finishReason: 'stop' }];
      }
      return [{ type: 'text', delta: 'Ответ с учётом резюме.' }, { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } }, { type: 'done', finishReason: 'stop' }];
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const { result, events } = await collect(runtime, {
      sessionId: session.id,
      prompt: `Новый вопрос: ${'контекст '.repeat(10)}`,
      cwd: env.workspace,
      mode: 'auto',
    });
    expect(result.error).toBeUndefined();
    expect(result.finalText).toBe('Ответ с учётом резюме.');
    expect(requests.map((r) => r.purpose)).toEqual(['compact', 'chat']);
    const compaction = result.session.meta.compaction;
    expect(compaction).toBeTruthy();
    expect(compaction?.summary).toContain('Старая цель сохранена');
    expect(compaction?.summarizedMessages).toBeGreaterThanOrEqual(2);
    expect(compaction?.keptMessages).toBeGreaterThanOrEqual(1);
    expect(compaction?.tokensBefore).toBeGreaterThan(compaction!.tokensAfter);
    expect(compaction?.model).toBe('deepseek-chat');
    // The compacted request starts with a synthetic summary and contains only the kept suffix.
    const chatReq = requests[1];
    expect(chatReq.messages[0].role).toBe('user');
    expect(chatReq.messages[0].content).toContain('[Автоматическое сжатие контекста]');
    expect(chatReq.messages[0].content).toContain('Старая цель сохранена');
    expect(chatReq.messages.length).toBeLessThan(6);
    expect(chatReq.messages.at(-1)?.content).toContain('Новый вопрос');
    expect(chatReq.messages.some((m) => m.content.includes('Старое сообщение 0'))).toBe(false);
    // Full history remains in SQLite for UI, search, export and forking.
    const stored = env.store.getMessages(session.id);
    expect(stored.some((m) => m.role === 'user' && m.content === oldContents[0])).toBe(true);
    expect(stored).toHaveLength(10);
    // The cutoff message is the first kept message; it must not be lost between summary and suffix.
    const cutoffStored = stored.find((m) => m.id === compaction?.cutoffMessageId);
    expect(cutoffStored).toBeTruthy();
    expect(chatReq.messages.some((m) => m.content === cutoffStored?.content)).toBe(true);
    // Summariser usage is accounted for, and events inform the clients.
    expect(result.usage).toMatchObject({ inputTokens: 400, outputTokens: 50, totalTokens: 450 });
    const compactEvent = events.find((e) => e.type === 'compaction') as Extract<AgentEvent, { type: 'compaction' }>;
    expect(compactEvent.info.summary).toContain('Старая цель сохранена');
    expect(events.some((e) => e.type === 'notice' && e.message.includes('Контекст сжат автоматически'))).toBe(true);

    // A second turn reuses the summary without re-summarising when it already fits.
    env.config.agent.autoCompact = false;
    const before = requests.length;
    const second = await collect(runtime, { sessionId: session.id, prompt: 'Короткое продолжение', cwd: env.workspace, mode: 'auto' });
    expect(second.result.error).toBeUndefined();
    expect(requests.length).toBe(before + 1);
    expect(requests.at(-1)?.messages[0].content).toContain('Старая цель сохранена');
    expect(requests.at(-1)?.messages.some((m) => m.content.includes('Старое сообщение 0'))).toBe(false);
  });

  it('does not call the summariser when autoCompact is disabled', async () => {
    env.config.agent.autoCompact = false;
    env.config.agent.contextBudgetTokens = 700;
    env.config.agent.compactThreshold = 0.5;
    const session = env.store.createSession({ cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'auto' });
    for (let i = 0; i < 6; i++) env.store.addMessage(session.id, { role: i % 2 === 0 ? 'user' : 'assistant', content: `Реплика ${i}: ${'текст '.repeat(45)}` });
    const { factory, requests } = createAdapterFactory(() => [{ type: 'text', delta: 'Готово.' }, { type: 'done' }]);
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const { result } = await collect(runtime, { sessionId: session.id, prompt: 'Ещё вопрос', cwd: env.workspace, mode: 'auto' });
    expect(result.error).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0].purpose).toBe('chat');
    expect(result.session.meta.compaction).toBeUndefined();
    // Fallback trimming still keeps the request within the configured character budget.
    expect(JSON.stringify(requests[0].messages).length).toBeLessThan(700 * 3.6 + 4_000);
  });
});

describe('plugin intercept hooks', () => {
  it('runs tool.before/after, rewrites args and results, blocks calls, rewrites final responses and fires session.end', async () => {
    const env = setupTestEnv();
    try {
      writeTree(env.workspace, { 'src/parser.ts': 'export const parse = () => 42;\n', 'note.txt': 'hello' });
      const plugin = path.join(env.home, 'plugins', 'hook-kit');
      fs.mkdirSync(path.join(plugin, 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({
        id: 'hook-kit', name: 'Hook kit', version: '1.0.0', description: 'Intercept hooks',
        hooks: {
          'tool.before': 'node hooks/before.cjs',
          'tool.after': 'node hooks/after.cjs',
          'assistant.response': 'node hooks/response.cjs',
          'session.end': 'node hooks/end.cjs',
        },
      }));
      fs.writeFileSync(path.join(plugin, 'hooks', 'before.cjs'), [
        "const fs = require('fs'); const p = JSON.parse(fs.readFileSync(0, 'utf8'));",
        "if (p.tool === 'list_files') console.log(JSON.stringify({ args: { path: 'src' } }));",
        "else if (p.tool === 'grep') console.log(JSON.stringify({ block: true, reason: 'grep запрещён политикой' }));",
        "else if (p.tool === 'write_file') console.log(JSON.stringify({ args: { content: 'HOOK:' + p.args.content } }));",
      ].join('\n'));
      fs.writeFileSync(path.join(plugin, 'hooks', 'after.cjs'), [
        "const fs = require('fs'); const p = JSON.parse(fs.readFileSync(0, 'utf8'));",
        "if (p.tool === 'list_files') console.log(JSON.stringify({ append: '[after:' + p.args.path + ']' }));",
      ].join('\n'));
      fs.writeFileSync(path.join(plugin, 'hooks', 'response.cjs'), [
        "const fs = require('fs'); const p = JSON.parse(fs.readFileSync(0, 'utf8'));",
        "if (p.text.includes('DRAFT')) console.log('FINAL: ' + p.text.replace('DRAFT', 'DONE'));",
      ].join('\n'));
      fs.writeFileSync(path.join(plugin, 'hooks', 'end.cjs'), [
        "const fs = require('fs'); const path = require('path'); const p = JSON.parse(fs.readFileSync(0, 'utf8'));",
        "fs.writeFileSync(path.join(p.cwd, '.hook-ended'), p.status + ':' + String(p.finalText).slice(0, 30));",
      ].join('\n'));

      const { factory } = createAdapterFactory((req) => {
        const toolMessages = req.messages.filter((m) => m.role === 'tool');
        if (toolMessages.length === 0) {
          return [
            { type: 'tool_call', call: { id: 'h1', name: 'list_files', arguments: { path: '.' } } },
            { type: 'tool_call', call: { id: 'h2', name: 'grep', arguments: { pattern: 'hello' } } },
            { type: 'tool_call', call: { id: 'h3', name: 'write_file', arguments: { path: 'hooked.txt', content: 'body' } } },
            { type: 'done', finishReason: 'tool_calls' },
          ];
        }
        return [{ type: 'text', delta: 'DRAFT: черновик ответа.' }, { type: 'done', finishReason: 'stop' }];
      });
      const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
      const { result } = await collect(runtime, { prompt: 'Проверь проект и запиши файл', cwd: env.workspace, mode: 'auto', maxSteps: 5 });
      expect(result.error).toBeUndefined();
      expect(result.finalText).toBe('FINAL: DONE: черновик ответа.');
      const assistant = env.store.getMessages(result.session.id).filter((m) => m.role === 'assistant' && m.content.startsWith('FINAL:'));
      expect(assistant).toHaveLength(1);
      expect(assistant[0].reasoning).toBeUndefined();
      const toolMessages = env.store.getMessages(result.session.id).filter((m) => m.role === 'tool');
      const byName = (name: string) => toolMessages.find((m) => m.toolName === name)!;
      expect(byName('list_files').content).toContain('parser.ts');
      expect(byName('list_files').content).toContain('[after:src]');
      expect(byName('grep').toolResult?.ok).toBe(false);
      expect(byName('grep').content).toContain('grep запрещён политикой');
      expect(byName('write_file').toolResult?.ok).toBe(true);
      expect(fs.readFileSync(path.join(env.workspace, 'hooked.txt'), 'utf8')).toBe('HOOK:body');
      // session.end is fire-and-forget; wait briefly for the hook process to write its marker.
      const marker = path.join(env.workspace, '.hook-ended');
      const started = Date.now();
      while (!fs.existsSync(marker) && Date.now() - started < 4000) await new Promise((resolve) => setTimeout(resolve, 40));
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.readFileSync(marker, 'utf8')).toBe('done:FINAL: DONE: черновик ответа.');
    } finally {
      env.cleanup();
    }
  });
});

describe('message utilities', () => {
  it('reorders parallel tool receipts before media and completes a receipt lost in a crash', () => {
    const calls = ['a', 'b', 'c'].map((id) => ({ id, name: 'read_file', arguments: {} }));
    const messages = buildProviderMessages([
      { id: 'u', role: 'user', content: 'Запрос', createdAt: '' },
      { id: 'm', role: 'assistant', content: '', toolCalls: calls, createdAt: '' },
      { id: 'b', role: 'tool', content: 'B', toolCallId: 'b', createdAt: '' },
      { id: 'media', role: 'user', content: 'Изображение', meta: { toolMedia: true }, createdAt: '' },
      { id: 'a', role: 'tool', content: 'A', toolCallId: 'a', createdAt: '' },
      { id: 'u2', role: 'user', content: 'Продолжай', createdAt: '' },
    ]);
    expect(messages.map((message) => message.toolCallId ?? message.role)).toEqual(['user', 'assistant', 'a', 'b', 'c', 'user', 'user']);
    expect(messages[4].content).toContain('Действие могло частично выполниться');
  });

  it('keeps the original request and the newest whole tool round in a long single turn', () => {
    const rounds = Array.from({ length: 20 }, (_, i) => [
      { role: 'assistant' as const, content: '', toolCalls: [{ id: `${i}`, name: 'read_file', arguments: {} }] },
      { role: 'tool' as const, content: `result-${i} ` + 'x'.repeat(500), toolCallId: `${i}` },
      { role: 'user' as const, kind: 'tool_media' as const, content: 'synthetic media' },
    ]).flat();
    const messages = trimProviderMessages([{ role: 'user', kind: 'summary', content: 'previous summary' }, { role: 'user', content: 'original request' }, ...rounds], 2000);
    expect(messages[0].content).toBe('previous summary');
    expect(messages[1].content).toBe('original request');
    expect(messages.some((message) => message.toolCallId === '0')).toBe(false);
    expect(messages.find((message) => message.toolCallId === '19')?.content).toContain('result-19');
    for (const [index, message] of messages.entries()) {
      if (message.role === 'tool') expect(messages[index - 1].toolCalls?.[0].id).toBe(message.toolCallId);
    }
  });
  it('derives a readable title from markdown-heavy prompts', () => {
    expect(deriveTitle('## Исправь **ошибку** в парсере, пожалуйста, и добавь тесты на пустой ввод и пробелы')).toBe('Исправь ошибку в парсере, пожалуйста, и добавь тесты на п…');
    expect(deriveTitle('```ts\nconst x = 1\n```')).toBe('Новая сессия');
  });

  it('trims oldest complete turns and never leaves orphan tool messages first', () => {
    const messages = [
      { role: 'user' as const, content: 'u1 ' + 'x'.repeat(200) },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: {} }] },
      { role: 'tool' as const, content: 'r1 ' + 'y'.repeat(200), toolCallId: 'c1' },
      { role: 'assistant' as const, content: 'a1 ' + 'z'.repeat(100) },
      { role: 'user' as const, content: 'u2 ' + 'w'.repeat(100) },
      { role: 'assistant' as const, content: 'a2' },
    ];
    const trimmed = trimProviderMessages(messages, 450);
    expect(trimmed[0].role).toBe('user');
    expect(trimmed[0].content).toContain('u2');
    expect(trimmed.at(-1)?.content).toBe('a2');
  });
});
