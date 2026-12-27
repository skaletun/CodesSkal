import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ImagePart, ComputerAction, ComputerUseMode } from '../types.js';
import { artifactsDir } from '../config.js';
import { ComputerController, sameBounds, type DesktopRect, type DesktopWindow, type DesktopElement, type ScreenCapture } from '../computer.js';
import { errorMessage, sleep } from '../util.js';
import { fail, ok, type ToolContext, type ToolDefinition } from './types.js';

const ACTION_TYPES = ['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'type', 'key', 'hotkey', 'wait'] as const;
const CLICKS = new Set<ComputerAction['type']>(['click', 'double_click', 'right_click', 'middle_click']);
type TargetedAction = ComputerAction & { elementId?: string };

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

/** Lenient normalisation of one tool action (models often use Claude/UI-TARS aliases). */
export function normalizeComputerToolAction(raw: unknown): TargetedAction | undefined {
  if (typeof raw === 'string') {
    const type = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (type === 'screenshot' || type === 'observe' || type === 'look') return { type: 'move', x: -1, y: -1 };
    if ((ACTION_TYPES as readonly string[]).includes(type)) return { type: type as ComputerAction['type'] };
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const a = raw as Record<string, unknown>;
  const rawType = String(a.type ?? a.action ?? a.action_type ?? a.name ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const type = rawType === 'left_click' || rawType === 'single_click' || rawType === 'tap' ? 'click'
    : rawType === 'doubleclick' || rawType === 'doubletap' ? 'double_click'
      : rawType === 'rightclick' ? 'right_click'
        : rawType === 'middleclick' || rawType === 'middle' ? 'middle_click'
          : rawType === 'keypress' || rawType === 'press_key' || rawType === 'press' ? 'key'
            : rawType === 'shortcut' || rawType === 'hot_key' || rawType === 'combination' ? 'hotkey'
              : rawType === 'input' || rawType === 'write' || rawType === 'typing' || rawType === 'text' ? 'type'
                : rawType === 'drag_and_drop' || rawType === 'drag_and_drop_to' ? 'drag'
                  : rawType === 'wheel' || rawType === 'scroll_down' ? 'scroll'
                    : rawType === 'mouse_move' || rawType === 'hover' ? 'move'
                      : rawType === 'wait' || rawType === 'sleep' ? 'wait'
                        : rawType;
  if (type === 'observe' || type === 'look' || type === 'screenshot' || type === 'screenshot_after') return { type: 'move', x: -1, y: -1 };
  if (!(ACTION_TYPES as readonly string[]).includes(type)) return undefined;
  const action: TargetedAction = { type: type as ComputerAction['type'] };
  if (typeof a.element_id === 'string') action.elementId = a.element_id.trim();
  const coordinates = {
    x: ['x', 'left', 'startX', 'start_x'], y: ['y', 'top', 'startY', 'start_y'],
    toX: ['toX', 'to_x', 'endX', 'end_x', 'x2'], toY: ['toY', 'to_y', 'endY', 'end_y', 'y2'],
  } as const;
  for (const axis of ['x', 'y', 'toX', 'toY'] as const) {
    const key = coordinates[axis].find((candidate) => Object.hasOwn(a, candidate));
    if (!key) continue;
    const value = asNumber(a[key]);
    if (value === undefined) return undefined;
    action[axis] = value;
  }
  if (typeof a.button === 'string' && ['left', 'right', 'middle'].includes(a.button.toLowerCase())) action.button = a.button.toLowerCase() as ComputerAction['button'];
  if (typeof a.text === 'string') action.text = a.text;
  else if (typeof a.content === 'string') action.text = a.content;
  else if (typeof a.value === 'string') action.text = a.value;
  else if (Array.isArray(a.keys)) action.text = a.keys.map(String).join(' ');
  if (typeof a.key === 'string') action.key = a.key;
  else if (typeof a.keys === 'string') action.key = a.keys;
  const rawKeys = a.keys ?? a.shortcut ?? a.combination;
  if (Array.isArray(rawKeys)) action.keys = rawKeys.map(String);
  else if (typeof rawKeys === 'string' && rawKeys.trim()) action.keys = rawKeys.split(/\s*\+\s*|\s+/).filter(Boolean);
  if (action.type === 'hotkey' && !action.keys?.length && action.key) action.keys = [action.key];
  if (action.type === 'hotkey' && action.key && action.keys?.length) delete action.key;
  if (typeof a.direction === 'string' && ['up', 'down', 'left', 'right'].includes(a.direction.toLowerCase())) action.direction = a.direction.toLowerCase() as ComputerAction['direction'];
  const amount = asNumber(a.amount ?? a.count ?? a.steps ?? a.clicks);
  if (amount !== undefined) action.amount = amount;
  if (typeof a.summary === 'string') action.summary = a.summary;
  if (typeof a.risk === 'string' && ['low', 'medium', 'high'].includes(a.risk.toLowerCase())) action.risk = a.risk.toLowerCase() as ComputerAction['risk'];
  if (typeof a.reason === 'string') action.reason = a.reason;
  if (action.type === 'scroll' && !action.direction) action.direction = action.amount !== undefined && action.amount < 0 ? 'up' : 'down';
  if (action.type === 'type' && !action.text) return undefined;
  if (action.type === 'wait') action.amount = Math.min(10_000, Math.max(50, Math.round(action.amount ?? 500)));
  return action;
}

function describeAction(action: ComputerAction): string {
  if (action.type === 'type') return `type «${(action.text ?? '').slice(0, 70)}${(action.text ?? '').length > 70 ? '…' : ''}»`;
  if (action.type === 'key') return `key ${action.key ?? ''}`;
  if (action.type === 'hotkey') return `hotkey ${(action.keys ?? []).join('+')}`;
  if (action.type === 'scroll') return `scroll ${action.direction ?? 'down'} ×${Math.round(action.amount ?? 3)}`;
  if (action.type === 'drag') return `drag (${Math.round(action.x ?? 0)},${Math.round(action.y ?? 0)})→(${Math.round(action.toX ?? 0)},${Math.round(action.toY ?? 0)})`;
  if (action.type === 'wait') return `wait ${Math.round(action.amount ?? 500)}ms`;
  if (action.x !== undefined && action.y !== undefined) return `${action.type} (${Math.round(action.x)},${Math.round(action.y)})`;
  return action.type;
}

const ACTION_ACTIVITY: Record<ComputerAction['type'], [string, string]> = {
  move: ['Перемещает курсор', 'Moving pointer'],
  click: ['Нажимает', 'Clicking'],
  double_click: ['Нажимает дважды', 'Double-clicking'],
  right_click: ['Нажимает правой кнопкой', 'Right-clicking'],
  middle_click: ['Нажимает средней кнопкой', 'Middle-clicking'],
  drag: ['Перетаскивает', 'Dragging'],
  scroll: ['Прокручивает', 'Scrolling'],
  type: ['Вводит текст', 'Typing'],
  key: ['Нажимает клавишу', 'Pressing a key'],
  hotkey: ['Нажимает сочетание клавиш', 'Pressing a shortcut'],
  wait: ['Ждёт', 'Waiting'],
};

function actionsFromArgs(args: Record<string, unknown>): TargetedAction[] {
  if (args.actions !== undefined && !Array.isArray(args.actions)) throw new Error('actions должен быть массивом.');
  if (args.actions !== undefined && args.action !== undefined) throw new Error('Укажите action или actions.');
  const rawList = Array.isArray(args.actions) ? args.actions : args.action !== undefined ? [args.action] : [];
  if (rawList.length > 16) throw new Error('В одном пакете доступно до 16 действий.');
  return rawList.flatMap((raw, index) => {
    const action = normalizeComputerToolAction(raw);
    if (!action) throw new Error(`Действие ${index + 1} не распознано.`);
    if (action.type === 'move' && action.x === -1 && action.y === -1) return [];
    if ((action.x === undefined) !== (action.y === undefined) ||
      (action.type === 'move' && action.x === undefined) ||
      (action.type === 'drag' && [action.x, action.y, action.toX, action.toY].some((value) => value === undefined)) ||
      (action.type === 'key' && !action.key?.trim()) ||
      (action.type === 'type' && !action.text) ||
      (action.type === 'hotkey' && !action.keys?.some((key) => key.trim())) ||
      (action.elementId && (!CLICKS.has(action.type) || action.x !== undefined))) {
      throw new Error(`Действие ${index + 1} имеет неполные или несовместимые параметры.`);
    }
    return [action];
  });
}

const MODES: readonly ComputerUseMode[] = ['act', 'dry-run', 'guide'];
const frameLifetime = 5 * 60_000;

export interface ComputerUseControllerLike {
  configure(config: ToolContext['config']['computer']): void;
  screenInfo(): Promise<{ width: number; height: number }>;
  execute(action: ComputerAction, options?: { signal?: AbortSignal; screen?: Pick<DesktopRect, 'width' | 'height'> & Partial<Pick<DesktopRect, 'left' | 'top'>> }): Promise<void>;
  capture(options?: { maxWidth?: number; quality?: number; region?: DesktopRect }): Promise<ScreenCapture>;
  listWindows?(): Promise<DesktopWindow[]>;
  windowInfo?(id: string, focus?: boolean): Promise<DesktopWindow>;
  listElements?(window: DesktopWindow): Promise<DesktopElement[]>;
}

let controllerFactory = (): ComputerUseControllerLike => new ComputerController();
export function setComputerUseControllerFactory(factory: () => ComputerUseControllerLike): void {
  controllerFactory = factory;
}

interface Frame {
  owner: string;
  created: number;
  bounds: DesktopRect;
  image?: { width: number; height: number };
  window?: DesktopWindow;
  foreground?: string;
  elements: DesktopElement[];
}

const frames = new Map<string, Frame>();
let desktopTail = Promise.resolve();

// The screen, input devices and clipboard are shared by all sessions on this desktop.
async function onDesktop<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const previous = desktopTail;
  let release!: () => void;
  const ticket = new Promise<void>((resolve) => { release = resolve; });
  desktopTail = previous.then(() => ticket);
  let abortWaiting: (() => void) | undefined;
  try {
    if (signal) {
      const cancelled = new Promise<never>((_resolve, reject) => {
        abortWaiting = () => reject(signal.reason);
        signal.addEventListener('abort', abortWaiting, { once: true });
      });
      await Promise.race([previous, cancelled]);
    } else await previous;
    signal?.throwIfAborted();
    if (abortWaiting) signal?.removeEventListener('abort', abortWaiting);
    return await task();
  } finally {
    if (abortWaiting) signal?.removeEventListener('abort', abortWaiting);
    release();
  }
}

const actionSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ACTION_TYPES },
    x: { type: 'number' }, y: { type: 'number' }, toX: { type: 'number' }, toY: { type: 'number' },
    element_id: { type: 'string', description: 'For a click, an element from operation=inspect. Pass its frame_id and omit x/y.' },
    text: { type: 'string' }, key: { type: 'string' }, keys: { type: 'array', items: { type: 'string' } },
    direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'number', description: 'Scroll ticks or wait duration in milliseconds.' },
    button: { type: 'string', enum: ['left', 'right', 'middle'] }, reason: { type: 'string' },
  },
  required: ['type'],
  additionalProperties: false,
};

function prepareActions(actions: TargetedAction[], bounds: DesktopRect, space: unknown, image?: Frame['image']): TargetedAction[] {
  const scale = (value: number | undefined, axis: 'width' | 'height') => {
    if (value === undefined) return undefined;
    const limit = space === 'screenshot' && image ? image[axis] : bounds[axis];
    const max = space === 'pixels' || space === 'screenshot' ? limit : 1000;
    if (value < 0 || value > max) throw new Error(`Координата ${value} вне области ${axis} (0…${max}).`);
    return (value / Math.max(1, max)) * 1000;
  };
  return actions.map((action) => ({
    ...action,
    x: scale(action.x, 'width'), y: scale(action.y, 'height'),
    toX: scale(action.toX, 'width'), toY: scale(action.toY, 'height'),
  }));
}

function attachFrame(owner: string, screenshot: ScreenCapture | undefined, bounds: DesktopRect, elements: DesktopElement[], window?: DesktopWindow, foreground?: string) {
  // Quality/size changes don't invalidate a frame's mapping back to its observation rectangle.
  const id = randomUUID();
  const image = screenshot && { width: screenshot.width, height: screenshot.height };
  for (const [key, frame] of frames) if (Date.now() - frame.created > frameLifetime) frames.delete(key);
  if (frames.size >= 64) frames.delete(frames.keys().next().value!);
  frames.set(id, { owner, bounds, image, window, foreground, elements, created: Date.now() });
  return id;
}

async function runComputerUse(args: Record<string, unknown>, ctx: ToolContext) {
  const operation = args.operation ?? 'act';
  if (operation !== 'act' && operation !== 'inspect' && operation !== 'windows') return fail('Операция должна быть act, inspect или windows.');
  if (args.coordinate_space !== undefined && !['normalized', 'pixels', 'screenshot'].includes(String(args.coordinate_space))) return fail('Укажите coordinate_space: normalized, pixels или screenshot.');
  const actions = actionsFromArgs(args);
  if (operation !== 'act' && actions.length) return fail('Для ввода используйте operation=act.');
  if (operation === 'windows' && args.focus_window === true) return fail('Выберите окно по ID, чтобы вывести его на передний план.');
  const owner = ctx.sessionId ?? ctx.cwd;
  const frame = typeof args.frame_id === 'string' ? frames.get(args.frame_id) : undefined;
  if ((args.frame_id !== undefined || args.coordinate_space === 'screenshot' || actions.some((action) => action.elementId)) &&
      (!frame || frame.owner !== owner || Date.now() - frame.created > frameLifetime)) {
    return fail('Снимок устарел или принадлежит другому чату. Запросите новый кадр перед действием.');
  }

  if (args.coordinate_space === 'screenshot' && !frame?.image) return fail('Для coordinate_space=screenshot нужен кадр с изображением.');
  const configuredMode = ctx.config.computer.mode ?? 'act';
  const mode = configuredMode === 'act' && MODES.includes(args.mode as ComputerUseMode) ? args.mode as ComputerUseMode : configuredMode;
  const controller = controllerFactory();
  controller.configure(ctx.config.computer);
  const progress = (ru: string, en: string, window?: DesktopWindow) => {
    const step = ctx.config.ui.locale === 'en' ? en : ru;
    ctx.progress?.(window?.title ? `${step} · ${window.title}` : step);
  };
  if (operation === 'windows') {
    if (!controller.listWindows) return fail('Драйвер не поддерживает список окон.');
    progress('Ищет открытые окна', 'Finding open windows');
    const windows = await controller.listWindows();
    ctx.signal?.throwIfAborted();
    return ok(windows.length ? windows.map((item) => `${item.id} ${item.active ? '[активное] ' : ''}${item.title}`).join('\n') : 'В области захвата нет открытых окон.', { summary: `Окна · ${windows.length}`, metadata: { operation, windows } });
  }

  const targetId = args.window_id !== undefined ? String(args.window_id) : frame?.window?.id ?? (operation === 'inspect' ? 'active' : undefined);
  if ((targetId || args.focus_window === true) && (!targetId || !controller.windowInfo)) return fail('Для этой операции нужен поддерживаемый идентификатор окна.');
  if (targetId) progress('Определяет окно', 'Locating window');
  let window = targetId ? await controller.windowInfo!(targetId) : undefined;
  const screen = window ? { width: window.bounds.width, height: window.bounds.height } : await controller.screenInfo();
  const bounds = window?.bounds ?? { left: 0, top: 0, ...screen };
  const prepared = prepareActions(actions, bounds, args.coordinate_space, frame?.image);
  const observe = args.observe !== false;
  const lines: string[] = [];
  let elements: DesktopElement[] = [];
  let actionError = '';
  let captureError = '';
  let inspectionError = '';
  let focusedWindow = false;
  let screenshot: ScreenCapture | undefined;
  const executed: ComputerAction[] = [];
  const delay = Math.min(5000, Math.max(0, Math.round(ctx.config.computer.stepDelayMs ?? 130)));
  const settle = Math.min(5000, Math.max(0, Math.round(asNumber(args.settle_ms ?? args.settleMs) ?? delay)));
  const started = performance.now();
  if (window) lines.push(`Окно ${window.id}: ${window.title}.`);

  if (mode === 'act' && (prepared.length || args.focus_window === true)) {
    try {
      if (frame && (frame.window?.id !== window?.id || !sameBounds(frame.bounds, bounds))) throw new Error('После снимка область окна изменилась. Запросите новый кадр.');
      if (!window && frame?.foreground && controller.windowInfo && (await controller.windowInfo('active')).id !== frame.foreground) {
        throw new Error('После снимка активное окно изменилось. Запросите новый кадр.');
      }
      if (window && prepared.some((action) => CLICKS.has(action.type) && !action.elementId && action.x === undefined)) {
        throw new Error('При клике в выбранном окне укажите координаты или element_id.');
      }
      if (window && args.focus_window === true && !window.active) {
        ctx.signal?.throwIfAborted();
        progress('Переключается на окно', 'Switching to window', window);
        window = await controller.windowInfo!(window.id, true);
        focusedWindow = true;
        if (prepared.length && !sameBounds(window.bounds, bounds)) throw new Error('При переключении окно переместилось. Запросите новый кадр.');
      }
      if (window && !window.active) throw new Error('Окно не находится на переднем плане. Передайте focus_window или выберите другое окно.');
      for (const [index, action] of prepared.entries()) {
        ctx.signal?.throwIfAborted();
        const [ru, en] = ACTION_ACTIVITY[action.type];
        const step = prepared.length > 1 ? ` (${index + 1}/${prepared.length})` : '';
        progress(ru + step, en + step, window);
        if (window && index > 0) {
          const current = await controller.windowInfo!(window.id);
          if (!current.active || !sameBounds(current.bounds, bounds)) throw new Error('Окно сменилось или переместилось между действиями. Остаток пакета остановлен.');
        }
        let resolved = action;
        if (action.elementId) {
          if (!window || !frame || !controller.listElements) throw new Error('Для клика по элементу нужен свежий осмотр окна.');
          const match = /^e([1-9]\d*)$/.exec(action.elementId);
          const expected = match ? frame.elements[Number(match[1]) - 1] : undefined;
          const current = expected && (await controller.listElements(window)).find((item) =>
            item.name === expected.name && item.role === expected.role && sameBounds(item.bounds, expected.bounds));
          if (!current) throw new Error(`Элемент ${action.elementId} изменился. Обновите список элементов окна.`);
          const x = current.bounds.left + Math.floor(current.bounds.width / 2) - bounds.left;
          const y = current.bounds.top + Math.floor(current.bounds.height / 2) - bounds.top;
          resolved = { ...action, x: x / bounds.width * 1000, y: y / bounds.height * 1000 };
        } else if (window && action.type === 'scroll' && action.x === undefined) {
          resolved = { ...action, x: 500, y: 500 };
        }
        await controller.execute(resolved, { signal: ctx.signal, screen: window ? bounds : screen });
        executed.push(resolved);
        if (delay && index < prepared.length - 1 && action.type !== 'wait' && action.type !== 'move') await sleep(delay, ctx.signal);
      }
    } catch (error) {
      actionError = ctx.signal?.aborted ? 'Выполнение остановлено.' : errorMessage(error);
    }
  }
  const actionMs = Math.round(performance.now() - started);
  const describeActions = (items: ComputerAction[]) => items.map(describeAction).join(' → ') || '—';
  if (!prepared.length && observe) lines.push(`ComputerUse: снимок экрана ${screen.width}×${screen.height}.`);
  else if (!prepared.length && operation === 'inspect') lines.push('ComputerUse: осмотр элементов окна.');
  else if (!prepared.length) lines.push('ComputerUse: ввод не запрошен.');
  else if (mode === 'act') lines.push(`ComputerUse выполнил ${executed.length} из ${prepared.length} действий за ${actionMs} мс: ${describeActions(executed)}.`);
  else lines.push(`ComputerUse · запланировано ${prepared.length} действий: ${describeActions(prepared)}.`);

  let observedWindow = window;
  if (!ctx.signal?.aborted) {
    if (observe && prepared.length && mode === 'act' && settle) {
      progress('Ждёт обновления экрана', 'Waiting for the screen to update', window);
      await sleep(settle, ctx.signal).catch((error) => { if (!ctx.signal?.aborted) throw error; });
    }
    if (window && !ctx.signal?.aborted) {
      try { observedWindow = await controller.windowInfo!(window.id); }
      catch (error) { observedWindow = undefined; captureError = errorMessage(error); }
    }
    if (operation === 'inspect' && observedWindow && !ctx.signal?.aborted) {
      progress('Изучает элементы окна', 'Inspecting window elements', observedWindow);
      try { elements = await controller.listElements?.(observedWindow) ?? []; }
      catch (error) { inspectionError = errorMessage(error); lines.push(`Дерево элементов недоступно: ${inspectionError}.`); }
    }
    if (observe && !captureError && !ctx.signal?.aborted) {
      progress('Снимает экран', 'Capturing screen', observedWindow);
      try {
        if (observedWindow && !observedWindow.active) throw new Error('Выбранное окно ушло с переднего плана. Получите снимок активного окна или верните нужное окно на передний план.');
        screenshot = await controller.capture({
          maxWidth: Math.min(1920, Math.max(640, Math.round(asNumber(args.max_width) ?? 1368))),
          quality: Math.min(95, Math.max(30, Math.round(asNumber(args.quality) ?? 72))),
          region: observedWindow?.bounds,
        });
      } catch (error) { captureError = errorMessage(error); }
    }
  }
  const foreground = !ctx.signal?.aborted && (screenshot || elements.length) && !observedWindow && controller.windowInfo
    ? await controller.windowInfo('active').then((current) => current.id, () => undefined)
    : undefined;
  const displayWindow = observedWindow ?? window;
  const activity = {
    tool: 'ComputerUse', operation, mode, screen, executed: executed.length, requested: prepared.length, actionMs,
    ...(displayWindow ? { window: displayWindow } : {}),
    ...(focusedWindow ? { focusedWindow: true } : {}),
  };
  if (ctx.signal?.aborted) {
    return fail(`${lines.join('\n')}\nВыполнение остановлено пользователем.`, {
      summary: 'Отменено', metadata: { ...activity, cancelled: true },
    });
  }
  let imagePart: ImagePart | undefined;
  if (screenshot) {
    const dir = path.join(artifactsDir(), 'computer');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `shot-${randomUUID()}.jpg`);
    fs.writeFileSync(file, screenshot.jpeg);
    imagePart = { type: 'image', path: file, mimeType: 'image/jpeg', alt: observedWindow ? `Окно ${observedWindow.title}` : 'Свежий снимок рабочего стола' };
  }
  let frameId: string | undefined;
  if (screenshot || elements.length) {
    const afterBounds = observedWindow?.bounds ?? { left: 0, top: 0, width: screenshot?.screenWidth ?? bounds.width, height: screenshot?.screenHeight ?? bounds.height };
    frameId = attachFrame(owner, screenshot, afterBounds, elements, observedWindow, foreground);
    if (screenshot) lines.push(`Снимок ${screenshot.width}×${screenshot.height}, frame_id ${frameId}. Для координат на этом снимке используйте coordinate_space=screenshot.`);
    else lines.push(`Осмотр окна, frame_id ${frameId}.`);
    for (const [index, item] of elements.entries()) lines.push(`e${index + 1} [${item.role}] ${item.name}${item.focused ? ' (фокус)' : ''}`);
  }
  if (captureError) lines.push(`Снимок не получен: ${captureError}`);
  if (actionError) lines.push(`Ошибка: ${actionError}`);
  const failure = !!actionError || (!!captureError && !elements.length) || (operation === 'inspect' && !screenshot && !elements.length);
  return {
    ...(failure ? fail(lines.join('\n')) : ok(lines.join('\n'))),
    summary: failure ? 'ComputerUse · действие или наблюдение прервано' : `ComputerUse · ${executed.length ? describeActions(executed).slice(0, 100) : window?.title || 'снимок экрана'}`,
    ...(imagePart ? { media: [imagePart] } : {}),
    metadata: { ...activity,
      ...(frameId ? { frameId } : {}), ...(screenshot ? { screenshotWidth: screenshot.width, screenshotHeight: screenshot.height } : {}),
      ...(operation === 'inspect' ? { elements: elements.map(({ name, role }) => ({ name, role })) } : {}),
      ...(actionError ? { error: actionError } : {}), ...(captureError ? { captureError } : {}),
      ...(inspectionError ? { inspectionError } : {}) },
  };
}

export const computerUseTool: ToolDefinition = {
  name: 'computer_use',
  title: 'ComputerUse',
  description: 'Observe and control the local desktop. operation=windows lists window IDs; inspect reads accessible elements and captures the active or selected window. Act with a short batch of clicks, text, keys, scrolls, drag or wait. For window actions specify window_id; focus_window explicitly brings it forward. Prefer element_id from inspect or coordinates from the last frame_id. Inspect the result after a change in UI.',
  parameters: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['windows', 'inspect', 'act'] },
      window_id: { type: 'string', description: 'An ID returned by windows, or active.' },
      focus_window: { type: 'boolean', description: 'Bring the requested window forward before inspecting or acting.' },
      frame_id: { type: 'string', description: 'The current observation ID. Required for screenshot coordinates and element_id.' },
      actions: { type: 'array', maxItems: 16, items: actionSchema },
      action: actionSchema,
      mode: { type: 'string', enum: MODES },
      observe: { type: 'boolean', description: 'Include a fresh image, true by default. Inspect can return accessible elements without an image.' },
      settle_ms: { type: 'integer', minimum: 0, maximum: 5000 },
      max_width: { type: 'integer', minimum: 640, maximum: 1920 },
      quality: { type: 'integer', minimum: 30, maximum: 95 },
      coordinate_space: { type: 'string', enum: ['normalized', 'pixels', 'screenshot'], description: 'Default: normalized 0–1000 within the selected screen/window. Pixels use the unscaled region. Screenshot uses the last image pixels.' },
    },
    additionalProperties: false,
  },
  category: 'exec',
  async execute(args, ctx) {
    try { return await onDesktop(ctx.signal, () => runComputerUse(args, ctx)); }
    catch (error) {
      if (ctx.signal?.aborted) return fail('Выполнение остановлено пользователем.', { summary: 'Отменено', metadata: { cancelled: true } });
      return fail(`ComputerUse: ${errorMessage(error)}`);
    }
  },
};
