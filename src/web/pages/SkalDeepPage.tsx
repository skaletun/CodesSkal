import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  AudioLines,
  Brain,
  Check,
  CheckCheck,
  ChevronDown,
  Circle,
  Eye,
  Gauge,
  Loader2,
  Mic,
  MicOff,
  Pause,
  Play,
  RotateCcw,
  SendHorizontal,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Square,
  Volume2,
  VolumeX,
  Waves,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { SkalDeepAction, SkalDeepFrame, SkalDeepMode, SkalDeepState, SkalDeepStatus, SkalDeepStep } from '../../core/types';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { getJson, postJson, putJson, type ConfigResponse } from '../lib/api';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

const STATUS_ICONS: Record<SkalDeepStatus, LucideIcon> = {
  idle: Circle,
  running: Loader2,
  paused: Pause,
  awaiting_approval: ShieldAlert,
  watching: Eye,
  done: Check,
  stopped: Square,
  error: Eye,
};

const ACTION_ICONS: Record<string, string> = {
  click: '↖', double_click: '↖↖', right_click: '↖', middle_click: '↖', move: '→', drag: '⇢', scroll: '↕',
  type: '⌨', key: '⌨', hotkey: '⌘', wait: '◷', say: '◆', finish: '✓',
};

function actionLabel(action: SkalDeepAction): string {
  const icon = ACTION_ICONS[action.type] ?? '·';
  if (action.type === 'type') return `${icon} ${action.text ? `«${action.text.length > 48 ? `${action.text.slice(0, 47)}…` : action.text}»` : ''}`;
  if (action.type === 'key') return `${icon} ${action.key ?? ''}`;
  if (action.type === 'hotkey') return `${icon} ${(action.keys ?? []).join(' + ')}`;
  if (action.type === 'scroll') return `${icon} ${action.direction ?? 'down'} × ${action.amount ?? 3}`;
  if (action.type === 'wait') return `${icon} ${action.amount ?? 500} мс`;
  if (action.type === 'finish') return `${icon} ${action.summary || 'finish'}`;
  if (action.type === 'say') return `${icon} ${action.text ?? ''}`;
  if (action.x !== undefined && action.y !== undefined) {
    if (action.type === 'drag') return `${icon} ${action.x},${action.y} → ${action.toX ?? 0},${action.toY ?? 0}`;
    return `${icon} ${action.x}, ${action.y}`;
  }
  return `${icon} ${action.type}`;
}

const SPEED_OPTIONS = ['slow', 'normal', 'fast'] as const;

export function SkalDeepPage() {
  const navigate = useNavigate();
  const { t, locale, list } = useI18n();
  const config = useAppStore((s) => s.config);
  const capabilities = useAppStore((s) => s.capabilities);
  const applyConfig = useAppStore((s) => s.applyConfig);
  const refreshConfig = useAppStore((s) => s.refreshConfig);
  const toast = useAppStore((s) => s.toast);
  const [state, setState] = useState<SkalDeepState | null>(null);
  const [connected, setConnected] = useState(false);
  const [goal, setGoal] = useState('');
  const [steerText, setSteerText] = useState('');
  const [starting, setStarting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [interim, setInterim] = useState('');
  const [voiceSupported, setVoiceSupported] = useState(true);
  const [localSpeak, setLocalSpeak] = useState<boolean | null>(null);
  const [micWanted, setMicWanted] = useState<boolean>(() => {
    try { return window.localStorage.getItem('codeskal.skaldeep.mic') !== '0'; } catch { return true; }
  });
  const [lastAnimationKey, setLastAnimationKey] = useState(0);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaChunksRef = useRef<Blob[]>([]);
  const listeningRef = useRef(false);
  const stateRef = useRef<SkalDeepState | null>(null);
  const speakRef = useRef(true);
  const ttsToggleRef = useRef(false);
  const transcriptCursorRef = useRef(-1);
  const timelineRef = useRef<HTMLDivElement>(null);
  const voiceHandlerRef = useRef<(text: string) => void>(() => {});
  const goalInputRef = useRef<HTMLTextAreaElement>(null);
  const desktop = typeof window !== 'undefined' && !!window.codeskalDesktop?.isDesktop;
  const channelRef = useRef<BroadcastChannel | null>(null);
  const voiceRef = useRef<{ start(): Promise<void>; stop(): void; setPaused(value: boolean): void; setLanguage(lang: string): void; running?: boolean } | null>(null);
  const speechRef = useRef<{ speak(text: string): void; stop(): void; setEnabled(value: boolean): void; setLanguage(lang: string): void } | null>(null);
  const micWantedRef = useRef(micWanted);
  micWantedRef.current = micWanted;

  const profile = config?.profiles[config?.provider || ''];
  const model = profile?.visionModel || profile?.model || t('skaldeep.noModel');
  const readiness = capabilities?.profiles.find((p) => p.id === config?.provider);
  const speakEnabled = localSpeak ?? config?.computer.voiceAutoSpeak ?? true;
  speakRef.current = speakEnabled;
  const status: SkalDeepStatus = state?.status || 'idle';
  const isWorking = status === 'running' || status === 'paused' || status === 'awaiting_approval';
  const isWatching = status === 'watching';
  const isActive = isWorking || isWatching;
  const continuous = state?.continuous ?? config?.computer.continuous ?? false;
  const mode: SkalDeepMode = state?.mode ?? config?.computer.mode ?? 'act';
  const pendingApproval = status === 'awaiting_approval' ? state?.pendingApproval : undefined;
  const steps = state?.steps ?? [];
  const transcript = state?.transcript ?? [];
  const lastAssistant = [...transcript].reverse().find((entry) => entry.role === 'assistant');
  const caption = state?.status === 'error' ? state.error : lastAssistant?.text || (state?.status === 'done' || state?.status === 'watching' ? state.summary : '');
  const currentStep = steps[steps.length - 1];
  const suggestions = list('quickSkalDeep');

  // Persisted live state stream.
  useEffect(() => {
    const source = new EventSource('/api/skaldeep/events');
    source.onopen = () => setConnected(true);
    source.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data) as { type?: string; state?: SkalDeepState; frame?: SkalDeepFrame };
        if (payload.type === 'state' && payload.state) {
          setState(payload.state);
          setConnected(true);
        } else if (payload.type === 'frame' && payload.frame) {
          const frame = payload.frame;
          // Live frames update only the screenshot and counters; step objects keep their identity for memoised rows.
          setState((prev) => prev ? {
            ...prev,
            latestScreenshot: frame.dataUrl,
            screen: { width: frame.screenWidth, height: frame.screenHeight },
            frameSeq: frame.seq,
            frameRate: Number((1000 / Math.max(1, frame.intervalMs)).toFixed(1)),
          } : prev);
          setConnected(true);
        }
      } catch {
        // ignore malformed keep-alive data
      }
    };
    source.onerror = () => setConnected(false);
    return () => source.close();
  }, []);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    if (state?.pointer) setLastAnimationKey((n) => n + 1);
  }, [state?.pointer?.x, state?.pointer?.y, state?.steps.length]);

  useEffect(() => {
    setErrorMsg('');
  }, [state?.id]);

  // When a continuous phase finishes, clear the goal field so the next objective starts from a blank prompt.
  const previousStatusRef = useRef<SkalDeepStatus>('idle');
  useEffect(() => {
    if (status === 'watching' && previousStatusRef.current !== 'watching') setGoal('');
    previousStatusRef.current = status;
  }, [status]);

  // Keep the activity feed scrolled to the newest step when it grows.
  useEffect(() => {
    const el = timelineRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [steps.length]);

  const speak = useCallback((text: string) => {
    if (!text || desktop) return; // desktop narration lives in the always-on overlay, so it never doubles
    try { speechRef.current?.setEnabled(true); speechRef.current?.speak(text); } catch { /* optional */ }
  }, [desktop]);

  // Share voice preferences (microphone on/off, TTS, language) with the desktop overlay and receive its live voice state.
  useEffect(() => {
    let channel: BroadcastChannel | undefined;
    try { channel = new BroadcastChannel('codeskal-skaldeep'); channelRef.current = channel; } catch { /* browser without BroadcastChannel */ }
    const announce = () => {
      try {
        channel?.postMessage({ type: 'page-visible', value: true });
        channel?.postMessage({ type: 'lang', value: locale });
        channel?.postMessage({ type: 'mic', value: micWantedRef.current });
        channel?.postMessage({ type: 'speech', value: speakRef.current });
      } catch { /* ignore */ }
    };
    if (channel) {
      channel.onmessage = (event: MessageEvent) => {
        const data = (event.data ?? {}) as { type?: string; value?: boolean; state?: string; error?: string };
        if (data.type === 'overlay-ready') announce();
        else if (data.type === 'mic') {
          const next = data.value !== false;
          setMicWanted(next);
          if (!next) { setListening(false); setTranscribing(false); setInterim(''); }
        } else if (data.type === 'voice-state') {
          const st = String(data.state || 'idle');
          setListening(micWantedRef.current && (st === 'listening' || st === 'speech' || st === 'transcribing'));
          setTranscribing(st === 'transcribing');
          if (st === 'speech') setInterim(locale === 'en' ? 'Hearing you…' : 'Слышу вас…');
          else if (st === 'transcribing') setInterim(t('skaldeep.transcribing'));
          else if (st === 'listening') setInterim('');
          else if (st === 'error') setInterim(data.error || '');
        } else if (data.type === 'voice-heard') {
          setInterim('');
        }
      };
      announce();
    }
    return () => {
      try { channel?.postMessage({ type: 'page-visible', value: false }); channel?.close(); } catch { /* ignore */ }
      if (channelRef.current === channel) channelRef.current = null;
    };
  }, [locale, t]);

  // Browser / non-desktop voice: continuous microphone + offline narration directly in this window.
  useEffect(() => {
    if (desktop) return;
    const voiceCtor = (window as unknown as { SkalDeepVoice?: new (options: Record<string, unknown>) => { start(): Promise<void>; stop(): void; setPaused(value: boolean): void; setLanguage(lang: string): void } }).SkalDeepVoice;
    const speechCtor = (window as unknown as { SkalDeepSpeech?: new (options: Record<string, unknown>) => { speak(text: string): void; stop(): void; setEnabled(value: boolean): void; setLanguage(lang: string): void } }).SkalDeepSpeech;
    const lang = locale === 'en' ? 'en-US' : 'ru-RU';
    let speechPlayer: InstanceType<NonNullable<typeof speechCtor>> | null = null;
    if (speechCtor) {
      speechPlayer = new speechCtor({
        lang,
        onSpeaking: (value: boolean) => {
          if (voiceRef.current) voiceRef.current.setPaused(value);
        },
      });
      speechPlayer.setEnabled(speakRef.current);
      speechRef.current = speechPlayer;
    }
    let voice: InstanceType<NonNullable<typeof voiceCtor>> | null = null;
    if (micWanted && voiceCtor) {
      voice = new voiceCtor({
        lang,
        sttUrl: '/api/stt/transcribe',
        onStateChange: (info: { state?: string; error?: string }) => {
          const st = String(info.state || 'idle');
          setListening(st === 'listening' || st === 'speech' || st === 'transcribing');
          setTranscribing(st === 'transcribing');
          if (st === 'speech') setInterim(locale === 'en' ? 'Hearing you…' : 'Слышу вас…');
          else if (st === 'transcribing') setInterim(t('skaldeep.transcribing'));
          else if (st === 'listening') setInterim('');
          else if (st === 'error') { setVoiceSupported(false); setInterim(info.error || ''); }
        },
        onFinal: (text: string) => {
          const heard = String(text || '').trim();
          if (!heard) return;
          setInterim('');
          voiceHandlerRef.current(heard);
        },
        onError: () => { /* transient STT failure: keep listening */ },
      });
      voiceRef.current = voice;
      voice.start().catch((error: unknown) => {
        setListening(false);
        setVoiceSupported(false);
        setInterim((error as Error)?.message || '');
      });
    }
    return () => {
      try { speechPlayer?.stop(); } catch { /* ignore */ }
      if (speechRef.current === speechPlayer) speechRef.current = null;
      try { voice?.stop(); } catch { /* ignore */ }
      if (voiceRef.current === voice) voiceRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop, micWanted, locale]);

  // Persist language and narration preference for the overlay; it reads these keys and reacts to broadcasts.
  useEffect(() => {
    try {
      localStorage.setItem('codeskal.skaldeep.lang', locale);
      localStorage.setItem('codeskal.skaldeep.tts', speakEnabled ? '1' : '0');
    } catch { /* ignore */ }
    try {
      channelRef.current?.postMessage({ type: 'lang', value: locale });
      channelRef.current?.postMessage({ type: 'speech', value: speakEnabled });
    } catch { /* ignore */ }
    if (!desktop) {
      speechRef.current?.setLanguage(locale === 'en' ? 'en-US' : 'ru-RU');
      speechRef.current?.setEnabled(speakEnabled);
    }
  }, [locale, speakEnabled, desktop]);

  // Speak new assistant narration as it arrives, without replaying history after reconnect.
  useEffect(() => {
    const entries = state?.transcript ?? [];
    if (transcriptCursorRef.current === -1) {
      transcriptCursorRef.current = entries.length;
      return;
    }
    if (entries.length < transcriptCursorRef.current) {
      transcriptCursorRef.current = entries.length;
      return;
    }
    if (entries.length > transcriptCursorRef.current) {
      const fresh = entries.slice(transcriptCursorRef.current);
      transcriptCursorRef.current = entries.length;
      if (speakRef.current) {
        for (const entry of fresh) {
          if (entry.role === 'assistant') speak(entry.text);
        }
      }
    }
  }, [state?.transcript, speak]);

  const stopListening = useCallback(() => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      listeningRef.current = false;
      setListening(false);
      setInterim('…');
      try {
        mediaRecorderRef.current.stop();
      } catch {
        setInterim('');
      }
      return;
    }
    listeningRef.current = false;
    setListening(false);
    setInterim('');
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
  }, []);

  const startListening = useCallback(() => {
    const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) {
      setVoiceSupported(false);
      toast(t('skaldeep.voiceUnsupported'), 'warn');
      return;
    }
    if (listeningRef.current) return;
    setVoiceSupported(true);
    const recognition = new Ctor();
    recognition.lang = locale === 'en' ? 'en-US' : 'ru-RU';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let finalText = '';
      let interimText = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) finalText += result[0].transcript;
        else interimText += result[0].transcript;
      }
      if (interimText) setInterim(interimText.trim());
      if (finalText.trim()) {
        setInterim('');
        voiceHandlerRef.current(finalText.trim());
      }
    };
    recognition.onerror = (event) => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        toast(t('skaldeep.micDenied'), 'error');
        listeningRef.current = false;
        setListening(false);
      }
    };
    recognition.onend = () => {
      if (listeningRef.current) {
        // Browsers stop continuous recognition after a pause; keep the mic session alive.
        window.setTimeout(() => {
          if (!listeningRef.current) return;
          try {
            recognition.start();
          } catch {
            // ignore InvalidStateError if already running
          }
        }, 220);
      } else {
        setInterim('');
      }
    };
    recognitionRef.current = recognition;
    listeningRef.current = true;
    setListening(true);
    try {
      recognition.start();
    } catch (error) {
      listeningRef.current = false;
      setListening(false);
      toast(`${t('skaldeep.voiceUnsupported')} ${(error as Error).message}`, 'warn');
    }
  }, [locale, t, toast]);

  // Built-in microphone path: record a clip and transcribe it through the local/remote STT endpoint.
  // Used in the desktop app (Web Speech service is unavailable in Electron) and wherever SpeechRecognition is missing.
  const startLocalListening = useCallback(async () => {
    if (listeningRef.current) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceSupported(false);
      toast(t('skaldeep.voiceUnsupported'), 'warn');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'].find((mime) => MediaRecorder.isTypeSupported(mime));
      const recorder = preferred ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream);
      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      mediaChunksRef.current = [];
      recorder.ondataavailable = (event) => { if (event.data.size > 0) mediaChunksRef.current.push(event.data); };
      recorder.onerror = () => {
        stream.getTracks().forEach((track) => track.stop());
        mediaStreamRef.current = null;
        listeningRef.current = false;
        setListening(false);
        setInterim('');
        toast(t('skaldeep.voiceError'), 'error');
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        if (mediaStreamRef.current === stream) mediaStreamRef.current = null;
        const blob = new Blob(mediaChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        mediaChunksRef.current = [];
        listeningRef.current = false;
        setListening(false);
        if (blob.size < 600) {
          setInterim('');
          return;
        }
        setTranscribing(true);
        setInterim(t('skaldeep.transcribing'));
        try {
          const response = await fetch('/api/stt/transcribe', { method: 'POST', headers: { 'content-type': recorder.mimeType || 'audio/webm' }, body: blob });
          const data = (await response.json().catch(() => ({}))) as { text?: string; error?: { message?: string } | string };
          if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : data.error?.message || `HTTP ${response.status}`);
          const text = String(data.text || '').trim();
          if (text) {
            setInterim(text);
            voiceHandlerRef.current(text);
          } else {
            setInterim('');
            toast(t('skaldeep.voiceEmpty'), 'info');
          }
        } catch (error) {
          setInterim('');
          toast(`${t('skaldeep.voiceError')}: ${(error as Error).message}`, 'error');
        } finally {
          setTranscribing(false);
        }
      };
      recorder.start();
      listeningRef.current = true;
      setVoiceSupported(true);
      setListening(true);
      setInterim(t('skaldeep.listening'));
    } catch (error) {
      setListening(false);
      listeningRef.current = false;
      toast(`${t('skaldeep.micDenied')} ${(error as Error).message}`, 'error');
    }
  }, [t, toast]);

  const toggleListening = () => {
    const next = !micWanted;
    setMicWanted(next);
    try { window.localStorage.setItem('codeskal.skaldeep.mic', next ? '1' : '0'); } catch { /* ignore */ }
    try { channelRef.current?.postMessage({ type: 'mic', value: next }); } catch { /* ignore */ }
    if (!next) {
      setInterim('');
      setListening(false);
      setTranscribing(false);
      if (!desktop) {
        try { voiceRef.current?.stop(); } catch { /* ignore */ }
        try { speechRef.current?.stop(); } catch { /* ignore */ }
        voiceRef.current = null;
      }
    }
  };

  useEffect(() => () => {
    listeningRef.current = false;
    try {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        mediaRecorderRef.current.onstop = null;
        mediaRecorderRef.current.stop();
      }
    } catch {
      // ignore
    }
    try { mediaStreamRef.current?.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
    try {
      window.speechSynthesis?.cancel();
    } catch {
      // ignore
    }
  }, []);

  const start = useCallback(async (goalOverride?: string, voiceOverride?: boolean) => {
    const clean = (goalOverride ?? goal).trim();
    if (!clean) {
      setErrorMsg(t('skaldeep.needGoal'));
      goalInputRef.current?.focus();
      return;
    }
    if (starting) return;
    setStarting(true);
    setErrorMsg('');
    try {
      const res = await postJson<{ state: SkalDeepState }>('/api/skaldeep/start', { goal: clean, voice: voiceOverride ?? (listeningRef.current || speakEnabled), continuous });
      setState(res.state);
      transcriptCursorRef.current = 0;
    } catch (error) {
      setErrorMsg((error as Error).message);
      toast((error as Error).message, 'error');
    } finally {
      setStarting(false);
    }
  }, [goal, starting, t, toast, speakEnabled, continuous]);

  const steer = useCallback(async (textOverride?: string) => {
    const clean = (textOverride ?? steerText).trim();
    if (!clean) return;
    const current = stateRef.current;
    if (current && (current.status === 'running' || current.status === 'paused' || current.status === 'awaiting_approval' || current.status === 'watching')) {
      try {
        const res = await postJson<{ ok: boolean; state: SkalDeepState }>('/api/skaldeep/steer', { text: clean });
        setState(res.state);
        if (!textOverride) setSteerText('');
      } catch (error) {
        toast((error as Error).message, 'error');
      }
    } else {
      if (!textOverride) setSteerText('');
      setGoal(clean);
      await start(clean);
    }
  }, [steerText, start, toast]);

  // Bridge the speech callback to the latest start/steer closures.
  useEffect(() => {
    voiceHandlerRef.current = (text: string) => {
      const current = stateRef.current;
      if (current && (current.status === 'running' || current.status === 'paused' || current.status === 'awaiting_approval' || current.status === 'watching')) {
        void steer(text);
      } else {
        setGoal(text);
        void start(text, true);
      }
    };
  }, [start, steer]);

  const pause = async () => {
    try {
      const res = await postJson<{ state: SkalDeepState }>('/api/skaldeep/pause', {});
      setState(res.state);
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };
  const resume = async () => {
    try {
      const res = await postJson<{ state: SkalDeepState }>('/api/skaldeep/resume', {});
      setState(res.state);
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };
  const respondApproval = useCallback(async (approved: boolean, remember = false) => {
    try {
      const res = await postJson<{ ok: boolean; state: SkalDeepState }>('/api/skaldeep/approve', { approved, remember });
      setState(res.state);
      if (approved) toast(remember ? (locale === 'en' ? 'Approved for the rest of this task.' : 'Разрешено до конца задачи.') : (locale === 'en' ? 'Action approved.' : 'Действие разрешено.'), 'success');
      else toast(locale === 'en' ? 'Action rejected.' : 'Действие отклонено.', 'info');
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  }, [locale, toast]);
  const changeMode = async (next: SkalDeepMode) => {
    if (next === mode) return;
    try {
      const res = await postJson<{ ok: boolean; mode: SkalDeepMode; state: SkalDeepState }>('/api/skaldeep/mode', { mode: next });
      setState(res.state);
      await refreshConfig();
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };
  const stop = async () => {
    try {
      const res = await postJson<{ state: SkalDeepState }>('/api/skaldeep/stop', {});
      setState(res.state);
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // ignore
      }
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };
  const reset = async () => {
    try {
      const res = await postJson<{ state: SkalDeepState }>('/api/skaldeep/reset', {});
      setState(res.state);
      setErrorMsg('');
      transcriptCursorRef.current = -1;
      setSteerText('');
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };

  // Esc twice within one second stops the run, mirroring Skydive's abort gesture.
  const lastEscRef = useRef(0);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.target instanceof HTMLElement && (event.target.tagName === 'INPUT' || event.target.tagName === 'TEXTAREA')) return;
      if (stateRef.current?.pendingApproval) return;
      const now = Date.now();
      if (now - lastEscRef.current < 1000 && stateRef.current && (stateRef.current.status === 'running' || stateRef.current.status === 'paused' || stateRef.current.status === 'awaiting_approval' || stateRef.current.status === 'watching')) {
        lastEscRef.current = 0;
        void stop();
      } else {
        lastEscRef.current = now;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While a confirmation is pending: Enter approves once, Escape rejects; inputs keep their normal typing behavior.
  useEffect(() => {
    if (!pendingApproval) return;
    const onApprovalKey = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      const target = event.target;
      if (target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(target.tagName)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void respondApproval(event.key === 'Enter');
    };
    window.addEventListener('keydown', onApprovalKey, true);
    return () => window.removeEventListener('keydown', onApprovalKey, true);
  }, [pendingApproval, respondApproval]);

  const updateComputer = async (patch: Record<string, unknown>) => {
    try {
      const res = await putJson<ConfigResponse>('/api/config', { computer: patch });
      applyConfig(res.config, res.capabilities);
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };

  const toggleContinuous = async () => {
    const next = !continuous;
    try {
      const res = await postJson<{ state: SkalDeepState }>('/api/skaldeep/continuous', { enabled: next });
      setState(res.state);
      await refreshConfig();
      toast(next ? t('skaldeep.continuousOn') : t('skaldeep.continuousOff'), 'info');
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };

  const toggleSpeak = () => {
    const next = !speakEnabled;
    setLocalSpeak(next);
    if (!next) {
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // ignore
      }
    }
    void updateComputer({ voiceAutoSpeak: next }).then(() => setLocalSpeak(null));
    toast(next ? t('skaldeep.speakOn') : t('skaldeep.speakOff'), 'info');
  };

  const modelReady = readiness?.ready !== false && !!model;
  const showCaption = !!caption && (status === 'running' || status === 'paused' || status === 'done' || status === 'error') && !!state?.latestScreenshot;
  const connectedModel = useMemo(() => `${profile?.name || '—'} · ${model}`, [profile?.name, model]);
  transcriptCursorRef.current = transcriptCursorRef.current === -1 && transcript.length > 0 ? transcript.length : transcriptCursorRef.current;

  return (
    <div className="deep-page">
      <header className="deep-hero">
        <div className="deep-hero-main">
          <h1 className="deep-title">{t('skaldeep.title1')} {t('skaldeep.titleEm')}</h1>
        </div>
        <div className="deep-hero-side">
          <p>{t('skaldeep.subtitle')}</p>
        </div>
      </header>

      {!modelReady && (
        <div className="setup-banner deep-setup">
          <div className="setup-text">
            <strong>{t('chat.setupTitle')}</strong>
            <span>{readiness?.reason ? t('skaldeep.setupWarn', { reason: readiness.reason }) : t('settings.skaldeep.visionNote', { model, profile: profile?.name || '—' })}</span>
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/settings/providers')}>
            {t('chat.setupBtn')} <ArrowRight size={14} />
          </button>
        </div>
      )}

      <div className="deep-grid">
        <aside className="deep-console">
          <div className={`deep-goal-card ${isActive ? 'is-active' : ''}`}>
            {!isActive ? (
              <>
                <label htmlFor="deep-goal" className="deep-field-label">{t('skaldeep.goalLabel')}</label>
                <textarea
                  id="deep-goal"
                  ref={goalInputRef}
                  className="deep-goal-input"
                  value={goal}
                  onChange={(event) => { setGoal(event.target.value); setErrorMsg(''); }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                      event.preventDefault();
                      void start();
                    }
                  }}
                  placeholder={t('skaldeep.goalPlaceholder')}
                  rows={3}
                  spellCheck={false}
                />
              </>
            ) : (
              <div className="deep-active-head">
                <span className="deep-field-label">{t('skaldeep.goalLabel')}</span>
                <p className="deep-active-goal">{state?.goal || goal || t('skaldeep.newObjective')}</p>
              </div>
            )}
            {interim && <div className="deep-interim"><Mic size={13} /> <span>{interim}</span></div>}
            {errorMsg && <div className="deep-inline-error" role="alert">{errorMsg}</div>}
            <div className="deep-controls">
              {!isActive ? (
                <button type="button" className="btn btn-primary deep-start" onClick={() => void start()} disabled={starting || !goal.trim()}>
                  {starting ? <Loader2 size={16} className="spin" /> : <Play size={16} fill="currentColor" />}
                  <span>{starting ? t('skaldeep.starting') : t('skaldeep.start')}</span>
                </button>
              ) : status === 'running' ? (
                <button type="button" className="btn btn-secondary deep-ctrl" onClick={() => void pause()}><Pause size={15} /> {t('skaldeep.pause')}</button>
              ) : status === 'paused' ? (
                <button type="button" className="btn btn-primary deep-ctrl" onClick={() => void resume()}><Play size={15} /> {t('skaldeep.resume')}</button>
              ) : null}
              <button
                type="button"
                className={`mic-btn ${listening ? 'is-listening' : ''}`}
                onClick={toggleListening}
                aria-pressed={listening}
                disabled={transcribing}
                title={transcribing ? t('skaldeep.transcribing') : listening ? t('skaldeep.voiceStop') : t('skaldeep.voiceStart')}
              >
                {transcribing ? <Loader2 size={16} className="spin" /> : listening ? <Mic size={16} /> : voiceSupported ? <Mic size={16} /> : <MicOff size={16} />}
                <span>{transcribing ? t('skaldeep.transcribing') : listening ? t('skaldeep.voiceStop') : t('skaldeep.voiceStart')}</span>
                <span className={`mic-bars ${listening ? 'is-on' : ''}`} aria-hidden="true"><i /><i /><i /><i /></span>
              </button>
            </div>
            <div className="deep-voice-note">
              {transcribing ? t('skaldeep.transcribingHint') : listening ? t('skaldeep.voiceHint') : voiceSupported ? t('skaldeep.voiceHintOff') : t('skaldeep.voiceUnsupported')}
            </div>
            <p className="deep-local-note">{t('skaldeep.localNote')}</p>
          </div>

          <div className="deep-quick">
            <div className="deep-section-label">{t('skaldeep.quickTitle')}</div>
            <div className="deep-quick-list">
              {suggestions.map((suggestion, index) => (
                <button
                  type="button"
                  key={suggestion}
                  className="deep-quick-item"
                  disabled={isWorking}
                  onClick={() => {
                    setErrorMsg('');
                    if (isWatching) { setGoal(''); void steer(suggestion); }
                    else { setGoal(suggestion); goalInputRef.current?.focus(); }
                  }}
                >
                  <span className="deep-quick-index">0{index + 1}</span>
                  <span>{suggestion}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="deep-status-card deep-prefs-card">
            <div className="deep-mode-row" role="group" aria-label={locale === 'en' ? 'SkalDeep mode' : 'Режим SkalDeep'}>
              <span className="deep-mode-label">{locale === 'en' ? 'Mode' : 'Режим'}</span>
              <div className="deep-mode-options">
                {([
                  { id: 'act' as SkalDeepMode, ru: 'Действие', en: 'Act', titleRu: 'Управляет мышью и клавиатурой', titleEn: 'Controls mouse and keyboard' },
                  { id: 'dry-run' as SkalDeepMode, ru: 'Превью', en: 'Dry run', titleRu: 'Dry-run: планирует и показывает шаги, ничего не нажимая', titleEn: 'Plans and shows steps without clicking' },
                  { id: 'guide' as SkalDeepMode, ru: 'Подсказка', en: 'Guide', titleRu: 'Показывает, куда нажать — действие выполняете вы', titleEn: 'Points at the target for you to act' },
                ]).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`deep-mode-btn ${mode === item.id ? 'is-active' : ''}`}
                    aria-pressed={mode === item.id}
                    onClick={() => void changeMode(item.id)}
                    title={locale === 'en' ? item.titleEn : item.titleRu}
                  >
                    {locale === 'en' ? item.en : item.ru}
                  </button>
                ))}
              </div>
            </div>
            <div className="deep-prefs-row">
              <label className="deep-speed">
                <span>{t('settings.skaldeep.mouseSpeed').replace(/,.*/, '')}</span>
                <select
                  value={config?.computer.mouseSpeed || 'normal'}
                  onChange={(event) => void updateComputer({ mouseSpeed: event.target.value })}
                  aria-label={t('settings.skaldeep.mouseSpeed')}
                >
                  {SPEED_OPTIONS.map((speed) => (
                    <option key={speed} value={speed}>{speed === 'slow' ? t('settings.skaldeep.mouseSlow').split('—')[0].trim() : speed === 'fast' ? t('settings.skaldeep.mouseFast') : t('settings.skaldeep.mouseNormal')}</option>
                  ))}
                </select>
                <ChevronDown size={12} className="select-chevron" />
              </label>
              <button type="button" className={`deep-pref-toggle ${speakEnabled ? 'is-on' : ''}`} onClick={toggleSpeak} title={speakEnabled ? t('skaldeep.speakOn') : t('skaldeep.speakOff')}>
                {speakEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
                <span>{locale === 'en' ? 'Voice' : 'Озвучка'}</span>
              </button>
              <button type="button" className={`deep-pref-toggle deep-continuous-toggle ${continuous ? 'is-on' : ''}`} onClick={() => void toggleContinuous()} aria-pressed={continuous} title={continuous ? t('skaldeep.continuousOn') : t('skaldeep.continuousOff')}>
                <span className={`continuous-dot ${continuous ? 'is-on' : ''}`} />
                <Waves size={14} />
                <span>{t('skaldeep.continuousShort')}</span>
              </button>
              <button type="button" className="icon-btn icon-btn-sm" onClick={() => navigate('/settings/skaldeep')} title={t('common.settings')} aria-label={t('common.settings')}>
                <Settings2 size={15} />
              </button>
            </div>
          </div>
        </aside>

        <main className="deep-stage-col">
          <div className="deep-stage-wrap">
            <div className="deep-stage-top">
              <span className={`deep-live-tag status-${status} ${status === 'running' || status === 'watching' ? 'is-live' : ''} ${isActive ? 'is-active' : ''}`}>
                <span className="deep-live-dot" aria-hidden="true" />
                {status === 'running' ? t('skaldeep.live') : status === 'watching' ? t('skaldeep.status.watching') : t(`skaldeep.status.${status}`)}
              </span>
              <div className="deep-stage-meta">
                <span>{model}</span>
                <span className="deep-meta-dot">·</span>
                <span>{connected ? t('skaldeep.connected') : t('skaldeep.connecting')}</span>
                {mode !== 'act' && (
                  <>
                    <span className="deep-meta-dot">·</span>
                    <span className="deep-mode-chip">{mode === 'dry-run' ? (locale === 'en' ? 'Preview only' : 'Только предпросмотр') : (locale === 'en' ? 'Guide only' : 'Режим подсказки')}</span>
                  </>
                )}
                {isWorking && (state?.guards?.unchangedStreak ?? 0) > 0 && (
                  <>
                    <span className="deep-meta-dot">·</span>
                    <span className="deep-guard-chip" title={locale === 'en' ? 'Progress guard pauses the task if nothing changes after four action steps.' : 'Контроль прогресса: если экран не меняется 4 шага подряд, задача встанет на паузу для вашей проверки.'}>
                      <ShieldAlert size={12} /> {locale === 'en' ? `no change ${state?.guards?.unchangedStreak}/4` : `без изменений ${state?.guards?.unchangedStreak}/4`}
                    </span>
                  </>
                )}
                {continuous && isActive && (
                  <>
                    <span className="deep-meta-dot">·</span>
                    <span className="deep-fps-chip" title={t('skaldeep.liveFrameHint')}>
                      <span className="stream-pulse" />
                      {state?.frameRate ? t('skaldeep.fps', { n: state.frameRate }) : t('skaldeep.frameStream')}
                    </span>
                  </>
                )}
                {isWorking && <><span className="deep-meta-dot">·</span><span className="deep-running-label">{t('skaldeep.escHint')}</span></>}
              </div>
            </div>

            <div className={`deep-screen ${isActive ? 'is-active' : ''} ${state?.latestScreenshot ? 'has-image' : 'is-empty'}`}>
              {state?.latestScreenshot ? (
                <>
                  <img src={state.latestScreenshot} alt={t('skaldeep.screenshotAlt')} className="deep-screen-img" draggable={false} />
                  <div className="deep-screen-scan" aria-hidden="true" />
                  {state.pointer && (
                    <div
                      key={`${state.pointer.x}_${state.pointer.y}_${lastAnimationKey}`}
                      className="deep-pointer"
                      style={{ left: `${Math.min(99.5, Math.max(0.5, state.pointer.x / 10))}%`, top: `${Math.min(99.5, Math.max(0.5, state.pointer.y / 10))}%` }}
                      aria-hidden="true"
                    >
                      <span className="deep-pointer-ripple" />
                      <span className="deep-pointer-core" />
                    </div>
                  )}
                  {currentStep?.say && status === 'running' && (
                    <div className="deep-annotation" key={currentStep.index}>
                      <span className="deep-annotation-mark">◆</span>
                      <span>{currentStep.say}</span>
                    </div>
                  )}
                  {status === 'paused' && (
                    <div className="deep-paused-overlay"><Pause size={26} /><span>{t('skaldeep.status.paused')}</span></div>
                  )}
                  {isWatching && (
                    <div className="deep-watch-banner">
                      <span className="deep-watch-pip" aria-hidden="true" />
                      <div>
                        <strong>{t('skaldeep.watchingTitle')}</strong>
                        <span>{t('skaldeep.watchingDesc')}</span>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="deep-screen-empty">
                  <h3>{t('skaldeep.idleTitle')}</h3>
                  <p>{t('skaldeep.idleDesc')}</p>
                </div>
              )}
              <div className="deep-screen-foot">
                <span className="deep-screen-foot-text">
                  {isWatching
                    ? t('skaldeep.watchingHint')
                    : status === 'running'
                    ? (steps.length === 0 ? t('skaldeep.awaiting') : `${t('skaldeep.stepsCount', { n: steps.length })} · ${t('skaldeep.stageHint')}`)
                    : state?.latestScreenshot ? t('skaldeep.stageHint') : t('skaldeep.connecting')}
                </span>
                <span className="deep-screen-dims">{state?.screen ? `${state.screen.width}×${state.screen.height}` : '—'} · jpeg{continuous && isActive && state?.frameRate ? ` · ${t('skaldeep.fps', { n: state.frameRate })}` : ''}</span>
              </div>
            </div>

            {pendingApproval && (
              <div className="deep-approval-card" role="alertdialog" aria-label={locale === 'en' ? 'Confirm SkalDeep action' : 'Подтвердите действие SkalDeep'} aria-live="assertive">
                <div className={`deep-approval-icon risk-${pendingApproval.risk}`}><ShieldAlert size={19} /></div>
                <div className="deep-approval-main">
                  <span className="deep-approval-kicker">{locale === 'en' ? 'Confirmation needed' : 'Нужно ваше подтверждение'} · {pendingApproval.risk === 'high' ? (locale === 'en' ? 'important' : 'важно') : (locale === 'en' ? 'check' : 'проверьте')}</span>
                  <strong>{pendingApproval.title}</strong>
                  <p>{pendingApproval.reason}</p>
                  {pendingApproval.detail && <code className="deep-approval-detail">{pendingApproval.detail}</code>}
                  <span className="deep-approval-hint">{locale === 'en' ? 'Enter — approve once · Esc — reject' : 'Enter — разрешить один раз · Esc — отклонить'}</span>
                </div>
                <div className="deep-approval-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void respondApproval(true)}><Check size={14} /> {locale === 'en' ? 'Allow once' : 'Разрешить'}</button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void respondApproval(true, true)} title={locale === 'en' ? 'Approve similar actions for the rest of this task' : 'Разрешать дальнейшие действия в этой задаче без вопросов'}><CheckCheck size={14} /> {locale === 'en' ? 'Always here' : 'Всегда в задаче'}</button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void respondApproval(false)}><X size={14} /> {locale === 'en' ? 'Reject' : 'Отклонить'}</button>
                </div>
              </div>
            )}

            <div className="deep-steer-row">
              <div className="deep-steer-input-wrap">
                <AudioLines size={15} className="deep-steer-icon" />
                <input
                  className="deep-steer-input"
                  value={steerText}
                  onChange={(event) => setSteerText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void steer();
                    }
                  }}
                  placeholder={isWatching ? `${t('skaldeep.newObjective')}…` : t('skaldeep.steerPlaceholder')}
                  aria-label={isWatching ? t('skaldeep.newObjective') : t('skaldeep.steerPlaceholder')}
                  spellCheck={false}
                />
                <button type="button" className="deep-steer-btn" disabled={!steerText.trim()} onClick={() => void steer()}>
                  <SendHorizontal size={14} /><span>{isWatching ? t('skaldeep.newObjective') : t('skaldeep.steer')}</span>
                </button>
              </div>
              {isActive ? (
                <button type="button" className="deep-reset-btn" onClick={() => void stop()} title={t('skaldeep.stop')}>
                  <Square size={13} fill="currentColor" /> {t('skaldeep.stop')}
                </button>
              ) : (
                <button type="button" className="deep-reset-btn" onClick={() => void reset()} title={t('skaldeep.reset')}>
                  <RotateCcw size={14} /> {t('skaldeep.reset')}
                </button>
              )}
            </div>

            {(status === 'done' || status === 'watching') && state?.summary && (
              <div className={`deep-done-note ${status === 'watching' ? 'is-watching' : ''}`}>
                <Check size={14} /><span>{state.summary}</span>
              </div>
            )}

            {state?.verification && (
              <div className={`deep-verify-note is-${state.verification.status}`} role="status">
                {state.verification.status === 'verified' ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
                <span>
                  <strong>{state.verification.status === 'verified' ? (locale === 'en' ? 'Result checked' : 'Результат проверен') : state.verification.status === 'rejected' ? (locale === 'en' ? 'Verifier asks to continue' : 'Контролёр попросил продолжить') : (locale === 'en' ? 'Verifier note' : 'Заметка контролёра')}:</strong>{' '}
                  {state.verification.note || (locale === 'en' ? 'The final screenshot was evaluated independently.' : 'Финальный скриншот оценён отдельной проверкой.')}
                </span>
              </div>
            )}

            {state?.error && (
              <div className="deep-error-banner" role="alert">
                <Eye size={16} /><span><strong>{t('skaldeep.errorPrefix')}:</strong> {state.error}</span>
              </div>
            )}
          </div>

          <section className="deep-timeline">
            <div className="deep-timeline-head">
              <h3>{t('skaldeep.timeline')}</h3>
              <span>{state?.steps.length ? `${state.steps.length} ${t('skaldeep.steps')}` : t('skaldeep.status.idle')}</span>
            </div>
            <div className="deep-timeline-scroll" ref={timelineRef}>
              {steps.length === 0 ? (
                <div className="deep-timeline-empty">
                  <p>{t('skaldeep.timelineEmpty')}</p>
                </div>
              ) : (
                steps.map((step) => <StepCard key={`${state?.id}_${step.index}`} step={step} />)
              )}
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}

function TranscriptStepCount(state: SkalDeepState): number {
  return state.steps.length;
}

const StepCard = memo(function StepCard({ step }: { step: SkalDeepStep }) {
  const { locale, t } = useI18n();
  const [showThought, setShowThought] = useState(false);
  const time = new Date(step.at).toLocaleTimeString(locale === 'en' ? 'en-US' : 'ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const finished = step.actions.some((a) => a.type === 'finish');
  return (
    <article className={`deep-step ${step.error ? 'has-error' : ''} ${finished ? 'is-finish' : ''}`}>
      <div className="deep-step-rail">
        <span className="deep-step-num">{String(step.index).padStart(2, '0')}</span>
        <span className="deep-step-line" aria-hidden="true" />
      </div>
      <div className="deep-step-body">
        <div className="deep-step-head">
          <span className="deep-step-time">{time}</span>
          {step.say && <span className="deep-step-say"><span className="deep-say-mark">◆</span> {step.say}</span>}
          {!step.say && step.thought && <span className="deep-step-say is-thought">{step.thought}</span>}
          {step.durationMs !== undefined && <span className="deep-step-dur">{(step.durationMs / 1000).toFixed(1)} с</span>}
        </div>
        {step.say && step.thought && (
          <div className="deep-step-thought-wrap">
            <button type="button" className="deep-thought-toggle" onClick={() => setShowThought((v) => !v)} aria-expanded={showThought}>
              <Brain size={12} /> {t('skaldeep.thought')} <ChevronDown size={12} className={showThought ? 'is-open' : ''} />
            </button>
            {showThought && <p className="deep-thought-text">{step.thought}</p>}
          </div>
        )}
        {step.actions.length > 0 && (
          <div className="deep-action-chips">
            {step.actions.map((action, index) => {
              const executed = index < step.executed.length;
              return (
                <span key={index} className={`deep-action-chip type-${action.type} ${executed ? 'is-done' : ''} ${finished && action.type === 'finish' ? 'is-finish' : ''}`} title={JSON.stringify(action)}>
                  <span className="deep-action-icon">{ACTION_ICONS[action.type] ?? '·'}</span>
                  <span className="deep-action-text">{actionLabel(action).replace(/^\S+\s*/, '')}</span>
                </span>
              );
            })}
          </div>
        )}
        {step.error && <div className="deep-step-error">{step.error}</div>}
      </div>
    </article>
  );
});
