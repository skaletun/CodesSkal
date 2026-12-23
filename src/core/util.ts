import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function uid(prefix = ''): string {
  return `${prefix}${randomUUID()}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function truncate(text: string, max: number, note = '\n… [сокращено]'): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - note.length)) + note;
}

export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 20) / 2);
  return `${text.slice(0, half)}\n… [пропущено ${text.length - half * 2} симв.] …\n${text.slice(-half)}`;
}

export function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && (error.name === 'AbortError' || /aborted|abort/i.test(error.message)))
  );
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 мс';
  if (ms < 1000) return `${Math.round(ms)} мс`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} с`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} мин ${seconds} с`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} ГБ`;
}

export function estimateTokens(text: string): number {
  // Cheap heuristic that works for mixed Cyrillic/Latin/code text.
  return Math.ceil(text.length / 3.6);
}

export function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveWithin(root: string, target: string): string {
  const base = path.resolve(root);
  const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(base, target);
  if (!isPathInside(base, resolved)) {
    throw new Error(`Путь вне рабочей папки: ${target}`);
  }
  return resolved;
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeFileAtomic(file: string, data: string | Buffer): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === null || patch === undefined) return base;
  if (Array.isArray(base) || Array.isArray(patch)) return patch as T;
  if (typeof base !== 'object' || typeof patch !== 'object') return patch as T;
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      result[key] !== null &&
      typeof result[key] === 'object'
    ) {
      result[key] = deepMerge(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'item';
}

export function shortId(id: string, length = 8): string {
  return id.replace(/[^a-zA-Z0-9]/g, '').slice(0, length);
}

/** Escape a string for literal use inside a JS RegExp. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Convert a glob such as **\/*.ts or src/*.tsx to a RegExp. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '{') {
      const close = normalized.indexOf('}', i);
      if (close > i) {
        out += `(?:${normalized.slice(i + 1, close).split(',').map(escapeRegExp).join('|')})`;
        i = close;
      } else {
        out += '\\{';
      }
    } else {
      out += escapeRegExp(ch);
    }
  }
  return new RegExp(`^${out}$`, 'i');
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

export function parseFrontmatter(markdown: string): { data: Record<string, string>; body: string } {
  const normalized = markdown.replace(/^\uFEFF/, '');
  if (!normalized.startsWith('---')) return { data: {}, body: normalized.trim() };
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return { data: {}, body: normalized.trim() };
  const raw = normalized.slice(3, end).trim();
  const data: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const match = /^([\w-]+)\s*:\s*(.*)$/.exec(line);
    if (match) data[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return { data, body: normalized.slice(end + 4).replace(/^\r?\n/, '').trim() };
}

export function mimeForExtension(file: string): string {
  const ext = path.extname(file).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.gif': 'image/gif', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.avif': 'image/avif',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
    '.pdf': 'application/pdf', '.json': 'application/json', '.txt': 'text/plain', '.md': 'text/markdown',
  };
  return map[ext] ?? 'application/octet-stream';
}

export function kindForMime(mime: string, file = ''): 'image' | 'audio' | 'video' | 'file' {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  const byExt = mimeForExtension(file);
  if (byExt.startsWith('image/')) return 'image';
  if (byExt.startsWith('audio/')) return 'audio';
  if (byExt.startsWith('video/')) return 'video';
  return 'file';
}
