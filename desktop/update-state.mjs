import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const storageKeys = ['codeskal.prefs.v2', 'codeskal.console.history.v1', 'codeskal.terminal.shell'];
const sessionIdPattern = /^[a-zA-Z0-9_-]{1,120}$/;
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const repo = 'skaletun/CodesSkal';

export class UpdateError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function updateTarget(result, { channel, version }, platform, releaseOrigin = 'https://github.com') {
  if (!['global', 'latest'].includes(channel) || typeof version !== 'string' ||
      version.length > 80 || version !== version.trim() || !versionPattern.test(version) ||
      !result?.ok || !result.available || result.repo !== repo || result.channel !== channel || result.version !== version) {
    throw new UpdateError('candidate-changed');
  }
  const file = platform === 'win32'
    ? 'CodesSkal-Setup-' + version + '-x64.exe'
    : 'CodesSkal-' + version + '-linux-x86_64.AppImage';
  return { channel, version, file, url: new URL('/' + repo + '/releases/download/v' + version + '/', releaseOrigin).href };
}

export function validateUpdateInfo(info, target, platform) {
  const extension = platform === 'win32' ? /\.exe$/i : /\.appimage$/i;
  const files = Array.isArray(info?.files) ? info.files.filter((file) => extension.test(file?.url ?? '')) : [];
  const file = files[0];
  if (info?.version !== target.version || files.length !== 1 || info.packages ||
      file?.url !== target.file || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512 || '') ||
      !Number.isSafeInteger(file.size) || file.size <= 0 ||
      (platform === 'linux' && (!Number.isSafeInteger(file.blockMapSize) || file.blockMapSize <= 0 || file.blockMapSize >= file.size))) {
    throw new UpdateError('metadata-unavailable');
  }
}

export function matchesUpdateRange(range, statusCode, headers) {
  const wanted = /^bytes=(\d+)-(\d+)$/.exec(range);
  const raw = headers?.['content-range'];
  const received = /^bytes (\d+)-(\d+)\/\d+$/.exec(Array.isArray(raw) ? raw[0] : raw);
  return statusCode === 206 && !!wanted && !!received &&
    wanted[1] === received[1] && wanted[2] === received[2];
}

export function updateAvailability({ packaged, platform, arch, portable, appImage }) {
  if (!packaged) return { phase: 'unavailable', reason: 'development' };
  if (platform === 'win32' && portable) return { phase: 'unavailable', reason: 'portable' };
  if (platform === 'linux' && !appImage) return { phase: 'unavailable', reason: 'linux-package' };
  if (arch === 'x64' && platform === 'win32' && !portable) return { phase: 'idle' };
  if (arch === 'x64' && platform === 'linux' && path.isAbsolute(appImage || '')) return { phase: 'idle' };
  return { phase: 'unavailable', reason: 'package' };
}

function snapshotFields(input) {
  const sessionId = typeof input?.sessionId === 'string' && sessionIdPattern.test(input.sessionId)
    ? input.sessionId : undefined;
  const storage = {};
  for (const key of storageKeys) {
    const value = input?.storage?.[key];
    if (typeof value === 'string' && value.length <= 1024 * 1024) storage[key] = value;
  }
  return { sessionId, storage };
}

// Renderer localStorage is origin-specific and the loopback port changes at launch.
// Keep only known UI preferences and the open session ID across the installation.
export function updateResumeStore(userData) {
  const file = path.join(userData, 'update-resume.json');
  return {
    async save(version, input) {
      const state = { version, id: randomUUID(), ...snapshotFields(input) };
      await fs.mkdir(userData, { recursive: true });
      const temp = path.join(userData, state.id + '.update-resume.tmp');
      try {
        await fs.writeFile(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
        await fs.rename(temp, file);
      } finally {
        await fs.rm(temp, { force: true }).catch(() => undefined);
      }
    },
    async read(version) {
      try {
        if ((await fs.stat(file)).size > 8 * 1024 * 1024) return null;
        const state = JSON.parse(await fs.readFile(file, 'utf8'));
        if (state.version === version && typeof state.id === 'string') {
          return { id: state.id, ...snapshotFields(state) };
        }
      } catch {
        // An absent or damaged snapshot must never prevent access to existing sessions.
      }
      return null;
    },
    async clear(version, id) {
      if ((await this.read(version))?.id === id && typeof id === 'string') {
        await fs.rm(file, { force: true });
      }
    },
  };
}
