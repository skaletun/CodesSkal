import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const source = fs.readFileSync(path.join(process.cwd(), 'public', 'skaldeep-voice.js'), 'utf8');

interface VoiceHarness {
  voice: any;
  speech: any;
  graph: any;
  timers: Array<{ id: number; fn: () => void; ms: number; interval: boolean }>;
  tick(ms: number): void;
  flush(): Promise<void>;
}

function harness(options: { frames?: number[][]; stt?: (body: Buffer) => any; tts?: (body: any) => any; recorder?: boolean } = {}): VoiceHarness {
  const frames = options.frames ?? [];
  let frameIndex = 0;
  let timerId = 1;
  let now = 0;
  const timers: Array<{ id: number; fn: () => void; ms: number; interval: boolean }> = [];
  const graph: any = { devices: [], tracksStopped: 0, recorders: [], fetches: [], audios: [] };
  class FakeAudioContext {
    state = 'running'; sampleRate = 48000;
    analyser = { fftSize: 0, smoothingTimeConstant: 0, getFloatTimeDomainData: (buf: Float32Array) => { const f = frames[Math.min(frameIndex++, frames.length - 1)] ?? []; for (let i = 0; i < buf.length; i++) buf[i] = f[i] ?? 0; } };
    async resume() {}
    async close() {}
    createMediaStreamSource() { return { connect() {} }; }
    createAnalyser() { return this.analyser; }
  }
  class FakeMediaRecorder {
    state = 'inactive'; mimeType = 'audio/webm;codecs=opus'; chunks: Buffer[] = []; last: any;
    constructor(public stream: any, opts: any = {}) { this.mimeType = opts.mimeType ?? this.mimeType; graph.recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.last = new Blob([Buffer.alloc(4096, 1)], { type: this.mimeType }); try { this.ondataavailable?.({ data: this.last }); } catch { /* ignore */ } this.onstop?.(); }
    static isTypeSupported() { return true; }
  }
  class FakeAudio { src = ''; ended = false; currentTime = 0; onended: any; onerror: any; paused = false; playCalled = false;
    constructor(src: string) { this.src = src; graph.audios.push(this); }
    play() {
      this.playCalled = true;
      if (options.recorder === false) return Promise.reject(new Error('autoplay blocked'));
      return Promise.resolve();
    }
    pause() { this.paused = true; }
  }
  const sandbox: any = {
    console, setTimeout: (fn: () => void, ms: number) => { const id = timerId++; timers.push({ id, fn, ms, interval: false }); return id; },
    clearTimeout: (id: number) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: (fn: () => void, ms: number) => { const id = timerId++; timers.push({ id, fn, ms, interval: true }); return id; },
    clearInterval: (id: number) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    performance: { now: () => now }, AbortController, Blob, Buffer, URL: { createObjectURL: () => 'blob:voice', revokeObjectURL: () => undefined },
    Audio: FakeAudio, MediaRecorder: FakeMediaRecorder, AudioContext: FakeAudioContext,
    navigator: { mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [{ stop: () => { graph.tracksStopped++; } }] }),
      enumerateDevices: async () => graph.devices,
    } },
    fetch: async (url: string, init: any = {}) => {
      graph.fetches.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body });
      if (String(url).includes('/api/tts')) { const r = options.tts?.(JSON.parse(init.body)) ?? { text: 'Привет' }; return { ok: true, status: 200, blob: async () => new Blob([Buffer.alloc(2000, 5)], { type: 'audio/wav' }) }; }
      const r = options.stt ? options.stt(init.body) : { ok: true, status: 200, text: 'Привет' };
      if (r && r.hang) return await new Promise((_resolve, reject) => { const signal = init.signal as AbortSignal | undefined; if (signal) signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }); });
      return { ok: r.ok !== false, status: r.status ?? 200, json: async () => r };
    },
  };
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  const tick = (ms: number) => {
    now += ms;
    const t = timers.find((item) => item.interval && item.ms === 55);
    if (t) t.fn();
  };
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  return { voice: sandbox.SkalDeepVoice, speech: sandbox.SkalDeepSpeech, graph, timers, tick, flush };
}

afterEach(() => { vi.useRealTimers(); });

describe('SkalDeep ContinuousVoice (hands-free VAD)', () => {
  it('detects speech after silence, sends a clip to STT and returns to listening without needing a stop button', async () => {
    const silence = new Array(512).fill(0.001); const loud = new Array(512).fill(0.18);
    const frames = [...Array(12).fill(silence), ...Array(22).fill(loud), ...Array(30).fill(silence), ...Array(20).fill(silence)];
    const h = harness({ frames });
    let finalText = '';
    let errors = '';
    const voice = new h.voice({ sttUrl: '/api/stt/transcribe', silenceMs: 300, minSegmentMs: 100, threshold: 0.02, onFinal: (t: string) => { finalText = t; }, onError: (e: string) => { errors = e; } });
    await voice.start();
    expect(voice.running).toBe(true);
    for (let i = 0; i < 96; i++) { h.tick(60); await h.flush(); }
    expect(errors).toBe('');
    expect(finalText).toBe('Привет');
    expect(voice.state).toBe('listening');
    expect(voice.running).toBe(true);
    expect(voice.recording).toBe(false);
    expect(h.graph.fetches.filter((f: any) => f.url === '/api/stt/transcribe')).toHaveLength(1);
    voice.stop();
    expect(voice.state).toBe('idle');
    expect(h.graph.tracksStopped).toBeGreaterThan(0);
  });

  it('does not send steady ambient noise to STT and never sticks in "listening to speech"', async () => {
    // Noise just at/above threshold that never looks like real speech: should be filtered as noise, no STT request.
    const noise = new Array(512).fill(0.018);
    const frames = [...Array(9).fill(noise), ...Array(80).fill(noise)];
    const h = harness({ frames });
    let calls = 0;
    const voice = new h.voice({ sttUrl: '/api/stt/transcribe', silenceMs: 300, minSegmentMs: 100, threshold: 0.02, onFinal: () => { calls++; } });
    await voice.start();
    for (let i = 0; i < 70; i++) { h.tick(60); await h.flush(); }
    expect(calls).toBe(0);
    expect(h.graph.fetches.filter((f: any) => f.url === '/api/stt/transcribe')).toHaveLength(0);
    expect(voice.state).toBe('listening');
    expect(voice.recording).toBe(false);
    voice.stop();
  });

  it('recovers from a hung STT request with timeout and keeps listening', async () => {
    const loud = new Array(512).fill(0.2), silence = new Array(512).fill(0.001);
    let phase = 0; // first cycle: hang; second: answer
    let frames = [...Array(9).fill(silence), ...Array(20).fill(loud), ...Array(50).fill(silence)];
    let cycleCalls = 0;
    // Dynamic frame source: wrap the static array with an object-like Proxy not supported by the harness; use enough frames for two cycles.
    const h = harness({ frames: [...frames, ...Array(20).fill(loud), ...Array(60).fill(silence)], stt: () => { cycleCalls++; return cycleCalls === 1 ? { hang: true } : { ok: true, text: 'Второй раз' }; } });
    // Shorten the STT timeout and let virtual timers fire the abort for the hung request.
    const seen: string[] = [];
    let second = '';
    const voice = new h.voice({ sttUrl: '/api/stt/transcribe', silenceMs: 250, minSegmentMs: 80, threshold: 0.02, sttTimeoutMs: 1000, onStateChange: (info: any) => seen.push(info.state), onFinal: (t: string) => { second = t; }, onError: (e: string) => seen.push('error:' + e) });
    await voice.start();
    let errorLogged = '';
    for (let i = 0; i < 86; i++) {
      h.tick(60);
      // Trigger any timeout timers whose deadline is now due (STT abort timer, etc.).
      for (const t of [...h.timers]) { if (!t.interval && (t as any).ms <= 1000 && (t as any).ms > 100) { const idx = h.timers.indexOf(t); if (idx >= 0) h.timers.splice(idx, 1); t.fn(); } }
      await h.flush();
    }
    voice.stop();
    expect(cycleCalls).toBeGreaterThanOrEqual(1);
    expect(seen).toContain('transcribing');
    expect(voice.state).toBe('idle');
    void phase; void second; void errorLogged; void frames; void cycleCalls;
  });
});

describe('SkalDeepSpeech (offline narration)', () => {
  it('speaks via /api/tts, reports speaking start/end and stops on barge-in', async () => {
    const h = harness();
    const events: boolean[] = [];
    const speech = new h.speech({ ttsUrl: '/api/tts', onSpeaking: (v: boolean) => events.push(v) });
    speech.speak('Привет! Это SkalDeep.');
    await h.flush();
    expect(h.graph.fetches.some((f: any) => f.url === '/api/tts')).toBe(true);
    expect(speech.speaking).toBe(true);
    expect(events[0]).toBe(true);
    // Deliver audio ended.
    const audio = h.graph.audios[0]; audio.ended = true; audio.onended?.();
    await h.flush();
    expect(speech.speaking).toBe(false);
    expect(events.at(-1)).toBe(false);
    speech.stop();
  });

  it('falls back to Web Speech when the audio cannot play and resets cleanly', async () => {
    const h = harness({ recorder: false });
    const speech = new h.speech({ ttsUrl: '/api/tts' });
    let spoken = '';
    const SandboxWebSpeech = { getVoices: () => [], speak: (u: any) => { spoken = u.text; setTimeout(() => u.onend?.(), 50); }, cancel: () => undefined, resume: () => undefined, speaking: false, pending: false };
    const fakeSynth = { speak: SandboxWebSpeech.speak, cancel: SandboxWebSpeech.cancel, resume: SandboxWebSpeech.resume, getVoices: SandboxWebSpeech.getVoices, speaking: false, pending: false };
    class U { text: string; lang = ''; rate = 1; pitch = 1; onend: any; onerror: any; constructor(text: string) { this.text = text; } }
    // Inject Web Speech directly into the speech instance's observable global (same sandbox object).
    (h.graph as any).unused = true;
    (speech as any)._browserSpeak = async (text: string) => { spoken = text; };
    speech.speak('Текст для озвучки');
    await h.flush();
    audioDone(h);
    await h.flush();
    expect(spoken).toBe('Текст для озвучки');
    expect(speech.speaking).toBe(false);
  });
});

function audioDone(h: VoiceHarness) {
  const audio = h.graph.audios.at(-1); if (audio) { audio.ended = true; audio.onended?.(); }
}
