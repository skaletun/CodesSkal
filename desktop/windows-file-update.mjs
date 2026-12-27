import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import path from 'node:path';
import { promisify } from 'node:util';
import { downloadRange } from './update-ranges.mjs';
import { UpdateError } from './update-state.mjs';
import { validateWindowsFileManifest, windowsFileArchive, windowsFileManifest, windowsManifestLimit, windowsUpdateDirectory } from './windows-file-manifest.mjs';

const helperName = 'codeskal-file-update.exe';
const restartFlag = '--codeskal-file-update';
const execute = promisify(execFile);

async function stat(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function installation(app) {
  if (process.platform !== 'win32' || !app.isPackaged || process.env.PORTABLE_EXECUTABLE_FILE ||
      path.basename(process.execPath).toLowerCase() !== 'codesskal.exe') return;
  const root = path.dirname(process.execPath);
  return { root, stage: path.join(root, windowsUpdateDirectory), helper: path.join(app.getAppPath(), 'dist', 'native', helperName) };
}

async function loadFiles(fetchAsset, url, version) {
  const response = await fetchAsset(new URL(windowsFileManifest, url).href, { signal: AbortSignal.timeout(15_000) });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > windowsManifestLimit) {
    await response.body?.cancel().catch(() => undefined);
    throw new UpdateError('metadata-unavailable');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > windowsManifestLimit) throw new UpdateError('metadata-unavailable');
    chunks.push(chunk);
  }
  try { return validateWindowsFileManifest(JSON.parse(Buffer.concat(chunks).toString('utf8')), version); }
  catch (error) { throw new UpdateError('metadata-unavailable', error); }
}

function inspectInstallation(root) {
  const directories = new Map();
  function directory(dir) {
    if (!directories.has(dir)) directories.set(dir, (async () => {
      if (dir !== root && !await directory(path.dirname(dir))) return false;
      const current = await stat(dir);
      if (!current) return false;
      if (!current.isDirectory() || current.isSymbolicLink()) throw new Error(`Unsafe installation directory: ${dir}`);
      return true;
    })());
    return directories.get(dir);
  }
  return async (entry) => {
    const file = path.join(root, ...entry.path.split('/'));
    if (!await directory(path.dirname(file))) return { exists: false, matches: false };
    const current = await stat(file);
    if (!current) return { exists: false, matches: false };
    if (!current.isFile() || current.isSymbolicLink()) throw new Error(`Unsafe installation file: ${entry.path}`);
    if (current.size !== entry.size) return { exists: true, matches: false };
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return { exists: true, matches: hash.digest('hex') === entry.sha256 };
  };
}

async function forEachLimit(items, limit, run) {
  let index = 0;
  let failure;
  const result = await Promise.allSettled(Array.from({ length: Math.min(items.length, limit) }, async () => {
    while (!failure && index < items.length) {
      const next = index++;
      try { await run(items[next], next); }
      catch (error) { failure = error; throw error; }
    }
  }));
  const failed = result.find(job => job.status === 'rejected');
  if (failed) throw failed.reason;
}

async function stageFile(fetchAsset, url, entry, destination, signal) {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(
    Readable.from(downloadRange(fetchAsset, url, entry.offset, entry.offset + entry.length - 1, signal)),
    createGunzip(),
    new Transform({ transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size > entry.size) { done(new UpdateError('download-failed')); return; }
      hash.update(chunk);
      done(null, chunk);
    } }),
    createWriteStream(destination, { flags: 'wx', flush: true }),
    { signal },
  );
  if (size !== entry.size || hash.digest('hex') !== entry.sha256) throw new UpdateError('download-failed');
}

async function readStage(stage) {
  const current = await stat(stage);
  if (!current) return false;
  if (!current.isDirectory() || current.isSymbolicLink()) throw new UpdateError('install-failed');
  return true;
}

async function spawnHelper(stage, mode) {
  return new Promise((resolve, reject) => {
    const helper = spawn(path.join(stage, helperName), [mode, String(process.pid)], { cwd: stage,
      detached: true, windowsHide: true, stdio: 'ignore' });
    helper.once('error', reject);
    helper.once('spawn', () => { helper.unref(); resolve(helper); });
  });
}

export async function prepareWindowsFileUpdate({ app, target, fetchAsset, progress }) {
  const installed = installation(app);
  if (!installed || !await stat(installed.helper)) return;
  const { root, stage, helper } = installed;
  const currentVersion = app.getVersion();
  const next = await loadFiles(fetchAsset, target.url, target.version);
  if (!next) return;
  const previous = await loadFiles(fetchAsset, new URL(`../v${currentVersion}/`, target.url), currentVersion);
  if (await readStage(stage)) {
    if (await stat(path.join(stage, 'applying')) && !await stat(path.join(stage, 'done'))) throw new UpdateError('install-failed');
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
  await fs.mkdir(stage);
  const controller = new AbortController();
  try {
    const inspect = inspectInstallation(root);
    const entries = [...next.values()];
    const obsolete = previous ? [...previous].filter(([key]) => !next.has(key)).map(([,entry]) => entry) : [];
    const operations = [];
    const changes = [];
    let replacedBytes = 0;
    await forEachLimit(entries, 8, async entry => {
      const current = await inspect(entry);
      if (current.matches) return;
      const index = operations.push({ path: entry.path, existed: current.exists, remove: false }) - 1;
      changes.push({ entry, index });
      replacedBytes += entry.size;
    });
    await forEachLimit(obsolete, 8, async entry => {
      if ((await inspect(entry)).matches) operations.push({ path: entry.path, existed: true, remove: true });
    });
    if (!operations.length) throw new UpdateError('candidate-changed');

    await fs.mkdir(path.join(stage, 'files'));
    await fs.mkdir(path.join(stage, 'backups'));
    const url = new URL(windowsFileArchive, target.url);
    const total = changes.reduce((bytes, change) => bytes + change.entry.length, 0);
    let transferred = 0;
    progress({ percent: 0, transferred, total });
    await forEachLimit(changes, 6, async ({ entry, index }) => {
      try {
        await stageFile(fetchAsset, url, entry, path.join(stage, 'files', String(index)), controller.signal);
      } catch (error) {
        controller.abort(error);
        throw error;
      }
      transferred += entry.length;
      progress({ percent: transferred / total * 100, transferred, total });
    });
    await fs.copyFile(helper, path.join(stage, helperName));
    await fs.writeFile(path.join(stage, 'plan.json'), JSON.stringify({ operations }), { flag: 'wx', flush: true });
    console.info('[CodesSkal updater] Windows file update', JSON.stringify({
      checked: entries.length, replaced: changes.length, removed: operations.length - changes.length, replacedBytes, transferred,
    }));
    return {
      async launch() {
        await fs.rm(path.join(stage, 'handoff'), { force: true });
        const child = await spawnHelper(stage, 'apply');
        const deadline = Date.now() + 5000;
        do {
          if (await stat(path.join(stage, 'handoff'))) return;
          if (child.exitCode !== null) break;
          await pause(40);
        } while (Date.now() < deadline);
        if (child.exitCode === null) child.kill();
        throw new UpdateError('install-failed');
      },
    };
  } catch (error) {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
    throw error;
  }
}

export async function recoverWindowsFileUpdate(app) {
  const installed = installation(app);
  if (!installed || !await readStage(installed.stage)) return 'none';
  const { stage } = installed;
  if (await stat(path.join(stage, 'done'))) {
    const failed = await stat(path.join(stage, 'failed'));
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    return failed ? 'rolled-back' : 'none';
  }
  if (!await stat(path.join(stage, 'applying')) && !await stat(path.join(stage, 'handoff'))) return 'none';
  if (process.argv.includes(restartFlag) && await stat(path.join(stage, 'launching'))) return 'starting';
  await spawnHelper(stage, 'recover');
  return 'recovering';
}

export async function finishWindowsFileUpdate(app) {
  const { root, stage } = installation(app);
  await fs.writeFile(path.join(stage, 'healthy'), '', { flag: 'wx', flush: true });
  // Match the NSIS per-user install location before changing its displayed version.
  const registry = path.join(process.env.SystemRoot, 'System32', 'reg.exe');
  const guid = 'd7dbeff1-9c4e-5a93-aca1-869b6164cfc0';
  const installKey = `HKCU\\Software\\${guid}`;
  const uninstallKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}`;
  try {
    const { stdout } = await execute(registry, ['query', installKey, '/v', 'InstallLocation'], { windowsHide: true, timeout: 5000 });
    const location = stdout.match(/InstallLocation\s+REG_SZ\s+(.+)/i)?.[1]?.trim();
    if (location && path.resolve(location).toLowerCase() === path.resolve(root).toLowerCase()) {
      for (const [field, value] of [['DisplayVersion', app.getVersion()], ['DisplayName', `CodesSkal ${app.getVersion()}`]]) {
        await execute(registry, ['add', uninstallKey, '/v', field, '/t', 'REG_SZ', '/d', value, '/f'], { windowsHide: true, timeout: 5000 });
      }
    }
  } catch (error) { console.warn('[CodesSkal updater] Registry metadata:', error.message); }
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await stat(path.join(stage, 'done'))) {
      await fs.rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => undefined);
      break;
    }
    await pause(150, undefined, { ref: false });
  }
}
