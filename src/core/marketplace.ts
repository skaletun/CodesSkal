import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as tar from 'tar';
import { ensureDir, isPathInside, nowIso, parseFrontmatter, resolveWithin, slugify, uid } from './util.js';
import { getHomeDir, loadConfig, saveConfig } from './config.js';
import { extensionFolder, extensionRoot, populateExtension, type ExtensionScope } from './extension-files.js';
import type { McpServerConfig } from './types.js';
import type {
  MarketplaceCategory,
  MarketplaceEnvVar,
  MarketplaceHeaderField,
  MarketplaceInstallResult,
  MarketplaceInstallValues,
  MarketplaceInstalledRecord,
  MarketplaceItem,
  MarketplaceMcpItem,
  MarketplaceMcpMethod,
  MarketplacePage,
  MarketplacePluginItem,
  MarketplaceSkillItem,
  MarketplaceSource,
} from './marketplace-types.js';

const execFileAsync = promisify(execFile);
const USER_AGENT = 'CodesSkal-Marketplace/0.9.10';
const MCP_REGISTRY = 'https://registry.modelcontextprotocol.io/v0/servers';
const TTL_SEARCH = 5 * 60_000;
const TTL_FEATURED = 20 * 60_000;
const TTL_SKILLS = 30 * 60_000;
const TTL_PLUGINS = 30 * 60_000;

interface CacheEntry {
  expiresAt: number;
  value: unknown;
}

interface DiskCache<T> {
  savedAt: number;
  data: T;
}

interface MarketplaceStoreFile {
  version: 1;
  installed: Record<string, MarketplaceInstalledRecord>;
}

interface CatalogResult<T> {
  items: T[];
  warnings: string[];
  fetchedAt: string;
}

interface RawRegistryPackage {
  registryType?: string;
  identifier?: string;
  version?: string;
  runtimeHint?: string;
  runtimeArguments?: unknown[];
  packageArguments?: unknown[];
  environmentVariables?: unknown[];
  transport?: { type?: string };
  [key: string]: unknown;
}

interface SkillSource {
  key: string;
  label: string;
  repo: string;
  branch: string;
  paths: string[];
  homepage: string;
}

interface PluginCatalogSource {
  key: string;
  label: string;
  repo: string;
  branch: string;
}

interface PluginSourceSpec {
  sourceType: 'git-subdir' | 'url' | 'relative';
  repoUrl: string;
  subdir: string;
  ref: string;
  sha?: string;
}

interface PluginInstallSpec extends PluginSourceSpec {
  sourceRepo: string;
  sourceLabel: string;
}

const SKILL_SOURCES: SkillSource[] = [
  { key: 'anthropic', label: 'Anthropic Skills', repo: 'anthropics/skills', branch: 'main', paths: ['skills'], homepage: 'https://github.com/anthropics/skills' },
  { key: 'openai', label: 'OpenAI Skills', repo: 'openai/skills', branch: 'main', paths: ['skills/.curated', 'skills/.system'], homepage: 'https://github.com/openai/skills' },
  { key: 'superpowers', label: 'Superpowers · obra', repo: 'obra/superpowers', branch: 'main', paths: ['skills'], homepage: 'https://github.com/obra/superpowers' },
  { key: 'vercel', label: 'Vercel Skills', repo: 'vercel-labs/skills', branch: 'main', paths: ['skills'], homepage: 'https://github.com/vercel-labs/skills' },
];

const PLUGIN_SOURCES: PluginCatalogSource[] = [
  { key: 'official', label: 'Claude Plugins · Official', repo: 'anthropics/claude-plugins-official', branch: 'main' },
  { key: 'community', label: 'Claude Plugins · Community', repo: 'anthropics/claude-plugins-community', branch: 'main' },
];

const MCP_FEATURED_QUERIES = ['filesystem', 'github', 'notion', 'playwright', 'sqlite', 'postgres', 'slack', 'memory', 'browser', 'fetch', 'google drive', 'linear', 'sentry', 'stripe'];

const CATEGORY_LABELS: Record<string, string> = {
  development: 'Разработка', testing: 'Тестирование', design: 'Дизайн', productivity: 'Продуктивность', security: 'Безопасность',
  database: 'Базы данных', automation: 'Автоматизация', writing: 'Текст и документы', marketing: 'Маркетинг', finance: 'Финансы',
  data: 'Данные', files: 'Файлы', web: 'Веб и поиск', ai: 'ИИ и медиа', communication: 'Коммуникации', planning: 'Планирование',
  education: 'Обучение', location: 'Геолокация', other: 'Другое',
};

const NON_CHAT_PLUGIN_CATEGORY: Record<string, string> = {
  'developer tools': 'development', developers: 'development', dev: 'development', code: 'development', programming: 'development',
  'developer-tools': 'development', 'dev-tools': 'development',
  docs: 'writing', documentation: 'writing', documents: 'writing', content: 'writing', writing: 'writing', copywriting: 'writing',
  deploy: 'automation', deployment: 'automation', devops: 'automation', monitoring: 'automation', workflow: 'automation', workflows: 'automation',
  migration: 'database', migrations: 'database', data: 'data', analytics: 'data', math: 'data', research: 'data',
  learning: 'education', location: 'location', communication: 'communication', integrations: 'productivity',
};

function rec(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function sha1(value: string | Buffer): string {
  return createHash('sha1').update(value).digest('hex');
}

function gitBlobSha(value: string | Buffer): string {
  const buffer = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex');
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function baseUrlForError(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function hashDirectory(root: string): string {
  const hash = createHash('sha1');
  const walk = (dir: string, rel: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel);
      else if (entry.isFile()) {
        hash.update(childRel);
        hash.update('\0');
        hash.update(fs.readFileSync(path.join(dir, entry.name)));
        hash.update('\0');
      }
    }
  };
  walk(root, '');
  return hash.digest('hex');
}

function normalizeCategory(raw: string | undefined, text: string, kind: 'mcp' | 'plugin' | 'skill'): string {
  const normalizedRaw = raw?.trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (normalizedRaw) {
    const alias = NON_CHAT_PLUGIN_CATEGORY[normalizedRaw];
    if (alias) return alias;
    const known = CATEGORY_LABELS[normalizedRaw];
    if (known) return normalizedRaw;
    if (kind === 'plugin') return normalizedRaw.replace(/[^\p{L}\p{N}-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'other';
  }
  const lower = text.toLowerCase();
  if (kind === 'skill') {
    if (/design(?!ed\b)|frontend|\bcanvas\b|\btheme\b|\bbrand\b|\bart\b|\bui\b|\bcreative\b/.test(lower)) return 'design';
    if (/docx|xlsx|pptx|pdf|spreadsheet|slides|document|doc-?coauthor|internal-comms/.test(lower)) return 'writing';
    if (/brainstorm|plan|workflow|review|execut|subagent|agent-?sdk|debug|research/.test(lower)) return 'planning';
    if (/data|analysis|jupyter|notebook|sql|finance|math/.test(lower)) return 'data';
    if (/deploy|automation|ci\b|netlify|cloudflare|render|figma|slack|notion|linear/.test(lower)) return 'automation';
    if (/test|playwright|web|app|api|code|cli|mcp|build|develop|cursor|typescript|python|react/.test(lower)) return 'development';
    return 'other';
  }
  const rules: Array<[string, RegExp]> = [
    ['database', /sql\b|sqlite|postgres|mysql|mongo|redis|database|supabase|prisma|neon\b|clickhouse|snowflake|bigquery|duckdb/],
    ['files', /file|filesystem|storage|drive|dropbox|onedrive|s3\b|bucket|directory|pdf\b|document/],
    ['finance', /finance|stock|crypto|payment|stripe|bank|invoice|accounting|price|trading|tax/],
    ['design', /\bfigma\b|design(?!ed\b)|\bcanvas\b|\btheme\b|\bbrand\b|\bimage\b|\bphoto\b|\bvideo\b|\baudio\b|\bmusic\b|\bart\b|\bui\b|\bslides?\b/],
    ['security', /security|auth\b|oauth|secret|vault|audit|scan|permission|sentinel|sentry|guard/],
    ['web', /search|browser|playwright|fetch|http\b|web\b|url\b|crawl|scrape|firecrawl|exa\b|perplexity|seo\b/],
    ['communication', /slack|discord|telegram|whatsapp|email|gmail|calendar|meeting|zoom|teams|twilio|sms\b|chat/],
    ['productivity', /notion|obsidian|todo|task|trello|asana|jira|linear|notes?\b|spreadsheet|excel|docs?\b/],
    ['ai', /openai|anthropic|gemini|\bai\b|llm\b|embedding|vector|memory|knowledge|rag\b|prompt|hugging/],
    ['development', /github|gitlab|\bgit\b|code|developer|docker|kubernetes|npm\b|package|vercel|cloudflare|deploy|terminal|shell|playwright|testing|sdk\b/],
  ];
  for (const [category, pattern] of rules) if (pattern.test(lower)) return category;
  return 'other';
}

function deriveAuthor(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  const obj = rec(value);
  return str(obj?.name) || str(obj?.login);
}

function registryArgs(raw: unknown[]): string[] {
  const out: string[] = [];
  for (const item of raw) {
    const obj = rec(item);
    if (!obj) continue;
    const type = str(obj.type);
    const value = str(obj.value);
    const name = str(obj.name);
    if (type === 'named' && name) {
      const flag = name.startsWith('-') ? name : `--${name}`;
      out.push(flag);
      if (value) out.push(value);
    } else if (value) {
      out.push(value);
    }
  }
  return out;
}

function registryEnv(raw: unknown[]): MarketplaceEnvVar[] {
  const out: MarketplaceEnvVar[] = [];
  for (const item of raw) {
    const obj = rec(item);
    const name = str(obj?.name);
    if (!obj || !name) continue;
    const variables = rec(obj.variables);
    out.push({
      name,
      description: str(obj.description),
      required: obj.isRequired === true,
      secret: obj.isSecret === true,
      defaultValue: str(obj.default) || (!variables ? str(obj.value) : undefined),
      placeholder: str(obj.placeholder) || (variables ? str(obj.value) : undefined),
      format: str(obj.format),
    });
  }
  return out;
}

function registryHeaders(raw: unknown[]): MarketplaceHeaderField[] {
  const out: MarketplaceHeaderField[] = [];
  for (const item of raw) {
    const obj = rec(item);
    const name = str(obj?.name);
    if (!obj || !name) continue;
    out.push({
      name,
      description: str(obj.description),
      required: false,
      secret: obj.isSecret === true,
      value: str(obj.value),
      placeholder: str(obj.placeholder),
    });
  }
  return out;
}

function methodPriority(method: MarketplaceMcpMethod): number {
  if (method.runtime === 'remote') return method.transport === 'streamable-http' ? 10 : 60;
  if (method.runtime === 'npx') return 20;
  if (method.runtime === 'uvx') return 30;
  if (method.runtime === 'docker') return 40;
  if (method.runtime === 'dnx') return 50;
  return 70;
}

function runtimeCommand(runtime: 'npx' | 'uvx' | 'docker' | 'dnx', win: boolean): string {
  if (runtime === 'npx') return win ? 'npx.cmd' : 'npx';
  if (runtime === 'uvx') return win ? 'uvx.exe' : 'uvx';
  if (runtime === 'dnx') return win ? 'dnx.cmd' : 'dnx';
  return 'docker';
}

function registryPackageMethod(pkg: RawRegistryPackage, index: number): MarketplaceMcpMethod | undefined {
  const registryType = str(pkg.registryType)?.toLowerCase();
  const identifier = str(pkg.identifier);
  if (!registryType || !identifier) return undefined;
  const version = str(pkg.version);
  const runtimeHint = str(pkg.runtimeHint)?.toLowerCase();
  const runtimeArgs = registryArgs(list(pkg.runtimeArguments));
  const packageArgs = registryArgs(list(pkg.packageArguments));
  const envVars = registryEnv(list(pkg.environmentVariables));
  const win = process.platform === 'win32';
  if (registryType === 'npm') {
    const runner = runtimeHint === 'pnpm' ? 'pnpm' : runtimeHint === 'bun' || runtimeHint === 'bunx' ? 'bunx' : 'npx';
    const command = win ? (runner === 'npx' ? 'npx.cmd' : runner === 'pnpm' ? 'pnpm.cmd' : 'bunx.cmd') : runner;
    const args = [...runtimeArgs];
    if (runner === 'npx' && !args.some((arg) => arg === '-y' || arg === '--yes')) args.push('-y');
    args.push(`${identifier}${version ? `@${version}` : ''}`, ...packageArgs);
    return {
      id: `npm-${index}`, label: `npm · ${runner}`, runtime: runner === 'pnpm' || runner === 'bunx' ? 'other' : 'npx',
      description: `${identifier}${version ? `@${version}` : ''}`, command, args, transport: 'stdio', envVars,
      requirements: [runner === 'npx' ? 'npx (Node.js)' : runner],
    };
  }
  if (registryType === 'pypi') {
    const runner = runtimeHint === 'pipx' ? 'pipx' : 'uvx';
    const spec = `${identifier}${version ? `==${version}` : ''}`;
    const args = runner === 'pipx' ? ['run', spec, ...packageArgs] : [...runtimeArgs, spec, ...packageArgs];
    return {
      id: `pypi-${index}`, label: `PyPI · ${runner}`, runtime: runner === 'pipx' ? 'other' : 'uvx', description: spec,
      command: win ? (runner === 'pipx' ? 'pipx.exe' : 'uvx.exe') : runner, args, transport: 'stdio', envVars,
      requirements: [runner === 'pipx' ? 'pipx (Python)' : 'uvx (uv, Python)'],
    };
  }
  if (registryType === 'oci') {
    const image = `${identifier}${version ? `:${version}` : ''}`;
    const envFlags = envVars.flatMap((env) => ['-e', env.name]);
    return {
      id: `oci-${index}`, label: 'OCI · Docker', runtime: 'docker', description: image,
      command: 'docker', args: ['run', '--rm', '-i', ...envFlags, ...runtimeArgs, image, ...packageArgs], transport: 'stdio', envVars,
      requirements: ['Docker'],
    };
  }
  if (registryType === 'nuget') {
    const spec = `${identifier}${version ? `@${version}` : ''}`;
    return {
      id: `nuget-${index}`, label: 'NuGet · dnx', runtime: 'dnx', description: spec,
      command: runtimeCommand('dnx', win), args: [...runtimeArgs, spec, ...packageArgs], transport: 'stdio', envVars,
      requirements: ['.NET SDK (dnx)'],
    };
  }
  return undefined;
}

function mapRegistryServer(entry: unknown, index: number): MarketplaceMcpItem | undefined {
  const wrapper = rec(entry);
  const server = rec(wrapper?.server) ?? wrapper;
  if (!server) return undefined;
  const name = str(server.name);
  if (!name) return undefined;
  const official = rec(rec(wrapper?._meta)?.['io.modelcontextprotocol.registry/official']);
  if (official?.isLatest === false) return undefined;
  const methods: MarketplaceMcpMethod[] = [];
  list(server.remotes).forEach((raw, i) => {
    const remote = rec(raw);
    const url = str(remote?.url);
    const type = str(remote?.type)?.toLowerCase();
    if (!url || !/^https?:\/\//i.test(url) || !type) return;
    if (type !== 'streamable-http' && type !== 'sse' && type !== 'http') return;
    const transport = type === 'sse' ? 'sse' : 'streamable-http';
    methods.push({
      id: `remote-${i}`, label: transport === 'sse' ? 'Удалённый MCP · HTTP + SSE' : 'Удалённый MCP · Streamable HTTP',
      runtime: 'remote', transport, url, headers: registryHeaders(list(remote?.headers)), description: url,
    });
  });
  list(server.packages).forEach((raw, i) => {
    const pkg = rec(raw) as RawRegistryPackage | undefined;
    if (!pkg) return;
    const method = registryPackageMethod(pkg, i);
    if (method) methods.push(method);
  });
  if (!methods.length) return undefined;
  methods.sort((a, b) => methodPriority(a) - methodPriority(b) || a.id.localeCompare(b.id));
  const title = str(server.title) || name;
  const description = str(server.description) || title;
  const repository = rec(server.repository);
  const repositoryUrl = str(repository?.url);
  const websiteUrl = str(server.websiteUrl);
  const namespace = name.includes('/') ? name.split('/')[0] : undefined;
  const icon = list(server.icons).map((i) => str(rec(i)?.src)).find(Boolean);
  const article = `${title} ${description} ${name}`;
  return {
    id: `mcp:${name}`, kind: 'mcp', name, title, description,
    category: normalizeCategory(undefined, article, 'mcp'), tags: [],
    author: namespace, homepage: websiteUrl || repositoryUrl, repository: repositoryUrl,
    source: 'MCP Registry', sourceUrl: 'https://registry.modelcontextprotocol.io', sourceKey: 'mcp-registry',
    version: str(server.version) || 'unknown', registryName: name, icon, websiteUrl,
    updatedAt: str(official?.updatedAt) || str(official?.publishedAt), methods, primaryMethod: methods[0].runtime,
  };
}

function githubRepoInfo(repoUrl: string): { owner: string; repo: string } | undefined {
  try {
    const cleaned = repoUrl.trim().replace(/\.git$/i, '');
    const u = new URL(cleaned);
    if (!/(^|\.)github\.com$/i.test(u.hostname)) return undefined;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return undefined;
    return { owner: parts[0], repo: parts[1].replace(/\.git$/i, '') };
  } catch {
    return undefined;
  }
}

function parsePluginSource(entry: Record<string, unknown>, catalog: { key: string; label: string; repo: string; branch: string }): PluginSourceSpec | undefined {
  const raw = entry.source;
  if (typeof raw === 'string') {
    const subdir = raw.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
    if (!subdir) return undefined;
    return { sourceType: 'relative', repoUrl: `https://github.com/${catalog.repo}`, subdir, ref: catalog.branch };
  }
  const obj = rec(raw);
  if (!obj) return undefined;
  const type = str(obj.source);
  let url = str(obj.url);
  if (url && type === 'git-subdir' && !/^https?:\/\//i.test(url) && /^[\w.-]+\/[\w.-]+(?:\.git)?$/.test(url)) {
    // Some community marketplace entries use the GitHub "owner/repo" shorthand.
    url = `https://github.com/${url.replace(/\.git$/i, '')}`;
  }
  if (!url || !/^https?:\/\//i.test(url)) return undefined;
  if (type === 'git-subdir') {
    const subdir = (str(obj.path) || '').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
    return { sourceType: 'git-subdir', repoUrl: url, subdir, ref: str(obj.ref) || 'main', sha: str(obj.sha) };
  }
  if (type === 'url') return { sourceType: 'url', repoUrl: url, subdir: '', ref: str(obj.ref) || 'main', sha: str(obj.sha) };
  return undefined;
}

function mapPluginEntry(entry: Record<string, unknown>, catalog: PluginCatalogSource, index: number): MarketplacePluginItem | undefined {
  const rawName = str(entry.name) || str(entry.id);
  if (!rawName) return undefined;
  const sourceSpec = parsePluginSource(entry, catalog);
  if (!sourceSpec) return undefined;
  const description = str(entry.description) || str(entry.displayName) || rawName;
  const title = str(entry.displayName) || rawName;
  const author = deriveAuthor(entry.author) || (sourceSpec.repoUrl.includes(catalog.repo) ? undefined : (() => { try { return new URL(sourceSpec.repoUrl).pathname.split('/').filter(Boolean)[0]; } catch { return undefined; } })());
  const rawCategory = str(entry.category);
  const fingerprint = sourceSpec.sha || sha1(JSON.stringify({ name: rawName, source: entry.source, description }));
  const id = `plugin:${catalog.key}:${slugify(rawName)}`;
  return {
    id, kind: 'plugin', name: rawName, title, description,
    category: normalizeCategory(rawCategory, `${rawName} ${description} ${title}`, 'plugin'),
    author: author || (catalog.key === 'official' ? 'Anthropic' : 'Community'), homepage: str(entry.homepage) || str(entry.repository),
    repository: sourceSpec.repoUrl, source: catalog.label, sourceUrl: `https://github.com/${catalog.repo}`, sourceKey: catalog.key,
    catalogKey: catalog.key, sourceRepo: catalog.repo, sourceLabel: catalog.label, sourceType: sourceSpec.sourceType,
    ref: sourceSpec.ref, subdir: sourceSpec.subdir, sha: sourceSpec.sha, versionText: fingerprint.slice(0, 10),
    compatibility: 'Claude Code plugin: навыки и команды устанавливаются напрямую, MCP-конфигурация адаптируется.',
  };
}

function convertClaudeHooks(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const root = rec(raw);
  if (!root) return out;
  const hooksRoot = rec(root.hooks) ?? root;
  const eventMap: Record<string, string> = {
    SessionStart: 'session.start', UserPromptSubmit: 'user.prompt', PreToolUse: 'tool.before', PostToolUse: 'tool.after', SessionEnd: 'session.end',
  };
  for (const [claudeEvent, ourEvent] of Object.entries(eventMap)) {
    const entries = list(hooksRoot[claudeEvent]);
    for (const entry of entries) {
      const obj = rec(entry);
      if (!obj) continue;
      const hookList = Array.isArray(obj.hooks) ? obj.hooks : [obj];
      for (const hook of hookList) {
        const h = rec(hook);
        const command = str(h?.command);
        if (!h || !command || (h.type && str(h.type) !== 'command')) continue;
        const adapted = command
          .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, '.')
          .replace(/\$CLAUDE_PLUGIN_ROOT(?![A-Za-z0-9_])/g, '.');
        (out[ourEvent] ??= []).push(adapted);
      }
    }
  }
  return out;
}

function replacePluginRootDeep(value: unknown, pluginRoot: string): unknown {
  if (typeof value === 'string') return value.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, pluginRoot).replace(/\$CLAUDE_PLUGIN_ROOT(?![A-Za-z0-9_])/g, pluginRoot);
  if (Array.isArray(value)) return value.map((item) => replacePluginRootDeep(item, pluginRoot));
  const obj = rec(value);
  if (obj) return Object.fromEntries(Object.entries(obj).map(([key, item]) => [key, replacePluginRootDeep(item, pluginRoot)]));
  return value;
}

function itemFingerprint(item: MarketplaceItem): string {
  if (item.kind === 'mcp') return item.version;
  if (item.kind === 'skill') return item.sha || item.versionText || '';
  return item.sha || item.versionText || '';
}

function sanitizeSubdir(subdir: string): string[] {
  return subdir.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.').map((part) => {
    if (part === '..') throw new Error('Некорректный путь внутри архива.');
    return part;
  });
}

function regularExtensionEntry(source: string): boolean {
  const stat = fs.lstatSync(source);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('Расширение должно содержать обычные файлы и папки без символических ссылок.');
  return true;
}

export class MarketplaceService {
  private fetchImpl: typeof fetch;
  private cacheDirOverride?: string;
  private memory = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<unknown>>();
  private locks = new Map<string, Promise<void>>();

  constructor(options: { fetchImpl?: typeof fetch; cacheDir?: string } = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cacheDirOverride = options.cacheDir;
  }

  // -----------------------------------------------------------------------
  // Cache and installed-state helpers
  // -----------------------------------------------------------------------
  private cacheDir(): string {
    return this.cacheDirOverride ?? path.join(getHomeDir(), 'marketplace', 'cache');
  }

  private storePath(): string {
    return path.join(getHomeDir(), 'marketplace', 'installed.json');
  }

  private readDiskCache<T>(name: string): DiskCache<T> | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.cacheDir(), name), 'utf8')) as DiskCache<T>;
      if (typeof parsed?.savedAt === 'number' && parsed.data !== undefined) return parsed;
    } catch {
      // no cache yet
    }
    return undefined;
  }

  private writeDiskCache(name: string, data: unknown): void {
    try {
      ensureDir(this.cacheDir());
      fs.writeFileSync(path.join(this.cacheDir(), name), JSON.stringify({ savedAt: Date.now(), data }));
    } catch {
      // cache is best-effort
    }
  }

  private async cached<T>(key: string, ttlMs: number, loader: () => Promise<T>, options: { disk?: string; allowFreshDisk?: boolean } = {}): Promise<T> {
    const now = Date.now();
    const hit = this.memory.get(key);
    if (hit && hit.expiresAt > now) return hit.value as T;
    const active = this.inflight.get(key);
    if (active) return active as Promise<T>;
    const disk = options.disk ? this.readDiskCache<T>(options.disk) : undefined;
    if (disk && options.allowFreshDisk && now - disk.savedAt < ttlMs) {
      const expiresAt = disk.savedAt + ttlMs;
      this.memory.set(key, { expiresAt, value: disk.data });
      return disk.data;
    }
    const pending = (async () => {
      try {
        const value = await loader();
        this.memory.set(key, { expiresAt: Date.now() + ttlMs, value });
        if (options.disk) this.writeDiskCache(options.disk, value);
        this.evictMemory();
        return value;
      } catch (error) {
        if (disk) {
          this.memory.set(key, { expiresAt: Date.now() + 20_000, value: disk.data });
          return disk.data;
        }
        throw error;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, pending);
    return pending;
  }

  private evictMemory(): void {
    if (this.memory.size <= 140) return;
    const entries = [...this.memory.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (let i = 0; i < 40 && i < entries.length; i++) this.memory.delete(entries[i][0]);
  }

  clearCache(kind?: 'mcp' | 'skill' | 'plugin' | 'all'): void {
    const prefix = kind === 'mcp' ? 'mcp' : kind === 'skill' ? 'skill' : kind === 'plugin' ? 'plugin' : '';
    if (!prefix || kind === 'all') this.memory.clear();
    else for (const key of [...this.memory.keys()]) if (key.startsWith(prefix)) this.memory.delete(key);
    const diskFiles = kind === 'skill' ? ['skills-catalog.json'] : kind === 'plugin' ? ['plugins-catalog.json'] : kind === 'mcp' ? ['mcp-featured.json'] : ['skills-catalog.json', 'plugins-catalog.json', 'mcp-featured.json'];
    for (const file of diskFiles) {
      try { fs.rmSync(path.join(this.cacheDir(), file), { force: true }); } catch { /* ignore */ }
    }
  }

  private readStore(): MarketplaceStoreFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storePath(), 'utf8')) as MarketplaceStoreFile;
      if (parsed && parsed.installed && typeof parsed.installed === 'object') return parsed;
    } catch {
      // no store yet
    }
    return { version: 1, installed: {} };
  }

  private writeStore(store: MarketplaceStoreFile): void {
    ensureDir(path.dirname(this.storePath()));
    const tmp = `${this.storePath()}.${uid('tmp_')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    try {
      fs.renameSync(tmp, this.storePath());
    } catch {
      fs.copyFileSync(tmp, this.storePath());
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const chained = previous.then(() => current);
    this.locks.set(key, chained);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }

  private activeInstalled(): Map<string, MarketplaceInstalledRecord> {
    const store = this.readStore();
    const config = loadConfig();
    const map = new Map<string, MarketplaceInstalledRecord>();
    for (const record of Object.values(store.installed)) {
      if (!record || !record.itemId) continue;
      let exists = false;
      if (record.kind === 'mcp') exists = Boolean(config.mcpServers?.[record.installId]);
      else if (record.kind === 'skill') exists = fs.existsSync(path.join(getHomeDir(), 'skills', record.installId, 'SKILL.md')) || fs.existsSync(path.join(getHomeDir(), 'skills', record.installId, 'skill.md'));
      else if (record.kind === 'plugin') exists = fs.existsSync(path.join(getHomeDir(), 'plugins', record.installId, 'plugin.json'));
      if (exists) map.set(record.itemId, record);
    }
    return map;
  }

  private decorate<T extends MarketplaceItem>(item: T, active: Map<string, MarketplaceInstalledRecord>): T {
    const record = active.get(item.id);
    if (!record) return { ...item, installed: false, updateAvailable: false };
    const fingerprint = itemFingerprint(item);
    return {
      ...item, installed: true, installId: record.installId, installedVersion: record.version, installedAt: record.installedAt, ...(record.methodId ? { installedMethodId: record.methodId } : {}),
      updateAvailable: Boolean(fingerprint && record.fingerprint && fingerprint !== record.fingerprint),
    };
  }

  // -----------------------------------------------------------------------
  // MCP Registry
  // -----------------------------------------------------------------------
  private async registryRequest(search: string | undefined, cursor: string | undefined, limit: number, timeoutMs = 10_000): Promise<{ servers: unknown[]; nextCursor?: string }> {
    const params = new URLSearchParams({ version: 'latest', limit: String(limit) });
    if (search) params.set('search', search);
    if (cursor) params.set('cursor', cursor);
    const url = `${MCP_REGISTRY}?${params.toString()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': USER_AGENT }, signal: controller.signal });
      if (!response.ok) throw new Error(`MCP Registry ответил HTTP ${response.status}.`);
      const data = await response.json() as { servers?: unknown[]; metadata?: { nextCursor?: string } };
      return { servers: Array.isArray(data.servers) ? data.servers : [], nextCursor: data.metadata?.nextCursor };
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw new Error('MCP Registry не ответил вовремя. Повторите попытку.');
      throw new Error(`Не удалось обратиться к официальному MCP Registry: ${safeError(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async registrySingle(name: string): Promise<MarketplaceMcpItem> {
    const item = await this.cached(`mcp:item:${name}`, TTL_SEARCH, async () => {
      const url = `${MCP_REGISTRY}/${encodeURIComponent(name)}/versions/latest`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await this.fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': USER_AGENT }, signal: controller.signal });
        if (!response.ok) throw new Error(`MCP Registry ответил HTTP ${response.status} для «${name}».`);
        const mapped = mapRegistryServer(await response.json(), 0);
        if (!mapped) throw new Error(`MCP-сервер «${name}» не содержит поддерживаемых способов установки.`);
        return mapped;
      } catch (error) {
        if ((error as Error).name === 'AbortError') throw new Error('MCP Registry не ответил вовремя. Повторите попытку.');
        throw error;
      } finally {
        clearTimeout(timer);
      }
    });
    if (!item) throw new Error(`MCP-сервер «${name}» не найден в реестре.`);
    return item;
  }

  private async registryFeatured(): Promise<CatalogResult<MarketplaceMcpItem>> {
    return this.cached('mcp:featured', TTL_FEATURED, async () => {
      const warnings: string[] = [];
      const seen = new Set<string>();
      const items: MarketplaceMcpItem[] = [];
      const results = await Promise.all(MCP_FEATURED_QUERIES.map(async (query) => {
        try {
          return { query, response: await this.registryRequest(query, undefined, 3, 9000) };
        } catch (error) {
          return { query, error: safeError(error) };
        }
      }));
      for (const result of results) {
        if ('error' in result) {
          if (result.error) warnings.push(result.error);
          continue;
        }
        result.response.servers.forEach((entry, i) => {
          const mapped = mapRegistryServer(entry, i);
          if (!mapped || seen.has(mapped.id)) return;
          seen.add(mapped.id);
          items.push(mapped);
        });
      }
      if (!items.length) {
        const message = warnings[0] || 'MCP Registry вернул пустой список.';
        throw new Error(message);
      }
      return { items, warnings: [...new Set(warnings)].slice(0, 3), fetchedAt: nowIso() };
    }, { disk: 'mcp-featured.json', allowFreshDisk: true });
  }

  async browseMcp(params: { q?: string; cursor?: string; limit?: number; category?: string; installedOnly?: boolean; all?: boolean; featured?: boolean } = {}): Promise<MarketplacePage<MarketplaceMcpItem>> {
    const q = (params.q || '').trim();
    const limit = Math.min(60, Math.max(8, Math.trunc(Number(params.limit) || 24)));
    const active = this.activeInstalled();
    let items: MarketplaceMcpItem[] = [];
    let nextCursor: string | null | undefined;
    let totalAvailable: number | undefined;
    let warnings: string[] = [];
    let cachedAt: string | undefined;
    let featured = false;
    if (!q && !params.all && !params.cursor) {
      featured = true;
      const catalog = await this.registryFeatured();
      items = catalog.items;
      warnings = catalog.warnings;
      cachedAt = catalog.fetchedAt;
      totalAvailable = items.length;
    } else {
      const response = await this.cached(`mcp:search:${q}:${params.cursor || ''}:${limit}`, TTL_SEARCH, async () => {
        const r = await this.registryRequest(q || undefined, params.cursor || undefined, limit);
        return { items: r.servers.map((entry, index) => mapRegistryServer(entry, index)).filter((item): item is MarketplaceMcpItem => Boolean(item)), nextCursor: r.nextCursor };
      });
      items = response.items;
      nextCursor = response.nextCursor ?? null;
      cachedAt = nowIso();
    }
    const configForValues = loadConfig();
    const decorated = items.map((item) => {
      const decoratedItem = this.decorate(item, active);
      if (decoratedItem.installed && decoratedItem.installId) {
        const current = configForValues.mcpServers?.[decoratedItem.installId];
        if (current) {
          decoratedItem.installedValues = {
            ...(current.env && Object.keys(current.env).length ? { env: Object.fromEntries(Object.entries(current.env).filter(([, value]) => typeof value === 'string')) } : {}),
            ...(current.headers && Object.keys(current.headers).length ? { headers: Object.fromEntries(Object.entries(current.headers).filter(([, value]) => typeof value === 'string')) } : {}),
          };
        }
      }
      return decoratedItem;
    });
    const categoryCounts = new Map<string, number>();
    for (const item of decorated) categoryCounts.set(item.category, (categoryCounts.get(item.category) ?? 0) + 1);
    const categories: MarketplaceCategory[] = [...categoryCounts.entries()].map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
    const selectedCategory = params.category && params.category !== 'all' ? params.category : undefined;
    const filtered = decorated.filter((item) => (!selectedCategory || item.category === selectedCategory) && (!params.installedOnly || item.installed));
    return {
      items: filtered, total: filtered.length,
      ...(featured ? { totalAvailable: items.length } : {}),
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      categories, warnings, cachedAt,
      sources: [{ id: 'mcp-registry', label: 'Official MCP Registry', url: 'https://registry.modelcontextprotocol.io' }],
    };
  }

  // -----------------------------------------------------------------------
  // Skills (open GitHub repositories)
  // -----------------------------------------------------------------------
  private async fetchRawText(url: string, timeoutMs = 12_000): Promise<string | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(url, { headers: { 'user-agent': USER_AGENT }, signal: controller.signal });
      if (!response.ok) return undefined;
      return await response.text();
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchGithubDirectory(repo: string, branch: string, dir: string): Promise<Array<{ name: string; type: string; sha?: string }>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await this.fetchImpl(`https://api.github.com/repos/${repo}/contents/${dir}?ref=${encodeURIComponent(branch)}`, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': USER_AGENT }, signal: controller.signal,
      });
      if (!response.ok) throw new Error(`GitHub API ответил HTTP ${response.status} для ${repo}/${dir}.`);
      const data = await response.json() as unknown;
      if (!Array.isArray(data)) throw new Error(`Не удалось прочитать содержимое ${repo}/${dir}.`);
      return data.map((item) => {
        const obj = rec(item);
        return { name: String(obj?.name ?? ''), type: String(obj?.type ?? ''), sha: str(obj?.sha) };
      });
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw new Error(`GitHub не ответил вовремя для ${repo}/${dir}.`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async skillsCatalog(): Promise<CatalogResult<MarketplaceSkillItem>> {
    return this.cached('skill:catalog', TTL_SKILLS, async () => {
      const items: MarketplaceSkillItem[] = [];
      const warnings: string[] = [];
      const seen = new Set<string>();
      for (const source of SKILL_SOURCES) {
        let tmp = '';
        try {
          // Archive download avoids GitHub API rate limits and lets us read every SKILL.md plus its assets.
          const archive = await this.download(`https://codeload.github.com/${source.repo}/tar.gz/refs/heads/${source.branch}`, 130 * 1024 * 1024, 60_000);
          tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-mkt-skills-'));
          const root = path.join(tmp, 'root');
          fs.mkdirSync(root, { recursive: true });
          const archivePath = path.join(tmp, 'source.tgz');
          fs.writeFileSync(archivePath, archive);
          await tar.x({ file: archivePath, cwd: root, strip: 1, preservePaths: false });
          for (const dir of source.paths) {
            const base = path.join(root, ...sanitizeSubdir(dir));
            if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) continue;
            const folders = fs.readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
            for (const folder of folders) {
              const folderPath = path.join(base, folder.name);
              const skillFile = ['SKILL.md', 'skill.md', 'SKILL.markdown'].map((name) => path.join(folderPath, name)).find((candidate) => fs.existsSync(candidate));
              if (!skillFile) continue;
              const text = fs.readFileSync(skillFile, 'utf8').slice(0, 500_000);
              const parsed = parseFrontmatter(text);
              const name = (parsed.data.name || folder.name).trim();
              const id = `skill:${source.key}:${slugify(`${dir}-${folder.name}`)}`;
              if (seen.has(id)) continue;
              seen.add(id);
              const description = (parsed.data.description || parsed.body.split(/\r?\n/).find((line) => line.trim() && !line.startsWith('#')) || 'Навык без описания').trim();
              const snippet = parsed.body.replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 360);
              const sha = hashDirectory(folderPath);
              items.push({
                id, kind: 'skill', name, title: name, description: description.replace(/\s+/g, ' ').slice(0, 900),
                category: normalizeCategory(undefined, `${name} ${description} ${folder.name} ${dir}`, 'skill'),
                author: source.label, homepage: `${source.homepage}/tree/${source.branch}/${dir}/${folder.name}`,
                repository: `https://github.com/${source.repo}`, source: source.label, sourceUrl: source.homepage, sourceKey: source.key,
                folder: folder.name, sha, versionText: sha.slice(0, 10), snippet,
              });
            }
          }
        } catch (error) {
          warnings.push(`${source.label}: ${safeError(error)}`);
        } finally {
          if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } }
        }
      }
      if (!items.length) throw new Error(warnings[0] || 'Не удалось загрузить каталог навыков из открытых источников.');
      const categoryOrder = ['writing', 'design', 'development', 'planning', 'data', 'automation', 'other'];
      items.sort((a, b) => (categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category)) || a.name.localeCompare(b.name));
      return { items, warnings: warnings.slice(0, 2), fetchedAt: nowIso() };
    }, { disk: 'skills-catalog.json', allowFreshDisk: true });
  }

  async browseSkills(params: { q?: string; category?: string; installedOnly?: boolean } = {}): Promise<MarketplacePage<MarketplaceSkillItem>> {
    const catalog = await this.skillsCatalog();
    const active = this.activeInstalled();
    const decorated = catalog.items.map((item) => this.decorate(item, active));
    const q = (params.q || '').trim().toLowerCase();
    const categoryCounts = new Map<string, number>();
    for (const item of decorated) categoryCounts.set(item.category, (categoryCounts.get(item.category) ?? 0) + 1);
    const categories = [...categoryCounts.entries()].map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
    const filtered = decorated.filter((item) => {
      if (params.category && params.category !== 'all' && item.category !== params.category) return false;
      if (params.installedOnly && !item.installed) return false;
      if (!q) return true;
      return `${item.name} ${item.description} ${item.snippet ?? ''} ${item.source} ${item.category}`.toLowerCase().includes(q);
    });
    return {
      items: filtered, total: filtered.length, totalAvailable: decorated.length, categories, warnings: catalog.warnings, cachedAt: catalog.fetchedAt,
      sources: SKILL_SOURCES.map((source) => ({ id: source.key, label: source.label, url: source.homepage })),
    };
  }

  // -----------------------------------------------------------------------
  // Plugins (official + community Claude plugin marketplaces)
  // -----------------------------------------------------------------------
  private async pluginsCatalog(): Promise<CatalogResult<MarketplacePluginItem>> {
    return this.cached('plugin:catalog', TTL_PLUGINS, async () => {
      const items: MarketplacePluginItem[] = [];
      const warnings: string[] = [];
      const usedIds = new Set<string>();
      for (const source of PLUGIN_SOURCES) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 18_000);
          try {
            const response = await this.fetchImpl(`https://raw.githubusercontent.com/${source.repo}/${source.branch}/.claude-plugin/marketplace.json`, {
              headers: { 'user-agent': USER_AGENT }, signal: controller.signal,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const market = rec(await response.json());
            const plugins = list(market?.plugins);
            plugins.forEach((entry, index) => {
              const obj = rec(entry);
              if (!obj) return;
              const mapped = mapPluginEntry(obj, source, index);
              if (!mapped) return;
              let id = mapped.id;
              let suffix = 2;
              while (usedIds.has(id)) id = `${mapped.id}-${suffix++}`;
              usedIds.add(id);
              items.push({ ...mapped, id });
            });
          } finally {
            clearTimeout(timer);
          }
        } catch (error) {
          warnings.push(`${source.label}: ${safeError(error)}`);
        }
      }
      if (!items.length) throw new Error(warnings[0] || 'Не удалось загрузить каталог плагинов из открытых источников.');
      items.sort((a, b) => (a.catalogKey === b.catalogKey ? a.name.localeCompare(b.name) : a.catalogKey === 'official' ? -1 : 1));
      return { items, warnings: warnings.slice(0, 2), fetchedAt: nowIso() };
    }, { disk: 'plugins-catalog.json', allowFreshDisk: true });
  }

  async browsePlugins(params: { q?: string; category?: string; page?: number; limit?: number; installedOnly?: boolean } = {}): Promise<MarketplacePage<MarketplacePluginItem>> {
    const catalog = await this.pluginsCatalog();
    const active = this.activeInstalled();
    const decorated = catalog.items.map((item) => this.decorate(item, active));
    const q = (params.q || '').trim().toLowerCase();
    const categoryCounts = new Map<string, number>();
    for (const item of decorated) categoryCounts.set(item.category, (categoryCounts.get(item.category) ?? 0) + 1);
    const categories = [...categoryCounts.entries()].map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
    const limit = Math.min(48, Math.max(2, Math.trunc(Number(params.limit) || 24)));
    const filtered = decorated.filter((item) => {
      if (params.category && params.category !== 'all' && item.category !== params.category) return false;
      if (params.installedOnly && !item.installed) return false;
      if (!q) return true;
      return `${item.name} ${item.title ?? ''} ${item.description} ${item.author ?? ''} ${item.category} ${item.source}`.toLowerCase().includes(q);
    });
    const pages = Math.max(1, Math.ceil(filtered.length / limit));
    const page = Math.min(pages, Math.max(1, Math.trunc(Number(params.page) || 1)));
    return {
      items: filtered.slice((page - 1) * limit, page * limit), total: filtered.length, page, pages,
      totalAvailable: decorated.length, categories, warnings: catalog.warnings, cachedAt: catalog.fetchedAt,
      sources: PLUGIN_SOURCES.map((source) => ({ id: source.key, label: source.label, url: `https://github.com/${source.repo}` })),
    };
  }

  // -----------------------------------------------------------------------
  // Download and install
  // -----------------------------------------------------------------------
  private async download(url: string, maxBytes = 90 * 1024 * 1024, timeoutMs = 90_000): Promise<Buffer> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(url, { headers: { 'user-agent': USER_AGENT, accept: '*/*' }, signal: controller.signal, redirect: 'follow' });
      if (!response.ok) throw new Error(`Не удалось скачать ${url.replace(/^https?:\/\//, '')}: HTTP ${response.status}.`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > maxBytes) throw new Error('Источник больше допустимого размера для установки.');
      return buffer;
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw new Error(`Загрузка ${baseUrlForError(url)} заняла больше ${Math.round(timeoutMs / 1000)} с.`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async extractArchive(buffer: Buffer, subdir: string, destDir: string, rejectLinks = false): Promise<void> {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-mkt-extract-'));
    try {
      const archivePath = path.join(tmp, 'source.tgz');
      fs.writeFileSync(archivePath, buffer);
      const root = path.join(tmp, 'root');
      fs.mkdirSync(root, { recursive: true });
      await tar.x({ file: archivePath, cwd: root, strip: 1, preservePaths: false });
      const parts = sanitizeSubdir(subdir);
      const sourceDir = path.join(root, ...parts);
      if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) throw new Error('В архиве не найдена папка плагина или навыка.');
      if (!isPathInside(fs.realpathSync(root), fs.realpathSync(sourceDir))) throw new Error('Папка расширения находится вне архива.');
      const entries = fs.readdirSync(sourceDir);
      if (!entries.length) throw new Error('Папка плагина или навыка в архиве пуста.');
      fs.rmSync(destDir, { recursive: true, force: true });
      ensureDir(path.dirname(destDir));
      fs.cpSync(sourceDir, destDir, { recursive: true, ...(rejectLinks ? { filter: regularExtensionEntry } : {}) });
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  private async downloadGitSource(spec: PluginSourceSpec, destDir: string): Promise<void> {
    const github = githubRepoInfo(spec.repoUrl);
    if (github) {
      const ref = encodeURIComponent(spec.sha || spec.ref || 'HEAD');
      const archiveUrl = `https://codeload.github.com/${github.owner}/${github.repo}/tar.gz/${ref}`;
      const buffer = await this.download(archiveUrl);
      await this.extractArchive(buffer, spec.subdir, destDir);
      return;
    }
    // Non-GitHub git hosts: fall back to a shallow clone and checkout.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-mkt-git-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      const runGit = async (args: string[], cwd = tmp) => {
        try {
          await execFileAsync('git', args, { cwd, windowsHide: true, timeout: 90_000, maxBuffer: 4 * 1024 * 1024 });
        } catch (error) {
          throw new Error(`git ${args[0]} не удался: ${safeError(error).slice(0, 240)}`);
        }
      };
      await runGit(['clone', '--depth', '1', '--branch', spec.ref || 'main', spec.repoUrl, repoDir]);
      if (spec.sha) {
        await runGit(['fetch', '--depth', '1', 'origin', spec.sha], repoDir);
        await runGit(['checkout', '--detach', 'FETCH_HEAD'], repoDir);
      }
      const sourceDir = path.join(repoDir, ...sanitizeSubdir(spec.subdir));
      if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) throw new Error('В репозитории не найдена папка плагина.');
      fs.rmSync(destDir, { recursive: true, force: true });
      ensureDir(path.dirname(destDir));
      fs.cpSync(sourceDir, destDir, { recursive: true });
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  private adaptPluginDirectory(destDir: string, options: { installId: string; catalogKey: string; catalogLabel: string; sourceRepo: string; fallbackName: string; fallbackDescription: string; fallbackAuthor?: string; sourceUrl?: string; entrySource: unknown; finalDir?: string }): string[] {
    const warnings: string[] = [];
    const runtimeRoot = options.finalDir || destDir;
    const readJson = (file: string): Record<string, unknown> | undefined => {
      try { return rec(JSON.parse(fs.readFileSync(path.join(destDir, file), 'utf8'))); } catch { return undefined; }
    };
    const rootManifest = readJson('plugin.json');
    const claudeManifest = readJson('.claude-plugin/plugin.json');
    const meta = claudeManifest ?? {};
    const finalManifest: Record<string, unknown> = {
      ...(rootManifest ?? {}),
      id: options.installId,
      name: str(rootManifest?.name) || str(meta.name) || options.fallbackName,
      version: str(rootManifest?.version) || str(meta.version) || '1.0.0',
      description: str(rootManifest?.description) || str(meta.description) || options.fallbackDescription,
      author: deriveAuthor(rootManifest?.author) || deriveAuthor(meta.author) || options.fallbackAuthor || 'Community',
      ...(str(rootManifest?.homepage) || str(meta.homepage) || options.sourceUrl ? { homepage: str(rootManifest?.homepage) || str(meta.homepage) || options.sourceUrl } : {}),
      marketplace: { catalog: options.catalogKey, repo: options.sourceRepo, source: options.entrySource },
      codeskalSource: 'marketplace',
    };
    fs.writeFileSync(path.join(destDir, 'plugin.json'), JSON.stringify(finalManifest, null, 2));

    // Resolve ${CLAUDE_PLUGIN_ROOT} in MCP configs to the real installation folder.
    for (const file of ['mcp.json', '.mcp.json']) {
      const filePath = path.join(destDir, file);
      if (!fs.existsSync(filePath)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
        fs.writeFileSync(filePath, JSON.stringify(replacePluginRootDeep(parsed, runtimeRoot), null, 2));
      } catch {
        warnings.push(`Не удалось адаптировать ${file}.`);
      }
    }

    // Convert Claude Code hooks (hooks/hooks.json or .claude-plugin/hooks.json) to CodesSkal's event map.
    let existingHooks = readJson('hooks.json');
    if (existingHooks && ('description' in existingHooks || rec(existingHooks.hooks))) existingHooks = undefined;
    if (!existingHooks) {
      let claudeHooks: Record<string, unknown> | undefined;
      for (const candidate of ['hooks/hooks.json', '.claude-plugin/hooks.json', 'hooks.json']) {
        const parsed = readJson(candidate);
        if (!parsed) continue;
        if (rec(parsed.hooks) || Object.keys(parsed).some((key) => ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SessionEnd', 'Stop', 'Notification'].includes(key))) {
          claudeHooks = parsed;
          break;
        }
      }
      if (claudeHooks) {
        const converted = convertClaudeHooks(claudeHooks);
        if (Object.keys(converted).length) fs.writeFileSync(path.join(destDir, 'hooks.json'), JSON.stringify(converted, null, 2));
        else warnings.push('Хуки плагина используют события Claude Code, не поддерживаемые CodesSkal.');
      }
    }
    return warnings;
  }

  async install(itemId: string, input: { methodId?: string; values?: MarketplaceInstallValues; fromEnvironment?: boolean } = {}): Promise<MarketplaceInstallResult> {
    return this.withLock(itemId, async () => {
      if (itemId.startsWith('mcp:')) return this.installMcp(itemId, input);
      if (itemId.startsWith('skill:')) return this.installSkill(itemId);
      if (itemId.startsWith('plugin:')) return this.installPlugin(itemId);
      throw new Error(`Неизвестный элемент маркетплейса: ${itemId}`);
    });
  }

  async installFromSource(
    kind: 'skill' | 'plugin',
    source: string,
    options: { cwd: string; scope: ExtensionScope; id?: string; ref?: string },
  ): Promise<{ id: string; folder: string; warnings: string[] }> {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-extension-'));
    const staging = path.join(tmp, 'extension');
    let defaultId: string;
    try {
      if (/^[a-z][a-z\d+.-]*:\/\//i.test(source)) {
        const url = new URL(source);
        const [owner, repoSlug, route, branch, ...parts] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        if (url.protocol !== 'https:' || url.host !== 'github.com' || url.username || url.password
          || !owner || !repoSlug || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repoSlug)
          || (route && (!['tree', 'blob'].includes(route) || !branch))) {
          throw new Error('Укажите HTTPS-ссылку на репозиторий или папку GitHub либо путь к локальной папке.');
        }
        const repo = repoSlug.replace(/\.git$/i, '');
        const file = parts.at(-1);
        if (route === 'blob') {
          const validFile = kind === 'skill' ? /^skill\.(md|markdown)$/i : /^plugin\.json$/i;
          if (!file || !validFile.test(file)) throw new Error('Укажите папку расширения или ссылку на его манифест.');
          parts.pop();
          if (parts.at(-1) === '.claude-plugin') parts.pop();
        }
        if (parts.some((part) => part.includes('/') || part.includes('\\'))) throw new Error('Некорректный путь к папке GitHub.');
        defaultId = parts.at(-1) || repo;
        const ref = options.ref || branch || 'HEAD';
        const archive = await this.download(`https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(ref)}`);
        await this.extractArchive(archive, parts.join('/'), staging, true);
      } else {
        let local = path.isAbsolute(source) ? path.normalize(source) : resolveWithin(options.cwd, source);
        if (fs.statSync(local).isFile() && /^(skill\.(md|markdown)|plugin\.json)$/i.test(path.basename(local))) {
          local = path.dirname(local);
          if (path.basename(local) === '.claude-plugin') local = path.dirname(local);
        }
        if (!fs.statSync(local).isDirectory()) throw new Error('Источник должен быть папкой расширения.');
        defaultId = path.basename(local);
        fs.cpSync(local, staging, { recursive: true, filter: regularExtensionEntry });
      }

      const readManifest = (file: string): Record<string, unknown> | undefined => {
        const manifest = path.join(staging, file);
        return fs.existsSync(manifest) ? rec(JSON.parse(fs.readFileSync(manifest, 'utf8'))) : undefined;
      };
      const native = kind === 'plugin' ? readManifest('plugin.json') : undefined;
      const claude = kind === 'plugin' ? readManifest('.claude-plugin/plugin.json') : undefined;
      const id = options.id || slugify(str(native?.id) || str(native?.name) || str(claude?.name) || defaultId);
      const folder = extensionFolder(extensionRoot(options.cwd, options.scope), kind, id);
      let warnings: string[] = [];
      if (kind === 'skill') {
        if (!fs.readdirSync(staging, { withFileTypes: true }).some((entry) => entry.isFile() && /^skill\.(md|markdown)$/i.test(entry.name))) {
          throw new Error('В выбранной папке нет SKILL.md. Укажите точную папку навыка.');
        }
      } else {
        const hasLayout = ['skills', 'commands', 'modes', 'mcp.json', '.mcp.json', 'hooks.json', 'INSTRUCTIONS.md'].some((entry) => fs.existsSync(path.join(staging, entry)));
        if (!native && !claude && !hasLayout) throw new Error('В выбранной папке нет манифеста или структуры плагина CodesSkal/Claude.');
        if (typeof native?.instructions === 'string') resolveWithin(staging, native.instructions);
        warnings = this.adaptPluginDirectory(staging, {
          installId: id, catalogKey: 'direct', catalogLabel: 'Direct', sourceRepo: defaultId,
          fallbackName: defaultId, fallbackDescription: 'Установленное расширение', entrySource: 'direct',
          ...(source.startsWith('https://github.com/') ? { sourceUrl: source } : {}), finalDir: folder,
        });
      }
      populateExtension(folder, () => fs.cpSync(staging, folder, { recursive: true, force: false, errorOnExist: true }));
      return { id, folder, warnings };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  private async installMcp(itemId: string, input: { methodId?: string; values?: MarketplaceInstallValues; fromEnvironment?: boolean }): Promise<MarketplaceInstallResult> {
    const registryName = itemId.slice(4);
    const item = await this.registrySingle(registryName);
    const store = this.readStore();
    const existing = store.installed[item.id];
    const methodId = input.methodId || existing?.methodId || item.methods[0].id;
    const selected = item.methods.find((m) => m.id === methodId);
    if (input.methodId && !selected) throw new Error(`Способ установки «${input.methodId}» недоступен. Проверьте методы в каталоге.`);
    const method = selected ?? item.methods[0];
    const values = input.values ?? {};
    let configEntry: McpServerConfig;
    if (method.runtime === 'remote') {
      if (!method.url) throw new Error('У выбранного удалённого MCP-сервера нет URL.');
      const headers: Record<string, string> = {};
      for (const header of method.headers ?? []) {
        const value = (values.headers?.[header.name] ?? header.value ?? '').trim();
        if (value) headers[header.name] = value;
      }
      configEntry = {
        transport: method.transport === 'sse' ? 'sse' : 'streamable-http', url: method.url,
        ...(Object.keys(headers).length ? { headers } : {}), enabled: true,
        description: `${item.title || item.name} · ${item.source} · ${item.version}`,
      };
    } else {
      const env: Record<string, string> = {};
      const missing: string[] = [];
      for (const envVar of method.envVars ?? []) {
        const fromEnv = input.fromEnvironment && /^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar.name) && process.env[envVar.name]
          ? '${' + envVar.name + '}' : '';
        const value = (values.env?.[envVar.name] ?? (fromEnv || envVar.defaultValue || '')).trim();
        if (value) env[envVar.name] = value;
        else if (envVar.required) missing.push(envVar.name);
      }
      if (missing.length) throw new Error(`Заполните обязательные переменные: ${missing.join(', ')}.`);
      if (!method.command) throw new Error('У выбранного способа установки нет команды запуска.');
      configEntry = {
        transport: 'stdio', command: method.command, args: method.args ?? [], env, enabled: true,
        description: `${item.title || item.name} · ${item.source} · ${method.label} · ${item.version}`,
      };
    }
    const config = loadConfig();
    config.mcpServers = config.mcpServers ?? {};
    let installId = existing?.installId;
    if (!installId) {
      const base = slugify(registryName.replace(/\//g, '-'));
      installId = base;
      let suffix = 2;
      while (config.mcpServers[installId] || Object.values(store.installed).some((r) => r.kind === 'mcp' && r.installId === installId)) {
        installId = `${base.slice(0, 50)}-${suffix++}`;
      }
    }
    config.mcpServers[installId] = configEntry;
    saveConfig(config);
    const now = nowIso();
    const record: MarketplaceInstalledRecord = {
      itemId: item.id, kind: 'mcp', name: item.title || item.name, installId, version: item.version, fingerprint: itemFingerprint(item),
      source: item.source, sourceUrl: item.homepage || item.repository || item.sourceUrl, methodId: method.id,
      installedAt: existing?.installedAt || now, updatedAt: now,
    };
    store.installed[item.id] = record;
    this.writeStore(store);
    return { ok: true, record, item: this.decorate(item, new Map([[item.id, record]])) };
  }

  private async installSkill(itemId: string): Promise<MarketplaceInstallResult> {
    let catalog = await this.skillsCatalog();
    let item = catalog.items.find((entry) => entry.id === itemId);
    if (!item) {
      this.clearCache('skill');
      catalog = await this.skillsCatalog();
      item = catalog.items.find((entry) => entry.id === itemId);
    }
    if (!item) throw new Error('Навык не найден в каталоге. Обновите список.');
    const source = SKILL_SOURCES.find((entry) => entry.key === item!.sourceKey);
    if (!source) throw new Error('Источник навыка не поддерживается.');
    const skillDir = item.folder;
    // The folder's path inside its source repository is the prefix of homepage after the branch.
    const homepagePath = item.homepage ? new URL(item.homepage).pathname.split(`/${source.branch}/`)[1] ?? '' : '';
    const dirInRepo = homepagePath || `${source.paths[0]}/${skillDir}`;
    const installId = slugify(`mk-${source.key}-${item.folder}`);
    const dest = path.join(getHomeDir(), 'skills', installId);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-mkt-skill-'));
    try {
      const extracted = path.join(tmp, 'skill');
      const archive = await this.download(`https://codeload.github.com/${source.repo}/tar.gz/${encodeURIComponent(source.branch)}`);
      // Extract the entire repo root, then copy the skill subdirectory.
      const root = path.join(tmp, 'root');
      fs.mkdirSync(root, { recursive: true });
      const archivePath = path.join(tmp, 'source.tgz');
      fs.writeFileSync(archivePath, archive);
      await tar.x({ file: archivePath, cwd: root, strip: 1, preservePaths: false });
      const sourceDir = path.join(root, ...sanitizeSubdir(dirInRepo));
      if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) throw new Error('В архиве не найдена папка навыка.');
      fs.cpSync(sourceDir, extracted, { recursive: true });
      if (!fs.existsSync(path.join(extracted, 'SKILL.md')) && !fs.existsSync(path.join(extracted, 'skill.md'))) throw new Error('В папке навыка нет SKILL.md.');
      fs.rmSync(dest, { recursive: true, force: true });
      ensureDir(path.dirname(dest));
      fs.cpSync(extracted, dest, { recursive: true });
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    const store = this.readStore();
    const existing = store.installed[item.id];
    const now = nowIso();
    const record: MarketplaceInstalledRecord = {
      itemId: item.id, kind: 'skill', name: item.name, installId, version: item.versionText || item.sha?.slice(0, 10), fingerprint: itemFingerprint(item),
      source: item.source, sourceUrl: item.homepage, installedAt: existing?.installedAt || now, updatedAt: now,
    };
    store.installed[item.id] = record;
    this.writeStore(store);
    return { ok: true, record, item: this.decorate(item, new Map([[item.id, record]])) };
  }

  private async installPlugin(itemId: string): Promise<MarketplaceInstallResult> {
    let catalog = await this.pluginsCatalog();
    let item = catalog.items.find((entry) => entry.id === itemId);
    if (!item) {
      this.clearCache('plugin');
      catalog = await this.pluginsCatalog();
      item = catalog.items.find((entry) => entry.id === itemId);
    }
    if (!item) throw new Error('Плагин не найден в каталоге. Обновите список.');
    const source = PLUGIN_SOURCES.find((entry) => entry.key === item!.catalogKey);
    if (!source) throw new Error('Каталог плагина не поддерживается.');
    const spec: PluginSourceSpec = {
      sourceType: item.sourceType, repoUrl: item.sourceType === 'relative' ? `https://github.com/${item.sourceRepo}` : (item.repository || ''),
      subdir: item.subdir || '', ref: item.ref || source.branch, sha: item.sha,
    };
    if (!spec.repoUrl) throw new Error('Не указан репозиторий плагина.');
    // For relative catalog entries reuse the catalog repository and branch from the built-in source.
    if (item.sourceType === 'relative') {
      spec.repoUrl = `https://github.com/${source.repo}`;
      spec.ref = source.branch;
      spec.sha = undefined;
    }
    const installId = slugify(`mk-${item.catalogKey}-${item.name}`);
    const dest = path.join(getHomeDir(), 'plugins', installId);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-mkt-plugin-'));
    const warnings: string[] = [];
    let pluginVersion: string | undefined;
    try {
      const extracted = path.join(tmp, 'plugin');
      ensureDir(extracted);
      await this.downloadGitSource(spec, extracted);
      this.adaptPluginDirectory(extracted, {
        installId, catalogKey: item.catalogKey, catalogLabel: item.sourceLabel, sourceRepo: item.sourceRepo,
        fallbackName: item.title || item.name, fallbackDescription: item.description, fallbackAuthor: item.author,
        sourceUrl: item.homepage || item.repository, entrySource: { sourceType: item.sourceType, ref: item.ref, sha: item.sha, subdir: item.subdir },
        finalDir: dest,
      });
      try {
        const adapted = rec(JSON.parse(fs.readFileSync(path.join(extracted, 'plugin.json'), 'utf8')));
        pluginVersion = str(adapted?.version);
      } catch {
        pluginVersion = undefined;
      }
      fs.rmSync(dest, { recursive: true, force: true });
      ensureDir(path.dirname(dest));
      fs.cpSync(extracted, dest, { recursive: true });
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    const config = loadConfig();
    if (config.plugins.enabled[installId] === undefined) config.plugins.enabled[installId] = true;
    saveConfig(config);
    const store = this.readStore();
    const existing = store.installed[item.id];
    const now = nowIso();
    const record: MarketplaceInstalledRecord = {
      itemId: item.id, kind: 'plugin', name: item.title || item.name, installId, version: pluginVersion || item.versionText || item.sha?.slice(0, 10),
      fingerprint: itemFingerprint(item), source: item.source, sourceUrl: item.homepage || `https://github.com/${item.sourceRepo}`,
      installedAt: existing?.installedAt || now, updatedAt: now,
    };
    store.installed[item.id] = record;
    this.writeStore(store);
    return { ok: true, record, item: this.decorate(item, new Map([[item.id, record]])), warnings };
  }

  async uninstall(itemId: string): Promise<{ ok: true; itemId: string }> {
    return this.withLock(itemId, async () => {
      const store = this.readStore();
      const record = store.installed[itemId];
      if (!record) throw new Error('Элемент не установлен через маркетплейс.');
      if (record.kind === 'mcp') {
        const config = loadConfig();
        if (config.mcpServers) {
          delete config.mcpServers[record.installId];
          saveConfig(config);
        }
      } else if (record.kind === 'skill') {
        fs.rmSync(path.join(getHomeDir(), 'skills', record.installId), { recursive: true, force: true });
      } else if (record.kind === 'plugin') {
        fs.rmSync(path.join(getHomeDir(), 'plugins', record.installId), { recursive: true, force: true });
        const config = loadConfig();
        delete config.plugins.enabled[record.installId];
        saveConfig(config);
      }
      delete store.installed[itemId];
      this.writeStore(store);
      return { ok: true as const, itemId };
    });
  }

  async listInstalled(): Promise<MarketplaceInstalledRecord[]> {
    const active = this.activeInstalled();
    return [...active.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

export { CATEGORY_LABELS };
