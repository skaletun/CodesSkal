import { Check, RotateCcw } from 'lucide-react';
import { useAppStore, DEFAULT_PREFS, type AccentName, type DensityName, type ThemeName } from '../../store/useAppStore';
import { useI18n } from '../../lib/i18n';
import { Segmented, SettingRow, Toggle } from './controls';

const THEMES: ThemeName[] = ['obsidian', 'paper', 'midnight'];
const ACCENTS: AccentName[] = ['lime', 'amber', 'coral', 'cobalt', 'mint', 'rose'];
const DENSITIES: DensityName[] = ['compact', 'cozy', 'spacious'];

const THEME_SWATCHES: Record<ThemeName, { bg: string; surface: string; text: string; muted: string }> = {
  obsidian: { bg: '#0c0d0e', surface: '#191b1d', text: '#f2f0e9', muted: '#868882' },
  paper: { bg: '#f4f1e9', surface: '#fbfaf6', text: '#1d1c18', muted: '#77766d' },
  midnight: { bg: '#080b11', surface: '#151c29', text: '#eef1f7', muted: '#7d8aa3' },
};

export function AppearanceSettings() {
  const { t } = useI18n();
  const prefs = useAppStore((s) => s.prefs);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const resetPrefs = useAppStore((s) => s.resetPrefs);
  const toast = useAppStore((s) => s.toast);

  const fontPercent = Math.round(prefs.fontScale * 100);

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.appearance.sectionsTitle')}</h2>
            <p>{t('settings.appearance.themeHint')}</p>
          </div>
        </div>
        <div className="settings-section-body">
          <div className="field-label">{t('settings.appearance.theme')}</div>
          <div className="theme-grid" role="radiogroup" aria-label={t('settings.appearance.theme')}>
            {THEMES.map((theme) => {
              const sw = THEME_SWATCHES[theme];
              const active = prefs.theme === theme;
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={active}
                  key={theme}
                  className={`theme-card ${active ? 'is-active' : ''}`}
                  onClick={() => updatePrefs({ theme })}
                >
                  <span className="theme-preview" style={{ background: sw.bg }} aria-hidden="true">
                    <span className="theme-preview-side" style={{ background: sw.surface }} />
                    <span className="theme-preview-main">
                      <i className="tp-line tp-line-accent" />
                      <i className="tp-line" style={{ background: sw.text, width: '62%' }} />
                      <i className="tp-line" style={{ background: sw.muted, width: '44%' }} />
                      <i className="tp-bubble" style={{ background: 'var(--accent)' }} />
                      <i className="tp-line" style={{ background: sw.muted, width: '52%', alignSelf: 'flex-end' }} />
                    </span>
                  </span>
                  <span className="theme-card-foot">
                    <span className="theme-card-name">{t(`settings.theme.${theme}`)}</span>
                    <span className="theme-card-desc">{t(`settings.theme.${theme}Desc`)}</span>
                  </span>
                  {active && <span className="theme-check"><Check size={12} /></span>}
                </button>
              );
            })}
          </div>

          <div className="setting-block">
            <div className="field-label">{t('settings.appearance.accent')}</div>
            <div className="accent-row" role="radiogroup" aria-label={t('settings.appearance.accent')}>
              {ACCENTS.map((accent) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={prefs.accent === accent}
                  key={accent}
                  className={`accent-chip accent-${accent} ${prefs.accent === accent ? 'is-active' : ''}`}
                  onClick={() => updatePrefs({ accent })}
                  title={t(`settings.accent.${accent}`)}
                >
                  <span className="accent-swatch" />
                  <span>{t(`settings.accent.${accent}`)}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="setting-block">
            <div className="field-label">{t('settings.appearance.density')}</div>
            <Segmented
              value={prefs.density}
              options={DENSITIES.map((d) => ({ value: d, label: t(`settings.density.${d}`) }))}
              onChange={(density) => updatePrefs({ density })}
              ariaLabel={t('settings.appearance.density')}
            />
          </div>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.appearance.readabilityTitle')}</h2>
            <p>{t('settings.appearance.fontScaleHint')}</p>
          </div>
        </div>
        <div className="settings-section-body">
          <SettingRow title={t('settings.appearance.fontScale')} desc={`${fontPercent}%`}>
            <input
              type="range"
              className="range"
              min={85}
              max={125}
              step={5}
              value={fontPercent}
              onChange={(event) => updatePrefs({ fontScale: Number(event.target.value) / 100 })}
              aria-label={t('settings.appearance.fontScale')}
            />
          </SettingRow>
          <SettingRow title={t('settings.appearance.interfaceFont')}>
            <select className="select" value={prefs.interfaceFont} onChange={(event) => updatePrefs({ interfaceFont: event.target.value as 'manrope' | 'system' })} aria-label={t('settings.appearance.interfaceFont')}>
              <option value="manrope">{t('settings.font.manrope')}</option>
              <option value="system">{t('settings.font.system')}</option>
            </select>
          </SettingRow>
          <SettingRow title={t('settings.appearance.codeFont')}>
            <select className="select" value={prefs.codeFont} onChange={(event) => updatePrefs({ codeFont: event.target.value as 'jetbrains' | 'mono' })} aria-label={t('settings.appearance.codeFont')}>
              <option value="jetbrains">{t('settings.font.jetbrains')}</option>
              <option value="mono">{t('settings.font.monoSystem')}</option>
            </select>
          </SettingRow>
          <SettingRow title={t('settings.appearance.codeWrap')}>
            <Toggle checked={prefs.codeWrap} onChange={(codeWrap) => updatePrefs({ codeWrap })} label={t('settings.appearance.codeWrap')} />
          </SettingRow>
          <SettingRow title={t('settings.appearance.showReasoning')}>
            <Toggle checked={prefs.showReasoning} onChange={(showReasoning) => updatePrefs({ showReasoning })} label={t('settings.appearance.showReasoning')} />
          </SettingRow>
          <SettingRow title={t('settings.appearance.reasoningOpen')}>
            <Toggle checked={prefs.reasoningOpen} onChange={(reasoningOpen) => updatePrefs({ reasoningOpen })} label={t('settings.appearance.reasoningOpen')} disabled={!prefs.showReasoning} />
          </SettingRow>
          <SettingRow title={t('settings.appearance.showTimestamps')}>
            <Toggle checked={prefs.showTimestamps} onChange={(showTimestamps) => updatePrefs({ showTimestamps })} label={t('settings.appearance.showTimestamps')} />
          </SettingRow>
          <SettingRow title={t('settings.appearance.showUsage')}>
            <Toggle checked={prefs.showUsage} onChange={(showUsage) => updatePrefs({ showUsage })} label={t('settings.appearance.showUsage')} />
          </SettingRow>
          <SettingRow title={t('settings.appearance.showToolArgs')}>
            <Toggle checked={prefs.showToolArgs} onChange={(showToolArgs) => updatePrefs({ showToolArgs })} label={t('settings.appearance.showToolArgs')} />
          </SettingRow>
          <SettingRow title={t('settings.appearance.motion')} desc={t('settings.appearance.motionHint')}>
            <Toggle checked={prefs.motion} onChange={(motion) => updatePrefs({ motion })} label={t('settings.appearance.motion')} />
          </SettingRow>
          <SettingRow title={t('settings.appearance.wordmark')}>
            <Toggle checked={prefs.wordmarkSerif} onChange={(wordmarkSerif) => updatePrefs({ wordmarkSerif })} label={t('settings.appearance.wordmark')} />
          </SettingRow>
          <SettingRow title={t('settings.appearance.grain')}>
            <Toggle checked={prefs.grain} onChange={(grain) => updatePrefs({ grain })} label={t('settings.appearance.grain')} />
          </SettingRow>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <div>
            <h2>{t('settings.appearance.previewTitle')}</h2>
            <p>{t('settings.appearance.previewUser')}</p>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => { resetPrefs(); toast(t('settings.data.resetDone'), 'info'); }}>
            <RotateCcw size={14} /> {t('settings.appearance.reset')}
          </button>
        </div>
        <div className="settings-section-body">
          <div className="appearance-preview">
            <div className="preview-window">
              <div className="preview-window-bar"><span /><span /><span /><i>CodesSkal</i></div>
              <div className="preview-chat">
                <div className="preview-user">{t('settings.appearance.previewUser')}</div>
                <div className="preview-assistant">
                  <div className="preview-assistant-head"><span className="preview-avatar" /><b>CodesSkal</b><em>preview</em></div>
                  <p>{t('settings.appearance.previewAssistant')}</p>
                  <div className="preview-tool">
                    <span className="preview-tool-icon">⌘</span>
                    <span>{t('settings.appearance.previewTool')}</span>
                    <b>{t('settings.appearance.previewToolResult')}</b>
                  </div>
                  <div className="preview-composer"><span>{t('chat.placeholder')}</span><i className="preview-send">↑</i></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

export { DEFAULT_PREFS };
