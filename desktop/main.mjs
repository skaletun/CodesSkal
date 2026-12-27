// CodesSkal desktop shell (Electron). Cross-platform: Windows, macOS, Linux.
// The Node.js backend is started locally on an ephemeral port and the web studio is loaded in a native window.
import { app, BrowserWindow, dialog, ipcMain, Menu, net as electronNet, Notification, session, shell } from 'electron';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopUpdates } from './updates.mjs';
import { UpdateError, updateResumeStore } from './update-state.mjs';
import { finishWindowsFileUpdate, recoverWindowsFileUpdate } from './windows-file-update.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const devRoot = path.resolve(__dirname, '..');
const appRoot = app.isPackaged ? app.getAppPath() : devRoot;
const serverScript = path.join(appRoot, 'dist', 'server.js');
const iconPath = path.join(appRoot, 'desktop', 'icon.png');
if (process.platform === 'win32') app.setAppUserModelId('com.codeskal.desktop');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let serverProcess = null;
let serverUrl = '';
let quitting = false;
let updateShutdown = false;
const resumeStore = updateResumeStore(app.getPath('userData'));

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

async function startBackend(port) {
  if (!fs.existsSync(serverScript)) {
    throw new Error(`Не найдена сборка интерфейса: ${serverScript}\nВыполните: npm install && npm run build`);
  }
  if (!fs.existsSync(path.join(appRoot, 'dist', 'web', 'index.html'))) {
    throw new Error('Не найдена веб-сборка dist/web. Выполните: npm run build');
  }
  port ??= await findFreePort();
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
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    env: childEnv,
  });
  let logs = '';
  serverProcess.stdout?.on('data', (chunk) => { logs = (logs + chunk.toString()).slice(-4000); });
  serverProcess.stderr?.on('data', (chunk) => { logs = (logs + chunk.toString()).slice(-4000); });
  serverProcess.on('exit', (code) => {
    if (!quitting && !updateShutdown && mainWindow) {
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

async function stopBackendForUpdate(channel) {
  const child = serverProcess;
  if (!child?.connected) throw new UpdateError('install-failed');
  const id = randomUUID();
  updateShutdown = true;
  try {
    return await new Promise((resolve, reject) => {
      let accepted = false;
      const finish = (error, stopped) => {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('exit', onExit);
        if (error) reject(error);
        else resolve(stopped);
      };
      const onMessage = (message) => {
        if (message?.type !== 'install-desktop-update-result' || message.id !== id) return;
        if (message.status === 'accepted') accepted = true;
        else if (message.status === 'busy') finish(undefined, false);
        else finish(new UpdateError('candidate-changed'));
      };
      const onExit = (code) => {
        if (serverProcess === child) serverProcess = null;
        if (accepted && code === 0) finish(undefined, true);
        else finish(new UpdateError('install-failed'));
      };
      const timer = setTimeout(() => finish(new UpdateError('install-failed')), 12_000);
      child.on('message', onMessage);
      child.on('exit', onExit);
      child.send({ type: 'install-desktop-update', id, channel }, (error) => {
        if (error) finish(error);
      });
    });
  } finally {
    updateShutdown = false;
  }
}

function registerUpdates() {
  const trusted = (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
        !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
        new URL(event.senderFrame.url).origin !== new URL(serverUrl).origin) {
      throw new Error('Untrusted desktop update request');
    }
  };
  const updates = createDesktopUpdates({
    app,
    fetchAsset: (url, options) => electronNet.fetch(url, options),
    loadManifest: async () => {
      const response = await fetch(serverUrl + '/api/updates/check', { signal: AbortSignal.timeout(17_000) });
      if (!response.ok) throw new UpdateError('metadata-unavailable');
      return response.json();
    },
    stopBackend: stopBackendForUpdate,
    recoverBackend: async () => {
      if (!serverProcess || serverProcess.exitCode !== null) await startBackend(Number(new URL(serverUrl).port));
    },
    resume: resumeStore,
    emit: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('updates:state', state);
    },
  });
  ipcMain.handle('updates:get', (event) => {
    trusted(event);
    return updates.getState();
  });
  ipcMain.handle('updates:start', (event, request) => {
    trusted(event);
    return updates.start({ channel: request?.channel, version: request?.version });
  });
  ipcMain.handle('updates:install', (event, snapshot) => {
    trusted(event);
    return updates.install(snapshot);
  });
  ipcMain.handle('updates:resume', (event) => {
    trusted(event);
    return resumeStore.read(app.getVersion());
  });
  ipcMain.handle('updates:resume-clear', (event, id) => {
    trusted(event);
    return resumeStore.clear(app.getVersion(), id);
  });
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
  });
  const resume = await resumeStore.read(app.getVersion());
  const route = resume?.sessionId ? '/chat/' + encodeURIComponent(resume.sessionId) : '/';
  await mainWindow.loadURL(serverUrl + route);
}

async function boot(fileUpdate) {
  try {
    await startBackend();
    await createWindow();
    if (fileUpdate === 'starting') await finishWindowsFileUpdate(app);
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
    let fileUpdate;
    try { fileUpdate = await recoverWindowsFileUpdate(app); }
    catch (error) {
      dialog.showErrorBox('CodesSkal', `Не удалось восстановить файловое обновление.\n\n${error.message}`);
      app.quit();
      return;
    }
    if (fileUpdate === 'recovering') { app.quit(); return; }
    if (fileUpdate === 'rolled-back') dialog.showErrorBox('CodesSkal', 'Не удалось установить обновление. Предыдущая версия восстановлена.');
    registerUpdates();
    const allowedPermissions = new Set(['notifications', 'clipboard-read', 'clipboard-sanitized-write']);
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => callback(allowedPermissions.has(permission)));
    session.defaultSession.setPermissionCheckHandler((_webContents, permission) => allowedPermissions.has(permission));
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
    await boot(fileUpdate);
    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0 && serverProcess) {
        try { await createWindow(); } catch (error) { console.error(error); }
      }
    });
  });

  app.on('before-quit', () => {
    quitting = true;
    stopBackend();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
