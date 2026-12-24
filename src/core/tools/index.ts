import type { PlanItem } from '../types.js';
import { uid, slugify, truncate } from '../util.js';
import type { ToolContext, ToolDefinition } from './types.js';
import { fail, ok, str, num } from './types.js';
import {
  readFileTool,
  writeFileTool,
  editFileTool,
  deleteFileTool,
  listFilesTool,
  grepTool,
  viewImageTool,
} from './fs.js';
import { runCommandTool, fetchUrlTool } from './shell.js';
import { gitReadTool, gitCommitTool } from './git-tools.js';
import { listenAudioTool, watchVideoTool } from './media.js';

export const updatePlanTool: ToolDefinition = {
  name: 'update_plan',
  description: 'Maintain a short visible task plan for the current session. Send the full list each time. Keep 2–8 concrete steps, mark the current step in_progress, and update statuses as you complete work.',
  parameters: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        description: 'Full plan, in order.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string', description: 'Short imperative step title.' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
          },
          required: ['title', 'status'],
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
  category: 'read',
  title: 'План работы',
  async execute(args, ctx) {
    if (!Array.isArray(args.items)) return fail('items должен быть массивом шагов.');
    const items: PlanItem[] = [];
    for (const raw of args.items.slice(0, 16) as Array<Record<string, unknown>>) {
      if (!raw || typeof raw !== 'object') continue;
      const title = String(raw.title ?? '').trim().slice(0, 240);
      if (!title) continue;
      const status = ['pending', 'in_progress', 'done'].includes(String(raw.status)) ? (String(raw.status) as PlanItem['status']) : 'pending';
      const id = String(raw.id ?? '').trim() || slugify(title).slice(0, 24) || uid('plan_').slice(0, 12);
      items.push({ id, title, status });
    }
    if (!items.length) return fail('План пуст: добавь хотя бы один шаг.');
    if (ctx.sessionId) ctx.store.updateSession(ctx.sessionId, { meta: { plan: items } });
    ctx.emit?.({ type: 'plan', items });
    const mark = (s: PlanItem['status']) => (s === 'done' ? '✓' : s === 'in_progress' ? '◐' : '○');
    return ok(items.map((i) => `${mark(i.status)} ${i.title}`).join('\n'), {
      summary: `${items.filter((i) => i.status === 'done').length} из ${items.length} шагов выполнено`,
      metadata: { plan: items },
    });
  },
};

export const loadSkillTool: ToolDefinition = {
  name: 'load_skill',
  description: 'Load the full instructions of an available skill by name. Call this before applying a skill; the system prompt only lists names and short descriptions.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: 'Skill name from the available skills list.' } },
    required: ['name'],
    additionalProperties: false,
  },
  category: 'read',
  title: 'Загрузка навыка',
  async execute(args, ctx) {
    const wanted = str(args, 'name').trim().toLowerCase();
    if (!wanted) return fail('Укажи имя навыка.');
    const skill =
      ctx.context.skills.find((s) => s.name.toLowerCase() === wanted) ??
      ctx.context.skills.find((s) => s.name.toLowerCase().includes(wanted));
    if (!skill) {
      const names = ctx.context.skills.map((s) => s.name).join(', ') || 'навыки не установлены';
      return fail(`Навык «${str(args, 'name')}» не найден. Доступны: ${names}.`);
    }
    return ok(`# Навык: ${skill.name}\nИсточник: ${skill.source}\n\n${truncate(skill.body, 30_000)}`, {
      summary: `Навык «${skill.name}»`,
      metadata: { name: skill.name, source: skill.source, path: skill.path },
    });
  },
};

export const spawnAgentTool: ToolDefinition = {
  name: 'spawn_agent',
  description: 'Delegate a self-contained subtask to a subagent with its own context and session. Subagents can read files, search, edit and run commands (or only research if role="explorer"). Issue several spawn_agent calls in one turn to run tasks in parallel. Give each subagent a complete, specific task and ask for a compact report with file paths and concrete findings.',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'Complete, self-contained task description including relevant context and expected output.' },
      role: { type: 'string', enum: ['explorer', 'implementer', 'verifier'], description: 'explorer = read-only research; implementer = may edit and run commands; verifier = checks and reports (may run commands). Default implementer.' },
      title: { type: 'string', description: 'Short task label for the session list.' },
      mode: { type: 'string', description: 'Optional explicit mode id from available modes.' },
    },
    required: ['task'],
    additionalProperties: false,
  },
  category: 'agent',
  title: 'Субагент',
  async execute(args, ctx) {
    if (!ctx.spawnAgent) return fail('Субагенты недоступны в этом окружении.');
    if (ctx.depth >= 2) return fail('Достигнута максимальная глубина субагентов (2). Выполни задачу самостоятельно.');
    const task = str(args, 'task').trim();
    if (!task) return fail('Задача для субагента пуста.');
    const role = str(args, 'role', 'implementer');
    let mode = str(args, 'mode') || undefined;
    if (ctx.mode.permission === 'readonly' && role !== 'explorer') mode = undefined;
    if (role === 'explorer') mode = 'plan';
    const result = await ctx.spawnAgent({ task, role, mode, title: str(args, 'title') || undefined });
    return ok(result.content || 'Субагент завершил работу без текстового отчёта.', {
      summary: `${role === 'explorer' ? 'Исследователь' : role === 'verifier' ? 'Проверяющий' : 'Исполнитель'} · ${truncate(str(args, 'title') || task.split('\n')[0], 48, '…')}`,
      metadata: { sessionId: result.sessionId, role },
    });
  },
};

export const builtinTools: ToolDefinition[] = [
  readFileTool,
  writeFileTool,
  editFileTool,
  deleteFileTool,
  listFilesTool,
  grepTool,
  runCommandTool,
  gitReadTool,
  gitCommitTool,
  fetchUrlTool,
  viewImageTool,
  listenAudioTool,
  watchVideoTool,
  updatePlanTool,
  loadSkillTool,
  spawnAgentTool,
];

export const toolByName = new Map(builtinTools.map((t) => [t.name, t]));

export function getAvailableTools(ctx: ToolContext): ToolDefinition[] {
  const all = [...builtinTools, ...(ctx.extraTools ?? [])];
  const mode = ctx.mode;
  if (mode.allowedTools?.length) {
    const allowed = new Set(mode.allowedTools);
    return all.filter((tool) => {
      if (allowed.has(tool.name)) return true;
      // Installed plugin/Cordis tools are part of the agent's extension surface, not
      // something a mode author must enumerate by name. In read-only modes only safe
      // (read/network/media) plugin tools are exposed.
      if (tool.origin === 'plugin' && (mode.permission !== 'readonly' || ['read', 'network', 'media'].includes(tool.category))) return true;
      // Read-only MCP tools are safe to expose in read-only modes even if not listed by name.
      return mode.permission === 'readonly' && tool.name.startsWith('mcp__') && tool.category === 'read';
    });
  }
  if (mode.permission === 'readonly') {
    return all.filter((tool) => ['read', 'network', 'media'].includes(tool.category));
  }
  return all;
}

export function requiresApproval(tool: ToolDefinition, ctx: ToolContext): boolean {
  if (ctx.mode.permission === 'full-auto') return false;
  if (ctx.mode.permission === 'readonly') return false;
  // Ask mode: only actions that can change state or start another agent need confirmation.
  return ['write', 'exec', 'agent'].includes(tool.category);
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ReturnType<ToolDefinition['execute']> extends Promise<infer R> ? R : never> {
  const tool = [...builtinTools, ...(ctx.extraTools ?? [])].find((t) => t.name === name);
  if (!tool) return fail(`Инструмент «${name}» не найден.`);
  try {
    return await tool.execute(args ?? {}, ctx);
  } catch (error) {
    return fail(`Ошибка инструмента ${name}: ${(error as Error).message}`);
  }
}

export { ok, fail, str, num };
