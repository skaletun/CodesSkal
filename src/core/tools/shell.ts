import { spawn } from 'node:child_process';
import path from 'node:path';
import { resolveWithin, truncate } from '../util.js';
import { runWindowsCommand } from '../run-command-worker.js';
import { fail, ok, str, num } from './types.js';
import type { ToolDefinition } from './types.js';

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  truncated?: boolean;
}

export interface CommandOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutput?: number;
  env?: NodeJS.ProcessEnv;
}

export function runShellCommand(command: string, options: CommandOptions): Promise<CommandResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true, durationMs: 0 });
  }
  if (process.platform === 'win32') return runWindowsCommand(command, options);
  return new Promise((resolve) => {
    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? 120_000;
    const maxOutput = options.maxOutput ?? 48_000;
    const child = spawn(command, {
      cwd: options.cwd,
      shell: true,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...options.env },
      windowsHide: true,
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const append = (current: string, chunk: string) => {
      if (current.length >= maxOutput) {
        truncated = true;
        return current;
      }
      const next = current + chunk;
      if (next.length > maxOutput) {
        truncated = true;
        return next.slice(0, maxOutput);
      }
      return next;
    };
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = append(stderr, chunk);
    });
    const killTree = () => {
      try {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }
      } catch {
        // process may already be gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      killTree();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
        truncated: truncated || undefined,
      });
    };
    child.on('error', (error) => {
      stderr += `${stderr ? '\n' : ''}${error.message}`;
      finish(-1);
    });
    child.on('close', (code) => finish(code));
  });
}

export const runCommandTool: ToolDefinition = {
  name: 'run_command',
  description: 'Run a shell command in the workspace and return exit code, stdout and stderr. Use for builds, tests, linters, package scripts and git. Avoid interactive/long-running commands (servers, watchers); prefer non-interactive flags.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to execute.' },
      cwd: { type: 'string', description: 'Optional working subfolder relative to workspace root.' },
      timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (default 120000, max 600000).' },
    },
    required: ['command'],
    additionalProperties: false,
  },
  category: 'exec',
  title: 'Команда в терминале',
  async execute(args, ctx) {
    const command = str(args, 'command').trim();
    if (!command) return fail('Пустая команда.');
    let cwd = ctx.cwd;
    const cwdArg = str(args, 'cwd').trim();
    if (cwdArg) {
      cwd = resolveWithin(ctx.cwd, cwdArg);
      const fs = await import('node:fs');
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return fail(`Рабочий каталог не найден: ${cwdArg}`);
    }
    const timeout = Math.min(600_000, Math.max(1000, Math.trunc(num(args, 'timeout_ms', 120_000))));
    const result = await runShellCommand(command, { cwd, timeoutMs: timeout, signal: ctx.signal });
    const parts: string[] = [`$ ${command}`];
    if (result.stdout.trim()) parts.push(result.stdout.replace(/\s+$/, ''));
    if (result.stderr.trim()) parts.push(`[stderr]\n${result.stderr.replace(/\s+$/, '')}`);
    if (result.timedOut) parts.push(`[timeout] Команда не завершилась за ${Math.round(timeout / 1000)} с и была остановлена.`);
    if (result.aborted) parts.push('[aborted] Команда остановлена пользователем.');
    if (!result.stdout.trim() && !result.stderr.trim() && !result.timedOut) parts.push('(нет вывода)');
    parts.push(`[exit ${result.exitCode ?? 'null'} · ${result.durationMs} мс${result.truncated ? ' · вывод обрезан' : ''}]`);
    const label = truncate(command.replace(/\s+/g, ' '), 70, '…');
    const summary = result.timedOut ? `Таймаут: ${label}` : `exit ${result.exitCode ?? '—'} · ${label}`;
    return {
      ok: !result.timedOut && !result.aborted && result.exitCode === 0,
      output: parts.join('\n'),
      summary,
      durationMs: result.durationMs,
      metadata: {
        command,
        cwd: path.relative(ctx.cwd, cwd) || '.',
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        aborted: result.aborted,
        stdout: result.stdout,
        stderr: result.stderr,
      },
    };
  },
};

function decodeHtmlEntities(input: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–',
    laquo: '«', raquo: '»', hellip: '…', copy: '©', reg: '®', trade: '™',
  };
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

export function htmlToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|pre|blockquote|br)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li[^>]*>/gi, '• ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const fetchUrlTool: ToolDefinition = {
  name: 'fetch_url',
  description: 'Fetch a public HTTP(S) URL and return readable text (HTML is converted to plain text). Useful for documentation, release notes and API references.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'HTTP or HTTPS URL.' },
      max_chars: { type: 'integer', description: 'Maximum characters to return (up to 40000). Default 16000.' },
    },
    required: ['url'],
    additionalProperties: false,
  },
  category: 'network',
  title: 'Запрос к веб-странице',
  async execute(args, ctx) {
    const rawUrl = str(args, 'url').trim();
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return fail(`Некорректный URL: ${rawUrl}`);
    }
    if (!['http:', 'https:'].includes(url.protocol)) return fail('Поддерживаются только http:// и https://.');
    const maxChars = Math.min(40_000, Math.max(500, Math.trunc(num(args, 'max_chars', 16_000))));
    const timeout = AbortSignal.timeout(25_000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    try {
      const response = await fetch(url, {
        signal,
        redirect: 'follow',
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; CodesSkal/0.1; +local)', accept: 'text/html,application/json,text/plain,*/*;q=0.8' },
      });
      const contentType = response.headers.get('content-type') ?? '';
      const body = await response.text();
      if (!response.ok) return fail(`HTTP ${response.status} ${response.statusText}: ${truncate(htmlToText(body), 800)}`, { summary: `HTTP ${response.status}` });
      let text = contentType.includes('html') || /^\s*<!doctype html/i.test(body) || /<html[\s>]/i.test(body) ? htmlToText(body) : body;
      if (contentType.includes('json')) {
        try {
          text = JSON.stringify(JSON.parse(body), null, 2);
        } catch {
          // keep raw
        }
      }
      const clipped = text.length > maxChars;
      const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body);
      const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).trim() : '';
      const header = `${url.href}${response.status !== 200 ? ` · HTTP ${response.status}` : ''}${title ? `\n# ${title}` : ''}\n`;
      return ok(`${header}${truncate(text, maxChars)}${clipped ? `\n… [страница обрезана до ${maxChars} символов]` : ''}`, {
        summary: `${url.hostname}${url.pathname !== '/' ? url.pathname : ''} · ${text.length} симв.`,
        metadata: { url: url.href, status: response.status, contentType, chars: text.length },
      });
    } catch (error) {
      const message = (error as Error).name === 'TimeoutError' ? 'таймаут 25 с' : (error as Error).message;
      return fail(`Не удалось загрузить ${url.href}: ${message}`);
    }
  },
};
