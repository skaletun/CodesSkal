import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as nodePty from 'node-pty';
import type { IPty } from 'node-pty';
import { nowIso, uid } from './util.js';

export interface ShellOption {
  id: string;
  label: string;
  path: string;
  args: string[];
  recommended?: boolean;
}

export interface PtySessionInfo {
  id: string;
  cwd: string;
  shellId: string;
  shellLabel: string;
  shellPath: string;
  args: string[];
  cols: number;
  rows: number;
  pid: number;
  createdAt: string;
  exited: boolean;
  exitCode?: number;
  signal?: number;
}

export interface PtyExitEvent {
  exitCode: number;
  signal?: number;
}

export interface PtySubscriber {
  data?: (data: string) => void;
  exit?: (event: PtyExitEvent) => void;
}

interface InternalSession {
  info: PtySessionInfo;
  pty: IPty;
  subscribers: Set<PtySubscriber>;
  cleanupTimer?: NodeJS.Timeout;
}

function resolveCommand(command: string): string | undefined {
  if (!command) return undefined;
  if (path.isAbsolute(command)) return fs.existsSync(command) ? command : undefined;
  const isWin = process.platform === 'win32';
  try {
    if (isWin) {
      const res = spawnSync('where.exe', [command], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      if (res.status === 0) {
        const first = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l && fs.existsSync(l));
        if (first) return first;
      }
      const exts = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
      if (!path.extname(command)) {
        for (const ext of exts) {
          const res2 = spawnSync('where.exe', [`${command}${ext}`], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
          if (res2.status === 0) {
            const first = res2.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l && fs.existsSync(l));
            if (first) return first;
          }
        }
      }
    } else {
      const res = spawnSync('which', [command], { encoding: 'utf8', timeout: 4000 });
      if (res.status === 0) {
        const first = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l && fs.existsSync(l));
        if (first) return first;
      }
    }
  } catch {
    // fall through
  }
  return undefined;
}

let cachedShells: ShellOption[] | undefined;

/** Detect available shells once per process. */
export function detectShells(force = false): ShellOption[] {
  if (cachedShells && !force) return cachedShells;
  const found: ShellOption[] = [];
  const seen = new Set<string>();
  const add = (option: Omit<ShellOption, 'path'> & { command: string }) => {
    const resolved = resolveCommand(option.command);
    if (!resolved) return;
    const key = `${resolved}|${option.args.join(' ')}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ id: option.id, label: option.label, path: resolved, args: option.args, recommended: option.recommended });
  };
  if (process.platform === 'win32') {
    order: {
      add({ id: 'pwsh', label: 'PowerShell 7', command: 'pwsh.exe', args: ['-NoLogo'], recommended: true });
      add({ id: 'powershell', label: 'Windows PowerShell', command: 'powershell.exe', args: ['-NoLogo'] });
      const gitBashCandidates = [
        process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '',
        process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)']!, 'Git', 'bin', 'bash.exe') : '',
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe') : '',
      ].filter(Boolean);
      const gitBash = gitBashCandidates.find((p) => fs.existsSync(p)) || resolveCommand('bash.exe');
      if (gitBash) {
        const key = `${gitBash}|--login -i`.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          found.push({ id: 'git-bash', label: 'Git Bash', path: gitBash, args: ['--login', '-i'] });
        }
      }
      const comspec = process.env.ComSpec || 'cmd.exe';
      if (fs.existsSync(comspec) || resolveCommand('cmd.exe')) {
        const resolved = fs.existsSync(comspec) ? comspec : resolveCommand('cmd.exe')!;
        const key = `${resolved}|`.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          found.push({ id: 'cmd', label: 'Командная строка (cmd)', path: resolved, args: [], recommended: found.length === 0 });
        }
      }
      // Prefer pwsh → powershell → git-bash → cmd, unless none of the first exist.
      if (found.some((s) => s.id === 'pwsh')) found.forEach((s) => { s.recommended = s.id === 'pwsh'; });
      else if (found.some((s) => s.id === 'powershell')) found.forEach((s) => { s.recommended = s.id === 'powershell'; });
      else if (found.some((s) => s.id === 'git-bash')) found.forEach((s) => { s.recommended = s.id === 'git-bash'; });
      else found.forEach((s) => { s.recommended = s.id === 'cmd'; });
    }
  } else {
    const login = process.env.SHELL || '';
    if (login && fs.existsSync(login)) found.push({ id: 'login', label: `${path.basename(login)} (ваша оболочка)`, path: login, args: [], recommended: true });
    add({ id: 'zsh', label: 'Zsh', command: 'zsh', args: ['-l'] });
    add({ id: 'bash', label: 'Bash', command: 'bash', args: ['-l'] });
    add({ id: 'fish', label: 'Fish', command: 'fish', args: ['-l'] });
    add({ id: 'sh', label: 'sh', command: 'sh', args: [] });
    if (!found.some((s) => s.recommended)) {
      const fallback = found.find((s) => s.id === 'bash') || found[0];
      if (fallback) fallback.recommended = true;
    }
  }
  cachedShells = found;
  return found;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export class PtyManager {
  private sessions = new Map<string, InternalSession>();
  private maxSessions = 16;

  listShells(): ShellOption[] {
    return detectShells().map((s) => ({ ...s }));
  }

  list(): PtySessionInfo[] {
    return [...this.sessions.values()].map((s) => ({ ...s.info }));
  }

  get(id: string): PtySessionInfo | undefined {
    const s = this.sessions.get(id);
    return s ? { ...s.info } : undefined;
  }

  create(input: { cwd: string; shellId?: string; cols?: number; rows?: number; env?: Record<string, string> }): PtySessionInfo {
    const cwd = path.resolve(input.cwd || os.homedir());
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Рабочий каталог не найден: ${cwd}`);
    if (this.sessions.size >= this.maxSessions) {
      // Reap an exited session if any.
      const exited = [...this.sessions.values()].find((s) => s.info.exited);
      if (exited) this.dispose(exited.info.id);
      else throw new Error(`Открыто слишком много терминалов (${this.maxSessions}). Закройте лишние вкладки.`);
    }
    const shells = detectShells();
    if (!shells.length) throw new Error('Не найдено ни одной поддерживаемой оболочки (PowerShell, bash, zsh, sh или cmd).');
    const shell = (input.shellId && shells.find((s) => s.id === input.shellId)) || shells.find((s) => s.recommended) || shells[0];
    const cols = clampInt(input.cols, 20, 400, 100);
    const rows = clampInt(input.rows, 4, 200, 28);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...(input.env ?? {}) })) {
      if (typeof value === 'string') env[key] = value;
    }
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';
    env.CODESKAL_TERMINAL = '1';
    if (process.platform === 'win32' && shell.id === 'git-bash') env.CHERE_INVOKING = '1';
    let proc: IPty;
    try {
      proc = nodePty.spawn(shell.path, shell.args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env,
        useConpty: process.platform === 'win32' ? true : undefined,
        useConptyDll: process.platform === 'win32' ? true : undefined,
      });
    } catch (error) {
      throw new Error(`Не удалось запустить оболочку ${shell.label}: ${(error as Error).message}`);
    }
    const id = uid('pty_').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 24) || `pty_${Date.now()}`;
    const info: PtySessionInfo = {
      id,
      cwd,
      shellId: shell.id,
      shellLabel: shell.label,
      shellPath: shell.path,
      args: shell.args,
      cols,
      rows,
      pid: proc.pid,
      createdAt: nowIso(),
      exited: false,
    };
    const session: InternalSession = { info, pty: proc, subscribers: new Set() };
    this.sessions.set(id, session);
    proc.onData((data) => {
      for (const sub of [...session.subscribers]) {
        try {
          sub.data?.(data);
        } catch {
          // a dead websocket should not break the terminal
        }
      }
    });
    proc.onExit((event) => {
      if (session.info.exited) return;
      session.info.exited = true;
      session.info.exitCode = event.exitCode;
      session.info.signal = event.signal;
      for (const sub of [...session.subscribers]) {
        try {
          sub.exit?.({ exitCode: event.exitCode, signal: event.signal });
        } catch {
          // ignore
        }
      }
      session.subscribers.clear();
      // Keep the exit status available for late clients, then release resources.
      session.cleanupTimer = setTimeout(() => this.dispose(id), 5 * 60_000);
      session.cleanupTimer.unref?.();
    });
    return { ...info };
  }

  write(id: string, data: string): boolean {
    const session = this.sessions.get(id);
    if (!session || session.info.exited || typeof data !== 'string' || !data) return false;
    try {
      session.pty.write(data);
      return true;
    } catch {
      return false;
    }
  }

  resize(id: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(id);
    if (!session || session.info.exited) return false;
    const nextCols = clampInt(cols, 20, 400, session.info.cols);
    const nextRows = clampInt(rows, 4, 200, session.info.rows);
    if (nextCols === session.info.cols && nextRows === session.info.rows) return true;
    try {
      session.pty.resize(nextCols, nextRows);
      session.info.cols = nextCols;
      session.info.rows = nextRows;
      return true;
    } catch {
      return false;
    }
  }

  subscribe(id: string, subscriber: PtySubscriber): () => void {
    const session = this.sessions.get(id);
    if (!session) return () => undefined;
    if (session.info.exited) {
      try {
        subscriber.exit?.({ exitCode: session.info.exitCode ?? 0, signal: session.info.signal });
      } catch {
        // ignore
      }
      return () => undefined;
    }
    session.subscribers.add(subscriber);
    return () => session.subscribers.delete(subscriber);
  }

  kill(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (!session.info.exited) {
      session.info.exited = true;
      try {
        session.pty.kill();
      } catch {
        // process may already be gone
      }
      // Notify attached clients immediately; onExit (if it arrives) is ignored because the session is marked exited.
      const event: PtyExitEvent = { exitCode: session.info.exitCode ?? 0, signal: session.info.signal };
      for (const sub of [...session.subscribers]) {
        try {
          sub.exit?.(event);
        } catch {
          // ignore
        }
      }
      session.subscribers.clear();
    }
    this.dispose(id);
    return true;
  }

  private dispose(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
    this.sessions.delete(id);
    session.subscribers.clear();
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.kill(id);
  }
}
