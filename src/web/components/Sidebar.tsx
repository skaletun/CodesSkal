import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AudioWaveform,
  Download,
  GitFork,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Puzzle,
    Search,
    Settings,
    Store,
  Trash2,
  X,
} from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { formatRelativeTime, groupSessionDate, type SessionGroupKey } from '../lib/format';
import type { Session } from '../../core/types';
import { Logo } from './Logo';
import { Modal } from './Modal';

const GROUP_ORDER: SessionGroupKey[] = ['today', 'yesterday', 'week', 'earlier'];
const GROUP_LABEL_KEY: Record<SessionGroupKey, string> = {
  today: 'common.today',
  yesterday: 'common.yesterday',
  week: 'common.week',
  earlier: 'common.earlier',
};

export function Sidebar() {
  const navigate = useNavigate();
  const location = useLocation();
  const { t, locale, modeLabel } = useI18n();
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const prefs = useAppStore((s) => s.prefs);
  const config = useAppStore((s) => s.config);
  const capabilities = useAppStore((s) => s.capabilities);
  const context = useAppStore((s) => s.context);
  const newSession = useAppStore((s) => s.newSession);
  const forkSession = useAppStore((s) => s.forkSession);
  const togglePin = useAppStore((s) => s.togglePin);
  const deleteSession = useAppStore((s) => s.deleteSession);
  const renameSession = useAppStore((s) => s.renameSession);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const [search, setSearch] = useState('');
  const [menuId, setMenuId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<Session | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null);
  const [busy, setBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuId(null);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') return;
      if (event.key === '/' && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement) && !(event.target as HTMLElement)?.isContentEditable) {
        // Focus search with "/" only when on chat page and not typing.
        if (location.pathname.startsWith('/chat') || location.pathname === '/') {
          const active = document.activeElement?.tagName;
          if (active !== 'INPUT' && active !== 'TEXTAREA') searchRef.current?.focus({ preventScroll: true });
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [location.pathname]);

  const query = search.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!query) return sessions;
    return sessions.filter((s) => `${s.title} ${s.lastMessage ?? ''} ${s.cwd}`.toLowerCase().includes(query));
  }, [sessions, query]);

  const pinned = filtered.filter((s) => s.pinned);
  const byGroup = useMemo(() => {
    const record: Record<SessionGroupKey, Session[]> = { today: [], yesterday: [], week: [], earlier: [] };
    for (const session of filtered) {
      if (session.pinned) continue;
      record[groupSessionDate(session.updatedAt)].push(session);
    }
    return record;
  }, [filtered]);

  const closeMobile = () => {
    if (window.innerWidth <= 960) updatePrefs({ sidebarOpen: false });
  };

  const goNew = () => {
    newSession();
    navigate('/');
    closeMobile();
  };
  const goSession = (id: string) => {
    setMenuId(null);
    navigate(`/chat/${id}`);
    closeMobile();
  };
  const go = (path: string) => {
    navigate(path);
    closeMobile();
  };

  const handleKeyDownSearch = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      setSearch('');
      searchRef.current?.blur();
    }
    if (event.key === 'Enter' && filtered.length > 0) {
      goSession(filtered[0].id);
    }
  };

  const activeProfile = config?.profiles[config.provider];
  const readiness = capabilities?.profiles.find((p) => p.id === config?.provider);

  const renderRow = (session: Session) => {
    const active = session.id === activeSessionId;
    const menuOpen = menuId === session.id;
    const modeDef = context?.modes.find((m) => m.id === session.mode);
    const modeText = modeDef ? modeLabel(modeDef) : session.mode;
    return (
      <div key={session.id} className={`session-row-wrap ${menuOpen ? 'menu-open' : ''}`} ref={menuOpen ? menuRef : undefined}>
        <button
          type="button"
          className={`session-row ${active ? 'is-active' : ''}`}
          onClick={() => goSession(session.id)}
          title={session.title}
          aria-current={active ? 'page' : undefined}
        >
          <span className="session-accent" aria-hidden="true" />
          <span className="session-main">
            <span className="session-title">{session.title}</span>
            <span className="session-meta">
              <span>{formatRelativeTime(session.updatedAt, locale)}</span>
              <span className="session-meta-dot">·</span>
              <span>{modeText}</span>
            </span>
          </span>
          {session.pinned && <Pin size={11} className="session-pin-icon" aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="session-more"
          aria-label={`${t('common.actions')}: ${session.title}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(event) => {
            event.stopPropagation();
            setMenuId(menuOpen ? null : session.id);
          }}
        >
          <MoreHorizontal size={15} />
        </button>
        {menuOpen && (
          <div className="session-menu" role="menu">
            <button type="button" role="menuitem" onClick={() => { setMenuId(null); setRenameTarget(session); setRenameValue(session.title); }}>
              <Pencil size={14} /> {t('common.rename')}
            </button>
            <button type="button" role="menuitem" onClick={() => { setMenuId(null); void togglePin(session.id); }}>
              {session.pinned ? <PinOff size={14} /> : <Pin size={14} />} {session.pinned ? t('common.unpin') : t('common.pin')}
            </button>
            <button type="button" role="menuitem" onClick={async () => { setMenuId(null); const fork = await forkSession(undefined, session.id); if (fork) goSession(fork.id); }}>
              <GitFork size={14} /> {t('common.fork')}
            </button>
            <a role="menuitem" href={`/api/sessions/${encodeURIComponent(session.id)}/export?format=md`} download onClick={() => setMenuId(null)}>
              <Download size={14} /> {t('common.exportMd')}
            </a>
            <div className="menu-sep" />
            <button type="button" role="menuitem" className="danger" onClick={() => { setMenuId(null); setDeleteTarget(session); }}>
              <Trash2 size={14} /> {t('common.delete')}
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <div
        className={`sidebar-scrim ${prefs.sidebarOpen ? 'is-visible' : ''}`}
        onClick={() => updatePrefs({ sidebarOpen: false })}
        aria-hidden="true"
      />
      <aside className={`sidebar ${prefs.sidebarOpen ? 'is-open' : 'is-collapsed'}`} aria-label="Навигация CodesSkal">
        <div className="sidebar-top">
          <button type="button" className="brand-button" onClick={goNew} aria-label="CodesSkal — новая сессия">
            <Logo serif={prefs.wordmarkSerif} />
          </button>
            <span className="version-chip" title="CodesSkal 0.3.0">0.3.0</span>
        </div>

        <div className="sidebar-actions">
          <button type="button" className="new-session-btn" onClick={goNew}>
            <Plus size={17} strokeWidth={2.2} />
            <span>{t('nav.newSession')}</span>
            <kbd>Ctrl N</kbd>
          </button>
          <div className={`sidebar-search ${search ? 'has-value' : ''}`}>
            <Search size={14} className="search-icon" />
            <input
              ref={searchRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={handleKeyDownSearch}
              placeholder={t('nav.searchPlaceholder')}
              aria-label={t('nav.searchPlaceholder')}
              spellCheck={false}
            />
            {search && (
              <button type="button" className="search-clear" onClick={() => { setSearch(''); searchRef.current?.focus(); }} aria-label={t('common.reset')}>
                <X size={12} />
              </button>
            )}
            {!search && <kbd className="search-slash">/</kbd>}
          </div>
        </div>

        <nav className="session-list" aria-label={t('nav.sessions')}>
          {pinned.length > 0 && (
            <div className="session-group">
              <div className="group-label"><span>{t('nav.pinned')}</span><span className="group-count">{pinned.length}</span></div>
              {pinned.map(renderRow)}
            </div>
          )}
          {GROUP_ORDER.map((group) => {
            const items = byGroup[group];
            if (!items.length) return null;
            return (
              <div className="session-group" key={group}>
                <div className="group-label"><span>{t(GROUP_LABEL_KEY[group])}</span><span className="group-count">{items.length}</span></div>
                {items.map(renderRow)}
              </div>
            );
          })}
          {filtered.length === 0 && (
            <div className="session-empty">
              <span className="session-empty-mark" aria-hidden="true">∅</span>
              <p>{query ? t('nav.noSearchResults') : t('nav.noSessions')}</p>
            </div>
          )}
        </nav>

        <div className="sidebar-bottom">
          <nav className="sidebar-links" aria-label="Разделы">
            <button type="button" className={`sidebar-link sidebar-link-deep ${location.pathname === '/skaldeep' ? 'is-active' : ''}`} onClick={() => go('/skaldeep')}>
              <span className="deep-icon"><AudioWaveform size={17} /></span>
              <span className="sidebar-link-text">{t('nav.skalDeep')}</span>
              <span className="live-badge"><span className="live-dot" />LIVE</span>
            </button>
            <button type="button" className={`sidebar-link ${location.pathname === '/marketplace' ? 'is-active' : ''}`} onClick={() => go('/marketplace')}>
              <Store size={16} />
              <span className="sidebar-link-text">{t('nav.marketplace')}</span>
            </button>
            <button type="button" className={`sidebar-link ${location.pathname === '/settings/plugins' ? 'is-active' : ''}`} onClick={() => go('/settings/plugins')}>
              <Puzzle size={16} />
              <span className="sidebar-link-text">{t('nav.plugins')}</span>
            </button>
            <button type="button" className={`sidebar-link ${location.pathname.startsWith('/settings') && location.pathname !== '/settings/plugins' ? 'is-active' : ''}`} onClick={() => go('/settings')}>
              <Settings size={16} />
              <span className="sidebar-link-text">{t('nav.settings')}</span>
            </button>
          </nav>
          <button type="button" className={`provider-card ${readiness && !readiness.ready ? 'is-warning' : ''}`} onClick={() => go('/settings/providers')} title={readiness?.reason || activeProfile?.notes}>
            <span className={`provider-status-dot ${readiness?.ready ? 'is-ready' : 'is-warn'}`} />
            <span className="provider-card-text">
              <span className="provider-card-name">{activeProfile?.name || 'Провайдер'}</span>
              <span className="provider-card-model">{activeProfile?.model || '—'}</span>
            </span>
            <span className="provider-card-state">{readiness?.ready ? t('nav.ready') : t('nav.noKey')}</span>
          </button>
        </div>
      </aside>

      <Modal
        open={!!renameTarget}
        onClose={() => setRenameTarget(null)}
        title={t('modal.renameTitle')}
        size="sm"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setRenameTarget(null)}>{t('common.cancel')}</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!renameValue.trim() || busy}
              onClick={async () => {
                if (!renameTarget) return;
                setBusy(true);
                const ok = await renameSession(renameTarget.id, renameValue);
                setBusy(false);
                if (ok) setRenameTarget(null);
              }}
            >
              {t('common.save')}
            </button>
          </>
        }
      >
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!renameTarget || !renameValue.trim() || busy) return;
            setBusy(true);
            const ok = await renameSession(renameTarget.id, renameValue);
            setBusy(false);
            if (ok) setRenameTarget(null);
          }}
        >
          <label className="field-label" htmlFor="rename-session-input">{t('modal.renamePlaceholder')}</label>
          <input
            id="rename-session-input"
            className="input"
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            placeholder={t('modal.renamePlaceholder')}
            maxLength={120}
            autoFocus
          />
        </form>
      </Modal>

      <Modal
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        title={t('modal.deleteTitle')}
        size="sm"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setDeleteTarget(null)}>{t('modal.deleteCancel')}</button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={async () => {
                if (!deleteTarget) return;
                setBusy(true);
                await deleteSession(deleteTarget.id);
                setBusy(false);
                setDeleteTarget(null);
                useAppStore.getState().toast(t('errors.deleted'), 'success');
                if (activeSessionId === deleteTarget.id) navigate('/');
              }}
            >
              <Trash2 size={15} /> {t('modal.deleteConfirm')}
            </button>
          </>
        }
      >
        <p className="modal-paragraph">{t('modal.deleteDesc', { title: deleteTarget?.title ?? '' })}</p>
      </Modal>
    </>
  );
}
