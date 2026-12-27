import type { AppConfig, ComputerAction } from './types.js';
import { errorMessage } from './util.js';
import { LegacyComputerController } from './computer-legacy.js';
import { computerRequest } from './computer-worker.js';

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

export interface DesktopRect { left: number; top: number; width: number; height: number }
export interface DesktopWindow { id: string; title: string; bounds: DesktopRect; active: boolean }
export interface DesktopElement { name: string; role: string; bounds: DesktopRect; focused: boolean }

export function sameBounds(a: DesktopRect, b: DesktopRect): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

export function containsPoint(rect: DesktopRect, x: number, y: number): boolean {
  return x >= rect.left && y >= rect.top && x < rect.left + rect.width && y < rect.top + rect.height;
}

export class ComputerController {
  private readonly legacy = process.platform === 'win32' ? undefined : new LegacyComputerController();
  private speed: AppConfig['computer']['mouseSpeed'] = 'normal';

  configure(config: AppConfig['computer']): void {
    this.speed = config.mouseSpeed || 'normal';
    this.legacy?.configure(config);
  }

  async screenInfo(): Promise<{ width: number; height: number }> {
    if (this.legacy) return this.legacy.screenInfo();
    const { width, height } = await computerRequest<DesktopRect>({ op: 'screen' });
    return { width, height };
  }

  listWindows(): Promise<DesktopWindow[]> {
    return this.legacy?.listWindows() ?? computerRequest({ op: 'windows' });
  }

  windowInfo(id: string, focus = false): Promise<DesktopWindow> {
    return this.legacy?.windowInfo(id, focus) ?? computerRequest({ op: 'window', target: id, focus });
  }

  async listElements(window: DesktopWindow): Promise<DesktopElement[]> {
    if (this.legacy) return this.legacy.listElements(window);
    const elements = await computerRequest<DesktopElement[]>({ op: 'elements', target: window.id });
    return elements.filter(({ bounds }) => containsPoint(window.bounds,
      bounds.left + Math.floor(bounds.width / 2), bounds.top + Math.floor(bounds.height / 2))).slice(0, 60);
  }

  async capture(options: { maxWidth?: number; quality?: number; region?: DesktopRect } = {}): Promise<ScreenCapture> {
    if (this.legacy) return this.legacy.capture(options);
    const { base64, ...size } = await computerRequest<Omit<ScreenCapture, 'jpeg' | 'dataUrl' | 'capturedAt'>>({
      op: 'capture', region: options.region, maxWidth: options.maxWidth ?? 1400, quality: options.quality ?? 74,
    });
    return {
      ...size, base64, jpeg: Buffer.from(base64, 'base64'), capturedAt: new Date().toISOString(),
      get dataUrl() { return `data:image/jpeg;base64,${base64}`; },
    };
  }

  execute(action: ComputerAction, options: { signal?: AbortSignal; screen?: { width: number; height: number; left?: number; top?: number } } = {}): Promise<void> {
    return this.legacy?.execute(action, options) ?? computerRequest({
      op: 'execute', action, screen: options.screen, speed: this.speed,
    }, options.signal);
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
