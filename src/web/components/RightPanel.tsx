import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AudioLines,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDot,
  Clock3,
  Code2,
  Copy,
  Download,
  File,
  FileCode2,
  FileImage,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  GitFork,
  Info,
  Loader2,
  PanelRightClose,
  Play,
  RefreshCw,
  Settings2,
  Terminal,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { FileNode, GitFileChange, GitStatus } from '../../core/types';
import { useAppStore, type RightTab } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { getJson, mediaUrl, postJson, type FileResponse, type GitDiffResponse, type TerminalResponse } from '../lib/api';
import { basename, formatBytes, formatTokens, languageFromFilename, shortPath } from '../lib/format';
import { DiffView } from './DiffView';
import { Modal } from './Modal';
import { modeIcon } from './ModeControl';
import { toolTitle } from './ToolCard';

const TerminalTab = lazy(() => import('./TerminalTab'));

const TABS: Array<{ id: RightTab; icon: LucideIcon }> = [
  { id: 'overview', icon: CircleDot },
  { id: 'files', icon: FolderOpen },
  { id: 'git', icon: GitBranch },
  { id: 'console', icon: Terminal },
];

function joinCwd(cwd: string, rel: string): string {
  if (!rel) return cwd;
  const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
  if (sep === '\\') return `${cwd.replace(/[\\/]+$/, '')}\\${rel.replace(/\//g, '\\')}`;
  return `${cwd.replace(/\/+$/, '')}/${rel}`;
}

export function RightPanel() {
  const { t } = useI18n();
  const prefs = useAppStore((s) => s.prefs);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const rightTab = useAppStore((s) => s.rightTab);
  const setRightTab = useAppStore((s) => s.setRightTab);
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const cwd = session?.cwd || workspaces?.current || '';
  const [terminalMounted, setTerminalMounted] = useState(false);
  useEffect(() => {
    if (rightTab === 'console') setTerminalMounted(true);
  }, [rightTab]);
  const close = () => updatePrefs({ rightPanelOpen: false });
  useEffect(() => {
    const onTab = (event: Event) => {
      const tab = (event as CustomEvent<string>).detail as RightTab;
      if (TABS.some((x) => x.id === tab)) setRightTab(tab);
    };
    window.addEventListener('codeskal:right-tab', onTab);
    return () => window.removeEventListener('codeskal:right-tab', onTab);
  }, [setRightTab]);

  return (
    <>
      <div className={`right-scrim ${prefs.rightPanelOpen ? 'is-visible' : ''}`} onClick={close} aria-hidden="true" />
      <aside className={`right-panel ${prefs.rightPanelOpen ? 'is-open' : 'is-closed'}`} aria-label={t('topbar.togglePanel')}>
        <header className="right-tabs" role="tablist" aria-label="Инспектор сессии">
          {TABS.map(({ id, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={rightTab === id}
              className={`right-tab ${rightTab === id ? 'is-active' : ''}`}
              onClick={() => setRightTab(id)}
            >
              <Icon size={14} />
              <span>{t(`panel.tabs.${id}`)}</span>
            </button>
          ))}
          <button type="button" className="icon-btn right-close" onClick={close} aria-label={t('topbar.togglePanel')} title={t('topbar.togglePanel')}>
            <PanelRightClose size={16} />
          </button>
        </header>
        <div className={`right-body tab-${rightTab}`} role="tabpanel">
          {rightTab === 'overview' && <div className="rp-pane is-active"><OverviewTab /></div>}
          {rightTab === 'files' && <div className="rp-pane is-active"><FilesTab /></div>}
          {rightTab === 'git' && <div className="rp-pane is-active"><GitTab /></div>}
          {terminalMounted && (
            <div className={`rp-pane ${rightTab === 'console' ? 'is-active' : ''}`}>
              <Suspense fallback={<div className="rp-loading"><Loader2 size={15} className="spin" /> {t('common.loading')}</div>}>
                <TerminalTab active={rightTab === 'console'} cwd={cwd} />
              </Suspense>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}

function SectionTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="rp-section-head">
      <h3>{children}</h3>
      {action}
    </div>
  );
}

function OverviewTab() {
  const { t, locale, modeLabel } = useI18n();
  const navigate = useNavigate();
  const context = useAppStore((s) => s.context);
  const config = useAppStore((s) => s.config);
  const session = useAppStore((s) => s.session);
  const plan = useAppStore((s) => s.plan);
  const liveUsage = useAppStore((s) => s.liveUsage);
  const selectedMode = useAppStore((s) => s.selectedMode);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const gitStatus = useAppStore((s) => s.gitStatus);
  const forkSession = useAppStore((s) => s.forkSession);
  const toast = useAppStore((s) => s.toast);
  const cwd = session?.cwd || useAppStore.getState().workspaces?.current || '';
  const mode = context?.modes.find((m) => m.id === (session?.mode || selectedMode));
  const usage = liveUsage || session?.meta.usage;
  const done = plan.filter((p) => p.status === 'done').length;
  const progress = plan.length ? done / plan.length : 0;
  const profile = config?.profiles[session?.provider || config.provider];
  const Icon = modeIcon(mode?.id || selectedMode, mode?.icon);

  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(cwd);
      toast(t('common.pathCopied'), 'success');
    } catch {
      toast(t('errors.copyFailed'), 'error');
    }
  };

  return (
    <div className="rp-stack">
      <section className="rp-section">
        <SectionTitle action={plan.length > 0 ? <span className="rp-count">{t('panel.planProgress', { done, total: plan.length })}</span> : undefined}>
          {t('panel.plan')}
        </SectionTitle>
        {plan.length === 0 ? (
          <p className="rp-hint">{t('panel.planEmpty')}</p>
        ) : (
          <div className="rp-plan">
            <div className="plan-progress" aria-hidden="true"><span style={{ width: `${Math.round(progress * 100)}%` }} /></div>
            <ol className="plan-list">
              {plan.map((item) => (
                <li key={item.id} className={`plan-item status-${item.status}`}>
                  {item.status === 'done' ? <CheckCircle2 size={16} /> : item.status === 'in_progress' ? <Loader2 size={16} className="spin" /> : <Circle size={16} />}
                  <span>{item.title}</span>
                </li>
              ))}
            </ol>
          </div>
        )}
      </section>

      <section className="rp-section">
        <SectionTitle>{t('panel.context')}</SectionTitle>
        <dl className="rp-facts">
          <div className="rp-fact">
            <dt><Folder size={14} /> {t('panel.workspace')}</dt>
            <dd>
              <span className="rp-fact-strong">{basename(cwd) || '—'}</span>
              <span className="rp-fact-path" title={cwd}>{shortPath(cwd, 34)}</span>
            </dd>
          </div>
          <div className="rp-fact">
            <dt><Code2 size={14} /> {t('panel.model')}</dt>
            <dd>
              <span className="rp-fact-strong">{selectedModel || profile?.model || '—'}</span>
              <span className="rp-fact-path">{profile?.name || ''}</span>
            </dd>
          </div>
          <div className="rp-fact">
            <dt><Icon size={14} /> {t('panel.mode')}</dt>
            <dd>
              <span className="rp-fact-strong">{mode ? modeLabel(mode) : selectedMode}</span>
              <span className="rp-fact-path">{mode ? `${mode.name} · ${t(`mode.perm.${mode.permission}`)}` : ''}</span>
            </dd>
          </div>
          <div className="rp-fact">
            <dt><FileText size={14} /> {t('panel.rules')}</dt>
            <dd>
              {context?.instructions.length ? (
                <span className="rp-fact-chips">{context.instructions.slice(0, 4).map((name) => <span className="mini-chip" key={name}>{basename(name)}</span>)}</span>
              ) : (
                <span className="rp-fact-muted">{t('panel.noRules')}</span>
              )}
            </dd>
          </div>
          <div className="rp-fact">
            <dt><FileCode2 size={14} /> {t('panel.skills')}</dt>
            <dd>
              {context?.skills.length ? (
                <span className="rp-fact-chips">{context.skills.slice(0, 5).map((skill) => <span className="mini-chip" key={skill.name}>{skill.name}</span>)}</span>
              ) : (
                <span className="rp-fact-muted">{t('panel.noSkills')}</span>
              )}
            </dd>
          </div>
          <div className="rp-fact">
            <dt><GitBranch size={14} /> {t('panel.git')}</dt>
            <dd>
              {gitStatus?.isRepo ? (
                <span className="rp-fact-chips">
                  <span className="mini-chip mono">{gitStatus.branch || 'HEAD'}</span>
                  <span className={`mini-chip ${gitStatus.files.length ? 'chip-warn' : ''}`}>{gitStatus.files.length ? t('panel.changes', { n: gitStatus.files.length }) : t('panel.clean')}</span>
                </span>
              ) : (
                <span className="rp-fact-muted">{t('panel.notRepo')}</span>
              )}
            </dd>
          </div>
        </dl>
      </section>

      <section className="rp-section">
        <SectionTitle>{t('panel.usage')}</SectionTitle>
        {!usage || (!usage.inputTokens && !usage.outputTokens) ? (
          <p className="rp-hint">{t('panel.usageEmpty')}</p>
        ) : (
          <div className="rp-usage">
            <div className="usage-total">
              <span className="usage-total-value">{formatTokens(usage.totalTokens || usage.inputTokens + usage.outputTokens)}</span>
              <span className="usage-total-label">{t('common.tokens')}</span>
            </div>
            <div className="usage-trail">
              <span>{t('panel.usageTotal')}: {formatTokens(usage.totalTokens || usage.inputTokens + usage.outputTokens)}</span>
            </div>
            <div className="usage-bar" aria-hidden="true">
              <span className="usage-bar-in" style={{ flexGrow: Math.max(1, usage.inputTokens) }} />
              <span className="usage-bar-out" style={{ flexGrow: Math.max(1, usage.outputTokens) }} />
            </div>
            <div className="usage-legend">
              <span><i className="legend-dot dot-in" /> {t('panel.usageInput')} <b>{formatTokens(usage.inputTokens)}</b></span>
              <span><i className="legend-dot dot-out" /> {t('panel.usageOutput')} <b>{formatTokens(usage.outputTokens)}</b></span>
              {!!usage.cachedTokens && <span><i className="legend-dot dot-cache" /> {t('panel.usageCached')} <b>{formatTokens(usage.cachedTokens)}</b></span>}
            </div>
          </div>
        )}
      </section>

      <section className="rp-section">
        <SectionTitle>{t('panel.quick')}</SectionTitle>
        <div className="rp-quick-grid">
          <button type="button" className="rp-quick-btn" disabled={!session} onClick={async () => { const fork = await forkSession(); if (fork) { await useAppStore.getState().loadSession(fork.id); navigate(`/chat/${fork.id}`); toast(t('chat.branchCreated'), 'success'); } }}>
            <GitFork size={15} /><span>{t('panel.quickFork')}</span>
          </button>
          <a className={`rp-quick-btn ${!session ? 'is-disabled' : ''}`} href={session ? `/api/sessions/${encodeURIComponent(session.id)}/export?format=md` : undefined} download onClick={(e) => { if (!session) e.preventDefault(); }}>
            <Download size={15} /><span>{t('panel.quickExport')}</span>
          </a>
          <button type="button" className="rp-quick-btn" onClick={copyPath}>
            <Copy size={15} /><span>{t('panel.quickCopyPath')}</span>
          </button>
          <button type="button" className="rp-quick-btn" onClick={() => navigate('/settings/agent')}>
            <Settings2 size={15} /><span>{t('panel.quickSettings')}</span>
          </button>
        </div>
      </section>
    </div>
  );
}

function fileIconFor(name: string): { icon: LucideIcon; className: string } {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif'].includes(ext)) return { icon: FileImage, className: 'file-icon-image' };
  if (['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac'].includes(ext)) return { icon: AudioLines, className: 'file-icon-audio' };
  if (['json', 'jsonc', 'lock'].includes(ext)) return { icon: FileJson, className: 'file-icon-json' };
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'cs', 'rb', 'php', 'vue', 'svelte', 'css', 'scss', 'html', 'sh', 'ps1', 'sql'].includes(ext)) return { icon: FileCode2, className: 'file-icon-code' };
  if (['md', 'mdx', 'txt', 'rst', 'adoc'].includes(ext)) return { icon: FileText, className: 'file-icon-text' };
  return { icon: File, className: 'file-icon-default' };
}

function FilesTab() {
  const { t } = useI18n();
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const cwd = session?.cwd || workspaces?.current || '';
  const [childrenMap, setChildrenMap] = useState<Record<string, FileNode[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [rootLoading, setRootLoading] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ node: FileNode; data?: FileResponse; loading: boolean; error?: string } | null>(null);

  const loadDir = useCallback(async (pathKey: string, force = false) => {
    if (!cwd) return;
    if (!force && childrenMap[pathKey]) return;
    setError('');
    if (pathKey === '') setRootLoading(true);
    setLoading((prev) => new Set(prev).add(pathKey));
    try {
      const res = await getJson<{ path: string; nodes: FileNode[] }>(`/api/fs/tree?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(pathKey)}`);
      setChildrenMap((prev) => ({ ...prev, [pathKey]: res.nodes }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRootLoading(false);
      setLoading((prev) => {
        const next = new Set(prev);
        next.delete(pathKey);
        return next;
      });
    }
  }, [cwd, childrenMap]);

  useEffect(() => {
    setChildrenMap({});
    setExpanded(new Set());
    setPreview(null);
    setError('');
    void loadDir('', true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd]);

  const toggleDir = (node: FileNode) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(node.path)) next.delete(node.path);
      else {
        next.add(node.path);
        void loadDir(node.path);
      }
      return next;
    });
  };

  const openFile = async (node: FileNode) => {
    setPreview({ node, loading: true });
    try {
      const data = await getJson<FileResponse>(`/api/fs/file?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(node.path)}`);
      setPreview({ node, data, loading: false });
    } catch (err) {
      setPreview({ node, loading: false, error: (err as Error).message });
    }
  };

  const refresh = () => {
    setChildrenMap({});
    setExpanded(new Set());
    void loadDir('', true);
  };

  const renderNodes = (nodes: FileNode[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      const isDir = node.type === 'directory';
      const isOpen = expanded.has(node.path);
      const isLoading = loading.has(node.path);
      const info = isDir ? null : fileIconFor(node.name);
      const Icon = isDir ? (isOpen ? FolderOpen : Folder) : info!.icon;
      return (
        <div key={node.path} className="ft-node">
          <button
            type="button"
            className={`ft-row ${isDir ? 'is-dir' : 'is-file'}`}
            style={{ paddingLeft: `${10 + depth * 15}px` }}
            onClick={() => (isDir ? toggleDir(node) : void openFile(node))}
            title={node.path}
          >
            <span className="ft-chevron">
              {isDir ? (isLoading ? <Loader2 size={12} className="spin" /> : isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : null}
            </span>
            <Icon size={15} className={isDir ? 'ft-icon-dir' : info!.className} />
            <span className="ft-name">{node.name}</span>
            {node.type === 'file' && node.size !== undefined && <span className="ft-size">{formatBytes(node.size)}</span>}
          </button>
          {isDir && isOpen && (
            <div className="ft-children">
              {childrenMap[node.path]?.length ? renderNodes(childrenMap[node.path], depth + 1) : !isLoading && childrenMap[node.path] ? <div className="ft-empty-dir" style={{ paddingLeft: `${44 + depth * 15}px` }}>∅</div> : null}
            </div>
          )}
        </div>
      );
    });

  return (
    <div className="files-tab">
      <div className="files-head">
        <div className="files-head-text">
          <div className="files-project"><FolderOpen size={14} /> <span>{basename(cwd) || t('panel.filesTitle')}</span></div>
          <div className="files-sub">{t('panel.filesHint')}</div>
        </div>
        <button type="button" className="icon-btn" onClick={refresh} aria-label={t('common.refresh')} title={t('common.refresh')}>
          {rootLoading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
        </button>
      </div>
      {error && <div className="rp-error"><Info size={14} /> {error}</div>}
      <div className="file-tree" role="tree" aria-label={t('panel.filesTitle')}>
        {rootLoading && !childrenMap[''] ? (
          <div className="rp-loading"><Loader2 size={15} className="spin" /> {t('panel.filesLoading')}</div>
        ) : childrenMap[''] && childrenMap[''].length ? (
          renderNodes(childrenMap[''], 0)
        ) : !rootLoading ? (
          <div className="rp-empty"><FolderOpen size={22} /><span>{t('panel.filesEmpty')}</span></div>
        ) : null}
      </div>
      {preview && (
        <FilePreviewModal
          cwd={cwd}
          state={preview}
          onClose={() => setPreview(null)}
          onRetry={() => void openFile(preview.node)}
        />
      )}
    </div>
  );
}

function FilePreviewModal({ cwd, state, onClose, onRetry }: { cwd: string; state: { node: FileNode; data?: FileResponse; loading: boolean; error?: string }; onClose: () => void; onRetry: () => void }) {
  const { t, locale } = useI18n();
  const toast = useAppStore((s) => s.toast);
  const data = state.data;
  const abs = joinCwd(cwd, state.node.path);
  const mime = data?.mimeType || '';
  const isImage = mime.startsWith('image/');
  const isAudio = mime.startsWith('audio/');
  const isVideo = mime.startsWith('video/');
  const lines = data?.content ? data.content.split(/\r?\n/) : [];
  const copy = async () => {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(data.content || abs);
      toast(t('common.copied'), 'success');
    } catch {
      toast(t('errors.copyFailed'), 'error');
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      className="file-preview-modal"
      title={<span className="file-preview-title"><FileCode2 size={16} /> {state.node.name}</span>}
      subtitle={<span className="file-preview-sub"><code>{state.node.path}</code>{data ? ` · ${data.sizeLabel} · ${languageFromFilename(data.name)}` : ''}</span>}
      footer={
        <div className="file-preview-foot">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void navigator.clipboard.writeText(state.node.path).then(() => toast(t('common.pathCopied'), 'success')).catch(() => toast(t('errors.copyFailed'), 'error'))}>
            <Copy size={14} /> {t('common.copyPath')}
          </button>
          {!isImage && !isAudio && !isVideo && data && !data.binary && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copy()}>
              <Copy size={14} /> {t('common.copy')}
            </button>
          )}
          <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>{t('common.close')}</button>
        </div>
      }
    >
      {state.loading ? (
        <div className="rp-loading"><Loader2 size={17} className="spin" /> {t('common.loading')}</div>
      ) : state.error ? (
        <div className="rp-error"><Info size={15} /> {state.error} <button type="button" className="link-btn" onClick={onRetry}>{t('common.retry')}</button></div>
      ) : data ? (
        <div className="file-preview">
          {isImage && <div className="file-preview-media"><img src={mediaUrl(abs)} alt={data.name} /></div>}
          {isAudio && <div className="file-preview-media is-audio"><AudioLines size={32} /><audio controls src={mediaUrl(abs)} /></div>}
          {isVideo && <div className="file-preview-media"><video controls src={mediaUrl(abs)} /></div>}
          {!isImage && !isAudio && !isVideo && (data.binary ? (
            <div className="file-preview-binary"><File size={34} /><p>{locale === 'en' ? 'Binary file — preview is not available as text.' : 'Бинарный файл — текстовый предпросмотр недоступен.'}</p><span>{data.sizeLabel}</span></div>
          ) : (
            <div className="file-preview-code" tabIndex={0}>
              <table>
                <tbody>
                  {lines.map((line, i) => (
                    <tr key={i}>
                      <td className="fp-ln">{i + 1}</td>
                      <td className="fp-code"><code>{line || ' '}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {data.truncated && <div className="fp-truncated">{locale === 'en' ? `Showing the first ${formatBytes(400000)} of ${data.sizeLabel}` : `Показаны первые 400 КБ из ${data.sizeLabel}`}</div>}
            </div>
          ))}
        </div>
      ) : null}
    </Modal>
  );
}

const STATUS_META: Record<string, { letter: string; className: string }> = {
  modified: { letter: 'M', className: 'st-modified' },
  added: { letter: 'A', className: 'st-added' },
  deleted: { letter: 'D', className: 'st-deleted' },
  untracked: { letter: 'U', className: 'st-untracked' },
  renamed: { letter: 'R', className: 'st-renamed' },
  copied: { letter: 'C', className: 'st-renamed' },
  conflicted: { letter: '!', className: 'st-deleted' },
  typechanged: { letter: 'T', className: 'st-modified' },
  changed: { letter: 'M', className: 'st-modified' },
};

function GitTab() {
  const { t, locale } = useI18n();
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const gitStatus = useAppStore((s) => s.gitStatus) as GitStatus | undefined;
  const gitLoading = useAppStore((s) => s.gitLoading);
  const refreshGit = useAppStore((s) => s.refreshGit);
  const toast = useAppStore((s) => s.toast);
  const rightTab = useAppStore((s) => s.rightTab);
  const cwd = session?.cwd || workspaces?.current || '';
  const [selected, setSelected] = useState<GitFileChange | null>(null);
  const [diff, setDiff] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [message, setMessage] = useState('');
  const [committing, setCommitting] = useState(false);
  const [initializing, setInitializing] = useState(false);

  useEffect(() => {
    setSelected(null);
    setDiff('');
    setMessage('');
  }, [cwd]);

  useEffect(() => {
    if (rightTab === 'git') void refreshGit(cwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rightTab, cwd]);

  const loadDiff = async (file: GitFileChange) => {
    setSelected(file);
    setDiff('');
    setDiffError('');
    setDiffLoading(true);
    try {
      const res = await getJson<GitDiffResponse>(`/api/git/diff?cwd=${encodeURIComponent(cwd)}&file=${encodeURIComponent(file.path)}${file.staged ? '&staged=1' : ''}`);
      setDiff(res.diff);
    } catch (error) {
      setDiffError((error as Error).message);
    } finally {
      setDiffLoading(false);
    }
  };

  const init = async () => {
    setInitializing(true);
    try {
      const res = await postJson<{ ok: boolean; output: string }>('/api/git/init', { cwd });
      if (!res.ok) toast(res.output || t('panel.gitInitFailed'), 'error');
      await refreshGit(cwd);
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setInitializing(false);
    }
  };

  const commit = async () => {
    if (!message.trim() || committing) return;
    setCommitting(true);
    try {
      const res = await postJson<{ ok: boolean; output: string; hash?: string; status: GitStatus }>('/api/git/commit', { cwd, message: message.trim() });
      if (res.ok) {
        toast(`${t('panel.gitCommitted')}${res.hash ? ` · ${res.hash}` : ''}`, 'success');
        setMessage('');
        setSelected(null);
        setDiff('');
      } else {
        toast(res.output || t('errors.generic'), 'error');
      }
      await refreshGit(cwd);
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setCommitting(false);
    }
  };

  if (!gitStatus) {
    return <div className="rp-loading"><Loader2 size={16} className="spin" /> {t('common.loading')}</div>;
  }
  if (!gitStatus.isRepo) {
    return (
      <div className="git-tab">
        <div className="git-empty">
          <span className="git-empty-icon"><GitBranch size={24} /></span>
          <h3>{t('panel.gitNotRepo')}</h3>
          <p>{t('panel.gitInitHint')}</p>
          <button type="button" className="btn btn-secondary btn-sm" disabled={initializing} onClick={() => void init()}>
            {initializing ? <Loader2 size={14} className="spin" /> : <GitBranch size={14} />} {t('panel.gitInit')}
          </button>
        </div>
      </div>
    );
  }
  const files = gitStatus.files;
  return (
    <div className="git-tab">
      <div className="git-head">
        <div className="git-branch">
          <GitBranch size={14} />
          <span className="git-branch-name">{gitStatus.branch || 'HEAD'}</span>
          {!!gitStatus.ahead && <span className="git-track">{t('panel.gitAhead', { n: gitStatus.ahead })}</span>}
          {!!gitStatus.behind && <span className="git-track">{t('panel.gitBehind', { n: gitStatus.behind })}</span>}
        </div>
        <button type="button" className="icon-btn" onClick={() => void refreshGit(cwd)} aria-label={t('common.refresh')} title={t('common.refresh')}>
          {gitLoading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
        </button>
      </div>
      {files.length === 0 ? (
        <div className="git-clean">
          <CheckCircle2 size={22} />
          <span>{t('panel.gitClean')}</span>
        </div>
      ) : (
        <>
          <div className="git-files" role="list">
            <div className="git-files-head">{t('panel.changes', { n: files.length })}</div>
            {files.map((file) => {
              const meta = STATUS_META[file.status] || STATUS_META.changed;
              const active = selected?.path === file.path;
              return (
                <button type="button" role="listitem" key={`${file.path}_${file.staged}`} className={`git-file-row ${active ? 'is-active' : ''}`} onClick={() => void loadDiff(file)} title={file.path}>
                  <span className={`git-status-badge ${meta.className}`}>{meta.letter}</span>
                  <span className="git-file-name">{file.path}</span>
                  <span className={`git-stage-mark ${file.staged ? 'is-staged' : ''}`} title={file.staged ? t('panel.gitStaged') : t('panel.gitUnstaged')}>{file.staged ? t('panel.gitStaged') : t('panel.gitUnstaged')}</span>
                </button>
              );
            })}
          </div>
          {selected && (
            <div className="git-diff">
              <div className="git-diff-head">
                <span className="git-diff-title"><DiffIcon /> {t('panel.gitDiffTitle')} · <code>{selected.path}</code></span>
                <button type="button" className="icon-btn icon-btn-sm" onClick={() => { setSelected(null); setDiff(''); }} aria-label={t('panel.gitHideDiff')} title={t('panel.gitHideDiff')}><X size={14} /></button>
              </div>
              {diffLoading ? (
                <div className="rp-loading"><Loader2 size={15} className="spin" /> {t('common.loading')}</div>
              ) : diffError ? (
                <div className="rp-error"><Info size={14} /> {diffError}</div>
              ) : diff.trim() ? (
                <DiffView diff={diff} maxLines={420} compact />
              ) : (
                <div className="rp-hint">{t('panel.gitDiffEmpty')}</div>
              )}
            </div>
          )}
          <form className="git-commit" onSubmit={(event) => { event.preventDefault(); void commit(); }}>
            <label htmlFor="git-commit-message" className="field-label">{t('panel.gitCommitPlaceholder')}</label>
            <textarea
              id="git-commit-message"
              className="input git-commit-input"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              placeholder={t('panel.gitCommitPlaceholder')}
              rows={2}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void commit();
                }
              }}
            />
            <button type="submit" className="btn btn-primary btn-sm git-commit-btn" disabled={!message.trim() || committing}>
              {committing ? <Loader2 size={14} className="spin" /> : <Check size={14} />} {committing ? t('panel.gitCommitting') : t('panel.gitCommit')}
            </button>
          </form>
        </>
      )}
    </div>
  );
}

function DiffIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M5 2v12M11 2v12M2 6h6M8 10h6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

interface ConsoleEntry {
  id: string;
  command: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  running?: boolean;
  error?: string;
}

const CONSOLE_HISTORY_KEY = 'codeskal.console.history.v1';

function ConsoleTab() {
  const { t, locale } = useI18n();
  const session = useAppStore((s) => s.session);
  const workspaces = useAppStore((s) => s.workspaces);
  const refreshGit = useAppStore((s) => s.refreshGit);
  const cwd = session?.cwd || workspaces?.current || '';
  const [entries, setEntries] = useState<ConsoleEntry[]>([]);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [history, setHistory] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(CONSOLE_HISTORY_KEY) || '[]') as string[];
    } catch {
      return [];
    }
  });
  const [historyIndex, setHistoryIndex] = useState(-1);
  const outputRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setEntries([]);
    setInput('');
    setHistoryIndex(-1);
  }, [cwd]);

  useEffect(() => {
    const el = outputRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries]);

  const run = async () => {
    const command = input.trim();
    if (!command || running || !cwd) return;
    const id = `cmd_${Date.now()}`;
    setEntries((prev) => [...prev, { id, command, running: true }]);
    setInput('');
    setRunning(true);
    const nextHistory = [command, ...history.filter((h) => h !== command)].slice(0, 60);
    setHistory(nextHistory);
    setHistoryIndex(-1);
    try {
      localStorage.setItem(CONSOLE_HISTORY_KEY, JSON.stringify(nextHistory));
    } catch {
      // ignore
    }
    try {
      const res = await postJson<TerminalResponse>('/api/terminal/run', { cwd, command });
      setEntries((prev) => prev.map((e) => (e.id === id ? { ...e, running: false, stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode, timedOut: res.timedOut, durationMs: res.durationMs } : e)));
      await refreshGit(cwd);
    } catch (error) {
      setEntries((prev) => prev.map((e) => (e.id === id ? { ...e, running: false, error: (error as Error).message } : e)));
    } finally {
      setRunning(false);
      window.setTimeout(() => inputRef.current?.focus(), 30);
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void run();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!history.length) return;
      const nextIndex = Math.min(history.length - 1, historyIndex + 1);
      setHistoryIndex(nextIndex);
      setInput(history[nextIndex] || '');
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (historyIndex <= 0) {
        setHistoryIndex(-1);
        setInput('');
      } else {
        const nextIndex = historyIndex - 1;
        setHistoryIndex(nextIndex);
        setInput(history[nextIndex] || '');
      }
    } else if (event.key === 'l' && event.ctrlKey) {
      event.preventDefault();
      setEntries([]);
    }
  };

  return (
    <div className="console-tab">
      <div className="console-head">
        <div>
          <div className="console-title"><Terminal size={14} /> {t('panel.consoleTitle')}</div>
          <div className="console-note">{t('panel.consoleNote')}</div>
        </div>
        <button type="button" className="icon-btn" onClick={() => setEntries([])} disabled={!entries.length} aria-label={t('panel.consoleClear')} title={t('panel.consoleClear')}>
          <Trash2 size={15} />
        </button>
      </div>
      <div className="console-output" ref={outputRef} tabIndex={0} aria-live="polite">
        {entries.length === 0 ? (
          <div className="console-empty">
            <span className="console-empty-prompt">$</span>
            <span>{t('panel.consoleEmpty')}</span>
          </div>
        ) : (
          entries.map((entry) => (
            <div className="console-entry" key={entry.id}>
              <div className="console-cmd"><span className="console-dollar">$</span><span>{entry.command}</span></div>
              {entry.running ? (
                <div className="console-running"><Loader2 size={13} className="spin" /> {t('common.working')}</div>
              ) : entry.error ? (
                <pre className="console-stderr">{entry.error}</pre>
              ) : (
                <>
                  {entry.stdout && <pre className="console-stdout">{entry.stdout.replace(/\s+$/, '')}</pre>}
                  {entry.stderr && <pre className="console-stderr">{entry.stderr.replace(/\s+$/, '')}</pre>}
                  <div className={`console-exit ${entry.exitCode === 0 && !entry.timedOut ? 'is-ok' : 'is-fail'}`}>
                    {entry.timedOut ? t('panel.consoleTimeout') : t('panel.consoleExit', { code: entry.exitCode ?? '—' })}
                    {entry.durationMs !== undefined ? ` · ${entry.durationMs < 1000 ? `${Math.round(entry.durationMs)} мс` : `${(entry.durationMs / 1000).toFixed(2)} с`}` : ''}
                  </div>
                </>
              )}
            </div>
          ))
        )}
      </div>
      <div className="console-input-row">
        <span className="console-prompt">$</span>
        <input
          ref={inputRef}
          className="console-input"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t('panel.consolePlaceholder')}
          aria-label={t('panel.consolePlaceholder')}
          spellCheck={false}
          autoComplete="off"
          disabled={running}
        />
        <button type="button" className="btn btn-primary btn-sm console-run-btn" onClick={() => void run()} disabled={running || !input.trim()}>
          {running ? <Loader2 size={13} className="spin" /> : <Play size={13} />} {t('panel.consoleRun')}
        </button>
      </div>
      <div className="console-foot-hint">{t('panel.consoleHint')}</div>
    </div>
  );
}
