import { lazy, Suspense, useEffect } from 'react';
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { useAppStore } from './store/useAppStore';
import { Sidebar } from './components/Sidebar';
import { Topbar } from './components/Topbar';
import { CommandPalette } from './components/CommandPalette';
import { Toasts } from './components/Toasts';
import { LogoMark } from './components/Logo';
import { ChatPage } from './pages/ChatPage';

const SkalDeepPage = lazy(() => import('./pages/SkalDeepPage').then((m) => ({ default: m.SkalDeepPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const MarketplacePage = lazy(() => import('./pages/MarketplacePage').then((m) => ({ default: m.MarketplacePage })));

const THEME_COLORS: Record<string, string> = {
  obsidian: '#0c0d0e',
  paper: '#f4f1e9',
  midnight: '#080b11',
};

export default function App() {
  const navigate = useNavigate();
  const hydrated = useAppStore((s) => s.hydrated);
  const bootError = useAppStore((s) => s.bootError);
  const config = useAppStore((s) => s.config);
  const prefs = useAppStore((s) => s.prefs);
  const init = useAppStore((s) => s.init);
  const updatePrefs = useAppStore((s) => s.updatePrefs);

  useEffect(() => {
    void init();
    if (window.innerWidth < 960) updatePrefs({ sidebarOpen: false });
    if (window.innerWidth < 1180) updatePrefs({ rightPanelOpen: false });
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_COLORS[prefs.theme] || '#111311');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reflect personalization preferences onto the document root.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = prefs.theme;
    root.dataset.accent = prefs.accent;
    root.dataset.density = prefs.density;
    root.dataset.motion = prefs.motion ? 'on' : 'off';
    root.dataset.grain = prefs.grain ? 'on' : 'off';
    root.dataset.font = prefs.interfaceFont;
    root.dataset.codeFont = prefs.codeFont;
    root.dataset.wordmark = prefs.wordmarkSerif ? 'serif' : 'sans';
    root.dataset.codeWrap = prefs.codeWrap ? 'on' : 'off';
    root.style.setProperty('--font-scale', String(prefs.fontScale));
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_COLORS[prefs.theme] || '#111311');
  }, [prefs]);

  // Language attribute for accessibility / spellchecking.
  useEffect(() => {
    document.documentElement.lang = config?.ui.locale === 'en' ? 'en' : 'ru';
  }, [config?.ui.locale]);

  // Global keyboard shortcuts.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      const state = useAppStore.getState();
      if (mod && key === 'k') {
        event.preventDefault();
        state.openPalette(!state.commandPaletteOpen);
      } else if (mod && key === 'n') {
        event.preventDefault();
        state.openPalette(false);
        state.newSession();
        navigate('/');
      } else if (mod && event.key === ',') {
        event.preventDefault();
        state.openPalette(false);
        navigate('/settings');
      } else if (mod && key === 'b') {
        event.preventDefault();
        state.updatePrefs({ sidebarOpen: !state.prefs.sidebarOpen });
      } else if (mod && event.key === '.') {
        event.preventDefault();
        state.updatePrefs({ rightPanelOpen: !state.prefs.rightPanelOpen });
      } else if (mod && event.shiftKey && key === 'd') {
        event.preventDefault();
        state.openPalette(false);
        navigate('/skaldeep');
      } else if (event.key === 'Escape' && state.commandPaletteOpen) {
        state.openPalette(false);
      }
    };
    // Capture phase so app shortcuts (Ctrl+K, Ctrl+N, …) still work while xterm or another widget has focus.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [navigate]);

  // Desktop shell: global shortcut / tray navigation requests.
  useEffect(() => {
    if (!window.codeskalDesktop?.onNavigate) return;
    const unsubscribe = window.codeskalDesktop.onNavigate((route) => {
      navigate(route || '/');
    });
    return unsubscribe;
  }, [navigate]);

  if (!hydrated) {
    return (
      <div className="boot-screen">
        <div className="boot-mark"><LogoMark size={48} /></div>
        <div className="boot-word"><span>Codes</span><span className="boot-skal">Skal</span></div>
        <div className="boot-bar"><span /></div>
        <p>Локальный инженер-агент просыпается…</p>
      </div>
    );
  }

  if (bootError && !config) {
    return (
      <div className="boot-screen boot-error">
        <div className="boot-error-icon"><AlertTriangle size={26} /></div>
        <h1>Нет связи с CodesSkal</h1>
        <p>{bootError}</p>
        <div className="boot-error-actions">
          <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}><RefreshCw size={15} /> Повторить</button>
          <code>codeskal serve</code>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <Sidebar />
      <div className="app-main">
        <Topbar />
        <div className="app-body">
          <Suspense fallback={<div className="route-loading"><LogoMark size={28} /><span>Загрузка раздела…</span></div>}>
            <Routes>
              <Route path="/" element={<ChatPage />} />
              <Route path="/chat/:id" element={<ChatPage />} />
              <Route path="/skaldeep" element={<SkalDeepPage />} />
              <Route path="/marketplace" element={<MarketplacePage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/settings/:section" element={<SettingsPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </div>
      </div>
      <CommandPalette />
      <Toasts />
    </div>
  );
}
