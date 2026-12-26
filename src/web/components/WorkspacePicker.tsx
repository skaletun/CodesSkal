import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronDown, FolderClosed, FolderSearch } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { basename, shortPath } from '../lib/format';

/**
 * Shared workspace chooser. In the topbar it is the compact current-folder switcher;
 * in the empty chat hero it becomes the prominent project picker shown when a new
 * session is being created, so the folder is chosen right where the work starts.
 */
export function WorkspacePicker({ variant = 'topbar' }: { variant?: 'topbar' | 'hero' }) {
  const { t, locale } = useI18n();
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
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cwd = session?.cwd || workspaces?.current || '';
  const hero = variant === 'hero';

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => {
      window.clearTimeout(focusTimer);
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
  const pickNative = async () => {
    setError('');
    try {
      const picked = await window.codeskalDesktop?.openFolder();
      if (picked) await apply(picked);
    } catch (nativeError) {
      setError((nativeError as Error).message);
    }
  };

  return (
    <div className={`workspace-switcher ${hero ? 'hero-workspace-picker' : ''}`} ref={ref}>
      {hero && (
        <span className="hero-workspace-label">
          {locale === 'en' ? 'Project folder' : 'Папка проекта'}
        </span>
      )}
      <button
        ref={triggerRef}
        type="button"
        className={hero ? `hero-workspace-btn ${open ? 'is-open' : ''}` : `workspace-btn ${open ? 'is-open' : ''}`}
        onClick={() => { setOpen((v) => !v); setPathValue(cwd); setError(''); }}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={hero ? `${locale === 'en' ? 'Project folder' : 'Папка проекта'} — ${basename(cwd) || t('topbar.workspace')}` : undefined}
        title={cwd}
      >
        <FolderClosed size={15} className="workspace-icon" />
        <span className="workspace-name">{basename(cwd) || t('topbar.workspace')}</span>
        <ChevronDown size={13} className="workspace-chevron" />
      </button>
      {open && (
        <div className={`workspace-pop popover-card ${hero ? 'hero-workspace-pop' : ''}`} role="dialog" aria-label={t('topbar.workspace')}>
          <div className="popover-title">
            <FolderClosed size={14} />
            <span>{locale === 'en' ? 'Session workspace' : 'Рабочая папка сессии'}</span>
          </div>
          <div className="workspace-current">
            <span className="workspace-current-label">{t('topbar.workspace')}</span>
            <code>{cwd}</code>
            <p>{hero ? (locale === 'en' ? 'A new session will read code and run tools in this folder.' : 'Новая сессия будет читать код и запускать инструменты в этой папке.') : t('topbar.workspaceHint')}</p>
          </div>
          {window.codeskalDesktop && (
            <div className="workspace-native-pick workspace-native-top">
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void pickNative()}>
                <FolderSearch size={14} /> {t('topbar.pickFolder')}
              </button>
            </div>
          )}
          <form
            className="workspace-form"
            onSubmit={(event) => {
              event.preventDefault();
              void apply(pathValue);
            }}
          >
            <label htmlFor={`workspace-path-input-${hero ? 'hero' : 'top'}`} className="field-label">{t('topbar.openPath')}</label>
            <div className="workspace-input-row">
              <input
                ref={inputRef}
                id={`workspace-path-input-${hero ? 'hero' : 'top'}`}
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
