/**
 * SkalDeep — autonomous computer-use agent for CodesSkal.
 *
 * Pipeline (inspired by the strongest open Skydive-style agents):
 *   Frame capture + change detection → planner model (retried, timed) → tolerant JSON/stream parser
 *   → harness safety gate (independent of the model) → human approval → executor → outcome verification
 *   → working memory update → next step.
 *
 * The class is intentionally stateless with respect to the model; it depends only on a planning function
 * and a computer controller, both injectable for tests. Pure helpers live in ./skaldeep/*.
 */
import { createHash } from 'node:crypto';
import os from 'node:os';
import type {
  AppConfig, ProviderAdapter, ProviderMessage, ProviderProfile, SkalDeepAction, SkalDeepAnnotation,
  SkalDeepApprovalMode, SkalDeepFrame, SkalDeepMemoryEntry, SkalDeepMode, SkalDeepPendingApproval,
  SkalDeepRiskDecision, SkalDeepState, SkalDeepStep,
} from './types.js';
import { getActiveProfile, providerReadiness } from './config.js';
import { quickCompletion } from './agent.js';
import { ComputerController, type ScreenCapture } from './computer.js';
import { errorMessage, isAbortError, nowIso, sleep, uid } from './util.js';

export {
  normalizeAction, normalizeDecision, parseComputerDecision, parseComputerVerification,
  describeRiskAction, classifyActionRisk, parseInstantCommand, StreamLineParser, modeRuntimeNote,
} from './skaldeep/protocol.js';
export type { SkalDeepDecision, InstantCommandResult } from './skaldeep/protocol.js';
export { buildPlannerSystem, VERIFIER_SYSTEM_PROMPT } from './skaldeep/prompt.js';
export { WorkingMemory, trimHistory } from './skaldeep/memory.js';
export { AuditLog, redactAction } from './skaldeep/audit.js';

import {
  normalizeDecision, parseComputerDecision, parseComputerVerification, describeRiskAction,
  classifyActionRisk, parseInstantCommand, modeRuntimeNote, type SkalDeepDecision,
} from './skaldeep/protocol.js';
import { buildPlannerSystem, VERIFIER_SYSTEM_PROMPT } from './skaldeep/prompt.js';
import { WorkingMemory, trimHistory } from './skaldeep/memory.js';
import { AuditLog, redactAction } from './skaldeep/audit.js';

export interface SkalDeepComputer {
  configure(config: AppConfig['computer']): void;
  screenInfo(): Promise<{ width: number; height: number }>;
  capture(options?: { maxWidth?: number; quality?: number }): Promise<ScreenCapture>;
  execute(action: SkalDeepAction, options?: { signal?: AbortSignal; screen?: { width: number; height: number } }): Promise<void>;
  activeWindowTitle?(): Promise<string | undefined>;
}

export interface SkalDeepEngineOptions {
  getConfig: () => AppConfig;
  adapterFactory?: (profile: ProviderProfile) => ProviderAdapter;
  computer?: SkalDeepComputer;
}

export type SkalDeepStreamEvent = { type: 'state'; state: SkalDeepState } | { type: 'frame'; frame: SkalDeepFrame };

/** Readable, actionable failure text for the SkalDeep banner (keeps provider details but trims noise). */
function shortUserError(error: unknown): string {
  const raw = errorMessage(error).trim();
  if (!raw) return 'Неизвестная ошибка.';
  if (/aborted|abort error/i.test(raw)) return 'Операция отменена.';
  return raw.length > 700 ? `${raw.slice(0, 700)}…` : raw;
}
function hashJpeg(jpeg: Buffer): string { return createHash('sha1').update(jpeg).digest('hex'); }
function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
}

const ACTIVITY_LABELS: Record<string, { ru: string; en: string }> = {
  observing: { ru: 'Смотрю на экран', en: 'Looking at the screen' },
  planning: { ru: 'Думаю', en: 'Thinking' },
  acting: { ru: 'Действую', en: 'Acting' },
  waiting: { ru: 'Жду вас', en: 'Waiting for you' },
  verifying: { ru: 'Проверяю результат', en: 'Checking result' },
  recovering: { ru: 'Восстанавливаюсь', en: 'Recovering' },
  speaking: { ru: 'Говорит · ввод на паузе', en: 'Speaking' },
  guiding: { ru: 'Подсказываю', en: 'Guiding' },
};
export { ACTIVITY_LABELS };

export class SkalDeepEngine {
  private getConfig: () => AppConfig;
  private adapterFactory?: (profile: ProviderProfile) => ProviderAdapter;
  private computer: SkalDeepComputer;
  private listeners = new Set<(state: SkalDeepState) => void>();
  private frameListeners = new Set<(event: SkalDeepStreamEvent) => void>();
  private abort?: AbortController;
  private steerQueue: Array<{ text: string; kind: 'steer' | 'objective' }> = [];
  private directQueue: Array<{ say: string; actions: SkalDeepAction[] }> = [];
  private lastInstantScroll?: { direction: 'up' | 'down'; amount: number; at: number };
  private pendingApprovalResolve?: (decision: { approved: boolean; remember: boolean }) => void;
  private approveRemaining = false;
  private state: SkalDeepState;
  private runPromise?: Promise<void>;
  private continuous = false;
  private frameLoopToken = 0;
  private frameSeq = 0;
  private wakeWatch?: () => void;
  /** Native input is held while the voice layer speaks, so narration never lands in the target app. */
  private inputPaused = false;
  private memory = new WorkingMemory();
  private audit = new AuditLog(process.env.CODESKAL_SKALDEEP_AUDIT !== '0');

  constructor(options: SkalDeepEngineOptions) {
    this.getConfig = options.getConfig;
    this.adapterFactory = options.adapterFactory;
    this.computer = options.computer ?? new ComputerController();
    this.state = this.blankState(false);
  }

  private blankState(voice = false): SkalDeepState {
    return {
      id: uid('deep_'), status: 'idle', goal: '', steps: [], transcript: [], voice, paused: false,
      continuous: this.continuous, frameSeq: 0, frameRate: 0,
      mode: this.getConfig().computer?.mode ?? 'act',
      approvalMode: this.getConfig().computer?.approvalMode ?? 'risky',
      guards: { unchangedStreak: 0, skippedRepeats: 0 },
      activity: 'idle', memory: [], annotations: [],
    };
  }

  snapshot(): SkalDeepState { return this.state; }
  subscribe(listener: (state: SkalDeepState) => void): () => void {
    this.listeners.add(listener); listener(this.state);
    return () => this.listeners.delete(listener);
  }
  subscribeEvents(listener: (event: SkalDeepStreamEvent) => void): () => void {
    this.frameListeners.add(listener); listener({ type: 'state', state: this.state });
    return () => this.frameListeners.delete(listener);
  }

  private publish(): void {
    for (const listener of this.listeners) { try { listener(this.state); } catch { /* listener errors must not break the control loop */ } }
    for (const listener of this.frameListeners) { try { listener({ type: 'state', state: this.state }); } catch { /* ignore broken SSE clients */ } }
  }
  private emitFrame(frame: SkalDeepFrame): void {
    for (const listener of this.frameListeners) { try { listener({ type: 'frame', frame }); } catch { /* ignore broken SSE clients */ } }
  }

  private addTranscript(role: 'user' | 'assistant', text: string): void {
    const clean = text.trim();
    if (!clean) return;
    const last = this.state.transcript[this.state.transcript.length - 1];
    if (role === 'assistant' && last?.role === 'assistant' && last.text === clean) return;
    this.state.transcript = [...this.state.transcript, { role, text: clean, at: nowIso() }];
  }

  private remember(entry: SkalDeepMemoryEntry): void {
    this.memory.add(entry);
    this.state = { ...this.state, memory: this.memory.snapshot() };
  }

  /** Voice layer hook: pause native mouse/keyboard for a moment while narration is being spoken. */
  setInputPaused(paused: boolean): void {
    const next = Boolean(paused) && this.isActive() && !this.state.paused;
    if (this.inputPaused === next) return;
    this.inputPaused = next;
    this.state = { ...this.state, inputPaused: next };
    this.publish();
  }

  private async waitIfInputPaused(signal: AbortSignal): Promise<void> {
    const started = Date.now();
    // A crashed speech engine must never lock the desktop; the hold expires automatically.
    while (this.inputPaused && !signal.aborted) {
      if (Date.now() - started >= 45_000) {
        this.inputPaused = false;
        this.state = { ...this.state, inputPaused: false };
        this.publish();
        break;
      }
      await sleep(80, signal).catch(() => undefined);
    }
  }

  /** Set the current phase for the live UI without spamming transcript entries. */
  private setPhase(activity: NonNullable<SkalDeepState['activity']>, notice?: string, extra: Partial<SkalDeepState> = {}): void {
    this.state = { ...this.state, activity, notice, ...extra };
    this.publish();
  }

  private stats(extra: Partial<NonNullable<SkalDeepState['stats']>> = {}): NonNullable<SkalDeepState['stats']> {
    const base = this.state.stats ?? { steps: 0, modelCalls: 0, recoveries: 0, skippedRepeats: 0, verificationRejects: 0, startedAt: this.state.startedAt ?? nowIso() };
    return { ...base, ...extra };
  }

  /**
   * Wrap a model call with a bounded timeout and retries for transient gateway failures
   * (rate limits, overload, network reset). User-initiated aborts and schema errors are not retried.
   */
  private async resilientCompletion(
    runtime: { config: AppConfig; adapterFactory?: (profile: ProviderProfile) => ProviderAdapter },
    params: Parameters<typeof quickCompletion>[1],
    signal: AbortSignal, timeoutMs: number, attempts = 3,
  ): Promise<{ text: string; reasoning: string }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      try {
        const result = await quickCompletion(runtime, { ...params, signal: controller.signal });
        if (timedOut && !result.text.trim()) throw new Error('model timeout');
        return result;
      } catch (error) {
        if (signal.aborted) throw error;
        lastError = error;
        const message = errorMessage(error);
        const transient = timedOut || /(^|\D)(429|500|502|503|504|529)(\D|$)|timeout|timed out|overloaded|temporar|try again|rate.?limit|too many requests|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|socket|network|не удалось подключиться|превышено время|empty response|пустой ответ/i.test(message);
        if (!transient || attempt >= attempts - 1) {
          if (timedOut) throw new Error(`Модель не ответила за ${Math.round(timeoutMs / 1000)} с. Проверьте соединение с провайдером или выберите более быструю vision-модель.`);
          throw error;
        }
        const delay = Math.min(4000, 600 * Math.pow(2, attempt));
        this.setPhase('recovering', timedOut ? `Модель не ответила вовремя — пробую ещё раз (${attempt + 2}/${attempts})…` : `Провайдер временно недоступен — пробую ещё раз (${attempt + 2}/${attempts})…`, { stats: this.stats({ recoveries: this.stats().recoveries + 1 }) });
        await sleep(delay, signal).catch(() => undefined);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Модель временно недоступна.');
  }

  isActive(): boolean {
    return this.state.status === 'running' || this.state.status === 'paused' || this.state.status === 'awaiting_approval' || this.state.status === 'watching';
  }

  setContinuous(enabled: boolean): void {
    const next = Boolean(enabled);
    this.continuous = next;
    this.state = { ...this.state, continuous: next };
    if (!this.isActive()) { this.frameLoopToken++; this.publish(); return; }
    this.publish();
    if (next && this.abort) this.startFrameLoop(this.abort.signal);
    else if (!next) {
      this.frameLoopToken++;
      if (this.state.status === 'watching') this.wakeWatch?.();
    }
  }

  /** Continuous live screen stream (change-gated, fps-limited) for studio and overlay preview. */
  private startFrameLoop(signal: AbortSignal): void {
    const token = ++this.frameLoopToken;
    if (signal.aborted || !this.continuous) return;
    const config = this.getConfig();
    const fps = clampNumber(config.computer.continuousFps, 4, 1, 10);
    const interval = Math.max(80, Math.round(1000 / fps));
    const run = async (): Promise<void> => {
      let lastHash = ''; let lastEmitAt = 0; let frameCounter = 0; const startedAt = Date.now();
      while (token === this.frameLoopToken && !signal.aborted && this.continuous && ['running', 'paused', 'awaiting_approval', 'watching'].includes(this.state.status)) {
        const tickStart = Date.now();
        let capture: ScreenCapture;
        try { capture = await this.computer.capture({ maxWidth: 1152, quality: 62 }); } catch { await sleep(Math.min(1000, Math.max(interval, 250)), signal).catch(() => undefined); continue; }
        if (token !== this.frameLoopToken || signal.aborted) return;
        const hash = hashJpeg(capture.jpeg);
        const changed = hash !== lastHash;
        lastHash = hash;
        const now = Date.now();
        if (changed || now - lastEmitAt >= 1000) {
          lastEmitAt = now; frameCounter++;
          const elapsed = Math.max(1, now - startedAt);
          const frame: SkalDeepFrame = { dataUrl: capture.dataUrl, width: capture.width, height: capture.height, screenWidth: capture.screenWidth, screenHeight: capture.screenHeight, capturedAt: capture.capturedAt, changed, seq: ++this.frameSeq, intervalMs: elapsed / frameCounter };
          this.state = { ...this.state, latestScreenshot: capture.dataUrl, screen: { width: capture.screenWidth, height: capture.screenHeight }, frameSeq: frame.seq, frameRate: Number((1000 / Math.max(1, frame.intervalMs)).toFixed(1)) };
          this.emitFrame(frame);
        }
        const sleepMs = Math.max(15, interval - (Date.now() - tickStart));
        await sleep(sleepMs, signal).catch(() => undefined);
      }
    };
    void run();
  }

  async start(goal: string, options: { voice?: boolean; continuous?: boolean; mode?: SkalDeepMode } = {}): Promise<SkalDeepState> {
    const cleanGoal = goal.trim();
    if (!cleanGoal) throw new Error('Опишите цель для SkalDeep.');
    if (this.isActive()) throw new Error('SkalDeep уже выполняет задачу. Остановите текущую или дождитесь завершения.');
    const config = this.getConfig();
    const profile = getActiveProfile(config);
    const readiness = providerReadiness(profile);
    if (!readiness.ready) throw new Error(`Модель не готова: ${readiness.reason} Откройте Настройки → Модель и провайдеры.`);
    const visionModel = profile.visionModel || profile.model;
    if (!visionModel) throw new Error('Не указана vision-модель для SkalDeep. Настройте её в карточке провайдера.');
    this.continuous = options.continuous ?? Boolean(config.computer.continuous);
    this.steerQueue = []; this.directQueue = []; this.lastInstantScroll = undefined;
    this.pendingApprovalResolve = undefined; this.approveRemaining = false; this.wakeWatch = undefined;
    this.frameSeq = 0; this.memory.clear(); this.inputPaused = false;
    const initial = this.blankState(options.voice ?? true);
    initial.status = 'running'; initial.goal = cleanGoal; initial.startedAt = nowIso();
    initial.transcript = [{ role: 'user', text: cleanGoal, at: nowIso() }];
    initial.continuous = this.continuous;
    initial.mode = options.mode && ['act', 'dry-run', 'guide'].includes(options.mode) ? options.mode : (config.computer.mode ?? 'act');
    initial.approvalMode = config.computer.approvalMode ?? 'risky';
    initial.guards = { unchangedStreak: 0, skippedRepeats: 0, repeatedActions: 0 };
    initial.activity = 'observing'; initial.notice = 'Делаю первый снимок экрана…';
    initial.stats = { steps: 0, modelCalls: 0, recoveries: 0, skippedRepeats: 0, verificationRejects: 0, startedAt: initial.startedAt!, tokensIn: 0, tokensOut: 0 };
    initial.memory = []; initial.annotations = [];
    this.state = initial;
    this.remember({ at: nowIso(), kind: 'note', text: `Цель: ${cleanGoal}` });
    this.audit.write({ runId: initial.id, kind: 'run-start', data: { goal: cleanGoal, model: visionModel, mode: initial.mode, approvalMode: initial.approvalMode, continuous: this.continuous } });
    this.abort = new AbortController();
    this.publish();
    const signal = this.abort.signal;
    if (this.continuous) this.startFrameLoop(signal);
    this.runPromise = this.runLoop(config, profile, visionModel, cleanGoal, signal).catch((error) => {
      this.frameLoopToken++;
      if (signal.aborted || this.state.status === 'stopped') return;
      this.inputPaused = false;
      this.state = { ...this.state, status: 'error', error: shortUserError(error), finishedAt: nowIso(), activity: 'idle', notice: undefined, inputPaused: false };
      this.audit.write({ runId: this.state.id, kind: 'run-end', data: { status: 'error', error: this.state.error } });
      this.publish();
    });
    return this.state;
  }

  steer(text: string): boolean {
    const clean = text.trim();
    if (!clean) return false;
    if (!this.isActive()) return false;
    // While a safety confirmation is pending, a spoken/text "да"/"нет" is an answer to that prompt, not a new objective.
    if (this.state.status === 'awaiting_approval' && this.state.pendingApproval) {
      const answer = clean.toLowerCase().replace(/[.!?,…;:]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (/^(да|да конечно|да разреши|да разрешаю|да подтверждаю|да всегда|всегда разрешай|всегда можно|разрешить|разрешаю|подтверждаю|подтверди|подтвердить|делай|давай|можно|конечно|ок|окей|хорошо|agree|approve|allow|yes|yes please|yes always|always allow|always|sure|ok|okay|confirm|go ahead)$/.test(answer)) {
        this.addTranscript('user', clean);
        this.audit.write({ runId: this.state.id, kind: 'approval', data: { via: 'text', approved: true } });
        this.resolveApproval(true, /всегда|в дальнейшем|always|always here|always allow/.test(answer));
        return true;
      }
      if (/^(нет|нет не надо|нет спасибо|не разрешать|не надо|не нужно|не хочу|откажи|отклонить|отклоняю|отменить|отмена|стоп|reject|deny|no|no thanks|cancel|don't|do not|stop)$/.test(answer)) {
        this.addTranscript('user', clean);
        this.audit.write({ runId: this.state.id, kind: 'approval', data: { via: 'text', approved: false } });
        this.resolveApproval(false, false);
        return true;
      }
    }
    // A short "продолжай / continue" while paused resumes it; other guidance resumes with the new course applied.
    if (this.state.status === 'paused') {
      const resume = parseInstantCommand(clean, this.lastInstantScroll);
      if (resume?.control === 'stop') { this.addTranscript('user', clean); this.stop(); return true; }
      this.addTranscript('user', clean);
      if (resume?.control === 'resume') {
        this.resume();
        this.addTranscript('assistant', resume.say || 'Продолжаю.');
        this.remember({ at: nowIso(), kind: 'steer', text: `Пользователь: ${clean}` });
        this.publish();
        return true;
      }
      this.steerQueue.push({ text: clean, kind: 'steer' });
      this.remember({ at: nowIso(), kind: 'steer', text: `Новое указание: ${clean}` });
      this.resume();
      return true;
    }
    const watching = this.state.status === 'watching';
    this.addTranscript('user', clean);
    this.remember({ at: nowIso(), kind: 'steer', text: `Пользователь: ${clean}` });
    this.audit.write({ runId: this.state.id, kind: 'steer', data: { text: clean.slice(0, 240), watching } });
    // Instant grammar: short deterministic commands never wait for the LLM. They still pass the safety gate.
    if (this.state.status === 'running') {
      const instant = parseInstantCommand(clean, this.lastInstantScroll);
      if (instant?.control === 'pause') { this.pause(); this.addTranscript('assistant', instant.say || 'Пауза.'); this.publish(); return true; }
      if (instant?.control === 'resume') { this.resume(); this.addTranscript('assistant', instant.say || 'Продолжаю.'); this.publish(); return true; }
      if (instant?.control === 'stop') { this.stop(); return true; }
      if (instant?.actions?.length) {
        this.directQueue.push({ say: instant.say || 'Выполняю команду.', actions: instant.actions });
        if (instant.scroll) this.lastInstantScroll = { ...instant.scroll, at: Date.now() };
        this.publish();
        return true;
      }
    }
    this.steerQueue.push({ text: clean, kind: watching ? 'objective' : 'steer' });
    this.publish();
    if (watching) this.wakeWatch?.();
    return true;
  }

  pause(): void {
    if (this.state.status === 'running') {
      this.state = { ...this.state, status: 'paused', paused: true, activity: 'waiting', notice: 'Пауза — нажмите «Продолжить» или скажите «продолжай».' };
      this.publish();
    }
  }
  resume(): void {
    if (this.state.status === 'paused') {
      this.state = { ...this.state, status: 'running', paused: false, activity: 'observing', notice: undefined, guards: { ...(this.state.guards ?? { unchangedStreak: 0, skippedRepeats: 0 }), unchangedStreak: 0 } };
      this.publish();
    }
  }
  stop(): void {
    if (!this.isActive()) return;
    this.frameLoopToken++;
    const pending = this.pendingApprovalResolve;
    this.pendingApprovalResolve = undefined;
    pending?.({ approved: false, remember: false });
    this.abort?.abort();
    this.wakeWatch?.();
    this.inputPaused = false;
    this.state = { ...this.state, status: 'stopped', paused: false, pendingApproval: undefined, inputPaused: false, activity: 'idle', notice: undefined, finishedAt: nowIso(), summary: this.state.summary || 'Остановлено пользователем.' };
    this.audit.write({ runId: this.state.id, kind: 'run-end', data: { status: 'stopped' } });
    this.publish();
  }
  async reset(): Promise<void> {
    if (this.isActive()) { this.stop(); await this.runPromise?.catch(() => undefined); }
    this.frameLoopToken++;
    const voice = this.state.voice;
    this.state = this.blankState(voice);
    this.steerQueue = []; this.directQueue = []; this.lastInstantScroll = undefined;
    this.pendingApprovalResolve = undefined; this.approveRemaining = false; this.wakeWatch = undefined; this.inputPaused = false;
    this.memory.clear(); this.state.memory = []; this.state.annotations = [];
    this.publish();
  }
  /** Switch act / dry-run / guide while idle or mid-run. Takes effect on the next step. */
  setMode(mode: SkalDeepMode): void {
    if (!['act', 'dry-run', 'guide'].includes(mode)) return;
    this.state = { ...this.state, mode }; this.publish();
  }
  /** Human answer to the pending safety confirmation. Returns false when nothing was pending. */
  resolveApproval(approved: boolean, remember = false): boolean {
    const resolve = this.pendingApprovalResolve;
    if (!resolve) return false;
    this.pendingApprovalResolve = undefined;
    if (approved && remember) this.approveRemaining = true;
    resolve({ approved, remember: remember && approved });
    return true;
  }
  /** Historical audit trail for diagnostics (not shown by default). */
  recentAudit(limit = 100): ReturnType<AuditLog['readRecent']> { return this.audit.readRecent(limit); }

  private async waitIfPaused(signal: AbortSignal): Promise<void> {
    while (this.state.paused && !signal.aborted) await sleep(140, signal).catch(() => undefined);
  }
  private async waitForObjective(signal: AbortSignal): Promise<string | undefined> {
    while (!signal.aborted && this.continuous && this.state.status === 'watching') {
      if (this.steerQueue.length) return this.steerQueue.shift()!.text;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', finish);
          if (this.wakeWatch === finish) this.wakeWatch = undefined; resolve();
        };
        const timer = setTimeout(finish, 120);
        this.wakeWatch = finish;
        signal.addEventListener('abort', finish, { once: true });
      });
    }
    return undefined;
  }
  private async waitForApproval(step: SkalDeepStep, gate: SkalDeepRiskDecision, signal: AbortSignal): Promise<{ approved: boolean; remember: boolean }> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (decision: { approved: boolean; remember: boolean }) => {
        if (settled) return; settled = true;
        signal.removeEventListener('abort', onAbort);
        if (this.pendingApprovalResolve === finish) this.pendingApprovalResolve = undefined;
        this.state = { ...this.state, pendingApproval: undefined, ...(signal.aborted || this.state.status !== 'awaiting_approval' ? {} : { status: 'running', activity: 'acting' as const }) };
        this.audit.write({ runId: this.state.id, step: step.index, kind: 'approval', data: { approved: decision.approved, remember: decision.remember, title: gate.title } });
        this.publish();
        resolve(decision);
      };
      const onAbort = () => finish({ approved: false, remember: false });
      const approval: SkalDeepPendingApproval = { id: uid('approval_'), title: gate.title, detail: gate.detail, reason: gate.reason, risk: gate.risk, actions: step.actions, requestedAt: nowIso() };
      this.pendingApprovalResolve = finish;
      this.state = { ...this.state, status: 'awaiting_approval', pendingApproval: approval, paused: false, activity: 'waiting', notice: gate.title, lastRisk: gate };
      signal.addEventListener('abort', onAbort, { once: true });
      this.publish();
    });
  }

  /** Independent verifier pass: fresh screenshot + strict JSON verdict, with retries for transient errors. */
  private async verifyResult(runtime: { config: AppConfig; adapterFactory?: (profile: ProviderProfile) => ProviderAdapter }, profile: ProviderProfile, visionModel: string, goal: string, proposed: string, signal: AbortSignal): Promise<NonNullable<SkalDeepState['verification']>> {
    const checkedAt = nowIso();
    try {
      await sleep(450, signal);
      if (signal.aborted) return { status: 'inconclusive', note: 'Проверка отменена.', checkedAt };
      const capture = await this.computer.capture({ maxWidth: 1368, quality: 72 });
      if (signal.aborted) return { status: 'inconclusive', note: 'Проверка отменена.', checkedAt };
      this.state = { ...this.state, latestScreenshot: capture.dataUrl, screen: { width: capture.screenWidth, height: capture.screenHeight } };
      this.publish();
      const result = await this.resilientCompletion(runtime, {
        profile, model: visionModel, system: VERIFIER_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: `Цель пользователя: «${goal}»\nПредлагаемый итог: «${proposed.slice(0, 1200)}»\n\nОцени достижение цели по приложенному свежему скриншоту. Верни только JSON.`, parts: [{ type: 'image', dataUrl: capture.dataUrl, mimeType: 'image/jpeg', alt: 'Скриншот для проверки результата' }] }],
        maxTokens: 360, temperature: 0, purpose: 'computer',
      }, signal, 30_000, 2);
      if (signal.aborted) return { status: 'inconclusive', note: 'Проверка отменена.', checkedAt };
      const verdict = parseComputerVerification(result.text);
      if (!verdict) return { status: 'inconclusive', note: 'Контролёр ответил не по схеме — принимаю итог агента.', checkedAt };
      this.audit.write({ runId: this.state.id, kind: 'verify', data: { done: verdict.done, reason: verdict.reason?.slice(0, 200) } });
      return verdict.done ? { status: 'verified', note: verdict.reason || 'Результат подтверждён свежим скриншотом.', checkedAt } : { status: 'rejected', note: verdict.reason || 'На свежем скриншоте результат пока не виден.', checkedAt };
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return { status: 'inconclusive', note: 'Проверка отменена.', checkedAt };
      return { status: 'inconclusive', note: `Проверка недоступна: ${shortUserError(error)}`, checkedAt };
    }
  }

  /** Execute an instant voice/text command locally; still subject to safety confirmation. */
  private async executeDirectCommand(direct: { say: string; actions: SkalDeepAction[] }, signal: AbortSignal): Promise<string> {
    const started = Date.now();
    let screen = this.state.screen ?? { width: 1920, height: 1080 };
    try { screen = await this.computer.screenInfo(); } catch { /* use last known size */ }
    const step: SkalDeepStep = { index: this.state.steps.length + 1, at: nowIso(), thought: 'Мгновенная команда: выполнена локально, без обращения к модели.', say: direct.say, actions: direct.actions, executed: [], screenSize: screen, seq: Date.now() };
    this.state.steps = [...this.state.steps, step];
    this.addTranscript('assistant', direct.say);
    this.setPhase('acting', direct.say);
    // Safety gate for instant commands too (Freefall-style): confirm risky direct commands unless approval is off/remembered.
    const mode = this.state.mode ?? 'act';
    const approvalMode = this.state.approvalMode ?? 'risky';
    if (mode === 'act' && approvalMode !== 'off' && !this.approveRemaining) {
      const gate = classifyActionRisk(direct.actions, approvalMode, direct.say);
      if (gate.risky) {
        const answer = await this.waitForApproval(step, gate, signal);
        if (!answer.approved) {
          step.error = `Отклонено пользователем: ${gate.title.toLowerCase()}.`;
          this.state.steps = this.state.steps.map((item) => (item.index === step.index ? { ...item, error: step.error, durationMs: Date.now() - started } : item));
          this.remember({ at: nowIso(), step: step.index, kind: 'outcome', text: `Мгновенная команда отклонена: ${gate.title}`, ok: false });
          this.publish();
          return `Мгновенная команда пользователя «${direct.say}» отклонена пользователем.`;
        }
      }
    }
    const executed: SkalDeepAction[] = [];
    for (const action of direct.actions) {
      if (signal.aborted) break;
      await this.waitIfPaused(signal); await this.waitIfInputPaused(signal);
      if (signal.aborted) break;
      if (mode !== 'act') { executed.push(action); if (action.x !== undefined && action.y !== undefined) step.pointer = { x: action.x, y: action.y }; }
      else {
        try {
          await this.computer.execute(action, { signal, screen });
          executed.push(action);
          if (action.x !== undefined && action.y !== undefined) step.pointer = { x: action.x, y: action.y };
        } catch (error) {
          if (signal.aborted || isAbortError(error)) break;
          step.error = errorMessage(error);
        }
      }
      this.state.steps = this.state.steps.map((item) => (item.index === step.index ? { ...item, executed: [...executed], pointer: step.pointer, error: step.error } : item));
      this.state.pointer = step.pointer ?? this.state.pointer;
      this.publish();
      if (step.error) break;
    }
    this.state.steps = this.state.steps.map((item) => (item.index === step.index ? { ...item, executed, pointer: step.pointer, durationMs: Date.now() - started, error: step.error } : item));
    this.remember({ at: nowIso(), step: step.index, kind: 'action', text: `Мгновенная команда: ${direct.say} → ${executed.map((a) => a.type).join(', ') || 'нет действий'}`, ok: !step.error });
    this.audit.write({ runId: this.state.id, step: step.index, kind: 'action', data: { instant: true, actions: executed.map((a) => ({ type: a.type, text: a.text ? redactAction(a.text) : undefined, x: a.x, y: a.y, key: a.key, keys: a.keys })), error: step.error } });
    this.publish();
    return step.error
      ? `Мгновенная команда пользователя «${direct.say}» не выполнилась: ${step.error}. Проверь состояние экрана.`
      : `Мгновенная команда пользователя «${direct.say}» уже выполнена локально без модели. Не повторяй её; проверь новый скриншот.`;
  }

  /**
   * Main control loop. One phase = goal execution until finish / max steps. In continuous mode the engine
   * then stays in "watching" with the live feed until a new objective arrives or it is stopped.
   */
  private async runLoop(config: AppConfig, profile: ProviderProfile, visionModel: string, initialGoal: string, signal: AbortSignal): Promise<void> {
    const maxSteps = clampNumber(config.computer.maxSteps, 30, 1, 80);
    this.computer.configure(config.computer);
    const screen = await this.computer.screenInfo();
    const runtime = { config, adapterFactory: this.adapterFactory };
    const extraInstructions = config.computer.instructions?.trim();
    let goal = initialGoal;

    while (!signal.aborted) {
      const history: ProviderMessage[] = [];
      let consecutiveInvalid = 0;
      let phaseEnded = false;
      let summary = '';
      let verificationRejects = 0;
      let pendingHashCheck: string | undefined;
      let lastSignature = '';
      let unchangedStreak = 0;
      let skippedRepeats = this.state.guards?.skippedRepeats ?? 0;
      const extraNotes: string[] = [];
      const repeatWindow: string[] = [];

      for (let phaseStep = 0; phaseStep < maxSteps; phaseStep++) {
        await this.waitIfPaused(signal);
        if (signal.aborted) return;
        await this.waitIfInputPaused(signal);
        if (signal.aborted) return;
        if (phaseStep > 0 && config.computer.stepDelayMs > 0) await sleep(config.computer.stepDelayMs, signal).catch(() => undefined);
        if (signal.aborted) return;
        const stepMode: SkalDeepMode = this.state.mode ?? config.computer.mode ?? 'act';
        const approvalMode: SkalDeepApprovalMode = this.state.approvalMode ?? config.computer.approvalMode ?? 'risky';

        // Instant (zero-LLM) commands queued by steer() execute immediately, even mid-task.
        if (this.directQueue.length) {
          const direct = this.directQueue.shift()!;
          await this.waitIfPaused(signal); if (signal.aborted) return;
          await this.waitIfInputPaused(signal); if (signal.aborted) return;
          this.setPhase('acting', direct.say);
          const note = await this.executeDirectCommand(direct, signal);
          if (signal.aborted) return;
          extraNotes.push(note); pendingHashCheck = undefined; lastSignature = ''; unchangedStreak = 0;
          this.state = { ...this.state, guards: { unchangedStreak: 0, skippedRepeats, lastScreenChanged: undefined } };
          this.publish();
          phaseStep--;
          continue;
        }

        // 1. Observe: fresh frame + change detection + active-window context.
        this.setPhase('observing', 'Смотрю на экран…');
        let capture: ScreenCapture;
        try { capture = await this.computer.capture({ maxWidth: 1368, quality: 72 }); } catch (error) { if (signal.aborted) return; throw new Error(`Не удалось получить скриншот экрана: ${errorMessage(error)}`); }
        if (signal.aborted) return;
        const foregroundTitle = await this.computer.activeWindowTitle?.().catch(() => undefined);
        const screenNote = foregroundTitle ? `\n\nСейчас на переднем плане окно: «${foregroundTitle}».` : '';
        this.state = { ...this.state, latestScreenshot: capture.dataUrl, screen: { width: capture.screenWidth, height: capture.screenHeight }, activeWindow: foregroundTitle };
        if (stepMode !== 'act') { pendingHashCheck = undefined; lastSignature = ''; }

        // 2. Progress control: compare the fresh frame with the one before the previous real action.
        let guardNote = '';
        if (pendingHashCheck) {
          const changed = hashJpeg(capture.jpeg) !== pendingHashCheck;
          pendingHashCheck = undefined;
          unchangedStreak = changed ? 0 : unchangedStreak + 1;
          this.state = { ...this.state, guards: { unchangedStreak, skippedRepeats, lastScreenChanged: changed } };
          const changedNote = changed ? 'Экран изменился после предыдущего действия.' : (unchangedStreak >= 4 ? 'Экран не меняется уже 4 шага подряд.' : `После предыдущего действия экран не изменился (${unchangedStreak} из 4).`);
          if (phaseStep > 0) this.remember({ at: nowIso(), step: this.state.steps.length, kind: 'outcome', text: changedNote, ok: changed ? true : undefined });
          if (!changed) guardNote = `\n\n[Контроль прогресса] После предыдущего действия экран не изменился (${unchangedStreak} из 4). Не повторяй то же самое вслепую: проверь координаты, наведи курсор для подсветки, нажми ESC или выбери другой способ.`;
        }
        this.publish();
        if (unchangedStreak >= 4 && !this.state.paused && stepMode === 'act') {
          this.state = { ...this.state, status: 'paused', paused: true, activity: 'waiting', notice: 'Экран не меняется уже 4 шага подряд — задача на паузе.' };
          this.addTranscript('assistant', 'Экран не меняется уже 4 шага подряд — ставлю задачу на паузу. Проверьте окно и нажмите «Продолжить» или дайте новое указание.');
          this.remember({ at: nowIso(), kind: 'outcome', text: 'Пауза: экран не менялся 4 шага подряд', ok: false });
          this.publish();
          await this.waitIfPaused(signal); if (signal.aborted) return;
          unchangedStreak = 0; lastSignature = '';
          this.state = { ...this.state, guards: { unchangedStreak: 0, skippedRepeats, lastScreenChanged: undefined } };
          guardNote = '\n\n[Контроль прогресса] Пользователь возобновил задачу после паузы из-за отсутствия изменений. Сделай свежую попытку другим способом: возможно, стоит изменить масштаб, прокрутить, нажать ESC или кликнуть по другому элементу.';
          try { capture = await this.computer.capture({ maxWidth: 1368, quality: 72 }); this.state = { ...this.state, latestScreenshot: capture.dataUrl, screen: { width: capture.screenWidth, height: capture.screenHeight } }; } catch { /* keep previous frame */ }
          this.publish();
        }

        // 3. Plan: assemble context (instruction + memory + steering + scan history) and call the model with resilience.
        const steering = this.steerQueue.splice(0).map((item) => item.text);
        const memoryNote = this.memory.format(12);
        const historyNote = phaseStep === 0 ? `Цель пользователя: «${goal}»\n\nЭто твой первый скриншот в этом этапе. Реши, что делать дальше.` : `Шаг ${phaseStep + 1}. Вот новый скриншот — проверь результат предыдущих действий и продолжай.`;
        const steerNote = steering.length ? `\n\nНовые указания пользователя (учти их в первую очередь):\n${steering.map((text) => `- ${text}`).join('\n')}` : '';
        const extraNote = extraNotes.length ? `\n\n${extraNotes.splice(0).join('\n')}` : '';
        history.push({ role: 'user', content: `${historyNote}${screenNote}${steerNote}${guardNote}${extraNote}${memoryNote}\nВерни только JSON по схеме.`, parts: [{ type: 'image', dataUrl: capture.dataUrl, mimeType: 'image/jpeg', alt: 'Скриншот рабочего стола' }] });
        trimHistory(history, 2, 20);

        const startedStep = Date.now();
        let result: { text: string; reasoning: string };
        this.setPhase('planning', phaseStep === 0 ? 'Думаю, с чего начать…' : 'Думаю над следующим шагом…', { stats: this.stats({ modelCalls: this.stats().modelCalls + 1 }) });
        this.audit.write({ runId: this.state.id, step: this.state.steps.length + 1, kind: 'model', data: { model: visionModel, phaseStep: phaseStep + 1, history: history.length } });
        const stepTimeoutMs = Math.max(15_000, Math.min(180_000, Number((config.computer as { modelTimeoutMs?: number }).modelTimeoutMs) || 50_000));
        try {
          result = await this.resilientCompletion(runtime, { profile, model: visionModel, system: buildPlannerSystem(stepMode, screen, extraInstructions ?? '', process.platform, `${os.type()} ${os.release()}`), messages: history, maxTokens: 1200, temperature: 0.1, purpose: 'computer' }, signal, stepTimeoutMs);
        } catch (error) { if (signal.aborted || isAbortError(error)) return; throw error; }
        if (signal.aborted) return;
        const usage = (result as { usage?: { inputTokens?: number; outputTokens?: number } }).usage;
        if (usage) this.state = { ...this.state, stats: this.stats({ tokensIn: (this.stats().tokensIn ?? 0) + (usage.inputTokens ?? 0), tokensOut: (this.stats().tokensOut ?? 0) + (usage.outputTokens ?? 0) }) };

        // 4. Parse: tolerate dialect variations and malformed JSON; retry once in-place.
        const parsed = parseComputerDecision(result.text);
        if (!parsed.decision) {
          consecutiveInvalid++;
          history.push({ role: 'assistant', content: result.text.slice(0, 1600) });
          if (consecutiveInvalid >= 2) throw new Error(`${parsed.error || 'Модель вернула ответ не в формате JSON.'} Проверьте, что выбрана модель с поддержкой изображений и инструкций.`);
          history.push({ role: 'user', content: 'Ответ не является корректным JSON. Верни СТРОГО один JSON-объект вида {"thought":"...","say":"...","actions":[...]} без markdown и комментариев.' });
          this.setPhase('recovering', 'Модель ответила не по формату — прошу повторить…');
          continue;
        }
        consecutiveInvalid = 0;
        const decision: SkalDeepDecision = parsed.decision;
        if (decision.actions.length === 0) decision.actions = [{ type: 'wait', amount: 300 }];
        history.push({ role: 'assistant', content: JSON.stringify({ thought: decision.thought, say: decision.say, actions: decision.actions }).slice(0, 1800) });

        const step: SkalDeepStep = { index: this.state.steps.length + 1, at: nowIso(), thought: decision.thought || undefined, say: decision.say || undefined, actions: decision.actions, executed: [], screenSize: { width: capture.screenWidth, height: capture.screenHeight }, seq: Date.now() };
        const pointerAction = decision.actions.find((action) => typeof action.x === 'number' && typeof action.y === 'number');
        if (pointerAction) step.pointer = { x: pointerAction.x!, y: pointerAction.y! };
        // Annotations for the studio stage: guide draws a persistent target ring + explanation,
        // dry-run marks every planned coordinate, act briefly highlights the chosen target.
        const stamp = Date.now();
        const annotations: SkalDeepAnnotation[] = [];
        if (pointerAction && pointerAction.x !== undefined && pointerAction.y !== undefined) {
          if (stepMode === 'guide') {
            annotations.push({ id: `guide-${step.index}`, kind: 'circle', x: pointerAction.x, y: pointerAction.y, w: 92, color: 'accent' });
            annotations.push({ id: `guide-label-${step.index}`, kind: 'text', x: clampNumber(pointerAction.x, 500, 120, 1000), y: clampNumber((pointerAction.y ?? 500) - 95, 500, 0, 1000), text: decision.say || 'Нажмите здесь', expiresAt: new Date(stamp + 60_000).toISOString() });
          } else if (stepMode === 'dry-run') {
            annotations.push({ id: `plan-${step.index}`, kind: 'rect', x: clampNumber((pointerAction.x ?? 500) - 45, 0, 0, 940), y: clampNumber((pointerAction.y ?? 500) - 30, 0, 0, 960), w: 90, h: 60, expiresAt: new Date(stamp + 15_000).toISOString() });
            annotations.push({ id: `plan-label-${step.index}`, kind: 'text', x: clampNumber(pointerAction.x ?? 500, 500, 140, 1000), y: clampNumber((pointerAction.y ?? 500) - 95, 500, 0, 1000), text: `${step.index}. ${describeRiskAction(pointerAction)}`, expiresAt: new Date(stamp + 15_000).toISOString() });
          } else {
            annotations.push({ id: `act-${step.index}`, kind: 'circle', x: pointerAction.x, y: pointerAction.y, w: 80, expiresAt: new Date(stamp + 2200).toISOString() });
          }
        }
        if (annotations.length) this.state = { ...this.state, annotations: [...(this.state.annotations ?? []).filter((item) => !item.expiresAt || Date.parse(item.expiresAt) > stamp).slice(-6), ...annotations] };
        this.state.steps = [...this.state.steps, step];
        if (decision.say) this.addTranscript('assistant', decision.say);
        this.state.pointer = step.pointer;
        this.setPhase(stepMode === 'guide' ? 'guiding' : 'acting', decision.say || decision.thought || undefined);

        // 5. Safety classification runs before any input and is reflected in the timeline.
        const actionable = decision.actions.filter((action) => !['wait', 'say', 'finish', 'inspect'].includes(action.type));
        const signature = JSON.stringify(actionable.map((action) => ({ t: action.type, x: action.x, y: action.y, toX: action.toX, toY: action.toY, text: action.text, key: action.key, keys: action.keys, direction: action.direction, amount: action.amount })));
        const hasFinish = decision.actions.some((action) => action.type === 'finish');
        const gate = classifyActionRisk(decision.actions, approvalMode, `${decision.thought} ${decision.say}`.trim());
        if (stepMode === 'act' && actionable.length > 0 && gate.risky) {
          step.policy = { risky: true, title: gate.title, reason: gate.reason };
          this.remember({ at: nowIso(), step: step.index, kind: 'note', text: `Проверка безопасности: ${gate.title} — ${gate.detail}` });
        }

        // 6. Anti-loop: skip the exact same input when the previous identical attempt changed nothing; pause after too many repeats.
        if (stepMode === 'act' && actionable.length > 0 && !hasFinish && unchangedStreak >= 1 && signature === lastSignature) {
          skippedRepeats++;
          step.error = 'Защита от циклов: то же действие уже не изменило экран — попробуй другой способ или другую точку.';
          this.state = { ...this.state, guards: { unchangedStreak, skippedRepeats, lastScreenChanged: false, repeatedActions: repeatWindow.length }, stats: this.stats({ skippedRepeats }) };
          this.state.steps = this.state.steps.map((item) => (item.index === step.index ? { ...item, error: step.error, durationMs: Date.now() - startedStep } : item));
          if (decision.say) this.addTranscript('assistant', 'Экран не изменился от прошлого действия — пробую иначе.');
          this.remember({ at: nowIso(), step: step.index, kind: 'outcome', text: `Повтор пропущен: ${actionable.map(describeRiskAction).join(', ')}`, ok: false });
          this.publish();
          history.push({ role: 'user', content: `[Защита от циклов] Действие ${actionable.map(describeRiskAction).join(' · ')} не выполнено, потому что точно такое же действие только что не изменило экран. Не повторяй его: выбери другой элемент, прокрути, нажми ESC, наведи указатель или проверь координаты. Верни следующий JSON.` });
          continue;
        }
        repeatWindow.push(signature); if (repeatWindow.length > 8) repeatWindow.shift();

        // 7. Human approval gate.
        let rejectedByUser = false;
        let verificationContinues = false;
        if (stepMode === 'act' && approvalMode !== 'off' && !this.approveRemaining && actionable.length > 0 && gate.risky) {
          this.setPhase('waiting', 'Жду вашего подтверждения…');
          const answer = await this.waitForApproval(step, gate, signal);
          if (signal.aborted) return;
          if (!answer.approved) {
            rejectedByUser = true;
            step.error = `Отклонено пользователем: ${gate.title.toLowerCase()}. Действие не выполнено.`;
            this.addTranscript('assistant', 'Действие отклонено пользователем.');
            this.state.steps = this.state.steps.map((item) => (item.index === step.index ? { ...item, error: step.error, durationMs: Date.now() - startedStep } : item));
            this.remember({ at: nowIso(), step: step.index, kind: 'outcome', text: `Отклонено пользователем: ${gate.title}`, ok: false });
            this.publish();
            history.push({ role: 'user', content: `Пользователь отклонил действие (${gate.detail || gate.title}). Не выполняй его. Предложи безопасную альтернативу или заверши finish с пояснением.` });
          }
        }
        if (rejectedByUser) continue;

        // 8. Act: execute actions one by one with pause/input-hold checks between them; say/finish handled last.
        const executed: SkalDeepAction[] = [];
        let finishedThisStep = false;
        let inspectNote: string | undefined;
        for (const action of decision.actions) {
          if (signal.aborted) break;
          await this.waitIfPaused(signal); if (signal.aborted) break;
          await this.waitIfInputPaused(signal); if (signal.aborted) break;
          if (action.type === 'inspect') {
            const w = clampNumber(action.w, 500, 20, 1000); const h = clampNumber(action.h, 500, 20, 1000);
            const cx = clampNumber(action.x, 500, 0, 1000); const cy = clampNumber(action.y, 500, 0, 1000);
            inspectNote = `[Осмотр области] Модель попросила присмотреться к области около (${cx}, ${cy}) размером ${w}×${h} на сетке 0..1000. Текущий скриншот уже весь экран; при необходимости увеличь детали мысленно или используй zoom через Ctrl+plus.`;
            executed.push(action);
            continue;
          }
          if (action.type === 'move' && (action.x === -1 || action.y === -1)) { executed.push(action); continue; }
          if (action.type === 'finish') {
            const proposed = (action.summary || decision.say || decision.thought || 'Задача выполнена.').trim();
            if (stepMode === 'act' && config.computer.verifyFinish !== false && verificationRejects < 2) {
              this.setPhase('verifying', 'Проверяю результат по свежему снимку экрана…');
              const verdict = await this.verifyResult(runtime, profile, visionModel, goal, proposed, signal);
              if (signal.aborted) return;
              this.state = { ...this.state, verification: verdict };
              if (verdict.status === 'rejected') {
                verificationRejects++;
                this.addTranscript('assistant', `Проверяю результат: ${verdict.note || 'на экране пока не видно, что цель достигнута'}`);
                this.state.steps = this.state.steps.map((item) => (item.index === step.index ? { ...item, durationMs: Date.now() - startedStep } : item));
                this.remember({ at: nowIso(), step: step.index, kind: 'note', text: `Контролёр: ${verdict.note || 'результат пока не виден'}` });
                this.publish();
                history.push({ role: 'user', content: `[Проверка результата] Контролёр посмотрел свежий скриншот и считает, что цель пока НЕ достигнута: ${verdict.note || 'результат не виден на экране'}. Продолжай работу и не вызывай finish, пока результат не появится на экране.` });
                verificationContinues = true;
                break;
              }
            } else if (stepMode === 'act' && config.computer.verifyFinish !== false && verificationRejects >= 2) {
              this.state = { ...this.state, verification: { status: 'inconclusive', note: 'Контролёр дважды попросил продолжить; завершаю по итогу агента.', checkedAt: nowIso() } };
            }
            summary = proposed; this.addTranscript('assistant', summary); executed.push(action); finishedThisStep = true; phaseEnded = true; break;
          }
          if (action.type === 'say') { if (action.text) this.addTranscript('assistant', action.text); executed.push(action); continue; }
          if (stepMode !== 'act') {
            executed.push(action);
            if (action.x !== undefined && action.y !== undefined) { step.pointer = { x: action.x, y: action.y }; this.state.pointer = step.pointer; }
            if (stepMode === 'guide' && action.x !== undefined && action.y !== undefined && !finishedThisStep) {
              summary = (decision.say || action.reason || `Подсказка: обратите внимание на элемент в точке (${action.x}, ${action.y}).`).trim();
              this.addTranscript('assistant', summary); finishedThisStep = true; phaseEnded = true; break;
            }
          } else {
            try {
              await this.computer.execute(action, { signal, screen: { width: capture.screenWidth, height: capture.screenHeight } });
              executed.push(action);
              if (action.x !== undefined && action.y !== undefined) { step.pointer = { x: action.x, y: action.y }; this.state.pointer = step.pointer; }
              this.remember({ at: nowIso(), step: step.index, kind: 'action', text: `${describeRiskAction(action)} — выполнено`, ok: true });
              this.audit.write({ runId: this.state.id, step: step.index, kind: 'action', data: { type: action.type, x: action.x, y: action.y, toX: action.toX, toY: action.toY, key: action.key, keys: action.keys, text: action.text ? redactAction(action.text) : undefined, ok: true } });
            } catch (error) {
              if (signal.aborted || isAbortError(error)) break;
              step.error = errorMessage(error);
              this.remember({ at: nowIso(), step: step.index, kind: 'action', text: `${describeRiskAction(action)} — ошибка: ${step.error}`, ok: false });
              this.audit.write({ runId: this.state.id, step: step.index, kind: 'action', data: { type: action.type, ok: false, error: step.error } });
            }
          }
          this.state.steps = this.state.steps.map((item) => (item.index === step.index ? { ...item, executed: [...executed], pointer: step.pointer, error: step.error } : item));
          this.state.pointer = step.pointer ?? this.state.pointer;
          this.publish();
          if (step.error) { history.push({ role: 'user', content: `Действие не выполнилось: ${step.error}. Проверь состояние экрана и выбери корректное действие.` }); break; }
          if (this.steerQueue.length || this.directQueue.length) break;
        }
        step.executed = executed;
        this.state.steps = this.state.steps.map((item) => (item.index === step.index ? { ...item, executed, pointer: step.pointer, error: step.error, durationMs: Date.now() - startedStep } : item));
        this.state = { ...this.state, stats: this.stats({ steps: this.state.steps.length, skippedRepeats, verificationRejects }) };
        if (verificationContinues) { this.publish(); continue; }
        if (inspectNote) { history.push({ role: 'user', content: inspectNote }); }
        // If the model only observed/inspected, feed that note back on the next iteration instead of counting as a failed action.
        if (inspectNote && !phaseEnded && !step.error) this.publish();
        if (phaseEnded) {
          this.state = { ...this.state, status: this.continuous ? 'watching' : 'done', summary, finishedAt: nowIso(), watchingSince: this.continuous ? nowIso() : undefined, paused: false, pendingApproval: undefined, activity: 'idle', notice: undefined, stats: this.stats({ steps: this.state.steps.length, skippedRepeats, verificationRejects }) };
          this.remember({ at: nowIso(), step: step.index, kind: 'outcome', text: `Готово: ${summary}`, ok: true });
          this.audit.write({ runId: this.state.id, step: step.index, kind: 'run-end', data: { status: this.state.status, summary } });
          this.publish();
          void finishedThisStep;
          break;
        }
        // 9. Feedback: schedule hash comparison so next iteration knows whether the screen changed.
        if (stepMode === 'act' && actionable.length > 0 && !step.error && !rejectedByUser) { pendingHashCheck = hashJpeg(capture.jpeg); lastSignature = signature; }
        else { pendingHashCheck = undefined; if (stepMode !== 'act') lastSignature = ''; }
        this.publish();
      }

      if (signal.aborted) return;
      if (!phaseEnded) {
        const modeLabel = this.state.mode === 'dry-run' ? ' Предпросмотр завершён без реальных действий.' : this.state.mode === 'guide' ? ' Режим подсказки завершён.' : '';
        summary = `Достигнут лимит шагов (${maxSteps}). Задача может быть выполнена не полностью — продолжите новым запуском или подсказкой.${modeLabel}`;
        this.addTranscript('assistant', summary);
        this.state = { ...this.state, status: this.continuous ? 'watching' : 'done', summary, finishedAt: nowIso(), watchingSince: this.continuous ? nowIso() : undefined, paused: false, pendingApproval: undefined, activity: 'idle', notice: undefined, stats: this.stats({ steps: this.state.steps.length }) };
        this.audit.write({ runId: this.state.id, kind: 'run-end', data: { status: this.state.status, summary: 'max-steps' } });
        this.publish();
      }
      if (!this.continuous) { this.frameLoopToken++; return; }

      // Continuous mode: stay in watch mode with live feed active until stopped or given a new objective.
      const nextGoal = await this.waitForObjective(signal);
      if (signal.aborted) return;
      if (nextGoal === undefined) {
        if (this.state.status === 'watching') { this.state = { ...this.state, status: 'done', paused: false, pendingApproval: undefined, finishedAt: nowIso(), activity: 'idle', notice: undefined }; this.publish(); }
        this.frameLoopToken++;
        return;
      }
      goal = nextGoal;
      this.state = { ...this.state, status: 'running', goal, summary: undefined, watchingSince: undefined, finishedAt: undefined, paused: false, pendingApproval: undefined, verification: undefined, guards: { unchangedStreak: 0, skippedRepeats: this.state.guards?.skippedRepeats ?? 0, lastScreenChanged: undefined }, activity: 'observing', notice: 'Делаю первый снимок экрана…' };
      this.remember({ at: nowIso(), kind: 'note', text: `Новая цель: ${goal}` });
      this.audit.write({ runId: this.state.id, kind: 'run-start', data: { goal, phase: 'continuous-new-objective' } });
      this.publish();
    }
  }
}

/** UI helper: returns true if the active provider has an explicitly configured or plausibly capable vision model. */
export function skalDeepModelInfo(config: AppConfig): { profile: string; model: string; ready: boolean; warning?: string } {
  const profile = getActiveProfile(config);
  const readiness = providerReadiness(profile);
  const model = profile.visionModel || profile.model || '';
  return { profile: profile.name, model, ready: readiness.ready && !!model, ...(readiness.ready ? {} : { warning: readiness.reason }) };
}
