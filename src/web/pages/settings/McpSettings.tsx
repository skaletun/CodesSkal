import { useEffect, useState } from 'react';
import { Check, ChevronDown, Loader2, Plus, RefreshCw, Save, Server, Trash2, TriangleAlert, X } from 'lucide-react';
import type { McpServerConfig } from '../../../core/types';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../lib/i18n';
import { postJson, putJson, type Capabilities, type ConfigResponse } from '../../lib/api';

interface McpRow {
  key: string;
  id: string;
  command: string;
  argsText: string;
  envText: string;
  enabled: boolean;
  description: string;
}

let rowCounter = 0;
const nextKey = () => `mcp_row_${++rowCounter}`;

function rowsFromConfig(servers: Record<string, McpServerConfig> | undefined): McpRow[] {
  return Object.entries(servers ?? {}).map(([id, s]) => ({
    key: nextKey(),
    id,
    command: s.command,
    argsText: (s.args ?? []).join('\n'),
    envText: Object.entries(s.env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'),
    enabled: s.enabled !== false,
    description: s.description || '',
  }));
}

function rowsToConfig(rows: McpRow[]): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const row of rows) {
    const id = row.id.trim().replace(/[^\p{L}\p{N}_-]+/gu, '-').toLowerCase();
    if (!id || !row.command.trim()) continue;
    const args = row.argsText.split(/\r?\n/).map((a) => a.trim()).filter(Boolean).map((a) => a.replace(/^"(.*)"$/, '$1'));
    const env: Record<string, string> = {};
    for (const line of row.envText.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    out[id] = { command: row.command.trim(), args, env, enabled: row.enabled, ...(row.description.trim() ? { description: row.description.trim() } : {}) };
  }
  return out;
}

export function McpSettings() {
  const { t, locale } = useI18n();
  const config = useAppStore((s) => s.config);
  const context = useAppStore((s) => s.context);
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const applyConfig = useAppStore((s) => s.applyConfig);
  const refreshConfig = useAppStore((s) => s.refreshConfig);
  const loadContext = useAppStore((s) => s.loadContext);
  const toast = useAppStore((s) => s.toast);
  const cwd = session?.cwd || workspaces?.current || '';
  const isWin = typeof navigator !== 'undefined' && /Win/i.test(`${navigator.platform || ''} ${navigator.userAgent || ''}`);
  const [rows, setRows] = useState<McpRow[]>(() => rowsFromConfig(config?.mcpServers));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<Array<{ id: string; ok: boolean; tools?: Array<{ name: string; description?: string }>; error?: string }> | null>(null);

  useEffect(() => {
    if (config && !dirty) setRows(rowsFromConfig(config.mcpServers));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config?.mcpServers]);

  const updateRow = (key: string, patch: Partial<McpRow>) => {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
    setDirty(true);
    setResults(null);
  };
  const addRow = (preset?: Partial<McpRow>) => {
    setRows((prev) => [...prev, {
      key: nextKey(),
      id: preset?.id || `server-${prev.length + 1}`,
      command: preset?.command || '',
      argsText: preset?.argsText || '',
      envText: '',
      enabled: true,
      description: preset?.description || '',
    }]);
    setDirty(true);
  };
  const quickFilesystem = () => addRow({
    id: 'filesystem',
    command: isWin ? 'npx.cmd' : 'npx',
    argsText: `-y\n@modelcontextprotocol/server-filesystem\n${cwd}`,
    description: locale === 'en' ? 'Reference filesystem MCP server (requires Node.js / npx)' : 'Эталонный файловый MCP-сервер (нужен Node.js / npx)',
  });
  const quickFetch = () => addRow({
    id: 'fetch',
    command: isWin ? 'uvx.exe' : 'uvx',
    argsText: 'mcp-server-fetch',
    description: locale === 'en' ? 'Reference web-fetch MCP server (requires uv)' : 'Эталонный веб-MCP-сервер (нужен uv)',
  });

  const save = async () => {
    setSaving(true);
    try {
      const servers = rowsToConfig(rows);
      const res = await putJson<ConfigResponse>('/api/config', { mcpServers: servers });
      applyConfig(res.config, res.capabilities);
      await refreshConfig();
      await loadContext(cwd);
      setDirty(false);
      toast(t('settings.mcp.saved'), 'success');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const inspect = async () => {
    setTesting(true);
    setResults(null);
    try {
      if (dirty) await save();
      const res = await postJson<{ results: Array<{ id: string; ok: boolean; tools?: Array<{ name: string; description?: string }>; error?: string }> }>('/api/mcp/inspect', { cwd });
      setResults(res.results);
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.mcp.title')}</h2>
            <p>{t('settings.mcp.desc')}</p>
          </div>
          <div className="settings-head-actions">
            <button type="button" className="btn btn-secondary btn-sm" disabled={testing || !rows.length} onClick={() => void inspect()}>
              {testing ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} {testing ? t('settings.mcp.testing') : t('settings.mcp.test')}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => addRow()}>
              <Plus size={14} /> {t('settings.mcp.add')}
            </button>
          </div>
        </div>
        <div className="settings-section-body">
          <div className="mcp-quick-add">
            <span className="field-label">{t('settings.mcp.quickAdd')}:</span>
            <button type="button" className="rule-chip rule-chip-btn" onClick={quickFilesystem}><Plus size={12} /> {t('settings.mcp.quickFilesystem')}</button>
            <button type="button" className="rule-chip rule-chip-btn" onClick={quickFetch}><Plus size={12} /> {t('settings.mcp.quickFetch')}</button>
          </div>

          {rows.length === 0 ? (
            <div className="settings-empty mcp-empty"><Server size={20} /><span>{t('settings.mcp.empty')}</span></div>
          ) : (
            <div className="mcp-rows">
              {rows.map((row) => {
                const result = results?.find((r) => r.id === row.id);
                return (
                  <div className={`mcp-row ${!row.enabled ? 'is-disabled' : ''}`} key={row.key}>
                    <div className="mcp-row-head">
                      <span className="mcp-row-icon"><Server size={16} /></span>
                      <div className="mcp-row-id">
                        <input className="input input-mono input-sm" value={row.id} onChange={(e) => updateRow(row.key, { id: e.target.value })} placeholder={t('settings.mcp.namePlaceholder')} aria-label={t('settings.mcp.name')} spellCheck={false} />
                      </div>
                      <input className="input input-mono input-sm mcp-row-desc" value={row.description} onChange={(e) => updateRow(row.key, { description: e.target.value })} placeholder={locale === 'en' ? 'Description (optional)' : 'Описание (необязательно)'} aria-label={t('settings.mcp.name')} />
                      <label className="mcp-enable-check">
                        <input type="checkbox" checked={row.enabled} onChange={(e) => updateRow(row.key, { enabled: e.target.checked })} />
                        <span>{row.enabled ? t('settings.mcp.enabled') : (locale === 'en' ? 'Disabled' : 'Выключен')}</span>
                      </label>
                      <button type="button" className="icon-btn icon-btn-sm" onClick={() => { setRows((prev) => prev.filter((r) => r.key !== row.key)); setDirty(true); setResults(null); }} aria-label={t('settings.mcp.remove')} title={t('settings.mcp.remove')}>
                        <Trash2 size={15} />
                      </button>
                    </div>
                    <div className="mcp-row-grid">
                      <div className="form-field">
                        <label className="field-label">{t('settings.mcp.command')}</label>
                        <input className="input input-mono input-sm" value={row.command} onChange={(e) => updateRow(row.key, { command: e.target.value })} placeholder={t('settings.mcp.commandPlaceholder')} spellCheck={false} />
                      </div>
                      <div className="form-field">
                        <label className="field-label">{t('settings.mcp.args')}</label>
                        <textarea className="input input-mono input-sm" rows={3} value={row.argsText} onChange={(e) => updateRow(row.key, { argsText: e.target.value })} placeholder={t('settings.mcp.argsPlaceholder').replace(/\\n/g, '\n')} spellCheck={false} />
                      </div>
                      <div className="form-field">
                        <label className="field-label">{t('settings.mcp.env')}</label>
                        <textarea className="input input-mono input-sm" rows={3} value={row.envText} onChange={(e) => updateRow(row.key, { envText: e.target.value })} placeholder={t('settings.mcp.envPlaceholder')} spellCheck={false} />
                      </div>
                    </div>
                    {result && (
                      <div className={`inline-result mcp-result ${result.ok ? 'is-ok' : 'is-fail'}`}>
                        {result.ok ? <Check size={15} /> : <TriangleAlert size={15} />}
                        <div>
                          <span>{result.ok ? t('settings.mcp.connected', { n: result.tools?.length ?? 0 }) : t('settings.mcp.failed', { error: result.error || 'unknown' })}</span>
                          {result.ok && !!result.tools?.length && (
                            <div className="mcp-tools-list">
                              {result.tools.slice(0, 12).map((tool) => <span className="rule-chip" key={tool.name} title={tool.description}>{tool.name}</span>)}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <p className="settings-note">{t('settings.mcp.globalNote')}</p>
          <p className="settings-note">{t('settings.mcp.argsHint')} {t('settings.mcp.globalHint')}</p>
          <div className="settings-inline-save">
            <span className={`settings-dirty-hint ${dirty ? 'is-dirty' : ''}`}>{dirty ? (locale === 'en' ? 'Unsaved changes' : 'Есть несохранённые изменения') : context?.mcpServers && Object.keys(context.mcpServers).length ? `${Object.keys(context.mcpServers).length} MCP` : t('common.saved')}</span>
            <button type="button" className="btn btn-primary" disabled={saving || !dirty} onClick={() => void save()}>
              {saving ? <Loader2 size={15} className="spin" /> : <Save size={15} />} {saving ? t('common.saving') : t('settings.mcp.save')}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
