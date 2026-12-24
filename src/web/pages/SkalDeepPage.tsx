/**
 * SkalDeep studio — rewritten.
 *
 * Layout: slim header · left command console (goal, voice, modes, preferences, working memory) ·
 * right stage (live screen, activity, approval card, steering, verification, transcript, timeline).
 * All network access goes through ./skaldeep/api; voice through ./skaldeep/useSkalDeepVoice.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight, AudioLines, Check, CheckCheck, ChevronDown, Eye, Loader2, Mic, MicOff, Pause, Play,
  RotateCcw, SendHorizontal, Settings2, ShieldAlert, ShieldCheck, Square, Volume2, VolumeX, Waves, X,
} from 'lucide-react';
import type { SkalDeepAction, SkalDeepAnnotation, SkalDeepFrame, SkalDeepMode, SkalDeepState, SkalDeepStatus } from '../../core/types';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import type { ConfigResponse } from '../lib/api';
import { createSkalDeepApi, subscribeSkalDeep } from '../components/skaldeep/api';
import { useSkalDeepVoice } from '../components/skaldeep/useSkalDeepVoice';
import { ActivityChip, LiveInterim, MemoryList, StepCard, actionLabelRu } from '../components/skaldeep/SkalDeepPrimitives';

const SPEED_OPTIONS = ['slow', 'normal', 'fast'] as const;
const MODES: Array<{ id: SkalDeepMode; ru: string; en: string; hintRu: string; hintEn: string }> = [
  { id: 'act', ru: 'Действие', en: 'Act', hintRu: 'Управляет мышью и клавиатурой', hintEn: 'Controls mouse and keyboard' },
  { id: 'dry-run', ru: 'Превью', en: 'Dry run', hintRu: 'Планирует и показывает шаги, ничего не нажимая', hintEn: 'Plans and shows steps without clicking' },
  { id: 'guide', ru: 'Подсказка', en: 'Guide', hintRu: 'Показывает, куда нажать — действие выполняете вы', hintEn: 'Points at the target for you to act' },
];
const api = createSkalDeepApi();

/** SVG guidance/annotation layer rendered above the live screenshot. Coordinates are 0..1000. */
function GuideLayer({ annotations, pointer, width = 1000, height = 1000 }: { annotations: SkalDeepAnnotation[]; pointer?: { x: number; y: number }; width?: number; height?: number }) {
  const now = Date.now();
  const active = annotations.filter((a) => !a.expiresAt || Date.parse(a.expiresAt) > now);
  if (!active.length && !pointer) return null;
  return (
    <>
      <svg className="deep-screen-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
        {active.map((a) => {
          if (a.kind === 'rect' && a.x !== undefined && a.y !== undefined) return <rect key={a.id} className="deep-guide-box" x={a.x} y={a.y} width={a.w ?? 120} height={a.h ?? 60} rx="10" strokeDasharray="22 14" />;
          if (a.kind === 'circle' && a.x !== undefined && a.y !== undefined) return <circle key={a.id} className="deep-guide-box" cx={a.x} cy={a.y} r={a.w ? a.w / 2 : 55} />;
          if (a.kind === 'arrow' && a.x !== undefined && a.y !== undefined && a.toX !== undefined && a.toY !== undefined) return <line key={a.id} className="deep-guide-box" x1={a.x} y1={a.y} x2={a.toX} y2={a.toY} strokeDasharray="18 12" />;
          return <circle key={a.id} className="deep-guide-target" cx={a.x ?? 500} cy={a.y ?? 500} r="38" />;
        })}
      </svg>
      {active.filter((a) => a.kind === 'text' && a.text && a.x !== undefined && a.y !== undefined).map((a) => (
        <div key={a.id} className="deep-guide-label" style={{ left: `${(a.x! / 10)}%`, top: `${(a.y! / 10)}%` }}>{a.text}</div>
      ))}
    </>
  );
}

function StageHeader({ state, connected, locale, model, continuous, status, isActive, isWorking, en }: {
  state: SkalDeepState | null; connected: boolean; locale: string; model: string; continuous: boolean; status: SkalDeepStatus; isActive: boolean; isWorking: boolean; en: boolean;
}) {
  const { t } = useI18n();
  let statusText: string;
  if (status === 'running') statusText = t('skaldeep.live');
  else if (status === 'watching') statusText = t('skaldeep.status.watching');
  else statusText = t(`skaldeep.status.${status}`);
  const unchanged = state?.guards?.unchangedStreak ?? 0;
  return (
    <div className="deep-stage-top">
      <span className={`deep-live-tag status-${status} ${status === 'running' || status === 'watching' ? 'is-live' : ''} ${isActive ? 'is-active' : ''}`}>
        <span className="deep-live-dot" aria-hidden="true" />
        {statusText}
      </span>
      <div className="deep-stage-meta">
        <span>{model}</span>
        <span className="deep-meta-dot">·</span>
        <span>{connected ? t('skaldeep.connected') : t('skaldeep.connecting')}</span>
        {state?.mode && state.mode !== 'act' && (<><span className="deep-meta-dot">·</span><span className="deep-mode-chip">{state.mode === 'dry-run' ? (en ? 'Preview only' : 'Только предпросмотр') : (en ? 'Guide only' : 'Режим подсказки')}</span></>)}
        {isWorking && unchanged > 0 && (<><span className="deep-meta-dot">·</span><span className="deep-guard-chip" title={en ? 'Progress guard pauses the task if nothing changes after four steps.' : 'Контроль прогресса: если экран не меняется 4 шага подряд, задача встанет на паузу.'}><ShieldAlert size={12} /> {en ? `no change ${unchanged}/4` : `без изменений ${unchanged}/4`}</span></>)}
        {isWorking && <ActivityChip state={state} locale={locale} />}
        {isWorking && state?.inputPaused && (<span className="deep-activity-chip activity-speaking"><span className="activity-pip" aria-hidden="true" />{en ? 'Speaking · input paused' : 'Говорит · ввод на паузе'}</span>)}
        {continuous && isActive && (<><span className="deep-meta-dot">·</span><span className="deep-fps-chip" title={t('skaldeep.liveFrameHint')}><span className="stream-pulse" />{state?.frameRate ? t('skaldeep.fps', { n: state.frameRate }) : t('skaldeep.frameStream')}</span></>)}
        {isWorking && <><span className="deep-meta-dot">·</span><span className="deep-running-label">{t('skaldeep.escHint')}</span></>}
      </div>
    </div>
  );
}

export function SkalDeepPage() {
  const navigate = useNavigate();
  const { t, locale, list } = useI18n();
  const en = locale === 'en';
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
  const [localSpeak, setLocalSpeak] = useState<boolean | null>(null);
  const [lastPointerKey, setLastPointerKey] = useState(0);
  const stateRef = useRef<SkalDeepState | null>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const goalInputRef = useRef<HTMLTextAreaElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);

  const profile = config?.profiles[config?.provider || ''];
  const model = profile?.visionModel || profile?.model || t('skaldeep.noModel');
  const readiness = capabilities?.profiles.find((p) => p.id === config?.provider);
  const speakEnabled = localSpeak ?? config?.computer.voiceAutoSpeak ?? true;

  const voice = useSkalDeepVoice({ locale, t, speakEnabled, transcript: state?.transcript ?? [] });
  const { micWanted, listening, transcribing, interim, voiceSupported, desktop, toggleListening, voiceHandlerRef } = voice;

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
  const modelReady = readiness?.ready !== false && !!model;

  // Live state stream with auto-reconnect/polling fallback (see components/skaldeep/api.ts).
  useEffect(() => {
    const unsubscribe = subscribeSkalDeep(
      (next) => { setState(next); setConnected(true); },
      (up) => setConnected(up),
      (frame) => setState((prev) => prev ? { ...prev, latestScreenshot: frame.dataUrl, screen: { width: frame.screenWidth ?? prev.screen?.width ?? 0, height: frame.screenHeight ?? prev.screen?.height ?? 0 }, frameSeq: frame.seq, frameRate: Number((1000 / Math.max(1, frame.intervalMs)).toFixed(1)) } : prev),
    );
    return unsubscribe;
  }, []);

  useEffect(() => { stateRef.current = state; }, [state]);
  useEffect(() => { if (state?.pointer) setLastPointerKey((n) => n + 1); }, [state?.pointer?.x, state?.pointer?.y, state?.steps.length]);
  useEffect(() => { setErrorMsg(''); }, [state?.id]);

  const previousStatusRef = useRef<SkalDeepStatus>('idle');
  useEffect(() => {
    if (status === 'watching' && previousStatusRef.current !== 'watching') setGoal('');
    previousStatusRef.current = status;
  }, [status]);

  useEffect(() => { const el = timelineRef.current; if (el) el.scrollTop = el.scrollHeight; }, [steps.length]);
  useEffect(() => { const el = transcriptRef.current; if (el) el.scrollTop = el.scrollHeight; }, [transcript.length]);

  const start = useCallback(async (goalOverride?: string, voiceOverride?: boolean) => {
    const clean = (goalOverride ?? goal).trim();
    if (!clean) { setErrorMsg(t('skaldeep.needGoal')); goalInputRef.current?.focus(); return; }
    if (starting) return;
    setStarting(true); setErrorMsg('');
    try {
      const next = await api.start(clean, { voice: voiceOverride ?? speakEnabled, continuous });
      setState(next);
    } catch (error) {
      setErrorMsg((error as Error).message);
      toast((error as Error).message, 'error');
    } finally { setStarting(false); }
  }, [goal, starting, t, toast, speakEnabled, continuous]);

  const steer = useCallback(async (textOverride?: string) => {
    const clean = (textOverride ?? steerText).trim();
    if (!clean) return;
    const current = stateRef.current;
    if (current && current.status !== 'idle' && current.status !== 'done' && current.status !== 'stopped' && current.status !== 'error') {
      try {
        const res = await api.steer(clean);
        setState(res.state);
        if (!textOverride) setSteerText('');
      } catch (error) { toast((error as Error).message, 'error'); }
    } else {
      if (!textOverride) setSteerText('');
      setGoal(clean);
      await start(clean);
    }
  }, [steerText, start, toast]);

  // Bridge speech callbacks (voice finals → steer while active, start otherwise).
  useEffect(() => {
    voiceHandlerRef.current = (text: string) => {
      const current = stateRef.current;
      if (current && ['running', 'paused', 'awaiting_approval', 'watching'].includes(current.status)) void steer(text);
      else { setGoal(text); void start(text, true); }
    };
  }, [start, steer, voiceHandlerRef]);

  const pause = async () => { try { setState(await api.pause()); } catch (error) { toast((error as Error).message, 'error'); } };
  const resume = async () => { try { setState(await api.resume()); } catch (error) { toast((error as Error).message, 'error'); } };
  const respondApproval = useCallback(async (approved: boolean, remember = false) => {
    try {
      const res = await api.approve(approved, remember);
      setState(res.state);
      if (approved) toast(remember ? (en ? 'Approved for the rest of this task.' : 'Разрешено до конца задачи.') : (en ? 'Action approved.' : 'Действие разрешено.'), 'success');
      else toast(en ? 'Action rejected.' : 'Действие отклонено.', 'info');
    } catch (error) { toast((error as Error).message, 'error'); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [en, toast]);
  const changeMode = async (next: SkalDeepMode) => {
    if (next === mode) return;
    try { const res = await api.setMode(next); setState(res.state); await refreshConfig(); } catch (error) { toast((error as Error).message, 'error'); }
  };
  const stop = async () => {
    try { setState(await api.stop()); } catch (error) { toast((error as Error).message, 'error'); }
  };
  const reset = async () => {
    try { setState(await api.reset()); setErrorMsg(''); setSteerText(''); } catch (error) { toast((error as Error).message, 'error'); }
  };
  const updateComputer = async (patch: Record<string, unknown>) => {
    try { const res = await putConfig(patch); applyConfig(res.config, res.capabilities); } catch (error) { toast((error as Error).message, 'error'); }
  };
  const toggleContinuous = async () => {
    const next = !continuous;
    try { setState(await api.setContinuous(next)); await refreshConfig(); toast(next ? t('skaldeep.continuousOn') : t('skaldeep.continuousOff'), 'info'); } catch (error) { toast((error as Error).message, 'error'); }
  };
  const toggleSpeak = () => {
    const next = !speakEnabled;
    setLocalSpeak(next);
    void updateComputer({ voiceAutoSpeak: next }).then(() => setLocalSpeak(null));
    toast(next ? t('skaldeep.speakOn') : t('skaldeep.speakOff'), 'info');
  };

  // Esc twice within one second stops the run; Enter approves a pending confirmation.
  const lastEscRef = useRef(0);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) return;
      if (stateRef.current?.pendingApproval) return;
      const now = Date.now();
      if (now - lastEscRef.current < 1000 && stateRef.current && ['running', 'paused', 'awaiting_approval', 'watching'].includes(stateRef.current.status)) {
        lastEscRef.current = 0; void stop();
      } else lastEscRef.current = now;
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!pendingApproval) return;
    const onApprovalKey = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      const target = event.target;
      if (target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(target.tagName)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      void respondApproval(event.key === 'Enter');
    };
    window.addEventListener('keydown', onApprovalKey, true);
    return () => window.removeEventListener('keydown', onApprovalKey, true);
  }, [pendingApproval, respondApproval]);

  const connectedModel = useMemo(() => `${profile?.name || '—'} · ${model}`, [profile?.name, model]);
  const showCaption = !!caption && (status === 'running' || status === 'paused' || status === 'done' || status === 'error') && !!state?.latestScreenshot;
  // Guide mode draws its target on the stage when last action has coordinates.
  const guideAction = mode === 'guide' && steps.length ? steps[steps.length - 1].actions.find((a) => a.type !== 'finish' && a.x !== undefined && a.y !== undefined) : undefined;

  return (
    <div className="deep-page">
      <header className="deep-hero">
        <div className="deep-hero-main"><h1 className="deep-title">{t('skaldeep.title1')} <em>{t('skaldeep.titleEm')}</em></h1></div>
        <div className="deep-hero-side"><p>{t('skaldeep.subtitle')}</p></div>
      </header>

      {!modelReady && (
        <div className="setup-banner deep-setup">
          <div className="setup-text">
            <strong>{t('chat.setupTitle')}</strong>
            <span>{readiness?.reason ? t('skaldeep.setupWarn', { reason: readiness.reason }) : t('settings.skaldeep.visionNote', { model, profile: profile?.name || '—' })}</span>
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/settings/providers')}>{t('chat.setupBtn')} <ArrowRight size={14} /></button>
        </div>
      )}

      <div className="deep-grid">
        <aside className="deep-console">
          <div className={`deep-goal-card deep-card ${isActive ? 'is-active' : ''}`}>
            {!isActive ? (
              <>
                <label htmlFor="deep-goal" className="deep-field-label">{t('skaldeep.goalLabel')}</label>
                <textarea id="deep-goal" ref={goalInputRef} className="deep-goal-input" value={goal}
                  onChange={(event) => { setGoal(event.target.value); setErrorMsg(''); }}
                  onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void start(); } }}
                  placeholder={t('skaldeep.goalPlaceholder')} rows={3} spellCheck={false} />
              </>
            ) : (
              <div className="deep-active-head">
                <span className="deep-field-label">{t('skaldeep.goalLabel')}</span>
                <p className="deep-active-goal">{state?.goal || goal || t('skaldeep.newObjective')}</p>
              </div>
            )}
            <LiveInterim text={interim} />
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
              <button type="button" className={`mic-btn ${micWanted ? 'is-listening' : ''} ${listening ? 'is-hearing' : ''}`} onClick={toggleListening} aria-pressed={micWanted}
                title={micWanted ? (en ? 'Microphone is on — click to turn it off' : 'Микрофон включён — нажмите, чтобы выключить') : (en ? 'Turn microphone on' : 'Включить микрофон')}>
                {micWanted ? (transcribing ? <Loader2 size={16} className="spin" /> : listening ? <Mic size={16} /> : voiceSupported ? <Mic size={16} /> : <MicOff size={16} />) : <MicOff size={16} />}
                <span>{micWanted ? (listening ? t('skaldeep.voiceStop') : voiceSupported ? (en ? 'Microphone on' : 'Микрофон включён') : t('skaldeep.voiceStart')) : (en ? 'Microphone off' : 'Включить микрофон')}</span>
                <span className={`mic-bars ${micWanted ? 'is-on' : ''} ${listening ? 'is-hearing' : ''}`} aria-hidden="true"><i /><i /><i /><i /></span>
              </button>
            </div>
            <div className="deep-voice-note">
              {!micWanted ? (en ? 'Microphone is off. Replies are still spoken when narration is on.' : 'Микрофон выключен. Ответы по-прежнему озвучиваются, если озвучка включена.')
                : desktop ? (en ? 'Always listening: just speak — SkalDeep hears you without any buttons.' : 'Слушаю постоянно: просто говорите — SkalDeep слышит вас без кнопок.')
                  : (en ? 'Always listening in this tab. Speak naturally; narration is spoken locally.' : 'Слушаю постоянно в этой вкладке. Говорите свободно — ответы озвучиваются локально.')}
            </div>
            <p className="deep-local-note">{t('skaldeep.localNote')}</p>
          </div>

          <div className="deep-quick">
            <div className="deep-section-label">{t('skaldeep.quickTitle')}</div>
            <div className="deep-quick-list">
              {suggestions.map((suggestion, index) => (
                <button type="button" key={suggestion} className="deep-quick-item" disabled={isWorking}
                  onClick={() => { setErrorMsg(''); if (isWatching) { setGoal(''); void steer(suggestion); } else { setGoal(suggestion); goalInputRef.current?.focus(); } }}>
                  <span className="deep-quick-index">0{index + 1}</span><span>{suggestion}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="deep-status-card deep-card deep-prefs-card">
            <div className="deep-mode-row" role="group" aria-label={en ? 'SkalDeep mode' : 'Режим SkalDeep'}>
              <span className="deep-mode-label">{en ? 'Mode' : 'Режим'}</span>
              <div className="deep-mode-options">
                {MODES.map((item) => (
                  <button key={item.id} type="button" className={`deep-mode-btn ${mode === item.id ? 'is-active' : ''}`} aria-pressed={mode === item.id} onClick={() => void changeMode(item.id)} title={en ? item.hintEn : item.hintRu}>{en ? item.en : item.ru}</button>
                ))}
              </div>
            </div>
            <div className="deep-prefs-row">
              <label className="deep-speed">
                <span>{t('settings.skaldeep.mouseSpeed').replace(/,.*/, '')}</span>
                <select value={config?.computer.mouseSpeed || 'normal'} onChange={(event) => void updateComputer({ mouseSpeed: event.target.value })} aria-label={t('settings.skaldeep.mouseSpeed')}>
                  {SPEED_OPTIONS.map((speed) => (<option key={speed} value={speed}>{speed === 'slow' ? t('settings.skaldeep.mouseSlow').split('—')[0].trim() : speed === 'fast' ? t('settings.skaldeep.mouseFast') : t('settings.skaldeep.mouseNormal')}</option>))}
                </select>
                <ChevronDown size={12} className="select-chevron" />
              </label>
              <button type="button" className={`deep-pref-toggle ${speakEnabled ? 'is-on' : ''}`} onClick={toggleSpeak} title={speakEnabled ? t('skaldeep.speakOn') : t('skaldeep.speakOff')}>
                {speakEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}<span>{en ? 'Voice' : 'Озвучка'}</span>
              </button>
              <button type="button" className={`deep-pref-toggle deep-continuous-toggle ${continuous ? 'is-on' : ''}`} onClick={() => void toggleContinuous()} aria-pressed={continuous} title={continuous ? t('skaldeep.continuousOn') : t('skaldeep.continuousOff')}>
                <span className={`continuous-dot ${continuous ? 'is-on' : ''}`} /><Waves size={14} /><span>{t('skaldeep.continuousShort')}</span>
              </button>
              <button type="button" className="icon-btn icon-btn-sm" onClick={() => navigate('/settings/skaldeep')} title={t('common.settings')} aria-label={t('common.settings')}><Settings2 size={15} /></button>
            </div>
            <p className="deep-prefs-note">{connectedModel} · {en ? 'Goal mode:' : 'Режим цели:'} {continuous ? (en ? 'live watch between phases' : 'наблюдение между этапами') : (en ? 'finish after each goal' : 'финиш после каждой цели')}</p>
            <MemoryList entries={state?.memory ?? []} en={en} />
          </div>
        </aside>

        <main className="deep-stage-col">
          <div className="deep-stage-wrap deep-card">
            <StageHeader state={state} connected={connected} locale={locale} model={model} continuous={continuous} status={status} isActive={isActive} isWorking={isWorking} en={en} />
            {isWorking && (state?.notice || (state?.stats && state.stats.recoveries > 0)) && (
              <div className={`deep-activity-note ${state?.activity === 'recovering' ? 'is-warn' : ''}`} role="status" aria-live="polite">
                <span className="activity-pip" aria-hidden="true" /><span>{state?.notice || (en ? 'Working…' : 'Работаю…')}</span>
                {state?.stats && state.stats.recoveries > 0 && <span className="deep-activity-recoveries">{en ? `recoveries: ${state.stats.recoveries}` : `восстановлений: ${state.stats.recoveries}`}</span>}
              </div>
            )}

            <div className={`deep-screen ${isActive ? 'is-active' : ''} ${state?.latestScreenshot ? 'has-image' : 'is-empty'}`}>
              {state?.latestScreenshot ? (
                <>
                  <img src={state.latestScreenshot} alt={t('skaldeep.screenshotAlt')} className="deep-screen-img" draggable={false} />
                  <GuideLayer annotations={state.annotations ?? []} width={1000} height={1000} />
                  {state.pointer && (
                    <div key={`${state.pointer.x}_${state.pointer.y}_${lastPointerKey}`} className="deep-pointer" style={{ left: `${Math.min(99.5, Math.max(0.5, state.pointer.x / 10))}%`, top: `${Math.min(99.5, Math.max(0.5, state.pointer.y / 10))}%` }} aria-hidden="true">
                      <span className="deep-pointer-ripple" /><span className="deep-pointer-core" />
                    </div>
                  )}
                  {guideAction && guideAction.x !== undefined && guideAction.y !== undefined && (
                    <>
                      <div className="deep-guide-label" style={{ left: `${Math.min(94, Math.max(6, guideAction.x / 10))}%`, top: `${Math.min(94, Math.max(8, guideAction.y / 10))}%` }}>{currentStep?.say || `${en ? 'Click here' : 'Нажмите здесь'} · (${guideAction.x}, ${guideAction.y})`}</div>
                    </>
                  )}
                  {currentStep?.say && status === 'running' && <div className="deep-annotation" key={currentStep.index}><span className="deep-annotation-mark">◆</span><span>{currentStep.say}</span></div>}
                  {status === 'paused' && <div className="deep-paused-overlay"><Pause size={26} /><span>{t('skaldeep.status.paused')}</span></div>}
                  {isWatching && (
                    <div className="deep-watch-banner"><span className="deep-watch-pip" aria-hidden="true" /><div><strong>{t('skaldeep.watchingTitle')}</strong><span>{t('skaldeep.watchingDesc')}</span></div></div>
                  )}
                </>
              ) : (
                <div className="deep-screen-empty"><h3>{t('skaldeep.idleTitle')}</h3><p>{t('skaldeep.idleDesc')}</p></div>
              )}
              <div className="deep-screen-foot">
                <span className="deep-screen-foot-text">
                  {isWatching ? t('skaldeep.watchingHint') : status === 'running' ? (steps.length === 0 ? t('skaldeep.awaiting') : `${t('skaldeep.stepsCount', { n: steps.length })} · ${t('skaldeep.stageHint')}`) : state?.latestScreenshot ? t('skaldeep.stageHint') : t('skaldeep.connecting')}
                </span>
                <span className="deep-screen-dims">{state?.screen ? `${state.screen.width}×${state.screen.height}` : '—'} · jpeg{continuous && isActive && state?.frameRate ? ` · ${t('skaldeep.fps', { n: state.frameRate })}` : ''}</span>
              </div>
            </div>

            {pendingApproval && (
              <div className="deep-approval-card" role="alertdialog" aria-label={en ? 'Confirm SkalDeep action' : 'Подтвердите действие SkalDeep'} aria-live="assertive">
                <div className={`deep-approval-icon risk-${pendingApproval.risk}`}><ShieldAlert size={19} /></div>
                <div className="deep-approval-main">
                  <span className="deep-approval-kicker">{en ? 'Confirmation needed' : 'Нужно ваше подтверждение'} · {pendingApproval.risk === 'high' ? (en ? 'important' : 'важно') : (en ? 'check' : 'проверьте')}</span>
                  <strong>{pendingApproval.title}</strong>
                  <p>{pendingApproval.reason}</p>
                  {pendingApproval.detail && <code className="deep-approval-detail">{pendingApproval.detail}</code>}
                  <span className="deep-approval-hint">{en ? 'Enter — approve once · Esc — reject · or say “yes” / “no”' : 'Enter — разрешить один раз · Esc — отклонить · или скажите «да» / «нет»'}</span>
                </div>
                <div className="deep-approval-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void respondApproval(true)}><Check size={14} /> {en ? 'Allow once' : 'Разрешить'}</button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void respondApproval(true, true)} title={en ? 'Approve similar actions for the rest of this task' : 'Разрешать дальнейшие действия в этой задаче без вопросов'}><CheckCheck size={14} /> {en ? 'Always here' : 'Всегда в задаче'}</button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void respondApproval(false)}><X size={14} /> {en ? 'Reject' : 'Отклонить'}</button>
                </div>
              </div>
            )}

            <div className="deep-steer-row">
              <div className="deep-steer-input-wrap">
                <AudioLines size={15} className="deep-steer-icon" />
                <input className="deep-steer-input" value={steerText} onChange={(event) => setSteerText(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void steer(); } }}
                  placeholder={isWatching ? `${t('skaldeep.newObjective')}…` : t('skaldeep.steerPlaceholder')} aria-label={isWatching ? t('skaldeep.newObjective') : t('skaldeep.steerPlaceholder')} spellCheck={false} />
                <button type="button" className="deep-steer-btn" disabled={!steerText.trim()} onClick={() => void steer()}><SendHorizontal size={14} /><span>{isWatching ? t('skaldeep.newObjective') : t('skaldeep.steer')}</span></button>
              </div>
              {isActive ? (
                <button type="button" className="deep-reset-btn" onClick={() => void stop()} title={t('skaldeep.stop')}><Square size={13} fill="currentColor" /> {t('skaldeep.stop')}</button>
              ) : (
                <button type="button" className="deep-reset-btn" onClick={() => void reset()} title={t('skaldeep.reset')}><RotateCcw size={14} /> {t('skaldeep.reset')}</button>
              )}
            </div>

            {(status === 'done' || status === 'watching') && state?.summary && <div className={`deep-done-note ${status === 'watching' ? 'is-watching' : ''}`}><Check size={14} /><span>{state.summary}</span></div>}

            {state?.verification && (
              <div className={`deep-verify-note is-${state.verification.status}`} role="status">
                {state.verification.status === 'verified' ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
                <span><strong>{state.verification.status === 'verified' ? (en ? 'Result checked' : 'Результат проверен') : state.verification.status === 'rejected' ? (en ? 'Verifier asks to continue' : 'Контролёр попросил продолжить') : (en ? 'Verifier note' : 'Заметка контролёра')}:</strong>{' '}{state.verification.note || (en ? 'The final screenshot was evaluated independently.' : 'Финальный скриншот оценён отдельной проверкой.')}</span>
              </div>
            )}
            {state?.error && <div className="deep-error-banner" role="alert"><Eye size={16} /><span><strong>{t('skaldeep.errorPrefix')}:</strong> {state.error}</span></div>}
          </div>

          {transcript.length > 0 && (
            <section className="deep-transcript" aria-label={en ? 'Conversation with SkalDeep' : 'Разговор со SkalDeep'}>
              <div className="deep-transcript-head"><AudioLines size={13} /><span>{en ? 'Conversation' : 'Разговор'}</span><span className="deep-transcript-count">{transcript.length}</span></div>
              <div className="deep-transcript-list" role="log" aria-live="polite" ref={transcriptRef}>
                {transcript.slice(-12).map((entry, index) => (
                  <div key={`${entry.at}_${index}`} className={`deep-transcript-line role-${entry.role}`}><span className="deep-transcript-role">{entry.role === 'user' ? (en ? 'You' : 'Вы') : 'SkalDeep'}</span><span className="deep-transcript-text">{entry.text}</span></div>
                ))}
              </div>
            </section>
          )}

          <section className="deep-timeline">
            <div className="deep-timeline-head"><h3>{t('skaldeep.timeline')}</h3><span>{state?.steps.length ? `${state.steps.length} ${t('skaldeep.steps')}` : t('skaldeep.status.idle')}</span></div>
            <div className="deep-timeline-scroll" ref={timelineRef}>
              {steps.length === 0 ? <div className="deep-timeline-empty"><span className="deep-timeline-empty-mark"><Eye size={14} /></span><p>{t('skaldeep.timelineEmpty')}</p></div> : steps.map((step) => <StepCard key={`${state?.id}_${step.index}`} step={step} />)}
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}

/** Small helper to PUT computer prefs via the existing config endpoint and return the refreshed config. */
async function putConfig(patch: Record<string, unknown>): Promise<ConfigResponse> {
  const response = await fetch('/api/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ computer: patch }) });
  const data = await response.json() as ConfigResponse & { error?: string };
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

// Re-export for consumers that only import the page: no additional public surface.
export { actionLabelRu };
