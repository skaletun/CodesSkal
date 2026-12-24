import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookOpenCheck,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Globe,
  Loader2,
  Plug,
  Puzzle,
  RefreshCw,
  RotateCw,
  Search,
  Store,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import type { MarketplaceCategory, MarketplaceInstalledRecord, MarketplaceItem, MarketplaceMcpItem, MarketplaceMcpMethod, MarketplacePage as MarketplacePageData, MarketplacePluginItem, MarketplaceSkillItem } from '../../core/marketplace-types';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { getJson, postJson } from '../lib/api';

type MarketTab = 'mcp' | 'skill' | 'plugin';

const TABS: Array<{ id: MarketTab; icon: typeof Plug }> = [
  { id: 'mcp', icon: Plug },
  { id: 'skill', icon: BookOpenCheck },
  { id: 'plugin', icon: Puzzle },
];

const CATEGORY_LABELS: Record<string, { ru: string; en: string }> = {
  development: { ru: 'Разработка', en: 'Development' },
  testing: { ru: 'Тестирование', en: 'Testing' },
  design: { ru: 'Дизайн', en: 'Design' },
  productivity: { ru: 'Продуктивность', en: 'Productivity' },
  security: { ru: 'Безопасность', en: 'Security' },
  database: { ru: 'Базы данных', en: 'Databases' },
  automation: { ru: 'Автоматизация', en: 'Automation' },
  writing: { ru: 'Текст и документы', en: 'Writing & docs' },
  marketing: { ru: 'Маркетинг', en: 'Marketing' },
  finance: { ru: 'Финансы', en: 'Finance' },
  data: { ru: 'Данные', en: 'Data' },
  files: { ru: 'Файлы', en: 'Files' },
  web: { ru: 'Веб и поиск', en: 'Web & search' },
  ai: { ru: 'ИИ и медиа', en: 'AI & media' },
  communication: { ru: 'Коммуникации', en: 'Communication' },
  planning: { ru: 'Планирование', en: 'Planning' },
  education: { ru: 'Обучение', en: 'Education' },
  location: { ru: 'Геолокация', en: 'Location' },
  other: { ru: 'Другое', en: 'Other' },
};

function categoryLabel(id: string, locale: string): string {
  const entry = CATEGORY_LABELS[id];
  if (entry) return locale === 'en' ? entry.en : entry.ru;
  return id;
}

function kindLabel(kind: MarketTab, locale: string): string {
  if (kind === 'mcp') return locale === 'en' ? 'MCP server' : 'MCP-сервер';
  if (kind === 'skill') return locale === 'en' ? 'Skill' : 'Навык';
  return locale === 'en' ? 'Plugin' : 'Плагин';
}

function methodSummary(method: MarketplaceMcpMethod, locale: string): string {
  if (method.runtime === 'remote') return method.transport === 'sse' ? 'HTTP + SSE' : 'Streamable HTTP';
  return method.label;
}

function displayKindIcon(kind: MarketTab) {
  if (kind === 'mcp') return Plug;
  if (kind === 'skill') return BookOpenCheck;
  return Puzzle;
}

interface InstallResponse {
  ok: true;
  record: MarketplaceInstalledRecord;
  item?: MarketplaceItem;
  warnings?: string[];
}

export function MarketplacePage() {
  const { t, locale } = useI18n();
  const toast = useAppStore((s) => s.toast);
  const refreshConfig = useAppStore((s) => s.refreshConfig);
  const loadContext = useAppStore((s) => s.loadContext);
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const cwd = session?.cwd || workspaces?.current || '';

  const [tab, setTab] = useState<MarketTab>('mcp');
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [installedOnly, setInstalledOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [mcpAll, setMcpAll] = useState(false);
  const [items, setItems] = useState<MarketplaceItem[]>([]);
  const [pageData, setPageData] = useState<MarketplacePageData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [tabTotals, setTabTotals] = useState<Partial<Record<MarketTab, number>>>({});
  const [refreshTick, setRefreshTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const [selected, setSelected] = useState<MarketplaceItem | null>(null);
  const [methodId, setMethodId] = useState('');
  const [envValues, setEnvValues] = useState<Record<string, string>>({});
  const [headerValues, setHeaderValues] = useState<Record<string, string>>({});
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState('');
  const [confirmUninstall, setConfirmUninstall] = useState(false);

  const requestId = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);

  // Debounced search: avoid a request per keystroke.
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(queryInput.trim()), 320);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  useEffect(() => {
    document.body.classList.toggle('mkt-drawer-open', Boolean(selected));
    return () => document.body.classList.remove('mkt-drawer-open');
  }, [selected]);

  // Reset paging/filter when switching tab or query.
  useEffect(() => {
    setCategory('all');
    setPage(1);
    setMcpAll(false);
    setConfirmUninstall(false);
  }, [tab]);
  useEffect(() => {
    setPage(1);
  }, [query, category, installedOnly, mcpAll]);

  const loadActive = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (query) params.set('q', query);
      if (category !== 'all') params.set('category', category);
      if (installedOnly) params.set('installed', '1');
      let res: MarketplacePageData;
      if (tab === 'mcp') {
        params.set('limit', '24');
        if (mcpAll) params.set('all', '1');
        res = await getJson<MarketplacePageData>(`/api/marketplace/mcp?${params.toString()}`);
        setTabTotals((prev) => ({ ...prev, mcp: res.totalAvailable ?? prev.mcp ?? res.items.length }));
      } else if (tab === 'skill') {
        res = await getJson<MarketplacePageData>(`/api/marketplace/skills?${params.toString()}`);
        setTabTotals((prev) => ({ ...prev, skill: res.totalAvailable ?? res.total }));
      } else {
        params.set('page', String(page));
        params.set('limit', '24');
        res = await getJson<MarketplacePageData>(`/api/marketplace/plugins?${params.toString()}`);
        setTabTotals((prev) => ({ ...prev, plugin: res.totalAvailable ?? res.total }));
      }
      if (id !== requestId.current) return;
      setItems(res.items);
      setPageData(res);
    } catch (err) {
      if (id !== requestId.current) return;
      setError((err as Error).message);
      setItems([]);
      setPageData(null);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [tab, query, category, installedOnly, page, mcpAll, refreshTick]);

  useEffect(() => {
    void loadActive();
  }, [loadActive]);

  // Keyboard: "/" focuses search, Escape closes the detail drawer.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (event.key === '/' && !typing && !selected) {
        event.preventDefault();
        searchRef.current?.focus();
      } else if (event.key === 'Escape' && selected && !installing) {
        setSelected(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, installing]);

  const refreshCatalog = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await postJson('/api/marketplace/refresh', { kind: tab });
      setRefreshTick((n) => n + 1);
      toast(t('marketplace.refreshed'), 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setRefreshing(false);
    }
  };

  const loadMore = async () => {
    if (loadingMore || !pageData?.nextCursor) return;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams();
      if (query) params.set('q', query);
      if (category !== 'all') params.set('category', category);
      if (installedOnly) params.set('installed', '1');
      params.set('limit', '24');
      if (tab === 'mcp' && mcpAll) params.set('all', '1');
      params.set('cursor', pageData.nextCursor);
      const res = await getJson<MarketplacePageData>(`/api/marketplace/mcp?${params.toString()}`);
      setItems((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...res.items.filter((item) => !seen.has(item.id))];
      });
      setPageData((prev) => prev ? { ...prev, nextCursor: res.nextCursor, warnings: res.warnings, cachedAt: res.cachedAt } : res);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setLoadingMore(false);
    }
  };

  const chooseMethod = (item: MarketplaceMcpItem, id: string) => {
    setMethodId(id);
    const method = item.methods.find((m) => m.id === id) ?? item.methods[0];
    setEnvValues(Object.fromEntries((method.envVars ?? []).map((v) => [v.name, v.defaultValue ?? ''])));
    setHeaderValues(Object.fromEntries((method.headers ?? []).map((h) => [h.name, h.value ?? ''])));
    setInstallError('');
  };

  const openItem = (item: MarketplaceItem) => {
    setSelected(item);
    setInstallError('');
    setConfirmUninstall(false);
    if (item.kind === 'mcp') {
      const initialMethodId = item.installed && item.installedMethodId && item.methods.some((m) => m.id === item.installedMethodId) ? item.installedMethodId : item.methods[0].id;
      setMethodId(initialMethodId);
      const method = item.methods.find((m) => m.id === initialMethodId) ?? item.methods[0];
      setEnvValues(Object.fromEntries((method.envVars ?? []).map((v) => [v.name, item.installedValues?.env?.[v.name] ?? v.defaultValue ?? ''])));
      setHeaderValues(Object.fromEntries((method.headers ?? []).map((h) => [h.name, item.installedValues?.headers?.[h.name] ?? h.value ?? ''])));
    }
  };

  const applyItemUpdate = (itemId: string, patch: Partial<MarketplaceItem>) => {
    setItems((prev) => prev.map((item) => item.id === itemId ? { ...item, ...patch } as MarketplaceItem : item));
    setSelected((prev) => prev && prev.id === itemId ? { ...prev, ...patch } as MarketplaceItem : prev);
  };

  const installSelected = async () => {
    if (!selected || installing) return;
    setInstalling(true);
    setInstallError('');
    try {
      const res = await postJson<InstallResponse>('/api/marketplace/install', {
        itemId: selected.id,
        methodId: selected.kind === 'mcp' ? methodId : undefined,
        values: selected.kind === 'mcp' ? { env: envValues, headers: headerValues } : undefined,
      });
      const patch: Partial<MarketplaceItem> = {
        installed: true, installId: res.record.installId, installedVersion: res.record.version, installedAt: res.record.installedAt,
        updateAvailable: false,
        ...(selected.kind === 'mcp' ? { installedMethodId: methodId, installedValues: { env: { ...envValues }, headers: { ...headerValues } } } : {}),
      };
      applyItemUpdate(selected.id, patch);
      setConfirmUninstall(false);
      await refreshConfig();
      if (cwd) await loadContext(cwd);
      toast(t('marketplace.installedToast', { name: selected.title || selected.name }), 'success');
      if (res.warnings?.length) toast(res.warnings.join(' · '), 'info');
    } catch (err) {
      setInstallError((err as Error).message);
    } finally {
      setInstalling(false);
    }
  };

  const uninstallSelected = async () => {
    if (!selected || installing) return;
    if (!confirmUninstall) {
      setConfirmUninstall(true);
      return;
    }
    setInstalling(true);
    setInstallError('');
    try {
      await postJson('/api/marketplace/uninstall', { itemId: selected.id });
      applyItemUpdate(selected.id, { installed: false, updateAvailable: false, installedVersion: undefined, installId: undefined, installedMethodId: undefined });
      setConfirmUninstall(false);
      await refreshConfig();
      if (cwd) await loadContext(cwd);
      toast(t('marketplace.uninstalledToast', { name: selected.title || selected.name }), 'success');
    } catch (err) {
      setInstallError((err as Error).message);
    } finally {
      setInstalling(false);
    }
  };

  const categories: MarketplaceCategory[] = pageData?.categories ?? [];
  const canLoadMore = tab === 'mcp' && Boolean(pageData?.nextCursor);
  const skeletonCount = 9;
  const mcpSelected = selected?.kind === 'mcp' ? selected : null;
  const selectedMethod = mcpSelected ? (mcpSelected.methods.find((m) => m.id === methodId) ?? mcpSelected.methods[0]) : undefined;
  const SelectedIcon = selected ? displayKindIcon(selected.kind) : Store;

  return (
    <div className="mkt-page">
      <div className="mkt-inner">
        <header className="mkt-head">
          <div className="mkt-head-copy">
            <div className="mkt-kicker"><span className="mkt-kicker-line" />{t('marketplace.kicker')}</div>
            <h1 className="mkt-title">{t('marketplace.title')}</h1>
            <p className="mkt-sub">{t('marketplace.subtitle')}</p>
          </div>
          <div className="mkt-head-side">
            <div className="mkt-open-badge"><span className="mkt-live-dot" /><Globe size={13} /><span>{t('marketplace.openSources')}</span></div>
            <button type="button" className="btn btn-secondary btn-sm mkt-refresh" onClick={() => void refreshCatalog()} disabled={refreshing || loading}>
              {refreshing ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
              {t('marketplace.refresh')}
            </button>
          </div>
        </header>

        <div className="mkt-tabs" role="tablist" aria-label={t('marketplace.title')}>
          {TABS.map(({ id, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`mkt-tab ${tab === id ? 'is-active' : ''}`}
              onClick={() => { if (tab !== id) { setSelected(null); setTab(id); setQueryInput(''); setQuery(''); } }}
            >
              <span className="mkt-tab-icon"><Icon size={16} /></span>
              <span className="mkt-tab-text">
                <strong>{t(`marketplace.tab.${id}`)}</strong>
                <em>{t(`marketplace.tabHint.${id}`)}</em>
              </span>
              <span className="mkt-tab-count">{typeof tabTotals[id] === 'number' ? tabTotals[id] : '·'}</span>
            </button>
          ))}
        </div>

        <div className="mkt-toolbar">
          <div className="mkt-search">
            <Search size={16} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              value={queryInput}
              onChange={(event) => setQueryInput(event.target.value)}
              placeholder={t(`marketplace.search.${tab}`)}
              aria-label={t('marketplace.searchAria')}
              spellCheck={false}
              autoComplete="off"
            />
            {queryInput && (
              <button type="button" className="mkt-search-clear" onClick={() => { setQueryInput(''); searchRef.current?.focus(); }} aria-label={t('marketplace.searchClear')}><X size={14} /></button>
            )}
            {!queryInput && <kbd className="mkt-search-kbd">/</kbd>}
          </div>
          <label className={`mkt-installed-filter ${installedOnly ? 'is-on' : ''}`}>
            <input type="checkbox" checked={installedOnly} onChange={(event) => setInstalledOnly(event.target.checked)} />
            <Check size={13} aria-hidden="true" />
            <span>{t('marketplace.onlyInstalled')}</span>
          </label>
        </div>

        {categories.length > 0 && (
          <div className="mkt-category-row" role="group" aria-label={t('marketplace.categories')}>
            <button type="button" className={`mkt-category ${category === 'all' ? 'is-active' : ''}`} onClick={() => setCategory('all')}>
              {t('marketplace.allCategories')}
            </button>
            {categories.slice(0, 11).map((entry) => (
              <button type="button" key={entry.id} className={`mkt-category ${category === entry.id ? 'is-active' : ''}`} onClick={() => setCategory(entry.id)}>
                {categoryLabel(entry.id, locale)}<span>{entry.count}</span>
              </button>
            ))}
          </div>
        )}

        <div className="mkt-statusline">
          <div className="mkt-status-copy">
            {tab === 'mcp' && !query && !mcpAll && <span className="mkt-context-note">{t('marketplace.featuredNote')}</span>}
            {tab === 'mcp' && (query || mcpAll) && <span className="mkt-context-note">{mcpAll && !query ? t('marketplace.registryAllNote') : t('marketplace.searchNote')}</span>}
            {tab === 'skill' && <span className="mkt-context-note">{t('marketplace.skillsSourceNote')}</span>}
            {tab === 'plugin' && <span className="mkt-context-note">{t('marketplace.pluginsSourceNote')}</span>}
          </div>
          <div className="mkt-status-right">
            {pageData?.sources?.length ? (
              <span className="mkt-source-links">
                {pageData.sources.slice(0, 4).map((source) => (
                  <a key={source.id} href={source.url} target="_blank" rel="noreferrer noopener" title={source.label}>{source.label}<ExternalLink size={10} /></a>
                ))}
              </span>
            ) : null}
            {!loading && !error && <span className="mkt-count-badge">{t('marketplace.found', { n: tab === 'plugin' && pageData?.total !== undefined ? pageData.total : pageData?.total ?? items.length })}</span>}
          </div>
        </div>

        {pageData?.warnings && pageData.warnings.length > 0 && (
          <div className="mkt-warning-row" role="status">
            <TriangleAlert size={14} />
            <span>{pageData.warnings.join(' · ')}</span>
          </div>
        )}
        {pageData?.sources && pageData.sources.length > 0 && (
          <div className="mkt-source-strip" aria-label={t('marketplace.sourcesAria')}>
            <span className="mkt-source-strip-label">{t('marketplace.sourcesLabel')}</span>
            {pageData.sources.map((source) => (
              <a key={source.id} className="mkt-source-chip" href={source.url} target="_blank" rel="noreferrer noopener">{source.label}<ExternalLink size={11} /></a>
            ))}
          </div>
        )}

        {error ? (
          <div className="mkt-error-state" role="alert">
            <span className="mkt-error-icon"><TriangleAlert size={22} /></span>
            <h2>{t('marketplace.errorTitle')}</h2>
            <p>{error}</p>
            <button type="button" className="btn btn-secondary" onClick={() => setRefreshTick((n) => n + 1)}><RotateCw size={14} /> {t('marketplace.retry')}</button>
          </div>
        ) : loading && items.length === 0 ? (
          <div className="mkt-grid" aria-busy="true" aria-label={t('marketplace.loading')}>
            {Array.from({ length: skeletonCount }).map((_, index) => (
              <div className="mkt-card mkt-skeleton" key={index}><span className="mkt-skeleton-icon" /><span className="mkt-skeleton-line is-title" /><span className="mkt-skeleton-line" /><span className="mkt-skeleton-line is-short" /></div>
            ))}
          </div>
        ) : items.length === 0 ? (
          <div className="mkt-empty-state">
            <span className="mkt-empty-icon"><Store size={24} /></span>
            <h2>{installedOnly ? t('marketplace.emptyInstalledTitle') : t('marketplace.emptyTitle')}</h2>
            <p>{installedOnly ? t('marketplace.emptyInstalledDesc') : t('marketplace.emptyDesc')}</p>
            {installedOnly ? (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setInstalledOnly(false)}>{t('marketplace.showAll')}</button>
            ) : query ? (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setQueryInput(''); setQuery(''); }}>{t('marketplace.clearSearch')}</button>
            ) : null}
          </div>
        ) : (
          <>
            <div className="mkt-grid">
              {items.map((item) => (
                <MarketplaceCard key={item.id} item={item} locale={locale} onOpen={() => openItem(item)} />
              ))}
            </div>
            {tab === 'mcp' && (
              <div className="mkt-more-row">
                {!query && !mcpAll && (
                  <button type="button" className="btn btn-secondary" onClick={() => setMcpAll(true)}>
                    <Globe size={15} /> {t('marketplace.showAllRegistry')}
                  </button>
                )}
                {!query && mcpAll && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMcpAll(false)}>{t('marketplace.backToFeatured')}</button>
                )}
                {canLoadMore && (
                  <button type="button" className="btn btn-secondary" onClick={() => void loadMore()} disabled={loadingMore}>
                    {loadingMore ? <Loader2 size={15} className="spin" /> : <Download size={15} />}
                    {loadingMore ? t('marketplace.loadingMore') : t('marketplace.loadMore')}
                  </button>
                )}
              </div>
            )}
            {tab === 'plugin' && pageData?.pages && pageData.pages > 1 && (
              <div className="mkt-pagination">
                <button type="button" className="btn btn-secondary btn-sm" disabled={(pageData.page ?? 1) <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}><ChevronLeft size={15} /> {t('marketplace.prev')}</button>
                <span>{t('marketplace.pageOf', { page: pageData.page ?? 1, pages: pageData.pages })}</span>
                <button type="button" className="btn btn-secondary btn-sm" disabled={(pageData.page ?? 1) >= pageData.pages} onClick={() => setPage((p) => p + 1)}>{t('marketplace.next')} <ChevronRight size={15} /></button>
              </div>
            )}
          </>
        )}
      </div>

      {selected && (
        <div className={`mkt-drawer-layer ${installing ? 'is-busy' : ''}`} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !installing) setSelected(null); }}>
          <aside className="mkt-drawer" role="dialog" aria-modal="true" aria-label={selected.title || selected.name}>
            <div className="mkt-drawer-head">
              <div className={`mkt-drawer-icon kind-${selected.kind}`}><SelectedIcon size={19} /></div>
              <div className="mkt-drawer-title">
                <span className="mkt-drawer-kicker">{kindLabel(selected.kind, locale)} · {selected.source}</span>
                <h2>{selected.title || selected.name}</h2>
                <span className="mkt-drawer-sub">{selected.author || '—'}{selected.kind === 'mcp' ? ` · v${selected.version}` : ''}</span>
              </div>
              <button type="button" className="icon-btn mkt-drawer-close" onClick={() => setSelected(null)} disabled={installing} aria-label={t('marketplace.drawer.close')}><X size={18} /></button>
            </div>

            <div className="mkt-drawer-body">
              {selected.installed && (
                <div className="mkt-installed-box">
                  <span className="mkt-installed-icon"><CheckCircle2 size={16} /></span>
                  <div>
                    <strong>{t('marketplace.drawer.installedTitle')}</strong>
                    <span>{t('marketplace.drawer.installedMeta', { id: selected.installId || '—', version: selected.installedVersion || '—' })}</span>
                    {selected.updateAvailable && <em>{t('marketplace.drawer.updateAvailable')}</em>}
                  </div>
                  <span className={`mkt-status-badge ${selected.updateAvailable ? 'is-update' : 'is-installed'}`}>{selected.updateAvailable ? t('marketplace.updateBadge') : t('marketplace.installedBadge')}</span>
                </div>
              )}

              <div className="mkt-drawer-section">
                <div className="mkt-drawer-label">{t('marketplace.drawer.about')}</div>
                <p className="mkt-drawer-description">{selected.description}</p>
                {selected.kind === 'skill' && selected.snippet && (
                  <blockquote className="mkt-skill-snippet">{selected.snippet}</blockquote>
                )}
              </div>

              <div className="mkt-drawer-facts">
                <div><span>{t('marketplace.drawer.source')}</span><strong>{selected.source}</strong></div>
                {selected.category && <div><span>{t('marketplace.drawer.category')}</span><strong>{categoryLabel(selected.category, locale)}</strong></div>}
                {selected.author && <div><span>{t('marketplace.drawer.author')}</span><strong>{selected.author}</strong></div>}
                {selected.kind === 'mcp' && <div><span>{t('marketplace.drawer.version')}</span><strong>{selected.version}</strong></div>}
                {selected.kind === 'plugin' && (selected.installedVersion || selected.versionText) && <div><span>{t('marketplace.drawer.version')}</span><strong>{selected.installedVersion || selected.versionText}</strong></div>}
                {selected.kind === 'skill' && selected.folder && <div><span>{t('marketplace.drawer.folder')}</span><strong>{selected.folder}</strong></div>}
              </div>

              {(selected.homepage || selected.repository || selected.sourceUrl) && (
                <div className="mkt-drawer-links">
                  {selected.homepage && <a href={selected.homepage} target="_blank" rel="noreferrer noopener"><Globe size={13} /> {t('marketplace.drawer.website')} <ExternalLink size={11} /></a>}
                  {selected.repository && selected.repository !== selected.homepage && <a href={selected.repository} target="_blank" rel="noreferrer noopener"><Puzzle size={13} /> {t('marketplace.drawer.repository')} <ExternalLink size={11} /></a>}
                  {selected.sourceUrl && <a href={selected.sourceUrl} target="_blank" rel="noreferrer noopener"><Store size={13} /> {t('marketplace.drawer.catalog')} <ExternalLink size={11} /></a>}
                </div>
              )}

              {selected.kind === 'mcp' && selectedMethod && (
                <div className="mkt-drawer-section mkt-install-section">
                  <div className="mkt-drawer-label">{t('marketplace.drawer.installMethod')}</div>
                  <div className="mkt-method-list">
                    {selected.methods.map((method) => (
                      <label key={method.id} className={`mkt-method ${method.id === selectedMethod.id ? 'is-selected' : ''}`}>
                        <input type="radio" name="mkt-method" checked={method.id === selectedMethod.id} onChange={() => chooseMethod(selected, method.id)} />
                        <span className="mkt-method-radio" aria-hidden="true" />
                        <span className="mkt-method-copy">
                          <strong>{method.label}</strong>
                          <em>{method.description}</em>
                        </span>
                        <span className="mkt-method-runtime">{methodSummary(method, locale)}</span>
                      </label>
                    ))}
                  </div>
                  {selectedMethod.requirements?.length ? (
                    <div className="mkt-requirements"><span>{t('marketplace.drawer.requirements')}:</span>{selectedMethod.requirements.map((req) => <code key={req}>{req}</code>)}</div>
                  ) : null}
                  {selectedMethod.envVars && selectedMethod.envVars.length > 0 && (
                    <div className="mkt-fields">
                      <div className="mkt-fields-head"><span className="mkt-drawer-label">{t('marketplace.drawer.env')}</span><span>{t('marketplace.drawer.envHint')}</span></div>
                      {selectedMethod.envVars.map((env) => (
                        <label className="mkt-field" key={env.name}>
                          <span className="mkt-field-label"><code>{env.name}</code>{env.required && <em>{t('marketplace.drawer.required')}</em>}{env.secret && <i>{t('marketplace.drawer.secret')}</i>}</span>
                          <input
                            className="input input-mono input-sm" type={env.secret ? 'password' : 'text'} value={envValues[env.name] ?? ''}
                            onChange={(event) => setEnvValues((prev) => ({ ...prev, [env.name]: event.target.value }))}
                            placeholder={env.placeholder || env.defaultValue || env.description || env.name} spellCheck={false} autoComplete="off"
                          />
                          {env.description && <span className="mkt-field-help">{env.description}</span>}
                        </label>
                      ))}
                    </div>
                  )}
                  {selectedMethod.headers && selectedMethod.headers.length > 0 && (
                    <div className="mkt-fields">
                      <div className="mkt-fields-head"><span className="mkt-drawer-label">{t('marketplace.drawer.headers')}</span><span>{t('marketplace.drawer.headersHint')}</span></div>
                      {selectedMethod.headers.map((header) => (
                        <label className="mkt-field" key={header.name}>
                          <span className="mkt-field-label"><code>{header.name}</code>{header.required && <em>{t('marketplace.drawer.required')}</em>}{header.secret && <i>{t('marketplace.drawer.secret')}</i>}</span>
                          <input
                            className="input input-mono input-sm" type={header.secret ? 'password' : 'text'} value={headerValues[header.name] ?? ''}
                            onChange={(event) => setHeaderValues((prev) => ({ ...prev, [header.name]: event.target.value }))}
                            placeholder={header.placeholder || header.value || header.description || header.name} spellCheck={false} autoComplete="off"
                          />
                          {header.description && <span className="mkt-field-help">{header.description}</span>}
                        </label>
                      ))}
                    </div>
                  )}
                  {!(selectedMethod.envVars?.length) && !(selectedMethod.headers?.length) && (
                    <p className="mkt-drawer-note">{t('marketplace.drawer.noOptions')}</p>
                  )}
                  <p className="mkt-drawer-note">{t('marketplace.drawer.afterInstallMCP')}</p>
                </div>
              )}
              {selected.kind === 'skill' && (
                <div className="mkt-drawer-section">
                  <div className="mkt-drawer-label">{t('marketplace.drawer.howItWorks')}</div>
                  <p className="mkt-drawer-note">{t('marketplace.drawer.skillInstallHint')}</p>
                </div>
              )}
              {selected.kind === 'plugin' && (
                <div className="mkt-drawer-section">
                  <div className="mkt-drawer-label">{t('marketplace.drawer.howItWorks')}</div>
                  <p className="mkt-drawer-note">{t('marketplace.drawer.pluginHint')}</p>
                </div>
              )}
              {installError && <div className="mkt-install-error" role="alert"><TriangleAlert size={15} /><span>{installError}</span></div>}
            </div>

            <div className="mkt-drawer-foot">
              {selected.installed && (
                <button type="button" className={`btn btn-sm ${confirmUninstall ? 'btn-danger' : 'btn-ghost btn-danger-text'}`} disabled={installing} onClick={() => void uninstallSelected()}>
                  {installing && confirmUninstall ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                  {confirmUninstall ? t('marketplace.uninstallConfirm') : t('marketplace.uninstall')}
                </button>
              )}
              <div className="mkt-drawer-foot-right">
                {selected.kind === 'mcp' && selected.methods.length > 1 && !selected.installed && <span className="mkt-foot-hint">{selectedMethod?.label}</span>}
                <button type="button" className="btn btn-primary" disabled={installing} onClick={() => void installSelected()}>
                  {installing ? <Loader2 size={15} className="spin" /> : selected.installed ? (selected.updateAvailable ? <RotateCw size={15} /> : <RefreshCw size={15} />) : <Download size={15} />}
                  {installing ? t('marketplace.installing') : selected.installed ? (selected.updateAvailable ? t('marketplace.update') : t('marketplace.reinstall')) : t('marketplace.install')}
                </button>
              </div>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}

function MarketplaceCard({ item, locale, onOpen }: { item: MarketplaceItem; locale: string; onOpen: () => void }) {
  const { t } = useI18n();
  const Icon = displayKindIcon(item.kind);
  return (
    <button type="button" className={`mkt-card kind-${item.kind} ${item.installed ? 'is-installed' : ''}`} onClick={onOpen} aria-label={`${item.title || item.name} — ${t('marketplace.openDetails')}`}>
      <div className="mkt-card-top">
        <span className={`mkt-card-icon kind-${item.kind}`}>
          {item.kind === 'mcp' && item.icon ? (
            <img src={item.icon} alt="" loading="lazy" onError={(event) => { event.currentTarget.style.display = 'none'; }} />
          ) : null}
          <Icon size={18} />
        </span>
        <div className="mkt-card-badges">
          {item.installed && <span className={`mkt-badge is-installed ${item.updateAvailable ? 'is-update' : ''}`}><Check size={11} />{item.updateAvailable ? t('marketplace.updateBadge') : t('marketplace.installedBadge')}</span>}
          {item.category && <span className="mkt-badge is-category">{categoryLabel(item.category, locale)}</span>}
        </div>
      </div>
      <div className="mkt-card-title">
        <strong>{item.title || item.name}</strong>
        {item.title && item.title !== item.name && item.kind !== 'skill' && <span>{item.name}</span>}
      </div>
      <p className="mkt-card-desc">{item.description}</p>
      <div className="mkt-card-foot">
        <span className="mkt-card-source">{item.kind === 'mcp' ? (item.author || 'MCP Registry') : item.kind === 'skill' ? item.source : (item.author || item.source)}</span>
        <span className="mkt-card-method">
          {item.kind === 'mcp' ? methodSummary(item.methods[0], locale) : item.kind === 'skill' ? (item.versionText || 'SKILL.md') : (item.category ? categoryLabel(item.category, locale) : 'plugin')}
        </span>
        <span className="mkt-card-arrow"><ChevronRight size={15} /></span>
      </div>
    </button>
  );
}
