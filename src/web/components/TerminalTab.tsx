import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { ChevronDown, Copy, Loader2, Maximize2, Minimize2, RotateCw, Terminal as TerminalIcon, Trash2 } from 'lucide-react';
import { deleteJson, getJson, postJson } from '../lib/api';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { basename } from '../lib/format';

interface ShellOption {
  id: string;
  label: string;
  path: string;
  args: string[];
  recommended?: boolean;
}

interface PtySession {
  id: string;
  shellId: string;
  cols: number;
  rows: number;
}

type TerminalStatus = 'loading' | 'connecting' | 'connected' | 'exited' | 'error';

const SHELL_STORAGE_KEY = 'codeskal.terminal.shell';

function readXtermTheme() {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  const accent = v('--accent', '#c8f060');
  const bg = v('--code-bg', '#0b0d0c');
  return {
    background: bg,
    foreground: v('--code-fg', '#e8eddf'),
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: /^#[0-9a-f]{6}$/i.test(accent) ? `${accent}38` : 'rgba(200, 240, 96, 0.24)',
    selectionInactiveBackground: 'rgba(160, 170, 150, 0.18)',
    black: '#161a16',
    red: '#ff8a78',
    green: '#8ddc9e',
    yellow: '#f2bd63',
    blue: '#86b2ff',
    magenta: '#d0b1ff',
    cyan: '#7ad9e0',
    white: '#e8ede0',
    brightBlack: '#727d6e',
    brightRed: '#ffa99a',
    brightGreen: '#a9efb7',
    brightYellow: '#ffd48b',
    brightBlue: '#a8c7ff',
    brightMagenta: '#e2ccff',
    brightCyan: '#a1ecf2',
    brightWhite: '#ffffff',
    scrollbarSliderBackground: 'rgba(170, 185, 160, 0.24)',
    scrollbarSliderHoverBackground: 'rgba(170, 185, 160, 0.4)',
    scrollbarSliderActiveBackground: 'rgba(170, 185, 160, 0.52)',
  };
}

function xtermFontSize(density: string): number {
  if (density === 'compact') return 12;
  if (density === 'spacious') return 13.5;
  return 12.5;
}

export default function TerminalTab({ active, cwd }: { active: boolean; cwd: string }) {
  const { t } = useI18n();
  const density = useAppStore((s) => s.prefs.density);
  const toast = useAppStore((s) => s.toast);
  const [shells, setShells] = useState<ShellOption[]>([]);
  const [shellId, setShellId] = useState('');
  const [status, setStatus] = useState<TerminalStatus>('loading');
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [restartKey, setRestartKey] = useState(0);
  const [wide, setWide] = useState(false);
  const [sessionId, setSessionId] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef('');
  const activeRef = useRef(active);
  activeRef.current = active;
  const sendResizeRef = useRef<() => void>(() => {});

  // Load available shells once and choose the saved or recommended one.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await getJson<{ shells: ShellOption[] }>('/api/pty/shells');
        if (cancelled) return;
        setShells(res.shells);
        let saved = '';
        try { saved = localStorage.getItem(SHELL_STORAGE_KEY) || ''; } catch { /* ignore */ }
        const preferred = res.shells.find((s) => s.id === saved) || res.shells.find((s) => s.recommended) || res.shells[0];
        if (preferred) setShellId(preferred.id);
        else { setStatus('error'); setErrorMsg('No supported shell found.'); }
      } catch (error) {
        if (cancelled) return;
        setStatus('error');
        setErrorMsg((error as Error).message);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Restart the terminal when cwd, selected shell or restartKey changes.
  useEffect(() => {
    if (!cwd || !shellId) return;
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let exited = false;
    setStatus('connecting');
    setExitCode(null);
    setErrorMsg('');
    setSessionId('');
    host.innerHTML = '';
    const css = getComputedStyle(document.documentElement);
    const fontFamily = css.getPropertyValue('--font-mono').trim() || 'JetBrains Mono, monospace';
    const term = new Terminal({
      allowProposedApi: false,
      allowTransparency: false,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: 'bar',
      cursorWidth: 2,
      fontFamily,
      fontSize: xtermFontSize(document.documentElement.dataset.density || 'cozy'),
      fontWeight: 450,
      fontWeightBold: 650,
      letterSpacing: 0,
      lineHeight: 1.22,
      scrollback: 6000,
      smoothScrollDuration: 80,
      theme: readXtermTheme(),
      windowsPty: undefined,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    try { fit.fit(); } catch { /* hidden pane */ }

    const sendInput = (data: string) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', data }));
    };
    const cleanupSession = () => {
      const id = sessionIdRef.current;
      if (id) {
        sessionIdRef.current = '';
        void fetch(`/api/pty/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
      }
    };
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.shiftKey && event.code === 'KeyC') {
        const selection = term.getSelection();
        if (selection) void navigator.clipboard.writeText(selection).catch(() => undefined);
        return false;
      }
      if (mod && event.shiftKey && event.code === 'KeyV') {
        void navigator.clipboard.readText().then((text) => { if (text) sendInput(text); }).catch(() => undefined);
        return false;
      }
      return true;
    });
    const disposable = term.onData(sendInput);

    (async () => {
      try {
        const res = await postJson<{ session: PtySession }>('/api/pty', { cwd, shellId, cols: Math.max(20, term.cols || 80), rows: Math.max(4, term.rows || 24) });
        if (disposed) {
          void fetch(`/api/pty/${encodeURIComponent(res.session.id)}`, { method: 'DELETE' }).catch(() => undefined);
          return;
        }
        const id = res.session.id;
        sessionIdRef.current = id;
        setSessionId(id);
        const ws = new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/pty/${encodeURIComponent(id)}`);
        wsRef.current = ws;
        ws.onopen = () => {
          if (disposed) return;
          setStatus('connected');
          if (activeRef.current) {
            try { fit.fit(); } catch { /* ignore */ }
            ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
            term.focus();
          }
        };
        ws.onmessage = (event) => {
          if (disposed) return;
          try {
            const message = JSON.parse(String(event.data)) as { type?: string; data?: string; exitCode?: number; message?: string };
            if (message.type === 'output' && typeof message.data === 'string') term.write(message.data);
            else if (message.type === 'exit') {
              exited = true;
              const code = typeof message.exitCode === 'number' ? message.exitCode : 0;
              setExitCode(code);
              setStatus('exited');
              term.write(`\r\n\x1b[2m─ ${t('terminal.exited', { code })} ─\x1b[0m\r\n`);
            } else if (message.type === 'error' && message.message) {
              setErrorMsg(message.message);
            }
          } catch {
            // ignore malformed frames
          }
        };
        ws.onerror = () => {
          if (disposed || exited) return;
          setStatus('error');
          setErrorMsg(t('terminal.connectionError'));
        };
        ws.onclose = () => {
          if (disposed || exited) return;
          if (wsRef.current === ws) setStatus((prev) => (prev === 'error' ? prev : 'exited'));
        };
      } catch (error) {
        if (disposed) return;
        setStatus('error');
        setErrorMsg((error as Error).message);
      }
    })();

    sendResizeRef.current = () => {
      if (disposed) return;
      const current = termRef.current;
      const fitAddon = fitRef.current;
      const hostEl = hostRef.current;
      if (!current || !fitAddon || !hostEl || hostEl.clientWidth < 20 || hostEl.clientHeight < 20) return;
      try {
        fitAddon.fit();
      } catch {
        return;
      }
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: current.cols, rows: current.rows }));
      }
    };

    return () => {
      disposed = true;
      sendResizeRef.current = () => {};
      disposable.dispose();
      try { wsRef.current?.close(); } catch { /* ignore */ }
      wsRef.current = null;
      cleanupSession();
      try { term.dispose(); } catch { /* ignore */ }
      termRef.current = null;
      fitRef.current = null;
      if (host) host.innerHTML = '';
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, shellId, restartKey]);

  // Fit and focus when the terminal tab becomes visible.
  useEffect(() => {
    if (!active) return;
    const raf = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        sendResizeRef.current();
        termRef.current?.focus();
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [active]);

  // Keep the terminal sized with its container.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => sendResizeRef.current());
    });
    observer.observe(host);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, []);

  // React to theme / personalization changes without recreating the shell.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const css = getComputedStyle(document.documentElement);
    term.options.theme = readXtermTheme();
    term.options.fontFamily = css.getPropertyValue('--font-mono').trim() || 'JetBrains Mono, monospace';
    term.options.fontSize = xtermFontSize(density);
    requestAnimationFrame(() => sendResizeRef.current());
  }, [density, restartKey, shellId, cwd]);

  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const term = termRef.current;
      if (!term) return;
      term.options.theme = readXtermTheme();
      term.options.fontSize = xtermFontSize(root.dataset.density || 'cozy');
      const family = getComputedStyle(root).getPropertyValue('--font-mono').trim();
      if (family) term.options.fontFamily = family;
      requestAnimationFrame(() => sendResizeRef.current());
    };
    const observer = new MutationObserver(apply);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-accent', 'data-font', 'data-code-font', 'data-density'] });
    return () => observer.disconnect();
  }, []);

  // Cleanup wide inspector class on unmount.
  useEffect(() => () => {
    rootRef.current?.closest('.right-panel')?.classList.remove('terminal-wide');
  }, []);

  const toggleWide = () => {
    const next = !wide;
    setWide(next);
    rootRef.current?.closest('.right-panel')?.classList.toggle('terminal-wide', next);
    window.setTimeout(() => { sendResizeRef.current(); if (activeRef.current) termRef.current?.focus(); }, 280);
  };

  const pickShell = useCallback((id: string) => {
    setShellId(id);
    try { localStorage.setItem(SHELL_STORAGE_KEY, id); } catch { /* ignore */ }
  }, []);

  const copySelection = async () => {
    const selection = termRef.current?.getSelection();
    if (!selection) {
      toast(t('terminal.noSelection'), 'info');
      return;
    }
    try {
      await navigator.clipboard.writeText(selection);
      toast(t('common.copied'), 'success');
    } catch {
      toast(t('errors.copyFailed'), 'error');
    }
  };

  const statusLabel = status === 'connected' ? t('terminal.connected') : status === 'exited' ? t('terminal.exitedShort') : status === 'error' ? t('terminal.errorShort') : t('terminal.connecting');

  return (
    <div className="terminal-tab" ref={rootRef}>
      <div className="terminal-toolbar">
        <div className="terminal-toolbar-left">
          <span className={`terminal-status-dot status-${status}`} />
          <TerminalIcon size={14} className="terminal-toolbar-icon" />
          <div className="terminal-shell-select">
            <select
              className="input input-mono input-sm"
              value={shellId}
              disabled={shells.length <= 1}
              onChange={(event) => pickShell(event.target.value)}
              aria-label={t('terminal.shell')}
              title={t('terminal.shell')}
            >
              {shells.map((shell) => <option key={shell.id} value={shell.id}>{shell.label}</option>)}
            </select>
            <ChevronDown size={12} aria-hidden="true" />
          </div>
        </div>
        <div className="terminal-toolbar-actions">
          <button type="button" className="icon-btn icon-btn-sm" onClick={() => void copySelection()} title={t('terminal.copy')} aria-label={t('terminal.copy')}><Copy size={14} /></button>
          <button type="button" className="icon-btn icon-btn-sm" onClick={() => termRef.current?.clear()} title={t('terminal.clear')} aria-label={t('terminal.clear')}><Trash2 size={14} /></button>
          <button type="button" className="icon-btn icon-btn-sm" onClick={() => setRestartKey((n) => n + 1)} title={t('terminal.restart')} aria-label={t('terminal.restart')}><RotateCw size={14} /></button>
          <button type="button" className={`icon-btn icon-btn-sm ${wide ? 'is-active' : ''}`} onClick={toggleWide} title={wide ? t('terminal.narrow') : t('terminal.wide')} aria-label={wide ? t('terminal.narrow') : t('terminal.wide')}>{wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
        </div>
      </div>
      <div className="terminal-stage">
        <div className="terminal-host" ref={hostRef} onClick={() => termRef.current?.focus()} />
        {status === 'connecting' && !termRef.current && (
          <div className="terminal-overlay"><Loader2 size={15} className="spin" /> {t('terminal.connecting')}</div>
        )}
        {status === 'error' && (
          <div className="terminal-overlay is-error">
            <span>{errorMsg || t('terminal.connectionError')}</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRestartKey((n) => n + 1)}><RotateCw size={13} /> {t('terminal.restart')}</button>
          </div>
        )}
        {status === 'exited' && (
          <div className="terminal-exit-bar">
            <span>{t('terminal.exited', { code: exitCode ?? 0 })}</span>
            <button type="button" className="terminal-restart-link" onClick={() => setRestartKey((n) => n + 1)}><RotateCw size={12} /> {t('terminal.newSession')}</button>
          </div>
        )}
      </div>
      <div className="terminal-foot">
        <span className={`terminal-status-label is-${status}`}>{statusLabel}</span>
        <span className="terminal-foot-path" title={cwd}>{basename(cwd)}</span>
        <span className="terminal-foot-hint">{t('terminal.hint')}</span>
      </div>
    </div>
  );
}
