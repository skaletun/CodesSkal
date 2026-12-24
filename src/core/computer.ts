import type { SkalDeepAction } from './types.js';
import type { AppConfig } from './types.js';
import { errorMessage, sleep } from './util.js';

type NutModule = typeof import('@nut-tree-fork/nut-js');

let nutPromise: Promise<NutModule> | undefined;
async function loadNut(): Promise<NutModule> {
  if (!nutPromise) nutPromise = import('@nut-tree-fork/nut-js');
  try {
    return await nutPromise;
  } catch (error) {
    nutPromise = undefined;
    throw new Error(`Не удалось загрузить библиотеку управления рабочим столом: ${errorMessage(error)}`);
  }
}

export interface ScreenCapture {
  dataUrl: string;
  base64: string;
  jpeg: Buffer;
  screenWidth: number;
  screenHeight: number;
  width: number;
  height: number;
  capturedAt: string;
}

const SPEED_PX_PER_SEC: Record<AppConfig['computer']['mouseSpeed'], number> = {
  slow: 420,
  normal: 1500,
  fast: 4200,
};

export class ComputerController {
  private speed: AppConfig['computer']['mouseSpeed'] = 'normal';

  configure(config: AppConfig['computer']): void {
    this.speed = config.mouseSpeed || 'normal';
  }

  async screenInfo(): Promise<{ width: number; height: number }> {
    const nut = await loadNut();
    return { width: await nut.screen.width(), height: await nut.screen.height() };
  }

  /**
   * Foreground window title, when the OS exposes it. Helps the planner stay oriented after a
   * step changed focus. Never includes window contents; failures are silently ignored.
   */
  async activeWindowTitle(): Promise<string | undefined> {
    try {
      const nut = await loadNut();
      const getter = (nut as unknown as { getActiveWindow?: () => Promise<{ title?: unknown }> }).getActiveWindow;
      if (!getter) return undefined;
      const win = await getter.call(nut);
      const title = await Promise.resolve(win?.title);
      const value = typeof title === 'string' ? title.trim() : '';
      return value ? value.slice(0, 140) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Capture the primary display and encode it as a compact JPEG plus a data URL for the UI. */
  async capture(options: { maxWidth?: number; quality?: number } = {}): Promise<ScreenCapture> {
    const nut = await loadNut();
    const sharp = (await import('sharp')).default;
    const screenWidth = await nut.screen.width();
    const screenHeight = await nut.screen.height();
    const grabbed = await nut.screen.grab();
    const raw = Buffer.from(grabbed.data as unknown as ArrayLike<number>);
    const expected = grabbed.width * grabbed.height * 4;
    if (raw.length < expected) throw new Error(`Захват экрана вернул неожиданный размер (${raw.length} вместо ${expected} байт).`);
    // nut-js/libnut returns RGBA on Windows and macOS. On some Linux builds it is BGRA; probe a pixel if needed later.
    const pipeline = sharp(raw.subarray(0, expected), {
      raw: { width: grabbed.width, height: grabbed.height, channels: 4 },
    });
    const maxWidth = options.maxWidth ?? 1400;
    const resized = grabbed.width > maxWidth
      ? pipeline.resize({ width: maxWidth, withoutEnlargement: true })
      : pipeline;
    const jpeg = await resized.jpeg({ quality: options.quality ?? 74, chromaSubsampling: '4:2:0' }).toBuffer();
    const outMeta = await sharp(jpeg).metadata();
    const base64 = jpeg.toString('base64');
    return {
      dataUrl: `data:image/jpeg;base64,${base64}`,
      base64,
      jpeg,
      screenWidth,
      screenHeight,
      width: outMeta.width ?? grabbed.width,
      height: outMeta.height ?? grabbed.height,
      capturedAt: new Date().toISOString(),
    };
  }

  private keyCode(nut: NutModule, rawName: string): number {
    const name = rawName.trim();
    const upper = name.toUpperCase();
    const KeyEnum = nut.Key as unknown as Record<string, number>;
    const aliases: Record<string, string> = {
      ENTER: 'Enter', RETURN: 'Return', ESC: 'Escape', ESCAPE: 'Escape', TAB: 'Tab', SPACE: 'Space',
      BACKSPACE: 'Backspace', DELETE: 'Delete', DEL: 'Delete', INSERT: 'Insert', INS: 'Insert',
      HOME: 'Home', END: 'End', PAGEUP: 'PageUp', PAGEDOWN: 'PageDown', UP: 'Up', DOWN: 'Down', LEFT: 'Left', RIGHT: 'Right',
      CTRL: 'LeftControl', CONTROL: 'LeftControl', LCTRL: 'LeftControl', RCTRL: 'RightControl',
      SHIFT: 'LeftShift', LSHIFT: 'LeftShift', RSHIFT: 'RightShift',
      ALT: 'LeftAlt', OPTION: 'LeftAlt', LALT: 'LeftAlt', RALT: 'RightAlt',
      META: 'LeftMeta', WIN: 'LeftMeta', WINDOWS: 'LeftMeta', CMD: 'LeftMeta', COMMAND: 'LeftMeta', SUPER: 'LeftMeta',
      PLUS: 'Add', MINUS: 'Minus', COMMA: 'Comma', PERIOD: 'Period', DOT: 'Period', SLASH: 'Slash',
      PRINTSCREEN: 'Print', PRINT: 'Print', CAPSLOCK: 'CapsLock', NUM_LOCK: 'NumLock',
    };
    if (/^F([1-9]|1[0-2])$/.test(upper)) return KeyEnum[upper];
    const candidate = aliases[upper] ?? (upper.length === 1 ? upper : undefined) ?? name;
    if (candidate && candidate in KeyEnum) return KeyEnum[candidate];
    // Digits are named Num0..Num9 in nut-js.
    if (/^[0-9]$/.test(name) && `Num${name}` in KeyEnum) return KeyEnum[`Num${name}`];
    throw new Error(`Неизвестная клавиша: ${rawName}`);
  }

  private async moveTo(nut: NutModule, x: number, y: number, signal?: AbortSignal): Promise<void> {
    const from = await nut.mouse.getPosition();
    const dx = x - from.x;
    const dy = y - from.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 1) {
      await nut.mouse.setPosition(new nut.Point(Math.round(x), Math.round(y)));
      return;
    }
    const speed = SPEED_PX_PER_SEC[this.speed] ?? SPEED_PX_PER_SEC.normal;
    const duration = Math.min(950, Math.max(60, (distance / speed) * 1000));
    const steps = Math.min(36, Math.max(3, Math.round(duration / 18)));
    const stepDelay = duration / steps;
    for (let i = 1; i <= steps; i++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const t = i / steps;
      // Ease-out cubic for a natural, decelerating pointer.
      const eased = 1 - Math.pow(1 - t, 3);
      await nut.mouse.setPosition(new nut.Point(Math.round(from.x + dx * eased), Math.round(from.y + dy * eased)));
      if (stepDelay >= 4) await sleep(stepDelay, signal).catch(() => undefined);
    }
  }

  /** Press keys one by one (modifiers first), then release in reverse order. Reliable across libnut quirks. */
  private async pressKeySequence(nut: NutModule, keys: string[], holdMs = 35, signal?: AbortSignal): Promise<void> {
    const codes = keys.map((key) => this.keyCode(nut, key));
    for (const code of codes) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      await nut.keyboard.pressKey(code);
      await sleep(14, signal).catch(() => undefined);
    }
    try {
      await sleep(holdMs, signal).catch(() => undefined);
    } finally {
      for (const code of [...codes].reverse()) {
        try { await nut.keyboard.releaseKey(code); } catch { /* best-effort release */ }
        await sleep(10).catch(() => undefined);
      }
    }
  }

  /**
   * Reliable text entry: put the exact Unicode text on the clipboard and paste it, preserving
   * the previous plain-text clipboard. libnut.typeString loses Cyrillic/emoji and mis-handles
   * shifted punctuation on several Windows layouts. Falls back to keyboard.type if needed.
   */
  private async typeText(nut: NutModule, text: string, signal?: AbortSignal): Promise<void> {
    if (!text) return;
    const clipboard = (nut as unknown as { clipboard?: { getContent: () => Promise<string>; setContent: (value: string) => Promise<void> } }).clipboard;
    let previous: string | undefined;
    let pasted = false;
    if (clipboard?.setContent) {
      try {
        try { previous = await clipboard.getContent(); } catch { previous = undefined; }
        await clipboard.setContent(text);
        await sleep(55, signal).catch(() => undefined);
        await this.pressKeySequence(nut, [process.platform === 'darwin' ? 'META' : 'CTRL', 'V'], 28, signal);
        await sleep(70, signal).catch(() => undefined);
        pasted = true;
      } catch (error) {
        if (signal?.aborted) throw error;
      } finally {
        if (previous !== undefined) {
          await sleep(50).catch(() => undefined);
          try { await clipboard.setContent(previous); } catch { /* clipboard may be locked by another app */ }
        }
      }
    }
    if (!pasted) {
      // Fallback for platforms where clipboard provider is unavailable.
      await nut.keyboard.type(text);
    }
  }

  /**
   * Execute one action. Coordinates x/y/toX/toY are normalized to 0..1000 of the screen,
   * making them independent of screenshot downscaling.
   */
  async execute(action: SkalDeepAction, options: { signal?: AbortSignal; screen?: { width: number; height: number } } = {}): Promise<void> {
    const nut = await loadNut();
    nut.keyboard.config.autoDelayMs = 8;
    nut.mouse.config.autoDelayMs = 0;
    const screen = options.screen ?? (await this.screenInfo());
    const toPx = (value: number | undefined, axis: 'x' | 'y'): number => {
      const limit = axis === 'x' ? screen.width : screen.height;
      const n = Number.isFinite(value) ? Number(value) : 0;
      return Math.min(limit - 1, Math.max(0, Math.round((Math.max(0, Math.min(1000, n)) / 1000) * limit)));
    };
    const buttonFor = (name: string | undefined) => {
      if (name === 'right') return nut.Button.RIGHT;
      if (name === 'middle') return nut.Button.MIDDLE;
      return nut.Button.LEFT;
    };
    const type = action.type;
    switch (type) {
      case 'move': {
        await this.moveTo(nut, toPx(action.x, 'x'), toPx(action.y, 'y'), options.signal);
        break;
      }
      case 'click':
      case 'double_click':
      case 'right_click':
      case 'middle_click': {
        if (action.x !== undefined && action.y !== undefined) {
          await this.moveTo(nut, toPx(action.x, 'x'), toPx(action.y, 'y'), options.signal);
        }
        const btn = type === 'right_click' ? nut.Button.RIGHT : type === 'middle_click' ? nut.Button.MIDDLE : buttonFor(action.button);
        if (type === 'double_click') await nut.mouse.doubleClick(btn);
        else await nut.mouse.click(btn);
        break;
      }
      case 'drag': {
        const x1 = toPx(action.x, 'x'), y1 = toPx(action.y, 'y');
        const x2 = toPx(action.toX, 'x'), y2 = toPx(action.toY, 'y');
        await this.moveTo(nut, x1, y1, options.signal);
        await nut.mouse.pressButton(buttonFor(action.button));
        try {
          const steps = 18;
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const eased = 1 - Math.pow(1 - t, 2);
            await nut.mouse.setPosition(new nut.Point(Math.round(x1 + (x2 - x1) * eased), Math.round(y1 + (y2 - y1) * eased)));
            await sleep(14);
          }
        } finally {
          await nut.mouse.releaseButton(buttonFor(action.button));
        }
        break;
      }
      case 'scroll': {
        if (action.x !== undefined && action.y !== undefined) {
          await this.moveTo(nut, toPx(action.x, 'x'), toPx(action.y, 'y'), options.signal);
        }
        const amount = Math.min(25, Math.max(1, Math.round(action.amount ?? 3)));
        if (action.direction === 'up') await nut.mouse.scrollUp(amount);
        else if (action.direction === 'left') await nut.mouse.scrollLeft(amount);
        else if (action.direction === 'right') await nut.mouse.scrollRight(amount);
        else await nut.mouse.scrollDown(amount);
        break;
      }
      case 'type': {
        const text = action.text ?? '';
        if (text) await this.typeText(nut, text, options.signal);
        break;
      }
      case 'key': {
        if (!action.key) throw new Error('Не указана клавиша для key.');
        const code = this.keyCode(nut, action.key);
        await nut.keyboard.pressKey(code);
        await sleep(22);
        await nut.keyboard.releaseKey(code);
        break;
      }
      case 'hotkey': {
        const keys = (action.keys ?? (action.key ? [action.key] : [])).filter(Boolean);
        if (!keys.length) throw new Error('Не указаны клавиши для hotkey.');
        await this.pressKeySequence(nut, keys, 35, options.signal);
        break;
      }
      case 'wait': {
        await sleep(Math.min(10_000, Math.max(50, Math.round(Number(action.amount) || 500))), options.signal);
        break;
      }
      case 'say':
      case 'finish':
        break;
      default:
        throw new Error(`Неизвестное действие SkalDeep: ${String(type)}`);
    }
  }

  async executeAll(actions: SkalDeepAction[], options: { signal?: AbortSignal; screen?: { width: number; height: number }; stepDelayMs?: number } = {}): Promise<SkalDeepAction[]> {
    const executed: SkalDeepAction[] = [];
    for (const action of actions) {
      if (options.signal?.aborted) break;
      try {
        await this.execute(action, options);
        executed.push(action);
      } catch (error) {
        if ((error as Error).name === 'AbortError') break;
        executed.push(action);
        throw new Error(`${errorMessage(error)} (действие: ${JSON.stringify(action)})`);
      }
      if (options.stepDelayMs && action.type !== 'wait') await sleep(options.stepDelayMs, options.signal).catch(() => undefined);
    }
    return executed;
  }
}

/** Test/doctor helper: verify capture and input provider are usable without clicking anything. */
export async function probeComputer(config: AppConfig): Promise<{ ok: boolean; screen?: { width: number; height: number }; captureBytes?: number; error?: string }> {
  try {
    const controller = new ComputerController();
    controller.configure(config.computer);
    const info = await controller.screenInfo();
    const capture = await controller.capture({ maxWidth: 960, quality: 55 });
    return { ok: true, screen: info, captureBytes: capture.jpeg.length };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
