import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { matchesUpdateRange, prepareWindowsDeltaBase, updateAvailability, updateResumeStore, updateTarget, validateUpdateInfo } from '../desktop/update-state.mjs';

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

  it('repairs a stale NSIS block map only when the cached installer matches the installed release', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeskal-delta-base-'));
    try {
      const installer = path.join(dir, 'installer.exe');
      const map = path.join(dir, 'current.blockmap');
      const binary = Buffer.from('installed');
      const sha512 = createHash('sha512').update(binary).digest('base64');
      const oldMap = gzipSync(JSON.stringify({ files: [{ sizes: [8], checksums: ['previous'] }] }));
      const correctMap = gzipSync(JSON.stringify({ files: [{ sizes: [binary.length], checksums: ['current'] }] }));
      const lookups: string[] = [];
      const fetchAsset = async (url: string) => {
        lookups.push(url);
        if (url.endsWith('latest.yml')) return new Response(`version: 0.9.9\nfiles:\n  - url: CodesSkal-Setup-0.9.9-x64.exe\n    sha512: ${sha512}\n    size: ${binary.length}\n`);
        return new Response(new Uint8Array(correctMap));
      };
      await fs.writeFile(installer, binary);
      await fs.writeFile(map, oldMap);
      expect(await prepareWindowsDeltaBase(dir, '0.9.9', fetchAsset)).toBe(true);
      expect(await fs.readFile(map)).toEqual(correctMap);
      expect(lookups).toEqual([
        'https://github.com/skaletun/CodesSkal/releases/download/v0.9.9/latest.yml',
        'https://github.com/skaletun/CodesSkal/releases/download/v0.9.9/CodesSkal-Setup-0.9.9-x64.exe.blockmap',
      ]);
      expect(await prepareWindowsDeltaBase(dir, '0.9.9', fetchAsset)).toBe(false);
      await fs.writeFile(installer, Buffer.alloc(binary.length, 7));
      lookups.length = 0;
      await expect(prepareWindowsDeltaBase(dir, '0.9.9', fetchAsset)).rejects.toMatchObject({ code: 'delta-base-unavailable' });
      expect(lookups).toHaveLength(1);
      expect(await fs.readFile(map)).toEqual(correctMap);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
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
