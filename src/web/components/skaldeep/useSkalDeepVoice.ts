/**
 * Voice integration for the SkalDeep studio.
 * - Desktop: the always-present overlay window owns the continuous microphone and narration; the studio
 *   just exchanges mic/TTS/language preferences and mirrors the live state over BroadcastChannel.
 * - Browser: The same ContinuousVoice/SkalDeepSpeech runtime runs directly inside the page.
 * - Narration: new assistant transcript entries are spoken (never replayed after reconnect), and native
 *   input is held via /api/skaldeep/audio-hold while audio is playing.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

interface VoiceLike {
  start(): Promise<void>;
  stop(): void;
  setSpeaking(value: boolean): void;
  setLanguage(lang: string): void;
  running?: boolean;
  state?: string;
  lastError?: string;
}
interface SpeechLike {
  speak(text: string): void;
  stop(): void;
  setEnabled(value: boolean): void;
  setLanguage(lang: string): void;
}
interface VoiceHooksOptions {
  locale: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  speakEnabled: boolean;
  transcript: Array<{ role: 'user' | 'assistant'; text: string; at?: string }>;
  initialMic?: boolean;
}

const MIC_KEY = 'codeskal.skaldeep.mic';

export interface VoiceHooks {
  micWanted: boolean;
  listening: boolean;
  transcribing: boolean;
  interim: string;
  voiceSupported: boolean;
  desktop: boolean;
  toggleListening: () => void;
  voiceHandlerRef: React.MutableRefObject<(text: string) => void>;
}

export function useSkalDeepVoice({ locale, t, speakEnabled, transcript, initialMic = true }: VoiceHooksOptions): VoiceHooks {
  const desktop = typeof window !== 'undefined' && !!window.codeskalDesktop?.isDesktop;
  const [micWanted, setMicWanted] = useState<boolean>(() => {
    try { const stored = window.localStorage.getItem(MIC_KEY); return stored === null ? initialMic : stored !== '0'; } catch { return initialMic; }
  });
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [interim, setInterim] = useState('');
  const [voiceSupported, setVoiceSupported] = useState(true);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const voiceRef = useRef<VoiceLike | null>(null);
  const speechRef = useRef<SpeechLike | null>(null);
  const micWantedRef = useRef(micWanted);
  const speakRef = useRef(speakEnabled);
  const localeRef = useRef(locale);
  const tRef = useRef(t);
  micWantedRef.current = micWanted; speakRef.current = speakEnabled; localeRef.current = locale; tRef.current = t;
  const voiceHandlerRef = useRef<(text: string) => void>(() => {});

  const applyVoiceState = useCallback((st: string, error?: string) => {
    const en = localeRef.current === 'en';
    setListening(micWantedRef.current && (st === 'listening' || st === 'speech' || st === 'transcribing'));
    setTranscribing(st === 'transcribing');
    if (st === 'speech') setInterim(en ? 'Hearing you…' : 'Слышу вас…');
    else if (st === 'transcribing') setInterim(tRef.current('skaldeep.transcribing'));
    else if (st === 'error') setInterim(error || tRef.current('skaldeep.voiceUnsupported'));
    else if (st === 'listening' || st === 'idle' || st === 'off' || st === 'waiting') setInterim('');
  }, []);

  // Channel with the overlay (desktop) or purely local announcements. Re-created only when desktop/locale changes.
  useEffect(() => {
    if (!desktop) return undefined;
    let channel: BroadcastChannel | undefined;
    try { channel = new BroadcastChannel('codeskal-skaldeep'); channelRef.current = channel; } catch { /* no BroadcastChannel */ }
    const announce = () => {
      try {
        channel?.postMessage({ type: 'page-visible', value: true });
        channel?.postMessage({ type: 'lang', value: localeRef.current });
        channel?.postMessage({ type: 'mic', value: micWantedRef.current });
        channel?.postMessage({ type: 'speech', value: speakRef.current });
      } catch { /* ignore */ }
    };
    if (channel) {
      channel.onmessage = (event: MessageEvent) => {
        const data = (event.data ?? {}) as { type?: string; value?: boolean; state?: string; error?: string };
        if (data.type === 'overlay-ready') announce();
        else if (data.type === 'voice-state') applyVoiceState(String(data.state || 'idle'), data.error);
        else if (data.type === 'voice-heard') setInterim('');
        else if (data.type === 'mic') {
          const next = data.value !== false;
          setMicWanted(next);
          if (!next) { setListening(false); setTranscribing(false); setInterim(''); }
        }
      };
      announce();
      // Ping again shortly: overlay may still be loading when this tab mounts.
      const hello = window.setTimeout(announce, 900);
      return () => {
        window.clearTimeout(hello);
        try { channel?.postMessage({ type: 'page-visible', value: false }); channel?.close(); } catch { /* ignore */ }
        if (channelRef.current === channel) channelRef.current = null;
      };
    }
    return undefined;
  }, [desktop, applyVoiceState]);

  // Broadcast preference changes to the overlay when they occur after mount.
  const firstPrefs = useRef(true);
  useEffect(() => {
    try { window.localStorage.setItem('codeskal.skaldeep.lang', locale); window.localStorage.setItem('codeskal.skaldeep.tts', speakEnabled ? '1' : '0'); } catch { /* ignore */ }
    if (desktop) {
      const channel = channelRef.current;
      if (channel) { try { channel.postMessage({ type: 'lang', value: locale }); channel.postMessage({ type: 'speech', value: speakEnabled }); } catch { /* ignore */ } }
    } else {
      try { speechRef.current?.setLanguage(locale === 'en' ? 'en-US' : 'ru-RU'); speechRef.current?.setEnabled(speakEnabled); } catch { /* ignore */ }
    }
    firstPrefs.current = false;
  }, [locale, speakEnabled, desktop]);

  // Browser/non-desktop voice runtime: same ContinuousVoice + SkalDeepSpeech as the overlay.
  useEffect(() => {
    if (desktop) return undefined;
    type VoiceCtor = new (options: Record<string, unknown>) => VoiceLike;
    type SpeechCtor = new (options: Record<string, unknown>) => SpeechLike;
    const voiceCtor = (window as unknown as { SkalDeepVoice?: VoiceCtor }).SkalDeepVoice;
    const speechCtor = (window as unknown as { SkalDeepSpeech?: SpeechCtor }).SkalDeepSpeech;
    const lang = locale === 'en' ? 'en-US' : 'ru-RU';
    let speechPlayer: SpeechLike | null = null;
    if (speechCtor) {
      speechPlayer = new speechCtor({
        lang,
        onSpeaking: (value: boolean) => {
          try { voiceRef.current?.setSpeaking(value); } catch { /* ignore */ }
          void fetch('/api/skaldeep/audio-hold', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ speaking: value }) }).catch(() => undefined);
        },
      });
      speechPlayer.setEnabled(speakEnabled);
      speechRef.current = speechPlayer;
    }
    let voice: VoiceLike | null = null;
    if (micWanted && voiceCtor) {
      voice = new voiceCtor({
        lang,
        sttUrl: '/api/stt/transcribe',
        onStateChange: (info: { state?: string; error?: string }) => {
          const st = String(info.state || 'idle');
          applyVoiceState(st, info.error);
          if (st === 'error') { setVoiceSupported(false); setInterim(info.error && !/not\s*supported|not\s*found|requested device/i.test(info.error) ? info.error : ''); }
        },
        onFinal: (text: string) => {
          const heard = String(text || '').trim();
          if (!heard) return;
          setInterim('');
          voiceHandlerRef.current(heard);
        },
        onBargeIn: () => { try { speechPlayer?.stop(); } catch { /* ignore */ } },
        onError: () => { /* transient STT error: keep listening */ },
      });
      voiceRef.current = voice;
      voice.start().catch((error: unknown) => {
        setListening(false);
        setVoiceSupported(false);
        // Raw getUserMedia errors like "Not supported" are noisy; keep the yellow control state instead.
        setInterim('');
      });
    }
    return () => {
      try { speechPlayer?.stop(); } catch { /* ignore */ }
      if (speechRef.current === speechPlayer) speechRef.current = null;
      try { voice?.stop(); } catch { /* ignore */ }
      if (voiceRef.current === voice) voiceRef.current = null;
    };
    // applyVoiceState is stable; speakEnabled is applied via separate effect to avoid restarting the mic on toggle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop, micWanted, locale]);

  // Release local voice on unmount.
  useEffect(() => () => {
    try { speechRef.current?.stop(); } catch { /* ignore */ }
    try { voiceRef.current?.stop(); } catch { /* ignore */ }
  }, []);

  const toggleListening = useCallback(() => {
    setMicWanted((previous) => {
      const next = !previous;
      micWantedRef.current = next;
      try { window.localStorage.setItem(MIC_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      if (desktop) { try { channelRef.current?.postMessage({ type: 'mic', value: next }); } catch { /* ignore */ } }
      if (!next) {
        setInterim(''); setListening(false); setTranscribing(false);
        if (!desktop) { try { voiceRef.current?.stop(); } catch { /* ignore */ } voiceRef.current = null; }
      }
      return next;
    });
  }, [desktop]);

  // Speak new assistant narration as it arrives (desktop owns narration in overlay; browser speaks here).
  const spokenCursorRef = useRef(-1);
  useEffect(() => {
    const entries = transcript;
    if (spokenCursorRef.current === -1) { spokenCursorRef.current = entries.length; return; }
    if (entries.length < spokenCursorRef.current) { spokenCursorRef.current = entries.length; return; }
    if (entries.length > spokenCursorRef.current) {
      const fresh = entries.slice(spokenCursorRef.current);
      spokenCursorRef.current = entries.length;
      if (!desktop && speakRef.current) {
        for (const entry of fresh) {
          if (entry.role !== 'assistant' || !entry.text) continue;
          try { speechRef.current?.setEnabled(true); speechRef.current?.speak(entry.text); } catch { /* speech is optional */ }
        }
      }
    }
  }, [transcript, desktop]);

  return { micWanted, listening, transcribing, interim, voiceSupported, desktop, toggleListening, voiceHandlerRef };
}
