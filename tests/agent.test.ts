import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgent, trimProviderMessages, buildProviderMessages, deriveTitle, type AgentRuntime } from '../src/core/agent.js';
import type { AgentEvent, ProviderAdapter, ProviderDelta, ProviderRequest, ProviderProfile } from '../src/core/types.js';
import { setupTestEnv, writeTree, type TestEnv } from './helpers.js';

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
    expect(env.store.getMessages(result.session.id).map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant', 'tool', 'assistant']);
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

  it('runs multiple subagents in parallel and links their sessions to the parent', async () => {
    const { factory, requests } = createAdapterFactory((req, call) => {
      const isSubagent = req.system.includes('Активный режим: План');
      if (isSubagent) {
        const last = req.messages.at(-1)?.content ?? '';
        return [{ type: 'text', delta: last.includes('parser') ? 'Исследование parser: точка входа в src/parser.ts.' : 'Исследование cli: команды находятся в src/cli.ts.' }, { type: 'usage', usage: { inputTokens: 30, outputTokens: 12, totalTokens: 42 } }, { type: 'done' }];
      }
      if (call === 0) {
        return [
          { type: 'tool_call', call: { id: 's1', name: 'spawn_agent', arguments: { task: 'Изучи parser', role: 'explorer', title: 'Parser research' } } },
          { type: 'tool_call', call: { id: 's2', name: 'spawn_agent', arguments: { task: 'Изучи cli', role: 'explorer', title: 'CLI research' } } },
          { type: 'done' },
        ];
      }
      return [{ type: 'text', delta: 'Оба исследования завершены.' }, { type: 'done' }];
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory, parallelTools: true };
    const { result, events } = await collect(runtime, { prompt: 'Исследуй проект параллельно', cwd: env.workspace, mode: 'auto' });
    expect(result.error).toBeUndefined();
    expect(result.finalText).toBe('Оба исследования завершены.');
    const allSessions = env.store.listSessions({ includeChildren: true });
    const children = allSessions.filter((s) => s.parentId === result.session.id);
    expect(children).toHaveLength(2);
    expect(children.every((c) => c.mode === 'plan')).toBe(true);
    expect(requests).toHaveLength(4);
    const createdEvents = events.filter((e) => e.type === 'session_created') as Array<Extract<AgentEvent, { type: 'session_created' }>>;
    expect(createdEvents.length).toBeGreaterThanOrEqual(3);
    // Both reports are returned to the lead agent.
    const leadFinalRequest = requests[3];
    const toolOutputs = leadFinalRequest.messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n');
    expect(toolOutputs).toContain('parser: точка входа');
    expect(toolOutputs).toContain('cli: команды');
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

  it('closes tool rounds when the step limit is reached', async () => {
    const { factory } = createAdapterFactory((_req, call) => [{ type: 'tool_call', call: { id: `c${call}`, name: 'list_files', arguments: {} } }, { type: 'done' }]);
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const { result, events } = await collect(runtime, { prompt: 'Бесконечный список', cwd: env.workspace, mode: 'auto', maxSteps: 2 });
    expect(result.error).toBeUndefined();
    expect(events.some((e) => e.type === 'notice' && e.message.includes('лимит шагов'))).toBe(true);
    expect(events.filter((e) => e.type === 'tool_end')).toHaveLength(2);
  });
});

describe('message utilities', () => {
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
