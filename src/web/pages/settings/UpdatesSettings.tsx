import { useEffect } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock3,
  Download,
  GitBranch,
  Globe2,
  Loader2,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../lib/i18n';
import { getJson, putJson, type UpdateChannel } from '../../lib/api';

const CHANNELS: Array<{ id: UpdateChannel; branch: string; title: string; tag: { ru: string; en: string }; desc: { ru: string; en: string }; icon: typeof ShieldCheck }> = [
  {
    id: 'global', branch: 'global', title: 'Global',
    tag: { ru: 'стабильный', en: 'stable' },
    desc: { ru: 'Стабильные обновления из ветки global. Проверены и рекомендованы для повседневной работы.', en: 'Stable updates from the global branch. Tested and recommended for everyday use.' },
    icon: ShieldCheck,
  },
  {
    id: 'latest', branch: 'dev-latest', title: 'Latest',
    tag: { ru: 'свежий · может быть нестабильным', en: 'fresh · may be unstable' },
    desc: { ru: 'Последние обновления из ветки dev-latest. Самые свежие изменения — не факт, что без ошибок.', en: 'Latest updates from the dev-latest branch. Freshest changes — not guaranteed to be bug-free.' },
    icon: Sparkles,
  },
];

function formatDate(value: string | undefined, locale: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(locale === 'en' ? 'en-GB' : 'ru-RU', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function UpdatesSettings() {
  const { t, locale } = useI18n();
  const en = locale === 'en';
  const L = (ru: string, eng: string) => (en ? eng : ru);
  const config = useAppStore((s) => s.config);
  const updateStatus = useAppStore((s) => s.updateStatus);
  const desktopUpdate = useAppStore((s) => s.desktopUpdate);
  const applyConfig = useAppStore((s) => s.applyConfig);
  const checkUpdates = useAppStore((s) => s.checkUpdates);
  const toast = useAppStore((s) => s.toast);
  const channel: UpdateChannel = config?.updates?.channel === 'latest' ? 'latest' : 'global';
  const active = CHANNELS.find((entry) => entry.id === channel) ?? CHANNELS[0];
  const result = updateStatus.result && updateStatus.result.channel === channel ? updateStatus.result : undefined;
  const autoCheck = config?.updates?.autoCheck !== false;
  const nativeAvailable = !!desktopUpdate && desktopUpdate.phase !== 'unavailable';
  const installing = !!desktopUpdate && ['checking', 'downloading', 'ready', 'installing'].includes(desktopUpdate.phase);
  const native = desktopUpdate?.channel === channel ? desktopUpdate : undefined;
  const nativeError = native?.phase === 'error'
    ? native.reason === 'delta-base-unavailable'
      ? L('Установщик текущей версии в кэше отсутствует или повреждён. Переустановите текущую версию или скачайте новую вручную.', 'The cached installer for your version is missing or damaged. Reinstall your version or download the new installer manually.')
      : native.reason === 'delta-base-metadata'
        ? L('Не удалось получить блок-карту текущей версии с GitHub. Проверьте соединение и повторите попытку.', 'Could not get the current version’s block map from GitHub. Check your connection and try again.')
      : native.reason === 'download-failed'
        ? L('Не удалось скачать файлы обновления. Проверьте соединение с GitHub и повторите попытку.', 'Could not download update files. Check your connection to GitHub and try again.')
      : native.reason === 'delta-unavailable'
      ? L('Не удалось собрать обновление из изменившихся блоков. Повторите попытку или скачайте установщик вручную.', 'Could not assemble the update from changed blocks. Try again or download the installer manually.')
      : native.reason === 'candidate-changed'
        ? L('Версия или канал изменились. Проверьте обновления ещё раз.', 'The version or channel changed. Check for updates again.')
        : native.reason === 'install-failed'
          ? L('Не удалось запустить установку. Сессии и настройки сохранены.', 'Installation could not start. Your sessions and settings are saved.')
          : L('Для этой версии не удалось получить данные для встроенного обновления.', 'Could not get the information required to install this update in the app.')
    : undefined;

  // Opening the section always checks once (even when auto-check is disabled) so the user sees fresh state.
  useEffect(() => {
    if (!updateStatus.loading && !updateStatus.result) void checkUpdates(channel, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectChannel = async (next: UpdateChannel) => {
    if (next === channel || installing) return;
    try {
      await putJson('/api/config', { updates: { channel: next } });
      const res = await getJson<{ config: NonNullable<typeof config>; capabilities: NonNullable<ReturnType<typeof useAppStore.getState>['capabilities']> }>('/api/config');
      applyConfig(res.config, res.capabilities);
      await checkUpdates(next, true);
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };

  const startUpdate = async () => {
    if (!result?.version) return;
    try {
      await window.codeskalDesktop?.updates?.start({ channel, version: result.version });
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };

  const toggleAutoCheck = async (value: boolean) => {
    try {
      await putJson('/api/config', { updates: { autoCheck: value } });
      const res = await getJson<{ config: NonNullable<typeof config>; capabilities: NonNullable<ReturnType<typeof useAppStore.getState>['capabilities']> }>('/api/config');
      applyConfig(res.config, res.capabilities);
      toast(L('Сохранено', 'Saved'), 'success');
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };

  const primaryDownload = (() => {
    const downloads = result?.downloads ?? {};
    if (desktopUpdate?.reason === 'portable' && downloads.windowsPortable) return downloads.windowsPortable;
    if (desktopUpdate?.reason === 'linux-package' && downloads.linuxDeb) return downloads.linuxDeb;
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    const platform = /Windows/i.test(ua) ? 'windows' : /Linux/i.test(ua) ? 'linux' : /Mac/i.test(ua) ? 'mac' : '';
    return (platform && downloads[platform]) || downloads.windows || downloads.linux || downloads.mac || Object.values(downloads)[0] || result?.releaseUrl || result?.repoUrl;
  })();

  return (
    <div className="settings-stack updates-settings">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.updates.title')}</h2>
            <p>{t('settings.updates.desc')}</p>
          </div>
          <div className="settings-head-actions">
            <span className="updates-current-version"><span>{L('Установлено', 'Installed')}</span><code>v{result?.currentVersion || '…'}</code></span>
          </div>
        </div>
        <div className="settings-section-body">
          <div className="updates-channel-grid" role="radiogroup" aria-label={L('Канал обновлений', 'Update channel')}>
            {CHANNELS.map((entry) => {
              const Icon = entry.icon;
              const selected = entry.id === channel;
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={installing}
                  key={entry.id}
                  className={`updates-channel ${selected ? 'is-active' : ''}`}
                  onClick={() => void selectChannel(entry.id)}
                >
                  <span className="updates-channel-icon"><Icon size={17} /></span>
                  <span className="updates-channel-main">
                    <span className="updates-channel-head">
                      <strong>{entry.title}</strong>
                      <em>{entry.branch}</em>
                      <span className={`updates-channel-tag ${entry.id === 'latest' ? 'is-preview' : 'is-stable'}`}>{entry.tag[locale === 'en' ? 'en' : 'ru']}</span>
                    </span>
                    <span className="updates-channel-desc">{entry.desc[locale === 'en' ? 'en' : 'ru']}</span>
                  </span>
                  <span className="updates-channel-radio" aria-hidden="true">{selected && <CheckCircle2 size={16} />}</span>
                </button>
              );
            })}
          </div>

          <div className="updates-actions-row">
            <div className="updates-source-line">
              <GitBranch size={14} />
              <span>{L('Источник:', 'Source:')}</span>
              <code>github.com/{result?.repo || 'skaletun/CodesSkal'}</code>
              <span className="updates-source-branch">@{active.branch}</span>
            </div>
            <button type="button" className="btn btn-primary updates-check-btn" onClick={() => void checkUpdates(channel, false)} disabled={updateStatus.loading || installing}>
              {updateStatus.loading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
              {updateStatus.loading ? L('Проверяем…', 'Checking…') : L('Проверить обновления', 'Check for updates')}
            </button>
          </div>
          <p className="updates-hint">
            <Globe2 size={13} />
            <span>{L('Проверка читает UPDATE.json из выбранной ветки GitHub. Global — стабильные релизы; Latest — свежие изменения, которые ещё могут содержать ошибки.', 'The check reads UPDATE.json from the selected GitHub branch. Global is stable releases; Latest is fresh code that may still contain bugs.')}</span>
          </p>
        </div>
      </section>

      <section className="settings-section updates-result-section">
        <div className="settings-section-head">
          <div>
            <h2>{L('Результат проверки', 'Check result')}</h2>
            <p>{L('Канал', 'Channel')} <strong>{active.title}</strong> · {L('ветка', 'branch')} <code>{active.branch}</code></p>
          </div>
          {result?.checkedAt && <span className="updates-checked-at"><Clock3 size={13} /> {formatDate(result.checkedAt, locale)}</span>}
        </div>
        <div className="settings-section-body">
          {updateStatus.loading && !result ? (
            <div className="updates-state is-loading"><Loader2 size={19} className="spin" /><div><strong>{L('Проверяем ветку', 'Checking branch')} {active.branch}…</strong><span>{L('Запрашиваем манифест обновлений на GitHub.', 'Requesting the update manifest from GitHub.')}</span></div></div>
          ) : updateStatus.error && !result?.ok ? (
            <div className="updates-state is-error" role="alert">
              <span className="updates-state-icon"><TriangleAlert size={20} /></span>
              <div>
                <strong>{L('Не удалось проверить обновления', 'Could not check for updates')}</strong>
                <span>{updateStatus.error}</span>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void checkUpdates(channel, true)}><RotateCw size={13} /> {L('Повторить', 'Retry')}</button>
              </div>
            </div>
          ) : result?.ok && result.available ? (
            <div className="updates-available">
              <div className="updates-available-head">
                <span className="updates-available-icon"><Download size={20} /></span>
                <div>
                  <span className="updates-available-kicker">{L('Доступно обновление', 'Update available')} · {result.label}</span>
                  <h3>CodesSkal <span>v{result.version}</span></h3>
                  <p>{L('Установлено', 'Installed')} v{result.currentVersion} → {L('доступно', 'available')} v{result.version} ({result.branch})</p>
                </div>
                <span className="updates-channel-tag is-preview">{result.label}</span>
              </div>
              {result.notes.length > 0 && (
                <div className="updates-notes">
                  <span className="updates-notes-title">{L('Что нового', "What's new")}</span>
                  <ul>{result.notes.map((note, index) => <li key={index}>{note}</li>)}</ul>
                </div>
              )}
              {nativeError && <p className="updates-native-error" role="alert">{nativeError}</p>}
              {native && installing && (
                <div className="updates-native-progress" role="status" aria-live="polite">
                  <span>{native.phase === 'checking' ? L('Проверяем файлы обновления…', 'Checking update files…')
                    : native.phase === 'downloading' ? L('Скачиваем изменившиеся блоки…', 'Downloading changed blocks…')
                      : native.phase === 'ready' ? L('Обновление готово. Перезапустимся после завершения запросов.', 'Update ready. The app will restart after active requests finish.')
                        : L('Устанавливаем обновление и перезапускаем CodesSkal…', 'Installing the update and restarting CodesSkal…')}</span>
                  {native.phase === 'downloading' && (
                    <progress aria-label={L('Загрузка обновления', 'Update download')} max={100}
                      value={typeof native.percent === 'number' ? Math.min(100, Math.max(0, native.percent)) : undefined} />
                  )}
                </div>
              )}
              <div className="updates-available-foot">
                <div className="updates-meta">
                  {result.publishedAt && <span><Clock3 size={13} /> {formatDate(result.publishedAt, locale)}</span>}
                  {result.commit && <span><GitBranch size={13} /> <code>{result.commit.slice(0, 10)}</code></span>}
                </div>
                <div className="updates-download-actions">
                  {nativeAvailable && (
                    <button className="btn btn-primary" type="button" disabled={installing} onClick={() => void startUpdate()}>
                      {installing ? <Loader2 className="spin" size={15} /> : <Download size={15} />}
                      {nativeError ? L('Повторить обновление', 'Retry update') : L('Обновить и перезапустить', 'Update and restart')}
                    </button>
                  )}
                  {(!nativeAvailable || nativeError) && (
                    <a className={nativeAvailable ? 'btn btn-secondary' : 'btn btn-primary'} href={primaryDownload || result.htmlUrl} target="_blank" rel="noreferrer noopener"><Download size={15} /> {L('Скачать вручную', 'Download manually')} v{result.version}</a>
                  )}
                  <a className="btn btn-secondary" href={result.htmlUrl} target="_blank" rel="noreferrer noopener"><GitBranch size={15} /> {L('Ветка', 'Branch')} {result.branch} <ArrowUpRight size={13} /></a>
                </div>
              </div>
            </div>
          ) : result?.ok ? (
            <div className="updates-uptodate">
              <span className="updates-uptodate-icon"><CheckCircle2 size={22} /></span>
              <div>
                <h3>{L('Установлена последняя версия', 'You are up to date')}</h3>
                <p>{L('В канале', 'In channel')} <strong>{result.label}</strong> ({result.branch}) {L('сейчас новее ничего нет:', 'there is nothing newer right now:')} v{result.currentVersion}.</p>
                {result.publishedAt && <span className="updates-checked-at"><Clock3 size={13} /> {L('Опубликовано', 'Published')} {formatDate(result.publishedAt, locale)} · v{result.version}</span>}
              </div>
              <a className="btn btn-secondary btn-sm" href={result.htmlUrl} target="_blank" rel="noreferrer noopener"><GitBranch size={14} /> {result.branch} <ArrowUpRight size={13} /></a>
            </div>
          ) : (
            <div className="updates-state"><RefreshCw size={18} /><div><strong>{L('Проверка ещё не выполнялась', 'Not checked yet')}</strong><span>{L('Нажмите «Проверить обновления».', 'Click “Check for updates”.')}</span></div></div>
          )}
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{L('Поведение', 'Behaviour')}</h2>
            <p>{L('Автоматически проверять выбранный канал при запуске приложения. Проверка ничего не устанавливает без вашего действия.', 'Automatically check the selected channel when the app starts. Checking never installs anything without your action.')}</p>
          </div>
        </div>
        <div className="settings-section-body">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">{L('Проверять обновления при запуске', 'Check for updates on startup')}</div>
              <div className="setting-row-desc">{L('Тихая фоновая проверка канала', 'Silent background check of channel')} <strong>{active.title}</strong>. {L('Если доступно обновление, в сайдбаре появится метка.', 'If an update is available, a badge appears in the sidebar.')}</div>
            </div>
            <button type="button" role="switch" aria-checked={autoCheck} aria-label={L('Проверять обновления при запуске', 'Check for updates on startup')} className={`toggle ${autoCheck ? 'is-on' : ''}`} onClick={() => void toggleAutoCheck(!autoCheck)}><span className="toggle-knob" /></button>
          </div>
          <p className="updates-hint">
            <GitBranch size={13} />
            <span>{L('Обновления публикуются в ветках GitHub: global — стабильный канал Global, dev-latest — канал Latest. Скачанный установщик запускается вручную.', 'Updates are published to GitHub branches: global for Global, dev-latest for Latest. The downloaded installer is launched manually.')}</span>
          </p>
        </div>
      </section>
    </div>
  );
}
