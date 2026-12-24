import { describe, expect, it } from 'vitest';
import { checkForUpdates, compareVersions, normalizeVersion } from '../src/core/updater.js';

describe('update checker', () => {
  it('compares semantic versions including Latest pre-releases', () => {
    expect(normalizeVersion('v0.5.0')).toBe('0.5.0');
    expect(normalizeVersion('not-a-version')).toBeUndefined();
    expect(compareVersions('0.5.0', '0.4.1')).toBe(1);
    expect(compareVersions('0.5.0', '0.5.0')).toBe(0);
    expect(compareVersions('0.5.1-latest.1', '0.5.0')).toBe(1);
    expect(compareVersions('0.5.0', '0.5.0-rc.1')).toBe(1);
    expect(compareVersions('0.5.0-beta.2', '0.5.0-beta.10')).toBe(-1);
    expect(compareVersions('0.5.0-alpha.1', '0.5.0-beta.1')).toBe(-1);
    expect(compareVersions('1.0.0', '1.0')).toBe(0);
  });

  it('checks Global from branch global and Latest from branch dev-latest', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === '/skaletun/CodesSkal/global/UPDATE.json') {
        return new Response(JSON.stringify({
          version: '0.5.0', channel: 'global', publishedAt: '2026-12-24T10:00:00Z', commit: 'abc123def456',
          notes: ['Кастомный установщик Windows', 'Проверка обновлений Global / Latest'],
          downloads: { windows: 'https://example.test/CodesSkal-Setup-0.5.0.exe' }, releaseUrl: 'https://github.com/skaletun/CodesSkal/releases/tag/v0.5.0',
        }), { status: 200 });
      }
      if (parsed.pathname === '/skaletun/CodesSkal/dev-latest/UPDATE.json') {
        return new Response(JSON.stringify({
          version: '0.5.1-latest.1', channel: 'latest', publishedAt: '2026-12-25T10:00:00Z', commit: 'def789abc012',
          notes: 'Ночная сборка\n• Может содержать ошибки',
          downloads: { windows: 'https://example.test/CodesSkal-Setup-0.5.1-latest.1.exe' },
        }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    }) as typeof fetch;

    const globalCheck = await checkForUpdates('global', { currentVersion: '0.5.0', fetchImpl });
    expect(globalCheck).toMatchObject({ ok: true, channel: 'global', branch: 'global', label: 'Global', version: '0.5.0', available: false, commit: 'abc123def456' });
    expect(globalCheck.notes).toEqual(['Кастомный установщик Windows', 'Проверка обновлений Global / Latest']);
    expect(globalCheck.downloads.windows).toContain('Setup-0.5.0.exe');
    expect(globalCheck.manifestUrl).toContain('/global/UPDATE.json');
    expect(calls.at(-1)).toContain('/global/UPDATE.json');

    const latestCheck = await checkForUpdates('latest', { currentVersion: '0.5.0', fetchImpl });
    expect(latestCheck).toMatchObject({ ok: true, channel: 'latest', branch: 'dev-latest', label: 'Latest', version: '0.5.1-latest.1', available: true });
    expect(latestCheck.notes).toEqual(['Ночная сборка', 'Может содержать ошибки']);
    expect(latestCheck.manifestUrl).toContain('/dev-latest/UPDATE.json');
    expect(calls.at(-1)).toContain('/dev-latest/UPDATE.json');

    // Already on the Latest build: no update.
    const latestUpToDate = await checkForUpdates('latest', { currentVersion: '0.5.1-latest.1', fetchImpl });
    expect(latestUpToDate.available).toBe(false);
    // Stable release is older than a newer preview but still reported independently.
    const olderApp = await checkForUpdates('global', { currentVersion: '0.4.1', fetchImpl });
    expect(olderApp.available).toBe(true);
  });

  it('falls back to the GitHub contents API and reports missing branches nicely', async () => {
    const calls: string[] = [];
    const fallbackFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.includes('raw.githubusercontent.com')) return new Response('not found', { status: 404 });
      if (url.includes('api.github.com/repos/skaletun/CodesSkal/contents/UPDATE.json?ref=global')) {
        const manifest = JSON.stringify({ version: '0.6.0', notes: ['Из GitHub API'], downloads: {} });
        return new Response(JSON.stringify({ content: Buffer.from(manifest, 'utf8').toString('base64'), encoding: 'base64' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const ok = await checkForUpdates('global', { currentVersion: '0.5.0', fetchImpl: fallbackFetch });
    expect(ok).toMatchObject({ ok: true, available: true, version: '0.6.0' });
    expect(ok.notes).toEqual(['Из GitHub API']);
    expect(calls.some((url) => url.includes('api.github.com'))).toBe(true);

    const missingFetch = (async () => new Response('{}', { status: 404 })) as typeof fetch;
    const missing = await checkForUpdates('latest', { currentVersion: '0.5.0', fetchImpl: missingFetch });
    expect(missing.ok).toBe(false);
    expect(missing.available).toBe(false);
    expect(missing.error).toContain('dev-latest');

    const invalidFetch = (async () => new Response('{ not json', { status: 200 })) as typeof fetch;
    const invalid = await checkForUpdates('global', { currentVersion: '0.5.0', fetchImpl: invalidFetch });
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain('JSON');

    const badVersionFetch = (async () => new Response(JSON.stringify({ version: 'nightly' }), { status: 200 })) as typeof fetch;
    const badVersion = await checkForUpdates('global', { currentVersion: '0.5.0', fetchImpl: badVersionFetch });
    expect(badVersion.ok).toBe(false);
    expect(badVersion.error).toContain('semver');
  });
});
