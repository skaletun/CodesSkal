import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchesUpdateRange, updateAvailability, updateResumeStore, updateTarget, validateUpdateInfo } from '../desktop/update-state.mjs';

describe('desktop update inputs', () => {
  const result = { ok: true, available: true, repo: 'skaletun/CodesSkal', channel: 'latest', version: '0.9.4-latest.1' };
  const request = { channel: 'latest', version: result.version };

  it('pins installer and metadata to the release selected by the configured channel', () => {
    const target = updateTarget(result, request, 'win32');
    expect(target.url).toBe('https://github.com/skaletun/CodesSkal/releases/download/v0.9.4-latest.1/');
    expect(target.file).toBe('CodesSkal-Setup-0.9.4-latest.1-x64.exe');
    expect(() => updateTarget(result, { ...request, channel: 'global' }, 'win32')).toThrow('candidate-changed');
    expect(() => updateTarget({ ...result, repo: 'elsewhere/CodesSkal' }, request, 'win32')).toThrow('candidate-changed');
    expect(() => updateTarget({ ...result, available: false }, request, 'win32')).toThrow('candidate-changed');
  });

  it('rejects substitutions of versions, files, web packages, and missing block maps', () => {
    const target = updateTarget(result, request, 'linux');
    const file = { url: target.file, sha512: Buffer.alloc(64).toString('base64'), size: 4000, blockMapSize: 64 };
    const info = { version: target.version, files: [file] };
    expect(() => validateUpdateInfo(info, target, 'linux')).not.toThrow();
    expect(() => validateUpdateInfo({ ...info, files: [{ url: 'CodesSkal-0.9.4-latest.1-linux-amd64.deb' }, file] }, target, 'linux')).not.toThrow();
    expect(() => validateUpdateInfo({ ...info, version: '0.9.4' }, target, 'linux')).toThrow('metadata-unavailable');
    expect(() => validateUpdateInfo({ ...info, packages: {} }, target, 'linux')).toThrow('metadata-unavailable');
    expect(() => validateUpdateInfo({ ...info, files: [{ ...file, url: 'https://other.invalid/app.AppImage' }] }, target, 'linux')).toThrow('metadata-unavailable');
    expect(() => validateUpdateInfo({ ...info, files: [{ ...file, blockMapSize: 0 }] }, target, 'linux')).toThrow('metadata-unavailable');
  });

  it('only enables updates for installed Windows and Linux AppImage packages', () => {
    const base = { packaged: true, platform: 'win32', arch: 'x64', portable: false, appImage: undefined };
    expect(updateAvailability(base)).toEqual({ phase: 'idle' });
    expect(updateAvailability({ ...base, portable: true }).phase).toBe('unavailable');
    expect(updateAvailability({ ...base, packaged: false }).phase).toBe('unavailable');
    expect(updateAvailability({ ...base, platform: 'linux' }).phase).toBe('unavailable');
    expect(updateAvailability({ ...base, platform: 'linux', appImage: path.resolve('CodesSkal.AppImage') }).phase).toBe('idle');
  });

  it('only accepts a partial response for the exact requested byte range', () => {
    expect(matchesUpdateRange('bytes=9-15', 206, { 'content-range': ['bytes 9-15/100'] })).toBe(true);
    expect(matchesUpdateRange('bytes=9-15', 200, { 'accept-ranges': 'bytes' })).toBe(false);
    expect(matchesUpdateRange('bytes=9-15', 206, { 'content-range': 'bytes 9-16/100' })).toBe(false);
  });

  it('restores the open session and known UI settings only after the new version starts', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeskal-update-'));
    try {
      const store = updateResumeStore(dir);
      await store.save('0.9.4', {
        sessionId: 'session_12',
        storage: { 'codeskal.prefs.v2': '{"theme":"paper"}', 'codeskal.terminal.shell': 'powershell', unrelated: 'secret' },
      });
      expect(await store.read('0.9.2')).toBeNull();
      const resumed = await store.read('0.9.4');
      expect(resumed).toMatchObject({
        sessionId: 'session_12',
        storage: { 'codeskal.prefs.v2': '{"theme":"paper"}', 'codeskal.terminal.shell': 'powershell' },
      });
      expect(resumed?.storage).not.toHaveProperty('unrelated');
      await store.clear('0.9.4', resumed?.id);
      expect(await store.read('0.9.4')).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
