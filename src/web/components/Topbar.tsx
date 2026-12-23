import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AudioWaveform,
  ChevronDown,
  FolderClosed,
  FolderSearch,
  GitBranch,
  PanelLeft,
  PanelRight,
  Search,
  Settings,
} from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { basename, shortPath } from '../lib/format';
import { ModeControl } from './ModeControl';

function WorkspaceSwitcher() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const workspaces = useAppStore((s) => s.workspaces);
  const session = useAppStore((s) => s.session);
  const setWorkspace = useAppStore((s) => s.setWorkspace);
  const toast = useAppStore((s) => s.toast);
  const [open, setOpen] = useState(false);
  const [pathValue, setPathValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cwd = session?.cwd || workspaces?.current || '';

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const apply = async (target: string) => {
    if (!target.trim() || busy) return;
    setBusy(true);
    setError('');
    const ok = await setWorkspace(target.trim());
    setBusy(false);
    if (ok) {
      setOpen(false);
      navigate('/');
      toast(t('errors.workspaceChanged'), 'success');
    } else {
      setError(t('errors.workspaceInvalid'));
    }
  };

  const recent = (workspaces?.recent ?? []).filter((p) => p !== cwd);

  return (
    <div className="workspace-switcher" ref={ref}>
      <button
        type="button"
        className={`workspace-btn ${open ? 'is-open' : ''}`}
        onClick={() => { setOpen((v) => !v); setPathValue(cwd); setError(''); }}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={cwd}
      >
        <FolderClosed size={15} className="workspace-icon" />
        <span className="workspace-name">{basename(cwd) || t('topbar.workspace')}</span>
        <ChevronDown size={13} className="workspace-chevron" />
      </button>
      {open && (
        <div className="workspace-pop popover-card" role="dialog" aria-label={t('topbar.workspace')}>
          <div className="popover-title">
            <FolderClosed size={14} />
            <span>{t('topbar.workspace')}</span>
          </div>
          <div className="workspace-current">
            <span className="workspace-current-label">{t('topbar.workspace')}</span>
            <code>{cwd}</code>
            <p>{t('topbar.workspaceHint')}</p>
          </div>
          <form
            className="workspace-form"
            onSubmit={(event) => {
              event.preventDefault();
              void apply(pathValue);
            }}
          >
            <label htmlFor="workspace-path-input" className="field-label">{t('topbar.openPath')}</label>
            <div className="workspace-input-row">
              <input
                ref={inputRef}
                id="workspace-path-input"
                className={`input input-mono ${error ? 'has-error' : ''}`}
                value={pathValue}
                onChange={(e) => { setPathValue(e.target.value); setError(''); }}
                placeholder={t('topbar.pathPlaceholder')}
                spellCheck={false}
                autoComplete="off"
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !pathValue.trim()}>
                {busy ? t('common.loading') : t('topbar.open')}
              </button>
            </div>
            {error && <p className="field-error" role="alert">{error}</p>}
          </form>
          {window.codeskalDesktop && (
            <div className="workspace-native-pick">
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={async () => {
                try {
                  const picked = await window.codeskalDesktop?.openFolder();
                  if (picked) await apply(picked);
                } catch (nativeError) {
                  setError((nativeError as Error).message);
                }
              }}>
                <FolderSearch size={14} /> {t('topbar.pickFolder')}
              </button>
            </div>
          )}
          <div className="workspace-recent">
            <div className="field-label">{t('topbar.recent')}</div>
            {recent.length === 0 ? (
              <p className="workspace-empty">{t('topbar.noRecent')}</p>
            ) : (
              recent.slice(0, 6).map((p) => (
                <button type="button" key={p} className="workspace-recent-item" onClick={() => void apply(p)} title={p}>
                  <FolderClosed size={14} />
                  <span className="workspace-recent-name">{basename(p)}</span>
                  <span className="workspace-recent-path">{shortPath(p.replace(basename(p), '').replace(/[\\/]$/, ''), 28)}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function Topbar() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const prefs = useAppStore((s) => s.prefs);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const openPalette = useAppStore((s) => s.openPalette);
  const gitStatus = useAppStore((s) => s.gitStatus);
  const isChat = location.pathname === '/' || location.pathname.startsWith('/chat/');
  const isDeep = location.pathname === '/skaldeep';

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
        <WorkspaceSwitcher />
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
        <button type="button" className={`deep-trigger ${isDeep ? 'is-active' : ''}`} onClick={() => navigate('/skaldeep')} title={t('nav.skalDeep')}>
          <span className="deep-trigger-wave"><AudioWaveform size={15} /></span>
          <span>SkalDeep</span>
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
        <button type="button" className="icon-btn" onClick={() => navigate('/settings')} aria-label={t('nav.settings')} title={t('nav.settings')}>
          <Settings size={17} />
        </button>
      </div>
    </header>
  );
}
