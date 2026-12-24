import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { PtyManager } from '../src/core/pty.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import { setupTestEnv, type TestEnv } from './helpers.js';

async function waitUntil(predicate: () => boolean, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('PTY terminal', () => {
  const envs: TestEnv[] = [];
  const servers: RunningServer[] = [];
  const managers: PtyManager[] = [];
  afterEach(async () => {
    while (servers.length) await servers.pop()!.close();
    while (managers.length) managers.pop()!.closeAll();
    while (envs.length) envs.pop()!.cleanup();
  });

  it('spawns a real interactive shell, executes input, resizes and reports exit', async () => {
    const env = setupTestEnv();
    envs.push(env);
    const manager = new PtyManager();
    managers.push(manager);
    const shells = manager.listShells();
    expect(shells.length).toBeGreaterThan(0);
    expect(shells.some((s) => s.recommended)).toBe(true);
    const session = manager.create({ cwd: env.workspace, cols: 90, rows: 26 });
    expect(session.exited).toBe(false);
    expect(session.cwd).toBe(env.workspace);
    expect(session.pid).toBeGreaterThan(0);
    expect(session.cols).toBe(90);
    expect(manager.list().some((s) => s.id === session.id)).toBe(true);
    let output = '';
    let exitEvent: { exitCode: number; signal?: number } | undefined;
    const unsubscribe = manager.subscribe(session.id, {
      data: (data) => { output += data; },
      exit: (event) => { exitEvent = event; },
    });
    expect(manager.resize(session.id, 120, 32)).toBe(true);
    expect(manager.get(session.id)).toMatchObject({ cols: 120, rows: 32 });
    // The command is constructed so that the echoed input differs from the produced output.
    const command = `node -e "console.log(['PTY', 'LIVE', 6*7].join('_'))"`;
    expect(manager.write(session.id, `${command}\r`)).toBe(true);
    await waitUntil(() => output.includes('PTY_LIVE_42'), 10000, 'PTY command output');
    expect(output).toContain('PTY_LIVE_42');
    manager.write(session.id, 'exit\r');
    await waitUntil(() => !!exitEvent, 8000, 'shell exit');
    expect(manager.get(session.id)?.exited).toBe(true);
    unsubscribe();
    expect(manager.kill(session.id)).toBe(true);
    expect(manager.kill('missing-id')).toBe(false);
    expect(() => manager.create({ cwd: env.workspace + '-missing' })).toThrow(/не найден/i);
  });

  it('serves shells and PTY sessions over HTTP and bridges a WebSocket to the shell', async () => {
    const env = setupTestEnv();
    envs.push(env);
    const running = await startServer({ port: 0, host: '127.0.0.1', serveWeb: false, quiet: true });
    servers.push(running);
    const base = running.url;
    const shellsRes = await fetch(`${base}/api/pty/shells`);
    expect(shellsRes.status).toBe(200);
    const shells = (await shellsRes.json()) as { shells: Array<{ id: string; label: string }> };
    expect(shells.shells.length).toBeGreaterThan(0);
    const bad = await fetch(`${base}/api/pty`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: env.workspace + '-nope' }) });
    expect(bad.status).toBe(400);
    const createdRes = await fetch(`${base}/api/pty`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: env.workspace, cols: 84, rows: 24 }) });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { session: { id: string; shellId: string; cols: number } };
    const id = created.session.id;

    const wsUrl = `${base.replace('http://', 'ws://')}/api/pty/${id}?cols=100&rows=30`;
    const messages: Array<Record<string, unknown>> = [];
    let outputs = '';
    const ws = new WebSocket(wsUrl);
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>;
      messages.push(message);
      if (message.type === 'output' && typeof message.data === 'string') outputs += message.data;
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`WebSocket did not open; messages=${JSON.stringify(messages)}`)), 6000);
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    await waitUntil(() => messages.some((m) => m.type === 'ready'), 5000, 'ready frame');
    const ready = messages.find((m) => m.type === 'ready')!;
    expect(ready).toMatchObject({ id, cwd: env.workspace, cols: 100, rows: 30 });
    ws.send(JSON.stringify({ type: 'resize', cols: 110, rows: 33 }));
    ws.send(JSON.stringify({ type: 'ping' }));
    ws.send(JSON.stringify({ type: 'input', data: `node -e "console.log(['WS', 'OK', 6*7].join('_'))"\r` }));
    await waitUntil(() => outputs.includes('WS_OK_42'), 12000, 'WebSocket PTY output');
    expect(outputs).toContain('WS_OK_42');
    await waitUntil(() => messages.some((m) => m.type === 'pong'), 3000, 'pong frame');
    expect(running.runtime.pty.get(id)).toMatchObject({ cols: 110, rows: 33 });
    // A late second client can attach to the same live shell and receives its output.
    const ws2 = new WebSocket(wsUrl);
    const messages2: Array<Record<string, unknown>> = [];
    let outputs2 = '';
    ws2.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>;
      messages2.push(message);
      if (message.type === 'output' && typeof message.data === 'string') outputs2 += message.data;
    });
    await waitUntil(() => messages2.some((m) => m.type === 'ready'), 5000, 'second ready');
    ws2.send(JSON.stringify({ type: 'input', data: `node -e "console.log(['SECOND', 'CLIENT', 6*7].join('_'))"\r` }));
    await waitUntil(() => outputs.includes('SECOND_CLIENT_42') && outputs2.includes('SECOND_CLIENT_42'), 12000, 'shared output');
    const del = await fetch(`${base}/api/pty/${id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    await waitUntil(() => ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING, 5000, 'ws close after delete');
    expect(running.runtime.pty.get(id)).toBeUndefined();
    ws.close();
    ws2.close();
    const sessionsRes = await fetch(`${base}/api/pty`);
    expect((await sessionsRes.json()) as { sessions: unknown[] }).toMatchObject({ sessions: [] });
  });
});
