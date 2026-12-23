import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { GitFileChange, GitStatus } from './types.js';
import { unifiedDiff } from './tools/fs.js';

export interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number | null;
}

export function runGit(cwd: string, args: string[], timeoutMs = 20_000, maxBuffer = 8 * 1024 * 1024): GitRunResult {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error ? result.error.message : ''),
    status: result.status,
  };
}

function parsePorcelain(output: string): { branch?: string; upstream?: string; ahead?: number; behind?: number; files: GitFileChange[] } {
  const files: GitFileChange[] = [];
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith('## ')) {
      const line = rawLine.slice(3);
      const noCommits = /^(?:No commits yet on|Initial commit on) (.+)$/.exec(line);
      if (noCommits) {
        branch = noCommits[1];
      } else {
        const [left, tracking] = line.split('...');
        branch = left.replace(/^HEAD \(no branch\)$/, 'HEAD (detached)');
        if (tracking) {
          const bracket = /\[(.+)\]$/.exec(tracking);
          upstream = bracket ? tracking.slice(0, bracket.index) : tracking;
          if (bracket) {
            const a = /ahead (\d+)/.exec(bracket[1]);
            const b = /behind (\d+)/.exec(bracket[1]);
            ahead = a ? Number(a[1]) : 0;
            behind = b ? Number(b[1]) : 0;
          }
        }
      }
      continue;
    }
    const x = rawLine[0] ?? ' ';
    const y = rawLine[1] ?? ' ';
    let file = rawLine.slice(3);
    if (file.includes(' -> ')) file = file.split(' -> ').pop() ?? file;
    if ((x === ' ' && y === ' ') || !file) continue;
    if (x === '?' && y === '?') {
      files.push({ path: file, status: 'untracked', staged: false });
    } else if (x === '!' && y === '!') {
      continue;
    } else {
      const code = x !== ' ' ? x : y;
      const labels: Record<string, string> = {
        M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'conflicted', T: 'typechanged',
      };
      files.push({ path: file, status: labels[code] ?? 'changed', staged: x !== ' ' && x !== '?', conflict: x === 'U' || y === 'U' } as GitFileChange);
    }
  }
  return { branch, upstream, ahead, behind, files };
}

export function getGitStatus(cwd: string): GitStatus {
  if (!fs.existsSync(cwd)) return { isRepo: false, files: [], error: 'Рабочая папка не найдена.' };
  const top = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return { isRepo: false, files: [], error: top.stderr.trim() || 'Не git-репозиторий.' };
  const root = top.stdout.trim().split(/\r?\n/)[0] ?? cwd;
  const status = runGit(cwd, ['status', '--porcelain=v1', '-b', '--untracked-files=all']);
  if (!status.ok) return { isRepo: true, root, files: [], error: status.stderr.trim() };
  const parsed = parsePorcelain(status.stdout);
  return {
    isRepo: true,
    root,
    branch: parsed.branch,
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    files: parsed.files,
  };
}

export function getGitDiff(cwd: string, options: { file?: string; staged?: boolean } = {}): string {
  const args = ['diff', '--no-color', '--no-ext-diff'];
  if (options.staged) args.push('--cached');
  if (options.file) {
    const status = getGitStatus(cwd);
    const entry = status.files.find((f) => f.path === options.file);
    if (entry?.status === 'untracked' && !options.staged) {
      const abs = path.resolve(status.root ?? cwd, options.file);
      if (fs.existsSync(abs)) {
        const stat = fs.statSync(abs);
        if (stat.isFile() && stat.size < 500_000) {
          const content = fs.readFileSync(abs, 'utf8');
          return unifiedDiff(options.file, '', content);
        }
      }
      return '';
    }
  }
  args.push('--');
  if (options.file) args.push(options.file);
  const res = runGit(cwd, args);
  return res.stdout;
}

export function getGitLog(cwd: string, limit = 12): Array<{ hash: string; subject: string; author: string; date: string; relative: string }> {
  const res = runGit(cwd, ['log', `-n${Math.min(Math.max(limit, 1), 100)}`, '--pretty=format:%h%x1f%s%x1f%an%x1f%ar%x1f%aI']);
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [hash = '', subject = '', author = '', relative = '', date = ''] = line.split('\x1f');
      return { hash, subject, author, date, relative };
    });
}

export function gitCommit(cwd: string, message: string, stageAll = true): { ok: boolean; output: string; hash?: string } {
  const clean = message.trim();
  if (!clean) return { ok: false, output: 'Сообщение коммита не может быть пустым.' };
  if (stageAll) {
    const add = runGit(cwd, ['add', '-A']);
    if (!add.ok) return { ok: false, output: add.stderr.trim() || add.stdout.trim() || 'git add завершился с ошибкой.' };
  }
  const commit = runGit(cwd, ['commit', '-m', clean], 60_000);
  if (!commit.ok) return { ok: false, output: `${commit.stdout}\n${commit.stderr}`.trim() || 'git commit завершился с ошибкой.' };
  const hash = runGit(cwd, ['rev-parse', '--short', 'HEAD']).stdout.trim();
  return { ok: true, output: commit.stdout.trim(), hash };
}

export function gitInit(cwd: string): { ok: boolean; output: string } {
  const res = runGit(cwd, ['init']);
  return { ok: res.ok, output: `${res.stdout}\n${res.stderr}`.trim() };
}

export function gitShow(cwd: string, ref = 'HEAD', statOnly = false): string {
  const res = runGit(cwd, ['show', '--no-color', '--no-ext-diff', ...(statOnly ? ['--stat'] : []), ref], 20_000, 4 * 1024 * 1024);
  return res.stdout || res.stderr;
}
