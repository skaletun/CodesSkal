import { useEffect, useState } from 'react';
import { BookOpenCheck, Check, Code2, Download, FileCode2, FolderInput, Import, Loader2, Package, Plug, Puzzle, RefreshCw, Terminal, Trash2, Webhook } from 'lucide-react';
import type { PluginManifest } from '../../../core/types';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../lib/i18n';
import { deleteJson, getJson, postJson } from '../../lib/api';

interface PluginsResponse {
  plugins: PluginManifest[];
  mcpServers: Record<string, unknown>;
  homeDir: string;
  globalPluginsDir: string;
  projectPluginsDir: string;
  examples: Array<{ id: string; name: string; description: string }>;
}

export function PluginsSettings() {
  const { t, locale, modeLabel } = useI18n();
  const context = useAppStore((s) => s.context);
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const loadContext = useAppStore((s) => s.loadContext);
  const refreshConfig = useAppStore((s) => s.refreshConfig);
  const toast = useAppStore((s) => s.toast);
  const cwd = session?.cwd || workspaces?.current || '';
  const [data, setData] = useState<PluginsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [installPath, setInstallPath] = useState('');
  const [busyId, setBusyId] = useState('');
  const [installingPath, setInstallingPath] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = async (silent = false) => {
    if (!cwd) return;
    if (!silent) setLoading(true);
    try {
      const res = await getJson<PluginsResponse>(`/api/plugins?cwd=${encodeURIComponent(cwd)}`);
      setData(res);
    } catch (error) {
      if (!silent) toast((error as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd]);

  const toggle = async (plugin: PluginManifest) => {
    setBusyId(plugin.id);
    try {
      await postJson(`/api/plugins/${encodeURIComponent(plugin.id)}/toggle`, { enabled: !plugin.enabled, cwd });
      await load(true);
      await loadContext(cwd);
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setBusyId('');
    }
  };

  const remove = async (plugin: PluginManifest) => {
    if (plugin.source !== 'global') return;
    if (!window.confirm(t('settings.plugins.removeConfirm', { name: plugin.name }))) return;
    setBusyId(plugin.id);
    try {
      await deleteJson(`/api/plugins/${encodeURIComponent(plugin.id)}`);
      await load(true);
      await loadContext(cwd);
      await refreshConfig();
      toast(t('settings.plugins.removed'), 'success');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setBusyId('');
    }
  };

  const installFromPath = async () => {
    if (!installPath.trim()) return;
    setInstallingPath(true);
    try {
      await postJson('/api/plugins/install', { path: installPath.trim() });
      setInstallPath('');
      await load(true);
      await loadContext(cwd);
      toast(t('settings.plugins.installSuccess'), 'success');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setInstallingPath(false);
    }
  };

  const installExample = async (id: string) => {
    setBusyId(`example:${id}`);
    try {
      await postJson('/api/plugins/install-example', { id });
      await load(true);
      await loadContext(cwd);
      await refreshConfig();
      toast(t('settings.plugins.installedExample'), 'success');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setBusyId('');
    }
  };

  const plugins = data?.plugins ?? context?.plugins ?? [];
  const installedExampleIds = new Set(plugins.map((p) => p.id));
  const customModes = (context?.modes ?? []).filter((m) => !m.builtin);

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.plugins.title')}</h2>
            <p>{t('settings.plugins.desc')}</p>
          </div>
          <button type="button" className="icon-btn" onClick={() => void load()} aria-label={t('common.refresh')} title={t('common.refresh')}>
            {loading ? <Loader2 size={16} className="spin" /> : <RefreshCw size={16} />}
          </button>
        </div>
        <div className="settings-section-body">
          <div className="plugins-locations">
            <span><FolderInput size={13} /> {t('settings.plugins.globalLocation', { path: data?.globalPluginsDir || '~/.codeskal/plugins' })}</span>
            <span><FolderInput size={13} /> {t('settings.plugins.projectLocation', { path: data?.projectPluginsDir || '.codeskal/plugins' })}</span>
          </div>

          {plugins.length === 0 ? (
            <div className="settings-empty"><Puzzle size={22} /><span>{t('settings.plugins.empty')}</span></div>
          ) : (
            <div className="plugin-cards">
              {plugins.map((plugin) => {
                const busy = busyId === plugin.id;
                const open = expanded === plugin.id;
                return (
                  <article className={`plugin-card ${plugin.enabled ? '' : 'is-disabled'}`} key={plugin.id}>
                    <div className="plugin-card-head">
                      <span className="plugin-card-icon"><Puzzle size={18} /></span>
                      <div className="plugin-card-title-wrap">
                        <div className="plugin-card-title">
                          <strong>{plugin.name}</strong>
                          <code>v{plugin.version}</code>
                          <span className={`plugin-source-badge source-${plugin.source}`}>{plugin.source === 'dsh' ? t('settings.plugins.sourceDsh') : plugin.source === 'global' ? t('settings.plugins.global') : t('settings.plugins.project')}</span>
                        </div>
                        <p>{plugin.description}</p>
                      </div>
                      <div className="plugin-card-actions">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={plugin.enabled}
                          aria-label={`${plugin.name}: ${plugin.enabled ? t('settings.plugins.enabled') : t('settings.plugins.disabled')}`}
                          title={plugin.enabled ? t('settings.plugins.enabled') : t('settings.plugins.disabled')}
                          className={`toggle ${plugin.enabled ? 'is-on' : ''}`}
                          disabled={busy}
                          onClick={() => void toggle(plugin)}
                        >
                          <span className="toggle-knob" />
                        </button>
                        {plugin.source === 'global' && plugin.format !== 'cordis' && (
                          <button type="button" className="icon-btn icon-btn-sm" onClick={() => void remove(plugin)} disabled={busy} aria-label={t('settings.plugins.remove')} title={t('settings.plugins.remove')}>
                            <Trash2 size={15} />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="plugin-card-meta">
                      <span><BookOpenCheck size={13} /> {plugin.skills} {t('settings.plugins.skills')}</span>
                      <span><Terminal size={13} /> {plugin.commands} {t('settings.plugins.commands')}</span>
                      <span><Puzzle size={13} /> {plugin.modes} {t('settings.plugins.modes')}</span>
                      {(plugin.format === 'cordis' || (plugin.tools?.length ?? 0) > 0) && <span><Plug size={13} /> {plugin.tools?.length ?? 0} {t('settings.plugins.tools')}</span>}
                      <span><Webhook size={13} /> {Object.values(plugin.hooks).flat().length} {t('settings.plugins.hooks')}</span>
                      {plugin.mcpServers.length > 0 && <span><Plug size={13} /> MCP: {plugin.mcpServers.join(', ')}</span>}
                    </div>
                    <div className="plugin-card-foot">
                      <code className="plugin-path" title={plugin.path}>{plugin.path}</code>
                      <button type="button" className="link-btn" onClick={() => setExpanded(open ? null : plugin.id)}>
                        {open ? (locale === 'en' ? 'Hide details' : 'Скрыть детали') : (locale === 'en' ? 'Details' : 'Подробнее')}
                      </button>
                    </div>
                    {open && (
                      <div className="plugin-details">
                        <dl>
                          <dt>ID</dt><dd><code>{plugin.id}</code></dd>
                          {plugin.author && <><dt>{locale === 'en' ? 'Author' : 'Автор'}</dt><dd>{plugin.author}</dd></>}
                          <dt>{locale === 'en' ? 'Manifest' : 'Манифест'}</dt><dd>{plugin.hasManifest ? <><Check size={13} /> plugin.json</> : (locale === 'en' ? 'auto-detected folder' : 'папка распознана автоматически')}</dd>
                          {plugin.format === 'cordis' && <><dt>{locale === 'en' ? 'Format' : 'Формат'}</dt><dd>{locale === 'en' ? 'Cordis / DSH bundle' : 'Cordis / DSH-бандл'} ({plugin.profile || 'dsh'})</dd></>}
                          {(plugin.format === 'cordis' || (plugin.tools?.length ?? 0) > 0) && <><dt>{locale === 'en' ? 'Tools' : 'Инструменты'}</dt><dd>{(plugin.tools?.length ?? 0) ? plugin.tools!.map((name) => <code key={name}>{name}</code>) : '—'}</dd></>}
                          {plugin.error && <><dt>{locale === 'en' ? 'Load note' : 'Загрузка'}</dt><dd>{plugin.error}</dd></>}
                          <dt>{locale === 'en' ? 'Hooks' : 'Хуки'}</dt>
                          <dd>{Object.keys(plugin.hooks).length ? Object.entries(plugin.hooks).map(([event, cmds]) => <div key={event}><code>{event}</code>: {cmds.map((c) => c.replace(/^__PLUGIN_DIR__=.*?;\s*/, '')).join(' · ')}</div>) : t('settings.plugins.hooksNone')}</dd>
                        </dl>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          <div className="plugin-install-grid">
            <div className="plugin-install-card">
              <div className="plugin-install-title"><Download size={15} /> {t('settings.plugins.installPath')}</div>
              <div className="plugin-install-row">
                <input className="input input-mono input-sm" value={installPath} onChange={(e) => setInstallPath(e.target.value)} placeholder={t('settings.plugins.installPlaceholder')} spellCheck={false} />
                <button type="button" className="btn btn-secondary btn-sm" disabled={installingPath || !installPath.trim()} onClick={() => void installFromPath()}>
                  {installingPath ? <Loader2 size={14} className="spin" /> : <Import size={14} />} {t('settings.plugins.install')}
                </button>
              </div>
              <p>{t('settings.plugins.installHint')}</p>
            </div>
            {(data?.examples ?? []).length > 0 && (
              <div className="plugin-install-card">
                <div className="plugin-install-title"><Package size={15} /> {t('settings.plugins.examples')}</div>
                {data!.examples.map((example) => {
                  const installed = installedExampleIds.has(example.id);
                  return (
                    <div className="plugin-example-row" key={example.id}>
                      <div><strong>{example.name}</strong><p>{example.description}</p></div>
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busyId === `example:${example.id}`} onClick={() => void installExample(example.id)}>
                        {busyId === `example:${example.id}` ? <Loader2 size={14} className="spin" /> : installed ? <RefreshCw size={14} /> : <Download size={14} />}
                        {installed ? t('settings.plugins.reinstallExample') : t('settings.plugins.installExample')}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.plugins.skillsTitle')} <span className="settings-count">{context?.skills.length ?? 0}</span></h2>
            <p>{t('settings.plugins.skillsDesc')}</p>
          </div>
          <BookOpenCheck size={19} className="settings-section-ornament" />
        </div>
        <div className="settings-section-body">
          {context?.skills.length ? (
            <div className="asset-list">
              {context.skills.map((skill) => (
                <div className="asset-row" key={`${skill.source}_${skill.name}`}>
                  <span className="asset-icon"><BookOpenCheck size={15} /></span>
                  <div className="asset-text"><strong>{skill.name}</strong><p>{skill.description}</p></div>
                    <span className="asset-source" title={skill.path}>{skill.origin || skill.source}</span>
                </div>
              ))}
            </div>
          ) : <div className="settings-empty"><BookOpenCheck size={19} /><span>{t('settings.plugins.noSkills')}</span></div>}
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.plugins.commandsTitle')} <span className="settings-count">{context?.commands.length ?? 0}</span></h2>
            <p>{t('settings.plugins.commandsDesc')}</p>
          </div>
          <Terminal size={19} className="settings-section-ornament" />
        </div>
        <div className="settings-section-body">
          {context?.commands.length ? (
            <div className="asset-list">
              {context.commands.map((cmd) => (
                <div className="asset-row" key={`${cmd.source}_${cmd.name}`}>
                  <span className="asset-icon"><Terminal size={15} /></span>
                  <div className="asset-text"><strong>/{cmd.name}{cmd.argumentHint ? ` ${cmd.argumentHint}` : ''}</strong><p>{cmd.description}</p></div>
                  <span className="asset-source">{cmd.source}</span>
                </div>
              ))}
            </div>
          ) : <div className="settings-empty"><Terminal size={19} /><span>{t('settings.plugins.noCommands')}</span></div>}
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.plugins.modesTitle')} <span className="settings-count">{customModes.length}</span></h2>
            <p>{t('settings.plugins.modesDesc')}</p>
          </div>
          <Code2 size={19} className="settings-section-ornament" />
        </div>
        <div className="settings-section-body">
          {customModes.length ? (
            <div className="asset-list">
              {customModes.map((mode) => (
                <div className="asset-row" key={`${mode.source}_${mode.id}`}>
                  <span className="asset-icon"><Code2 size={15} /></span>
                  <div className="asset-text"><strong>{modeLabel(mode)} <code>{mode.id}</code></strong><p>{mode.description}</p></div>
                  <span className="asset-source">{mode.source}{mode.pluginId ? `:${mode.pluginId}` : ''}</span>
                </div>
              ))}
            </div>
          ) : <div className="settings-empty"><Code2 size={19} /><span>{t('settings.plugins.noModes')}</span></div>}
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.plugins.hooksTitle')}</h2>
            <p>{t('settings.plugins.hooksDesc')}</p>
          </div>
          <FileCode2 size={19} className="settings-section-ornament" />
        </div>
        <div className="settings-section-body">
          <pre className="plugin-schema">{`plugin.json
{
  "id": "release-kit",
  "name": "Release Kit",
  "version": "1.0.0",
  "description": "…",
  "hooks": {
    "user.prompt": "node hooks/context.js"
  }
}

skills/<name>/SKILL.md      commands/<name>.md
modes/<name>.json           mcp.json  ·  hooks.json
INSTRUCTIONS.md`}</pre>
          <p className="settings-note">{locale === 'en'
            ? 'CodesSkal loads its own plugin.json plugins, Claude Code plugins, and Cordis/DSH bundles from ~/.dsh/profiles/* (tool-oriented bundles such as read-audio or MusiCa run through the built-in Cordis host). Skills are discovered automatically in ~/.agents/skills, ~/.claude/skills, ~/.codex/skills and ~/.codeskal/skills as well as their project counterparts. Hook commands run from the plugin folder; stdin receives the event JSON, stdout is added to the model context.'
            : 'CodesSkal загружает собственные плагины с plugin.json, плагины Claude Code и Cordis/DSH-бандлы из ~/.dsh/profiles/* (инструментальные бандлы вроде read-audio или MusiCa исполняются встроенным Cordis-хостом). Навыки автоматически находятся в ~/.agents/skills, ~/.claude/skills, ~/.codex/skills и ~/.codeskal/skills, а также в одноимённых папках проекта. Команды хуков запускаются из папки плагина, получают JSON события в stdin, а их stdout добавляется в контекст модели.'}</p>
        </div>
      </section>
    </div>
  );
}
