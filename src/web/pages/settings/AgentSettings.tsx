import { useEffect, useState } from 'react';
import { BrainCircuit, Check, FileCode2, Plus, Save, Sparkles } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../lib/i18n';
import { postJson, putJson, type Capabilities } from '../../lib/api';
import type { ModeDefinition } from '../../../core/types';
import { DEFAULT_AGENT_OUTPUT_TOKENS, MAX_AGENT_OUTPUT_TOKENS } from '../../../core/settings-defaults';
import { Modal } from '../../components/Modal';
import { modeIcon } from '../../components/ModeControl';
import { SettingRow, Toggle } from './controls';

interface AgentForm {
  defaultMode: string;
  maxSteps: number;
  maxTokens: number;
  temperature: string;
  customInstructions: string;
  autoCompact: boolean;
  contextBudgetTokens: number;
  compactThresholdPercent: number;
}

function formFromConfig(config: import('../../../core/types').AppConfig): AgentForm {
  return {
    defaultMode: config.agent.defaultMode || 'agent',
    maxSteps: config.agent.maxSteps ?? 24,
    maxTokens: config.agent.maxTokens ?? DEFAULT_AGENT_OUTPUT_TOKENS,
    temperature: config.agent.temperature === null || config.agent.temperature === undefined ? '' : String(config.agent.temperature),
    customInstructions: config.agent.customInstructions || '',
    autoCompact: config.agent.autoCompact !== false,
    contextBudgetTokens: config.agent.contextBudgetTokens ?? 64000,
    compactThresholdPercent: Math.round((config.agent.compactThreshold ?? 0.72) * 100),
  };
}

export function AgentSettings() {
  const { t, locale, modeLabel, modeDescription } = useI18n();
  const config = useAppStore((s) => s.config);
  const context = useAppStore((s) => s.context);
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const applyConfig = useAppStore((s) => s.applyConfig);
  const refreshConfig = useAppStore((s) => s.refreshConfig);
  const loadContext = useAppStore((s) => s.loadContext);
  const toast = useAppStore((s) => s.toast);
  const cwd = session?.cwd || workspaces?.current || '';
  const [form, setForm] = useState<AgentForm>(() => (config ? formFromConfig(config) : {
    defaultMode: 'agent', maxSteps: 24, maxTokens: DEFAULT_AGENT_OUTPUT_TOKENS, temperature: '', customInstructions: '', autoCompact: true, contextBudgetTokens: 64000, compactThresholdPercent: 72,
  }));
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [modeOpen, setModeOpen] = useState(false);
  const [modeSaving, setModeSaving] = useState(false);
  const [modeError, setModeError] = useState('');
  const [newMode, setNewMode] = useState({ name: '', id: '', description: '', permission: 'ask', systemPrompt: '', tools: '' });

  useEffect(() => {
    if (!config || dirty) return;
    setForm(formFromConfig(config));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config]);

  if (!config) return null;
  const update = <K extends keyof AgentForm>(key: K, value: AgentForm[K]) => { setForm((prev) => ({ ...prev, [key]: value })); setDirty(true); };
  const modes = context?.modes ?? [];
  const customModes = modes.filter((m) => !m.builtin);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const temperature = form.temperature.trim() === '' ? null : Math.min(2, Math.max(0, Number(form.temperature)));
      const saved = await putJson<{ config: typeof config; capabilities: Capabilities }>('/api/config', {
        agent: {
          defaultMode: form.defaultMode,
          maxSteps: Math.min(64, Math.max(1, Math.trunc(Number(form.maxSteps) || 24))),
          maxTokens: Math.min(MAX_AGENT_OUTPUT_TOKENS, Math.max(256, Math.trunc(Number(form.maxTokens) || DEFAULT_AGENT_OUTPUT_TOKENS))),
          temperature: temperature === null || !Number.isFinite(temperature) ? null : temperature,
          customInstructions: form.customInstructions,
          autoCompact: form.autoCompact,
          contextBudgetTokens: Math.min(1_000_000, Math.max(800, Math.trunc(Number(form.contextBudgetTokens) || 64000))),
          compactThreshold: Math.min(0.95, Math.max(0.3, (Number(form.compactThresholdPercent) || 72) / 100)),
        },
      });
      applyConfig(saved.config, saved.capabilities);
      setDirty(false);
      toast(t('settings.agent.saved'), 'success');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const createMode = async () => {
    setModeError('');
    if (!newMode.name.trim() || !newMode.systemPrompt.trim()) {
      setModeError(locale === 'en' ? 'Name and system instruction are required.' : 'Укажите название и системную инструкцию.');
      return;
    }
    setModeSaving(true);
    try {
      const allowedTools = newMode.tools.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
      await postJson<{ mode: ModeDefinition; modes: ModeDefinition[] }>('/api/modes', {
        cwd,
        id: newMode.id.trim() || undefined,
        name: newMode.name.trim(),
        description: newMode.description.trim(),
        permission: newMode.permission,
        systemPrompt: newMode.systemPrompt.trim(),
        allowedTools,
      });
      await loadContext(cwd);
      await refreshConfig();
      setModeOpen(false);
      setNewMode({ name: '', id: '', description: '', permission: 'ask', systemPrompt: '', tools: '' });
      toast(t('settings.agent.modeCreated'), 'success');
    } catch (error) {
      setModeError((error as Error).message);
    } finally {
      setModeSaving(false);
    }
  };

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.agent.title')}</h2>
            <p>{t('settings.agent.defaultModeHint')}</p>
          </div>
        </div>
        <div className="settings-section-body">
          <SettingRow title={t('settings.agent.defaultMode')} desc={modeDescription(modes.find((m) => m.id === form.defaultMode) || modes[0])}>
            <select className="select" value={form.defaultMode} onChange={(e) => update('defaultMode', e.target.value)} aria-label={t('settings.agent.defaultMode')}>
              {modes.map((m) => <option key={m.id} value={m.id}>{modeLabel(m)}</option>)}
            </select>
          </SettingRow>
          <SettingRow title={t('settings.agent.maxSteps')} desc={t('settings.agent.maxStepsHint')}>
            <input type="number" className="input input-number" min={1} max={64} value={form.maxSteps} onChange={(e) => update('maxSteps', Number(e.target.value))} aria-label={t('settings.agent.maxSteps')} />
          </SettingRow>
          <SettingRow title={t('settings.agent.maxTokens')} desc={t('settings.agent.maxTokensHint')}>
            <input type="number" className="input input-number" min={256} max={MAX_AGENT_OUTPUT_TOKENS} step={256} value={form.maxTokens} onChange={(e) => update('maxTokens', Number(e.target.value))} aria-label={t('settings.agent.maxTokens')} />
          </SettingRow>
          <SettingRow title={t('settings.agent.temperature')} desc={t('settings.agent.temperatureHint')}>
            <input type="number" className="input input-number" min={0} max={2} step={0.1} placeholder="auto" value={form.temperature} onChange={(e) => update('temperature', e.target.value)} aria-label={t('settings.agent.temperature')} />
          </SettingRow>
          <SettingRow title={t('settings.agent.autoCompactTitle')} desc={t('settings.agent.autoCompactDesc')}>
            <div className="compact-toggle-wrap">
              <span className={`compact-toggle-label ${form.autoCompact ? 'is-on' : ''}`}>{form.autoCompact ? t('settings.agent.autoCompactOn') : t('settings.agent.autoCompactOff')}</span>
              <Toggle checked={form.autoCompact} onChange={(autoCompact) => update('autoCompact', autoCompact)} label={t('settings.agent.autoCompactTitle')} />
            </div>
          </SettingRow>
          <SettingRow title={t('settings.agent.contextBudget')} desc={t('settings.agent.contextBudgetHint')}>
            <input type="number" className="input input-number" min={800} max={1000000} step={1000} value={form.contextBudgetTokens} disabled={!form.autoCompact} onChange={(e) => update('contextBudgetTokens', Number(e.target.value))} aria-label={t('settings.agent.contextBudget')} />
          </SettingRow>
          <SettingRow title={t('settings.agent.compactThreshold')} desc={t('settings.agent.compactThresholdHint')}>
            <div className="threshold-control">
              <input type="range" className="range range-sm" min={30} max={95} step={1} value={form.compactThresholdPercent} disabled={!form.autoCompact} onChange={(e) => update('compactThresholdPercent', Number(e.target.value))} aria-label={t('settings.agent.compactThreshold')} />
              <span className="threshold-value">{form.compactThresholdPercent}%</span>
            </div>
          </SettingRow>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.agent.customInstructions')}</h2>
            <p>{t('settings.agent.customInstructionsHint')}</p>
          </div>
        </div>
        <div className="settings-section-body">
          <textarea
            className="input textarea-large"
            rows={5}
            value={form.customInstructions}
            onChange={(e) => update('customInstructions', e.target.value)}
            placeholder={locale === 'en' ? 'e.g. Reply concisely. Always run the relevant tests after edits. Explain trade-offs before large refactors.' : 'Например: отвечай кратко. После правок всегда запускай релевантные тесты. Перед крупным рефакторингом объясняй компромиссы.'}
            aria-label={t('settings.agent.customInstructions')}
          />
          <div className="settings-inline-save">
            <span className={`settings-dirty-hint ${dirty ? 'is-dirty' : ''}`}>{dirty ? (locale === 'en' ? 'Unsaved changes' : 'Есть несохранённые изменения') : t('common.saved')}</span>
            <button type="button" className="btn btn-primary" disabled={saving || !dirty} onClick={() => void save()}>
              <Save size={15} /> {saving ? t('common.saving') : t('settings.agent.save')}
            </button>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.agent.rulesTitle')}</h2>
            <p>{t('settings.agent.rulesHint')}</p>
          </div>
          <FileCode2 size={19} className="settings-section-ornament" />
        </div>
        <div className="settings-section-body">
          {context?.instructions.length ? (
            <div className="rules-list">{context.instructions.map((name) => <span className="rule-chip" key={name}><FileCode2 size={13} /> {name}</span>)}</div>
          ) : (
            <div className="settings-empty"><BrainCircuit size={18} /><span>{t('panel.noRules')}</span></div>
          )}
          <p className="settings-note">{locale === 'en' ? 'Tip: put shared conventions in AGENTS.md at the repository root and personal preferences in ~/.codeskal/CODESKAL.md. Connected plugins can add more instructions via INSTRUCTIONS.md.' : 'Совет: общие договорённости проекта храните в AGENTS.md в корне репозитория, личные предпочтения — в ~/.codeskal/CODESKAL.md. Подключённые плагины могут добавлять инструкции через INSTRUCTIONS.md.'}</p>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.agent.modesTitle')}</h2>
            <p>{t('settings.agent.modesHint')}</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setModeOpen(true); setModeError(''); }}>
            <Plus size={14} /> {t('settings.agent.newMode')}
          </button>
        </div>
        <div className="settings-section-body">
          <div className="modes-grid">
            {modes.map((mode) => {
              const Icon = modeIcon(mode.id, mode.icon);
              return (
                <div className={`mode-card ${mode.builtin ? '' : 'is-custom'}`} key={mode.id}>
                  <div className="mode-card-head">
                    <span className="mode-card-icon"><Icon size={16} /></span>
                    <span className="mode-card-name">{modeLabel(mode)}</span>
                    <code className="mode-card-id">{mode.id}</code>
                  </div>
                  <p>{modeDescription(mode)}</p>
                  <div className="mode-card-foot">
                    <span className={`perm-badge perm-${mode.permission}`}>{t(`mode.perm.${mode.permission}`)}</span>
                    {mode.allowedTools?.length ? <span className="mode-card-tools">{mode.allowedTools.length} {locale === 'en' ? 'tools' : 'инстр.'}</span> : null}
                    {!mode.builtin && <span className="mode-card-source">{mode.source === 'plugin' ? `plugin:${mode.pluginId || ''}` : mode.source || 'custom'}</span>}
                  </div>
                </div>
              );
            })}
          </div>
          {customModes.length === 0 && <p className="settings-note">{locale === 'en' ? 'Custom modes are stored as JSON files in .codeskal/modes and can be committed with the project.' : 'Свои режимы сохраняются JSON-файлами в .codeskal/modes — их можно закоммитить вместе с проектом.'}</p>}
        </div>
      </section>

      <Modal
        open={modeOpen}
        onClose={() => setModeOpen(false)}
        title={t('settings.agent.modalTitle')}
        subtitle={cwd ? `${cwd}\\.codeskal\\modes` : undefined}
        size="lg"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setModeOpen(false)}>{t('common.cancel')}</button>
            <button type="button" className="btn btn-primary" disabled={modeSaving} onClick={() => void createMode()}>
              {modeSaving ? <Sparkles size={15} className="spin" /> : <Check size={15} />} {t('settings.agent.modeCreate')}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <div className="form-field">
            <label className="field-label" htmlFor="mode-name">{t('settings.agent.modeName')}</label>
            <input id="mode-name" className="input" value={newMode.name} onChange={(e) => setNewMode((p) => ({ ...p, name: e.target.value }))} placeholder={t('settings.agent.modeNamePlaceholder')} autoFocus />
          </div>
          <div className="form-field">
            <label className="field-label" htmlFor="mode-id">{t('settings.agent.modeId')}</label>
            <input id="mode-id" className="input input-mono" value={newMode.id} onChange={(e) => setNewMode((p) => ({ ...p, id: e.target.value }))} placeholder={t('settings.agent.modeIdPlaceholder')} spellCheck={false} />
          </div>
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="mode-desc">{t('settings.agent.modeDesc')}</label>
          <input id="mode-desc" className="input" value={newMode.description} onChange={(e) => setNewMode((p) => ({ ...p, description: e.target.value }))} placeholder={t('settings.agent.modeDescPlaceholder')} />
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="mode-perm">{t('settings.agent.modePermission')}</label>
          <select id="mode-perm" className="select select-full" value={newMode.permission} onChange={(e) => setNewMode((p) => ({ ...p, permission: e.target.value }))}>
            <option value="ask">{t('settings.agent.permAsk')}</option>
            <option value="full-auto">{t('settings.agent.permAuto')}</option>
            <option value="readonly">{t('settings.agent.permReadonly')}</option>
          </select>
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="mode-prompt">{t('settings.agent.modePrompt')}</label>
          <textarea id="mode-prompt" className="input textarea-large" rows={5} value={newMode.systemPrompt} onChange={(e) => setNewMode((p) => ({ ...p, systemPrompt: e.target.value }))} placeholder={t('settings.agent.modePromptPlaceholder')} />
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="mode-tools">{t('settings.agent.modeTools')}</label>
          <input id="mode-tools" className="input input-mono" value={newMode.tools} onChange={(e) => setNewMode((p) => ({ ...p, tools: e.target.value }))} placeholder="read_file, grep, run_command" spellCheck={false} />
        </div>
        {modeError && <div className="form-error" role="alert">{modeError}</div>}
      </Modal>
    </div>
  );
}
