import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  AudioLines,
  Brain,
  Cpu,
  Database,
  Eye,
  Keyboard,
  Palette,
  Puzzle,
  Server,
  type LucideIcon,
} from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { AppearanceSettings } from './settings/AppearanceSettings';
import { ProvidersSettings } from './settings/ProvidersSettings';
import { AgentSettings } from './settings/AgentSettings';
import { MediaSettings, SkalDeepSettings } from './settings/RuntimeSettings';
import { McpSettings } from './settings/McpSettings';
import { PluginsSettings } from './settings/PluginsSettings';
import { DataSettings, ShortcutsSettings } from './settings/SystemSettings';

type SectionId = 'appearance' | 'providers' | 'agent' | 'skaldeep' | 'media' | 'mcp' | 'plugins' | 'shortcuts' | 'data';

const SECTIONS: Array<{ id: SectionId; icon: LucideIcon; hintKey?: string; accent?: boolean }> = [
  { id: 'appearance', icon: Palette, hintKey: 'settings.nav.appearanceHint' },
  { id: 'providers', icon: Cpu, hintKey: 'settings.nav.providersHint' },
  { id: 'agent', icon: Brain },
  { id: 'skaldeep', icon: Eye, accent: true },
  { id: 'media', icon: AudioLines },
  { id: 'mcp', icon: Server },
  { id: 'plugins', icon: Puzzle },
  { id: 'shortcuts', icon: Keyboard },
  { id: 'data', icon: Database },
];

export function SettingsPage() {
  const { section: sectionParam } = useParams<{ section?: string }>();
  const navigate = useNavigate();
  const { t } = useI18n();
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const section: SectionId = SECTIONS.some((s) => s.id === sectionParam) ? (sectionParam as SectionId) : 'appearance';
  const backTarget = activeSessionId ? `/chat/${activeSessionId}` : '/';

  return (
    <div className="settings-page">
      <header className="settings-header">
        <button type="button" className="btn btn-ghost btn-sm settings-back" onClick={() => navigate(backTarget)}>
          <ArrowLeft size={15} /> {t('settings.backToChat')}
        </button>
        <div className="settings-title-wrap">
          <div>
            <div className="hero-kicker settings-kicker"><span className="hero-kicker-line" aria-hidden="true" /><span>CODESKAL / SETTINGS</span></div>
            <h1>{t('settings.title')}</h1>
            <p>{t('settings.subtitle')}</p>
          </div>
          <span className="settings-local-badge"><span className="provider-status-dot is-ready" /> local-first</span>
        </div>
      </header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={t('settings.title')}>
          {SECTIONS.map(({ id, icon: Icon, accent }) => (
            <button
              type="button"
              key={id}
              className={`settings-nav-item ${section === id ? 'is-active' : ''} ${accent ? 'is-accent' : ''}`}
              onClick={() => navigate(`/settings/${id}`)}
              aria-current={section === id ? 'page' : undefined}
            >
              <span className="settings-nav-icon"><Icon size={16} /></span>
              <span className="settings-nav-label">{t(`settings.nav.${id}`)}</span>
              {accent && <span className="live-badge">LIVE</span>}
            </button>
          ))}
          <div className="settings-nav-foot">
            <span>CodesSkal</span>
            <span className="settings-nav-version">v0.3.0</span>
          </div>
        </nav>
        <div className="settings-content" key={section}>
          {section === 'appearance' && <AppearanceSettings />}
          {section === 'providers' && <ProvidersSettings />}
          {section === 'agent' && <AgentSettings />}
          {section === 'skaldeep' && <SkalDeepSettings />}
          {section === 'media' && <MediaSettings />}
          {section === 'mcp' && <McpSettings />}
          {section === 'plugins' && <PluginsSettings />}
          {section === 'shortcuts' && <ShortcutsSettings />}
          {section === 'data' && <DataSettings />}
        </div>
      </div>
    </div>
  );
}
