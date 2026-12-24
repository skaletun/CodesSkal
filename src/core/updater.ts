/**
 * GitHub-branch update checker.
 *
 * The repository keeps an UPDATE.json manifest on each release channel:
 *   - branch "global"     → stable ("Global") updates
 *   - branch "dev-latest" → freshest preview ("Latest") updates, possibly unstable
 *
 * UPDATE.json is read from the branch itself, so publishing an update means committing
 * a new manifest (and, when desired, a new commit/tag) to that branch. No GitHub API
 * rate limit is hit in the normal path: raw.githubusercontent.com is used first and the
 * GitHub contents API is only a fallback.
 */
import { nowIso } from './util.js';

export type UpdateChannel = 'global' | 'latest';

export interface UpdateChannelInfo {
  id: UpdateChannel;
  branch: string;
  label: string;
  description: string;
  stable: boolean;
}

export const UPDATE_CHANNELS: Record<UpdateChannel, UpdateChannelInfo> = {
  global: {
    id: 'global',
    branch: 'global',
    label: 'Global',
    description: 'Стабильные обновления из ветки global. Проверены и рекомендованы для повседневной работы.',
    stable: true,
  },
  latest: {
    id: 'latest',
    branch: 'dev-latest',
    label: 'Latest',
    description: 'Последние обновления из ветки dev-latest. Свежие изменения — ещё не факт, что без ошибок.',
    stable: false,
  },
};

export const DEFAULT_UPDATE_REPO = 'skaletun/CodesSkal';
export const UPDATE_MANIFEST_NAME = 'UPDATE.json';

export interface UpdateManifest {
  version: string;
  channel?: UpdateChannel;
  publishedAt?: string;
  notes?: string[];
  commit?: string;
  downloads?: Record<string, string>;
  releaseUrl?: string;
  repoUrl?: string;
}

export interface UpdateCheckResult {
  ok: boolean;
  channel: UpdateChannel;
  branch: string;
  label: string;
  repo: string;
  currentVersion: string;
  version?: string;
  available: boolean;
  notes: string[];
  publishedAt?: string;
  commit?: string;
  downloads: Record<string, string>;
  releaseUrl?: string;
  repoUrl: string;
  htmlUrl: string;
  manifestUrl: string;
  checkedAt: string;
  error?: string;
}

export interface UpdateCheckOptions {
  currentVersion: string;
  repo?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Normalize "v1.2.3" → "1.2.3"; returns undefined for non-semver strings. */
export function normalizeVersion(input: string): string | undefined {
  const value = input.trim().replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value)) return undefined;
  return value;
}

/**
 * Semantic-version comparison including pre-release identifiers.
 * Returns 1 if a > b, -1 if a < b, 0 if equal. Invalid versions compare as 0.
 */
export function compareVersions(a: string, b: string): number {
  const pa = normalizeVersion(a);
  const pb = normalizeVersion(b);
  if (!pa || !pb) return 0;
  const cleanA = pa.split('+')[0];
  const cleanB = pb.split('+')[0];
  const dashA = cleanA.indexOf('-');
  const dashB = cleanB.indexOf('-');
  const coreA = dashA >= 0 ? cleanA.slice(0, dashA) : cleanA;
  const preA = dashA >= 0 ? cleanA.slice(dashA + 1) : '';
  const coreB = dashB >= 0 ? cleanB.slice(0, dashB) : cleanB;
  const preB = dashB >= 0 ? cleanB.slice(dashB + 1) : '';
  const numsA = coreA.split('.').map(Number);
  const numsB = coreB.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (numsA[i] !== numsB[i]) return numsA[i] > numsB[i] ? 1 : -1;
  }
  if (!preA && !preB) return 0;
  if (!preA) return 1; // release > prerelease with same core
  if (!preB) return -1;
  const idsA = preA.split('.');
  const idsB = preB.split('.');
  const len = Math.max(idsA.length, idsB.length);
  for (let i = 0; i < len; i++) {
    const x = idsA[i];
    const y = idsB[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : NaN;
    const ny = /^\d+$/.test(y) ? Number(y) : NaN;
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      if (nx !== ny) return nx > ny ? 1 : -1;
    } else if (Number.isFinite(nx)) return -1; // numeric identifiers have lower precedence
    else if (Number.isFinite(ny)) return 1;
    else if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function parseManifest(raw: unknown): UpdateManifest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const version = normalizeVersion(String(obj.version ?? ''));
  if (!version) return undefined;
  const notesRaw = obj.notes ?? obj.changelog ?? [];
  let notes: string[] = [];
  if (Array.isArray(notesRaw)) notes = notesRaw.map(String).map((s) => s.trim()).filter(Boolean);
  else if (typeof notesRaw === 'string') notes = notesRaw.split(/\r?\n/).map((s) => s.replace(/^[-*•]\s*/, '').trim()).filter(Boolean);
  const downloads: Record<string, string> = {};
  if (obj.downloads && typeof obj.downloads === 'object' && !Array.isArray(obj.downloads)) {
    for (const [key, value] of Object.entries(obj.downloads as Record<string, unknown>)) {
      if (typeof value === 'string' && /^https?:\/\//i.test(value)) downloads[key] = value;
    }
  }
  const channel = obj.channel === 'latest' || obj.channel === 'global' ? obj.channel : undefined;
  return {
    version,
    ...(channel ? { channel } : {}),
    ...(typeof obj.publishedAt === 'string' ? { publishedAt: obj.publishedAt } : {}),
    notes,
    ...(typeof obj.commit === 'string' ? { commit: obj.commit } : {}),
    downloads,
    ...(typeof obj.releaseUrl === 'string' ? { releaseUrl: obj.releaseUrl } : {}),
    ...(typeof obj.repoUrl === 'string' ? { repoUrl: obj.repoUrl } : {}),
  };
}

/** Check one channel for a newer version. Never throws: failures come back as { ok:false, error }. */
export async function checkForUpdates(channel: UpdateChannel, options: UpdateCheckOptions): Promise<UpdateCheckResult> {
  const info = UPDATE_CHANNELS[channel] ?? UPDATE_CHANNELS.global;
  const repo = (options.repo || process.env.CODESKAL_UPDATE_REPO || DEFAULT_UPDATE_REPO).replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
  const currentVersion = normalizeVersion(options.currentVersion) ?? options.currentVersion;
  const repoUrl = `https://github.com/${repo}`;
  const htmlUrl = `${repoUrl}/tree/${info.branch}`;
  const manifestUrl = `https://raw.githubusercontent.com/${repo}/${info.branch}/${UPDATE_MANIFEST_NAME}`;
  const base: UpdateCheckResult = {
    ok: false,
    channel: info.id,
    branch: info.branch,
    label: info.label,
    repo,
    currentVersion,
    available: false,
    notes: [],
    downloads: {},
    releaseUrl: `${repoUrl}/releases`,
    repoUrl,
    htmlUrl,
    manifestUrl,
    checkedAt: nowIso(),
  };
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 12_000);
  const token = process.env.CODESKAL_UPDATE_TOKEN || process.env.GITHUB_TOKEN;
  const headers: Record<string, string> = {
    accept: 'application/vnd.github.raw+json, application/json, text/plain;q=0.9',
    'user-agent': `CodesSkal-Updater/${currentVersion}`,
    'cache-control': 'no-cache',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  let text = '';
  let lastStatus = 0;
  let lastError = '';
  try {
    // Normal path: commit-addressed raw file on the chosen branch (no API rate limits).
    const rawUrl = `${manifestUrl}?t=${Date.now()}`;
    let response: Response | undefined;
    try {
      response = await fetchImpl(rawUrl, { headers, signal: controller.signal, cache: 'no-store' } as RequestInit);
      if (response.ok) text = await response.text();
      else { lastStatus = response.status; lastError = `HTTP ${response.status}`; }
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') throw error;
      lastError = (error as Error)?.message ?? String(error);
    }
    // Fallback: GitHub contents API (useful for private mirrors or if raw is unavailable).
    if (!text) {
      const apiUrl = `https://api.github.com/repos/${repo}/contents/${UPDATE_MANIFEST_NAME}?ref=${encodeURIComponent(info.branch)}`;
      const response2 = await fetchImpl(apiUrl, { headers, signal: controller.signal, cache: 'no-store' } as RequestInit);
      if (response2.ok) {
        const raw = await response2.text();
        try {
          const parsed = JSON.parse(raw) as { content?: string; encoding?: string };
          text = parsed.content ? (parsed.encoding === 'base64' ? Buffer.from(parsed.content.replace(/\s+/g, ''), 'base64').toString('utf8') : parsed.content) : raw;
        } catch {
          text = raw;
        }
      } else if (!lastError || lastError === 'HTTP 404') {
        lastStatus = response2.status;
        lastError = `HTTP ${response2.status}`;
      }
    }
  } catch (error) {
    const aborted = (error as Error)?.name === 'AbortError';
    return { ...base, checkedAt: nowIso(), error: aborted ? 'Сервер обновлений не ответил вовремя.' : `Не удалось связаться с GitHub: ${(error as Error)?.message ?? String(error)}` };
  } finally {
    clearTimeout(timeout);
  }
  if (!text) {
    return {
      ...base,
      checkedAt: nowIso(),
      error: lastStatus === 404
        ? `Ветка ${info.branch} или файл ${UPDATE_MANIFEST_NAME} пока не опубликованы в ${repo}.`
        : `Не удалось получить ${UPDATE_MANIFEST_NAME} из ветки ${info.branch}${lastError ? ` (${lastError})` : ''}.`,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { ...base, checkedAt: nowIso(), error: `Файл ${UPDATE_MANIFEST_NAME} в ветке ${info.branch} содержит некорректный JSON.` };
  }
  const manifest = parseManifest(raw);
  if (!manifest) {
    return { ...base, checkedAt: nowIso(), error: `В ${UPDATE_MANIFEST_NAME} ветки ${info.branch} не указана корректная версия (semver).` };
  }
  const available = compareVersions(manifest.version, currentVersion) > 0;
  return {
    ...base,
    ok: true,
    version: manifest.version,
    available,
    notes: manifest.notes ?? [],
    ...(manifest.publishedAt ? { publishedAt: manifest.publishedAt } : {}),
    ...(manifest.commit ? { commit: manifest.commit } : {}),
    downloads: manifest.downloads ?? {},
    ...(manifest.releaseUrl ? { releaseUrl: manifest.releaseUrl } : {}),
    repoUrl: manifest.repoUrl || repoUrl,
    checkedAt: nowIso(),
  };
}
