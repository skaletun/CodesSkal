/// <reference types="vite/client" />

interface CodesSkalDesktopBridge {
  isDesktop: true;
  platform: string;
  openFolder(): Promise<string | null>;
  getInfo(): Promise<{ version: string; platform: string; url: string; packaged: boolean }>;
  onNavigate(callback: (route: string) => void): () => void;
}

interface Window {
  codeskalDesktop?: CodesSkalDesktopBridge;
}
