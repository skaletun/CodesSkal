import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import type { CommandOptions, CommandResult } from './tools/shell.js';

const SHUTDOWN_GRACE_MS = 3500;

export function runWindowsCommand(command: string, options: CommandOptions): Promise<CommandResult> {
  const started = performance.now();
  const timeoutMs = Math.max(1, Math.min(600_000, Math.trunc(options.timeoutMs ?? 120_000)));
  const maxOutput = Math.max(0, Math.min(120_000, Math.trunc(options.maxOutput ?? 48_000)));
  const directory = import.meta.url.endsWith('/run-command-worker.ts') ? '../../dist/native/' : './native/';
  const executable = fileURLToPath(new URL(directory + 'codeskal-run-command.exe', import.meta.url));
  const failure = (stderr: string, aborted = false, timedOut = false): CommandResult => ({
    exitCode: null, stdout: '', stderr, aborted, timedOut, durationMs: Math.round(performance.now() - started),
  });
  if (!existsSync(executable)) {
    return Promise.resolve(failure('Не найдена служба запуска команд. Переустановите приложение или выполните npm run build:run-command.'));
  }

  return new Promise((resolve) => {
    // Each invocation has a separate worker and job. Stopping one never kills another command.
    const child = spawn(executable, [], {
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...options.env },
    });
    let response = '';
    let diagnostics = '';
    let transportError = '';
    let forcedTimeout = false;
    let cancelTimer: NodeJS.Timeout | undefined;
    const deadline = setTimeout(() => {
      forcedTimeout = true;
      child.kill();
    }, timeoutMs + SHUTDOWN_GRACE_MS);
    const onAbort = () => {
      child.stdin.write('\n');
      cancelTimer = setTimeout(() => child.kill(), SHUTDOWN_GRACE_MS);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdin.on('error', () => { /* The worker may have closed its control pipe just before stopping. */ });
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      response += text;
      if (response.length > maxOutput * 12 + 8192) {
        transportError = 'Служба запуска команд вернула слишком большой ответ.';
        child.kill();
      }
    });
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      diagnostics = (diagnostics + text).slice(0, 2048);
    });
    child.once('error', (error) => { transportError = error.message; });
    child.once('close', (code) => {
      clearTimeout(deadline);
      clearTimeout(cancelTimer);
      options.signal?.removeEventListener('abort', onAbort);
      if (code === 0 && !transportError) {
        try {
          const result = JSON.parse(response) as Omit<CommandResult, 'durationMs'>;
          if (typeof result.stdout !== 'string' || typeof result.stderr !== 'string'
            || typeof result.timedOut !== 'boolean' || typeof result.aborted !== 'boolean'
            || (result.exitCode !== null && typeof result.exitCode !== 'number')) {
            throw new Error('Invalid run-command result');
          }
          resolve({ ...result, truncated: result.truncated || undefined, durationMs: Math.round(performance.now() - started) });
          return;
        } catch {
          transportError = 'Служба запуска команд вернула некорректный ответ.';
        }
      }
      const error = transportError || diagnostics.trim() || `Служба запуска команд завершилась (${code ?? 'прервана'}).`;
      resolve(failure(error, options.signal?.aborted === true, forcedTimeout));
    });
    child.stdin.write(JSON.stringify({ command, cwd: options.cwd, timeoutMs, maxOutput }) + '\n');
    if (options.signal?.aborted) onAbort();
  });
}
