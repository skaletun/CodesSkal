import type { Locale } from '../../core/types';

export function basename(p: string): string {
  if (!p) return '';
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function shortPath(p: string, max = 44): string {
  if (!p || p.length <= max) return p;
  return `…${p.slice(-(max - 1))}`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace('.', ',')}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1).replace('.', ',')}k`;
  return n.toLocaleString('ru-RU');
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return '0 Б';
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1).replace('.', ',')} КБ`;
  return `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} МБ`;
}

export function formatTime(iso: string, locale: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString(locale === 'en' ? 'en-US' : 'ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export function formatDateTime(iso: string, locale: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(locale === 'en' ? 'en-US' : 'ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function formatRelativeTime(iso: string, locale: Locale): string {
  const d = new Date(iso).getTime();
  if (!Number.isFinite(d)) return '';
  const diff = Date.now() - d;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return locale === 'en' ? 'just now' : 'только что';
  if (minutes < 60) return locale === 'en' ? `${minutes}m ago` : `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24 && new Date(iso).toDateString() === new Date().toDateString()) {
    return formatTime(iso, locale);
  }
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (new Date(iso).toDateString() === yesterday.toDateString()) {
    return locale === 'en' ? `Yesterday, ${formatTime(iso, locale)}` : `Вчера, ${formatTime(iso, locale)}`;
  }
  if (diff < 7 * 86_400_000) {
    return new Date(iso).toLocaleDateString(locale === 'en' ? 'en-US' : 'ru-RU', { weekday: 'short' });
  }
  return new Date(iso).toLocaleDateString(locale === 'en' ? 'en-US' : 'ru-RU', { day: 'numeric', month: 'short' });
}

export type SessionGroupKey = 'today' | 'yesterday' | 'week' | 'earlier';

export function groupSessionDate(iso: string): SessionGroupKey {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return 'today';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'yesterday';
  const diff = now.getTime() - d.getTime();
  if (diff < 7 * 86_400_000) return 'week';
  return 'earlier';
}

export function languageFromFilename(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'TypeScript', tsx: 'TSX', js: 'JavaScript', jsx: 'JSX', mjs: 'JavaScript', cjs: 'JavaScript',
    json: 'JSON', md: 'Markdown', css: 'CSS', scss: 'SCSS', html: 'HTML', vue: 'Vue', svelte: 'Svelte',
    py: 'Python', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin', c: 'C', h: 'C', cpp: 'C++', hpp: 'C++',
    cs: 'C#', rb: 'Ruby', php: 'PHP', sh: 'Shell', bash: 'Shell', ps1: 'PowerShell', yml: 'YAML', yaml: 'YAML',
    toml: 'TOML', xml: 'XML', sql: 'SQL', svg: 'SVG', txt: 'Text', lock: 'Lockfile', gitignore: 'Git',
  };
  return map[ext] ?? (ext ? ext.toUpperCase() : 'Text');
}
