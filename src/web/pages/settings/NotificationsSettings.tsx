import { useState } from 'react';
import { Bell, BellRing, CheckCircle2, CircleAlert, Play, ShieldAlert, Sparkles, Volume2 } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../lib/i18n';
import { getJson, putJson, type Capabilities } from '../../lib/api';
import type { AppConfig } from '../../../core/types';
import { testSystemNotification, type NotificationKind } from '../../lib/notifications';

type ToggleKey = 'enabled' | 'sound' | 'onlyWhenUnfocused' | 'onComplete' | 'onApproval' | 'onError';

export function NotificationsSettings() {
  const { t, locale } = useI18n();
  const en = locale === 'en';
  const L = (ru: string, eng: string) => (en ? eng : ru);
  const config = useAppStore((s) => s.config);
  const applyConfig = useAppStore((s) => s.applyConfig);
  const toast = useAppStore((s) => s.toast);
  const [testing, setTesting] = useState(false);
  const [lastSaved, setLastSaved] = useState(false);
  const n = config?.notifications;
  const enabled = n?.enabled !== false;
  const sound = n?.sound !== false;
  const volume = n?.volume ?? 0.65;

  const save = async (patch: Partial<NonNullable<typeof n>>) => {
    if (!config || !n) return;
    try {
      const res = await putJson<{ config: AppConfig; capabilities: Capabilities | null }>('/api/config', { notifications: { ...n, ...patch } });
      applyConfig(res.config, res.capabilities);
      setLastSaved(true);
      window.setTimeout(() => setLastSaved(false), 1800);
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };

  const test = async (kind: NotificationKind = 'done') => {
    setTesting(true);
    try {
      const shown = await testSystemNotification(config, kind);
      await getJson('/api/health').catch(() => undefined);
      if (!shown) toast(L('Звук воспроизведён. Системное уведомление появится, когда окно приложения будет неактивно (или разрешите уведомления в браузере).', 'The chime played. The OS notification appears when the app window is in the background (or allow notifications in the browser).'), 'info');
    } finally {
      setTesting(false);
    }
  };

  const rows: Array<{ key: ToggleKey; title: string; desc: string; icon: typeof Bell }> = [
    { key: 'enabled', title: L('Системные уведомления', 'System notifications'), desc: L('Показывать уведомление ОС, когда агент завершил работу, ждёт подтверждения или столкнулся с ошибкой в фоне.', 'Show an OS notification when the agent finishes, needs approval or fails while the window is in the background.'), icon: BellRing },
    { key: 'sound', title: L('Приятный звук', 'Gentle chime'), desc: L('Мягкие синтезированные колокольчики CodesSkal: восходящее до-мажорное арпеджио для готовности, деликатный вопрос для подтверждения, спокойный низкий тон для ошибки.', 'Soft synthesised CodesSkal bells: rising C-major arpeggio for completion, a gentle question for approval, a calm low tone for errors.'), icon: Volume2 },
    { key: 'onlyWhenUnfocused', title: L('Только когда окно неактивно', 'Only when the window is not focused'), desc: L('Не отвлекать, пока вы смотрите на чат: тогда достаточно звука и элементов внутри приложения.', 'Stay quiet while you are looking at the chat: the chime and in-app UI are enough.'), icon: Bell },
  ];
  const events: Array<{ key: ToggleKey; title: string; desc: string; icon: typeof Bell }> = [
    { key: 'onComplete', title: L('Задача выполнена', 'Task completed'), desc: L('Когда агент закончил ответ и вернул управление.', 'When the agent finished its response and returned control.'), icon: CheckCircle2 },
    { key: 'onApproval', title: L('Нужно подтверждение', 'Approval needed'), desc: L('Когда инструмент ждёт вашего «Разрешить».', 'When a tool is waiting for your approval.'), icon: ShieldAlert },
    { key: 'onError', title: L('Ошибка выполнения', 'Run error'), desc: L('Когда запрос к модели или выполнение завершились ошибкой.', 'When a model request or run ends with an error.'), icon: CircleAlert },
  ];

  return (
    <div className="settings-stack notifications-settings">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{L('Уведомления и звук', 'Notifications & sound')}</h2>
            <p>{L('CodesSkal сообщит о завершении задачи, запросе подтверждения или ошибке, даже если окно свёрнуто. Звуки встроены в приложение и работают офлайн.', 'CodesSkal lets you know when a task finishes, asks for approval or fails, even if the window is minimised. Sounds are bundled and work offline.')}</p>
          </div>
          <div className="settings-head-actions">
            {lastSaved && <span className="notify-saved"><CheckCircle2 size={13} /> {L('Сохранено', 'Saved')}</span>}
            <button type="button" className="btn btn-primary btn-sm notify-test-btn" onClick={() => void test('done')} disabled={testing}><Play size={13} /> {testing ? L('Показываем…', 'Showing…') : L('Проверить уведомление', 'Test notification')}</button>
          </div>
        </div>
        <div className="settings-section-body">
          <div className="notify-list">
            {rows.map((row) => {
              const Icon = row.icon;
              const checked = row.key === 'enabled' ? enabled : row.key === 'sound' ? sound : n?.onlyWhenUnfocused !== false;
              return (
                <div className="setting-row notify-row" key={row.key}>
                  <span className="notify-row-icon"><Icon size={17} /></span>
                  <div className="setting-row-text">
                    <div className="setting-row-title">{row.title}</div>
                    <div className="setting-row-desc">{row.desc}</div>
                  </div>
                  <button type="button" role="switch" aria-checked={checked} aria-label={row.title} className={`toggle ${checked ? 'is-on' : ''}`} onClick={() => void save({ [row.key]: !checked })}><span className="toggle-knob" /></button>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{L('Звуковая палитра', 'Chime palette')}</h2>
            <p>{L('Послушайте каждый сигнал и настройте громкость. Звук играет в приложении; системное всплывающее окно использует родной центр уведомлений Windows/macOS/Linux.', 'Preview each signal and set the volume. The chime plays in-app; the popup uses the native Windows/macOS/Linux notification centre.')}</p>
          </div>
        </div>
        <div className="settings-section-body">
          <div className="notify-sounds-grid">
            {([
              { kind: 'done' as NotificationKind, title: L('Готово', 'Done'), desc: L('Тёплое восходящее арпеджио C5–E5–G5', 'Warm rising C5–E5–G5 arpeggio') },
              { kind: 'goal' as NotificationKind, title: L('Цель достигнута', 'Goal achieved'), desc: L('Светлый ответ G5–C6', 'Bright G5–C6 answer') },
              { kind: 'approval' as NotificationKind, title: L('Нужно решение', 'Needs attention'), desc: L('Мягкий вопрос G5–B5', 'Soft question G5–B5') },
              { kind: 'error' as NotificationKind, title: L('Ошибка', 'Error'), desc: L('Спокойная малая терция E4–C4', 'Calm minor third E4–C4') },
            ]).map((item) => (
              <button type="button" key={item.kind} className="notify-sound-card" onClick={() => void test(item.kind)} disabled={!sound}>
                <span className="notify-sound-play"><Play size={14} fill="currentColor" /></span>
                <span className="notify-sound-name"><strong>{item.title}</strong><em>{item.desc}</em></span>
                <Sparkles size={14} className="notify-sound-spark" />
              </button>
            ))}
          </div>
          <div className="notify-volume-row">
            <label htmlFor="notify-volume"><Volume2 size={15} /> {L('Громкость звука', 'Chime volume')}</label>
            <input id="notify-volume" type="range" min="0" max="100" step="1" value={Math.round(volume * 100)} onChange={(e) => void save({ volume: Number(e.target.value) / 100 })} aria-valuetext={`${Math.round(volume * 100)}%`} />
            <span className="notify-volume-value">{Math.round(volume * 100)}%</span>
          </div>
          <p className="updates-hint"><BellRing size={13} /><span>{L('Громкость меняется сразу. Если звук кажется громким, начните с 35–45%. Уведомления не дублируются внутри приложения, когда окно активно.', 'Volume applies immediately. If the chime feels loud, start at 35–45%. When the window is active, OS popups are not duplicated.')}</span></p>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{L('События', 'Events')}</h2>
            <p>{L('Выберите, о чём стоит сообщать.', 'Choose which events should notify you.')}</p>
          </div>
        </div>
        <div className="settings-section-body">
          <div className="notify-events-grid">
            {events.map((row) => {
              const Icon = row.icon;
              const checked = row.key === 'onComplete' ? n?.onComplete !== false : row.key === 'onApproval' ? n?.onApproval !== false : n?.onError !== false;
              return (
                <button type="button" role="switch" aria-checked={checked} aria-label={row.title} key={row.key} className={`notify-event ${checked ? 'is-on' : ''}`} onClick={() => void save({ [row.key]: !checked })}>
                  <span className="notify-event-icon"><Icon size={17} /></span>
                  <span className="notify-event-text"><strong>{row.title}</strong><em>{row.desc}</em></span>
                  <span className={`toggle ${checked ? 'is-on' : ''}`} aria-hidden="true"><span className="toggle-knob" /></span>
                </button>
              );
            })}
          </div>
        </div>
      </section>
    </div>
  );
}
