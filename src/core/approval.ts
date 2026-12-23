import fs from 'node:fs';
import path from 'node:path';
import type { ApprovalRisk, ModeDefinition, ToolCall } from './types.js';
import type { ToolDefinition } from './tools/types.js';
import { resolveWithin, truncate, toPosix } from './util.js';
import { unifiedDiff, diffStats } from './tools/fs.js';

function previewDiff(before: string, after: string, file: string): string {
  const diff = unifiedDiff(file, before, after);
  const { additions, deletions } = diffStats(diff);
  const limited = truncate(diff, 5000, '\n… [дифф сокращён]');
  return `${limited}\n\n+${additions} −${deletions}`;
}

export function describeApproval(
  tool: ToolDefinition,
  call: ToolCall,
  cwd: string,
  mode: ModeDefinition,
): { title: string; detail: string; risk: ApprovalRisk } {
  const args = call.arguments ?? {};
  const risk: ApprovalRisk = tool.category === 'exec' ? 'exec' : tool.category === 'write' ? 'write' : tool.category === 'agent' ? 'agent' : tool.category === 'network' ? 'network' : 'write';
  const s = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : '');
  try {
    if (call.name === 'write_file') {
      const target = s('path');
      const abs = resolveWithin(cwd, target);
      const before = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf8') : '';
      const after = s('content');
      const existed = fs.existsSync(abs);
      return {
        title: existed ? `Изменить файл ${target}?` : `Создать файл ${target}?`,
        detail: previewDiff(before, after, target),
        risk,
      };
    }
    if (call.name === 'edit_file') {
      const target = s('path');
      const abs = resolveWithin(cwd, target);
      const before = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
      const oldStr = s('old_string');
      const newStr = s('new_string');
      const replaceAll = args.replace_all === true;
      const after = replaceAll ? before.split(oldStr).join(newStr) : before.replace(oldStr, newStr);
      return { title: `Изменить файл ${target}?`, detail: previewDiff(before, after, target), risk };
    }
    if (call.name === 'delete_file') {
      const target = s('path');
      const abs = resolveWithin(cwd, target);
      const before = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf8') : '';
      return {
        title: `Удалить файл ${target}?`,
        detail: `Файл будет удалён без возможности восстановления средствами CodesSkal.\n\n${previewDiff(before, '', target)}`,
        risk,
      };
    }
    if (call.name === 'run_command') {
      const command = s('command');
      const sub = s('cwd');
      return {
        title: 'Запустить команду?',
        detail: `$ ${command}${sub ? `\n\nРабочий каталог: ${toPosix(path.join('.', sub))}` : ''}`,
        risk,
      };
    }
    if (call.name === 'git_commit') {
      return {
        title: 'Создать коммит?',
        detail: `git add -A && git commit -m ${JSON.stringify(s('message'))}\n\nБудут включены все текущие изменения рабочей папки.`,
        risk,
      };
    }
    if (call.name === 'spawn_agent') {
      const role = s('role') || 'implementer';
      const task = s('task');
      const effectiveMode = role === 'explorer' || mode.permission === 'readonly' ? 'plan (только чтение)' : s('mode') || mode.id;
      return {
        title: `Запустить субагента (${role})?`,
        detail: `Режим: ${effectiveMode}\n\n${truncate(task, 4500)}`,
        risk,
      };
    }
  } catch {
    // Fall back to generic JSON preview below.
  }
  return {
    title: `Выполнить «${tool.title || call.name}»?`,
    detail: truncate(JSON.stringify(args, null, 2), 4000),
    risk,
  };
}
