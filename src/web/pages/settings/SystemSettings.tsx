import { useState } from 'react';
import { Check, CheckCircle2, Copy, Cpu, Database, FolderClosed, Globe2, HardDrive, Info, Keyboard, Languages, Loader2, RotateCcw, ShieldCheck, Stethoscope, Terminal, TriangleAlert, XCircle } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../lib/i18n';
import { getJson } from '../../lib/api';

const SHORTCUTS: Array<{ group: 'general' | 'chat' | 'navigation'; keys: string[]; labelKey: string }> = [
  { group: 'general', keys: ['Ctrl', 'K'], labelKey: 'settings.shortcuts.palette' },
  { group: 'general', keys: ['Ctrl', 'N'], labelKey: 'settings.shortcuts.newSession' },
  { group: 'general', keys: ['Ctrl', ','], labelKey: 'settings.shortcuts.settings' },
  { group: 'general', keys: ['Ctrl', 'Shift', 'D'], labelKey: 'settings.shortcuts.skaldeep' },
  { group: 'general', keys: ['Ctrl', 'B'], labelKey: 'settings.shortcuts.toggleSidebar' },
  { group: 'general', keys: ['Ctrl', '.'], labelKey: 'settings.shortcuts.togglePanel' },
  { group: 'chat', keys: ['Enter'], labelKey: 'settings.shortcuts.send' },
  { group: 'chat', keys: ['Shift', 'Enter'], labelKey: 'settings.shortcuts.newline' },
  { group: 'chat', keys: ['Esc'], labelKey: 'settings.shortcuts.stop' },
  { group: 'chat', keys: ['/', ''], labelKey: 'settings.shortcuts.sessions' },
  { group: 'chat', keys: ['/'], labelKey: 'settings.shortcuts.commandMenu' },
  { group: 'chat', keys: ['Esc', 'Esc'], labelKey: 'settings.shortcuts.stopDeep' },
  { group: 'chat', keys: ['Ctrl', 'L'], labelKey: 'settings.shortcuts.consoleClear' },
  { group: 'chat', keys: ['↑', '↓'], labelKey: 'settings.shortcuts.consoleHistory' },
];

function isApple(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

function keyLabels(keys: string[]): string[] {
  const apple = isApple();
  return keys.map((key) => {
    if (!key) return key;
    if (!apple) return key;
    if (key === 'Ctrl') return '⌘';
    if (key === 'Alt') return '⌥';
    if (key === 'Shift') return '⇧';
    if (key === 'Enter') return '↵';
    if (key === 'Esc') return '⎋';
    return key;
  });
}

export function ShortcutsSettings() {
  const { t, locale } = useI18n();
  const groups: Array<{ id: 'general' | 'chat' | 'navigation'; title: string }> = [
    { id: 'general', title: locale === 'en' ? 'Global' : 'Общие' },
    { id: 'chat', title: locale === 'en' ? 'Chat & SkalDeep' : 'Чат и SkalDeep' },
  ];
  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.shortcuts.title')}</h2>
            <p>{t('settings.shortcuts.desc')}</p>
          </div>
          <Keyboard size={20} className="settings-section-ornament" />
        </div>
        <div className="settings-section-body">
          {groups.map((group) => (
            <div className="shortcut-group" key={group.id}>
              <div className="form-section-title">{group.title}</div>
              <div className="shortcut-list">
                {SHORTCUTS.filter((s) => s.group === group.id).map((item) => (
                  <div className="shortcut-row" key={item.labelKey + item.keys.join('+')}>
                    <span>{t(item.labelKey)}</span>
                    <span className="shortcut-keys">
                      {keyLabels(item.keys).filter((k) => k !== '').map((k, i) => <kbd key={i}>{k}</kbd>)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
          <div className="inline-result is-info"><Info size={15} /><span>{locale === 'en' ? 'Some shortcuts can be changed for new sessions: Enter vs Ctrl+Enter to send is available in Appearance; console history and SkalDeep cursor speed live in their own sections.' : 'Часть поведения настраивается: отправка по Enter или Ctrl+Enter — в «Внешнем виде», скорость курсора SkalDeep — в его разделе, история консоли хранится локально.'}</span></div>
        </div>
      </section>
    </div>
  );
}

interface DoctorReport {
  version: string;
  platform: string;
  arch: string;
  node: string;
  home: string;
  cwd: string;
  provider: { id: string; name: string; model: string; visionModel?: string | null; audioModel?: string | null; ready: boolean; reason?: string };
  media: { available: boolean; version?: string; error?: string };
  computer: { ok: boolean; screen?: { width: number; height: number }; error?: string };
  git: { isRepo: boolean; branch?: string; root?: string };
  mcp: Array<{ id: string; ok: boolean; tools?: unknown[]; error?: string }>;
  stt: { configured: boolean; model?: string };
  hooks: string[];
}

export function DataSettings() {
  const { t, locale } = useI18n();
  const config = useAppStore((s) => s.config);
  const capabilities = useAppStore((s) => s.capabilities);
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const setLocale = useAppStore((s) => s.setLocale);
  const resetPrefs = useAppStore((s) => s.resetPrefs);
  const toast = useAppStore((s) => s.toast);
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [doctorError, setDoctorError] = useState('');
  const cwd = session?.cwd || workspaces?.current || '';

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(t('common.copied'), 'success');
    } catch {
      toast(t('errors.copyFailed'), 'error');
    }
  };

  const runDoctor = async () => {
    setChecking(true);
    setDoctorError('');
    try {
      const report = await getJson<DoctorReport>(`/api/doctor?cwd=${encodeURIComponent(cwd)}`);
      setDoctor(report);
    } catch (error) {
      setDoctorError((error as Error).message);
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.data.desc')}</h2>
          </div>
          <ShieldCheck size={20} className="settings-section-ornament" />
        </div>
        <div className="settings-section-body">
          <div className="data-language">
            <div className="setting-row-text">
              <div className="setting-row-title"><Languages size={15} /> {t('settings.data.locale')}</div>
              <div className="setting-row-desc">{t('settings.data.localeHint')}</div>
            </div>
            <div className="segmented segmented-wide">
              <button type="button" className={`segment ${locale === 'ru' ? 'is-active' : ''}`} onClick={() => void setLocale('ru')}>RU · {t('settings.data.localeRu')}</button>
              <button type="button" className={`segment ${locale === 'en' ? 'is-active' : ''}`} onClick={() => void setLocale('en')}>EN · {t('settings.data.localeEn')}</button>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.data.storageTitle')}</h2>
            <p>{t('settings.data.apiNote')}</p>
          </div>
          <Database size={20} className="settings-section-ornament" />
        </div>
        <div className="settings-section-body">
          <div className="data-facts">
            <div className="data-fact">
              <span className="data-fact-icon"><HardDrive size={16} /></span>
              <div><dt>{t('settings.data.home')}</dt><dd><code>{capabilities?.home || '~/.codeskal'}</code></dd></div>
              <button type="button" className="icon-btn icon-btn-sm" onClick={() => void copy(capabilities?.home || '')} aria-label={t('common.copy')}><Copy size={14} /></button>
            </div>
            <div className="data-fact">
              <span className="data-fact-icon"><Terminal size={16} /></span>
              <div><dt>{t('settings.data.config')}</dt><dd><code>{capabilities?.configPath || '~/.codeskal/config.json'}</code></dd></div>
              <button type="button" className="icon-btn icon-btn-sm" onClick={() => void copy(capabilities?.configPath || '')} aria-label={t('common.copy')}><Copy size={14} /></button>
            </div>
            <div className="data-fact">
              <span className="data-fact-icon"><Cpu size={16} /></span>
              <div><dt>{t('settings.data.platform')}</dt><dd><code>{capabilities?.platform || '—'} / {capabilities?.arch || '—'} · Node {capabilities?.node || '—'}</code></dd></div>
              <span className="version-badge">v{capabilities?.version || '0.9.1-latest.1'}</span>
            </div>
          </div>
          <div className="settings-inline-save">
            <span className="settings-dirty-hint">{t('settings.appearance.reset')}</span>
            <button type="button" className="btn btn-secondary" onClick={() => { resetPrefs(); toast(t('settings.data.resetDone'), 'success'); }}>
              <RotateCcw size={15} /> {t('settings.data.resetPrefs')}
            </button>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.data.doctorTitle')}</h2>
            <p>{locale === 'en' ? 'Checks the active model provider, ffmpeg, screen capture, Git and MCP servers without sending any prompts.' : 'Проверяет активного провайдера, ffmpeg, захват экрана, Git и MCP-серверы, не отправляя запросов модели.'}</p>
          </div>
          <button type="button" className="btn btn-primary btn-sm" disabled={checking} onClick={() => void runDoctor()}>
            {checking ? <Loader2 size={14} className="spin" /> : <Stethoscope size={14} />} {checking ? t('settings.data.doctorRunning') : t('settings.data.doctor')}
          </button>
        </div>
        <div className="settings-section-body">
          {doctorError && <div className="form-error" role="alert"><TriangleAlert size={15} /><span>{doctorError}</span></div>}
          {!doctor && !doctorError && !checking && (
            <div className="settings-empty"><Stethoscope size={20} /><span>{locale === 'en' ? 'Run diagnostics to see the state of every subsystem.' : 'Запустите диагностику, чтобы увидеть состояние всех подсистем.'}</span></div>
          )}
          {doctor && (
            <div className="doctor-list">
              <div className={`doctor-row ${doctor.provider.ready ? 'is-ok' : 'is-warn'}`}>
                {doctor.provider.ready ? <CheckCircle2 size={17} /> : <TriangleAlert size={17} />}
                <div><strong>{doctor.provider.name} / {doctor.provider.visionModel || doctor.provider.model}</strong><span>{doctor.provider.ready ? t('settings.data.providerOk', { name: doctor.provider.name, model: doctor.provider.model }) : t('settings.data.providerFail', { reason: doctor.provider.reason || '' })}</span></div>
              </div>
              <div className={`doctor-row ${doctor.media.available ? 'is-ok' : 'is-fail'}`}>
                {doctor.media.available ? <CheckCircle2 size={17} /> : <XCircle size={17} />}
                <div><strong>ffmpeg / ffprobe</strong><span>{doctor.media.available ? t('settings.data.mediaOk', { version: doctor.media.version || 'ffmpeg' }) : t('settings.data.mediaFail', { error: doctor.media.error || 'not found' })}</span></div>
              </div>
              <div className={`doctor-row ${doctor.computer.ok ? 'is-ok' : 'is-fail'}`}>
                {doctor.computer.ok ? <CheckCircle2 size={17} /> : <XCircle size={17} />}
                <div><strong>{locale === 'en' ? 'SkalDeep screen & input' : 'SkalDeep: экран и ввод'}</strong><span>{doctor.computer.ok ? t('settings.data.computerOk', { width: doctor.computer.screen?.width ?? '—', height: doctor.computer.screen?.height ?? '—' }) : t('settings.data.computerFail', { error: doctor.computer.error || 'unknown' })}</span></div>
              </div>
              <div className={`doctor-row ${doctor.git.isRepo ? 'is-ok' : 'is-neutral'}`}>
                {doctor.git.isRepo ? <CheckCircle2 size={17} /> : <Info size={17} />}
                <div><strong>Git</strong><span>{doctor.git.isRepo ? t('settings.data.gitRepo', { branch: doctor.git.branch || '—' }) : t('settings.data.gitNone')}</span></div>
              </div>
              <div className={`doctor-row ${doctor.stt.configured ? 'is-ok' : 'is-neutral'}`}>
                {doctor.stt.configured ? <CheckCircle2 size={17} /> : <Info size={17} />}
                <div><strong>{locale === 'en' ? 'Speech recognition' : 'Распознавание речи'}</strong><span>{doctor.stt.configured ? `${doctor.stt.model} · ready` : (locale === 'en' ? 'Not configured — speech in audio and video is not transcribed' : 'Не настроено — речь в аудио и видео не расшифровывается')}</span></div>
              </div>
              {doctor.mcp.length ? doctor.mcp.map((server) => (
                <div key={server.id} className={`doctor-row ${server.ok ? 'is-ok' : 'is-fail'}`}>
                  {server.ok ? <CheckCircle2 size={17} /> : <XCircle size={17} />}
                  <div><strong>MCP · {server.id}</strong><span>{server.ok ? `${server.tools?.length ?? 0} tools` : server.error}</span></div>
                </div>
              )) : (
                <div className="doctor-row is-neutral"><Info size={17} /><div><strong>MCP</strong><span>{t('settings.data.mcpNone')}</span></div></div>
              )}
              {doctor.hooks.map((hook) => <div className="doctor-row is-warn" key={hook}><TriangleAlert size={17} /><div><strong>Hook</strong><span>{hook}</span></div></div>)}
            </div>
          )}
          <div className="data-footer-note"><Globe2 size={14} /><span>{locale === 'en' ? 'CodesSkal stores everything locally. Only the requests needed to answer you are sent to your selected LLM provider (and to web pages you explicitly ask the agent to fetch).' : 'CodesSkal хранит всё локально. Выбранному вами LLM-провайдеру уходят только запросы, необходимые для ответа (и только тем страницам, которые вы явно попросили открыть).'}</span></div>
        </div>
      </section>
    </div>
  );
}
