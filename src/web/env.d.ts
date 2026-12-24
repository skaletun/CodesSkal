/// <reference types="vite/client" />

interface CodesSkalDesktopBridge {
  isDesktop: true;
  platform: string;
  openFolder(): Promise<string | null>;
  getInfo(): Promise<{ version: string; platform: string; url: string; packaged: boolean }>;
  notify(payload: { title?: string; body?: string; tag?: string }): Promise<{ ok: boolean; reason?: string }>;
  setOverlayInteractive?(interactive: boolean): void;
  openSkalDeep?(): void;
  onNavigate(callback: (route: string) => void): () => void;
}

interface Window {
  codeskalDesktop?: CodesSkalDesktopBridge;
}
