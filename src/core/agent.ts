import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  AgentEvent,
  AppConfig,
  ApprovalDecision,
  ApprovalRequest,
  Attachment,
  AudioPart,
  ChatMessage,
  CompactionInfo,
  ContentPart,
  GoalInfo,
  ImagePart,
  ModeDefinition,
  PlanItem,
  ProviderAdapter,
  ProviderMessage,
  ProviderProfile,
  RunOutcome,
  Session,
  SubagentActivity,
  SubagentStep,
  ToolCall,
  ToolResult,
  Usage,
} from './types.js';
import type { CodesSkalStore } from './store.js';
import type { RunInbox } from './run-inbox.js';
import { getActiveProfile, loadConfig, providerReadiness } from './config.js';
import { BUILTIN_MODES, loadContext, getMode, expandSlashCommand } from './context.js';
import type { LoadedContext } from './types.js';
import type { McpManager } from './mcp.js';
import { MarketplaceService } from './marketplace.js';
import { addUsage, collectCompletion, createAdapter, prepareProviderRequest, streamProvider } from './providers/index.js';
import { fastServiceTier } from './providers/speed.js';
import { incompleteProviderResponse, providerRetryDelay } from './providers/sse.js';
import { describeApproval } from './approval.js';
import {
  executeTool,
  fail,
  getAvailableTools,
  requiresApproval,
  toolByName,
} from './tools/index.js';
import type { ToolContext, ToolDefinition } from './tools/types.js';
import { supportsNativeAudio } from './media/audio.js';
import {
  errorMessage,
  estimateTokens,
  nowIso,
  toPosix,
  truncate,
  uid,
} from './util.js';

type ApproveAction = (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalDecision>;

async function requestApproval(approve: ApproveAction | undefined, request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision> {
  if (!approve || signal?.aborted) return { approved: false };
  if (!signal) return approve(request);
  let onAbort: () => void = () => {};
  const cancelled = new Promise<ApprovalDecision>((resolve) => {
    onAbort = () => resolve({ approved: false });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([approve(request, signal), cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export interface AgentRuntime {
  store: CodesSkalStore;
  config: AppConfig;
  mcp?: McpManager;
  marketplace?: MarketplaceService;
  reloadConfig?: () => AppConfig;
  extensionRevision?: { value: number };
  adapterFactory?: (profile: ProviderProfile) => ProviderAdapter;
  approve?: ApproveAction;
  /** Server enables this to execute multiple tool calls from one assistant turn concurrently. */
  parallelTools?: boolean;
  providerIdleTimeoutMs?: number;
}

export interface RunAgentInput {
  sessionId?: string;
  prompt: string;
  attachments?: Attachment[];
  cwd?: string;
  mode?: string;
  profileId?: string;
  model?: string;
  fastMode?: boolean;
  signal?: AbortSignal;
  emit?: (event: AgentEvent) => void;
  approve?: ApproveAction;
  inbox?: RunInbox;
  resumeSubagentId?: string;
  resumeWorker?: boolean;
  /** 0 = top-level; subagents increment this. */
  depth?: number;
  forceReadOnly?: boolean;
  subagent?: Pick<SubagentActivity, 'id' | 'title'>;
  sessionTitle?: string;
  /** Internal: skip adding hooks/user duplication? reserved. */
  maxSteps?: number;
}

export interface RunAgentResult {
  session: Session;
  finalText: string;
  finalMessage?: ChatMessage;
  usage?: Usage;
  error?: string;
  aborted?: boolean;
  outcome: RunOutcome;
  newMessages: ChatMessage[];
}

export function deriveTitle(prompt: string): string {
  const clean = prompt
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'Новая сессия';
  return clean.length > 58 ? `${clean.slice(0, 57).trimEnd()}…` : clean;
}

export function buildSystemPrompt(params: {
  config: AppConfig;
  cwd: string;
  mode: ModeDefinition;
  model: string;
  context: LoadedContext;
  hookContext?: string;
  sessionId: string;
  goal?: GoalInfo | null;
  plan?: PlanItem[];
  toolNames?: ReadonlySet<string>;
  unavailableMcp?: readonly string[];
  startedAt?: string;
}): string {
  const { config, cwd, mode, model, context } = params;
  const lines: string[] = [];
  lines.push('# CodesSkal — локальный агент для разработки');
  lines.push('Ты — CodesSkal, автономный инженер-агент, который работает прямо в рабочей папке пользователя и имеет реальные инструменты для чтения и изменения файлов, запуска команд, работы с Git, медиа и субагентами.');
  lines.push('');
  lines.push('## Среда');
  lines.push(`- Рабочая папка (корень инструментов): ${cwd}`);
  lines.push(`- Операционная система: ${os.type()} ${os.release()} (${process.platform}/${process.arch}); оболочка команд: ${process.platform === 'win32' ? 'cmd.exe (Windows)' : '/bin/sh'}`);
  lines.push(`- Дата и время начала хода: ${params.startedAt ?? nowIso()}`);
  lines.push(`- Модель: ${model}`);
  lines.push('');
  lines.push(`## Активный режим: ${mode.name}`);
  lines.push(mode.systemPrompt);
  if (params.goal) {
    lines.push('');
    lines.push('## Цель сессии (режим /goal)');
    lines.push(`Цель: ${params.goal.text}`);
    lines.push(`Статус: ${params.goal.status}${params.goal.note ? ` · заметка: ${params.goal.note}` : ''}`);
    if (params.goal.status === 'active') {
      lines.push('Работай над целью автономно до результата: составь план через update_plan, выполняй шаги, проверяй результат. Не останавливайся на промежуточном отчёте, пока цель не достигнута или не возникла реальная блокировка. Когда цель действительно достигнута — обязательно вызови update_goal(status:"done", note:"краткое подтверждение с проверкой"). Если без пользователя продолжить невозможно — update_goal(status:"paused" или "blocked", note:"почему").');
    } else if (params.goal.status === 'paused') {
      lines.push('Цель на паузе: не начинай новые шаги без запроса пользователя; при возобновлении продолжай с текущего состояния.');
    } else if (params.goal.status === 'done') {
      lines.push('Цель выполнена. Если пользователь просит продолжить — сначала уточни новую цель.');
    } else if (params.goal.status === 'blocked') {
      lines.push('Цель заблокирована: сообщи, что именно мешает, и что нужно от пользователя.');
    }
  }
  lines.push('');
  lines.push('## Как работать с инструментами');
  lines.push('- Вызывай инструменты через tool calling. Все пути указывай относительно рабочей папки, если не сказано иное.');
  lines.push('- Сначала изучай факты (read_file, grep, list_files, git), затем меняй код. Не выдумывай содержимое файлов, результаты команд или факты о проекте.');
  lines.push('- Предпочитай точечные правки edit_file; write_file используй для новых файлов или полной перезаписи. После изменений по возможности запускай релевантные проверки (тесты, сборка, линтер) и исправляй ошибки.');
  lines.push('- Если инструмент вернул ошибку или пользователь отклонил действие — сделай вывод и попробуй другой корректный путь, не повторяй вслепую.');
  lines.push('- Для нетривиальной задачи задай items через update_plan. После каждого проверенного шага отправь updates с его id и статусом done. Для простого вопроса отдельный план не нужен.');
  if (params.plan?.some((item) => item.status !== 'done')) {
    lines.push('- Текущий план: ' + JSON.stringify(params.plan.map(({ id, title, status }) => ({ id, title, status }))));
  }
  lines.push('- Медиа: view_image прикрепляет пиксели изображения к следующему сообщению; watch_video извлекает реальные кадры видео и прикрепляет их; listen_audio декодирует и анализирует звук (громкость, темп, тональность, спектр), а при наличии аудиомодели прикрепляет само аудио. Когда к результату инструмента приложены изображения/аудио, они придут следующим сообщением с пометкой «Медиа из результата инструмента» — обязательно рассмотри/прослушай их и не утверждай, что не видишь вложений.');
  if (params.toolNames?.has('deep_check')) lines.push('- Для DeepCheck или глубокого исследования с отдельным отчётом используй deep_check. Он сам ищет и сверяет источники, анализирует доступные фотографии и прикрепляет файл. Для короткого поиска используй web_search.');
  lines.push('- Рабочий стол (ComputerUse): operation=windows возвращает ID открытых окон, operation=inspect осматривает активное или указанное window_id и возвращает кадр и доступные элементы. Передавай focus_window=true, если выбранное окно нужно вывести вперёд. Для клика по элементу используй element_id и frame_id из осмотра. Для координат на изображении передавай frame_id и coordinate_space=screenshot; по умолчанию координаты 0..1000 относятся к выбранной области. Объединяй предсказуемые действия в короткий пакет. После смены интерфейса используй свежий кадр. Для обычных файловых операций используй read_file/write_file/run_command.');
  lines.push('- Субагенты: spawn_agent запускает независимую задачу в фоне и сразу возвращает ID субагента. Продолжай свои независимые шаги. Запрашивай отчёты через wait_agent, когда они нужны. Разделяй области правок между исполнителями. Если пользователь указал модель, передавай её точный ID в model, а при необходимости ID профиля в profile.');
  const modelProfiles = Object.values(config.profiles).map((provider) => {
    const models = [...new Set([provider.model, ...(provider.models ?? [])].filter(Boolean))].slice(0, 8);
    return `${provider.id} (${models.join(', ')})`;
  });
  if (modelProfiles.length) lines.push(`- Профили моделей для делегирования: ${modelProfiles.join('; ')}.`);
  if (context.mcpServers && Object.keys(context.mcpServers).length) {
    lines.push('- MCP-инструменты имеют имена вида mcp__<сервер>__<инструмент> и работают как обычные инструменты.');
  }
  if (params.toolNames?.has('search_extensions')) {
    lines.push('', '## Расширения CodesSkal');
    lines.push('- Пользуйся штатными инструментами расширений. Для установки по имени сначала вызови search_extensions и выбери точный ID и источник.');
    if (params.toolNames.has('install_extension')) {
      lines.push('- install_extension принимает ID каталога, прямую ссылку или локальную папку для навыка/плагина либо конфигурацию MCP. Если нужны секреты, используй переменные окружения или авторизацию в настройках MCP.');
    } else {
      lines.push('- В текущем режиме доступен поиск. Для установки нужен режим с разрешением на изменения.');
    }
    if (params.toolNames.has('create_extension')) {
      lines.push('- create_extension создаёт навык, плагин, MCP или вызываемый инструмент. После установки или создания проверь расширение в следующем шаге. После ручных изменений используй refresh_extensions.');
    }
    lines.push('- Ориентируйся на схемы инструментов и результаты вызовов. Внутренний API и исходники CodesSkal для этих операций не нужны.');
  }
  if (params.unavailableMcp?.length) lines.push(`- MCP, не прошедшие подключение: ${params.unavailableMcp.join(', ')}. Если серверу нужна авторизация, пользователь может открыть настройки MCP.`);
  lines.push('- Не раскрывай пользователю внутренние рассуждения дословно; пиши краткий понятный итог. Не используй инструменты для действий, которые пользователь явно запретил.');
  lines.push('- Отвечай на языке последнего сообщения пользователя (по умолчанию — русский). Будь конкретным и честным: если что-то не проверено или не получилось, так и скажи.');

  const instructions: string[] = [];
  if (config.agent.customInstructions?.trim()) {
    instructions.push(`### Личные инструкции пользователя (CodesSkal)\n${truncate(config.agent.customInstructions.trim(), 8000)}`);
  }
  instructions.push(...context.instructions);
  if (params.hookContext?.trim()) {
    instructions.push(`### Контекст от плагинов и хуков\n${truncate(params.hookContext.trim(), 8000)}`);
  }
  if (instructions.length) {
    lines.push('');
    lines.push('## Инструкции проекта и пользователя');
    lines.push('Следуй этим правилам, если они не противоречат задаче и безопасности:');
    lines.push(instructions.join('\n\n'));
  }
  if (context.skills.length) {
    lines.push('');
    lines.push('## Доступные навыки');
    lines.push('Полные инструкции навыка загружаются инструментом load_skill(name). Если задача подпадает под описание навыка — загрузи его перед выполнением.');
    for (const skill of context.skills) lines.push(`- ${skill.name}: ${truncate(skill.description, 220)}`);
  }
  if (context.plugins.filter((p) => p.enabled).length) {
    lines.push('');
    lines.push('## Подключённые плагины');
    for (const plugin of context.plugins.filter((p) => p.enabled)) {
      lines.push(`- ${plugin.name} v${plugin.version}${plugin.description ? ` — ${plugin.description}` : ''}`);
    }
  }
  return lines.join('\n');
}

/** Reconstruct complete tool rounds without replaying calls whose result was lost. */
export function buildProviderMessages(stored: ChatMessage[]): ProviderMessage[] {
  const out: ProviderMessage[] = [];
  let round: { calls: ToolCall[]; results: Map<string, ProviderMessage>; media: ProviderMessage[] } | undefined;
  const flushRound = () => {
    if (!round) return;
    for (const call of round.calls) {
      out.push(round.results.get(call.id) ?? {
        role: 'tool', toolCallId: call.id, toolName: call.name,
        content: 'Результат не сохранился. Действие могло частично выполниться. Проверь текущее состояние перед повтором.',
      });
    }
    out.push(...round.media);
    round = undefined;
  };
  for (const message of stored) {
    if (message.meta?.error || message.meta?.runInterrupted) continue;
    if (message.role === 'tool') {
      if (!round || !message.toolCallId || !round.calls.some((call) => call.id === message.toolCallId)) continue;
      const activity = message.toolResult?.subagent;
      let content = message.content || message.toolResult?.output || '';
      if (activity && activity.status !== 'running') {
        content += `\n\nСтатус субагента ${activity.id}: ${activity.status}. ${activity.report ?? ''}`;
      }
      round.results.set(message.toolCallId, { role: 'tool', content, toolCallId: message.toolCallId, toolName: message.toolName });
      continue;
    }
    if (message.role === 'user') {
      const content = typeof message.meta?.expandedText === 'string' ? message.meta.expandedText : message.content;
      const parts = message.parts?.filter((part): part is Exclude<ContentPart, { type: 'text' }> => part.type !== 'text');
      const user: ProviderMessage = { role: 'user', content, parts: parts?.length ? parts : undefined };
      if (message.meta?.toolMedia) {
        if (round) round.media.push({ ...user, kind: 'tool_media' });
        continue;
      }
      flushRound();
      out.push(user);
    } else {
      flushRound();
      const calls = message.toolCalls;
      if (!message.content && !calls?.length) continue;
      out.push({ role: 'assistant', content: message.content, toolCalls: calls?.length ? calls : undefined });
      if (calls?.length) round = { calls, results: new Map(), media: [] };
    }
  }
  flushRound();
  return out;
}

function messageChars(message: ProviderMessage): number {
  let chars = message.content.length + (message.toolCalls?.length ? JSON.stringify(message.toolCalls).length : 0) + 30;
  for (const part of message.parts ?? []) {
    if (part.type === 'image') chars += 3500;
    else if (part.type === 'audio') chars += 5000;
    else chars += part.text.length;
  }
  return chars;
}

function fitMessage(message: ProviderMessage, limit: number): ProviderMessage {
  if (messageChars(message) <= limit) return message;
  const withoutParts = { ...message, parts: undefined };
  return { ...withoutParts, content: truncate(message.content, Math.max(0, limit - messageChars({ ...withoutParts, content: '' })), '…') };
}

/** Retain the current user request and complete recent tool rounds, even within a long single turn. */
export function trimProviderMessages(messages: ProviderMessage[], budgetChars = 360_000): ProviderMessage[] {
  let remaining = messages.reduce((sum, message) => sum + messageChars(message), 0);
  if (remaining <= budgetChars) return messages;
  const summary = messages[0]?.kind === 'summary' ? fitMessage(messages[0], Math.floor(budgetChars / 5)) : undefined;
  const prefix = summary ? [summary] : [];
  const budget = budgetChars - (summary ? messageChars(summary) : 0);
  let lastUser = -1;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === 'user' && !message.kind) {
      if (remaining <= budget) return [...prefix, ...messages.slice(index)];
      lastUser = index;
    }
    remaining -= messageChars(message);
  }
  if (lastUser < 0) return prefix;

  const head = fitMessage(messages[lastUser], Math.floor(budget / 2));
  const notice: ProviderMessage = { role: 'user', content: 'Ранние результаты текущей задачи сокращены. Продолжи по сохранённому запросу и последним результатам.' };
  const recentBudget = budget - messageChars(head) - messageChars(notice);
  let available = recentBudget;
  let start = messages.length;
  for (let index = messages.length - 1; index > lastUser; index--) {
    const message = messages[index];
    available -= messageChars(message);
    if (available < 0) break;
    if (message.role === 'assistant') start = index;
  }
  if (start === messages.length) {
    const latestAssistant = messages.findLastIndex((message) => message.role === 'assistant');
    if (latestAssistant > lastUser) {
      const latest = messages.slice(latestAssistant);
      const base = latest.map((message) => messageChars({ ...message, content: '', parts: undefined }));
      const fixed = base.reduce((sum, length) => sum + length, 0);
      if (fixed < recentBudget) {
        const capacity = Math.floor((recentBudget - fixed) / latest.length);
        return [...prefix, head, notice, ...latest.map((message, index) => fitMessage(message, base[index] + capacity))];
      }
    }
  }
  return [...prefix, head, ...(available >= 0 && start === lastUser + 1 ? [] : [notice]), ...messages.slice(start)];
}

/** Provider messages with an active automatic-compaction summary injected before the kept suffix. */
export function buildProviderMessagesWithCompaction(stored: ChatMessage[], meta?: { compaction?: CompactionInfo }): ProviderMessage[] {
  const compaction = meta?.compaction;
  if (compaction?.summary && compaction.cutoffMessageId) {
    const cutoffIndex = stored.findIndex((m) => m.id === compaction.cutoffMessageId);
    if (cutoffIndex >= 0) {
      const kept = buildProviderMessages(stored.slice(cutoffIndex));
      const summaryMessage: ProviderMessage = {
        role: 'user',
        kind: 'summary',
        content: `[Автоматическое сжатие контекста] Краткое резюме предыдущей части сессии. Эти факты и договорённости извлечены из реальной истории; опирайся на них и не переспрашивай уже известное:\n\n${compaction.summary}`,
      };
      return [summaryMessage, ...kept];
    }
  }
  return buildProviderMessages(stored);
}

export function estimateProviderMessageTokens(message: ProviderMessage): number {
  let tokens = message.content.length / 3.6 + 6;
  if (message.toolCalls?.length) tokens += JSON.stringify(message.toolCalls).length / 3.6;
  for (const part of message.parts ?? []) {
    if (part.type === 'image') tokens += 1100;
    else if (part.type === 'audio') tokens += 1500;
    else tokens += part.text.length / 3.6;
  }
  return Math.ceil(tokens);
}

export function estimateContextTokens(system: string, tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>, messages: ProviderMessage[]): number {
  const systemTokens = Math.ceil(system.length / 3.6);
  const toolTokens = Math.ceil(JSON.stringify(tools).length / 3.6);
  return systemTokens + toolTokens + messages.reduce((sum, m) => sum + estimateProviderMessageTokens(m), 0);
}

const AUTO_COMPACT_SYSTEM_PROMPT = [
  'Ты — механизм автоматического сжатия контекста инженерного агента CodesSkal.',
  'На вход подаётся предыдущее резюме (если оно есть) и фрагмент реального диалога «Пользователь / Агент / Результаты инструментов».',
  'Сделай новое компактное, но полное рабочее резюме на языке диалога, которое заменит эти сообщения в контексте модели.',
  'Обязательно сохрани: исходную цель и все уточнения пользователя; принятые решения и договорённости; изменённые/созданные/прочитанные файлы (точные пути); важные факты из кода и данных; выполненные команды и результаты проверок (что прошло, что упало); возникшие ошибки и как их обходили; ограничения и предпочтения пользователя; что осталось сделать и следующие шаги.',
  'Не выдумывай факты, которых нет во фрагменте. Если что-то не было проверено — так и напиши. Не пересказывай рассуждения агента дословно; оставляй результат и существенные причины решений.',
  'Формат: короткие разделы с маркерами (Цель, Сделано, Файлы, Проверки, Открытые вопросы / дальше). Без вступлений и заключений. Объём — до 350 слов.',
].join('\n');

function stripLeadingSummary(text: string): string {
  return text.replace(/^\[[^\]]+\]\s*/, '').trim();
}

/** Render provider-format dialogue into a compact transcript for the summariser. */
export function renderTranscriptForCompaction(messages: ProviderMessage[], maxChars = 36_000): string {
  const pieces: string[] = [];
  for (const m of messages) {
    const role = m.role === 'user' ? 'ПОЛЬЗОВАТЕЛЬ' : m.role === 'assistant' ? 'АГЕНТ' : `РЕЗУЛЬТАТ ИНСТРУМЕНТА${m.toolName ? ` (${m.toolName})` : ''}`;
    let body = m.content || '';
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const calls = m.toolCalls.map((c) => `${c.name}(${truncate(JSON.stringify(c.arguments ?? {}), 380, '…')})`).join('; ');
      body = `${body ? `${body}\n` : ''}Вызваны инструменты: ${calls}`;
    }
    const visual = m.parts?.filter((p) => p.type !== 'text').map((p) => (p.type === 'image' ? `[изображение: ${(p as ImagePart).alt || 'без названия'}]` : `[аудио: ${(p as AudioPart).alt || 'без названия'}]`)).join(' ') ?? '';
    if (visual) body = `${body}\n${visual}`;
    if (!body.trim()) continue;
    pieces.push(`${role}:\n${truncate(body.trim(), 5000, '\n… [фрагмент сокращён]')}`);
  }
  // Keep the beginning and the end if the transcript is too long for one summary call.
  return truncate(pieces.join('\n\n'), maxChars, '\n… [часть диалога опущена]');
}

function resolveMessageModel(profile: ProviderProfile, defaultModel: string, override?: string): string {
  return override || defaultModel || profile.model;
}

function buildMediaHint(call: ToolCall, result: ToolResult): string {
  const parts = result.media ?? [];
  const images = parts.filter((p) => p.type === 'image').length;
  const audios = parts.filter((p) => p.type === 'audio').length;
  const pieces: string[] = [];
  if (images) pieces.push(`${images} изображение(й)`);
  if (audios) pieces.push(`${audios} аудиофрагмент(ов)`);
  return `Медиа из результата инструмента ${call.name}: ${pieces.join(' и ') || 'вложение'}. Рассмотри/прослушай вложение и продолжи выполнение задачи.`;
}

async function buildUserTurn(
  prompt: string,
  attachments: Attachment[] | undefined,
  cwd: string,
  profile: ProviderProfile,
): Promise<{ parts: ContentPart[]; notes: string[]; modelOverride?: string }> {
  const parts: ContentPart[] = [];
  const notes: string[] = [];
  let modelOverride: string | undefined;
  for (const att of attachments ?? []) {
    const relativeToCwd = path.relative(cwd, att.path);
    const relPath = relativeToCwd && !relativeToCwd.startsWith('..') && !path.isAbsolute(relativeToCwd) ? toPosix(relativeToCwd) : att.path;
    if (att.kind === 'image') {
      const part: ImagePart = { type: 'image', path: att.path, mimeType: att.mimeType || 'image/png', alt: att.name };
      parts.push(part);
      if (profile.visionModel) modelOverride = profile.visionModel;
    } else if (att.kind === 'audio') {
      if (supportsNativeAudio(profile)) {
        const part: AudioPart = { type: 'audio', path: att.path, mimeType: att.mimeType || 'audio/mpeg', alt: att.name };
        parts.push(part);
        if (profile.audioModel) modelOverride = profile.audioModel;
      } else {
        notes.push(`К сообщению прикреплено аудио: ${relPath}. Вызови listen_audio(path="${relPath}"), чтобы реально проанализировать его (и расшифровать речь, если настроен STT).`);
      }
    } else if (att.kind === 'video') {
      notes.push(`К сообщению прикреплено видео: ${relPath}. Вызови watch_video(path="${relPath}"), чтобы извлечь и увидеть кадры, а также проанализировать звук.`);
    } else {
      // Text/code files attached with the paperclip or picked via "@" are inlined into the
      // model context. Large or binary files stay as path references for read_file.
      const ext = path.extname(att.path).toLowerCase();
      const textLike = (att.mimeType || '').startsWith('text/') || /^application\/(json|javascript|xml|xhtml\+xml|sql|yaml|x-yaml|x-sh|toml|graphql)$/.test(att.mimeType || '')
        || ['.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc', '.json', '.jsonc', '.jsonl', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.less', '.html', '.htm', '.vue', '.svelte', '.py', '.rs', '.go', '.java', '.kt', '.kts', '.c', '.h', '.hpp', '.cpp', '.cs', '.rb', '.php', '.swift', '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql', '.proto', '.yml', '.yaml', '.toml', '.ini', '.env', '.xml', '.csv', '.tsv', '.log', '.gitignore', '.dockerfile'].includes(ext);
      let inlined = false;
      if (textLike) {
        try {
          const stat = fs.statSync(att.path);
          if (stat.size <= 400_000) {
            const content = fs.readFileSync(att.path, 'utf8').replace(/^\uFEFF/, '');
            if (!content.includes('\0')) {
              const maxChars = 28_000;
              const clipped = content.length > maxChars;
              const fence = '````';
              notes.push(`К сообщению прикреплён файл: ${relPath}.\nСодержимое файла${clipped ? ` (первые ${maxChars} символов)` : ''}:\n${fence}${ext.slice(1)}\n${content.slice(0, maxChars)}${clipped ? '\n…' : ''}\n${fence}`);
              inlined = true;
            }
          }
        } catch {
          // fall back to path reference
        }
      }
      if (!inlined) notes.push(`К сообщению прикреплён файл: ${relPath}. Прочитай его через read_file (или используй подходящий инструмент для бинарного формата).`);
    }
  }
  return { parts, notes, modelOverride };
}

interface InterceptHookResult {
  pluginId: string;
  output: string;
  json?: Record<string, unknown>;
}

/** Run plugin hooks that may return a JSON decision object; plain-text outputs stay informational. */
async function runInterceptHooks(context: LoadedContext, event: string, payload: Record<string, unknown>): Promise<InterceptHookResult[]> {
  if (!context.hookResults) return [];
  try {
    const runs = await context.hookResults(event, payload);
    return runs.map((run) => {
      let json: Record<string, unknown> | undefined;
      try {
        const parsed = JSON.parse(run.output) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
      } catch {
        // plain-text hook feedback is not a structured decision
      }
      return { ...run, json };
    });
  } catch {
    return [];
  }
}

export async function runAgent(runtime: AgentRuntime, input: RunAgentInput): Promise<RunAgentResult> {
  const runId = uid('run_');
  let leasedSessionId: string | undefined;
  const reserveSession = (id: string) => {
    runtime.store.beginRun(id, runId);
    leasedSessionId = id;
  };
  if (input.sessionId) {
    if (!runtime.store.getSession(input.sessionId)) throw new Error(`Сессия ${input.sessionId} не найдена.`);
    reserveSession(input.sessionId);
  }
  try {
    return await executeRun(runtime, input, runId, reserveSession);
  } finally {
    if (leasedSessionId) runtime.store.endRun(leasedSessionId, runId);
  }
}

async function executeRun(runtime: AgentRuntime, input: RunAgentInput, runId: string, reserveSession: (id: string) => void): Promise<RunAgentResult> {
  const { store, config } = runtime;
  input.signal?.throwIfAborted();
  const startedAt = nowIso();
  const emit = input.emit ?? (() => {});
  const depth = input.depth ?? 0;
  const newMessages: ChatMessage[] = [];
  const initialPrompt = (input.prompt ?? '').trim();
  const deepCheckMatch = /^\/deepcheck(?:\s+([\s\S]+))?$/i.exec(initialPrompt);
  const deepCheckTopic = deepCheckMatch ? deepCheckMatch[1]?.trim() ||
    (input.attachments?.some((attachment) => attachment.kind === 'image' || /\.(?:pdf|txt|md|csv|json)$/i.test(attachment.name))
      ? 'Изучи приложенные материалы и проверь доступный публичный контекст.' : '') : undefined;
  if (deepCheckMatch && !deepCheckTopic) throw new Error('Укажите тему после /deepcheck или добавьте фото или документ.');
  const goalMatch = /^\/goal(?:\s+([\s\S]+))?$/i.exec(initialPrompt);
  const goalArg = goalMatch ? (goalMatch[1] || '').trim() : '';
  const goalText = goalArg && !/^(status|pause|resume|done|blocked|clear)$/i.test(goalArg) ? goalArg.slice(0, 2000) : '';
  if (!initialPrompt && !input.attachments?.length) {
    throw new Error('Пустой запрос: напишите сообщение или прикрепите файл.');
  }
  let session = input.sessionId ? store.getSession(input.sessionId) : undefined;
  if (input.sessionId && !session) throw new Error(`Сессия ${input.sessionId} не найдена.`);
  const savedGoalStatus = session?.meta.goal?.status;
  const continueTask = input.resumeWorker === true || /^(продолжай|continue)[.!]?$/i.test(initialPrompt);
  const requestedWorker = input.resumeSubagentId ? store.getSession(input.resumeSubagentId) : undefined;
  if (input.resumeSubagentId && (!session || requestedWorker?.parentId !== session.id || !requestedWorker.meta.worker?.activity.resumable)) {
    throw new Error('В этой сессии нет такого субагента для возобновления.');
  }
  const resumeGoal = goalArg.toLowerCase() === 'resume'
    || ((savedGoalStatus === 'paused' || savedGoalStatus === 'blocked') && continueTask);
  const cwd = path.resolve(session?.cwd || input.cwd || process.cwd());
  const providerId = input.profileId || session?.provider || config.provider;
  const profile = getActiveProfile(config, providerId);
  const model = input.model || (session && session.provider === profile.id ? session.model : '') || profile.model;
  let context = loadContext(cwd, config);
  const requestedMode = input.mode || session?.mode || config.agent.defaultMode || 'agent';
  const mode = input.forceReadOnly
    ? BUILTIN_MODES.find((candidate) => candidate.id === 'plan')!
    : getMode(context, requestedMode, config.agent.defaultMode || 'agent');
  const userPartsText = input.prompt || '';
  const expanded = deepCheckMatch ? { text: userPartsText, command: undefined } : expandSlashCommand(context, userPartsText);
  const userTurn = await buildUserTurn(userPartsText, input.attachments, cwd, profile);
  let modelOverride = userTurn.modelOverride;
  let latestAttachments = input.attachments;
  let contextHook = '';
  try {
    if (context.hookRunner) {
      const startHook = await context.hookRunner('session.start', { sessionId: session?.id, cwd, prompt: userPartsText });
      const promptHook = await context.hookRunner('user.prompt', { sessionId: session?.id, cwd, prompt: userPartsText });
      contextHook = [startHook, promptHook].filter(Boolean).join('\n');
    }
  } catch (error) {
    emit({ type: 'notice', message: `Хук плагина завершился с ошибкой: ${errorMessage(error)}`, level: 'warn' });
  }
  if (context.hookErrors?.length) {
    for (const err of context.hookErrors.slice(0, 3)) emit({ type: 'notice', message: err, level: 'warn' });
  }
  input.signal?.throwIfAborted();

  if (!session) {
    session = store.createSession({
      title: input.sessionTitle?.trim() || deriveTitle(deepCheckTopic || goalText || userPartsText || input.attachments?.[0]?.name || 'Новая сессия'),
      cwd,
      provider: profile.id,
      model,
      mode: mode.id,
      ...(goalText ? { meta: { goal: { text: goalText, status: 'active' as const, createdAt: nowIso(), updatedAt: nowIso() } } } : {}),
    });
    reserveSession(session.id);
    emit({ type: 'session_created', session });
  } else {
    const titlePatch =
      (session.title === 'Новая сессия' || !session.title) && !session.parentId
        ? { title: deriveTitle(goalText || userPartsText || input.attachments?.[0]?.name || 'Новая сессия') }
        : {};
    const updated = store.updateSession(session.id, { ...titlePatch, provider: profile.id, model, mode: mode.id });
    if (updated) {
      session = updated;
      if ('title' in titlePatch) emit({ type: 'title', title: updated.title });
    }
  }
  if (!session) throw new Error('Не удалось создать сессию.');
  const sessionId = session.id;
  emit({ type: 'run_start', sessionId, runId });
  if (goalText || resumeGoal) {
    const previous = store.getSession(sessionId)?.meta.goal;
    const text = goalText || previous?.text;
    if (text) {
      const goal: GoalInfo = {
        text,
        status: 'active',
        createdAt: previous?.text === text ? previous.createdAt : nowIso(),
        updatedAt: nowIso(),
      };
      store.updateSession(sessionId, { meta: { goal } });
      emit({ type: 'goal', goal });
    }
  }
  const activeGoal = store.getSession(sessionId)?.meta.goal ?? null;
  let runGoalUpdatedAt = activeGoal?.updatedAt;

  // Persist user message. Slash-command expansions and attachment hints live in meta and are only sent to the model.
  const providerNotes = [...userTurn.notes];
  if (expanded.command) {
    // keep providerText as expanded body; metadata keeps raw command for display.
  }
  let expandedText = expanded.text;
  if (goalText) expandedText = `Цель (режим /goal): ${goalText}\n\nРаботай над целью автономно: составь план и выполни его до проверяемого результата. Когда цель достигнута, вызови update_goal(status:"done", note:"подтверждение").`;
  if (resumeGoal && activeGoal) expandedText = `Продолжи цель «${activeGoal.text}» с сохранённого состояния. Учти выполненные шаги и результаты проверок.`;
  if (providerNotes.length) expandedText = `${expandedText}${expandedText ? '\n\n' : ''}${providerNotes.map((n) => `[${n}]`).join('\n')}`;
  const userMessage = store.addMessage(sessionId, {
    role: 'user',
    content: userPartsText || '(вложение)',
    parts: userTurn.parts.length ? userTurn.parts : undefined,
    attachments: input.attachments,
    meta: {
      ...(expandedText !== (userPartsText || '(вложение)') ? { expandedText } : {}),
      ...(expanded.command ? { command: expanded.command.name } : {}),
    },
  });
  newMessages.push(userMessage);

  const deliverFollowUps = async () => {
    while (input.inbox?.next) {
      input.signal?.throwIfAborted();
      const { id, prompt, attachments } = input.inbox.next;
      const turn = await buildUserTurn(prompt, attachments, cwd, profile);
      input.signal?.throwIfAborted();
      const content = prompt || '(вложение)';
      const notes = turn.notes.map((note) => `[${note}]`).join('\n');
      const message = store.addMessage(sessionId, {
        role: 'user',
        content,
        parts: turn.parts.length ? turn.parts : undefined,
        attachments,
        meta: { steerId: id, ...(notes ? { expandedText: `${content}\n\n${notes}` } : {}) },
      });
      input.inbox.consume();
      newMessages.push(message);
      if (turn.modelOverride) modelOverride = turn.modelOverride;
      if (attachments.length) latestAttachments = attachments;
      emit({ type: 'user_steered', id, message });
    }
  };

  const marketplace = runtime.marketplace ?? new MarketplaceService();
  const extensionRevision = runtime.extensionRevision ?? { value: 0 };
  let seenRevision = extensionRevision.value;
  let unavailableMcp: string[] = [];
  const discoverExtensionTools = async () => {
    const tools = [...((context.pluginTools ?? []) as ToolDefinition[])];
    if (runtime.mcp) {
      try {
        const mcpResult = await runtime.mcp.getToolDefinitions(context.mcpServers, cwd);
        tools.push(...mcpResult.tools);
        unavailableMcp = mcpResult.unavailable;
        for (const err of mcpResult.errors.slice(0, 3)) emit({ type: 'notice', message: err, level: 'warn' });
      } catch (error) {
        emit({ type: 'notice', message: `MCP: ${errorMessage(error)}`, level: 'warn' });
      }
    }
    return tools;
  };
  let extraTools = await discoverExtensionTools();

  const approvedTools = new Set<string>(Array.isArray(session.meta.approvedTools) ? (session.meta.approvedTools as string[]) : []);
  const adapterFactory = runtime.adapterFactory ?? createAdapter;
  const approveFn = input.approve ?? runtime.approve;
  const configuredMaxSteps = Math.max(1, Math.min(64, Math.trunc(input.maxSteps ?? config.agent.maxSteps ?? 24)));
  const maxSteps = activeGoal?.status === 'active' ? Math.max(configuredMaxSteps, 48) : configuredMaxSteps;
  let cumulativeUsage: Usage = session.meta.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let lastAssistant: ChatMessage | undefined;
  let errorText: string | undefined;
  let aborted = false;

  const subagents = new Map<string, { activity: SubagentActivity; report: Promise<SubagentActivity>; collected: boolean; message?: ChatMessage }>();
  const stopSubagents = new AbortController();
  const subagentSignal = input.signal
    ? AbortSignal.any([input.signal, stopSubagents.signal])
    : stopSubagents.signal;

  const startWorker = (worker: Session, resume = false): SubagentActivity => {
    subagentSignal.throwIfAborted();
    const checkpoint = worker.meta.worker!;
    let activity: SubagentActivity = { ...checkpoint.activity, status: 'running', resumable: false, report: undefined };
    const savedMode = getMode(context, worker.mode, 'agent');
    const forceReadOnly = checkpoint.forceReadOnly || mode.permission === 'readonly'
      || (resume && checkpoint.permission === 'readonly' && savedMode.permission !== 'readonly');
    const needsApproval = resume && savedMode.permission === 'full-auto'
      && (mode.permission === 'ask' || checkpoint.permission === 'ask');
    const childMode = forceReadOnly ? 'plan' : needsApproval ? (mode.permission === 'ask' ? mode.id : 'agent') : savedMode.id;
    const hasHistory = resume && (store.getSession(worker.id)?.messageCount ?? 0) > 0;
    const updateActivity = (next: SubagentActivity) => {
      activity = next;
      const job = subagents.get(activity.id);
      if (!job) return;
      job.activity = next;
      store.updateWorkerActivity(worker.id, next);
      if (!job.message?.toolResult) return;
      job.message.toolResult = { ...job.message.toolResult, subagent: next };
      store.updateSubagentActivity(job.message.id, next);
      emit({ type: 'subagent_status', messageId: job.message.id, subagent: next });
    };
    const recordStep = (step: SubagentStep) => {
      const steps = activity.steps ?? [];
      updateActivity({
        ...activity,
        steps: steps.some((item) => item.id === step.id)
          ? steps.map((item) => item.id === step.id ? step : item)
          : [...steps, step].slice(-30),
      });
    };
    const recordChild = (child: SubagentActivity) => {
      const children = activity.children ?? [];
      updateActivity({
        ...activity,
        children: children.some((item) => item.id === child.id)
          ? children.map((item) => item.id === child.id ? child : item)
          : [...children, child],
      });
    };
    const report = Promise.resolve().then(() => {
      if (!Object.hasOwn(config.profiles, worker.provider)) throw new Error(`Профиль субагента «${worker.provider}» больше не настроен.`);
      return runAgent({ ...runtime, marketplace, extensionRevision }, {
        sessionId: worker.id,
        subagent: { id: activity.id, title: activity.title },
        cwd: worker.cwd,
        prompt: hasHistory
          ? 'Продолжай исходную задачу по сохранённой истории. Проверь текущее состояние файлов и незавершённых действий перед повтором. Не повторяй уже выполненные операции.'
          : checkpoint.task,
        mode: childMode,
        forceReadOnly,
        resumeWorker: hasHistory,
        profileId: worker.provider,
        model: worker.model,
        signal: subagentSignal,
        emit: (event) => {
          switch (event.type) {
            case 'approval_required':
            case 'approval_resolved':
              emit(event);
              break;
            case 'tool_start':
            case 'tool_end': {
              const { id, name, arguments: args } = event.call;
              const target = [args.path, args.file, args.command, args.query, args.pattern, args.title]
                .find((value): value is string => typeof value === 'string' && value.length > 0);
              recordStep({
                id,
                kind: 'tool',
                name,
                target: target ? truncate(target, 240, '…') : undefined,
                status: event.type === 'tool_start' ? 'running' : event.result.ok ? 'done' : 'failed',
              });
              if (event.type === 'tool_end' && event.result.subagent) recordChild(event.result.subagent);
              break;
            }
            case 'message_end':
              if (event.message.toolCalls?.length && event.message.content.trim()) {
                recordStep({ id: event.messageId, kind: 'message', text: truncate(event.message.content, 1_200) });
              }
              break;
            case 'subagent_status':
              recordChild(event.subagent);
              break;
          }
        },
        approve: approveFn,
        depth: depth + 1,
        maxSteps: Math.min(maxSteps, Math.max(8, Math.ceil(maxSteps / 2))),
      });
    }).then<SubagentActivity, SubagentActivity>((result) => {
      const status = result.aborted ? 'cancelled' : result.outcome === 'completed' ? 'done' : 'failed';
      const content = result.aborted ? 'Субагент остановлен. Можно продолжить с сохранённого состояния.'
        : result.error || result.finalText.trim() || 'Субагент завершил работу без итогового текста.';
      return { ...activity, status, resumable: status !== 'done', report: truncate(content, 14_000) };
    }, (error) => ({
      ...activity,
      status: subagentSignal.aborted ? 'cancelled' : 'failed',
      resumable: true,
      report: errorMessage(error),
    })).then((completed) => {
      updateActivity(completed);
      return completed;
    });
    subagents.set(activity.id, { activity, report, collected: false, message: store.getSubagentMessage(sessionId, activity.id) });
    updateActivity(activity);
    return activity;
  };

  const spawnAgent = ({ task, role, mode: requestedChildMode, title, model: requestedModel, profile: requestedProfile }: Parameters<NonNullable<ToolContext['spawnAgent']>>[0], parentToolCallId?: string) => {
    subagentSignal.throwIfAborted();
    const forceReadOnly = role === 'explorer' || mode.permission === 'readonly';
    const childModeId = forceReadOnly ? 'plan' : requestedChildMode || mode.id;
    const childMode = getMode(context, childModeId, mode.id);
    // Keep an explicitly named model even if the gateway has no local catalogue entry.
    const knownProfiles = requestedModel
      ? Object.values(config.profiles).filter((candidate) => candidate.model === requestedModel || candidate.models?.includes(requestedModel))
      : [];
    if (requestedProfile && !Object.hasOwn(config.profiles, requestedProfile)) {
      throw new Error(`Профиль «${requestedProfile}» не настроен. Укажи ID из списка профилей.`);
    }
    const matchesParent = knownProfiles.some((candidate) => candidate.id === profile.id);
    if (!requestedProfile && !matchesParent && knownProfiles.length > 1) {
      throw new Error(`Модель «${requestedModel}» есть в нескольких профилях. Укажи profile: ${knownProfiles.map((candidate) => candidate.id).join(', ')}.`);
    }
    const childProfile = getActiveProfile(config, requestedProfile || (matchesParent ? profile.id : knownProfiles[0]?.id) || profile.id);
    const childModel = requestedModel || (requestedProfile ? childProfile.model : model);
    if (!childModel) throw new Error(`Для профиля «${childProfile.id}» не указана модель.`);

    const activity: SubagentActivity = {
      id: uid('agent_'),
      title: title?.trim() ? truncate(title.trim(), 100) : deriveTitle(task),
      profile: childProfile.id,
      model: childModel,
      status: 'running',
      task: truncate(task, 4_000),
    };
    const worker = store.createSession({
      id: activity.id, parentId: sessionId, title: activity.title, cwd,
      provider: childProfile.id, model: childModel, mode: childMode.id,
      meta: { worker: { activity, task, forceReadOnly, permission: childMode.permission, parentToolCallId } },
    });
    return startWorker(worker);
  };

  const waitForAgents: NonNullable<ToolContext['waitForAgents']> = async (agentIds) => {
    const jobs = agentIds
      ? [...new Set(agentIds)].map((id) => {
          const job = subagents.get(id);
          if (!job) throw new Error(`Субагент ${id} не запущен в текущем ходе.`);
          return job;
        })
      : [...subagents.values()].filter((job) => !job.collected);
    const reports = Promise.all(jobs.map((job) => job.report));
    const signal = input.inbox?.arrivalSignal;
    if (!jobs.length) return [];
    if (signal?.aborted) return jobs.map((job) => job.activity);
    let onArrival: (() => void) | undefined;
    try {
      const completed = signal ? await Promise.race([
        reports,
        new Promise<undefined>((resolve) => {
          onArrival = () => resolve(undefined);
          signal.addEventListener('abort', onArrival, { once: true });
        }),
      ]) : await reports;
      if (!completed) return jobs.map((job) => job.activity);
      for (const job of jobs) job.collected = true;
      return completed;
    } finally {
      if (onArrival) signal?.removeEventListener('abort', onArrival);
    }
  };

  const updateUsage = (stepUsage: Usage | undefined, req: { system: string; messages: ProviderMessage[] }, output: string) => {
    const actual: Usage = stepUsage && (stepUsage.inputTokens > 0 || stepUsage.outputTokens > 0)
      ? stepUsage
      : {
          inputTokens: estimateTokens(req.system) + req.messages.reduce((sum, m) => sum + estimateTokens(m.content + JSON.stringify(m.toolCalls ?? '')), 0),
          outputTokens: estimateTokens(output),
          totalTokens: 0,
        };
    if (!actual.totalTokens) actual.totalTokens = actual.inputTokens + actual.outputTokens;
    cumulativeUsage = addUsage(cumulativeUsage, actual);
    store.updateSession(sessionId, { meta: { usage: cumulativeUsage } }, false);
    emit({ type: 'usage', usage: cumulativeUsage });
  };

  const stepLimit = `Достигнут лимит шагов (${maxSteps}). Отправьте «продолжай», чтобы возобновить работу.`;
  const finish = async (interruption?: string): Promise<RunAgentResult> => {
    input.inbox?.close();
    // At cancellation, failure or the step limit, keep the turn open long enough
    // for child runs to stop and release their pending approvals.
    stopSubagents.abort();
    await Promise.all([...subagents.values()].map((job) => job.report));
    aborted ||= input.signal?.aborted === true;
    const outcome: RunOutcome = aborted ? 'aborted' : errorText ? 'failed' : interruption ? 'interrupted' : 'completed';
    const stopReason = aborted ? 'Выполнение прервано.' : errorText || interruption;
    let finalSession = store.getSession(sessionId) ?? session!;
    if (stopReason && finalSession.meta.goal?.status === 'active' && finalSession.meta.goal.updatedAt === runGoalUpdatedAt) {
      const goal: GoalInfo = { ...finalSession.meta.goal, status: 'paused', note: truncate(stopReason, 500), updatedAt: nowIso() };
      finalSession = store.updateSession(sessionId, { meta: { goal } }) ?? finalSession;
      emit({ type: 'goal', goal });
    }
    if (stopReason && (outcome === 'interrupted' || outcome === 'aborted')) {
      const message = store.addMessage(sessionId, {
        role: 'assistant',
        content: stopReason,
        meta: { runInterrupted: true, ...(aborted ? { aborted: true } : {}) },
      });
      newMessages.push(message);
      lastAssistant = message;
      finalSession = store.getSession(sessionId) ?? finalSession;
      emit({ type: 'message_end', messageId: message.id, message });
      emit({ type: 'notice', message: stopReason, level: aborted ? 'info' : 'warn' });
    }
    const finalText = lastAssistant?.content ?? '';
    void context.hookRunner?.('session.end', {
      sessionId,
      cwd,
      status: outcome === 'failed' ? 'error' : outcome === 'completed' ? 'done' : outcome,
      finalText,
      usage: cumulativeUsage,
    }).catch(() => undefined);
    emit({ type: 'done', sessionId, messageId: lastAssistant?.id, usage: cumulativeUsage, outcome });
    return {
      session: finalSession,
      finalText,
      finalMessage: lastAssistant,
      usage: cumulativeUsage,
      error: errorText,
      aborted,
      outcome,
      newMessages,
    };
  };

  try {
    if (requestedWorker) {
      const worker = startWorker(requestedWorker, true);
      const [result] = await waitForAgents([worker.id]);
      input.signal?.throwIfAborted();
      if (result?.status !== 'running') {
        const message = store.addMessage(sessionId, {
          role: 'assistant',
          content: `${worker.title}: ${result?.report || 'Субагент завершил работу.'}`,
        });
        newMessages.push(message);
        lastAssistant = message;
        emit({ type: 'message_end', messageId: message.id, message });
        if (!input.inbox?.pending) return finish(result?.status === 'done' ? undefined : 'Субагент прервался. Состояние сохранено для возобновления.');
      }
    } else if (continueTask) {
      for (const worker of store.listWorkerSessions(sessionId)) {
        if (worker.meta.worker?.activity.resumable) startWorker(worker, true);
      }
    }
    let compactionsThisRun = 0;
    let incompleteReplies = 0;
    let planUpdated = continueTask && !!store.getSession(sessionId)?.meta.plan?.some((item) => item.status !== 'done');
    let warnedAboutFastMode = false;
    let providerFailures = 0;
    let outputContinuations = 0;
    let continuationHint: string | undefined;
    for (let step = 0; step < maxSteps; step++) {
      if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (seenRevision !== extensionRevision.value) {
        seenRevision = extensionRevision.value;
        const installed = runtime.reloadConfig?.() ?? loadConfig();
        context = loadContext(cwd, { ...config, mcpServers: installed.mcpServers, plugins: installed.plugins });
        extraTools = await discoverExtensionTools();
        emit({ type: 'extensions_changed', cwd });
      }
      const stepModel = resolveMessageModel(profile, model, modelOverride);
      const forcedResearch = step === 0 && deepCheckTopic
        ? { id: uid('call_'), name: 'deep_check', arguments: { topic: deepCheckTopic } }
        : undefined;
      if (!forcedResearch) await deliverFollowUps();
      const callTools = getAvailableTools({
        cwd, config, store, context, sessionId, profile, mode, model: stepModel, depth,
        adapterFactory, extraTools, approvedTools,
      });
      const toolSpecs = callTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
      const currentSession = store.getSession(sessionId);
      const baseSystem = buildSystemPrompt({
        config, cwd, mode, model: stepModel, context, hookContext: contextHook, sessionId,
        goal: currentSession?.meta.goal,
        plan: currentSession?.meta.plan,
        toolNames: new Set(callTools.map((tool) => tool.name)), unavailableMcp, startedAt,
      });
      const budgetTokens = Math.min(1_000_000, Math.max(800, Math.trunc(config.agent.contextBudgetTokens || 64_000)));
      const thresholdTokens = Math.max(400, Math.floor(budgetTokens * Math.min(0.95, Math.max(0.3, config.agent.compactThreshold || 0.72))));
      let allStored = store.getMessages(sessionId);
      let currentMeta = store.getSession(sessionId)?.meta ?? session.meta;
      let rawMessages = buildProviderMessagesWithCompaction(allStored, currentMeta);
      let estimate = estimateContextTokens(baseSystem, toolSpecs, rawMessages);

      // Automatic context compaction: summarise older complete turns when approaching the budget.
      if (!forcedResearch && config.agent.autoCompact && estimate > thresholdTokens && compactionsThisRun < 3) {
        const keepBudgetTokens = Math.max(160, Math.floor(budgetTokens * 0.3));
        const previousCompaction = currentMeta.compaction;
        const previousCutoff = previousCompaction?.cutoffMessageId;
        const cutoffStoredIndex = previousCutoff ? allStored.findIndex((m) => m.id === previousCutoff) : -1;
        const freshStart = cutoffStoredIndex >= 0 ? cutoffStoredIndex : 0;
        const freshStored = allStored.slice(freshStart);
        let chosen: { boundary: number; keptStored: ChatMessage[]; keptProvider: ProviderMessage[] } | undefined;
        for (let boundary = 1; boundary < freshStored.length; boundary++) {
          const candidate = freshStored[boundary];
          if (candidate.role !== 'user' || candidate.meta?.toolMedia) continue;
          const keptStored = freshStored.slice(boundary);
          const keptProvider = buildProviderMessages(keptStored);
          if (!keptProvider.length || keptProvider[0].role !== 'user') continue;
          const keptTokens = keptProvider.reduce((sum, m) => sum + estimateProviderMessageTokens(m), 0);
          if (keptTokens <= keepBudgetTokens || boundary === freshStored.length - 1) {
            chosen = { boundary, keptStored, keptProvider };
            break;
          }
        }
        if (chosen) {
          const prefixStored = freshStored.slice(0, chosen.boundary);
          const prefixProvider = buildProviderMessages(prefixStored);
          const previousSummary = previousCompaction?.summary?.trim();
          const transcript = renderTranscriptForCompaction(prefixProvider, 34_000);
          if (transcript.trim()) {
            try {
              const summaryMessages: ProviderMessage[] = [{
                role: 'user',
                content: `${previousSummary ? `ПРЕДЫДУЩЕЕ РЕЗЮМЕ (объедини с новыми данными, не теряя факты):\n${previousSummary}\n\n` : ''}НОВЫЙ ФРАГМЕНТ ДИАЛОГА ДЛЯ СЖАТИЯ:\n${transcript}\n\nВерни только обновлённое резюме.`,
              }];
              const compactSystem = AUTO_COMPACT_SYSTEM_PROMPT;
              const compactMaxTokens = Math.min(2200, Math.max(600, Math.floor(budgetTokens * 0.25)));
              const summaryResult = await quickCompletion(
                { config, adapterFactory },
                {
                  profile,
                  model: stepModel,
                  system: compactSystem,
                  messages: summaryMessages,
                  maxTokens: compactMaxTokens,
                  temperature: 0.15,
                  signal: input.signal,
                  purpose: 'compact',
                },
              );
              const summaryText = summaryResult.text.trim();
              if (!summaryText) throw new Error('Модель вернула пустое резюме.');
              const cutoffMessageId = chosen.keptStored[0].id;
              const synthetic: ProviderMessage = {
                role: 'user',
                content: `[Автоматическое сжатие контекста] Краткое резюме предыдущей части сессии. Эти факты и договорённости извлечены из реальной истории; опирайся на них и не переспрашивай уже известное:\n\n${summaryText}`,
              };
              const afterHash = estimateContextTokens(baseSystem, toolSpecs, [synthetic, ...chosen.keptProvider]);
              const info: CompactionInfo = {
                summary: summaryText,
                cutoffMessageId,
                createdAt: nowIso(),
                summarizedMessages: (previousCompaction?.summarizedMessages ?? 0) + prefixStored.length,
                keptMessages: chosen.keptStored.length,
                tokensBefore: estimate,
                tokensAfter: afterHash,
                model: stepModel,
              };
              store.updateSession(sessionId, { meta: { compaction: info } }, false);
              updateUsage(summaryResult.usage, { system: compactSystem, messages: summaryMessages }, summaryText);
              emit({ type: 'compaction', info });
              emit({
                type: 'notice',
                message: `Контекст сжат автоматически: ${info.summarizedMessages} сообщ. → резюме, оценка ${info.tokensBefore.toLocaleString('ru-RU')} → ${info.tokensAfter.toLocaleString('ru-RU')} токенов.`,
                level: 'info',
              });
              compactionsThisRun++;
              currentMeta = store.getSession(sessionId)?.meta ?? currentMeta;
              allStored = store.getMessages(sessionId);
              rawMessages = buildProviderMessagesWithCompaction(allStored, currentMeta);
              estimate = estimateContextTokens(baseSystem, toolSpecs, rawMessages);
            } catch (error) {
              if (input.signal?.aborted) throw error;
              emit({ type: 'notice', message: `Автосжатие контекста не удалось: ${errorMessage(error)}. Продолжаю с усечением истории.`, level: 'warn' });
            }
          }
        }
      }
      const allProviderMessages = trimProviderMessages(rawMessages, Math.max(14_000, Math.floor(budgetTokens * 3.6)));
      if (continuationHint) allProviderMessages.push({ role: 'user', content: continuationHint });
      const fastTier = input.fastMode === undefined ? undefined : fastServiceTier(profile, stepModel);
      const warnFastMode = (usedStandard = false) => {
        if (warnedAboutFastMode) return;
        warnedAboutFastMode = true;
        const en = config.ui.locale === 'en';
        const message = usedStandard
          ? en ? 'The provider used the standard processing tier for this request.' : 'Провайдер обработал этот запрос в обычном режиме.'
          : en ? 'Fast mode is unavailable for the model handling this step.' : 'Быстрый режим недоступен для модели на этом шаге.';
        emit({ type: 'notice', level: 'warn', message });
      };
      if (input.fastMode && !fastTier) warnFastMode();
      const providerRequest = {
        profile,
        model: stepModel,
        system: baseSystem,
        messages: allProviderMessages,
        tools: toolSpecs,
        temperature: config.agent.temperature,
        maxTokens: config.agent.maxTokens,
        ...(fastTier ? { serviceTier: input.fastMode ? fastTier : 'default' as const } : {}),
        signal: input.signal,
        purpose: 'chat' as const,
      };
      let prepared;
      try {
        prepared = forcedResearch ? providerRequest : await prepareProviderRequest(providerRequest, config);
      } catch (error) {
        throw new Error(`Не удалось подготовить вложения для модели: ${errorMessage(error)}`);
      }
      const messageId = uid('msg_');
      emit({ type: 'message_start', messageId, role: 'assistant' });
      let text = '';
      let reasoning = '';
      const toolCalls: ToolCall[] = [];
      let stepUsage: Usage | undefined;
      let finishReason: string | undefined;
      let usedTier: string | null | undefined;
      const adapter = adapterFactory(profile);
      let streamError: unknown;
      try {
        if (forcedResearch) {
          toolCalls.push(forcedResearch);
          finishReason = 'tool_calls';
        } else for await (const delta of streamProvider(adapter, prepared, runtime.providerIdleTimeoutMs)) {
          if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          if (delta.type === 'text') {
            text += delta.delta;
            emit({ type: 'text_delta', messageId, delta: delta.delta });
          } else if (delta.type === 'reasoning') {
            reasoning += delta.delta;
            emit({ type: 'reasoning_delta', messageId, delta: delta.delta });
          } else if (delta.type === 'tool_call') {
            toolCalls.push(delta.call);
          } else if (delta.type === 'usage') {
            stepUsage = delta.usage;
          } else if (delta.type === 'service_tier') {
            usedTier = delta.tier;
          } else if (delta.type === 'done') {
            finishReason = delta.finishReason;
          }
        }
      } catch (error) {
        streamError = error;
      }
      if (input.fastMode && (usedTier === 'default' || usedTier === 'standard')) warnFastMode(true);

      if (input.signal?.aborted) {
        aborted = true;
        if (text.trim() || reasoning.trim()) {
          const partial = store.addMessage(sessionId, {
            id: messageId,
            role: 'assistant',
            content: text,
            reasoning: reasoning || undefined,
            meta: { model: stepModel, aborted: true },
          });
          newMessages.push(partial);
          emit({ type: 'message_end', messageId, message: partial });
        }
        if (!forcedResearch) updateUsage(stepUsage, providerRequest, text + reasoning);
        return finish();
      }
      const outputTruncated = finishReason === 'length' || finishReason === 'max_tokens';
      const outputRestricted = finishReason === 'content_filter' || finishReason === 'refusal';
      if (!streamError && ['error', 'abort', 'aborted'].includes(finishReason ?? '')) {
        streamError = incompleteProviderResponse(profile.name, 'Провайдер прервал генерацию на этом шаге.');
      }
      const missingToolCalls = !toolCalls.length && ['tool_calls', 'function_call', 'tool_use'].includes(finishReason ?? '');
      if (!streamError && (missingToolCalls || (!toolCalls.length && !text.trim() && !outputTruncated && !outputRestricted))) {
        streamError = incompleteProviderResponse(profile.name, missingToolCalls
          ? 'Модель не прислала объявленные вызовы инструментов.'
          : 'Модель завершила шаг без ответа.');
      }
      if (streamError) {
        const retryDelay = providerRetryDelay(streamError, providerFailures);
        if (retryDelay !== undefined) {
          providerFailures++;
          emit({ type: 'notice', message: `Временный сбой провайдера. Повторяю запрос (${providerFailures}/2).`, level: 'info' });
          await delay(retryDelay, undefined, { signal: input.signal });
          step--;
          continue;
        }
        throw streamError;
      }
      providerFailures = 0;
      continuationHint = undefined;

      const latestMeta = store.getSession(sessionId)?.meta ?? session.meta;
      const latestGoal = latestMeta.goal;
      const goalIsActive = latestGoal?.status === 'active';
      const goalWasStopped = latestGoal && !goalIsActive && latestGoal.updatedAt !== activeGoal?.updatedAt;
      const uncollectedSubagents = [...subagents.values()].some((job) => !job.collected);
      const pendingStep = planUpdated && !goalWasStopped
        ? latestMeta.plan?.find((item) => item.status === 'in_progress') ?? latestMeta.plan?.find((item) => item.status === 'pending')
        : undefined;
      const unfinished = goalIsActive || !!pendingStep;
      const continueOutput = outputTruncated && outputContinuations < 2 && step < maxSteps - 1;
      // Instructions received while the model was streaming take precedence over tools it has only proposed.
      if (outputRestricted || (!forcedResearch && input.inbox?.pending && step < maxSteps - 1)) toolCalls.length = 0;
      // The parent has no more tool work in this response. Collect unclaimed reports
      // before the final answer so they can be handled in an ordinary tool round.
      if (!toolCalls.length && (!unfinished || incompleteReplies >= 3) && !outputRestricted && !outputTruncated
        && step < maxSteps - 1 && uncollectedSubagents && !input.inbox?.pending) {
        toolCalls.push({ id: uid('call_'), name: 'wait_agent', arguments: {} });
      }

      // Plugins can rewrite a final answer (style, redaction, formatting) before it is persisted and emitted.
      if (!toolCalls.length && text.trim()) {
        const responseHooks = await runInterceptHooks(context, 'assistant.response', { sessionId, cwd, text, model: stepModel, step });
        for (const run of responseHooks) {
          if (typeof run.json?.text === 'string' && run.json.text.trim()) text = run.json.text;
          else if (!run.json && run.output.trim()) text = run.output;
        }
      }
      const assistantMessage = store.addMessage(sessionId, {
        id: messageId,
        role: 'assistant',
        content: text,
        reasoning: reasoning || undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        meta: { model: stepModel, ...(stepUsage ? { usage: stepUsage } : {}), ...(finishReason ? { finishReason } : {}) },
      });
      newMessages.push(assistantMessage);
      lastAssistant = assistantMessage;
      emit({ type: 'message_end', messageId, message: assistantMessage });
      if (!forcedResearch) updateUsage(stepUsage, providerRequest, text + reasoning + JSON.stringify(toolCalls));

      if (!toolCalls.length) {
        if (outputRestricted) return finish('Провайдер остановил ответ. Выполнение задачи приостановлено.');
        if (input.inbox?.pending && step < maxSteps - 1) continue;
        if (continueOutput) {
          outputContinuations++;
          continuationHint = 'Предыдущий ответ оборвался на лимите вывода. Продолжи текущую задачу с места обрыва. Для длинных правок используй несколько небольших полных вызовов инструментов.';
          continue;
        }
        if (outputTruncated) return finish('Ответ оборвался на лимите вывода. Отправьте «продолжай», чтобы возобновить работу.');
        if (unfinished && incompleteReplies < 3 && step < maxSteps - 1) {
          incompleteReplies++;
          continuationHint = goalIsActive
            ? `[Продолжение цели ${incompleteReplies}/3] Цель «${latestGoal.text}» ещё активна. Продолжи оставшиеся шаги. Подтверди достижение через update_goal(status:"done", note:"подтверждение"); если нужна помощь пользователя, укажи причину через update_goal(status:"blocked" или "paused").`
            : `[Продолжение плана ${incompleteReplies}/3] Остался шаг «${pendingStep?.title}». Продолжи с сохранённых результатов и обнови план. Если без пользователя продвинуться невозможно, объясни, что требуется.`;
          emit({ type: 'notice', message: goalIsActive ? 'Цель ещё активна — продолжаю работу.' : 'В плане остались шаги — продолжаю работу.', level: 'info' });
          continue;
        }
        if (unfinished) {
          return finish(step === maxSteps - 1
            ? stepLimit
            : 'Модель остановилась, пока в задаче оставалась работа. Отправьте «продолжай», чтобы возобновить её.');
        }
        if (uncollectedSubagents) return finish(stepLimit);
        return finish();
      }

      const toolCtx: ToolContext = {
        cwd,
        config,
        store,
        context,
        sessionId,
        profile,
        mode,
        model: forcedResearch ? model : stepModel,
        signal: input.signal,
        emit,
        attachments: latestAttachments,
        depth,
        adapterFactory,
        extraTools,
        approvedTools,
        spawnAgent,
        waitForAgents,
        marketplace,
        extensionsChanged: (restartServer) => {
          if (restartServer) runtime.mcp?.closeServer(restartServer, cwd);
          extensionRevision.value++;
        },
      };

      const runSingleTool = async (call: ToolCall): Promise<{ call: ToolCall; result: ToolResult; message: ChatMessage }> => {
        const tool = [...getAvailableTools(toolCtx)].find((t) => t.name === call.name);
        const callCtx: ToolContext = {
          ...toolCtx,
          spawnAgent: (spec) => spawnAgent(spec, call.id),
          progress: (message) => emit({ type: 'tool_progress', callId: call.id, message }),
          recordUsage: (usage) => updateUsage(usage, { system: '', messages: [] }, ''),
        };
        let result: ToolResult;
        // tool.before hooks may rewrite arguments ({"args":{…}}) or block the call ({"block":true,"reason":"…"}).
        let blockedReason: string | undefined;
        if (tool && !call.argumentError && !input.signal?.aborted) {
          const nextArgs: Record<string, unknown> = { ...(call.arguments ?? {}) };
          const beforeHooks = await runInterceptHooks(context, 'tool.before', { sessionId, cwd, tool: call.name, args: nextArgs, callId: call.id });
          for (const run of beforeHooks) {
            if (!run.json) continue;
            if (run.json.block === true || run.json.allow === false) {
              blockedReason = typeof run.json.reason === 'string' && run.json.reason.trim() ? run.json.reason : `заблокировано плагином ${run.pluginId}`;
            } else if (run.json.args && typeof run.json.args === 'object' && !Array.isArray(run.json.args)) {
              Object.assign(nextArgs, run.json.args as Record<string, unknown>);
            }
          }
          call.arguments = nextArgs;
        }
        const needs = !!tool && !call.argumentError && !blockedReason && requiresApproval(tool, toolCtx) && !approvedTools.has(tool.name);
        emit({ type: 'tool_start', call, approvalRequired: needs });
        if (input.signal?.aborted) {
          result = fail('Выполнение отменено до запуска инструмента.', { summary: 'Отменено' });
        } else if (call.argumentError) {
          result = fail('Аргументы инструмента содержали неполный или некорректный JSON. Действие не выполнялось. Повтори корректный вызов с полным JSON-объектом. Длинное содержимое раздели на небольшие изменения.', {
            summary: 'Некорректные или обрезанные аргументы',
          });
        } else if (!tool) {
          result = fail(
            `Инструмент «${call.name}» недоступен в режиме «${mode.name}». Доступны: ${getAvailableTools(toolCtx).map((t) => t.name).join(', ')}.`,
            { summary: `Инструмент недоступен: ${call.name}` },
          );
        } else if (blockedReason) {
          result = fail(`Вызов инструмента заблокирован плагином: ${blockedReason}`, { summary: 'Заблокировано плагином' });
        } else {
          if (needs) {
            const described = describeApproval(tool, call, cwd, mode);
            const request: ApprovalRequest = {
              id: uid('apr_'),
              sessionId,
              tool: call.name,
              title: described.title,
              detail: described.detail,
              risk: described.risk,
              cwd,
              createdAt: nowIso(),
              subagent: input.subagent,
            };
            emit({ type: 'approval_required', request });
            let decision: ApprovalDecision = { approved: false };
            try {
              decision = await requestApproval(approveFn, request, input.signal);
            } catch {
              decision = { approved: false };
            }
            emit({ type: 'approval_resolved', requestId: request.id, approved: decision.approved, remember: decision.remember });
            if (input.signal?.aborted) {
              result = fail('Выполнение отменено пользователем.', { summary: 'Отменено' });
            } else if (!decision.approved) {
              result = fail('Пользователь отклонил выполнение этого действия. Не повторяй его без необходимости; продолжи решение другим способом или уточни, что изменить.', {
                summary: 'Отклонено пользователем',
              });
            } else {
              if (decision.remember) {
                approvedTools.add(call.name);
                store.updateSession(sessionId, { meta: { approvedTools: [...approvedTools] } }, false);
              }
              result = await executeTool(call.name, call.arguments ?? {}, callCtx);
            }
          } else {
            result = await executeTool(call.name, call.arguments ?? {}, callCtx);
          }
        }
        // tool.after hooks may rewrite the output ({"output":"…"}) or append to it ({"append":"…"}).
        if (tool && !blockedReason && !call.argumentError && !input.signal?.aborted) {
          const afterHooks = await runInterceptHooks(context, 'tool.after', {
            sessionId, cwd, tool: call.name, args: call.arguments ?? {}, callId: call.id, ok: result.ok, output: result.output, summary: result.summary,
          });
          for (const run of afterHooks) {
            if (typeof run.json?.output === 'string') result = { ...result, output: run.json.output };
            else if (typeof run.json?.append === 'string') result = { ...result, output: `${result.output}${result.output ? '\n' : ''}${run.json.append}` };
          }
        }
        const subagentJob = result.subagent ? subagents.get(result.subagent.id) : undefined;
        if (subagentJob) result = { ...result, subagent: subagentJob.activity };
        const toolMessage = store.addMessage(sessionId, {
          role: 'tool',
          content: result.output,
          toolCallId: call.id,
          toolName: call.name,
          toolResult: result,
          meta: { durationMs: result.durationMs },
        });
        if (subagentJob) subagentJob.message = toolMessage;
        newMessages.push(toolMessage);
        emit({ type: 'tool_end', call, result, message: toolMessage });
        if (result.media?.length && input.signal?.aborted !== true) {
          const hint = buildMediaHint(call, result);
          const mediaMessage = store.addMessage(sessionId, {
            role: 'user',
            content: hint,
            parts: result.media,
            meta: { toolMedia: true, toolCallId: call.id, toolName: call.name },
          });
          newMessages.push(mediaMessage);
          if (result.media.some((p) => p.type === 'audio') && profile.audioModel) modelOverride = profile.audioModel;
          else if (result.media.some((p) => p.type === 'image') && profile.visionModel) modelOverride = profile.visionModel;
        }
        return { call, result, message: toolMessage };
      };

      const results: Awaited<ReturnType<typeof runSingleTool>>[] = [];
      if ((runtime.parallelTools ?? true) && toolCalls.length > 1) {
        const batch = await Promise.allSettled(toolCalls.map((call) => runSingleTool(call)));
        for (const result of batch) {
          if (result.status === 'rejected') throw result.reason;
          results.push(result.value);
        }
      } else {
        for (const call of toolCalls) results.push(await runSingleTool(call));
      }
      planUpdated ||= results.some(({ call, result }) => call.name === 'update_plan' && result.ok);
      const afterTools = store.getSession(sessionId)?.meta;
      if (results.some(({ call, result }) => call.name === 'update_goal' && result.ok)) {
        runGoalUpdatedAt = afterTools?.goal?.updatedAt;
      }
      if (results.some(({ call, result }) => result.ok && call.name !== 'update_plan' && call.name !== 'update_goal')
        || (afterTools?.plan?.filter((item) => item.status === 'done').length ?? 0)
          > (latestMeta.plan?.filter((item) => item.status === 'done').length ?? 0)) {
        incompleteReplies = 0;
      }
      if (input.signal?.aborted) {
        aborted = true;
        return finish();
      }
      if (forcedResearch) {
        const result = results[0]?.result;
        if (!result?.ok) errorText = result?.output || 'DeepCheck не завершился.';
        const message = store.addMessage(sessionId, {
          role: 'assistant',
          content: result?.deepCheck ? result.summary ?? 'Отчёт DeepCheck готов.' : result?.output || errorText || '',
          meta: { ...(errorText ? { error: true } : {}) },
        });
        newMessages.push(message);
        lastAssistant = message;
        emit({ type: 'message_end', messageId: message.id, message });
        if (!errorText && input.inbox?.pending && step < maxSteps - 1) continue;
        return finish();
      }
    }
    return finish(stepLimit);
  } catch (error) {
    if (input.signal?.aborted) {
      aborted = true;
      return finish();
    }
    const message = errorMessage(error);
    errorText = message;
    const errorMessageRecord = store.addMessage(sessionId, {
      role: 'assistant',
      content: `⚠️ ${message}`,
      meta: { error: true, model: modelOverride || model },
    });
    newMessages.push(errorMessageRecord);
    lastAssistant = errorMessageRecord;
    store.updateSession(sessionId, { meta: { lastError: message } }, false);
    emit({ type: 'message_start', messageId: errorMessageRecord.id, role: 'assistant' });
    emit({ type: 'text_delta', messageId: errorMessageRecord.id, delta: errorMessageRecord.content });
    emit({ type: 'message_end', messageId: errorMessageRecord.id, message: errorMessageRecord });
    emit({ type: 'error', message, sessionId });
    return finish();
  }
}

/** Convenience helper used by media modules that just need a text completion. */
export async function quickCompletion(
  runtime: Pick<AgentRuntime, 'config' | 'adapterFactory'>,
  params: {
    profile: ProviderProfile;
    model?: string;
    system: string;
    messages: ProviderMessage[];
    tools?: ToolDefinition[];
    maxTokens?: number;
    temperature?: number | null;
    signal?: AbortSignal;
    purpose?: 'chat' | 'vision' | 'audio' | 'title' | 'compact';
  },
): Promise<{ text: string; reasoning: string; toolCalls: ToolCall[]; usage?: Usage }> {
  const adapter = (runtime.adapterFactory ?? createAdapter)(params.profile);
  const request = await prepareProviderRequest(
    {
      profile: params.profile,
      model: params.model || params.profile.model,
      system: params.system,
      messages: params.messages,
      tools: (params.tools ?? []).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
      maxTokens: params.maxTokens ?? 2048,
      temperature: params.temperature ?? null,
      signal: params.signal,
      purpose: params.purpose ?? 'chat',
    },
    runtime.config,
  );
  const collected = await collectCompletion(adapter, request);
  // Reasoning models sometimes spend the whole compact/summary budget on hidden reasoning and
  // return an empty final answer. Retry once with reasoning disabled and a larger budget instead
  // of failing automatic context compaction.
  if (params.purpose === 'compact' && !collected.text.trim() && collected.reasoning.trim() && !params.signal?.aborted) {
    try {
      const retryProfile: ProviderProfile = { ...params.profile, reasoningEffort: '' };
      const retryAdapter = (runtime.adapterFactory ?? createAdapter)(retryProfile);
      const retryRequest = await prepareProviderRequest({
        ...request,
        profile: retryProfile,
        maxTokens: Math.min(16_000, Math.max(4096, (request.maxTokens ?? 2048) * 2)),
        system: `${params.system}\n\nВАЖНО: не трать ответ на рассуждения — сразу верни готовое финальное резюме.`,
      }, runtime.config);
      const retry = await collectCompletion(retryAdapter, retryRequest);
      if (retry.text.trim()) {
        return { text: retry.text, reasoning: retry.reasoning, toolCalls: retry.toolCalls, usage: addUsage(collected.usage, retry.usage) };
      }
    } catch {
      // keep the original (empty) result; the caller may fall back to truncated history
    }
  }
  return { text: collected.text, reasoning: collected.reasoning, toolCalls: collected.toolCalls, usage: collected.usage };
}

export { providerReadiness, toolByName };
