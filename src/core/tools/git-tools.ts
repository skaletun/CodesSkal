import { getGitDiff, getGitLog, getGitStatus, gitCommit, gitShow } from '../git.js';
import { truncate } from '../util.js';
import { fail, ok, str, num, bool } from './types.js';
import type { ToolDefinition } from './types.js';

export const gitReadTool: ToolDefinition = {
  name: 'git',
  description: 'Inspect git state without modifying it. Actions: status, diff (optionally staged and/or file), log (recent commits), show (commit details), branch.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'diff', 'log', 'show', 'branch'], description: 'What to inspect.' },
      file: { type: 'string', description: 'Optional file path for action=diff.' },
      staged: { type: 'boolean', description: 'For action=diff: show staged changes instead of unstaged.' },
      ref: { type: 'string', description: 'For action=show: git ref (default HEAD).' },
      limit: { type: 'integer', description: 'For action=log: number of commits (default 10).' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  category: 'read',
  title: 'Git',
  async execute(args, ctx) {
    const action = str(args, 'action', 'status');
    const status = getGitStatus(ctx.cwd);
    if (!status.isRepo) return fail(status.error || 'Рабочая папка не является git-репозиторием.');
    if (action === 'status') {
      const lines = [`Ветка: ${status.branch ?? '—'}${status.upstream ? ` → ${status.upstream}` : ''}${status.ahead ? ` · ahead ${status.ahead}` : ''}${status.behind ? ` · behind ${status.behind}` : ''}`];
      if (!status.files.length) lines.push('Рабочее дерево чистое.');
      else for (const f of status.files) lines.push(`${f.staged ? 'staged' : 'unstaged'} · ${f.status} · ${f.path}`);
      return ok(lines.join('\n'), { summary: `${status.branch ?? 'git'} · ${status.files.length} изменений` });
    }
    if (action === 'diff') {
      const diff = getGitDiff(ctx.cwd, { file: str(args, 'file') || undefined, staged: bool(args, 'staged', false) });
      if (!diff.trim()) return ok('Изменений нет.', { summary: 'diff пуст' });
      return ok(truncate(diff, 36_000), { summary: `diff · ${str(args, 'file') || (bool(args, 'staged', false) ? 'staged' : 'unstaged')}` });
    }
    if (action === 'log') {
      const commits = getGitLog(ctx.cwd, Math.min(30, Math.trunc(num(args, 'limit', 10))));
      if (!commits.length) return ok('Коммитов ещё нет.', { summary: 'история пуста' });
      return ok(commits.map((c) => `${c.hash} · ${c.date.slice(0, 10)} · ${c.author} — ${c.subject}`).join('\n'), { summary: `${commits.length} коммитов` });
    }
    if (action === 'branch') {
      const branches = getGitLog(ctx.cwd, 5);
      return ok(`Текущая ветка: ${status.branch ?? '—'}\nПоследние коммиты:\n${branches.map((c) => `${c.hash} ${c.subject}`).join('\n')}`, { summary: `ветка ${status.branch ?? '—'}` });
    }
    if (action === 'show') {
      const ref = str(args, 'ref', 'HEAD');
      return ok(truncate(gitShow(ctx.cwd, ref), 32_000), { summary: `git show ${ref}` });
    }
    return fail(`Неизвестное действие git: ${action}`);
  },
};

export const gitCommitTool: ToolDefinition = {
  name: 'git_commit',
  description: 'Stage all workspace changes (git add -A) and create a commit with the given message. Only use when the user asks to commit.',
  parameters: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'Commit message.' },
    },
    required: ['message'],
    additionalProperties: false,
  },
  category: 'write',
  title: 'Коммит',
  async execute(args, ctx) {
    const res = gitCommit(ctx.cwd, str(args, 'message'));
    return res.ok
      ? ok(`Коммит создан: ${res.hash ?? ''}\n${res.output}`, { summary: `git commit ${res.hash ?? ''}` })
      : fail(res.output);
  },
};
