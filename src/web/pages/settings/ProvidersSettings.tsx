import { useEffect, useState } from 'react';
import { Check, CheckCircle2, Eye, EyeOff, Loader2, Plus, RefreshCw, Save, ShieldCheck, Star, Trash2, TriangleAlert } from 'lucide-react';
import type { ProviderProfile, ReasoningEffort } from '../../../core/types';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../lib/i18n';
import { deleteJson, postJson, putJson, type ConfigResponse } from '../../lib/api';

interface FormState {
  name: string;
  id: string;
  kind: 'openai-compatible' | 'anthropic';
  baseUrl: string;
  apiKey: string;
  model: string;
  modelsText: string;
  visionModel: string;
  audioModel: string;
  reasoningEffort: ReasoningEffort;
  fastServiceTier: '' | 'priority' | 'fast';
  notes: string;
}

interface DiscoveredModelInfo {
  id: string;
  name?: string;
  ownedBy?: string;
  contextLength?: number;
  capabilities: { chat: boolean; vision: boolean; audio: boolean; tools: boolean; reasoning: boolean };
  capabilitySource?: string;
}

interface DiscoverModelsResponse {
  source: string;
  endpoint: string;
  ids: string[];
  textModels: string[];
  visionModels: string[];
  audioModels: string[];
  reasoningModels: string[];
  models: DiscoveredModelInfo[];
  recommended: { model: string; visionModel?: string; audioModel?: string };
  warnings: string[];
}

function emptyForm(kind: 'openai-compatible' | 'anthropic' = 'openai-compatible'): FormState {
  return { name: '', id: '', kind, baseUrl: '', apiKey: '', model: '', modelsText: '', visionModel: '', audioModel: '', reasoningEffort: '', fastServiceTier: '', notes: '' };
}

function formFromProfile(p: ProviderProfile): FormState {
  return {
    name: p.name,
    id: p.id,
    kind: p.kind,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    model: p.model,
    modelsText: p.models.join(', '),
    visionModel: p.visionModel || '',
    audioModel: p.audioModel || '',
    reasoningEffort: p.reasoningEffort || '',
    fastServiceTier: p.fastServiceTier || '',
    notes: p.notes || '',
  };
}

export function ProvidersSettings() {
  const { t, locale } = useI18n();
  const config = useAppStore((s) => s.config);
  const capabilities = useAppStore((s) => s.capabilities);
  const applyConfig = useAppStore((s) => s.applyConfig);
  const refreshConfig = useAppStore((s) => s.refreshConfig);
  const toast = useAppStore((s) => s.toast);
  const [selectedId, setSelectedId] = useState<string>(config?.provider || 'deepseek');
  const [form, setForm] = useState<FormState>(() => {
    const p = config?.profiles[selectedId] || config?.profiles[config?.provider || ''];
    return p ? formFromProfile(p) : emptyForm();
  });
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [activating, setActivating] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  const [discovering, setDiscovering] = useState(false);
  const [discovery, setDiscovery] = useState<DiscoverModelsResponse | null>(null);
  const [discoveryError, setDiscoveryError] = useState('');

  const isNew = selectedId === '__new__';
  const profile = isNew ? undefined : config?.profiles[selectedId];
  const states = capabilities?.profiles ?? [];
  const state = states.find((s) => s.id === selectedId);
  const active = config?.provider === selectedId;

  const selectProfile = (id: string) => {
    setSelectedId(id);
    setShowKey(false);
    setError('');
    setConfirmDelete(false);
    setDiscovery(null);
    setDiscoveryError('');
    if (id === '__new__') setForm(emptyForm());
    else {
      const p = config?.profiles[id];
      if (p) setForm(formFromProfile(p));
    }
  };

  // If the store config changes (active provider switched elsewhere, profile saved), keep local selection valid.
  useEffect(() => {
    if (!config) return;
    if (selectedId !== '__new__' && !config.profiles[selectedId]) {
      const fallback = config.provider;
      setSelectedId(fallback);
      if (config.profiles[fallback]) setForm(formFromProfile(config.profiles[fallback]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config?.provider, config?.profiles]);

  if (!config) return null;

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setError('');
    // Results of a previous probe are stale as soon as connection settings change.
    if (key === 'baseUrl' || key === 'kind' || key === 'apiKey') {
      setDiscovery(null);
      setDiscoveryError('');
    }
  };

  const discoverModels = async () => {
    if (discovering) return;
    setDiscoveryError('');
    setError('');
    const baseUrl = form.baseUrl.trim();
    if (!baseUrl) {
      setDiscoveryError(t('settings.providers.discoverNeedUrl'));
      return;
    }
    setDiscovering(true);
    try {
      const res = await postJson<DiscoverModelsResponse>('/api/providers/discover-models', {
        kind: form.kind,
        baseUrl,
        apiKey: form.apiKey,
        profileId: isNew ? undefined : selectedId,
        name: form.name.trim() || undefined,
        currentModel: form.model.trim() || undefined,
        currentVisionModel: form.visionModel.trim() || undefined,
        currentAudioModel: form.audioModel.trim() || undefined,
      });
      setDiscovery(res);
      setForm((prev) => ({
        ...prev,
        modelsText: res.ids.join(', '),
        model: res.recommended.model || prev.model,
        // The server keeps a valid current vision/audio choice, otherwise fills the best detected candidate (or clears a stale one).
        visionModel: res.recommended.visionModel || '',
        audioModel: res.recommended.audioModel || '',
      }));
      toast(t('settings.providers.discovered', { n: res.ids.length }), 'success');
    } catch (err) {
      const message = (err as Error).message;
      setDiscoveryError(message);
      toast(message, 'error');
    } finally {
      setDiscovering(false);
    }
  };

  const save = async () => {
    if (saving) return;
    setError('');
    const models = form.modelsText.split(/[\n,]+/).map((m) => m.trim()).filter(Boolean);
    const payload = {
      ...(isNew ? { id: form.id.trim() || undefined } : {}),
      name: form.name.trim(),
      kind: form.kind,
      baseUrl: form.baseUrl.trim(),
      apiKey: form.apiKey,
      model: form.model.trim(),
      models,
      visionModel: form.visionModel.trim(),
      audioModel: form.audioModel.trim(),
      reasoningEffort: form.reasoningEffort,
      fastServiceTier: form.kind === 'openai-compatible' ? form.fastServiceTier : '',
      notes: form.notes,
    };
    if (!payload.name) { setError(locale === 'en' ? 'Enter a provider name.' : 'Укажите название провайдера.'); return; }
    if (!payload.baseUrl) { setError(locale === 'en' ? 'Base URL is required.' : 'Укажите Base URL.'); return; }
    if (!payload.model) { setError(locale === 'en' ? 'Default model is required.' : 'Укажите модель по умолчанию.'); return; }
    setSaving(true);
    try {
      if (isNew) {
        const res = await postJson<{ profile: ProviderProfile; config: typeof config }>( '/api/profiles', payload);
        applyConfig(res.config);
        await refreshConfig();
        setSelectedId(res.profile.id);
        setForm(formFromProfile(res.profile));
        setError('');
        toast(t('settings.providers.saved'), 'success');
      } else {
        const res = await putJson<{ profile: ProviderProfile; config: typeof config }>(`/api/profiles/${encodeURIComponent(selectedId)}`, payload);
        applyConfig(res.config);
        await refreshConfig();
        setForm(formFromProfile(res.profile));
        setError('');
        toast(t('settings.providers.saved'), 'success');
      }
      setConfirmDelete(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const activate = async () => {
    if (isNew || activating) return;
    setActivating(true);
    try {
      const res = await postJson<ConfigResponse>(`/api/profiles/${encodeURIComponent(selectedId)}/activate`, {});
      applyConfig(res.config);
      await refreshConfig();
      toast(t('settings.providers.activeSaved'), 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setActivating(false);
    }
  };

  const remove = async () => {
    if (isNew || !profile || profile.builtin) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setDeleting(true);
    try {
      const res = await deleteJson<{ config: typeof config }>(`/api/profiles/${encodeURIComponent(selectedId)}`);
      applyConfig(res.config);
      await refreshConfig();
      const fallbackId = res.config.provider;
      setSelectedId(fallbackId);
      const fallback = res.config.profiles[fallbackId];
      if (fallback) setForm(formFromProfile(fallback));
      setConfirmDelete(false);
      toast(t('settings.providers.saved'), 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setDeleting(false);
    }
  };

  const readyLabel = state?.ready ? t('settings.providers.ready') : state?.reason || '';
  const parsedModelIds = form.modelsText.split(/[\n,]+/).map((m) => m.trim()).filter(Boolean);
  const availableModelIds = discovery?.ids?.length ? discovery.ids : parsedModelIds;
  const rankedModelIds = discovery?.ids?.length ? (discovery.textModels.length ? discovery.textModels : discovery.ids) : parsedModelIds;
  const suggestionModelIds = rankedModelIds.slice(0, 12);
  const extraModelCount = Math.max(0, rankedModelIds.length - suggestionModelIds.length);
  const discoveredInfo = new Map((discovery?.models ?? []).map((m) => [m.id, m]));

  return (
    <div className="providers-layout">
      <aside className="provider-list" aria-label={t('settings.providers.title')}>
        {Object.values(config.profiles).map((p) => {
          const st = states.find((s) => s.id === p.id);
          const isActive = config.provider === p.id;
          return (
            <button
              type="button"
              key={p.id}
              className={`provider-list-item ${selectedId === p.id ? 'is-selected' : ''} ${isActive ? 'is-active' : ''}`}
              onClick={() => selectProfile(p.id)}
            >
              <span className={`provider-list-dot ${st?.ready === false ? 'is-off' : 'is-on'}`} />
              <span className="provider-list-text">
                <span className="provider-list-name">{p.name}{isActive && <em>{t('settings.providers.active')}</em>}</span>
                <span className="provider-list-model">{p.model}</span>
              </span>
              {p.builtin ? <span className="provider-kind-tag">{p.kind === 'anthropic' ? 'Anthropic' : 'OpenAI API'}</span> : <span className="provider-kind-tag">{t('settings.providers.custom')}</span>}
            </button>
          );
        })}
        <button type="button" className={`provider-add-btn ${isNew ? 'is-selected' : ''}`} onClick={() => selectProfile('__new__')}>
          <Plus size={15} /> {t('settings.providers.add')}
        </button>
        <p className="provider-side-note">{t('settings.providers.proxyNote')}</p>
      </aside>

      <div className="provider-editor">
        <div className="provider-editor-head">
          <div>
            <div className="provider-editor-kicker">{isNew ? t('settings.providers.addTitle') : t('settings.providers.editTitle')}</div>
            <h2>{isNew ? t('settings.providers.add') : profile?.name || form.name}</h2>
          </div>
          {!isNew && (
            <div className="provider-editor-badges">
              <span className={`status-badge ${state?.ready ? 'is-ok' : 'is-warn'}`}>{state?.ready ? <CheckCircle2 size={13} /> : <TriangleAlert size={13} />}{readyLabel}</span>
              {active ? (
                <span className="status-badge is-active"><Star size={13} />{t('settings.providers.active')}</span>
              ) : (
                <button type="button" className="btn btn-secondary btn-sm" disabled={activating} onClick={() => void activate()}>
                  <Star size={14} /> {t('settings.providers.activate')}
                </button>
              )}
            </div>
          )}
        </div>

        {isNew && (
          <div className="form-grid">
            <div className="form-field">
              <label className="field-label" htmlFor="new-profile-name">{t('settings.providers.name')}</label>
              <input id="new-profile-name" className="input" value={form.name} onChange={(e) => update('name', e.target.value)} placeholder="My Gateway" autoFocus />
            </div>
            <div className="form-field">
              <label className="field-label" htmlFor="new-profile-id">{t('settings.providers.id')} <span className="field-optional">{t('common.optional')}</span></label>
              <input id="new-profile-id" className="input input-mono" value={form.id} onChange={(e) => update('id', e.target.value)} placeholder="my-gateway" spellCheck={false} />
              <span className="field-help">{t('settings.providers.idHint')}</span>
            </div>
          </div>
        )}

        <div className="form-grid">
          {!isNew && (
            <div className="form-field">
              <label className="field-label" htmlFor="profile-name">{t('settings.providers.name')}</label>
              <input id="profile-name" className="input" value={form.name} onChange={(e) => update('name', e.target.value)} />
            </div>
          )}
          <div className="form-field">
            <label className="field-label" htmlFor="profile-kind">{t('settings.providers.kind')}</label>
            <select id="profile-kind" className="select select-full" value={form.kind} onChange={(e) => update('kind', e.target.value as FormState['kind'])}>
              <option value="openai-compatible">{t('settings.providers.kindOpenai')}</option>
              <option value="anthropic">{t('settings.providers.kindAnthropic')}</option>
            </select>
          </div>
        </div>

        <div className="form-field">
          <label className="field-label" htmlFor="profile-baseurl">{t('settings.providers.baseUrl')}</label>
          <input
            id="profile-baseurl"
            className="input input-mono"
            value={form.baseUrl}
            onChange={(e) => update('baseUrl', e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && form.baseUrl.trim() && !discovering) { e.preventDefault(); void discoverModels(); } }}
            placeholder={form.kind === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.deepseek.com'}
            spellCheck={false}
            autoComplete="off"
          />
          <span className="field-help">{t('settings.providers.baseUrlHint')}</span>
        </div>

        {form.kind === 'openai-compatible' && (
          <div className="form-field">
            <label className="field-label" htmlFor="profile-fast-tier">{locale === 'en' ? 'Fast tier for custom gateways' : 'Быстрый тариф для сторонних шлюзов'}</label>
            <select id="profile-fast-tier" className="select select-full" value={form.fastServiceTier}
              onChange={(e) => update('fastServiceTier', e.target.value as FormState['fastServiceTier'])}>
              <option value="">{locale === 'en' ? 'Automatic' : 'Автоматически'}</option>
              <option value="priority">service_tier: priority</option>
              <option value="fast">service_tier: fast</option>
            </select>
            <span className="field-help">{locale === 'en' ? 'Choose a value if your gateway documents support for it.' : 'Укажите значение, если его поддержка описана в документации вашего шлюза.'}</span>
          </div>
        )}

        <div className="form-field">
          <label className="field-label" htmlFor="profile-apikey">{t('settings.providers.apiKey')}</label>
          <div className="input-with-action">
            <input
              id="profile-apikey"
              className="input input-mono"
              type={showKey ? 'text' : 'password'}
              value={form.apiKey}
              onChange={(e) => update('apiKey', e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && form.baseUrl.trim() && !discovering) { e.preventDefault(); void discoverModels(); } }}
              placeholder={t('settings.providers.keyPlaceholder')}
              spellCheck={false}
              autoComplete="off"
            />
            <button type="button" className="icon-btn input-action" onClick={() => setShowKey((v) => !v)} aria-label={showKey ? t('settings.providers.hideKey') : t('settings.providers.showKey')} title={showKey ? t('settings.providers.hideKey') : t('settings.providers.showKey')}>
              {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
          <span className="field-help">
            {isNew || !profile?.envKey ? t('settings.providers.apiKey') : `${t('settings.providers.apiKey')} · ${t('settings.providers.keyFromEnv', { env: profile.envKey })}`}
          </span>
        </div>

        <div className="form-section-rule" />
        <div className="form-section-title model-section-head">
          <span>{locale === 'en' ? 'Text model' : 'Текстовая модель'}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm discover-models-btn"
            disabled={discovering || !form.baseUrl.trim()}
            onClick={() => void discoverModels()}
            title={t('settings.providers.discoverHint')}
          >
            {discovering ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
            {discovering ? t('settings.providers.discovering') : t('settings.providers.discover')}
          </button>
        </div>
        <div className="field-help discover-models-help">{t('settings.providers.discoverHint')}</div>
        {discoveryError && (
          <div className="model-discovery-error" role="alert">
            <TriangleAlert size={15} />
            <span>{discoveryError}</span>
          </div>
        )}
        {discovery && (
          <div className="model-discovery-result" role="status">
            <div className="model-discovery-head">
              <CheckCircle2 size={15} />
              <strong>{t('settings.providers.discoveredTitle')}</strong>
              <span className="model-discovery-counts">{t('settings.providers.discoveredSummary', {
                total: discovery.ids.length,
                chat: discovery.textModels.length,
                vision: discovery.visionModels.length,
                audio: discovery.audioModels.length,
              })}</span>
            </div>
            {discovery.warnings.map((warning) => (
              <div className="model-discovery-warning" key={warning}><TriangleAlert size={13} /><span>{warning}</span></div>
            ))}
            <div className="model-discovery-foot">
              <span>{t('settings.providers.discoveredSavedHint')}</span>
              <code title={discovery.endpoint}>{discovery.endpoint}</code>
            </div>
          </div>
        )}
        <div className="form-grid">
          <div className="form-field">
            <label className="field-label" htmlFor="profile-model">{t('settings.providers.model')}</label>
            <input id="profile-model" className="input input-mono" list="profile-model-options" value={form.model} onChange={(e) => update('model', e.target.value)} placeholder="deepseek-chat" spellCheck={false} autoComplete="off" />
          </div>
          <div className="form-field">
            <label className="field-label" htmlFor="profile-reasoning">{t('settings.providers.reasoning')}</label>
            <select id="profile-reasoning" className="select select-full" value={form.reasoningEffort} onChange={(e) => update('reasoningEffort', e.target.value as ReasoningEffort)}>
              <option value="">{t('settings.providers.reasoningDefault')}</option>
              <option value="low">{t('settings.providers.reasoningLow')}</option>
              <option value="medium">{t('settings.providers.reasoningMedium')}</option>
              <option value="high">{t('settings.providers.reasoningHigh')}</option>
            </select>
          </div>
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="profile-models">{t('settings.providers.models')}</label>
          <textarea id="profile-models" className="input input-mono models-textarea" rows={2} value={form.modelsText} onChange={(e) => update('modelsText', e.target.value)} placeholder="deepseek-chat, deepseek-reasoner" spellCheck={false} />
          {suggestionModelIds.length > 0 && (
            <div className="model-suggestion-row" aria-label={t('settings.providers.models')}>
              {suggestionModelIds.map((m) => {
                const meta = discoveredInfo.get(m);
                const flags = [
                  meta?.capabilities.vision ? 'vision' : '',
                  meta?.capabilities.audio ? 'audio' : '',
                  meta?.capabilities.reasoning ? 'reasoning' : '',
                ].filter(Boolean);
                return (
                  <button
                    type="button"
                    key={m}
                    className={`model-chip model-chip-select ${m === form.model ? 'is-active' : ''}`}
                    onClick={() => update('model', m)}
                    title={`${t('settings.providers.useAsDefault')}${flags.length ? ` · ${flags.join(' · ')}` : ''}`}
                  >
                    {m}
                  </button>
                );
              })}
              {extraModelCount > 0 && <span className="model-suggestion-more">{t('settings.providers.modelsMore', { n: extraModelCount })}</span>}
            </div>
          )}
          <datalist id="profile-model-options">{availableModelIds.map((m) => <option key={m} value={m} />)}</datalist>
        </div>

        <div className="form-section-rule" />
        <div className="form-section-title">{locale === 'en' ? 'Multimodal add-ons' : 'Мультимодальные дополнения'}</div>
        <div className="form-grid">
          <div className="form-field">
            <label className="field-label" htmlFor="profile-vision">{t('settings.providers.visionModel')} <span className="field-optional">{t('common.optional')}</span></label>
            <input id="profile-vision" className="input input-mono" list="profile-vision-options" value={form.visionModel} onChange={(e) => update('visionModel', e.target.value)} placeholder="gpt-4o / qwen2.5-vl / gemini-2.5-pro" spellCheck={false} autoComplete="off" />
            <datalist id="profile-vision-options">{(discovery?.visionModels ?? []).map((m) => <option key={m} value={m} />)}</datalist>
            <span className="field-help">{t('settings.providers.visionHint')}</span>
          </div>
          <div className="form-field">
            <label className="field-label" htmlFor="profile-audio">{t('settings.providers.audioModel')} <span className="field-optional">{t('common.optional')}</span></label>
            <input id="profile-audio" className="input input-mono" list="profile-audio-options" value={form.audioModel} onChange={(e) => update('audioModel', e.target.value)} placeholder="gpt-4o-audio-preview" spellCheck={false} autoComplete="off" />
            <datalist id="profile-audio-options">{(discovery?.audioModels ?? []).map((m) => <option key={m} value={m} />)}</datalist>
            <span className="field-help">{t('settings.providers.audioHint')}</span>
          </div>
        </div>

        {!isNew && profile?.notes && (
          <div className="provider-note"><ShieldCheck size={15} /><span>{profile.notes}</span></div>
        )}
        {error && <div className="form-error" role="alert"><TriangleAlert size={15} /><span>{error}</span></div>}

        <div className="provider-editor-foot">
          <div className="provider-editor-foot-left">
            {!isNew && profile && !profile.builtin && (
              confirmDelete ? (
                <span className="inline-confirm">
                  <button type="button" className="btn btn-danger btn-sm" disabled={deleting} onClick={() => void remove()}>
                    {deleting ? '…' : t('settings.providers.deleteConfirm', { name: profile.name })}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDelete(false)}>{t('common.cancel')}</button>
                </span>
              ) : (
                <button type="button" className="btn btn-ghost btn-sm btn-danger-text" onClick={() => setConfirmDelete(true)}>
                  <Trash2 size={14} /> {t('settings.providers.delete')}
                </button>
              )
            )}
          </div>
          <div className="provider-editor-foot-right">
            {!isNew && <span className="provider-saved-hint">{saving ? t('settings.providers.saving') : state?.ready ? <><Check size={13} /> {t('settings.providers.ready')}</> : state?.reason}</span>}
            <button type="button" className="btn btn-primary" disabled={saving || discovering} onClick={() => void save()}>
              <Save size={15} /> {saving ? t('settings.providers.saving') : t('settings.providers.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
