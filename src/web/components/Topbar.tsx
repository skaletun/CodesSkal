import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ChevronDown,
  FolderClosed,
  FolderSearch,
  GitBranch,
  PanelLeft,
  PanelRight,
  Search,
} from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { basename, shortPath } from '../lib/format';
import { ModeControl } from './ModeControl';
import { WorkspacePicker } from './WorkspacePicker';

export function Topbar() {
  const { t } = useI18n();
  const location = useLocation();
  const prefs = useAppStore((s) => s.prefs);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const openPalette = useAppStore((s) => s.openPalette);
  const gitStatus = useAppStore((s) => s.gitStatus);
  const isChat = location.pathname === '/' || location.pathname.startsWith('/chat/');

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn topbar-sidebar-toggle"
          onClick={() => updatePrefs({ sidebarOpen: !prefs.sidebarOpen })}
          aria-label={prefs.sidebarOpen ? t('nav.collapseSidebar') : t('nav.expandSidebar')}
          title={prefs.sidebarOpen ? t('nav.collapseSidebar') : t('nav.expandSidebar')}
        >
          <PanelLeft size={17} />
        </button>
        <WorkspacePicker />
        {gitStatus?.isRepo && gitStatus.branch && (
          <span className="branch-chip" title={`${gitStatus.branch}${gitStatus.files.length ? ` · ${t('panel.changes', { n: gitStatus.files.length })}` : ''}`}>
            <GitBranch size={13} />
            <span>{gitStatus.branch}</span>
            {gitStatus.files.length > 0 && <i className="branch-dirty" />}
          </span>
        )}
      </div>
      <div className="topbar-center">
        <ModeControl />
      </div>
      <div className="topbar-right">
        <button type="button" className="palette-trigger" onClick={() => openPalette(true)} title={t('topbar.commandPalette')}>
          <Search size={14} />
          <span className="palette-trigger-label">{t('topbar.commandPalette')}</span>
          <kbd>Ctrl K</kbd>
        </button>
        {isChat && (
          <button
            type="button"
            className={`icon-btn topbar-panel-toggle ${prefs.rightPanelOpen ? 'is-active' : ''}`}
            onClick={() => updatePrefs({ rightPanelOpen: !prefs.rightPanelOpen })}
            aria-label={t('topbar.togglePanel')}
            title={t('topbar.togglePanel')}
          >
            <PanelRight size={17} />
          </button>
        )}
      </div>
    </header>
  );
}
