import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgent, type AgentRuntime } from '../src/core/agent.js';
import { runShellCommand } from '../src/core/tools/shell.js';
import { setupTestEnv, writeTree, type TestEnv } from './helpers.js';

const isWindows = process.platform === 'win32';
const fixture = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [role, tag, action, root, shell, child] = process.argv.slice(2);
const inherit = action === 'root-early' || action === 'late-output';
const start = (...args) => spawn(process.execPath, [__filename, ...args], {
  // Avoid libuv's own kill-on-close jobs, so the test exercises the Rust worker's job.
  stdio: inherit ? 'inherit' : 'ignore', detached: true, windowsHide: true,
});
const waitForRelease = () => setInterval(() => {
  if (fs.existsSync(tag + '.release')) process.exit(0);
}, 20);

if (role === 'root') {
  start('child', tag, action, String(process.pid), String(process.ppid));
  setInterval(() => {
    if (action === 'crash' && fs.existsSync(tag + '.ready')) process.exit(37);
    if (inherit && fs.existsSync(tag + '.ready')) process.exit(0);
    if (fs.existsSync(tag + '.release')) process.stdout.write('готово: ' + tag + '\\n', () => process.exit(0));
  }, 20);
} else if (role === 'child') {
  start('grandchild', tag, action, root, shell, String(process.pid));
  if (action !== 'late-output') waitForRelease();
} else {
  fs.writeFileSync(tag + '.tmp', JSON.stringify({ root: +root, shell: +shell, child: +child, grandchild: process.pid }));
  fs.renameSync(tag + '.tmp', tag + '.ready');
  if (action === 'late-output') {
    setTimeout(() => process.stdout.write('поздний вывод\\n', () => process.exit(0)), 250);
  } else {
    waitForRelease();
  }
}
`;

interface Family {
  root: number;
  shell: number;
  child: number;
  grandchild: number;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

describe('run_command', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = setupTestEnv(undefined, 'codeskal-command-');
    writeTree(env.workspace, {
      'family.cjs': fixture,
      'unicode.cjs': `
const data = Buffer.from('Кириллица 😀');
process.stdout.write(data.subarray(0, 1));
process.stderr.write(data.subarray(0, 1));
setTimeout(() => {
  process.stdout.write(data.subarray(1));
  process.stderr.write(data.subarray(1));
}, 120);
`,
    });
  });
  afterEach(() => env.cleanup());

  const command = (tag: string, action = 'wait') => `"${process.execPath}" family.cjs root ${tag} ${action}`;
  const run = (text: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
    runShellCommand(text, { cwd: env.workspace, ...options });
  async function ready(tag: string): Promise<Family> {
    const file = path.join(env.workspace, `${tag}.ready`);
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true), { timeout: 5000, interval: 25 });
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Family;
  }
  const release = (tag: string) => fs.writeFileSync(path.join(env.workspace, `${tag}.release`), '');
  async function stopped(family: Family): Promise<void> {
    await vi.waitFor(() => expect(Object.values(family).map(alive)).toEqual([false, false, false, false]),
      { timeout: 5000, interval: 25 });
  }
  function workerOf(shell: number): number {
    // Verify that the process belongs to this test before terminating it.
    const query = `$child = Get-CimInstance Win32_Process -Filter 'ProcessId=${shell}'; Get-CimInstance Win32_Process -Filter ('ProcessId=' + $child.ParentProcessId) | Select-Object Name,ProcessId,ParentProcessId | ConvertTo-Json -Compress`;
    const worker = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', query],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }));
    expect(worker).toMatchObject({ Name: 'codeskal-run-command.exe', ParentProcessId: process.pid });
    return worker.ProcessId as number;
  }

  it('decodes UTF-8 across write boundaries in both output streams', async () => {
    const result = await run(`"${process.execPath}" unicode.cjs`);
    expect(result).toMatchObject({ exitCode: 0, stdout: 'Кириллица 😀', stderr: 'Кириллица 😀' });
  });

  it.skipIf(!isWindows)('captures Cyrillic from cmd built-ins and bounds both output streams', async () => {
    expect(await run('echo Привет от cmd')).toMatchObject({ exitCode: 0, stdout: 'Привет от cmd\r\n', stderr: '' });
    expect(await run('cmd /u /d /s /c "echo Кириллица UTF16"'))
      .toMatchObject({ exitCode: 0, stdout: 'Кириллица UTF16\r\n', stderr: '' });
    expect(await run(`powershell.exe -NoProfile -Command "[Console]::WriteLine('Кириллица из PowerShell')"`))
      .toMatchObject({ exitCode: 0, stdout: 'Кириллица из PowerShell\r\n', stderr: '' });
    const limited = await runShellCommand(`"${process.execPath}" unicode.cjs`, { cwd: env.workspace, maxOutput: 4 });
    expect(limited).toMatchObject({ exitCode: 0, stdout: 'Кири', stderr: 'Кири', truncated: true });
  });

  it.skipIf(!isWindows)('kills a timed-out tree without affecting a simultaneous command', async () => {
    const first = run(command('timeout', 'root-early'), { timeoutMs: 3000 });
    const second = run(command('survivor'), { timeoutMs: 12_000 });
    const [timedOut, survivor] = await Promise.all([ready('timeout'), ready('survivor')]);
    await vi.waitFor(() => expect(alive(timedOut.shell)).toBe(false), { timeout: 1500 });
    expect(alive(timedOut.grandchild)).toBe(true);
    expect(await first).toMatchObject({ exitCode: null, timedOut: true, aborted: false });
    await stopped(timedOut);
    expect(Object.values(survivor).every(alive)).toBe(true);
    release('survivor');
    expect(await second).toMatchObject({ exitCode: 0, stdout: 'готово: survivor\n' });
    await stopped(survivor);
  });

  it.skipIf(!isWindows)('reads descendant output after the shell has already exited successfully', async () => {
    const output = run(command('late-output', 'late-output'), { timeoutMs: 5000 });
    const family = await ready('late-output');
    expect(await output).toMatchObject({ exitCode: 0, stdout: 'поздний вывод\n', timedOut: false });
    await stopped(family);
  });

  it.skipIf(!isWindows)('kills a crashed command’s descendants and preserves its exit status', async () => {
    const result = run(command('crash', 'crash'), { timeoutMs: 6000 });
    const family = await ready('crash');
    expect(await result).toMatchObject({ exitCode: 37, timedOut: false, aborted: false });
    await stopped(family);
  });

  it.skipIf(!isWindows)('loses only the job owned by a killed Rust worker and accepts the next call', async () => {
    const workerCrash = run(command('worker-crash'), { timeoutMs: 12_000 });
    const survivorRun = run(command('worker-survivor'), { timeoutMs: 12_000 });
    const [crashed, survivor] = await Promise.all([ready('worker-crash'), ready('worker-survivor')]);
    process.kill(workerOf(crashed.shell));
    const result = await workerCrash;
    expect(result).toMatchObject({ exitCode: null, timedOut: false, aborted: false });
    expect(result.stderr).toContain('Служба запуска команд завершилась');
    await stopped(crashed);
    expect(Object.values(survivor).every(alive)).toBe(true);
    release('worker-survivor');
    expect(await survivorRun).toMatchObject({ exitCode: 0 });
    await stopped(survivor);
    expect(await run('echo next')).toMatchObject({ exitCode: 0, stdout: 'next\r\n' });
  });

  it.skipIf(!isWindows)('kills the whole job when the owning Node process crashes', async () => {
    const source = `
      import { runShellCommand } from './src/core/tools/shell.ts';
      await runShellCommand(process.argv[2], { cwd: process.argv[1], timeoutMs: 12000 });
    `;
    const owner = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source,
      env.workspace, command('owner-crash')], { windowsHide: true, stdio: 'ignore' });
    const ownerExit = once(owner, 'exit');
    try {
      const family = await ready('owner-crash');
      owner.kill();
      await ownerExit;
      await stopped(family);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill();
      await ownerExit;
    }
  });

  it.skipIf(!isWindows).each(['cancel', 'timeout', 'crash'] as const)(
    'keeps one agent session running while another session’s command ends by %s',
    async (failure) => {
      const stop = new AbortController();
      const session = (tag: string, timeoutMs = 12000): AgentRuntime => {
        let called = false;
        return {
          store: env.store, config: env.config,
          adapterFactory: () => ({
            async *stream() {
              if (!called) {
                called = true;
                yield { type: 'tool_call', call: { id: tag, name: 'run_command', arguments: { command: command(tag), timeout_ms: timeoutMs } } };
                yield { type: 'done', finishReason: 'tool_calls' };
              } else {
                yield { type: 'text', delta: `Сессия ${tag} завершена.` };
                yield { type: 'done' };
              }
            },
          }),
        };
      };
      const first = runAgent(session('interrupted', failure === 'timeout' ? 3500 : 12000),
        { prompt: 'Первая сессия', cwd: env.workspace, mode: 'auto', signal: stop.signal });
      const second = runAgent(session('parallel'), { prompt: 'Вторая сессия', cwd: env.workspace, mode: 'auto' });
      try {
        const [interrupted, parallel] = await Promise.all([ready('interrupted'), ready('parallel')]);
        if (failure === 'cancel') stop.abort();
        if (failure === 'crash') process.kill(workerOf(interrupted.shell));
        const failed = await first;
        await stopped(interrupted);
        expect(Object.values(parallel).every(alive)).toBe(true);
        release('parallel');
        const completed = await second;
        expect(failed.session.id).not.toBe(completed.session.id);
        const interruptedResult = env.store.getMessages(failed.session.id).find((entry) => entry.toolName === 'run_command')?.toolResult;
        expect(interruptedResult?.metadata).toMatchObject({
          exitCode: null, timedOut: failure === 'timeout', aborted: failure === 'cancel',
        });
        expect(completed.finalText).toBe('Сессия parallel завершена.');
        const result = env.store.getMessages(completed.session.id).find((entry) => entry.toolName === 'run_command')?.toolResult;
        expect(result?.metadata).toMatchObject({ exitCode: 0, stdout: 'готово: parallel\n', aborted: false });
        await stopped(parallel);
      } finally {
        stop.abort();
        release('parallel');
        await Promise.allSettled([first, second]);
      }
    },
  );
});
