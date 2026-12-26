/// <reference types="vite/client" />

interface CodesSkalDesktopUpdateState {
  phase: 'unavailable' | 'idle' | 'checking' | 'downloading' | 'ready' | 'installing' | 'error';
  channel?: 'global' | 'latest';
  version?: string;
  reason?: string;
  percent?: number;
  transferred?: number;
  total?: number;
  waiting?: boolean;
}

interface CodesSkalDesktopUpdates {
  getState(): Promise<CodesSkalDesktopUpdateState>;
  start(target: { channel: 'global' | 'latest'; version: string }): Promise<CodesSkalDesktopUpdateState>;
  install(snapshot: { sessionId?: string; storage: Record<string, string> }): Promise<CodesSkalDesktopUpdateState>;
  resume(): Promise<{ id: string; storage: Record<string, string> } | null>;
  clearResume(id: string): Promise<void>;
  subscribe(callback: (state: CodesSkalDesktopUpdateState) => void): () => void;
}

interface CodesSkalDesktopBridge {
  isDesktop: true;
  platform: string;
  openFolder(): Promise<string | null>;
  getInfo(): Promise<{ version: string; platform: string; url: string; packaged: boolean }>;
  notify(payload: { title?: string; body?: string; tag?: string }): Promise<{ ok: boolean; reason?: string }>;
  onNavigate(callback: (route: string) => void): () => void;
  updates?: CodesSkalDesktopUpdates;
}

interface Window {
  codeskalDesktop?: CodesSkalDesktopBridge;
}
