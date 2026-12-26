import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import electronUpdater from 'electron-updater';
import { UpdateError, matchesUpdateRange, prepareWindowsDeltaBase, updateAvailability, updateTarget, validateUpdateInfo } from './update-state.mjs';

const { NsisUpdater, AppImageUpdater } = electronUpdater;

function requireRangeResponses(executor) {
  const createRequest = executor.createRequest.bind(executor);
  executor.createRequest = (options, receive) => {
    const range = options.headers?.range ?? options.headers?.Range;
    if (!range) return createRequest(options, receive);
    const request = createRequest(options, (response) => {
      if (matchesUpdateRange(range, response.statusCode, response.headers)) receive(response);
      else {
        // Do not stream a 200 response when a server ignores the Range request.
        request.emit('error', new UpdateError('delta-unavailable'));
        request.abort();
      }
    });
    return request;
  };
}

// electron-updater 6.8.11 returns true from these hooks to request a full download.
// Keep the delta-only contract even when a server fails to supply ranges or blockmaps.
class DeltaNsisUpdater extends NsisUpdater {
  constructor(options, version, fetchAsset) {
    super(options);
    this.installedVersion = version;
    this.fetchAsset = fetchAsset;
  }

  async differentialDownloadInstaller(...args) {
    await prepareWindowsDeltaBase(this.downloadedUpdateHelper.cacheDir, this.installedVersion, this.fetchAsset);
    if (await super.differentialDownloadInstaller(...args)) throw new UpdateError('delta-unavailable');
    return false;
  }

  async launch() {
    if (!this.installerPath) throw new UpdateError('install-failed');
    const args = ['--updated', '/S', '--force-run'];
    const run = (binary, parameters) => new Promise((resolve, reject) => {
      const child = spawn(binary, parameters, { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    const elevated = () => run(path.join(process.resourcesPath, 'elevate.exe'), [this.installerPath, ...args]);
    if (this.downloadedUpdateHelper.downloadedFileInfo?.isAdminRightsRequired) return elevated();
    try { await run(this.installerPath, args); }
    catch (error) {
      if (!['EACCES', 'EPERM', 'UNKNOWN'].includes(error?.code)) throw error;
      await elevated();
    }
  }
}

class DeltaAppImageUpdater extends AppImageUpdater {
  constructor(options, appImage) {
    super(options);
    this.appImage = appImage;
  }

  async downloadDifferential(...args) {
    if (await super.downloadDifferential(...args)) throw new UpdateError('delta-unavailable');
    return false;
  }

  replaceAppImage() {
    const source = this.installerPath;
    if (!source) throw new UpdateError('install-failed');
    const destination = fs.realpathSync(this.appImage);
    const original = fs.statSync(destination);
    if (!original.isFile()) throw new UpdateError('install-failed');
    const staged = path.join(path.dirname(destination), '.codeskal-update-' + randomUUID());
    try {
      fs.copyFileSync(source, staged, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(staged, original.mode & 0o777);
      const fd = fs.openSync(staged, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      // Replace atomically on the same filesystem. The old AppImage survives a failed copy.
      fs.renameSync(staged, destination);
    } finally {
      fs.rmSync(staged, { force: true });
    }
    return destination;
  }
}

async function restartAppImage(app, destination) {
  const env = { ...process.env };
  // The new AppImage runtime needs to mount or extract its own contents.
  for (const key of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'APPIMAGE_SILENT_INSTALL', 'APPIMAGE_EXIT_AFTER_INSTALL']) {
    delete env[key];
  }
  app.releaseSingleInstanceLock();
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(destination, process.argv.slice(1), {
        cwd: path.dirname(destination), env, detached: true, stdio: 'ignore',
      });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  } catch (error) {
    app.requestSingleInstanceLock();
    throw error;
  }
  app.quit();
}

export function createDesktopUpdates({ app, loadManifest, stopBackend, recoverBackend, resume, emit, fetchAsset }) {
  let state = updateAvailability({
    packaged: app.isPackaged, platform: process.platform, arch: process.arch,
    portable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
    appImage: process.env.APPIMAGE,
  });
  let downloaded;
  const setState = (next) => {
    state = next;
    emit(next);
  };
  const fail = (target, error, defaultCode) => {
    console.warn('[CodesSkal updater]', error);
    setState({
      phase: 'error', channel: target.channel, version: target.version,
      reason: error instanceof UpdateError ? error.code : defaultCode,
    });
  };
  return {
    getState: () => state,

    async start({ channel, version }) {
      if (state.phase !== 'idle' && state.phase !== 'error') return state;
      const intent = {
        channel: channel === 'global' || channel === 'latest' ? channel : undefined,
        version: typeof version === 'string' && version.length <= 80 ? version : undefined,
      };
      setState({ phase: 'checking', ...intent });
      let stage = 'metadata-unavailable';
      try {
        const target = updateTarget(await loadManifest(), intent, process.platform);
        const options = { provider: 'generic', url: target.url, channel: 'latest', useMultipleRangeRequest: false };
        const updater = process.platform === 'win32'
          ? new DeltaNsisUpdater(options, app.getVersion(), fetchAsset)
          : new DeltaAppImageUpdater(options, process.env.APPIMAGE);
        updater.autoDownload = false;
        updater.autoInstallOnAppQuit = false;
        updater.autoRunAppAfterInstall = true;
        updater.allowPrerelease = channel === 'latest';
        updater.allowDowngrade = false;
        updater.disableWebInstaller = true;
        requireRangeResponses(updater.httpExecutor);
        // The returned promises drive the UI. Keep the emitter's error event handled too.
        updater.on('error', () => undefined);
        updater.on('download-progress', ({ percent, transferred, total }) => {
          if (state.phase === 'downloading') setState({ phase: 'downloading', ...intent, percent, transferred, total });
        });
        const check = await updater.checkForUpdates();
        if (!check?.isUpdateAvailable) throw new UpdateError('metadata-unavailable');
        validateUpdateInfo(check.updateInfo, target, process.platform);
        stage = 'download-failed';
        setState({ phase: 'downloading', ...intent });
        await updater.downloadUpdate();
        downloaded = { updater, target };
        setState({ phase: 'ready', ...intent });
      } catch (error) {
        fail(intent, error, stage);
      }
      return state;
    },

    async install(input) {
      if (state.phase !== 'ready' || !downloaded) return state;
      const { updater, target } = downloaded;
      const intent = { channel: target.channel, version: target.version };
      setState({ phase: 'installing', ...intent });
      try {
        await resume.save(target.version, input);
        if (!await stopBackend(target.channel)) {
          setState({ phase: 'ready', ...intent, waiting: true });
          return state;
        }
        if (updater instanceof DeltaAppImageUpdater) {
          await restartAppImage(app, updater.replaceAppImage());
        } else {
          await updater.launch();
          app.quit();
        }
        downloaded = undefined;
      } catch (error) {
        downloaded = undefined;
        try { await recoverBackend(); } catch (recoveryError) { console.error('[CodesSkal updater]', recoveryError); }
        fail(intent, error, 'install-failed');
      }
      return state;
    },
  };
}
