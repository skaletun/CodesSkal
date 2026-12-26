import { useEffect, useState } from 'react';
import { AudioLines, Check, Eye, FileImage, Film, Gauge, Loader2, Monitor, Save, Volume2 } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../lib/i18n';
import { getJson, putJson, type Capabilities, type ConfigResponse } from '../../lib/api';
import { Segmented, SettingRow } from './controls';

export function ComputerUseSettings() {
  const { t, locale } = useI18n();
  const config = useAppStore((s) => s.config);
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const applyConfig = useAppStore((s) => s.applyConfig);
  const toast = useAppStore((s) => s.toast);
  const cwd = session?.cwd || workspaces?.current || '';
  const [form, setForm] = useState({
    mouseSpeed: config?.computer.mouseSpeed ?? 'normal',
    stepDelayMs: config?.computer.stepDelayMs ?? 180,
    mode: config?.computer.mode ?? 'act',
  });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (!config || dirty) return;
    setForm({
      mouseSpeed: config.computer.mouseSpeed,
      stepDelayMs: config.computer.stepDelayMs,
      mode: config.computer.mode ?? 'act',
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config]);
  if (!config) return null;
  const update = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => { setForm((p) => ({ ...p, [key]: value })); setDirty(true); };

  const save = async () => {
    setSaving(true);
    try {
      const res = await putJson<ConfigResponse>('/api/config', {
        computer: {
          mouseSpeed: form.mouseSpeed,
          stepDelayMs: Math.min(5000, Math.max(0, Math.trunc(Number(form.stepDelayMs) || 0))),
          mode: form.mode,
        },
      });
      applyConfig(res.config, res.capabilities);
      setDirty(false);
      toast(t('settings.computer.saved'), 'success');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await getJson<{ computer: { ok: boolean; screen?: { width: number; height: number }; captureBytes?: number; error?: string } }>(`/api/doctor?cwd=${encodeURIComponent(cwd)}`);
      if (res.computer.ok) {
        setTestResult({ ok: true, message: t('settings.computer.testOk', { width: res.computer.screen?.width ?? '—', height: res.computer.screen?.height ?? '—', kb: Math.round((res.computer.captureBytes ?? 0) / 1024) }) });
      } else {
        setTestResult({ ok: false, message: t('settings.computer.testFail', { error: res.computer.error || 'unknown' }) });
      }
    } catch (error) {
      setTestResult({ ok: false, message: t('settings.computer.testFail', { error: (error as Error).message }) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.computer.title')}</h2>
            <p>{t('settings.computer.desc')}</p>
          </div>
          <span className="settings-section-icon"><Monitor size={20} /></span>
        </div>
        <div className="settings-section-body">
          <div className="form-section-title">{t('settings.computer.screenTitle')}</div>
          <SettingRow title={t('settings.computer.mouseSpeed')} desc={t('settings.computer.permissionsNote')}>
            <Segmented
              value={form.mouseSpeed}
              options={[
                { value: 'slow', label: t('settings.computer.mouseSlow') },
                { value: 'normal', label: t('settings.computer.mouseNormal') },
                { value: 'fast', label: t('settings.computer.mouseFast') },
              ]}
              onChange={(mouseSpeed) => update('mouseSpeed', mouseSpeed)}
              ariaLabel={t('settings.computer.mouseSpeed')}
            />
          </SettingRow>
          <SettingRow title={t('settings.computer.test')} desc={testResult?.message || (locale === 'en' ? 'Captures a single screenshot and checks the automation backend. No mouse or keyboard input is sent.' : 'Делает один скриншот и проверяет драйвер управления. Мышь и клавиатура не затрагиваются.')}>
            <button type="button" className="btn btn-secondary btn-sm" disabled={testing} onClick={() => void test()}>
              {testing ? <Loader2 size={14} className="spin" /> : <Monitor size={14} />} {testing ? t('settings.computer.testing') : t('settings.computer.test')}
            </button>
          </SettingRow>
          {testResult && (
            <div className={`inline-result ${testResult.ok ? 'is-ok' : 'is-fail'}`}>
              {testResult.ok ? <Check size={15} /> : <Eye size={15} />}<span>{testResult.message}</span>
            </div>
          )}
          <div className="form-section-rule" />
          <div className="form-section-title">{t('settings.computer.behaviorTitle')}</div>
          <SettingRow title={t('settings.computer.defaultMode')} desc={t('settings.computer.defaultModeHint')}>
            <Segmented
              value={form.mode}
              options={[
                { value: 'act', label: locale === 'en' ? 'Act' : 'Действие' },
                { value: 'dry-run', label: locale === 'en' ? 'Dry run' : 'Превью' },
                { value: 'guide', label: locale === 'en' ? 'Guide' : 'Подсказка' },
              ]}
              onChange={(mode) => update('mode', mode)}
              ariaLabel={t('settings.computer.defaultMode')}
            />
          </SettingRow>
          <SettingRow title={t('settings.computer.stepDelay')} desc={t('settings.computer.stepDelayHint')}>
            <input type="number" className="input input-number" min={0} max={5000} step={20} value={form.stepDelayMs} onChange={(e) => update('stepDelayMs', Number(e.target.value))} aria-label={t('settings.computer.stepDelay')} />
          </SettingRow>
          <div className="settings-inline-save">
            <span className={`settings-dirty-hint ${dirty ? 'is-dirty' : ''}`}>{dirty ? (locale === 'en' ? 'Unsaved changes' : 'Есть несохранённые изменения') : t('common.saved')}</span>
            <button type="button" className="btn btn-primary" disabled={saving || !dirty} onClick={() => void save()}>
              <Save size={15} /> {saving ? t('common.saving') : t('settings.computer.save')}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

export function MediaSettings() {
  const { t, locale } = useI18n();
  const config = useAppStore((s) => s.config);
  const capabilities = useAppStore((s) => s.capabilities);
  const applyConfig = useAppStore((s) => s.applyConfig);
  const refreshConfig = useAppStore((s) => s.refreshConfig);
  const toast = useAppStore((s) => s.toast);
  const [form, setForm] = useState({
    ffmpegPath: config?.media.ffmpegPath || '',
    ffprobePath: config?.media.ffprobePath || '',
    videoFrames: config?.media.videoFrames ?? 6,
    sttBaseUrl: config?.media.stt.baseUrl || '',
    sttKey: config?.media.stt.apiKey || '',
  sttModel: config?.media.stt.model || 'whisper-1',
  sttLanguage: config?.media.stt.language || '',
  sttEngine: (config?.media.stt.engine || 'auto') as 'auto' | 'local' | 'remote',
  sttLocalModel: config?.media.stt.localModel || 'onnx-community/whisper-tiny',
  });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!config || dirty) return;
    setForm({
      ffmpegPath: config.media.ffmpegPath || '',
      ffprobePath: config.media.ffprobePath || '',
      videoFrames: config.media.videoFrames ?? 6,
      sttBaseUrl: config.media.stt.baseUrl || '',
      sttKey: config.media.stt.apiKey || '',
    sttModel: config.media.stt.model || 'whisper-1',
    sttLanguage: config.media.stt.language || '',
    sttEngine: (config.media.stt.engine || 'auto') as 'auto' | 'local' | 'remote',
    sttLocalModel: config.media.stt.localModel || 'onnx-community/whisper-tiny',
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config]);
  if (!config) return null;
  const update = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => { setForm((p) => ({ ...p, [key]: value })); setDirty(true); };
  const media = capabilities?.media;

  const save = async () => {
    setSaving(true);
    try {
      const res = await putJson<ConfigResponse>('/api/config', {
        media: {
          ffmpegPath: form.ffmpegPath.trim(),
          ffprobePath: form.ffprobePath.trim(),
          videoFrames: Math.min(12, Math.max(1, Math.trunc(Number(form.videoFrames) || 6))),
  stt: {
  engine: form.sttEngine,
  baseUrl: form.sttBaseUrl.trim(),
  apiKey: form.sttKey,
  model: form.sttModel.trim() || 'whisper-1',
  language: form.sttLanguage.trim(),
  localModel: form.sttLocalModel.trim() || 'onnx-community/whisper-tiny',
          },
        },
      });
      applyConfig(res.config, res.capabilities);
      await refreshConfig();
      setDirty(false);
      toast(t('settings.media.saved'), 'success');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.media.title')}</h2>
            <p>{t('settings.media.desc')}</p>
          </div>
          <span className="settings-section-icon"><Eye size={20} /></span>
        </div>
        <div className="settings-section-body">
          <div className="sense-grid">
            <div className="sense-item"><span className="sense-icon"><FileImage size={17} /></span><div><strong>{locale === 'en' ? 'Images' : 'Изображения'}</strong><p>{t('settings.media.senseImage')}</p></div></div>
            <div className="sense-item"><span className="sense-icon"><Film size={17} /></span><div><strong>{locale === 'en' ? 'Video' : 'Видео'}</strong><p>{t('settings.media.senseVideo')}</p></div></div>
            <div className="sense-item"><span className="sense-icon"><AudioLines size={17} /></span><div><strong>{locale === 'en' ? 'Audio & music' : 'Аудио и музыка'}</strong><p>{t('settings.media.senseAudio')}</p></div></div>
            <div className="sense-item"><span className="sense-icon"><Volume2 size={17} /></span><div><strong>{locale === 'en' ? 'Attachments' : 'Вложения'}</strong><p>{t('settings.media.senseAttach')}</p></div></div>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.media.ffmpegTitle')}</h2>
            <p>{t('settings.media.ffmpegHint')}</p>
          </div>
          <Gauge size={19} className="settings-section-ornament" />
        </div>
        <div className="settings-section-body">
          <div className={`inline-result ${media?.available ? 'is-ok' : 'is-fail'}`}>
            {media?.available ? <Check size={15} /> : <Eye size={15} />}
            <span>{media?.available ? t('settings.media.ffmpegAvailable', { version: media.version || 'ffmpeg' }) : t('settings.media.ffmpegMissing', { error: media?.error || 'ffmpeg not found' })}</span>
          </div>
          <div className="form-grid">
            <div className="form-field">
              <label className="field-label" htmlFor="ffmpeg-path">{t('settings.media.ffmpeg')}</label>
              <input id="ffmpeg-path" className="input input-mono" value={form.ffmpegPath} onChange={(e) => update('ffmpegPath', e.target.value)} placeholder="ffmpeg" spellCheck={false} />
            </div>
            <div className="form-field">
              <label className="field-label" htmlFor="ffprobe-path">{t('settings.media.ffprobe')}</label>
              <input id="ffprobe-path" className="input input-mono" value={form.ffprobePath} onChange={(e) => update('ffprobePath', e.target.value)} placeholder="ffprobe" spellCheck={false} />
            </div>
          </div>
          <SettingRow title={t('settings.media.videoFrames')} desc={t('settings.media.videoFramesHint')}>
            <input type="number" className="input input-number" min={1} max={12} value={form.videoFrames} onChange={(e) => update('videoFrames', Number(e.target.value))} aria-label={t('settings.media.videoFrames')} />
          </SettingRow>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.media.sttTitle')}</h2>
            <p>{t('settings.media.sttDesc')}</p>
          </div>
          <span className="settings-section-icon"><AudioLines size={19} /></span>
        </div>
        <div className="settings-section-body">
          <div className="form-field">
            <label className="field-label" htmlFor="stt-engine">{t('settings.media.sttEngine')}</label>
            <select id="stt-engine" className="input stt-engine-select" value={form.sttEngine} onChange={(e) => update('sttEngine', e.target.value as typeof form.sttEngine)}>
              <option value="auto">{t('settings.media.sttEngineAuto')}</option>
              <option value="local">{t('settings.media.sttEngineLocal')}</option>
              <option value="remote">{t('settings.media.sttEngineRemote')}</option>
            </select>
            <span className="field-help">{t('settings.media.sttEngineHint')}</span>
          </div>
          {form.sttEngine !== 'local' && (
          <div className="form-field">
            <label className="field-label" htmlFor="stt-baseurl">{t('settings.media.sttBaseUrl')}</label>
            <input id="stt-baseurl" className="input input-mono" value={form.sttBaseUrl} onChange={(e) => update('sttBaseUrl', e.target.value)} placeholder={t('settings.media.sttBaseUrlHint')} spellCheck={false} autoComplete="off" />
            <span className="field-help">{t('settings.media.sttHint')}</span>
          </div>
          )}
          {form.sttEngine !== 'local' && (
          <div className="form-grid">
            <div className="form-field">
              <label className="field-label" htmlFor="stt-key">{t('settings.media.sttKey')}</label>
              <input id="stt-key" className="input input-mono" type="password" value={form.sttKey} onChange={(e) => update('sttKey', e.target.value)} placeholder="sk-…" spellCheck={false} autoComplete="off" />
            </div>
            <div className="form-field">
              <label className="field-label" htmlFor="stt-model">{t('settings.media.sttModel')}</label>
              <input id="stt-model" className="input input-mono" value={form.sttModel} onChange={(e) => update('sttModel', e.target.value)} placeholder="whisper-1" spellCheck={false} />
            </div>
          </div>
          )}
          {form.sttEngine !== 'remote' && (
          <div className="form-field">
            <label className="field-label" htmlFor="stt-local-model">{t('settings.media.sttLocalModel')}</label>
            <input id="stt-local-model" className="input input-mono" value={form.sttLocalModel} onChange={(e) => update('sttLocalModel', e.target.value)} placeholder="onnx-community/whisper-tiny" spellCheck={false} />
            <span className="field-help">{t('settings.media.sttLocalModelHint')}</span>
          </div>
          )}
          <div className="form-field">
            <label className="field-label" htmlFor="stt-lang">{t('settings.media.sttLanguage')} <span className="field-optional">{t('common.optional')}</span></label>
            <input id="stt-lang" className="input input-mono input-short" value={form.sttLanguage} onChange={(e) => update('sttLanguage', e.target.value)} placeholder="ru / en / auto" spellCheck={false} />
            <span className="field-help">{t('settings.media.sttLanguageHint')}</span>
          </div>
          <div className="settings-inline-save">
            <span className={`settings-dirty-hint ${dirty ? 'is-dirty' : ''}`}>{dirty ? (locale === 'en' ? 'Unsaved changes' : 'Есть несохранённые изменения') : t('common.saved')}</span>
            <button type="button" className="btn btn-primary" disabled={saving || !dirty} onClick={() => void save()}>
              <Save size={15} /> {saving ? t('common.saving') : t('settings.media.save')}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
