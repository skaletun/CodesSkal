/**
 * SkalDeep studio client: polling/SSE transport and typed helpers. Kept independent from React so it can be
 * unit-tested and reused by other surfaces (e.g. embedded diagnostics or future mobile view).
 */
import type { SkalDeepState } from '../../../core/types';

export interface SkalDeepApi {
  getState(): Promise<SkalDeepState>;
  start(goal: string, options?: { voice?: boolean; continuous?: boolean; mode?: 'act' | 'dry-run' | 'guide' }): Promise<SkalDeepState>;
  steer(text: string): Promise<{ ok: boolean; state: SkalDeepState }>;
  approve(approved: boolean, remember?: boolean): Promise<{ ok: boolean; state: SkalDeepState }>;
  pause(): Promise<SkalDeepState>;
  resume(): Promise<SkalDeepState>;
  stop(): Promise<SkalDeepState>;
  reset(): Promise<SkalDeepState>;
  setMode(mode: 'act' | 'dry-run' | 'guide'): Promise<{ ok: boolean; mode: string; state: SkalDeepState }>;
  setContinuous(enabled: boolean): Promise<SkalDeepState>;
  setInputPause(speaking: boolean): Promise<{ ok: boolean; inputPaused: boolean }>;
  setVoiceAutoSpeak(enabled: boolean): Promise<void>;
  setMouseSpeed(speed: string): Promise<void>;
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { ...(init?.body && !(init.body instanceof Blob) ? { 'content-type': 'application/json' } : {}), ...(init?.headers ?? {}) } });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export function createSkalDeepApi(): SkalDeepApi {
  const post = <T>(path: string, body: unknown = {}) => json<T>(path, { method: 'POST', body: JSON.stringify(body) });
  return {
    getState: async () => (await json<{ state: SkalDeepState }>('/api/skaldeep/state')).state,
    start: async (goal, options = {}) => (await post<{ state: SkalDeepState }>('/api/skaldeep/start', { goal, ...options })).state,
    steer: (text) => post('/api/skaldeep/steer', { text }),
    approve: (approved, remember = false) => post('/api/skaldeep/approve', { approved, remember }),
    pause: async () => (await post<{ state: SkalDeepState }>('/api/skaldeep/pause')).state,
    resume: async () => (await post<{ state: SkalDeepState }>('/api/skaldeep/resume')).state,
    stop: async () => (await post<{ state: SkalDeepState }>('/api/skaldeep/stop')).state,
    reset: async () => (await post<{ state: SkalDeepState }>('/api/skaldeep/reset')).state,
    setMode: (mode) => post('/api/skaldeep/mode', { mode }),
    setContinuous: async (enabled) => (await post<{ state: SkalDeepState }>('/api/skaldeep/continuous', { enabled })).state,
    setInputPause: (speaking) => post('/api/skaldeep/audio-hold', { speaking }),
    setVoiceAutoSpeak: async (enabled) => { await json('/api/config', { method: 'PUT', body: JSON.stringify({ computer: { voiceAutoSpeak: enabled } }) }); },
    setMouseSpeed: async (speed) => { await json('/api/config', { method: 'PUT', body: JSON.stringify({ computer: { mouseSpeed: speed } }) }); },
  };
}

export type StreamEvent = { type: 'state'; state: SkalDeepState }; 

/**
 * Subscribe to live engine state via SSE. When EventSource is missing or the stream errors twice, switches to
 * adaptive HTTP polling. Callbacks are isolated from transport errors; returns an unsubscribe function.
 */
export function subscribeSkalDeep(onState: (state: SkalDeepState) => void, onConnection?: (connected: boolean) => void, onFrame?: (frame: { dataUrl: string; width?: number; height?: number; screenWidth?: number; screenHeight?: number; seq: number; intervalMs: number }) => void): () => void {
  if (typeof EventSource === 'undefined') return pollFallback(onState, onConnection);
  let closed = false;
  let source: EventSource | null = null;
  let pollTimer: number | undefined;
  let retryTimer: number | undefined;
  let errorCount = 0;
  const pollOnce = async (): Promise<void> => {
    if (closed) return;
    try { onState(await createSkalDeepApi().getState()); onConnection?.(true); } catch { onConnection?.(false); }
    if (!closed) pollTimer = window.setTimeout(() => void pollOnce(), 450);
  };
  const startPolling = () => { if (!closed && pollTimer === undefined) void pollOnce(); };
  const connect = () => {
    if (closed) return;
    try {
      source = new EventSource('/api/skaldeep/events');
    } catch { startPolling(); return; }
    source.onopen = () => { if (!closed) { errorCount = 0; onConnection?.(true); } };
    source.onmessage = (event) => {
      if (closed) return;
      try {
        const payload = JSON.parse(event.data) as { type?: string; state?: SkalDeepState; frame?: { dataUrl: string; width?: number; height?: number; screenWidth?: number; screenHeight?: number; seq: number; intervalMs: number } };
        if (payload.type === 'state' && payload.state) { onState(payload.state); onConnection?.(true); }
        else if (payload.type === 'frame' && payload.frame && onFrame) { onFrame(payload.frame); onConnection?.(true); }
      } catch { /* ignore malformed keep-alive data */ }
    };
    source.onerror = () => {
      if (closed) return;
      errorCount++;
      onConnection?.(false);
      if (errorCount >= 2) { try { source?.close(); } catch { /* ignore */ } source = null; startPolling(); return; }
      // One quick reconnect attempt; then polling takes over.
      try { source?.close(); } catch { /* ignore */ }
      retryTimer = window.setTimeout(connect, 900);
    };
  };
  connect();
  return () => {
    closed = true;
    if (pollTimer !== undefined) window.clearTimeout(pollTimer);
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    try { source?.close(); } catch { /* ignore */ }
  };
}

function pollFallback(onState: (state: SkalDeepState) => void, onConnection?: (connected: boolean) => void): () => void {
  let closed = false; let timer: number | undefined;
  const tick = async (): Promise<void> => {
    if (closed) return;
    try { onState(await createSkalDeepApi().getState()); onConnection?.(true); } catch { onConnection?.(false); }
    if (!closed) timer = window.setTimeout(() => void tick(), 450);
  };
  void tick();
  return () => { closed = true; if (timer !== undefined) window.clearTimeout(timer); };
}
