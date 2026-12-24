// CodesSkal desktop shell (Electron). Cross-platform: Windows, macOS, Linux.
// The Node.js backend is started locally on an ephemeral port and the web studio is loaded in a native window.
import { app, BrowserWindow, dialog, ipcMain, Menu, globalShortcut, Notification, screen, session, shell } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const devRoot = path.resolve(__dirname, '..');
const appRoot = app.isPackaged ? app.getAppPath() : devRoot;
const serverScript = path.join(appRoot, 'dist', 'server.js');
const iconPath = path.join(appRoot, 'desktop', 'icon.png');
if (process.platform === 'win32') app.setAppUserModelId('com.codeskal.desktop');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let overlayWindow = null;
let serverProcess = null;
let serverUrl = '';
let quitting = false;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 4317;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(url, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (!serverProcess || serverProcess.exitCode !== null) throw new Error('Локальный сервер CodesSkal завершился при запуске.');
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) return;
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  throw new Error(`Сервер CodesSkal не ответил за ${Math.round(timeoutMs / 1000)} с.`);
}

async function startBackend() {
  if (!fs.existsSync(serverScript)) {
    throw new Error(`Не найдена сборка интерфейса: ${serverScript}\nВыполните: npm install && npm run build`);
  }
  if (!fs.existsSync(path.join(appRoot, 'dist', 'web', 'index.html'))) {
    throw new Error('Не найдена веб-сборка dist/web. Выполните: npm run build');
  }
  const port = await findFreePort();
  serverUrl = `http://127.0.0.1:${port}`;
  // Self-contained by default: the Electron binary re-runs as Node (ELECTRON_RUN_AS_NODE), so native
  // modules (sharp, nut-js, node-pty) match the bundled runtime and no system Node.js is required.
  // Set CODESKAL_NODE to a Node executable path to opt into a system runtime instead.
  const nodeBinary = process.env.CODESKAL_NODE || process.execPath;
  const childEnv = { ...process.env, CODESKAL_DESKTOP: '1' };
  if (process.env.CODESKAL_NODE) delete childEnv.ELECTRON_RUN_AS_NODE;
  else childEnv.ELECTRON_RUN_AS_NODE = '1';
  serverProcess = spawn(nodeBinary, [serverScript, '--port', String(port), '--no-open'], {
    cwd: appRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: childEnv,
  });
  let logs = '';
  serverProcess.stdout?.on('data', (chunk) => { logs = (logs + chunk.toString()).slice(-4000); });
  serverProcess.stderr?.on('data', (chunk) => { logs = (logs + chunk.toString()).slice(-4000); });
  serverProcess.on('exit', (code) => {
    if (!quitting && mainWindow) {
      dialog.showErrorBox('CodesSkal', `Локальный сервер остановился (код ${code ?? '—'}).\n\n${logs.slice(-1000)}`);
    }
  });
  try {
    await waitForServer(serverUrl);
  } catch (error) {
    throw new Error(`${error.message}\n\n${logs.slice(-1200)}`);
  }
}

function stopBackend() {
  if (!serverProcess) return;
  const child = serverProcess;
  serverProcess = null;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
}

function navigateInApp(route) {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send('codeskal:navigate', route);
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 940,
    minHeight: 640,
    show: false,
    backgroundColor: '#0f110f',
    title: 'CodesSkal',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    if (process.env.CODESKAL_DESKTOP_DEVTOOLS === '1') mainWindow?.webContents.openDevTools({ mode: 'detach' });
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      void shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const target = new URL(url);
      if (target.origin !== new URL(serverUrl).origin && /^https?:/i.test(url)) {
        event.preventDefault();
        void shell.openExternal(url);
      }
    } catch {
      // ignore malformed URLs
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.close();
  });
  await mainWindow.loadURL(serverUrl);
}

/**
 * Click-through transparent always-on-top canvas above the whole desktop. It renders SkalDeep's
 * live pointer, click rings, drag lines, action labels and captions from the same SSE stream.
 * Mouse events pass through to the app being controlled.
 */
function createOverlayWindow() {
  if (overlayWindow || !serverUrl) return;
  const { x, y, width, height } = screen.getPrimaryDisplay().bounds;
  overlayWindow = new BrowserWindow({
    x, y, width, height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    focusable: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    enableLargerThanScreen: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false },
  });
  overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  overlayWindow.setAlwaysOnTop(true, 'screen-saver');
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.once('ready-to-show', () => {
    if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.showInactive();
  });
  overlayWindow.on('closed', () => { overlayWindow = null; });
  void overlayWindow.loadURL(`${serverUrl}/overlay.html`).catch(() => undefined);
}

async function boot() {
  try {
    await startBackend();
    await createWindow();
    createOverlayWindow();
    const registered = globalShortcut.register('CommandOrControl+Shift+Space', () => navigateInApp('/skaldeep'));
    if (!registered) console.warn('[CodesSkal] Не удалось зарегистрировать глобальную горячую клавишу CommandOrControl+Shift+Space.');
  } catch (error) {
    dialog.showErrorBox('Не удалось запустить CodesSkal', error instanceof Error ? error.message : String(error));
    quitting = true;
    stopBackend();
    app.quit();
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    const allowedPermissions = new Set(['media', 'audioCapture', 'microphone', 'notifications', 'clipboard-read', 'clipboard-sanitized-write']);
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => callback(allowedPermissions.has(permission)));
    session.defaultSession.setPermissionCheckHandler((_webContents, permission) => allowedPermissions.has(permission));
    ipcMain.on('overlay:interactive', (event, interactive) => {
      if (!overlayWindow || overlayWindow.isDestroyed() || event.sender !== overlayWindow.webContents) return;
      overlayWindow.setIgnoreMouseEvents(!interactive, { forward: !interactive });
    });
    ipcMain.on('overlay:open-skaldeep', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('codeskal:navigate', '/skaldeep');
    });
    ipcMain.handle('dialog:openFolder', async () => {
      const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
        title: 'Выберите рабочую папку для CodesSkal',
        properties: ['openDirectory', 'createDirectory'],
      });
      return result.canceled ? null : result.filePaths[0] ?? null;
    });
    ipcMain.handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, url: serverUrl, packaged: app.isPackaged }));
    ipcMain.handle('notify:show', (_event, payload) => {
      try {
        if (!Notification.isSupported()) return { ok: false, reason: 'unsupported' };
        const title = String(payload?.title || 'CodesSkal').slice(0, 120);
        const body = String(payload?.body || '').slice(0, 500);
        const notice = new Notification({
          title,
          body,
          icon: fs.existsSync(iconPath) ? iconPath : undefined,
          silent: true,
        });
        notice.on('click', () => {
          if (!mainWindow) return;
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
          mainWindow.webContents.send('codeskal:navigate', '/');
        });
        notice.show();
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    });
    await boot();
    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0 && serverProcess) {
        try { await createWindow(); createOverlayWindow(); } catch (error) { console.error(error); }
      }
    });
  });

  app.on('before-quit', () => {
    quitting = true;
    globalShortcut.unregisterAll();
    stopBackend();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
