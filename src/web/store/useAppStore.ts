import { create } from 'zustand';
import type {
  AgentEvent,
  AppConfig,
  ApprovalRequest,
  Attachment,
  ChatMessage,
  GitStatus,
  GoalInfo,
  GoalStatus,
  PlanItem,
  ReasoningEffort,
  RunOutcome,
  Session,
  ToolCall,
  ToolResult,
  Usage,
} from '../../core/types';
import { fastServiceTier } from '../../core/providers/speed';
import {
  api,
  ApiError,
  deleteJson,
  getJson,
  mediaUrl,
  patchJson,
  postJson,
  putJson,
  streamChat,
  type Capabilities,
  type ConfigResponse,
  type ContextResponse,
  type SessionDetail,
  type UpdateChannel,
  type UpdateCheckResult,
  type WorkspacesResponse,
} from '../lib/api';
import { addUsage } from '../lib/usage';
import { notifySystem } from '../lib/notifications';
import { restoreDesktopUpdatePreferences } from '../lib/desktopUpdateStorage';

export type ThemeName = 'obsidian' | 'paper' | 'midnight';
export type AccentName = 'lime' | 'amber' | 'coral' | 'cobalt' | 'mint' | 'rose';
export type DensityName = 'compact' | 'cozy' | 'spacious';
export type RightTab = 'overview' | 'files' | 'git' | 'console';

export interface UiPrefs {
  theme: ThemeName;
  accent: AccentName;
  density: DensityName;
  fontScale: number;
  interfaceFont: 'manrope' | 'system';
  codeFont: 'jetbrains' | 'mono';
  motion: boolean;
  wordmarkSerif: boolean;
  showReasoning: boolean;
  reasoningOpen: boolean;
  showTimestamps: boolean;
  showUsage: boolean;
  showToolArgs: boolean;
  codeWrap: boolean;
  grain: boolean;
  sendOnEnter: boolean;
  autoScroll: boolean;
  sidebarOpen: boolean;
  rightPanelOpen: boolean;
}

export const DEFAULT_PREFS: UiPrefs = {
  theme: 'paper',
  accent: 'cobalt',
  density: 'cozy',
  fontScale: 1,
  interfaceFont: 'manrope',
  codeFont: 'jetbrains',
  motion: true,
  wordmarkSerif: true,
  showReasoning: true,
  reasoningOpen: false,
  showTimestamps: false,
  showUsage: true,
  showToolArgs: false,
  codeWrap: false,
  grain: false,
  sendOnEnter: true,
  autoScroll: true,
  sidebarOpen: true,
  rightPanelOpen: false,
};

const PREFS_KEY = 'codeskal.prefs.v2';

function loadPrefs(): UiPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<UiPrefs>;
    return { ...DEFAULT_PREFS, ...parsed };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export type ToastKind = 'info' | 'success' | 'warn' | 'error';

export interface Toast {
  id: string;
  kind: ToastKind;
  message: string;
}

export interface ToolCallState {
  call: ToolCall;
  status: 'running' | 'done' | 'rejected';
  approvalRequired?: boolean;
  progress?: string;
  result?: ToolResult;
}

export interface QueuedMessage {
  id: string;
  text: string;
  attachments: Attachment[];
  createdAt: string;
  sessionId?: string;
  fastMode?: boolean;
  steering?: boolean;
}

interface AppState {
  hydrated: boolean;
  bootError?: string;
  config: AppConfig | null;
  fastModeSaving: boolean;
  setFastMode(enabled: boolean): Promise<void>;
  capabilities: Capabilities | null;
  context: ContextResponse | null;
  workspaces: WorkspacesResponse | null;
  prefs: UiPrefs;
  sessions: Session[];
  sessionsLoading: boolean;
  activeSessionId?: string;
  pendingSessionRoute?: string;
  liveSessions: Record<string, 'running' | 'approval'>;
  session?: Session;
  messages: ChatMessage[];
  queuedMessages: QueuedMessage[];
  streaming: boolean;
  streamMessageId?: string;
  streamText: string;
  streamReasoning: string;
  runIssue?: { sessionId?: string; text: string };
  activeToolCalls: Record<string, ToolCallState>;
  pendingApprovals: ApprovalRequest[];
  approvalBusyId?: string;
  plan: PlanItem[];
  liveUsage?: Usage;
  selectedMode: string;
  selectedProfile: string;
  selectedModel: string;
  gitStatus?: GitStatus;
  gitLoading: boolean;
  toasts: Toast[];
  commandPaletteOpen: boolean;
  rightTab: RightTab;
  updateStatus: { loading: boolean; result?: UpdateCheckResult; error?: string };
  desktopUpdate?: CodesSkalDesktopUpdateState;

  init(): Promise<void>;
  applyConfig(config: AppConfig, capabilities?: Capabilities | null): void;
  refreshConfig(): Promise<void>;
  setLocale(locale: 'ru' | 'en'): Promise<void>;
  updatePrefs(patch: Partial<UiPrefs>): void;
  resetPrefs(): void;
  toast(message: string, kind?: ToastKind): void;
  dismissToast(id: string): void;
  loadContext(cwd?: string): Promise<void>;
  refreshSessions(): Promise<void>;
  loadSession(id: string, signal?: AbortSignal): Promise<SessionDetail>;
  newSession(cwd?: string): void;
  setWorkspace(path: string): Promise<boolean>;
  setMode(modeId: string): Promise<void>;
  setProfile(profileId: string): Promise<void>;
  setModel(model: string): Promise<void>;
  setReasoningEffort(effort: ReasoningEffort): Promise<void>;
  setGoal(text: string): Promise<Session | null>;
  updateGoal(status: GoalStatus, note?: string): Promise<void>;
  clearGoal(): Promise<void>;
  sendMessage(prompt: string, attachments?: Attachment[]): Promise<void>;
  removeQueuedMessage(id: string): void;
  steerQueuedMessage(id: string): Promise<void>;
  clearQueuedMessages(): void;
  resumeQueuedMessages(): void;
  resumeSubagent(id: string, title: string): void;
  stopStreaming(): void;
  editUserMessage(messageId: string, content: string, attachments?: Attachment[]): Promise<boolean>;
  rollbackMessage(messageId: string): Promise<boolean>;
  deleteMessageTurn(messageId: string): Promise<boolean>;
  respondApproval(id: string, approved: boolean, remember?: boolean): Promise<void>;
  forkSession(upToMessageId?: string, sourceId?: string): Promise<Session | null>;
  renameSession(id: string, title: string): Promise<boolean>;
  togglePin(id: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  refreshGit(cwd?: string): Promise<void>;
  openPalette(open: boolean): void;
  setRightTab(tab: RightTab): void;
  replaceActiveSession(session: Session): Promise<void>;
  checkUpdates(channel?: UpdateChannel, silent?: boolean): Promise<UpdateCheckResult | undefined>;
}

let sessionLoadToken = 0;
let toastCounter = 0;

function nowIso() {
  return new Date().toISOString();
}

function currentCwd(state: Pick<AppState, 'session' | 'workspaces'>): string {
  return state.session?.cwd || state.workspaces?.current || '';
}

function partsFromAttachments(attachments: Attachment[]): ChatMessage['parts'] {
  return attachments
    .filter((a) => a.kind !== 'file')
    .map((a) =>
      a.kind === 'image'
        ? ({ type: 'image', path: a.path, mimeType: a.mimeType, alt: a.name } as const)
        : ({ type: 'audio', path: a.path, mimeType: a.mimeType, alt: a.name } as const),
    );
}

const emptyStream = () => ({
  streaming: false,
  streamMessageId: undefined,
  streamText: '',
  streamReasoning: '',
  activeToolCalls: {},
  pendingApprovals: [],
  approvalBusyId: undefined,
});

type ChatRunView = Pick<AppState, keyof ReturnType<typeof emptyStream> | 'session' | 'messages' | 'queuedMessages' | 'plan' | 'liveUsage' | 'runIssue'>;
type ChatRunInput = { cwd: string; mode: string; profileId: string; model: string; fastMode?: boolean; resumeSubagentId?: string };

interface ChatRun {
  key: string | symbol;
  controller: AbortController;
  view: ChatRunView;
  runId?: string;
  stopRequested?: boolean;
}

export const useAppStore = create<AppState>((set, get) => {
  const runs = new Map<ChatRun['key'], ChatRun>();
  const issues = new Map<string, NonNullable<AppState['runIssue']>>();
  const pausedQueues = new Map<ChatRun['key'], QueuedMessage[]>();
  let sessionsRefreshToken = 0;
  let draftKey = Symbol();
  const currentKey = () => get().activeSessionId ?? draftKey;
  const ownsRun = (run: ChatRun) => runs.get(run.key) === run;
  const updateRun = (run: ChatRun, patch: Partial<ChatRunView>) => {
    Object.assign(run.view, patch);
    if (currentKey() === run.key) set(patch);
    if (typeof run.key !== 'string') return;
    const status = run.view.streaming ? run.view.pendingApprovals.length ? 'approval' : 'running' : undefined;
    const previous = get().liveSessions;
    if (previous[run.key] === status) return;
    const liveSessions = { ...previous };
    if (status) liveSessions[run.key] = status;
    else delete liveSessions[run.key];
    set({ liveSessions });
  };
  const updateSession = (session: Session) => {
    const run = runs.get(session.id);
    if (run) updateRun(run, { session });
    else if (get().activeSessionId === session.id) set({ session });
  };
  const setPausedQueue = (key: ChatRun['key'], queue: QueuedMessage[]) => {
    if (queue.length) pausedQueues.set(key, queue);
    else pausedQueues.delete(key);
  };
  const changeQueue = (queue: QueuedMessage[]) => {
    const key = currentKey();
    const run = runs.get(key);
    if (!run?.view.streaming) setPausedQueue(key, queue);
    if (run) updateRun(run, { queuedMessages: queue });
    else set({ queuedMessages: queue });
  };

  const startRun = (
    key: ChatRun['key'],
    input: ChatRunInput,
    history: Pick<ChatRunView, 'session' | 'messages' | 'queuedMessages' | 'plan' | 'liveUsage'>,
    prompt: string,
    attachments: Attachment[],
    queuedInput?: QueuedMessage,
  ) => {
    const { session, messages, queuedMessages, plan, liveUsage } = history;
    const run: ChatRun = {
      key, controller: new AbortController(),
      view: { ...emptyStream(), session, messages, queuedMessages, plan, liveUsage },
    };
    runs.set(key, run);
    pausedQueues.delete(key);
    if (typeof key === 'string') issues.delete(key);
    return streamRun(run, input, prompt, attachments, queuedInput);
  };

  async function streamRun(
    run: ChatRun,
    input: ChatRunInput,
    prompt: string,
    attachments: Attachment[],
    queuedInput?: QueuedMessage,
  ) {
    const sessionId = run.view.session?.id;
    const signal = run.controller.signal;
    const tempId = `temp_user_${Date.now()}`;
    const optimistic: ChatMessage = {
      id: tempId,
      role: 'user',
      content: prompt,
      attachments: attachments.length ? attachments : undefined,
      parts: attachments.length ? partsFromAttachments(attachments) : undefined,
      createdAt: nowIso(),
    };
    updateRun(run, {
      ...emptyStream(), streaming: true, runIssue: undefined,
      messages: [...run.view.messages, optimistic], queuedMessages: run.view.queuedMessages,
    });
    let hadErrorMessage = false;
    let runErrorText = '';
    let lastFinalReply = '';
    let interruptionText = '';
    let outcome: RunOutcome | undefined;
    // Batch high-frequency token deltas into ~40 fps store updates instead of re-rendering on every token.
    let pendingText = '';
    let pendingReasoning = '';
    let flushTimer: number | undefined;
    const clearPending = () => {
      if (flushTimer !== undefined) {
        window.clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      pendingText = '';
      pendingReasoning = '';
    };
    const flushDeltas = () => {
      flushTimer = undefined;
      if (!ownsRun(run)) {
        pendingText = '';
        pendingReasoning = '';
        return;
      }
      if (!pendingText && !pendingReasoning) return;
      const textDelta = pendingText;
      const reasoningDelta = pendingReasoning;
      pendingText = '';
      pendingReasoning = '';
      updateRun(run, { streamText: run.view.streamText + textDelta, streamReasoning: run.view.streamReasoning + reasoningDelta });
    };
    const scheduleFlush = () => {
      if (flushTimer === undefined) flushTimer = window.setTimeout(flushDeltas, 24);
    };
    const patchSession = (patch: Partial<Session>) => {
      const session = run.view.session;
      if (session) updateRun(run, { session: { ...session, ...patch } });
    };
    const handleEvent = (event: AgentEvent | { type: 'stream_end' }) => {
      if (!ownsRun(run)) return;
      switch (event.type) {
        case 'session_created': {
          const session = event.session;
          if (session.parentId) break;
          const visible = currentKey() === run.key;
          runs.delete(run.key);
          run.key = session.id;
          run.view.session = session;
          runs.set(run.key, run);
          if (visible) set({ activeSessionId: session.id, pendingSessionRoute: session.id, session });
          updateRun(run, {});
          set((state) => ({ sessions: state.sessions.some((item) => item.id === session.id) ? state.sessions : [session, ...state.sessions] }));
          break;
        }
        case 'run_start':
          run.runId = event.runId;
          break;
        case 'user_steered': {
          const exists = run.view.messages.some((message) => message.id === event.message.id);
          updateRun(run, {
            messages: exists ? run.view.messages : [...run.view.messages, event.message],
            queuedMessages: run.view.queuedMessages.filter((message) => message.id !== event.id),
          });
          break;
        }
        case 'extensions_changed':
          if (currentCwd(get()) === event.cwd) void get().loadContext(event.cwd);
          break;
        case 'message_start': {
          hadErrorMessage = false;
          clearPending();
          updateRun(run, { streamMessageId: event.messageId, streamText: '', streamReasoning: '' });
          break;
        }
        case 'text_delta':
          pendingText += event.delta;
          scheduleFlush();
          break;
        case 'reasoning_delta':
          pendingReasoning += event.delta;
          scheduleFlush();
          break;
        case 'message_end': {
          clearPending();
          const message = event.message;
          if (message.meta?.error) hadErrorMessage = true;
          if (message.meta?.runInterrupted) interruptionText = message.content;
          else if (message.role === 'assistant' && !message.meta?.error && message.content.trim()) lastFinalReply = message.content;
          const exists = run.view.messages.some((m) => m.id === message.id);
          updateRun(run, {
            messages: exists ? run.view.messages : [...run.view.messages, message],
            streamText: '',
            streamReasoning: '',
            streamMessageId: undefined,
          });
          break;
        }
        case 'tool_start': {
          updateRun(run, {
            activeToolCalls: {
              ...run.view.activeToolCalls,
              [event.call.id]: { call: event.call, status: 'running', approvalRequired: event.approvalRequired },
            },
          });
          break;
        }
        case 'tool_progress': {
          const item = run.view.activeToolCalls[event.callId];
          if (item?.status === 'running') updateRun(run, {
            activeToolCalls: { ...run.view.activeToolCalls, [event.callId]: { ...item, progress: event.message } },
          });
          break;
        }
        case 'approval_required': {
          if (!run.view.pendingApprovals.some((a) => a.id === event.request.id)) {
            updateRun(run, { pendingApprovals: [...run.view.pendingApprovals, event.request] });
            const settings = get().config;
            if (settings?.notifications?.onApproval !== false) {
              const en = settings?.ui.locale === 'en';
              void notifySystem(settings, {
                kind: 'approval',
                title: en ? 'Your approval is needed' : 'Нужно ваше подтверждение',
                body: `${event.request.title}${event.request.detail ? ` — ${event.request.detail}` : ''}`.slice(0, 240),
                tag: `approval-${event.request.id}`,
              });
            }
          }
          break;
        }
        case 'approval_resolved': {
          updateRun(run, { pendingApprovals: run.view.pendingApprovals.filter((a) => a.id !== event.requestId) });
          break;
        }
        case 'subagent_status': {
          updateRun(run, { messages: run.view.messages.map((message) => message.id === event.messageId && message.toolResult
            ? { ...message, toolResult: { ...message.toolResult, subagent: event.subagent } }
            : message) });
          break;
        }
        case 'tool_end': {
          const rejected = !!event.result.summary && /отклонено пользователем/i.test(event.result.summary);
          const previousCall = run.view.activeToolCalls[event.call.id];
          const nextMessages = run.view.messages.some((m) => m.id === event.message.id)
            ? [...run.view.messages]
            : [...run.view.messages, event.message];
          if (event.result.media?.length && event.call.name !== 'computer_use') {
            const mediaId = `live_media_${event.call.id}`;
            if (!nextMessages.some((m) => m.id === mediaId)) {
              nextMessages.push({
                id: mediaId,
                role: 'user',
                content: `Медиа из результата инструмента ${event.call.name}`,
                parts: event.result.media,
                meta: { toolMedia: true, toolName: event.call.name },
                createdAt: nowIso(),
              });
            }
          }
          updateRun(run, {
            messages: nextMessages,
            activeToolCalls: {
              ...run.view.activeToolCalls,
              [event.call.id]: {
                call: previousCall?.call ?? event.call,
                status: rejected ? 'rejected' : 'done',
                approvalRequired: previousCall?.approvalRequired,
                result: event.result,
              },
            },
          });
          break;
        }
        case 'plan': {
          updateRun(run, { plan: event.items });
          patchSession({ meta: { ...(run.view.session?.meta ?? {}), plan: event.items } });
          break;
        }
        case 'goal': {
          const nextMeta = { ...(run.view.session?.meta ?? {}) };
          const previousStatus = nextMeta.goal?.status;
          if (event.goal) nextMeta.goal = event.goal; else delete nextMeta.goal;
          patchSession({ meta: nextMeta });
          if (event.goal?.status === 'done' && previousStatus !== 'done') {
            const en = get().config?.ui.locale === 'en';
            get().toast(en ? 'Goal achieved.' : 'Цель достигнута агентом.', 'success');
            void notifySystem(get().config, { kind: 'goal', title: en ? 'Goal achieved' : 'Цель достигнута', body: `${event.goal.text}${event.goal.note ? ` — ${event.goal.note}` : ''}`.slice(0, 240), tag: 'goal-done' });
          }
          break;
        }
        case 'compaction': {
          patchSession({ meta: { ...(run.view.session?.meta ?? {}), compaction: event.info } });
          break;
        }
        case 'usage': {
          updateRun(run, { liveUsage: event.usage });
          patchSession({ meta: { ...(run.view.session?.meta ?? {}), usage: event.usage } });
          break;
        }
        case 'title': {
          patchSession({ title: event.title });
          set((state) => ({ sessions: state.sessions.map((session) => session.id === run.key ? { ...session, title: event.title } : session) }));
          break;
        }
        case 'notice': {
          get().toast(event.message, event.level === 'error' ? 'error' : event.level === 'warn' ? 'warn' : 'info');
          break;
        }
        case 'error': {
          runErrorText = event.message;
          if (!hadErrorMessage && !run.view.streamText) get().toast(event.message, 'error');
          break;
        }
        case 'done':
          outcome = event.outcome;
          break;
        case 'stream_end':
          break;
      }
    };
    try {
      await streamChat({ ...input, fastMode: queuedInput ? queuedInput.fastMode : input.fastMode, sessionId, prompt, attachments: attachments.length ? attachments : undefined }, handleEvent, signal);
    } catch (error) {
      if (ownsRun(run) && !signal.aborted) {
        runErrorText = (error as Error).message;
        if (queuedInput && error instanceof ApiError && error.status === 409) {
          updateRun(run, { queuedMessages: [queuedInput, ...run.view.queuedMessages] });
        }
      }
    } finally {
      clearPending();
    }
    if (!ownsRun(run)) return;

    const id = run.view.session?.id;
    if (signal.aborted && id) {
      // Let the server persist cancellation before loading the history or sending queued work.
      await new Promise((resolve) => window.setTimeout(resolve, 480));
      if (!ownsRun(run)) return;
    }
    if (runErrorText && !hadErrorMessage && !interruptionText) {
      const issue = { sessionId: id, text: runErrorText };
      if (id) issues.set(id, issue);
      updateRun(run, { runIssue: issue });
    }
    if (!id) updateRun(run, { messages: run.view.messages.filter((message) => message.id !== tempId) });
    const holdQueue = Boolean(runErrorText || outcome === 'interrupted' || outcome === 'failed' || outcome === 'aborted'
      || signal.aborted || run.stopRequested || !id || get().desktopUpdate?.phase === 'installing');
    if (holdQueue) setPausedQueue(run.key, run.view.queuedMessages);
    updateRun(run, { ...emptyStream(), streaming: !holdQueue && Boolean(run.view.queuedMessages.length) });

    const settings = get().config;
    const en = settings?.ui.locale === 'en';
    if (!signal.aborted) {
      if (runErrorText || outcome === 'interrupted') {
        if (settings?.notifications?.onError !== false) {
          void notifySystem(settings, { kind: 'error', title: en ? 'Agent stopped' : 'Агент остановился', body: (runErrorText || interruptionText).slice(0, 240), tag: id ? `run-error-${id}` : 'run-error' });
        }
      } else if (outcome === 'completed' && lastFinalReply && settings?.notifications?.onComplete !== false) {
        const plain = lastFinalReply.replace(/```[\s\S]*?```/g, ' [код] ').replace(/[*_#>`~]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
        const title = run.view.session?.title || 'CodesSkal';
        void notifySystem(settings, { kind: 'done', title: en ? `Done · ${title}` : `Готово · ${title}`, body: plain || (en ? 'The agent finished the task.' : 'Агент завершил задачу.'), tag: id ? `run-done-${id}` : 'run-done' });
      }
    }
    void get().refreshSessions();
    if (id) {
      try {
        const { session, messages } = await getJson<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`);
        if (ownsRun(run)) {
          const delivered = new Set(messages.map((message) => message.meta?.steerId));
          updateRun(run, {
            session, messages, plan: session.meta.plan ?? [], liveUsage: session.meta.usage,
            queuedMessages: run.view.queuedMessages.filter((message) => !delivered.has(message.id)),
          });
        }
      } catch (error) {
        if (ownsRun(run) && currentKey() === run.key && !runErrorText) get().toast((error as Error).message, 'error');
      }
    }
    if (!ownsRun(run)) return;
    run.view.queuedMessages = run.view.queuedMessages.map((message) => message.steering ? { ...message, steering: false } : message);
    const [next, ...rest] = run.view.queuedMessages;
    const session = run.view.session;
    if (!holdQueue && session && next && get().desktopUpdate?.phase !== 'installing') {
      const request = currentKey() === run.key
        ? { cwd: input.cwd, mode: get().selectedMode, profileId: get().selectedProfile, model: get().selectedModel }
        : { cwd: input.cwd, mode: session.mode, profileId: session.provider, model: session.model };
      void startRun(run.key, request, { ...run.view, queuedMessages: rest }, next.text, next.attachments, next);
      return;
    }
    setPausedQueue(run.key, run.view.queuedMessages);
    updateRun(run, { ...emptyStream(), queuedMessages: run.view.queuedMessages });
    runs.delete(run.key);
    if (currentKey() === run.key) void get().refreshGit(input.cwd);
  }

  return {
  hydrated: false,
  config: null,
  fastModeSaving: false,
  capabilities: null,
  context: null,
  workspaces: null,
  prefs: loadPrefs(),
  sessions: [],
  sessionsLoading: false,
  liveSessions: {},
  messages: [],
  queuedMessages: [],
  streaming: false,
  streamText: '',
  streamReasoning: '',
  activeToolCalls: {},
  pendingApprovals: [],
  plan: [],
  selectedMode: 'agent',
  selectedProfile: 'deepseek',
  selectedModel: '',
  gitLoading: false,
  toasts: [],
  commandPaletteOpen: false,
  rightTab: 'overview',
  updateStatus: { loading: false },

  async init() {
    if (get().config && get().hydrated) return;
    try {
      const [configRes, workspaces, sessionsRes, restoredPrefs] = await Promise.all([
        getJson<ConfigResponse>('/api/config'),
        getJson<WorkspacesResponse>('/api/workspaces'),
        getJson<{ sessions: Session[] }>('/api/sessions'),
        restoreDesktopUpdatePreferences(),
      ]);
      const config = configRes.config;
      const profile = config.profiles[config.provider] || Object.values(config.profiles)[0];
      set({
        config,
        capabilities: configRes.capabilities,
        workspaces,
        sessions: sessionsRes.sessions,
        ...(restoredPrefs ? { prefs: loadPrefs() } : {}),
        selectedMode: config.agent.defaultMode || 'agent',
        selectedProfile: profile?.id || config.provider,
        selectedModel: profile?.model || '',
        hydrated: true,
        bootError: undefined,
      });
      await get().loadContext(workspaces.current);
      await get().refreshGit(workspaces.current);
      if (config.updates?.autoCheck !== false) void get().checkUpdates(undefined, true);
    } catch (error) {
      set({ hydrated: true, bootError: (error as Error).message });
    }
  },

  applyConfig(config, capabilities) {
    const previous = get();
    const patch: Partial<AppState> = { config };
    if (capabilities !== undefined) patch.capabilities = capabilities;
    if (!previous.activeSessionId) {
      const active = config.profiles[config.provider];
      if (active) {
        patch.selectedProfile = active.id;
        patch.selectedModel = active.model;
      }
    }
    set(patch);
  },

  async checkUpdates(channel, silent = false) {
    const target: UpdateChannel = channel || get().config?.updates?.channel || 'global';
    const en = get().config?.ui.locale === 'en';
    set((state) => ({ updateStatus: { ...state.updateStatus, loading: true, error: undefined } }));
    try {
      const result = await getJson<UpdateCheckResult>(`/api/updates/check?channel=${encodeURIComponent(target)}`);
      const error = result.ok ? undefined : result.error;
      set({ updateStatus: { loading: false, result, error } });
      if (!silent) {
        if (error) get().toast(error, 'error');
        else if (result.available) get().toast(en ? `Update ${result.version} is available in ${result.label}.` : `Доступно обновление ${result.version} в канале ${result.label}.`, 'info');
        else get().toast(en ? `You are on the latest ${result.label} version (${result.currentVersion}).` : `У вас последняя версия в канале ${result.label} (${result.currentVersion}).`, 'success');
      }
      return result;
    } catch (err) {
      const message = (err as Error).message;
      set((state) => ({ updateStatus: { ...state.updateStatus, loading: false, error: message } }));
      if (!silent) get().toast(message, 'error');
      return undefined;
    }
  },

  async refreshConfig() {
    try {
      const res = await getJson<ConfigResponse>('/api/config');
      get().applyConfig(res.config, res.capabilities);
    } catch (error) {
      get().toast((error as Error).message, 'error');
    }
  },

  async setLocale(locale) {
    const config = get().config;
    if (!config) return;
    const next: AppConfig = { ...config, ui: { ...config.ui, locale } };
    set({ config: next });
    try {
      const res = await putJson<ConfigResponse>('/api/config', { ui: { locale } });
      set({ config: res.config, capabilities: res.capabilities });
    } catch (error) {
      set({ config });
      get().toast((error as Error).message, 'error');
    }
  },

  async setFastMode(enabled) {
    const { config, fastModeSaving } = get();
    if (!config || fastModeSaving) return;
    set({ config: { ...config, ui: { ...config.ui, fastMode: enabled } }, fastModeSaving: true });
    try {
      const res = await putJson<ConfigResponse>('/api/config', { ui: { fastMode: enabled } });
      set((state) => ({ config: state.config && { ...state.config, ui: { ...state.config.ui, fastMode: res.config.ui.fastMode } } }));
    } catch (error) {
      set((state) => ({ config: state.config && { ...state.config, ui: { ...state.config.ui, fastMode: config.ui.fastMode } } }));
      get().toast((error as Error).message, 'error');
    } finally {
      set({ fastModeSaving: false });
    }
  },

  updatePrefs(patch) {
    set({ prefs: { ...get().prefs, ...patch } });
  },

  resetPrefs() {
    const current = get().prefs;
    set({ prefs: { ...DEFAULT_PREFS, sidebarOpen: current.sidebarOpen, rightPanelOpen: current.rightPanelOpen } });
  },

  toast(message, kind = 'info') {
    const id = `toast_${++toastCounter}_${Date.now()}`;
    set({ toasts: [...get().toasts.slice(-4), { id, kind, message }] });
    window.setTimeout(() => {
      set({ toasts: get().toasts.filter((t) => t.id !== id) });
    }, kind === 'error' ? 6500 : 4200);
  },

  dismissToast(id) {
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
  },

  async loadContext(cwd) {
    const target = cwd || currentCwd(get());
    if (!target) return;
    try {
      const context = await getJson<ContextResponse>(`/api/context?cwd=${encodeURIComponent(target)}`);
      const state = get();
      if (currentCwd(state) !== target) return;
      const config = state.config;
      const patch: Partial<AppState> = { context };
      if (!context.modes.some((m) => m.id === state.selectedMode)) {
        const fallback = context.defaults.mode || 'agent';
        patch.selectedMode = context.modes.some((m) => m.id === fallback) ? fallback : context.modes[0]?.id || 'agent';
      }
      if (config && !state.activeSessionId) {
        if (!config.profiles[state.selectedProfile]) {
          patch.selectedProfile = config.provider;
          patch.selectedModel = config.profiles[config.provider]?.model || '';
        }
      }
      set(patch);
    } catch (error) {
      get().toast((error as Error).message, 'error');
    }
  },

  async refreshSessions() {
    const token = ++sessionsRefreshToken;
    set({ sessionsLoading: true });
    try {
      const res = await getJson<{ sessions: Session[] }>('/api/sessions');
      if (token !== sessionsRefreshToken) return;
      const live = [...runs.values()].flatMap(({ view: { session } }) =>
        session && !res.sessions.some((item) => item.id === session.id) ? [session] : []);
      set({ sessions: [...live, ...res.sessions], sessionsLoading: false });
    } catch (error) {
      if (token !== sessionsRefreshToken) return;
      set({ sessionsLoading: false });
      get().toast((error as Error).message, 'error');
    }
  },

  async loadSession(id, signal) {
    const loadToken = ++sessionLoadToken;
    const running = runs.get(id)?.view;
    const res = running?.session
      ? { session: running.session, messages: running.messages }
      : await api<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`, { signal });
    if (loadToken !== sessionLoadToken || signal?.aborted) return res;
    const live = runs.get(id)?.view;
    const config = get().config;
    const session = live?.session ?? res.session;
    const profile = config?.profiles[session.provider];
    if (currentKey() !== id) draftKey = Symbol();
    set({
      ...emptyStream(),
      messages: res.messages,
      queuedMessages: pausedQueues.get(id) ?? [],
      plan: session.meta.plan ?? [],
      liveUsage: session.meta.usage,
      runIssue: issues.get(id),
      ...live,
      activeSessionId: session.id,
      pendingSessionRoute: undefined,
      session,
      selectedMode: session.mode,
      selectedProfile: profile ? session.provider : config?.provider || session.provider,
      selectedModel: profile ? session.model || profile.model : session.model,
    });
    if (get().context?.cwd !== session.cwd) await get().loadContext(session.cwd);
    await get().refreshGit(session.cwd);
    return res;
  },

  newSession(cwd) {
    sessionLoadToken++;
    pausedQueues.delete(draftKey);
    draftKey = Symbol();
    const state = get();
    const targetCwd = cwd || state.workspaces?.current;
    set({
      ...emptyStream(),
      activeSessionId: undefined,
      pendingSessionRoute: undefined,
      session: undefined,
      messages: [],
      queuedMessages: [],
      plan: [],
      liveUsage: undefined,
      runIssue: undefined,
      gitStatus: undefined,
      ...(targetCwd ? { workspaces: state.workspaces ? { ...state.workspaces, current: targetCwd } : state.workspaces } : {}),
    });
    if (targetCwd) {
      get().loadContext(targetCwd);
      get().refreshGit(targetCwd);
    }
  },

  async setWorkspace(path) {
    try {
      const res = await postJson<{ path: string; recent: string[] }>('/api/workspaces', { path });
      const workspaces = get().workspaces;
      set({ workspaces: workspaces ? { ...workspaces, current: res.path, recent: res.recent } : workspaces });
      get().newSession(res.path);
      return true;
    } catch (error) {
      get().toast((error as Error).message, 'error');
      return false;
    }
  },

  async setMode(modeId) {
    const state = get();
    set({ selectedMode: modeId });
    if (state.activeSessionId) {
      try {
        const res = await patchJson<{ session: Session }>(`/api/sessions/${state.activeSessionId}`, { mode: modeId });
        updateSession(res.session);
      } catch (error) {
        set({ selectedMode: state.selectedMode });
        get().toast((error as Error).message, 'error');
      }
    }
  },

  async setProfile(profileId) {
    const state = get();
    const config = state.config;
    if (!config?.profiles[profileId]) return;
    const profile = config.profiles[profileId];
    const previous = { profile: state.selectedProfile, model: state.selectedModel };
    set({ selectedProfile: profileId, selectedModel: profile.model });
    if (state.activeSessionId) {
      try {
        const res = await patchJson<{ session: Session }>(`/api/sessions/${state.activeSessionId}`, { provider: profileId, model: profile.model });
        updateSession(res.session);
      } catch (error) {
        set({ selectedProfile: previous.profile, selectedModel: previous.model });
        get().toast((error as Error).message, 'error');
      }
    }
  },

  async setModel(model) {
    const state = get();
    const clean = model.trim();
    if (!clean) return;
    const previous = state.selectedModel;
    set({ selectedModel: clean });
    if (state.activeSessionId) {
      try {
        const res = await patchJson<{ session: Session }>(`/api/sessions/${state.activeSessionId}`, { model: clean });
        updateSession(res.session);
      } catch (error) {
        set({ selectedModel: previous });
        get().toast((error as Error).message, 'error');
      }
    }
  },

  async setReasoningEffort(effort) {
    const state = get();
    const profile = state.config?.profiles[state.selectedProfile];
    if (!profile || !state.config) return;
    const previousConfig = state.config;
    const clean: ReasoningEffort = ['low', 'medium', 'high'].includes(String(effort)) ? effort : '';
    set({ config: { ...state.config, profiles: { ...state.config.profiles, [profile.id]: { ...profile, reasoningEffort: clean } } } });
    try {
      const res = await putJson<{ config: AppConfig }>(`/api/profiles/${encodeURIComponent(profile.id)}`, { reasoningEffort: clean });
      set({ config: res.config });
    } catch (error) {
      set({ config: previousConfig });
      get().toast((error as Error).message, 'error');
    }
  },

  async setGoal(text) {
    const clean = text.trim();
    if (!clean) return null;
    const state = get();
    const cwd = state.session?.cwd || state.workspaces?.current || '';
    if (!cwd) { get().toast('Рабочая папка не выбрана.', 'warn'); return null; }
    try {
      let sessionId = state.activeSessionId;
      if (!sessionId) {
        const created = await postJson<{ session: Session }>('/api/sessions', { cwd, title: clean.slice(0, 64), mode: state.selectedMode, provider: state.selectedProfile, model: state.selectedModel });
        sessionId = created.session.id;
        await get().replaceActiveSession(created.session);
      }
      const res = await putJson<{ session: Session; goal: GoalInfo }>(`/api/sessions/${encodeURIComponent(sessionId!)}/goal`, { text: clean });
      updateSession(res.session);
      return res.session;
    } catch (error) {
      get().toast((error as Error).message, 'error');
      return null;
    }
  },

  async updateGoal(status, note) {
    const id = get().activeSessionId;
    if (!id) return;
    if (status === 'active' && note === undefined && !get().streaming) {
      await get().sendMessage('/goal resume');
      return;
    }
    try {
      const res = await putJson<{ session: Session }>(`/api/sessions/${encodeURIComponent(id)}/goal`, { status, ...(note !== undefined ? { note } : {}) });
      updateSession(res.session);
      const en = get().config?.ui.locale === 'en';
      if (status === 'done') {
        get().toast(en ? 'Goal completed.' : 'Цель отмечена выполненной.', 'success');
        const goalText = res.session.meta.goal?.text || '';
        void notifySystem(get().config, { kind: 'goal', title: en ? 'Goal achieved' : 'Цель достигнута', body: goalText || (en ? 'The goal has been marked as done.' : 'Цель отмечена выполненной.'), tag: 'goal-done' });
      }
      else if (status === 'paused') get().toast(en ? 'Goal paused.' : 'Цель на паузе.', 'info');
      else if (status === 'active') get().toast(en ? 'Goal resumed.' : 'Цель возобновлена.', 'info');
      else if (status === 'blocked') get().toast(en ? 'Goal marked as blocked.' : 'Цель заблокирована.', 'warn');
    } catch (error) {
      get().toast((error as Error).message, 'error');
    }
  },

  async clearGoal() {
    const id = get().activeSessionId;
    if (!id) return;
    try {
      const res = await deleteJson<{ session: Session }>(`/api/sessions/${encodeURIComponent(id)}/goal`);
      updateSession(res.session);
    } catch (error) {
      get().toast((error as Error).message, 'error');
    }
  },

  async sendMessage(prompt, attachments = []) {
    const state = get();
    if (state.desktopUpdate?.phase === 'installing' || (!prompt.trim() && !attachments.length)) return;
    const key = currentKey();
    const run = runs.get(key);
    const fastMode = fastServiceTier(state.config?.profiles[state.selectedProfile], state.selectedModel)
      ? state.config?.ui.fastMode : undefined;
    if (run?.view.streaming) {
      const queued: QueuedMessage = {
        id: `queued_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        text: prompt,
        attachments,
        createdAt: nowIso(),
        sessionId: state.activeSessionId,
        fastMode,
      };
      updateRun(run, { queuedMessages: [...run.view.queuedMessages, queued] });
      return;
    }
    const cwd = currentCwd(state);
    if (!cwd) {
      get().toast('Рабочая папка не выбрана.', 'warn');
      return;
    }
    await startRun(key, { cwd, mode: state.selectedMode, profileId: state.selectedProfile, model: state.selectedModel, fastMode }, state, prompt, attachments);
  },

  removeQueuedMessage(id) {
    changeQueue(get().queuedMessages.filter((item) => item.id !== id || item.steering));
  },

  async steerQueuedMessage(id) {
    const run = runs.get(currentKey());
    const item = run?.view.queuedMessages.find((message) => message.id === id);
    if (!run?.view.streaming || !item || item.steering) return;
    const sessionId = run.view.session?.id;
    if (!run.runId || !sessionId || run.stopRequested) {
      get().toast(get().config?.ui.locale === 'en' ? 'The current turn is not accepting follow-ups yet.' : 'Текущий ход пока не принимает сообщения.', 'info');
      return;
    }
    updateRun(run, { queuedMessages: run.view.queuedMessages.map((message) => message === item ? { ...message, steering: true } : message) });
    try {
      await postJson(`/api/chat/runs/${encodeURIComponent(run.runId)}/steer`, {
        id: item.id, sessionId, prompt: item.text, attachments: item.attachments,
      });
    } catch (error) {
      if (!ownsRun(run)) return;
      updateRun(run, { queuedMessages: run.view.queuedMessages.map((message) => message.id === item.id ? { ...message, steering: false } : message) });
      if (currentKey() === run.key) get().toast((error as Error).message, 'warn');
    }
  },

  clearQueuedMessages() {
    changeQueue(get().queuedMessages.filter((item) => item.steering));
  },

  resumeQueuedMessages() {
    const state = get();
    const [next, ...rest] = state.queuedMessages;
    const cwd = currentCwd(state);
    if (!next || !cwd || state.streaming || state.desktopUpdate?.phase === 'installing') return;
    void startRun(currentKey(), { cwd, mode: state.selectedMode, profileId: state.selectedProfile, model: state.selectedModel },
      { ...state, queuedMessages: rest }, next.text, next.attachments, next);
  },

  resumeSubagent(id, title) {
    const state = get();
    const cwd = currentCwd(state);
    if (!state.activeSessionId || !cwd || state.streaming || state.desktopUpdate?.phase === 'installing') return;
    const prompt = state.config?.ui.locale === 'en' ? `Resume subagent “${title}”` : `Возобнови субагента «${title}»`;
    void startRun(currentKey(), {
      cwd, mode: state.selectedMode, profileId: state.selectedProfile, model: state.selectedModel, resumeSubagentId: id,
    }, state, prompt, []);
  },

  stopStreaming() {
    const run = runs.get(currentKey());
    if (!run?.view.streaming || run.stopRequested) return;
    run.stopRequested = true;
    if (run.runId) {
      void postJson(`/api/chat/runs/${encodeURIComponent(run.runId)}/stop`, {}).catch(() => {
        if (ownsRun(run)) run.controller.abort();
      });
    } else {
      run.controller.abort();
    }
  },

  async editUserMessage(messageId, content, attachments = []) {
    const state = get();
    const id = state.activeSessionId;
    const clean = content.trim();
    if (!id || state.streaming) return false;
    if (!clean && attachments.length === 0) {
      get().toast(state.config?.ui.locale === 'en' ? 'Message cannot be empty.' : 'Сообщение не может быть пустым.', 'warn');
      return false;
    }
    try {
      await deleteJson(`/api/sessions/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}?mode=from`);
      await get().loadSession(id);
      await get().sendMessage(clean, attachments);
      return true;
    } catch (error) {
      get().toast((error as Error).message, 'error');
      return false;
    }
  },

  async rollbackMessage(messageId) {
    const state = get();
    const id = state.activeSessionId;
    if (!id || state.streaming) return false;
    try {
      await deleteJson(`/api/sessions/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}?mode=from`);
      await get().loadSession(id);
      await get().refreshSessions();
      return true;
    } catch (error) {
      get().toast((error as Error).message, 'error');
      return false;
    }
  },

  async deleteMessageTurn(messageId) {
    const state = get();
    const id = state.activeSessionId;
    if (!id || state.streaming) return false;
    try {
      await deleteJson(`/api/sessions/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}?mode=turn`);
      await get().loadSession(id);
      await get().refreshSessions();
      return true;
    } catch (error) {
      get().toast((error as Error).message, 'error');
      return false;
    }
  },

  async respondApproval(id, approved, remember = false) {
    const run = runs.get(currentKey());
    if (!run?.view.pendingApprovals.some((approval) => approval.id === id)) return;
    updateRun(run, { approvalBusyId: id });
    try {
      await postJson(`/api/approvals/${encodeURIComponent(id)}`, { approved, remember });
      if (ownsRun(run)) updateRun(run, { pendingApprovals: run.view.pendingApprovals.filter((a) => a.id !== id) });
    } catch (error) {
      get().toast((error as Error).message, 'error');
    } finally {
      if (ownsRun(run) && run.view.approvalBusyId === id) updateRun(run, { approvalBusyId: undefined });
    }
  },

  async forkSession(upToMessageId, sourceId) {
    const id = sourceId || get().activeSessionId;
    if (!id) return null;
    try {
      const res = await postJson<{ session: Session }>(`/api/sessions/${encodeURIComponent(id)}/fork`, { upToMessageId });
      await get().refreshSessions();
      return res.session;
    } catch (error) {
      get().toast((error as Error).message, 'error');
      return null;
    }
  },

  async renameSession(id, title) {
    const clean = title.trim();
    if (!clean) {
      get().toast('Название не может быть пустым.', 'warn');
      return false;
    }
    try {
      const res = await patchJson<{ session: Session }>(`/api/sessions/${id}`, { title: clean });
      set({
        sessions: get().sessions.map((s) => (s.id === id ? { ...s, title: res.session.title } : s)),
      });
      updateSession(res.session);
      return true;
    } catch (error) {
      get().toast((error as Error).message, 'error');
      return false;
    }
  },

  async togglePin(id) {
    const session = get().sessions.find((s) => s.id === id) ?? (get().session?.id === id ? get().session : undefined);
    if (!session) return;
    try {
      const res = await patchJson<{ session: Session }>(`/api/sessions/${id}`, { pinned: !session.pinned });
      set({
        sessions: get().sessions.map((s) => (s.id === id ? { ...s, pinned: res.session.pinned } : s)),
      });
      updateSession(res.session);
      await get().refreshSessions();
    } catch (error) {
      get().toast((error as Error).message, 'error');
    }
  },

  async deleteSession(id) {
    try {
      await deleteJson(`/api/sessions/${encodeURIComponent(id)}`);
      const run = runs.get(id);
      if (run) {
        run.controller.abort();
        updateRun(run, emptyStream());
        runs.delete(id);
      }
      issues.delete(id);
      pausedQueues.delete(id);
      set({ sessions: get().sessions.filter((s) => s.id !== id) });
      if (get().activeSessionId === id) get().newSession();
      await get().refreshSessions();
    } catch (error) {
      get().toast((error as Error).message, 'error');
    }
  },

  async refreshGit(cwd) {
    const target = cwd || get().session?.cwd || get().workspaces?.current;
    if (!target) return;
    set({ gitLoading: true });
    try {
      const gitStatus = await getJson<GitStatus>(`/api/git/status?cwd=${encodeURIComponent(target)}`);
      if ((get().session?.cwd || get().workspaces?.current) === target || !get().session) set({ gitStatus, gitLoading: false });
      else set({ gitLoading: false });
    } catch {
      set({ gitLoading: false });
    }
  },

  openPalette(open) {
    set({ commandPaletteOpen: open });
  },

  setRightTab(tab) {
    set({ rightTab: tab });
  },

  async replaceActiveSession(session) {
    await get().refreshSessions();
    await get().loadSession(session.id);
  },
  };
});

useAppStore.subscribe((state, previous) => {
  if (state.prefs !== previous.prefs) {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
    } catch {
      // storage may be unavailable
    }
  }
});

export { addUsage, mediaUrl };
