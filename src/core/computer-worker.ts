import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { errorMessage } from './util.js';

type WorkerProcess = ChildProcessWithoutNullStreams;
type Pipe = NodeJS.ReadableStream | NodeJS.WritableStream;

function hold(child: WorkerProcess, ref: boolean): void {
  for (const handle of [child, child.stdin, child.stdout, child.stderr]) {
    const stream = handle as (Pipe | WorkerProcess) & { ref?: () => void; unref?: () => void };
    if (ref) stream.ref?.();
    else stream.unref?.();
  }
}

function workerPath(): string {
  const directory = import.meta.url.endsWith('/computer-worker.ts') ? '../../dist/native/' : './native/';
  const executable = fileURLToPath(new URL(directory + 'codeskal-computer-use.exe', import.meta.url));
  if (!existsSync(executable)) throw new Error('Не найдена служба ComputerUse. Переустановите приложение или выполните npm run build:computer.');
  return executable;
}

let worker: WorkerProcess | undefined;
let nextId = 0;
let idleTimer: NodeJS.Timeout | undefined;
let pending: { id: number; complete: (error?: unknown, value?: unknown) => void } | undefined;
let queue = Promise.resolve();

function stop(child: WorkerProcess, error: Error): void {
  if (worker !== child) return;
  clearTimeout(idleTimer);
  worker = undefined;
  child.kill();
  pending?.complete(error);
}

function start(): WorkerProcess {
  const executable = workerPath();
  const child = spawn(executable, [], { cwd: path.dirname(executable), windowsHide: true });
  worker = child;
  child.stderr.resume();
  child.once('error', (error) => stop(child, new Error(`Не удалось запустить службу ComputerUse: ${errorMessage(error)}`)));
  child.once('close', (code) => stop(child, new Error(`Служба ComputerUse завершилась (${code ?? 'прервана'}). Можно повторить запрос.`)));
  child.stdin.on('error', (error) => stop(child, new Error(`Потеряно соединение с ComputerUse: ${errorMessage(error)}`)));
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (worker !== child || !pending) return;
    try {
      const result = JSON.parse(line) as { id: number; error?: string; value?: unknown };
      if (result.id !== pending.id || (!('value' in result) && typeof result.error !== 'string')) throw new Error();
      pending.complete(result.error === undefined ? undefined : new Error(result.error), result.value);
    } catch {
      stop(child, new Error('Служба ComputerUse вернула некорректный ответ.'));
    }
  });
  return child;
}

async function request<T>(message: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const child = worker ?? start();
  clearTimeout(idleTimer);
  hold(child, true);
  const id = ++nextId;
  return new Promise<T>((resolve, reject) => {
    const deadline = setTimeout(() => stop(child, new Error('Служба ComputerUse не ответила вовремя. Можно повторить запрос.')),
      message.op === 'execute' ? 12_500 : message.op === 'elements' ? 2_500 : 6_000);
    let cancelTimer: NodeJS.Timeout | undefined;
    const cancel = () => {
      child.stdin.write(JSON.stringify({ id, op: 'cancel' }) + '\n');
      cancelTimer = setTimeout(() => stop(child, new Error('Служба ComputerUse не подтвердила отмену.')), 1_000);
    };
    pending = {
      id,
      complete(error, value) {
        pending = undefined;
        clearTimeout(deadline);
        clearTimeout(cancelTimer);
        signal?.removeEventListener('abort', cancel);
        if (worker === child) {
          hold(child, false);
          idleTimer = setTimeout(() => stop(child, new Error('Служба ComputerUse закрыта по таймауту простоя.')), 30_000);
          idleTimer.unref();
        }
        if (signal?.aborted) reject(signal.reason);
        else if (error !== undefined) reject(error);
        else resolve(value as T);
      },
    };
    child.stdin.write(JSON.stringify({ id, ...message }) + '\n');
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

export function computerRequest<T>(message: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const result = queue.then(() => request<T>(message, signal));
  // Only one operation may own the desktop driver at a time. Never replay a request whose
  // result was lost, since an input event might already have reached the target window.
  queue = result.then(() => undefined, () => undefined);
  return result;
}
