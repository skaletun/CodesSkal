import type { GoalInfo, PlanItem } from '../types.js';
import { uid, slugify, truncate, nowIso } from '../util.js';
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
import { computerUseTool } from './computer.js';
import { webSearchTool } from './web-search.js';
import { createExtensionTool, installExtensionTool, refreshExtensionsTool, searchExtensionsTool } from './extensions.js';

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

export const updateGoalTool: ToolDefinition = {
  name: 'update_goal',
  description: 'Update the current session goal created with /goal. Use status "done" only when the objective is actually achieved (include a short evidence note), "blocked" only after trying reasonable approaches (say what blocks it), "paused" if waiting for the user. You may refine the goal text. Call it whenever the status changes; do not declare done without verification.',
  parameters: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['active', 'paused', 'done', 'blocked'], description: 'New goal status.' },
      note: { type: 'string', description: 'Short result/evidence or blocker description.' },
      text: { type: 'string', description: 'Optional refined goal statement.' },
    },
    additionalProperties: false,
  },
  category: 'read',
  title: 'Статус цели',
  async execute(args, ctx) {
    if (!ctx.sessionId) return fail('Цель можно обновить только внутри сессии.');
    const session = ctx.store.getSession(ctx.sessionId);
    const current = session?.meta.goal;
    if (!current) return fail('В этой сессии цель не задана. Пользователь может поставить её командой /goal <цель>.');
    const status = ['active', 'paused', 'done', 'blocked'].includes(String(args.status)) ? (String(args.status) as GoalInfo['status']) : current.status;
    const text = typeof args.text === 'string' && args.text.trim() ? args.text.trim().slice(0, 2000) : current.text;
    const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim().slice(0, 4000) : current.note;
    const goal: GoalInfo = { ...current, text, status, ...(note ? { note } : {}), updatedAt: nowIso() };
    ctx.store.updateSession(ctx.sessionId, { meta: { goal } });
    ctx.emit?.({ type: 'goal', goal });
    const labels: Record<GoalInfo['status'], string> = { active: 'в работе', paused: 'на паузе', done: 'выполнена', blocked: 'заблокирована' };
    return ok(`Цель ${labels[status]}: ${text}${note ? `\n${note}` : ''}`, { summary: `Цель: ${labels[status]}`, metadata: { goal } });
  },
};

export const spawnAgentTool: ToolDefinition = {
  name: 'spawn_agent',
  description: 'Start a subagent on an independent task and get its agent ID immediately. Pass the exact model and, when needed, the configured provider profile named by the user. Continue your own work and call wait_agent when you need its report.',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'Complete, self-contained task description including relevant context and expected output.' },
      role: { type: 'string', enum: ['explorer', 'implementer', 'verifier'], description: 'explorer = read-only research; implementer = may edit and run commands; verifier = checks and reports (may run commands). Default implementer.' },
      title: { type: 'string', description: 'Short task label for the session list.' },
      mode: { type: 'string', description: 'Optional explicit mode id from available modes.' },
      model: { type: 'string', description: 'Exact model ID for the subagent. Pass this when the user requests a model.' },
      profile: { type: 'string', description: 'Optional provider profile ID from the configured profiles.' },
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
    const subagent = ctx.spawnAgent({ task, role, mode, title: str(args, 'title') || undefined, model: str(args, 'model').trim() || undefined, profile: str(args, 'profile').trim() || undefined });
    return ok(`Субагент запущен в фоне (${subagent.id}, ${subagent.profile} / ${subagent.model}). Продолжай работу. Вызови wait_agent, когда понадобится отчёт.`, {
      summary: 'Субагент запущен в фоне',
      subagent,
    });
  },
};

export const waitAgentTool: ToolDefinition = {
  name: 'wait_agent',
  description: 'Collect subagent reports when you need them. Waits only if a requested subagent is still running. Omit agent_ids to collect all reports you have not yet received in this turn.',
  parameters: {
    type: 'object',
    properties: {
      agent_ids: { type: 'array', items: { type: 'string' }, description: 'Agent IDs returned by spawn_agent.' },
    },
    additionalProperties: false,
  },
  category: 'read',
  title: 'Отчёты субагентов',
  async execute(args, ctx) {
    if (!ctx.waitForAgents) return fail('Отчёты субагентов недоступны в этом окружении.');
    const ids = args.agent_ids;
    if (ids !== undefined && (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim()))) {
      return fail('agent_ids должен быть массивом идентификаторов субагентов.');
    }
    const reports = await ctx.waitForAgents(ids);
    if (!reports.length) return ok('Новых отчётов субагентов нет.');
    const labels = { running: 'в работе', done: 'готово', failed: 'ошибка', cancelled: 'отменено' };
    return ok(reports.map((report) => `${report.title} (${report.id}, ${labels[report.status]})\n${report.report ?? ''}`).join('\n\n'), {
      summary: `Отчёты субагентов · ${reports.length}`,
      metadata: { subagents: reports.map(({ id, status }) => ({ id, status })) },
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
  webSearchTool,
  viewImageTool,
  listenAudioTool,
  watchVideoTool,
  computerUseTool,
  updatePlanTool,
  loadSkillTool,
  updateGoalTool,
  spawnAgentTool,
  waitAgentTool,
  searchExtensionsTool,
  installExtensionTool,
  createExtensionTool,
  refreshExtensionsTool,
];

const extensionWrites = new Set([installExtensionTool.name, createExtensionTool.name, refreshExtensionsTool.name]);

export const toolByName = new Map(builtinTools.map((t) => [t.name, t]));

export function getAvailableTools(ctx: ToolContext): ToolDefinition[] {
  const mode = ctx.mode;
  const all = [...builtinTools, ...(ctx.extraTools ?? [])]
    .filter((tool) => mode.permission !== 'readonly' || !extensionWrites.has(tool.name));
  if (mode.allowedTools?.length) {
    const allowed = new Set(mode.allowedTools);
    return all.filter((tool) => {
      if (allowed.has(tool.name)) return true;
      if (tool === waitAgentTool && allowed.has(spawnAgentTool.name)) return true;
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
