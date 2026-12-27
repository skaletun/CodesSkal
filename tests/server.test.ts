import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../src/server/index.js';
import type { AgentEvent, ProviderAdapter, ProviderDelta, ProviderRequest, ProviderProfile } from '../src/core/types.js';
import { setupTestEnv, writeTree, type TestEnv } from './helpers.js';

type StreamHandler = (req: ProviderRequest, call: number) => AsyncIterable<ProviderDelta> | ProviderDelta[];

interface TestServer {
  env: TestEnv;
  running: RunningServer;
  baseUrl: string;
  requests: ProviderRequest[];
  close(): Promise<void>;
}

async function createServer(handler: StreamHandler, configureEnv?: (env: TestEnv) => void): Promise<TestServer> {
  const env = setupTestEnv(configureEnv);
  const requests: ProviderRequest[] = [];
  let calls = 0;
  const adapterFactory = (_profile: ProviderProfile): ProviderAdapter => ({
    async *stream(req) {
      requests.push(req);
      yield* handler(req, calls++);
    },
  });
  const running = await startServer({ port: 0, host: '127.0.0.1', serveWeb: false, quiet: true, runtimeOptions: { adapterFactory } });
  return {
    env,
    running,
    baseUrl: running.url,
    requests,
    async close() {
      await running.close();
      env.cleanup();
    },
  };
}

async function request<T = unknown>(server: TestServer, pathname: string, init?: RequestInit): Promise<{ status: number; data: T; headers: Headers }> {
  const response = await fetch(`${server.baseUrl}${pathname}`, {
    ...init,
    headers: init?.body && typeof init.body === 'string' ? { 'content-type': 'application/json', ...(init.headers ?? {}) } : init?.headers,
  });
  const type = response.headers.get('content-type') ?? '';
  const data = type.includes('application/json') ? ((await response.json()) as T) : ((await response.text()) as unknown as T);
  return { status: response.status, data, headers: response.headers };
}

async function readSse(response: Response, onEvent: (event: AgentEvent | { type: 'stream_end' }) => void): Promise<void> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary: number;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (!data) continue;
      try {
        onEvent(JSON.parse(data) as AgentEvent | { type: 'stream_end' });
      } catch {
        // ignore keep-alive fragments
      }
    }
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('HTTP server', () => {
  it('delivers an explicit queued follow-up within the active run after its pending tool', async () => {
    const server = await createServer((req, index) => {
      if (index === 0) return [{ type: 'tool_call', call: {
        id: 'ongoing-action', name: 'write_file', arguments: { path: 'during-steer.txt', content: 'completed' },
      } }];
      expect(req.messages.find((message) => message.toolCallId === 'ongoing-action')?.content).toContain('during-steer.txt');
      expect(req.messages.at(-1)?.content).toBe('Уточнение из очереди');
      return [{ type: 'text', delta: 'Учёл уточнение и сохранил результат.' }];
    });
    cleanups.push(server.close);
    const session = server.running.runtime.store.createSession({ cwd: server.env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'agent' });
    const response = await fetch(`${server.baseUrl}/api/chat/stream`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, prompt: 'Запусти действие' }),
      signal: AbortSignal.timeout(10_000),
    });
    const events: Array<AgentEvent | { type: 'stream_end' }> = [];
    let runId = '';
    let approvalId = '';
    const approvalReady = Promise.withResolvers<void>();
    const reading = readSse(response, (event) => {
      events.push(event);
      if (event.type === 'run_start') runId = event.runId;
      if (event.type === 'approval_required') {
        approvalId = event.request.id;
        approvalReady.resolve();
      }
    });
    await approvalReady.promise;
    const steer = (sessionId: string) => request(server, `/api/chat/runs/${runId}/steer`, {
      method: 'POST', body: JSON.stringify({ id: 'queued-test', sessionId, prompt: 'Уточнение из очереди' }),
    });
    expect((await steer('another-session')).status).toBe(409);
    expect((await steer(session.id)).status).toBe(202);
    expect((await steer(session.id)).status).toBe(202);
    expect(server.running.runtime.pendingApprovals.has(approvalId)).toBe(true);
    expect((await request(server, `/api/approvals/${approvalId}`, {
      method: 'POST', body: JSON.stringify({ approved: true }),
    })).status).toBe(200);
    await reading;
    expect(events.filter((event) => event.type === 'run_start')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'user_steered')).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', outcome: 'completed' }));
    expect(fs.readFileSync(path.join(server.env.workspace, 'during-steer.txt'), 'utf8')).toBe('completed');
    expect(server.requests).toHaveLength(2);
    expect(server.requests.every((provider) => provider.maxTokens === 16_384)).toBe(true);
    expect((await steer(session.id)).status).toBe(409);
  });

  it('rejects concurrent edits or turns in one session while allowing independent sessions and a clean stop', async () => {
    const server = await createServer((req) => req.messages.findLast((message) => message.role === 'user')?.content === 'Ожидай подтверждения'
      ? [{ type: 'tool_call', call: { id: 'confirm-write', name: 'write_file', arguments: { path: 'cancelled.txt', content: 'must not run' } } }]
      : [{ type: 'text', delta: 'Другой запрос выполнен.' }]);
    cleanups.push(server.close);
    const session = server.running.runtime.store.createSession({ cwd: server.env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'agent' });
    const send = (prompt: string, sessionId?: string) => fetch(`${server.baseUrl}/api/chat/stream`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, prompt, cwd: server.env.workspace }),
      signal: AbortSignal.timeout(10_000),
    });
    const response = await send('Ожидай подтверждения', session.id);
    let hold!: () => void;
    const waiting = new Promise<void>((resolve) => { hold = resolve; });
    let runId = '';
    const events: Array<AgentEvent | { type: 'stream_end' }> = [];
    const reading = readSse(response, (event) => {
      events.push(event);
      if (event.type === 'run_start') runId = event.runId;
      if (event.type === 'approval_required') hold();
    });
    await waiting;
    const duplicate = await send('Дублирующий запрос', session.id);
    expect(duplicate.status).toBe(409);
    await duplicate.json();
    const user = server.running.runtime.store.getMessages(session.id).find((message) => message.role === 'user')!;
    expect((await request(server, `/api/sessions/${session.id}/messages/${user.id}`, { method: 'DELETE' })).status).toBe(409);
    expect((await request(server, `/api/sessions/${session.id}`, { method: 'DELETE' })).status).toBe(409);
    expect(await (await send('Независимый запрос')).text()).toContain('Другой запрос выполнен.');
    expect((await request(server, `/api/chat/runs/${runId}/stop`, { method: 'POST' })).status).toBe(200);
    await reading;
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', outcome: 'aborted' }));
    expect(server.running.runtime.pendingApprovals.size).toBe(0);
    expect(fs.existsSync(path.join(server.env.workspace, 'cancelled.txt'))).toBe(false);
    expect(await (await send('После остановки', session.id)).text()).toContain('Другой запрос выполнен.');
  });

  it('serves health, config and capabilities; validates and updates config and profiles', async () => {
    const server = await createServer(() => [{ type: 'done' }]);
    cleanups.push(server.close);
    const health = await request<{ ok: boolean; name: string; version: string }>(server, '/api/health');
    expect(health.status).toBe(200);
    expect(health.data).toMatchObject({ ok: true, name: 'CodesSkal', version: '0.9.13' });

    const config = await request<{ config: { provider: string; agent: { maxSteps: number } }; capabilities: { media: { available: boolean }; profiles: Array<{ id: string; ready: boolean }> } }>(server, '/api/config');
    expect(config.status).toBe(200);
    expect(config.data.config.provider).toBe('deepseek');
    expect(config.data.capabilities.profiles.map((p) => p.id)).toContain('deepseek');
    expect(typeof config.data.capabilities.media.available).toBe('boolean');

    const put = await request<{ config: { agent: { maxSteps: number; maxTokens: number } } }>(server, '/api/config', { method: 'PUT', body: JSON.stringify({ agent: { maxSteps: 12, maxTokens: 2048 } }) });
    expect(put.status).toBe(200);
    expect(put.data.config.agent).toMatchObject({ maxSteps: 12, maxTokens: 2048 });

    const created = await request<{ profile: { id: string; name: string } }>(server, '/api/profiles', { method: 'POST', body: JSON.stringify({ id: 'local-gw', name: 'Local Gateway', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'k', model: 'my-model' }) });
    expect(created.status).toBe(201);
    expect(created.data.profile.id).toBe('local-gw');
    const activate = await request<{ config: { provider: string } }>(server, '/api/profiles/local-gw/activate', { method: 'POST', body: '{}' });
    expect(activate.status).toBe(200);
    expect(activate.data.config.provider).toBe('local-gw');
    const updated = await request<{ profile: { model: string; visionModel?: string } }>(server, '/api/profiles/local-gw', { method: 'PUT', body: JSON.stringify({ model: 'my-vision-model', visionModel: 'vision-extra' }) });
    expect(updated.status).toBe(200);
    expect(updated.data.profile.model).toBe('my-vision-model');
    const delActive = await request<{ error: string }>(server, '/api/profiles/local-gw', { method: 'DELETE' });
    expect(delActive.status).toBe(400);
    await request(server, '/api/profiles/deepseek/activate', { method: 'POST', body: '{}' });
    const deleted = await request<{ ok: boolean }>(server, '/api/profiles/local-gw', { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    const builtinDelete = await request<{ error: string }>(server, '/api/profiles/deepseek', { method: 'DELETE' });
    expect(builtinDelete.status).toBe(400);
    const invalid = await request<{ error: string }>(server, '/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Bad', baseUrl: 'http://x' }) });
    expect(invalid.status).toBe(400);
  });

  it('streams chat SSE with real tool execution, then supports session CRUD, fork and export', async () => {
    let call = 0;
    settingsProvider(); // keep type imports used in strict mode helper below
    const server = await createServer(
      (_req, _call) => {
        if (call++ === 0) {
          return [
            { type: 'reasoning', delta: 'Создам файл.' },
            { type: 'tool_call', call: { id: 'srv_c1', name: 'write_file', arguments: { path: 'hello.txt', content: 'Привет из сервера!\n' } } },
            { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } },
            { type: 'done', finishReason: 'tool_calls' },
          ];
        }
        return [
          { type: 'text', delta: 'Файл **hello.txt** создан.' },
          { type: 'usage', usage: { inputTokens: 120, outputTokens: 10, totalTokens: 130 } },
          { type: 'done', finishReason: 'stop' },
        ];
      },
      (config) => {
        config.profiles.deepseek.apiKey = 'test-key';
      },
    );
    cleanups.push(server.close);
    // Extra calls from a reused adapter are independent per request; the handler uses the shared counter above.
    const response = await fetch(`${server.baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'Создай файл hello.txt', cwd: server.env.workspace, mode: 'auto', profileId: 'deepseek', model: 'deepseek-chat' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const events: Array<AgentEvent | { type: 'stream_end' }> = [];
    await readSse(response, (event) => events.push(event));
    const created = events.find((e) => e.type === 'session_created') as Extract<AgentEvent, { type: 'session_created' }>;
    expect(created?.session.id).toBeTruthy();
    expect(fs.readFileSync(path.join(server.env.workspace, 'hello.txt'), 'utf8')).toBe('Привет из сервера!\n');
    expect(events.some((e) => e.type === 'tool_start' && e.call.name === 'write_file')).toBe(true);
    expect(events.some((e) => e.type === 'tool_end' && e.call.name === 'write_file' && e.result.ok)).toBe(true);
    expect(events.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('')).toContain('Файл **hello.txt** создан.');
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(events.at(-1)?.type).toBe('stream_end');

    const sessionId = created.session.id;
    const list = await request<{ sessions: Array<{ id: string; title: string }> }>(server, '/api/sessions');
    expect(list.data.sessions.some((s) => s.id === sessionId)).toBe(true);
    const detail = await request<{ session: { id: string; meta: { usage: { totalTokens: number } } }; messages: Array<{ role: string }> }>(server, `/api/sessions/${sessionId}`);
    expect(detail.data.messages[0]).toMatchObject({ role: 'user', content: 'Создай файл hello.txt' });
    expect(detail.data.session.meta.usage.totalTokens).toBe(230);
    expect(detail.data.session.messages).toBeUndefined();
    const rename = await request<{ session: { title: string } }>(server, `/api/sessions/${sessionId}`, { method: 'PATCH', body: JSON.stringify({ title: 'Приветственный файл', pinned: true }) });
    expect(rename.data.session.title).toBe('Приветственный файл');
    const fork = await request<{ session: { id: string; title: string } }>(server, `/api/sessions/${sessionId}/fork`, { method: 'POST', body: '{}' });
    expect(fork.status).toBe(201);
    expect(fork.data.session.id).not.toBe(sessionId);
    expect(fork.data.session.title).toContain('ветка');
    const exported = await request<string>(server, `/api/sessions/${sessionId}/export?format=md`);
    expect(exported.status).toBe(200);
    expect(exported.data).toContain('# Приветственный файл');
    expect(exported.data).toContain('Файл **hello.txt** создан.');
    const exportedJson = await request<{ session: { id: string }; messages: unknown[] }>(server, `/api/sessions/${sessionId}/export?format=json`);
    expect(exportedJson.data.session.id).toBe(sessionId);
    expect(exportedJson.data.messages.length).toBeGreaterThan(3);
    const removed = await request<{ ok: boolean }>(server, `/api/sessions/${sessionId}`, { method: 'DELETE' });
    expect(removed.data.ok).toBe(true);
    const missing = await request<{ error: string }>(server, `/api/sessions/${sessionId}`);
    expect(missing.status).toBe(404);
  });

  it('pauses an agent-mode run for approval and resumes after POST /api/approvals/:id', async () => {
    let call = 0;
    const server = await createServer(
      () => {
        if (call++ === 0) {
          return [
            { type: 'tool_call', call: { id: 'run_1', name: 'run_command', arguments: { command: 'node -e "console.log(6*7)"' } } },
            { type: 'done', finishReason: 'tool_calls' },
          ];
        }
        return [{ type: 'text', delta: 'Команда выполнена.' }, { type: 'done', finishReason: 'stop' }];
      },
      (config) => {
        config.profiles.deepseek.apiKey = 'test-key';
      },
    );
    cleanups.push(server.close);
    const response = await fetch(`${server.baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'Посчитай 6*7 командой', cwd: server.env.workspace, mode: 'agent' }),
    });
    const events: Array<AgentEvent | { type: 'stream_end' }> = [];
    let approved = false;
    await readSse(response, (event) => {
      events.push(event);
      if (event.type === 'approval_required' && !approved) {
        approved = true;
        // Resolve the approval asynchronously while the SSE stream is still open.
        void fetch(`${server.baseUrl}/api/approvals/${event.request.id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approved: true, remember: false }),
        }).then(async (res) => {
          expect(res.status).toBe(200);
        });
      }
    });
    expect(approved).toBe(true);
    const requested = events.find((e) => e.type === 'approval_required') as Extract<AgentEvent, { type: 'approval_required' }>;
    expect(requested.request.title).toBe('Запустить команду?');
    expect(requested.request.detail).toContain('6*7');
    expect(events.some((e) => e.type === 'approval_resolved' && e.approved === true)).toBe(true);
    const toolEnd = events.find((e) => e.type === 'tool_end') as Extract<AgentEvent, { type: 'tool_end' }>;
    expect(toolEnd.result.ok).toBe(true);
    expect(toolEnd.result.output).toContain('42');
    expect(events.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('')).toContain('Команда выполнена.');
    const stale = await request<{ error: string }>(server, '/api/approvals/does-not-exist', { method: 'POST', body: JSON.stringify({ approved: true }) });
    expect(stale.status).toBe(404);
  });

  it('reads files, trees, uploads and serves uploaded media', async () => {
    const server = await createServer(() => [{ type: 'done' }]);
    cleanups.push(server.close);
    writeTree(server.env.workspace, { 'src/index.ts': 'console.log("hi");\n', 'README.md': '# Test workspace\n', 'data.bin': '\0\1\2\3' });
    const tree = await request<{ nodes: Array<{ name: string; type: string }> }>(server, `/api/fs/tree?cwd=${encodeURIComponent(server.env.workspace)}`);
    expect(tree.status).toBe(200);
    expect(tree.data.nodes.map((n) => n.name)).toEqual(expect.arrayContaining(['src', 'README.md', 'data.bin']));
    const subTree = await request<{ nodes: Array<{ name: string }> }>(server, `/api/fs/tree?cwd=${encodeURIComponent(server.env.workspace)}&path=src`);
    expect(subTree.data.nodes[0]?.name).toBe('index.ts');
    const file = await request<{ content: string; binary: boolean; truncated: boolean }>(server, `/api/fs/file?cwd=${encodeURIComponent(server.env.workspace)}&path=src/index.ts`);
    expect(file.data).toMatchObject({ content: 'console.log("hi");\n', binary: false, truncated: false });
    const binary = await request<{ binary: boolean }>(server, `/api/fs/file?cwd=${encodeURIComponent(server.env.workspace)}&path=data.bin`);
    expect(binary.data.binary).toBe(true);

    const payload = Buffer.from('hello upload');
    const upload = await fetch(`${server.baseUrl}/api/upload?cwd=${encodeURIComponent(server.env.workspace)}&sessionId=test&name=${encodeURIComponent('note.txt')}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: payload });
    expect(upload.status).toBe(201);
    const upData = (await upload.json()) as { attachment: { path: string; name: string; kind: string; size: number; mimeType: string } };
    expect(upData.attachment).toMatchObject({ name: 'note.txt', kind: 'file', size: payload.length });
    expect(fs.existsSync(upData.attachment.path)).toBe(true);
    const media = await fetch(`${server.baseUrl}/api/media?path=${encodeURIComponent(upData.attachment.path)}`);
    expect(media.status).toBe(200);
    expect(media.headers.get('content-type')).toContain('text/plain');
    expect(await media.text()).toBe('hello upload');
    const ranged = await fetch(`${server.baseUrl}/api/media?path=${encodeURIComponent(upData.attachment.path)}`, { headers: { range: 'bytes=0-4' } });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe('hello');
    const empty = await fetch(`${server.baseUrl}/api/upload?cwd=${encodeURIComponent(server.env.workspace)}&name=empty.bin`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(0) });
    expect(empty.status).toBe(400);
  });

  it('loads legacy desktop settings and retains only ComputerUse options', async () => {
    const server = await createServer(() => []);
    cleanups.push(server.close);
    const configFile = path.join(server.env.home, 'config.json');
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const computer = { mouseSpeed: 'fast', stepDelayMs: 120, mode: 'dry-run' };
    config.computer = { ...computer, continuous: true, voiceAutoSpeak: true, maxSteps: 42 };
    fs.writeFileSync(configFile, JSON.stringify(config));

    const loaded = await request<{ config: { computer: unknown } }>(server, '/api/config');
    expect(loaded.status).toBe(200);
    expect(loaded.data.config.computer).toEqual(computer);

    const saved = await request(server, '/api/config', { method: 'PUT', body: JSON.stringify({ ui: { locale: 'en' } }) });
    expect(saved.status).toBe(200);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).computer).toEqual(computer);

    expect((await request(server, '/api/skaldeep/state')).status).toBe(404);
    expect((await request(server, '/api/tts/status')).status).toBe(404);
  });

  it('exposes git, console, modes and plugins', async () => {
    const server = await createServer(() => [{ type: 'done' }]);
    cleanups.push(server.close);
    writeTree(server.env.workspace, { 'notes.txt': 'line one\n' });
    const git = (args: string[]) => spawnSync('git', args, { cwd: server.env.workspace, windowsHide: true });
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'CodesSkal Test']);
    const log = await request<{ commits: unknown[] }>(server, `/api/git/log?cwd=${encodeURIComponent(server.env.workspace)}`);
    expect(log.status).toBe(200);
    expect(Array.isArray(log.data.commits)).toBe(true);
    const status = await request<{ isRepo: boolean; files: Array<{ path: string; status: string }>; branch: string }>(server, `/api/git/status?cwd=${encodeURIComponent(server.env.workspace)}`);
    expect(status.data.isRepo).toBe(true);
    expect(status.data.files.some((f) => f.path === 'notes.txt' && f.status === 'untracked')).toBe(true);
    const diff = await request<{ diff: string }>(server, `/api/git/diff?cwd=${encodeURIComponent(server.env.workspace)}&file=notes.txt`);
    expect(diff.data.diff).toContain('+line one');
    const commit = await request<{ ok: boolean; hash?: string; status: { files: unknown[] } }>(server, '/api/git/commit', { method: 'POST', body: JSON.stringify({ cwd: server.env.workspace, message: 'Add notes' }) });
    expect(commit.data.ok).toBe(true);
    expect(commit.data.hash).toBeTruthy();
    expect(commit.data.status.files).toHaveLength(0);
    const emptyCommit = await request<{ ok: boolean; output: string }>(server, '/api/git/commit', { method: 'POST', body: JSON.stringify({ cwd: server.env.workspace, message: 'Nothing' }) });
    expect(emptyCommit.data.ok).toBe(false);
    expect(emptyCommit.data.output.length).toBeGreaterThan(0);

    const terminal = await request<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>(server, '/api/terminal/run', { method: 'POST', body: JSON.stringify({ cwd: server.env.workspace, command: 'node -e "console.log(\'console-ok\')"' }) });
    expect(terminal.data.exitCode).toBe(0);
    expect(terminal.data.stdout).toContain('console-ok');
    const failingTerminal = await request<{ exitCode: number; stderr: string }>(server, '/api/terminal/run', { method: 'POST', body: JSON.stringify({ cwd: server.env.workspace, command: 'node -e "process.stderr.write(\'bad\'); process.exit(2)"' }) });
    expect(failingTerminal.data.exitCode).toBe(2);
    expect(failingTerminal.data.stderr).toContain('bad');
    const emptyTerminal = await request<{ error: string }>(server, '/api/terminal/run', { method: 'POST', body: JSON.stringify({ cwd: server.env.workspace, command: '   ' }) });
    expect(emptyTerminal.status).toBe(400);

    const mode = await request<{ mode: { id: string; name: string; permission: string }; modes: Array<{ id: string }> }>(server, '/api/modes', { method: 'POST', body: JSON.stringify({ cwd: server.env.workspace, id: 'tester', name: 'Тестировщик', description: 'Пишет тесты', permission: 'ask', systemPrompt: 'Ты — тестировщик. Проверяй граничные случаи.', allowedTools: ['read_file', 'write_file', 'run_command'] }) });
    expect(mode.status).toBe(201);
    expect(mode.data.mode).toMatchObject({ id: 'tester', name: 'Тестировщик', permission: 'ask' });
    expect(fs.existsSync(path.join(server.env.workspace, '.codeskal', 'modes', 'tester.json'))).toBe(true);
    const duplicateMode = await request<{ error: string }>(server, '/api/modes', { method: 'POST', body: JSON.stringify({ cwd: server.env.workspace, id: 'tester', name: 'X', systemPrompt: 'Y' }) });
    expect(duplicateMode.status).toBe(409);
    const context = await request<{ modes: Array<{ id: string }>; skills: unknown[]; commands: unknown[] }>(server, `/api/context?cwd=${encodeURIComponent(server.env.workspace)}`);
    expect(context.data.modes.map((m) => m.id)).toContain('tester');

    const installExample = await request<{ ok: boolean; id: string }>(server, '/api/plugins/install-example', { method: 'POST', body: JSON.stringify({ id: 'release-kit' }) });
    expect(installExample.status).toBe(201);
    expect(installExample.data.id).toBe('release-kit');
    const plugins = await request<{ plugins: Array<{ id: string; enabled: boolean; skills: number; commands: number; hooks: Record<string, string[]> }> }>(server, `/api/plugins?cwd=${encodeURIComponent(server.env.workspace)}`);
    const releaseKit = plugins.data.plugins.find((p) => p.id === 'release-kit');
    expect(releaseKit).toMatchObject({ id: 'release-kit', enabled: true, skills: 1, commands: 1 });
    expect(releaseKit?.hooks['user.prompt']?.length).toBe(1);
    const ctxAfter = await request<{ commands: Array<{ name: string }>; skills: Array<{ name: string }>; modes: Array<{ id: string }> }>(server, `/api/context?cwd=${encodeURIComponent(server.env.workspace)}`);
    expect(ctxAfter.data.commands.map((c) => c.name)).toContain('release');
    expect(ctxAfter.data.skills.map((s) => s.name)).toContain('changelog');
    expect(ctxAfter.data.modes.map((m) => m.id)).toContain('release-auditor');
    const toggle = await request<{ ok: boolean }>(server, '/api/plugins/release-kit/toggle', { method: 'POST', body: JSON.stringify({ enabled: false, cwd: server.env.workspace }) });
    expect(toggle.data.ok).toBe(true);
    const ctxOff = await request<{ commands: Array<{ name: string }> }>(server, `/api/context?cwd=${encodeURIComponent(server.env.workspace)}`);
    expect(ctxOff.data.commands.map((c) => c.name)).not.toContain('release');
    const removePlugin = await request<{ ok: boolean }>(server, '/api/plugins/release-kit', { method: 'DELETE' });
    expect(removePlugin.data.ok).toBe(true);

    const notFound = await request<{ error: string }>(server, '/api/nope');
    expect(notFound.status).toBe(404);
  });
});

// Keep type-only imports referenced without affecting runtime.
function settingsProvider(): ProviderProfile | undefined {
  return undefined;
}
