import { afterEach, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../src/server/index.js';
import { setupTestEnv, type TestEnv } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function jsonFetch<T>(baseUrl: string, pathname: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const response = await fetch(`${baseUrl}${pathname}`, { ...init, headers: init?.body ? { 'content-type': 'application/json' } : undefined });
  return { status: response.status, data: (await response.json()) as T };
}

function seed(env: TestEnv) {
  const session = env.store.createSession({ title: 'Rewind test', cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'agent' });
  const u1 = env.store.addMessage(session.id, { role: 'user', content: 'Первый запрос' });
  const a1 = env.store.addMessage(session.id, { role: 'assistant', content: 'Первый ответ', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a' } }] });
  const t1 = env.store.addMessage(session.id, { role: 'tool', content: 'first result', toolCallId: 'c1', toolName: 'read_file' });
  const a1b = env.store.addMessage(session.id, { role: 'assistant', content: 'Первый ответ завершён' });
  const u2 = env.store.addMessage(session.id, { role: 'user', content: 'Второй запрос' });
  const a2 = env.store.addMessage(session.id, { role: 'assistant', content: 'Второй ответ' });
  const u3 = env.store.addMessage(session.id, { role: 'user', content: 'Третий запрос' });
  const a3 = env.store.addMessage(session.id, { role: 'assistant', content: 'Третий ответ' });
  return { session, u1, a1, t1, a1b, u2, a2, u3, a3 };
}

describe('User request rollback, edit foundation and turn deletion', () => {
  it('deletes only the chosen user turn and keeps previous/next turns intact', () => {
    const env = setupTestEnv();
    cleanups.push(() => env.cleanup());
    const { session, u1, a1, t1, a1b, u2, a2, u3, a3 } = seed(env);
    expect(env.store.deleteMessageTurn(session.id, u2.id)).toBe(2);
    expect(env.store.getMessages(session.id).map((m) => m.id)).toEqual([u1.id, a1.id, t1.id, a1b.id, u3.id, a3.id]);
    // Last turn deletion removes it completely; a non-existent id is a no-op.
    expect(env.store.deleteMessageTurn(session.id, u3.id)).toBe(2);
    expect(env.store.getMessages(session.id).map((m) => m.id)).toEqual([u1.id, a1.id, t1.id, a1b.id]);
    expect(env.store.deleteMessageTurn(session.id, 'missing')).toBe(0);
    // Other session cannot delete this session's turn.
    const other = env.store.createSession({ title: 'Other', cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'agent' });
    const foreign = env.store.addMessage(other.id, { role: 'user', content: 'Другой' });
    expect(env.store.deleteMessageTurn(session.id, foreign.id)).toBe(0);
    expect(env.store.getMessages(other.id)).toHaveLength(1);
  });

  it('rewinds from a user request inclusive and clears stale plan/compaction', async () => {
    const env = setupTestEnv();
    cleanups.push(() => env.cleanup());
    const running: RunningServer = await startServer({ port: 0, host: '127.0.0.1', serveWeb: false, quiet: true, runtimeOptions: {} });
    cleanups.push(() => running.close());
    const store = running.runtime.store;
    const session = store.createSession({ title: 'Rewind API', cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'agent' });
    const u1 = store.addMessage(session.id, { role: 'user', content: 'Первый' });
    const a1 = store.addMessage(session.id, { role: 'assistant', content: 'Ответ' });
    const u2 = store.addMessage(session.id, { role: 'user', content: 'Второй' });
    const a2 = store.addMessage(session.id, { role: 'assistant', content: 'Ответ 2' });
    const u3 = store.addMessage(session.id, { role: 'user', content: 'Третий' });
    const a3 = store.addMessage(session.id, { role: 'assistant', content: 'Ответ 3' });
    store.updateSession(session.id, { meta: { plan: [{ id: 'p', text: 'Старый план', status: 'in_progress' }], compaction: { summary: 'old', cutoffMessageId: u2.id, createdAt: new Date().toISOString(), originalMessages: 2, summarizedMessages: 2 } } });
    const rolled = await jsonFetch<{ ok: boolean; removed: number; session: { meta: { plan?: unknown[]; compaction?: unknown } }; messages: Array<{ id: string }> }>(running.url, `/api/sessions/${session.id}/messages/${u2.id}?mode=from`, { method: 'DELETE' });
    expect(rolled.status).toBe(200);
    expect(rolled.data).toMatchObject({ ok: true, removed: 4 });
    expect(rolled.data.messages.map((m) => m.id)).toEqual([u1.id, a1.id]);
    expect(rolled.data.session.meta.plan).toEqual([]);
    expect(rolled.data.session.meta.compaction).toBeUndefined();
    // Delete the remaining single turn, then deleting a removed id returns 404.
    const deleted = await jsonFetch<{ removed: number; messages: unknown[] }>(running.url, `/api/sessions/${session.id}/messages/${u1.id}?mode=turn`, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    expect(deleted.data.removed).toBe(2);
    expect(deleted.data.messages).toEqual([]);
    expect((await jsonFetch(running.url, `/api/sessions/${session.id}/messages/${u1.id}?mode=turn`, { method: 'DELETE' })).status).toBe(404);
  });

  it('validates ownership/role and returns updated messages after turn deletion', async () => {
    const env = setupTestEnv();
    cleanups.push(() => env.cleanup());
    const running = await startServer({ port: 0, host: '127.0.0.1', serveWeb: false, quiet: true, runtimeOptions: {} });
    cleanups.push(() => running.close());
    const { session, u1, a1, u2, a2, u3, a3 } = seed({ ...env, store: running.runtime.store });
    const turn = await jsonFetch<{ removed: number; messages: Array<{ id: string; content: string }> }>(running.url, `/api/sessions/${session.id}/messages/${u2.id}?mode=turn`, { method: 'DELETE' });
    expect(turn.status).toBe(200);
    expect(turn.data.removed).toBe(2);
    expect(turn.data.messages.map((m) => m.content)).toContain('Первый запрос');
    expect(turn.data.messages.map((m) => m.id)).not.toContain(u2.id);
    expect(turn.data.messages.map((m) => m.id)).not.toContain(a2.id);
    expect(turn.data.messages.map((m) => m.id)).toEqual(expect.arrayContaining([u1.id, a1.id, u3.id, a3.id]));
    expect((await jsonFetch(running.url, `/api/sessions/${session.id}/messages/${a1.id}?mode=turn`, { method: 'DELETE' })).status).toBe(400);
    const other = running.runtime.store.createSession({ title: 'Other', cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'agent' });
    expect((await jsonFetch(running.url, `/api/sessions/${other.id}/messages/${u1.id}?mode=turn`, { method: 'DELETE' })).status).toBe(404);
    expect((await jsonFetch(running.url, `/api/sessions/${other.id}/messages/${u1.id}?mode=from`, { method: 'DELETE' })).status).toBe(404);
  });
});
