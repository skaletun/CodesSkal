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
import {
  api,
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
  result?: ToolResult;
}

export interface QueuedMessage {
  id: string;
  text: string;
  attachments: Attachment[];
  createdAt: string;
  sessionId?: string;
}

interface AppState {
  hydrated: boolean;
  bootError?: string;
  config: AppConfig | null;
  capabilities: Capabilities | null;
  context: ContextResponse | null;
  workspaces: WorkspacesResponse | null;
  prefs: UiPrefs;
  sessions: Session[];
  sessionsLoading: boolean;
  activeSessionId?: string;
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
  loadSession(id: string): Promise<SessionDetail>;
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
  clearQueuedMessages(): void;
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

let streamAbort: AbortController | null = null;
let streamToken = 0;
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

export const useAppStore = create<AppState>((set, get) => ({
  hydrated: false,
  config: null,
  capabilities: null,
  context: null,
  workspaces: null,
  prefs: loadPrefs(),
  sessions: [],
  sessionsLoading: false,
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
    set({ sessionsLoading: true });
    try {
      const res = await getJson<{ sessions: Session[] }>('/api/sessions');
      set({ sessions: res.sessions, sessionsLoading: false });
    } catch (error) {
      set({ sessionsLoading: false });
      get().toast((error as Error).message, 'error');
    }
  },

  async loadSession(id) {
    if (get().streaming) get().stopStreaming();
    const token = streamToken;
    const loadToken = ++sessionLoadToken;
    const previousSessionId = get().activeSessionId;
    const res = await getJson<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`);
    if (token !== streamToken || loadToken !== sessionLoadToken) return res;
    const config = get().config;
    const session = res.session;
    const profile = config?.profiles[session.provider];
    set({
      activeSessionId: session.id,
      session,
      messages: res.messages,
      plan: session.meta.plan ?? [],
      liveUsage: session.meta.usage,
      selectedMode: session.mode,
      selectedProfile: profile ? session.provider : config?.provider || session.provider,
      selectedModel: profile ? session.model || profile.model : session.model,
      streaming: false,
      streamText: '',
      streamReasoning: '',
      streamMessageId: undefined,
      activeToolCalls: {},
      pendingApprovals: [],
      approvalBusyId: undefined,
      ...(previousSessionId && previousSessionId !== session.id ? { queuedMessages: [] } : {}),
    });
    if (get().context?.cwd !== session.cwd) await get().loadContext(session.cwd);
    await get().refreshGit(session.cwd);
    return res;
  },

  newSession(cwd) {
    sessionLoadToken++;
    if (get().streaming) {
      streamToken++;
      streamAbort?.abort();
    }
    const state = get();
    const targetCwd = cwd || state.workspaces?.current;
    set({
      activeSessionId: undefined,
      session: undefined,
      messages: [],
      queuedMessages: [],
      plan: [],
      liveUsage: undefined,
      streaming: false,
      streamText: '',
      streamReasoning: '',
      streamMessageId: undefined,
      runIssue: undefined,
      activeToolCalls: {},
      pendingApprovals: [],
      approvalBusyId: undefined,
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
        if (get().activeSessionId === res.session.id) set({ session: res.session });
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
        if (get().activeSessionId === res.session.id) set({ session: res.session });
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
        if (get().activeSessionId === res.session.id) set({ session: res.session });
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
      if (get().activeSessionId === res.session.id) set({ session: res.session });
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
      if (get().activeSessionId === res.session.id) set({ session: res.session });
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
      if (get().activeSessionId === res.session.id) set({ session: res.session });
    } catch (error) {
      get().toast((error as Error).message, 'error');
    }
  },

  async sendMessage(prompt, attachments = []) {
    const state = get();
    if (state.desktopUpdate?.phase === 'installing') return;
    if (state.streaming) {
      if (!prompt.trim() && attachments.length === 0) return;
      const queued: QueuedMessage = {
        id: `queued_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        text: prompt,
        attachments: attachments.length ? attachments : [],
        createdAt: nowIso(),
        sessionId: state.activeSessionId,
      };
      set({ queuedMessages: [...state.queuedMessages, queued] });
      return;
    }
    const cwd = state.session?.cwd || state.workspaces?.current || '';
    if (!cwd) {
      get().toast('Рабочая папка не выбрана.', 'warn');
      return;
    }
    const token = ++streamToken;
    const controller = new AbortController();
    streamAbort = controller;
    const tempId = `temp_user_${Date.now()}`;
    const optimistic: ChatMessage = {
      id: tempId,
      role: 'user',
      content: prompt,
      attachments: attachments.length ? attachments : undefined,
      parts: attachments.length ? partsFromAttachments(attachments) : undefined,
      createdAt: nowIso(),
    };
    set({
      streaming: true,
      streamText: '',
      streamReasoning: '',
      streamMessageId: undefined,
      runIssue: undefined,
      activeToolCalls: {},
      pendingApprovals: [],
      approvalBusyId: undefined,
      messages: [...state.messages, optimistic],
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
      if (token !== streamToken) {
        pendingText = '';
        pendingReasoning = '';
        return;
      }
      if (!pendingText && !pendingReasoning) return;
      const textDelta = pendingText;
      const reasoningDelta = pendingReasoning;
      pendingText = '';
      pendingReasoning = '';
      set({ streamText: get().streamText + textDelta, streamReasoning: get().streamReasoning + reasoningDelta });
    };
    const scheduleFlush = () => {
      if (flushTimer === undefined) flushTimer = window.setTimeout(flushDeltas, 24);
    };
    const patchSession = (patch: Partial<Session>) => {
      const session = get().session;
      if (session) set({ session: { ...session, ...patch } });
    };
    const handleEvent = (event: AgentEvent | { type: 'stream_end' }) => {
      if (token !== streamToken) return;
      switch (event.type) {
        case 'session_created': {
          const session = event.session;
          if (session.parentId) break;
          set({ activeSessionId: session.id, session });
          const existing = get().sessions;
          if (!existing.some((s) => s.id === session.id)) set({ sessions: [session, ...existing] });
          if (get().workspaces && session.cwd !== get().workspaces?.current) {
            // Keep the workspace in sync without resetting this freshly created session.
            set({ workspaces: get().workspaces ? { ...get().workspaces!, current: session.cwd } : get().workspaces });
          }
          break;
        }
        case 'run_start':
          break;
        case 'extensions_changed':
          void get().loadContext(event.cwd);
          break;
        case 'message_start': {
          hadErrorMessage = false;
          clearPending();
          set({ streamMessageId: event.messageId, streamText: '', streamReasoning: '' });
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
          const exists = get().messages.some((m) => m.id === message.id);
          set({
            messages: exists ? get().messages : [...get().messages, message],
            streamText: '',
            streamReasoning: '',
            streamMessageId: undefined,
          });
          break;
        }
        case 'tool_start': {
          set({
            activeToolCalls: {
              ...get().activeToolCalls,
              [event.call.id]: { call: event.call, status: 'running', approvalRequired: event.approvalRequired },
            },
          });
          break;
        }
        case 'approval_required': {
          if (!get().pendingApprovals.some((a) => a.id === event.request.id)) {
            set({ pendingApprovals: [...get().pendingApprovals, event.request] });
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
          set({ pendingApprovals: get().pendingApprovals.filter((a) => a.id !== event.requestId) });
          break;
        }
        case 'subagent_status': {
          set({ messages: get().messages.map((message) => message.id === event.messageId && message.toolResult
            ? { ...message, toolResult: { ...message.toolResult, subagent: event.subagent } }
            : message) });
          break;
        }
        case 'tool_end': {
          const rejected = !!event.result.summary && /отклонено пользователем/i.test(event.result.summary);
          const previousCall = get().activeToolCalls[event.call.id];
          const nextMessages = get().messages.some((m) => m.id === event.message.id)
            ? get().messages
            : [...get().messages, event.message];
          if (event.result.media?.length) {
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
          set({
            messages: nextMessages,
            activeToolCalls: {
              ...get().activeToolCalls,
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
          set({ plan: event.items });
          patchSession({ meta: { ...(get().session?.meta ?? {}), plan: event.items } });
          break;
        }
        case 'goal': {
          const nextMeta = { ...(get().session?.meta ?? {}) };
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
          patchSession({ meta: { ...(get().session?.meta ?? {}), compaction: event.info } });
          break;
        }
        case 'usage': {
          set({ liveUsage: event.usage });
          patchSession({ meta: { ...(get().session?.meta ?? {}), usage: event.usage } });
          break;
        }
        case 'title': {
          patchSession({ title: event.title });
          set({ sessions: get().sessions.map((s) => (s.id === get().activeSessionId ? { ...s, title: event.title } : s)) });
          break;
        }
        case 'notice': {
          get().toast(event.message, event.level === 'error' ? 'error' : event.level === 'warn' ? 'warn' : 'info');
          break;
        }
        case 'error': {
          runErrorText = event.message;
          if (!hadErrorMessage && !get().streamText) get().toast(event.message, 'error');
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
      await streamChat(
        {
          sessionId: state.activeSessionId,
          prompt,
          attachments: attachments.length ? attachments : undefined,
          cwd,
          mode: state.selectedMode,
          profileId: state.selectedProfile,
          model: state.selectedModel,
        },
        handleEvent,
        controller.signal,
      );
    } catch (error) {
      if (token === streamToken && !controller.signal.aborted) {
        runErrorText = (error as Error).message;
        set({ runIssue: { sessionId: get().activeSessionId, text: runErrorText } });
        get().toast(runErrorText, 'error');
        if (!get().activeSessionId) {
          set({ messages: get().messages.filter((m) => m.id !== tempId) });
        }
      }
    } finally {
      clearPending();
      if (token === streamToken) {
        const sessionId = get().activeSessionId;
        const isCurrentRun = () => token === streamToken && get().activeSessionId === sessionId;
        set({
          streaming: false,
          streamMessageId: undefined,
          streamText: '',
          streamReasoning: '',
          activeToolCalls: {},
          pendingApprovals: [],
          approvalBusyId: undefined,
        });
        streamAbort = null;
        const notifySettings = get().config;
        const notifyEn = notifySettings?.ui.locale === 'en';
        if (!controller.signal.aborted) {
          if (runErrorText || outcome === 'interrupted') {
            if (notifySettings?.notifications?.onError !== false) {
              void notifySystem(notifySettings, { kind: 'error', title: notifyEn ? 'Agent stopped' : 'Агент остановился', body: (runErrorText || interruptionText).slice(0, 240), tag: 'run-error' });
            }
          } else if (outcome === 'completed' && lastFinalReply) {
            if (notifySettings?.notifications?.onComplete !== false) {
              const plain = lastFinalReply.replace(/```[\s\S]*?```/g, ' [код] ').replace(/[*_#>`~]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
              const sessionTitle = get().session?.title || (notifyEn ? 'CodesSkal' : 'CodesSkal');
              void notifySystem(notifySettings, { kind: 'done', title: notifyEn ? `Done · ${sessionTitle}` : `Готово · ${sessionTitle}`, body: plain || (notifyEn ? 'The agent finished the task.' : 'Агент завершил задачу.'), tag: 'run-done' });
            }
          }
        }
        await get().refreshSessions();
        if (sessionId && isCurrentRun()) {
          try {
            const { session, messages } = await getJson<SessionDetail>(`/api/sessions/${encodeURIComponent(sessionId)}`);
            if (isCurrentRun()) set({ session, messages, plan: session.meta.plan ?? [], liveUsage: session.meta.usage });
          } catch (error) {
            if (isCurrentRun() && !runErrorText) get().toast((error as Error).message, 'error');
          }
        }
        const cwdNow = get().session?.cwd || get().workspaces?.current;
        if (cwdNow && isCurrentRun()) await get().refreshGit(cwdNow);
        // Automatically hand the composer queue to the next user message once cleanup is complete.
        if (isCurrentRun() && !get().streaming) {
          const [next, ...rest] = get().queuedMessages;
          if (next && (!next.sessionId || !sessionId || next.sessionId === sessionId)) {
            set({ queuedMessages: rest });
            void get().sendMessage(next.text, next.attachments);
          }
        }
      }
    }
  },

  removeQueuedMessage(id) {
    set({ queuedMessages: get().queuedMessages.filter((item) => item.id !== id) });
  },

  clearQueuedMessages() {
    set({ queuedMessages: [] });
  },

  stopStreaming() {
    const id = get().activeSessionId;
    streamToken++;
    const stoppedToken = streamToken;
    streamAbort?.abort();
    streamAbort = null;
    set({
      streaming: false,
      streamMessageId: undefined,
      streamText: '',
      streamReasoning: '',
      activeToolCalls: {},
      pendingApprovals: [],
      approvalBusyId: undefined,
    });
    if (id) {
      window.setTimeout(() => {
        if (stoppedToken === streamToken && get().activeSessionId === id && !get().streaming) {
          void get().loadSession(id).then(() => {
            // Stopping the active answer must not strand messages queued while it was running.
            const current = get();
            if (stoppedToken !== streamToken || current.streaming || current.activeSessionId !== id) return;
            const next = current.queuedMessages[0];
            if (!next || (next.sessionId && next.sessionId !== id)) return;
            set({ queuedMessages: current.queuedMessages.slice(1) });
            void current.sendMessage(next.text, next.attachments);
          }).catch(() => undefined);
        }
      }, 480);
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
    set({ approvalBusyId: id });
    try {
      await postJson(`/api/approvals/${encodeURIComponent(id)}`, { approved, remember });
      set({ pendingApprovals: get().pendingApprovals.filter((a) => a.id !== id), approvalBusyId: undefined });
    } catch (error) {
      set({ approvalBusyId: undefined });
      get().toast((error as Error).message, 'error');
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
        ...(get().activeSessionId === id ? { session: res.session } : {}),
      });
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
        ...(get().activeSessionId === id ? { session: res.session } : {}),
      });
      await get().refreshSessions();
    } catch (error) {
      get().toast((error as Error).message, 'error');
    }
  },

  async deleteSession(id) {
    try {
      await deleteJson(`/api/sessions/${encodeURIComponent(id)}`);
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
}));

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
