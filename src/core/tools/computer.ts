import fs from 'node:fs';
import path from 'node:path';
import type { ImagePart, SkalDeepAction, SkalDeepMode } from '../types.js';
import { artifactsDir } from '../config.js';
import { ComputerController } from '../computer.js';
import { errorMessage, sleep } from '../util.js';
import { fail, ok, type ToolContext, type ToolDefinition } from './types.js';

const ACTION_TYPES = ['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'type', 'key', 'hotkey', 'wait', 'screenshot'] as const;

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

/** Lenient normalisation of one tool action (models often use Claude/UI-TARS aliases). */
export function normalizeComputerToolAction(raw: unknown): SkalDeepAction | undefined {
  if (typeof raw === 'string') {
    const type = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (type === 'screenshot' || type === 'observe' || type === 'look') return { type: 'move', x: -1, y: -1 };
    if ((ACTION_TYPES as readonly string[]).includes(type)) return { type: type as SkalDeepAction['type'] };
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
  if (type === 'scroll' && rawType === 'scroll_down') { /* default direction down */ }
  const action: SkalDeepAction = { type: type as SkalDeepAction['type'] };
  const x = asNumber(a.x ?? a.left ?? a.startX ?? a.start_x);
  const y = asNumber(a.y ?? a.top ?? a.startY ?? a.start_y);
  if (x !== undefined) action.x = x;
  if (y !== undefined) action.y = y;
  const toX = asNumber(a.toX ?? a.to_x ?? a.endX ?? a.end_x ?? a.x2);
  const toY = asNumber(a.toY ?? a.to_y ?? a.endY ?? a.end_y ?? a.y2);
  if (toX !== undefined) action.toX = toX;
  if (toY !== undefined) action.toY = toY;
  if (typeof a.button === 'string' && ['left', 'right', 'middle'].includes(a.button.toLowerCase())) action.button = a.button.toLowerCase() as SkalDeepAction['button'];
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
  if (typeof a.direction === 'string' && ['up', 'down', 'left', 'right'].includes(a.direction.toLowerCase())) action.direction = a.direction.toLowerCase() as SkalDeepAction['direction'];
  const amount = asNumber(a.amount ?? a.count ?? a.steps ?? a.clicks);
  if (amount !== undefined) action.amount = amount;
  if (typeof a.summary === 'string') action.summary = a.summary;
  if (typeof a.risk === 'string' && ['low', 'medium', 'high'].includes(a.risk.toLowerCase())) action.risk = a.risk.toLowerCase() as SkalDeepAction['risk'];
  if (typeof a.reason === 'string') action.reason = a.reason;
  if (action.type === 'scroll' && !action.direction) action.direction = action.amount !== undefined && action.amount < 0 ? 'up' : 'down';
  if (action.type === 'type' && !action.text) return undefined;
  if (action.type === 'wait') action.amount = Math.min(10_000, Math.max(50, Math.round(action.amount ?? 500)));
  return action;
}

function describeAction(action: SkalDeepAction): string {
  if (action.type === 'type') return `type «${(action.text ?? '').slice(0, 70)}${(action.text ?? '').length > 70 ? '…' : ''}»`;
  if (action.type === 'key') return `key ${action.key ?? ''}`;
  if (action.type === 'hotkey') return `hotkey ${(action.keys ?? []).join('+')}`;
  if (action.type === 'scroll') return `scroll ${action.direction ?? 'down'} ×${Math.round(action.amount ?? 3)}`;
  if (action.type === 'drag') return `drag (${Math.round(action.x ?? 0)},${Math.round(action.y ?? 0)})→(${Math.round(action.toX ?? 0)},${Math.round(action.toY ?? 0)})`;
  if (action.type === 'wait') return `wait ${Math.round(action.amount ?? 500)}ms`;
  if (action.x !== undefined && action.y !== undefined) return `${action.type} (${Math.round(action.x)},${Math.round(action.y)})`;
  return action.type;
}

function actionsFromArgs(args: Record<string, unknown>): { actions: SkalDeepAction[]; observeOnly: boolean; invalid: number } {
  const rawList: unknown[] = Array.isArray(args.actions) ? args.actions : args.action !== undefined ? [args.action] : [];
  const actions: SkalDeepAction[] = [];
  let invalid = 0;
  let observeOnly = rawList.length === 0;
  for (const raw of rawList.slice(0, 16)) {
    const action = normalizeComputerToolAction(raw);
    if (!action) { invalid++; continue; }
    if (action.type === 'move' && action.x === -1 && action.y === -1) { observeOnly = true; continue; }
    actions.push(action);
  }
  return { actions, observeOnly: observeOnly && actions.length === 0, invalid };
}

const MODES: readonly SkalDeepMode[] = ['act', 'dry-run', 'guide'];

export interface ComputerUseControllerLike {
  configure(config: ToolContext['config']['computer']): void;
  screenInfo(): Promise<{ width: number; height: number }>;
  execute(action: SkalDeepAction, options?: { signal?: AbortSignal; screen?: { width: number; height: number } }): Promise<void>;
  capture(options?: { maxWidth?: number; quality?: number }): Promise<{ dataUrl: string; base64: string; jpeg: Buffer; screenWidth: number; screenHeight: number; width: number; height: number; capturedAt: string }>;
}

/** Test seam: production always creates the real desktop controller. */
let controllerFactory = (): ComputerUseControllerLike => new ComputerController();
export function setComputerUseControllerFactory(factory: () => ComputerUseControllerLike): void {
  controllerFactory = factory;
}

/**
 * ComputerUse: fast vision-driven desktop control for ordinary CodesSkal sessions.
 * One call can run a short batch of mouse/keyboard actions and returns a fresh screenshot as
 * attached media for the next model turn, so the normal agent loop can see → act → verify
 * without entering SkalDeep's autonomous loop. Coordinates are normalised 0..1000 like SkalDeep.
 */
export const computerUseTool: ToolDefinition = {
  name: 'computer_use',
  title: 'ComputerUse',
  description: 'ComputerUse — реально управляет компьютером вне SkalDeep: снимок экрана, движение/клики мыши, перетаскивание, прокрутка, ввод текста и клавиши в любых приложениях. Один вызов может выполнить до 16 действий подряд, затем возвращает свежий скриншот (изображение придёт следующим сообщением) для проверки результата. Координаты x/y/toX/toY нормализованы 0..1000 по экрану: (0,0) — левый верхний угол, (500,500) — центр, (1000,1000) — правый нижний. Без actions просто делает снимок экрана. Используй для GUI-задач: открыть приложение, нажать кнопку, заполнить поле, посмотреть что на экране. Рискованные действия (отправка, оплата, удаление) в режиме Agent требуют подтверждения пользователя; в режиме Превью (dry-run) инструмент только показывает план без ввода; в режиме Подсказка (guide) возвращает скриншот и координаты цели.',
  parameters: {
    type: 'object',
    properties: {
      actions: {
        type: 'array',
        maxItems: 16,
        description: 'Последовательность действий. Если не указана — просто вернуть свежий скриншот экрана.',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'type', 'key', 'hotkey', 'wait'], description: 'move — навести; click/double_click/right_click/middle_click — клик; drag — перетащить; scroll — прокрутить; type — напечатать text; key — нажать одну клавишу; hotkey — комбинация keys; wait — подождать amount мс.' },
            x: { type: 'number', description: 'X в диапазоне 0..1000 (нормализовано по ширине экрана). Для scroll — необязательная точка под курсором.' },
            y: { type: 'number', description: 'Y в диапазоне 0..1000 (нормализовано по высоте экрана).' },
            toX: { type: 'number', description: 'Конечный X для drag (0..1000).' },
            toY: { type: 'number', description: 'Конечный Y для drag (0..1000).' },
            text: { type: 'string', description: 'Текст для type.' },
            key: { type: 'string', description: 'Клавиша для key: Enter, Esc, Tab, Up, Down, Left, Right, Backspace, Delete, F5, буква или цифра.' },
            keys: { type: 'array', items: { type: 'string' }, description: 'Клавиши для hotkey, например ["CTRL","C"] или ["WIN","R"].' },
            direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Направление прокрутки.' },
            amount: { type: 'number', description: 'Сила прокрутки (1..15) или задержка wait в мс.' },
            button: { type: 'string', enum: ['left', 'right', 'middle'] },
            reason: { type: 'string', description: 'Коротко, зачем это действие (показывается в подтверждении и истории).' },
          },
          required: ['type'],
          additionalProperties: false,
        },
      },
      action: {
        type: 'object',
        description: 'Одно действие — альтернатива массиву actions.',
        properties: {
          type: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'type', 'key', 'hotkey', 'wait'] },
          x: { type: 'number' }, y: { type: 'number' }, toX: { type: 'number' }, toY: { type: 'number' },
          text: { type: 'string' }, key: { type: 'string' }, keys: { type: 'array', items: { type: 'string' } },
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'number' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] }, reason: { type: 'string' },
        },
        required: ['type'],
        additionalProperties: false,
      },
      mode: { type: 'string', enum: ['act', 'dry-run', 'guide'], description: 'Переопределить режим: act — выполнять (по умолчанию из настроек); dry-run — только план без ввода; guide — подсказка координат.' },
      observe: { type: 'boolean', description: 'Вернуть свежий скриншот после действий. По умолчанию true.' },
      settle_ms: { type: 'integer', description: 'Сколько миллисекунд подождать перед итоговым снимком, чтобы интерфейс успел обновиться (0..5000, по умолчанию 220).' },
      max_width: { type: 'integer', description: 'Ширина скриншота в пикселях (800..1920, по умолчанию 1368).' },
      quality: { type: 'integer', description: 'Качество JPEG 30..95 (по умолчанию 72).' },
      coordinate_space: { type: 'string', enum: ['normalized', 'pixels'], description: 'normalized (по умолчанию) — координаты 0..1000; pixels — реальные пиксели экрана, будут пересчитаны автоматически.' },
    },
    additionalProperties: false,
  },
  category: 'exec',
  async execute(args, ctx: ToolContext) {
    const { actions, invalid } = actionsFromArgs(args);
    if (invalid > 0 && actions.length === 0) return fail('ComputerUse: не удалось разобрать действия. Укажи type (click, type, key, hotkey, scroll, drag, move, wait) и нужные поля.');
    const config = ctx.config.computer;
    const mode = MODES.includes(String(args.mode) as SkalDeepMode) ? String(args.mode) as SkalDeepMode : (config.mode ?? 'act');
    const controller = controllerFactory();
    controller.configure(config);
    let screen: { width: number; height: number };
    try {
      screen = await controller.screenInfo();
    } catch (error) {
      return fail(`ComputerUse: не удалось получить доступ к экрану: ${errorMessage(error)}`);
    }
    const space = args.coordinate_space === 'pixels' ? 'pixels' : 'normalized';
    const toNormalized = (value: number | undefined, limit: number): number | undefined => {
      if (value === undefined || !Number.isFinite(value)) return undefined;
      return space === 'pixels' ? Math.max(0, Math.min(1000, (value / Math.max(1, limit)) * 1000)) : Math.max(0, Math.min(1000, value));
    };
    const prepared = actions.map((action) => {
      const next: SkalDeepAction = { ...action };
      if (next.x !== undefined) next.x = toNormalized(next.x, screen.width);
      if (next.y !== undefined) next.y = toNormalized(next.y, screen.height);
      if (next.toX !== undefined) next.toX = toNormalized(next.toX, screen.width);
      if (next.toY !== undefined) next.toY = toNormalized(next.toY, screen.height);
      if (next.type === 'hotkey' && next.keys?.length) next.keys = next.keys.map((key) => key.trim()).filter(Boolean);
      if (next.type === 'key' && !next.key) next.key = '';
      return next;
    });
    const executed: SkalDeepAction[] = [];
    let actionError = '';
    const started = Date.now();
    if (mode === 'act') {
      for (const action of prepared) {
        if (ctx.signal?.aborted) break;
        try {
          await controller.execute(action, { signal: ctx.signal, screen });
          executed.push(action);
        } catch (error) {
          if ((error as Error).name === 'AbortError' || ctx.signal?.aborted) break;
          actionError = `${errorMessage(error)} (действие: ${describeAction(action)})`;
          break;
        }
      }
    }
    const actionMs = Date.now() - started;
    const observe = args.observe !== false;
    let screenshot: Awaited<ReturnType<ComputerUseControllerLike['capture']>> | undefined;
    let captureError = '';
    let imagePart: ImagePart | undefined;
    if (observe) {
      const settle = Math.min(5000, Math.max(0, Math.round(asNumber(args.settle_ms ?? args.settleMs) ?? 220)));
      if (mode === 'act' && prepared.length > 0 && settle > 0) await sleep(settle, ctx.signal).catch(() => undefined);
      try {
        const maxWidth = Math.min(1920, Math.max(800, Math.round(asNumber(args.max_width) ?? 1368)));
        const quality = Math.min(95, Math.max(30, Math.round(asNumber(args.quality) ?? 72)));
        screenshot = await controller.capture({ maxWidth, quality });
        const dir = path.join(artifactsDir(), 'computer');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `shot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`);
        fs.writeFileSync(file, screenshot.jpeg);
        imagePart = { type: 'image', path: file, mimeType: 'image/jpeg', alt: 'Свежий скриншот экрана после ComputerUse' };
      } catch (error) {
        if (!ctx.signal?.aborted) captureError = errorMessage(error);
      }
    }
    const modeRu: Record<SkalDeepMode, string> = { act: 'Действие', 'dry-run': 'Превью (без ввода)', guide: 'Подсказка (без ввода)' };
    const lines: string[] = [];
    if (prepared.length === 0) {
      lines.push(`ComputerUse: снимок экрана ${screen.width}×${screen.height}.`);
    } else if (mode === 'act') {
      lines.push(`ComputerUse выполнил ${executed.length} из ${prepared.length} действий за ${actionMs} мс: ${executed.map(describeAction).join(' → ') || '—'}.`);
    } else {
      lines.push(`ComputerUse · ${modeRu[mode]}: запланировано ${prepared.length} действий (мышь и клавиатура не задействованы): ${prepared.map(describeAction).join(' → ')}.`);
    }
    if (screenshot) lines.push(`Свежий скриншот ${screenshot.width}×${screenshot.height} (экран ${screenshot.screenWidth}×${screenshot.screenHeight}) приложен к следующему сообщению — рассмотри его и проверь результат. Координаты действий: X 0..1000 слева направо, Y 0..1000 сверху вниз.`);
    else if (observe && captureError) lines.push(`Снимок экрана не получен: ${captureError}`);
    else if (!observe) lines.push('Скриншот не запрошен (observe:false).');
    if (invalid > 0) lines.push(`Пропущено нераспознанных действий: ${invalid}.`);
    if (actionError) lines.push(`Ошибка действия: ${actionError}. Остальные действия после неё не выполнялись.`);
    return {
      ...(actionError ? fail(lines.join('\n')) : ok(lines.join('\n'))),
      summary: actionError
        ? `ComputerUse: ошибка — ${actionError.slice(0, 120)}`
        : mode !== 'act'
          ? `ComputerUse · ${modeRu[mode]} · ${prepared.length} шаг(ов)`
          : prepared.length > 0
            ? `ComputerUse · ${executed.map(describeAction).join(' · ').slice(0, 110)}${executed.length ? ` · ${(actionMs / 1000).toFixed(1)} с` : ''}`
            : `ComputerUse · снимок экрана`,
      ...(imagePart ? { media: [imagePart] } : {}),
      metadata: { tool: 'ComputerUse', mode, screen, executed: executed.length, requested: prepared.length, actionMs, ...(screenshot ? { screenshotWidth: screenshot.width, screenshotHeight: screenshot.height } : {}), ...(actionError ? { error: actionError } : {}) },
    };
  },
};
