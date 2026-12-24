import { createHash } from 'node:crypto';
import os from 'node:os';
import type {
  AppConfig,
  ProviderAdapter,
  ProviderMessage,
  ProviderProfile,
  SkalDeepAction,
  SkalDeepFrame,
  SkalDeepState,
  SkalDeepStatus,
  SkalDeepStep,
} from './types.js';
import { getActiveProfile, providerReadiness } from './config.js';
import { quickCompletion } from './agent.js';
import { ComputerController, type ScreenCapture } from './computer.js';
import { errorMessage, isAbortError, nowIso, sleep, uid } from './util.js';

export interface SkalDeepComputer {
  configure(config: AppConfig['computer']): void;
  screenInfo(): Promise<{ width: number; height: number }>;
  capture(options?: { maxWidth?: number; quality?: number }): Promise<ScreenCapture>;
  execute(action: SkalDeepAction, options?: { signal?: AbortSignal; screen?: { width: number; height: number } }): Promise<void>;
}

export interface SkalDeepEngineOptions {
  getConfig: () => AppConfig;
  adapterFactory?: (profile: ProviderProfile) => ProviderAdapter;
  computer?: SkalDeepComputer;
}

export interface SkalDeepDecision {
  thought: string;
  say: string;
  actions: SkalDeepAction[];
}

const VALID_ACTION_TYPES = new Set<SkalDeepAction['type']>([
  'move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'type', 'key', 'hotkey', 'wait', 'say', 'finish',
]);

function coerceNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function normalizeDecision(raw: unknown): SkalDeepDecision {
  if (!raw || typeof raw !== 'object') throw new Error('Ответ модели не является JSON-объектом.');
  const obj = raw as Record<string, unknown>;
  let rawActions: unknown[] = [];
  if (Array.isArray(obj.actions)) rawActions = obj.actions;
  else if (Array.isArray(obj.action)) rawActions = obj.action;
  else if (obj.action && typeof obj.action === 'object') rawActions = [obj.action];
  else if (typeof obj.type === 'string') rawActions = [obj];
  const actions: SkalDeepAction[] = [];
  for (const item of rawActions.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    const rawType = String(a.type ?? a.action ?? a.action_type ?? '').toLowerCase().replace(/[\s-]+/g, '_');
    const type = (
      rawType === 'left_click' || rawType === 'single_click' ? 'click'
        : rawType === 'doubleclick' ? 'double_click'
        : rawType === 'rightclick' ? 'right_click'
        : rawType === 'middleclick' || rawType === 'middle' ? 'middle_click'
        : rawType === 'keypress' || rawType === 'press_key' || rawType === 'press' ? 'key'
        : rawType === 'shortcut' || rawType === 'hot_key' || rawType === 'combination' ? 'hotkey'
        : rawType === 'input' || rawType === 'write' || rawType === 'typing' ? 'type'
        : rawType === 'drag_and_drop' ? 'drag'
        : rawType === 'wheel' || rawType === 'scroll_down' || rawType === 'scroll_up' ? 'scroll'
        : rawType === 'done' || rawType === 'complete' || rawType === 'completed' ? 'finish'
        : rawType
    ) as SkalDeepAction['type'];
    if (!VALID_ACTION_TYPES.has(type)) continue;
    const action: SkalDeepAction = { type };
    const x = coerceNumber(a.x ?? a.left ?? a.startX);
    const y = coerceNumber(a.y ?? a.top ?? a.startY);
    if (x !== undefined) action.x = x;
    if (y !== undefined) action.y = y;
    const toX = coerceNumber(a.toX ?? a.endX ?? a.x2 ?? a.to_x);
    const toY = coerceNumber(a.toY ?? a.endY ?? a.y2 ?? a.to_y);
    if (toX !== undefined) action.toX = toX;
    if (toY !== undefined) action.toY = toY;
    if (typeof a.button === 'string' && ['left', 'right', 'middle'].includes(a.button.toLowerCase())) action.button = a.button.toLowerCase() as SkalDeepAction['button'];
    if (typeof a.text === 'string') action.text = a.text;
    else if (type === 'type' && typeof a.value === 'string') action.text = a.value;
    if (typeof a.key === 'string') action.key = a.key;
    else if (typeof a.key === 'number') action.key = String(a.key);
    if (Array.isArray(a.keys)) action.keys = a.keys.map(String);
    else if (typeof a.keys === 'string') action.keys = a.keys.split(/[+\s]+/).filter(Boolean);
    if (typeof a.direction === 'string' && ['up', 'down', 'left', 'right'].includes(a.direction.toLowerCase())) {
      action.direction = a.direction.toLowerCase() as SkalDeepAction['direction'];
    }
    if (/^scroll_(up|down)$/.test(rawType)) action.direction = rawType.endsWith('up') ? 'up' : 'down';
    const amount = coerceNumber(a.amount ?? a.steps ?? a.count ?? a.ms ?? a.duration_ms);
    if (amount !== undefined) action.amount = amount;
    if (typeof a.summary === 'string') action.summary = a.summary;
    if (type === 'finish' && !action.summary && typeof a.text === 'string') action.summary = a.text;
    // A finish action without a summary still needs a default.
    if (type === 'finish' && !action.summary) action.summary = '';
    actions.push(action);
  }
  return {
    thought: String(obj.thought ?? obj.reasoning ?? obj.observation ?? '').trim(),
    say: String(obj.say ?? obj.message ?? obj.narration ?? '').trim(),
    actions,
  };
}

/** Parse the computer-use model's JSON, tolerating code fences and typical small formatting errors. */
export function parseComputerDecision(text: string): { decision?: SkalDeepDecision; error?: string } {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
  try {
    return { decision: normalizeDecision(JSON.parse(cleaned)) };
  } catch (firstError) {
    try {
      const relaxed = cleaned.replace(/,\s*([}\]])/g, '$1').replace(/'([^']+)'\s*:/g, '"$1":');
      return { decision: normalizeDecision(JSON.parse(relaxed)) };
    } catch {
      return { error: `Не удалось разобрать JSON компьютера: ${errorMessage(firstError)}. Ответ начинался с: ${text.slice(0, 240)}` };
    }
  }
}

const COMPUTER_SYSTEM_PROMPT = [
  'Ты — SkalDeep, компонент реального управления компьютером в CodesSkal. Ты видишь свежий скриншот рабочего стола и управляешь им мышью и клавиатурой, как человек.',
  'Твоя задача — выполнить цель пользователя в реальных приложениях на этом компьютере. Действуй небольшими проверяемыми шагами и после каждого шага смотри новый скриншот.',
  '',
  'ФОРМАТ ОТВЕТА — строго один JSON-объект без пояснений вокруг:',
  '{"thought":"кратко: что видишь и планируешь","say":"короткая фраза пользователю или пустая строка","actions":[{...}]}',
  'Никакого markdown, никаких ``` вокруг JSON.',
  '',
  'Действия (actions, 1–4 за шаг; можно несколько подряд, например click → type → key):',
  '- {"type":"click","x":500,"y":300,"button":"left"} — клик; x,y — НОРМАЛИЗОВАННЫЕ координаты 0..1000 по ширине/высоте экрана (0,0 — левый верх, 1000,1000 — правый низ).',
  '- {"type":"double_click","x":..,"y":..}, {"type":"right_click","x":..,"y":..}',
  '- {"type":"move","x":..,"y":..} — навести курсор без клика.',
  '- {"type":"drag","x":..,"y":..,"toX":..,"toY":..} — перетащить из точки в точку.',
  '- {"type":"scroll","direction":"down|up|left|right","amount":3,"x":..,"y":..} — прокрутка; amount — шаги (1–15).',
  '- {"type":"type","text":"текст"} — напечатать текст в сфокусированном поле (поддерживает Unicode).',
  '- {"type":"key","key":"ENTER"} — нажать клавишу. Имена: ENTER, ESC, TAB, SPACE, BACKSPACE, DELETE, UP, DOWN, LEFT, RIGHT, HOME, END, PAGEUP, PAGEDOWN, F1..F12, буквы/цифры.',
  '- {"type":"hotkey","keys":["CTRL","L"]} — сочетание клавиш: CTRL, SHIFT, ALT, META (Win/Cmd), затем клавиша.',
  '- {"type":"wait","amount":800} — подождать миллисекунды (загрузка, анимация).',
  '- {"type":"finish","summary":"что сделано и что видно на экране"} — завершить, когда цель достигнута или пользователю нужно принять решение.',
  '',
  'ПРАВИЛА:',
  '1) Опирайся только на то, что реально видно на последнем скриншоте. Не выдумывай координаты наугад: сначала мысленно определи элемент на экране, затем переведи его позицию в 0..1000.',
  '2) Если открываешь приложение: используй видимые иконки/поиск ОС или горячие клавиши (Windows: META для Win, Linux: META для Super, macOS: META для Command).',
  '3) После действия, меняющего экран (открытие меню/приложения, переход), обычно нужен отдельный шаг, чтобы увидеть результат. Не составляй длинные цепочки вслепую.',
  '4) Для ввода текста сначала кликни в поле, затем type. Очистить поле: hotkey CTRL+A, затем type или key BACKSPACE.',
  '5) Отправка сообщений, покупки, удаление данных — только если это требуется целью. Если нужно подтверждение пользователя — скажи об этом в say и заверши finish с пояснением.',
  '6) Если что-то пошло не так (не тот экран, ошибка) — честно скажи в say/thought и попробуй исправить (ESC, закрыть окно, повторить).',
  '7) Если пользователь даёт новое указание по ходу — следуй ему, сохраняя уже достигнутое.',
  '8) В say пиши кратко и по-русски (или на языке цели). Не раскрывай весь thought в say. Не пиши в say, что «сейчас нажму» — просто сделай действие; say нужен для значимых комментариев, вопросов и итогов.',
  '9) Когда цель выполнена — обязательно включи finish с конкретным summary, а не просто остановись.',
].join('\n');

export type SkalDeepStreamEvent = { type: 'state'; state: SkalDeepState } | { type: 'frame'; frame: SkalDeepFrame };

export class SkalDeepEngine {
  private getConfig: () => AppConfig;
  private adapterFactory?: (profile: ProviderProfile) => ProviderAdapter;
  private computer: SkalDeepComputer;
  private listeners = new Set<(state: SkalDeepState) => void>();
  private frameListeners = new Set<(event: SkalDeepStreamEvent) => void>();
  private abort?: AbortController;
  private steerQueue: Array<{ text: string; kind: 'steer' | 'objective' }> = [];
  private state: SkalDeepState;
  private runPromise?: Promise<void>;
  private continuous = false;
  private frameLoopToken = 0;
  private frameSeq = 0;
  private wakeWatch?: () => void;

  constructor(options: SkalDeepEngineOptions) {
    this.getConfig = options.getConfig;
    this.adapterFactory = options.adapterFactory;
    this.computer = options.computer ?? new ComputerController();
    this.continuous = Boolean(this.getConfig().computer?.continuous);
    this.state = this.blankState();
  }

  private blankState(voice = false): SkalDeepState {
    return {
      id: uid('deep_'),
      status: 'idle',
      goal: '',
      steps: [],
      transcript: [],
      voice,
      paused: false,
      continuous: this.continuous,
      frameSeq: 0,
      frameRate: 0,
    };
  }

  snapshot(): SkalDeepState {
    return this.state;
  }

  subscribe(listener: (state: SkalDeepState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  /** Live SSE stream: state snapshots plus continuous screen frames (when continuous mode is enabled). */
  subscribeEvents(listener: (event: SkalDeepStreamEvent) => void): () => void {
    this.frameListeners.add(listener);
    listener({ type: 'state', state: this.state });
    return () => this.frameListeners.delete(listener);
  }

  private publish(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.state);
      } catch {
        // listener errors must not break the control loop
      }
    }
    for (const listener of this.frameListeners) {
      try {
        listener({ type: 'state', state: this.state });
      } catch {
        // ignore broken SSE clients
      }
    }
  }

  private emitFrame(frame: SkalDeepFrame): void {
    for (const listener of this.frameListeners) {
      try {
        listener({ type: 'frame', frame });
      } catch {
        // ignore broken SSE clients
      }
    }
  }

  private addTranscript(role: 'user' | 'assistant', text: string): void {
    const clean = text.trim();
    if (!clean) return;
    const last = this.state.transcript[this.state.transcript.length - 1];
    if (role === 'assistant' && last?.role === 'assistant' && last.text === clean) return;
    this.state.transcript = [...this.state.transcript, { role, text: clean, at: nowIso() }];
  }

  isActive(): boolean {
    return this.state.status === 'running' || this.state.status === 'paused' || this.state.status === 'watching';
  }

  setContinuous(enabled: boolean): void {
    const next = Boolean(enabled);
    this.continuous = next;
    const active = this.isActive();
    this.state = { ...this.state, continuous: next };
    if (!active) {
      this.frameLoopToken++;
      this.publish();
      return;
    }
    this.publish();
    if (next && this.abort) this.startFrameLoop(this.abort.signal);
    else if (!next) this.frameLoopToken++;
    if (!next && this.state.status === 'watching') this.wakeWatch?.();
  }

  private startFrameLoop(signal: AbortSignal): void {
    const token = ++this.frameLoopToken;
    if (signal.aborted || !this.continuous) return;
    const config = this.getConfig();
    const fps = Math.min(10, Math.max(1, Number(config.computer.continuousFps) || 4));
    const interval = Math.max(80, Math.round(1000 / fps));
    const run = async () => {
      let lastHash = '';
      let lastEmitAt = 0;
      let frameCounter = 0;
      const startedAt = Date.now();
      while (token === this.frameLoopToken && !signal.aborted && this.continuous && ['running', 'paused', 'watching'].includes(this.state.status)) {
        const tickStart = Date.now();
        let capture: ScreenCapture;
        try {
          capture = await this.computer.capture({ maxWidth: 1152, quality: 62 });
        } catch {
          await sleep(Math.min(1000, Math.max(interval, 250)), signal).catch(() => undefined);
          continue;
        }
        if (token !== this.frameLoopToken || signal.aborted) return;
        const hash = createHash('sha1').update(capture.jpeg).digest('hex');
        const changed = hash !== lastHash;
        lastHash = hash;
        const now = Date.now();
        if (changed || now - lastEmitAt >= 1000) {
          lastEmitAt = now;
          frameCounter++;
          const elapsed = Math.max(1, now - startedAt);
          const frame: SkalDeepFrame = {
            dataUrl: capture.dataUrl,
            width: capture.width,
            height: capture.height,
            screenWidth: capture.screenWidth,
            screenHeight: capture.screenHeight,
            capturedAt: capture.capturedAt,
            changed,
            seq: ++this.frameSeq,
            intervalMs: elapsed / frameCounter,
          };
          // The live frame is stored for late subscribers/snapshot; full state snapshots are published only on control events.
          this.state = {
            ...this.state,
            latestScreenshot: capture.dataUrl,
            screen: { width: capture.screenWidth, height: capture.screenHeight },
            frameSeq: frame.seq,
            frameRate: Number((1000 / Math.max(1, frame.intervalMs)).toFixed(1)),
          };
          this.emitFrame(frame);
        }
        const sleepMs = Math.max(15, interval - (Date.now() - tickStart));
        await sleep(sleepMs, signal).catch(() => undefined);
      }
    };
    void run();
  }

  async start(goal: string, options: { voice?: boolean; continuous?: boolean } = {}): Promise<SkalDeepState> {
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
    this.steerQueue = [];
    this.wakeWatch = undefined;
    this.frameSeq = 0;
    const initial = this.blankState(options.voice ?? true);
    initial.status = 'running';
    initial.goal = cleanGoal;
    initial.startedAt = nowIso();
    initial.transcript = [{ role: 'user', text: cleanGoal, at: nowIso() }];
    initial.continuous = this.continuous;
    this.state = initial;
    this.abort = new AbortController();
    this.publish();
    const signal = this.abort.signal;
    if (this.continuous) this.startFrameLoop(signal);
    this.runPromise = this.runLoop(config, profile, visionModel, cleanGoal, signal).catch((error) => {
      this.frameLoopToken++;
      if (signal.aborted || this.state.status === 'stopped') return;
      this.state = { ...this.state, status: 'error', error: errorMessage(error), finishedAt: nowIso() };
      this.publish();
    });
    return this.state;
  }

  steer(text: string): boolean {
    const clean = text.trim();
    if (!clean) return false;
    if (!this.isActive()) return false;
    const watching = this.state.status === 'watching';
    this.steerQueue.push({ text: clean, kind: watching ? 'objective' : 'steer' });
    this.addTranscript('user', clean);
    this.publish();
    if (watching) this.wakeWatch?.();
    return true;
  }

  pause(): void {
    if (this.state.status === 'running') {
      this.state = { ...this.state, status: 'paused', paused: true };
      this.publish();
    }
  }

  resume(): void {
    if (this.state.status === 'paused') {
      this.state = { ...this.state, status: 'running', paused: false };
      this.publish();
    }
  }

  stop(): void {
    if (!this.isActive()) return;
    this.frameLoopToken++;
    this.abort?.abort();
    this.wakeWatch?.();
    this.state = { ...this.state, status: 'stopped', paused: false, finishedAt: nowIso(), summary: this.state.summary || 'Остановлено пользователем.' };
    this.publish();
  }

  async reset(): Promise<void> {
    if (this.isActive()) {
      this.stop();
      await this.runPromise?.catch(() => undefined);
    }
    this.frameLoopToken++;
    const voice = this.state.voice;
    this.state = this.blankState(voice);
    this.steerQueue = [];
    this.wakeWatch = undefined;
    this.publish();
  }

  private async waitIfPaused(signal: AbortSignal): Promise<void> {
    while (this.state.paused && !signal.aborted) {
      await sleep(140, signal).catch(() => undefined);
    }
  }

  private async waitForObjective(signal: AbortSignal): Promise<string | undefined> {
    while (!signal.aborted && this.continuous && this.state.status === 'watching') {
      if (this.steerQueue.length) return this.steerQueue.shift()!.text;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          if (this.wakeWatch === finish) this.wakeWatch = undefined;
          resolve();
        };
        const timer = setTimeout(finish, 120);
        this.wakeWatch = finish;
        signal.addEventListener('abort', finish, { once: true });
      });
    }
    return undefined;
  }

  private async runLoop(config: AppConfig, profile: ProviderProfile, visionModel: string, initialGoal: string, signal: AbortSignal): Promise<void> {
    const maxSteps = Math.min(80, Math.max(1, Math.trunc(config.computer.maxSteps || 30)));
    this.computer.configure(config.computer);
    const screen = await this.computer.screenInfo();
    const runtime = { config, adapterFactory: this.adapterFactory };
    const system = `${COMPUTER_SYSTEM_PROMPT}\n\nСреда: ${os.type()} ${os.release()} (${process.platform}/${process.arch}). Размер экрана: ${screen.width}×${screen.height}. Приложение, в котором ты работаешь, находится на переднем плане; твой скриншот — это весь рабочий стол.`;
    const extraInstructions = config.computer.instructions?.trim();
    const fullSystem = extraInstructions ? `${system}\n\nЛичные инструкции пользователя для SkalDeep:\n${extraInstructions}` : system;
    let goal = initialGoal;

    while (!signal.aborted) {
      const history: ProviderMessage[] = [];
      let consecutiveInvalid = 0;
      let phaseEnded = false;
      let summary = '';

      for (let phaseStep = 0; phaseStep < maxSteps; phaseStep++) {
        await this.waitIfPaused(signal);
        if (signal.aborted) return;
        if (phaseStep > 0 && config.computer.stepDelayMs > 0) {
          await sleep(config.computer.stepDelayMs, signal).catch(() => undefined);
        }
        if (signal.aborted) return;

        let capture: ScreenCapture;
        try {
          capture = await this.computer.capture({ maxWidth: 1368, quality: 72 });
        } catch (error) {
          if (signal.aborted) return;
          throw new Error(`Не удалось получить скриншот экрана: ${errorMessage(error)}`);
        }
        if (signal.aborted) return;
        this.state = {
          ...this.state,
          latestScreenshot: capture.dataUrl,
          screen: { width: capture.screenWidth, height: capture.screenHeight },
        };
        this.publish();

        const steering = this.steerQueue.splice(0).map((s) => s.text);
        const historyNote = phaseStep === 0
          ? `Цель пользователя: «${goal}»\n\nЭто твой первый скриншот в этом этапе. Реши, что делать дальше.`
          : `Шаг ${phaseStep + 1}. Вот новый скриншот — проверь результат предыдущих действий и продолжай.`;
        const steerNote = steering.length
          ? `\n\nНовые указания пользователя (учти их в первую очередь):\n${steering.map((s) => `- ${s}`).join('\n')}`
          : '';
        history.push({
          role: 'user',
          content: `${historyNote}${steerNote}\nВерни только JSON по схеме.`,
          parts: [{ type: 'image', dataUrl: capture.dataUrl, mimeType: 'image/jpeg', alt: 'Скриншот рабочего стола' }],
        });
        // Only the last two screenshots stay attached as pixels to keep latency and cost low.
        let imagesKept = 0;
        for (let i = history.length - 1; i >= 0; i--) {
          const item = history[i];
          if (item.role === 'user' && item.parts?.some((p) => p.type === 'image')) {
            imagesKept++;
            if (imagesKept > 2) {
              history[i] = { ...item, parts: item.parts.filter((p) => p.type !== 'image') };
            }
          }
        }
        while (history.length > 20) {
          history.shift();
          while (history.length && history[0].role !== 'user') history.shift();
        }

        const startedStep = Date.now();
        let result: { text: string; reasoning: string };
        try {
          result = await quickCompletion(runtime, {
            profile,
            model: visionModel,
            system: fullSystem,
            messages: history,
            maxTokens: 1200,
            temperature: 0.1,
            signal,
            purpose: 'computer',
          });
        } catch (error) {
          if (signal.aborted || isAbortError(error)) return;
          throw error;
        }
        if (signal.aborted) return;

        const parsed = parseComputerDecision(result.text);
        if (!parsed.decision) {
          consecutiveInvalid++;
          history.push({ role: 'assistant', content: result.text.slice(0, 1600) });
          if (consecutiveInvalid >= 2) {
            throw new Error(`${parsed.error || 'Модель вернула ответ не в формате JSON.'} Проверьте, что выбрана модель с поддержкой изображений и инструкций.`);
          }
          history.push({
            role: 'user',
            content: 'Ответ не является корректным JSON. Верни СТРОГО один JSON-объект вида {"thought":"...","say":"...","actions":[...]} без markdown и комментариев.',
          });
          continue;
        }
        consecutiveInvalid = 0;
        const decision = parsed.decision;
        if (decision.actions.length === 0) {
          // A pure narration step: show it and give the model one more chance to act.
          decision.actions = [{ type: 'wait', amount: 300 }];
        }
        history.push({
          role: 'assistant',
          content: JSON.stringify({ thought: decision.thought, say: decision.say, actions: decision.actions }).slice(0, 1800),
        });

        const step: SkalDeepStep = {
          index: this.state.steps.length + 1,
          at: nowIso(),
          thought: decision.thought || undefined,
          say: decision.say || undefined,
          actions: decision.actions,
          executed: [],
          screenSize: { width: capture.screenWidth, height: capture.screenHeight },
        };
        const pointerAction = decision.actions.find((a) => typeof a.x === 'number' && typeof a.y === 'number');
        if (pointerAction) step.pointer = { x: pointerAction.x!, y: pointerAction.y! };
        this.state.steps = [...this.state.steps, step];
        if (decision.say) this.addTranscript('assistant', decision.say);
        this.state.pointer = step.pointer;
        this.publish();

        const executed: SkalDeepAction[] = [];
        let finishedThisStep = false;
        for (const action of decision.actions) {
          if (signal.aborted) break;
          await this.waitIfPaused(signal);
          if (signal.aborted) break;
          if (action.type === 'finish') {
            summary = (action.summary || decision.say || decision.thought || 'Задача выполнена.').trim();
            this.addTranscript('assistant', summary);
            executed.push(action);
            finishedThisStep = true;
            phaseEnded = true;
            break;
          }
          if (action.type === 'say') {
            if (action.text) this.addTranscript('assistant', action.text);
            executed.push(action);
            continue;
          }
          try {
            await this.computer.execute(action, { signal, screen: { width: capture.screenWidth, height: capture.screenHeight } });
            executed.push(action);
            if (action.x !== undefined && action.y !== undefined) {
              step.pointer = { x: action.x, y: action.y };
              this.state.pointer = step.pointer;
            }
          } catch (error) {
            if (signal.aborted || isAbortError(error)) break;
            step.error = errorMessage(error);
          }
          this.state.steps = this.state.steps.map((s) => (s.index === step.index ? { ...s, executed: [...executed], pointer: step.pointer, error: step.error } : s));
          this.state.pointer = step.pointer ?? this.state.pointer;
          this.publish();
          if (step.error) {
            // Report the failure back to the model in the next turn instead of crashing the run.
            history.push({ role: 'user', content: `Действие не выполнилось: ${step.error}. Проверь состояние экрана и выбери корректное действие.` });
            break;
          }
          if (this.steerQueue.length) break;
        }
        this.state.steps = this.state.steps.map((s) => (s.index === step.index ? { ...s, executed, pointer: step.pointer, durationMs: Date.now() - startedStep } : s));
        if (phaseEnded) {
          this.state = {
            ...this.state,
            status: this.continuous ? 'watching' : 'done',
            summary,
            finishedAt: nowIso(),
            watchingSince: this.continuous ? nowIso() : undefined,
            paused: false,
          };
          this.publish();
          void finishedThisStep;
          break;
        }
        this.publish();
      }

      if (signal.aborted) return;
      if (!phaseEnded) {
        summary = `Достигнут лимит шагов (${maxSteps}). Задача может быть выполнена не полностью — продолжите новым запуском или подсказкой.`;
        this.addTranscript('assistant', summary);
        this.state = {
          ...this.state,
          status: this.continuous ? 'watching' : 'done',
          summary,
          finishedAt: nowIso(),
          watchingSince: this.continuous ? nowIso() : undefined,
          paused: false,
        };
        this.publish();
      }

      if (!this.continuous) {
        this.frameLoopToken++;
        return;
      }

      // Continuous mode: stay in watch mode with the live feed active until stopped or given a new objective.
      const nextGoal = await this.waitForObjective(signal);
      if (signal.aborted) return;
      if (nextGoal === undefined) {
        if (this.state.status === 'watching') {
          this.state = { ...this.state, status: 'done', paused: false, finishedAt: nowIso() };
          this.publish();
        }
        this.frameLoopToken++;
        return;
      }
      goal = nextGoal;
      this.state = {
        ...this.state,
        status: 'running',
        goal,
        summary: undefined,
        watchingSince: undefined,
        finishedAt: undefined,
        paused: false,
      };
      this.publish();
    }
  }
}

/** UI helper: returns true if the active provider has an explicitly configured or plausibly capable vision model. */
export function skalDeepModelInfo(config: AppConfig): { profile: string; model: string; ready: boolean; warning?: string } {
  const profile = getActiveProfile(config);
  const readiness = providerReadiness(profile);
  const model = profile.visionModel || profile.model;
  let warning: string | undefined;
  if (!readiness.ready) warning = readiness.reason;
  else if (!model) warning = 'Не указана модель.';
  return { profile: profile.name, model, ready: !!readiness.ready && !!model, warning };
}
