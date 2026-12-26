import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { AppearanceSettings } from './settings/AppearanceSettings';
import { ProvidersSettings } from './settings/ProvidersSettings';
import { AgentSettings } from './settings/AgentSettings';
import { MediaSettings, ComputerUseSettings } from './settings/RuntimeSettings';
import { McpSettings } from './settings/McpSettings';
import { PluginsSettings } from './settings/PluginsSettings';
import { DataSettings, ShortcutsSettings } from './settings/SystemSettings';
import { UpdatesSettings } from './settings/UpdatesSettings';
import { NotificationsSettings } from './settings/NotificationsSettings';

type SectionId = 'appearance' | 'providers' | 'agent' | 'computer' | 'media' | 'mcp' | 'plugins' | 'shortcuts' | 'updates' | 'notifications' | 'data';

const SECTIONS: SectionId[] = ['appearance', 'providers', 'agent', 'computer', 'media', 'mcp', 'plugins', 'shortcuts', 'updates', 'notifications', 'data'];

export function SettingsPage() {
  const { section: sectionParam } = useParams<{ section?: string }>();
  const navigate = useNavigate();
  const { t } = useI18n();
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const section: SectionId = SECTIONS.includes(sectionParam as SectionId) ? (sectionParam as SectionId) : 'appearance';
  const backTarget = activeSessionId ? `/chat/${activeSessionId}` : '/';

  return (
    <div className="settings-page">
      <header className="settings-header">
        <button type="button" className="btn btn-ghost btn-sm settings-back" onClick={() => navigate(backTarget)}>
          <ArrowLeft size={15} /> {t('settings.backToChat')}
        </button>
        <div className="settings-title-wrap">
          <h1>{t('settings.title')}</h1>
          <p>{t('settings.subtitle')}</p>
        </div>
      </header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={t('settings.title')}>
          {SECTIONS.map((id) => (
            <button
              type="button"
              key={id}
              className={`settings-nav-item ${section === id ? 'is-active' : ''}`}
              onClick={() => navigate(`/settings/${id}`)}
              aria-current={section === id ? 'page' : undefined}
            >
              <span className="settings-nav-label">{t(`settings.nav.${id}`)}</span>
            </button>
          ))}
        </nav>
        <div className="settings-content" key={section}>
          {section === 'appearance' && <AppearanceSettings />}
          {section === 'providers' && <ProvidersSettings />}
          {section === 'agent' && <AgentSettings />}
          {section === 'computer' && <ComputerUseSettings />}
          {section === 'media' && <MediaSettings />}
          {section === 'mcp' && <McpSettings />}
          {section === 'plugins' && <PluginsSettings />}
          {section === 'shortcuts' && <ShortcutsSettings />}
          {section === 'updates' && <UpdatesSettings />}
          {section === 'notifications' && <NotificationsSettings />}
          {section === 'data' && <DataSettings />}
        </div>
      </div>
    </div>
  );
}
