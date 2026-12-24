import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AudioWaveform,
  Command,
  FileCode2,
  GitFork,
  MessageSquare,
  Palette,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings,
  Sparkles,
  Store,
  SunMoon,
  type LucideIcon,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { useAppStore, type ThemeName } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { formatRelativeTime } from '../lib/format';

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: LucideIcon;
  keywords?: string;
  run: () => void;
}

const THEME_ORDER: ThemeName[] = ['obsidian', 'paper', 'midnight'];

export function CommandPalette() {
  const navigate = useNavigate();
  const location = useLocation();
  const { t, locale } = useI18n();
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.openPalette);
  const sessions = useAppStore((s) => s.sessions);
  const context = useAppStore((s) => s.context);
  const prefs = useAppStore((s) => s.prefs);
  const newSession = useAppStore((s) => s.newSession);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open]);

  const close = () => setOpen(false);
  const insertCommand = (text: string) => {
    close();
    if (!location.pathname.startsWith('/chat') && location.pathname !== '/') {
      const active = useAppStore.getState().activeSessionId;
      navigate(active ? `/chat/${active}` : '/');
    }
    window.setTimeout(() => window.dispatchEvent(new CustomEvent('codeskal:compose', { detail: text })), 80);
  };

  const items: PaletteItem[] = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all: PaletteItem[] = [];
    const gActions = t('palette.groupActions');
    all.push({
      id: 'action:new', group: gActions, label: t('palette.newSession'), hint: 'Ctrl N', icon: Plus,
      keywords: 'new session новая сессия создать',
      run: () => { newSession(); navigate('/'); close(); },
    });
    all.push({
      id: 'action:skaldeep', group: gActions, label: t('palette.openSkalDeep'), hint: 'SkalDeep', icon: AudioWaveform,
      keywords: 'computer use компьютер skaldeep',
      run: () => { navigate('/skaldeep'); close(); },
    });
    all.push({
      id: 'action:marketplace', group: gActions, label: t('nav.marketplace'), hint: 'MCP · Skills · Plugins', icon: Store,
      keywords: 'marketplace маркетплейс mcp skills plugins плагины навыки каталог store',
      run: () => { navigate('/marketplace'); close(); },
    });
    all.push({
      id: 'action:theme', group: gActions, label: t('palette.toggleTheme'), hint: t(`settings.theme.${THEME_ORDER[(THEME_ORDER.indexOf(prefs.theme) + 1) % THEME_ORDER.length]}`), icon: SunMoon,
      keywords: 'theme тема обсидиан бумага полночь appearance',
      run: () => {
        const next = THEME_ORDER[(THEME_ORDER.indexOf(prefs.theme) + 1) % THEME_ORDER.length];
        updatePrefs({ theme: next });
        close();
      },
    });
    all.push({
      id: 'action:sidebar', group: gActions, label: t('palette.toggleSidebar'), icon: PanelLeft,
      keywords: 'sidebar сайдбар панель свернуть развернуть',
      run: () => { updatePrefs({ sidebarOpen: !prefs.sidebarOpen }); close(); },
    });
    all.push({
      id: 'action:panel', group: gActions, label: t('palette.togglePanel'), icon: PanelRight,
      keywords: 'inspector инспектор панель файлы git консоль',
      run: () => { updatePrefs({ rightPanelOpen: !prefs.rightPanelOpen }); close(); },
    });
    all.push({
      id: 'action:settings', group: gActions, label: t('palette.openSettings'), hint: 'Ctrl ,', icon: Settings,
      keywords: 'settings настройки конфигурация',
      run: () => { navigate('/settings'); close(); },
    });

    const gSettings = t('palette.groupNavigate');
    for (const section of ['appearance', 'providers', 'agent', 'skaldeep', 'media', 'mcp', 'plugins', 'shortcuts', 'data']) {
      all.push({
        id: `settings:${section}`, group: gSettings, label: t(`settings.nav.${section}`), hint: t(`settings.nav.${section}Hint`) || undefined, icon: section === 'appearance' ? Palette : section === 'providers' ? Sparkles : section === 'agent' ? Command : Settings,
        keywords: `settings ${section} настройки`,
        run: () => { navigate(`/settings/${section}`); close(); },
      });
    }

    const gSessions = t('palette.groupSessions');
    const sortedSessions = [...sessions].sort((a, b) => Number(b.pinned) - Number(a.pinned) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    for (const session of sortedSessions.slice(0, q ? 8 : 5)) {
      all.push({
        id: `session:${session.id}`, group: gSessions, label: session.title, hint: formatRelativeTime(session.updatedAt, locale), icon: session.parentId ? GitFork : MessageSquare,
        keywords: `session сессия ${session.mode} ${session.cwd} ${session.lastMessage ?? ''}`,
        run: () => { navigate(`/chat/${session.id}`); close(); },
      });
    }

    const gCommands = t('palette.groupCommands');
    for (const cmd of context?.commands ?? []) {
      all.push({
        id: `cmd:${cmd.name}`, group: gCommands, label: `/${cmd.name}${cmd.argumentHint ? ` ${cmd.argumentHint}` : ''}`, hint: cmd.description, icon: FileCode2,
        keywords: `command slash команда ${cmd.name} ${cmd.source}`,
        run: () => insertCommand(`/${cmd.name} ${cmd.argumentHint ? '' : ''}`),
      });
    }
    if (!q) return all;
    return all.filter((item) => `${item.label} ${item.hint ?? ''} ${item.keywords ?? ''} ${item.group}`.toLowerCase().includes(q));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, sessions, context, prefs.theme, prefs.sidebarOpen, prefs.rightPanelOpen, t, locale, navigate, location.pathname]);

  const subscribed = sessions.slice(0, 5);
  void subscribed;

  useEffect(() => {
    if (activeIndex >= items.length) setActiveIndex(0);
  }, [items.length, activeIndex]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector(`[data-index="${activeIndex}"]`) as HTMLElement | null;
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  if (!open) return null;

  const visibleIds = items.map((i) => i.id);
  void visibleIds;
  let lastGroup = '';
  const rows: Array<{ item: PaletteItem; index: number; showGroup: boolean }> = [];
  items.forEach((item, index) => {
    rows.push({ item, index, showGroup: item.group !== lastGroup });
    lastGroup = item.group;
  });

  return createPortal(
    <div className="palette-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className="palette-card" role="dialog" aria-modal="true" aria-label={t('topbar.commandPalette')}>
        <div className="palette-input-row">
          <Search size={18} className="palette-search-icon" />
          <input
            ref={inputRef}
            className="palette-input"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                if (items.length) setActiveIndex((i) => (i + 1) % items.length);
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                if (items.length) setActiveIndex((i) => (i - 1 + items.length) % items.length);
              } else if (event.key === 'Enter') {
                event.preventDefault();
                const item = items[activeIndex];
                if (item) item.run();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                close();
              }
            }}
            placeholder={t('palette.placeholder')}
            aria-label={t('palette.placeholder')}
            spellCheck={false}
            autoComplete="off"
          />
          <kbd className="palette-esc">Esc</kbd>
        </div>
        <div className="palette-list" ref={listRef} role="listbox">
          {rows.length === 0 ? (
            <div className="palette-empty">
              <Search size={20} />
              <span>{t('palette.noResults')}</span>
            </div>
          ) : (
            rows.map(({ item, index, showGroup }) => {
              const Icon = item.icon;
              return (
                <div key={item.id}>
                  {showGroup && <div className="palette-group-label">{item.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === activeIndex}
                    data-index={index}
                    className={`palette-item ${index === activeIndex ? 'is-active' : ''}`}
                    onMouseMove={() => { if (activeIndex !== index) setActiveIndex(index); }}
                    onClick={() => item.run()}
                  >
                    <span className="palette-item-icon"><Icon size={16} /></span>
                    <span className="palette-item-label">{item.label}</span>
                    {item.hint && <span className="palette-item-hint">{item.hint}</span>}
                    <span className="palette-item-enter">↵</span>
                  </button>
                </div>
              );
            })
          )}
        </div>
        <footer className="palette-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> {t('palette.hintNavigate')}</span>
          <span><kbd>Enter</kbd> {t('palette.hintOpen')}</span>
          <span><kbd>Esc</kbd> {t('palette.hintClose')}</span>
          <span className="palette-foot-brand">CodesSkal</span>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
