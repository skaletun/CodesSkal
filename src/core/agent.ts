import os from 'node:os';
import path from 'node:path';
import type {
  AgentEvent,
  AppConfig,
  ApprovalDecision,
  ApprovalRequest,
  Attachment,
  AudioPart,
  ChatMessage,
  ContentPart,
  ImagePart,
  ModeDefinition,
  ProviderAdapter,
  ProviderMessage,
  ProviderProfile,
  Session,
  ToolCall,
  ToolResult,
  Usage,
} from './types.js';
import type { CodesSkalStore } from './store.js';
import { getActiveProfile, providerReadiness } from './config.js';
import { loadContext, getMode, expandSlashCommand } from './context.js';
import type { LoadedContext } from './types.js';
import type { McpManager } from './mcp.js';
import { addUsage, collectCompletion, createAdapter, prepareProviderRequest } from './providers/index.js';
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
  isAbortError,
  nowIso,
  toPosix,
  truncate,
  uid,
} from './util.js';

export interface AgentRuntime {
  store: CodesSkalStore;
  config: AppConfig;
  mcp?: McpManager;
  adapterFactory?: (profile: ProviderProfile) => ProviderAdapter;
  approve?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  /** Server enables this to execute multiple tool calls from one assistant turn concurrently. */
  parallelTools?: boolean;
}

export interface RunAgentInput {
  sessionId?: string;
  prompt: string;
  attachments?: Attachment[];
  cwd?: string;
  mode?: string;
  profileId?: string;
  model?: string;
  signal?: AbortSignal;
  emit?: (event: AgentEvent) => void;
  approve?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  /** 0 = top-level; subagents increment this. */
  depth?: number;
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
}): string {
  const { config, cwd, mode, model, context } = params;
  const lines: string[] = [];
  lines.push('# CodesSkal — локальный агент для разработки');
  lines.push('Ты — CodesSkal, автономный инженер-агент, который работает прямо в рабочей папке пользователя и имеет реальные инструменты для чтения и изменения файлов, запуска команд, работы с Git, медиа и субагентами.');
  lines.push('');
  lines.push('## Среда');
  lines.push(`- Рабочая папка (корень инструментов): ${cwd}`);
  lines.push(`- Операционная система: ${os.type()} ${os.release()} (${process.platform}/${process.arch}); оболочка команд: ${process.platform === 'win32' ? 'cmd.exe (Windows)' : '/bin/sh'}`);
  lines.push(`- Дата и время: ${new Date().toISOString()}`);
  lines.push(`- Модель: ${model}`);
  lines.push('');
  lines.push(`## Активный режим: ${mode.name}`);
  lines.push(mode.systemPrompt);
  lines.push('');
  lines.push('## Как работать с инструментами');
  lines.push('- Вызывай инструменты через tool calling. Все пути указывай относительно рабочей папки, если не сказано иное.');
  lines.push('- Сначала изучай факты (read_file, grep, list_files, git), затем меняй код. Не выдумывай содержимое файлов, результаты команд или факты о проекте.');
  lines.push('- Предпочитай точечные правки edit_file; write_file используй для новых файлов или полной перезаписи. После изменений по возможности запускай релевантные проверки (тесты, сборка, линтер) и исправляй ошибки.');
  lines.push('- Если инструмент вернул ошибку или пользователь отклонил действие — сделай вывод и попробуй другой корректный путь, не повторяй вслепую.');
  lines.push('- Для нетривиальных задач из 3+ шагов веди план через update_plan. Не создавай план для простого вопроса.');
  lines.push('- Медиа: view_image прикрепляет пиксели изображения к следующему сообщению; watch_video извлекает реальные кадры видео и прикрепляет их; listen_audio декодирует и анализирует звук (громкость, темп, тональность, спектр), а при наличии аудиомодели прикрепляет само аудио. Когда к результату инструмента приложены изображения/аудио, они придут следующим сообщением с пометкой «Медиа из результата инструмента» — обязательно рассмотри/прослушай их и не утверждай, что не видишь вложений.');
  lines.push('- Субагенты: для независимых исследований или параллельной работы вызывай spawn_agent (можно несколько вызовов за один ход). Субагент имеет свой контекст и сессию; дай ему самодостаточное задание и ожидаемый формат отчёта.');
  if (context.mcpServers && Object.keys(context.mcpServers).length) {
    lines.push('- MCP-инструменты имеют имена вида mcp__<сервер>__<инструмент> и работают как обычные инструменты.');
  }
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

/** Build compact provider messages from stored session messages. */
export function buildProviderMessages(stored: ChatMessage[]): ProviderMessage[] {
  const out: ProviderMessage[] = [];
  for (const m of stored) {
    if (m.meta?.error) continue;
    if (m.role === 'user') {
      const text = typeof m.meta?.expandedText === 'string' ? m.meta.expandedText : m.content;
      const parts = m.parts?.filter((p): p is Exclude<ContentPart, { type: 'text' }> => p.type !== 'text');
      out.push({ role: 'user', content: text, parts: parts?.length ? parts : undefined });
    } else if (m.role === 'assistant') {
      if (!m.content && !m.toolCalls?.length) continue;
      out.push({ role: 'assistant', content: m.content, toolCalls: m.toolCalls?.length ? m.toolCalls : undefined });
    } else if (m.role === 'tool') {
      if (!m.toolCallId) continue;
      out.push({ role: 'tool', content: m.content || m.toolResult?.output || '', toolCallId: m.toolCallId, toolName: m.toolName });
    }
  }
  return out;
}

function messageChars(m: ProviderMessage): number {
  let chars = m.content.length + (m.toolCalls?.length ? JSON.stringify(m.toolCalls).length : 0) + 30;
  for (const p of m.parts ?? []) {
    if (p.type === 'image') chars += 3500; // rough token-equivalent expressed in chars
    else if (p.type === 'audio') chars += 5000;
    else chars += p.text.length;
  }
  return chars;
}

/** Drop the oldest complete turns so the request stays under the character budget. */
export function trimProviderMessages(messages: ProviderMessage[], budgetChars = 360_000): ProviderMessage[] {
  let total = messages.reduce((sum, m) => sum + messageChars(m), 0);
  if (total <= budgetChars) return messages;
  let start = 0;
  // Find the smallest index that is a user message and whose suffix fits.
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role !== 'user') continue;
    total = 0;
    for (let j = i; j < messages.length; j++) total += messageChars(messages[j]);
    if (total <= budgetChars) {
      start = i;
      break;
    }
    start = i;
  }
  let sliced = messages.slice(start);
  while (sliced.length && sliced[0].role === 'tool') sliced = sliced.slice(1);
  return sliced;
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
      notes.push(`К сообщению прикреплён файл: ${relPath}. При необходимости прочитай его через read_file.`);
    }
  }
  return { parts, notes, modelOverride };
}

export async function runAgent(runtime: AgentRuntime, input: RunAgentInput): Promise<RunAgentResult> {
  const { store, config } = runtime;
  const emit = input.emit ?? (() => {});
  const depth = input.depth ?? 0;
  const newMessages: ChatMessage[] = [];
  const initialPrompt = (input.prompt ?? '').trim();
  if (!initialPrompt && !input.attachments?.length) {
    throw new Error('Пустой запрос: напишите сообщение или прикрепите файл.');
  }
  const isNewSession = !input.sessionId;
  let session = input.sessionId ? store.getSession(input.sessionId) : undefined;
  if (input.sessionId && !session) throw new Error(`Сессия ${input.sessionId} не найдена.`);
  if (session?.parentId && depth === 0) {
    // Resuming a subagent session directly is allowed; treat it as a regular session for this run.
  }
  const cwd = path.resolve(session?.cwd || input.cwd || process.cwd());
  const providerId = input.profileId || session?.provider || config.provider;
  const profile = getActiveProfile(config, providerId);
  const model = input.model || (session && session.provider === profile.id ? session.model : '') || profile.model;
  const context = loadContext(cwd, config);
  const requestedMode = input.mode || session?.mode || config.agent.defaultMode || 'agent';
  const mode = getMode(context, requestedMode, config.agent.defaultMode || 'agent');
  const userPartsText = input.prompt || '';
  const expanded = expandSlashCommand(context, userPartsText);
  const userTurn = await buildUserTurn(userPartsText, input.attachments, cwd, profile);
  let modelOverride = userTurn.modelOverride;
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

  if (!session) {
    session = store.createSession({
      title: input.sessionTitle?.trim() || deriveTitle(userPartsText || input.attachments?.[0]?.name || 'Новая сессия'),
      cwd,
      provider: profile.id,
      model,
      mode: mode.id,
    });
    emit({ type: 'session_created', session });
  } else {
    const titlePatch =
      (session.title === 'Новая сессия' || !session.title) && !session.parentId
        ? { title: deriveTitle(userPartsText || input.attachments?.[0]?.name || 'Новая сессия') }
        : {};
    const updated = store.updateSession(session.id, { ...titlePatch, provider: profile.id, model, mode: mode.id });
    if (updated) {
      session = updated;
      if ('title' in titlePatch) emit({ type: 'title', title: updated.title });
    }
  }
  if (!session) throw new Error('Не удалось создать сессию.');
  const sessionId = session.id;
  emit({ type: 'run_start', sessionId });

  // Persist user message. Slash-command expansions and attachment hints live in meta and are only sent to the model.
  const providerNotes = [...userTurn.notes];
  if (expanded.command) {
    // keep providerText as expanded body; metadata keeps raw command for display.
  }
  let expandedText = expanded.text;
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

  // MCP tools for this workspace.
  let extraTools: ToolDefinition[] = [];
  if (runtime.mcp) {
    try {
      const mcpResult = await runtime.mcp.getToolDefinitions(context.mcpServers);
      extraTools = mcpResult.tools;
      for (const err of mcpResult.errors.slice(0, 3)) emit({ type: 'notice', message: err, level: 'warn' });
    } catch (error) {
      emit({ type: 'notice', message: `MCP: ${errorMessage(error)}`, level: 'warn' });
    }
  }

  const approvedTools = new Set<string>(Array.isArray(session.meta.approvedTools) ? (session.meta.approvedTools as string[]) : []);
  const adapterFactory = runtime.adapterFactory ?? createAdapter;
  const approveFn = input.approve ?? runtime.approve;
  const baseSystem = buildSystemPrompt({ config, cwd, mode, model, context, hookContext: contextHook, sessionId });
  const maxSteps = Math.max(1, Math.min(64, Math.trunc(input.maxSteps ?? config.agent.maxSteps ?? 24)));
  let cumulativeUsage: Usage = session.meta.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let lastAssistant: ChatMessage | undefined;
  let errorText: string | undefined;
  let aborted = false;
  const startedAt = Date.now();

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

  const finish = (extra: Partial<RunAgentResult> = {}): RunAgentResult => {
    const finalSession = store.getSession(sessionId) ?? session!;
    emit({ type: 'done', sessionId, messageId: lastAssistant?.id, usage: cumulativeUsage });
    return {
      session: finalSession,
      finalText: extra.finalText ?? lastAssistant?.content ?? '',
      finalMessage: lastAssistant,
      usage: cumulativeUsage,
      error: errorText,
      aborted,
      newMessages,
      ...extra,
    };
  };

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const allStored = store.getMessages(sessionId);
      const rawMessages = buildProviderMessages(allStored);
      const allProviderMessages = trimProviderMessages(rawMessages, 360_000);
      const stepModel = resolveMessageModel(profile, model, modelOverride);
      const callTools = getAvailableTools({
        cwd, config, store, context, sessionId, profile, mode, model: stepModel, depth,
        adapterFactory, extraTools, approvedTools,
      });
      const providerRequest = {
        profile,
        model: stepModel,
        system: baseSystem,
        messages: allProviderMessages,
        tools: callTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
        temperature: config.agent.temperature,
        maxTokens: config.agent.maxTokens,
        signal: input.signal,
        purpose: 'chat' as const,
      };
      let prepared;
      try {
        prepared = await prepareProviderRequest(providerRequest, config);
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
      const adapter = adapterFactory(profile);
      let streamError: unknown;
      try {
        for await (const delta of adapter.stream(prepared)) {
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
          } else if (delta.type === 'done') {
            finishReason = delta.finishReason;
          }
        }
      } catch (error) {
        streamError = error;
      }

      if (streamError && (isAbortError(streamError) || input.signal?.aborted)) {
        aborted = true;
        const partial = store.addMessage(sessionId, {
          id: messageId,
          role: 'assistant',
          content: text || 'Остановлено по запросу пользователя.',
          reasoning: reasoning || undefined,
          meta: { model: stepModel, aborted: true },
        });
        newMessages.push(partial);
        lastAssistant = partial;
        emit({ type: 'message_end', messageId, message: partial });
        updateUsage(stepUsage, providerRequest, text + reasoning);
        emit({ type: 'notice', message: 'Генерация остановлена пользователем.', level: 'info' });
        return finish({ finalText: partial.content });
      }
      if (streamError) {
        throw streamError;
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
      updateUsage(stepUsage, providerRequest, text + reasoning + JSON.stringify(toolCalls));

      if (!toolCalls.length) {
        return finish({ finalText: text });
      }

      const toolCtx: ToolContext = {
        cwd,
        config,
        store,
        context,
        sessionId,
        profile,
        mode,
        model: stepModel,
        signal: input.signal,
        emit,
        depth,
        adapterFactory,
        extraTools,
        approvedTools,
      };

      const spawnAgent = async (spawnInput: { task: string; role?: string; mode?: string; title?: string; model?: string }): Promise<{ sessionId: string; content: string }> => {
        let childModeId = spawnInput.mode;
        if (spawnInput.role === 'explorer' || mode.permission === 'readonly') {
          childModeId = context.modes.find((m) => m.id === 'plan') ? 'plan' : mode.id;
        } else if (!childModeId) {
          childModeId = mode.id;
        }
        const childMode = getMode(context, childModeId, mode.id);
        const child = store.createSession({
          title: spawnInput.title?.trim() || `Субагент: ${deriveTitle(spawnInput.task)}`,
          cwd,
          provider: profile.id,
          model,
          mode: childMode.id,
          parentId: sessionId,
          meta: { agentName: spawnInput.role || 'subagent' },
        });
        emit({ type: 'session_created', session: child });
        const forwarded = (event: AgentEvent) => {
          if (event.type === 'approval_required' || event.type === 'approval_resolved' || event.type === 'session_created') {
            emit(event);
          }
        };
        const childResult = await runAgent(runtime, {
          sessionId: child.id,
          prompt: spawnInput.task,
          mode: childMode.id,
          profileId: profile.id,
          model: spawnInput.model || model,
          signal: input.signal,
          emit: forwarded,
          approve: approveFn,
          depth: depth + 1,
          maxSteps: Math.min(maxSteps, Math.max(8, Math.ceil(maxSteps / 2))),
        });
        if (childResult.error) {
          return { sessionId: child.id, content: `Субагент завершился с ошибкой: ${childResult.error}` };
        }
        return {
          sessionId: child.id,
          content: truncate(
            childResult.finalText?.trim() || (childResult.aborted ? 'Субагент остановлен пользователем.' : 'Субагент завершил работу без итогового текста.'),
            14_000,
          ),
        };
      };
      toolCtx.spawnAgent = spawnAgent;

      const runSingleTool = async (call: ToolCall): Promise<{ call: ToolCall; result: ToolResult; message: ChatMessage }> => {
        const tool = [...getAvailableTools(toolCtx)].find((t) => t.name === call.name);
        let result: ToolResult;
        const needs = !!tool && requiresApproval(tool, toolCtx) && !approvedTools.has(tool.name);
        emit({ type: 'tool_start', call, approvalRequired: needs });
        if (!tool) {
          result = fail(
            `Инструмент «${call.name}» недоступен в режиме «${mode.name}». Доступны: ${getAvailableTools(toolCtx).map((t) => t.name).join(', ')}.`,
            { summary: `Инструмент недоступен: ${call.name}` },
          );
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
            };
            emit({ type: 'approval_required', request });
            let decision: ApprovalDecision = { approved: false };
            try {
              decision = approveFn ? await approveFn(request) : { approved: false };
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
              result = await executeTool(call.name, call.arguments ?? {}, toolCtx);
            }
          } else {
            result = await executeTool(call.name, call.arguments ?? {}, toolCtx);
          }
        }
        const toolMessage = store.addMessage(sessionId, {
          role: 'tool',
          content: result.output,
          toolCallId: call.id,
          toolName: call.name,
          toolResult: result,
          meta: { durationMs: result.durationMs },
        });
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

      if ((runtime.parallelTools ?? true) && toolCalls.length > 1) {
        await Promise.all(toolCalls.map((call) => runSingleTool(call)));
      } else {
        for (const call of toolCalls) await runSingleTool(call);
      }
      if (input.signal?.aborted) {
        aborted = true;
        const stopMessage = store.addMessage(sessionId, {
          role: 'assistant',
          content: 'Остановлено по запросу пользователя.',
          meta: { aborted: true, model: stepModel },
        });
        newMessages.push(stopMessage);
        lastAssistant = stopMessage;
        emit({ type: 'message_end', messageId: stopMessage.id, message: stopMessage });
        emit({ type: 'notice', message: 'Генерация остановлена пользователем.', level: 'info' });
        return finish({ finalText: stopMessage.content });
      }

      if (step === maxSteps - 1) {
        emit({ type: 'notice', message: `Достигнут лимит шагов (${maxSteps}). Отправьте «продолжай», чтобы агент завершил работу.`, level: 'warn' });
        return finish({ finalText: lastAssistant?.content ?? '' });
      }
    }
    return finish();
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) {
      aborted = true;
      emit({ type: 'notice', message: 'Генерация остановлена пользователем.', level: 'info' });
      return finish({ finalText: lastAssistant?.content ?? '' });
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
    return finish({ finalText: errorMessageRecord.content, error: message });
  } finally {
    void startedAt;
  }
}

/** Convenience helper used by media/SkalDeep modules that just need a text completion. */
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
    purpose?: 'chat' | 'vision' | 'audio' | 'computer' | 'title' | 'compact';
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
  return { text: collected.text, reasoning: collected.reasoning, toolCalls: collected.toolCalls, usage: collected.usage };
}

export { providerReadiness, toolByName };
