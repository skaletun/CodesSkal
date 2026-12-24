/**
 * Cordis / DeepSeek Harness bundle compatibility host.
 *
 * DSH plugins are Cordis modules: they export `apply(ctx)` and register tools through
 * `ctx.tools.register`. CodesSkal runs their tool-oriented subset in-process with a small
 * Cordis context shim (fs, workingDirectory, sandboxPolicy, tools, effect, systemPrompt,
 * mcpManager, inject). This makes installed bundles such as @local/dsh-read-audio and
 * @local/musica-tools available to the CodesSkal agent without needing the DSH host itself.
 *
 * UI-only Cordis services have no counterpart here; their sections are simply ignored.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getUserHomeDir } from './config.js';
import { fail, ok, type ToolCategory, type ToolDefinition } from './tools/types.js';
import type { AppConfig, McpServerConfig, PluginManifest } from './types.js';
import { slugify } from './util.js';

type JsonObject = Record<string, unknown>;

export interface DshBundleLocation {
  profile: string;
  profileDir: string;
  packageName: string;
  dir: string;
  pkg: JsonObject;
}

export interface CordisPluginLoad {
  id: string;
  manifest: PluginManifest;
  tools: ToolDefinition[];
  mcpServers: Record<string, McpServerConfig>;
  instructions: string[];
}

function record(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function readJson(file: string): JsonObject | undefined {
  try {
    return record(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

function resolveProfilePackage(profileDir: string, packageName: string): string | undefined {
  const direct = path.join(profileDir, 'node_modules', ...packageName.split('/'));
  try {
    if (fs.existsSync(path.join(direct, 'package.json'))) return fs.realpathSync(direct);
  } catch {
    // fall through to Node resolution
  }
  try {
    const req = createRequire(path.join(profileDir, 'package.json'));
    const resolved = req.resolve(`${packageName}/package.json`);
    return path.dirname(resolved);
  } catch {
    return undefined;
  }
}

/** Installed DSH profile bundles, read from ~/.dsh/profiles/<name>/package.json and its node_modules. */
export function discoverDshBundles(): DshBundleLocation[] {
  const dshHome = process.env.DSH_HOME?.trim() || path.join(getUserHomeDir(), '.dsh');
  const profilesDir = path.join(dshHome, 'profiles');
  let profiles: fs.Dirent[];
  try {
    profiles = fs.readdirSync(profilesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
  const found: DshBundleLocation[] = [];
  const seen = new Set<string>();
  for (const profile of profiles.sort((a, b) => a.name.localeCompare(b.name))) {
    const profileDir = path.join(profilesDir, profile.name);
    const pkg = readJson(path.join(profileDir, 'package.json'));
    if (!pkg) continue;
    const listed = Array.isArray(record(record(pkg.dsh)?.profile)?.bundles)
      ? (record(record(pkg.dsh)?.profile)?.bundles as unknown[]).map(String)
      : [];
    const localsDir = path.join(profileDir, 'node_modules', '@local');
    let locals: string[] = [];
    try {
      locals = fs.readdirSync(localsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => `@local/${entry.name}`);
    } catch {
      // no local bundles
    }
    for (const packageName of [...new Set([...listed, ...locals])]) {
      if (packageName.startsWith('node:')) continue;
      const dir = resolveProfilePackage(profileDir, packageName);
      if (!dir || seen.has(`${profile.name}:${packageName}`)) continue;
      const pluginPkg = readJson(path.join(dir, 'package.json'));
      if (!pluginPkg) continue;
      // Only bundles intended for DSH (they declare dsh.bundle or are @local/* links) are loaded.
      if (!record(pluginPkg.dsh)?.bundle && !packageName.startsWith('@local/') && !listed.includes(packageName)) continue;
      seen.add(`${profile.name}:${packageName}`);
      found.push({ profile: profile.name, profileDir, packageName, dir, pkg: pluginPkg });
    }
  }
  return found;
}

function cordisPluginId(location: DshBundleLocation): string {
  return slugify(`dsh-${location.profile}-${location.packageName.replace(/^@/, '').replace(/\//g, '-')}`);
}

function packageEntry(dir: string, pkg: JsonObject): string | undefined {
  const candidates: string[] = [];
  const exportsField = pkg.exports;
  if (typeof exportsField === 'string') candidates.push(exportsField);
  else {
    const root = record(exportsField);
    if (root) {
      const dot = root['.'];
      if (typeof dot === 'string') candidates.push(dot);
      else {
        const entry = record(dot) ?? root;
        if (entry) for (const key of ['import', 'node', 'default', 'require']) if (typeof entry[key] === 'string') candidates.push(String(entry[key]));
      }
    }
  }
  if (typeof pkg.main === 'string') candidates.push(pkg.main);
  candidates.push('index.js', 'index.mjs', 'index.cjs');
  for (const candidate of candidates) {
    const abs = path.resolve(dir, candidate);
    try {
      if (fs.statSync(abs).isFile()) return abs;
    } catch {
      // try next
    }
  }
  return undefined;
}

function inferCategory(name: string, description: string): ToolCategory {
  const n = name.toLowerCase();
  if (/(^|_)(read|listen|view|inspect|analyze|analyse|stat|list|search|grep|find|fetch)(_|$)/.test(n) || /audio|sound|listen|music/i.test(n) && !/(compose|mix|release|vst|session|render)/.test(n)) {
    return /audio|sound|listen|music/.test(n) ? 'media' : 'read';
  }
  if (/^(read|list|get|search|find|inspect|analyze|stat|describe|fetch)/i.test(name)) return 'read';
  if (/listen|analy[sz]e|measure|inspect|spectral/i.test(description) && !/create|write|render|export|mix/i.test(description)) return 'read';
  return 'exec';
}

function normalizeMcp(name: string, raw: unknown): McpServerConfig | undefined {
  const cfg = record(raw);
  if (!cfg) return undefined;
  if (typeof cfg.command === 'string' && cfg.command.trim()) {
    return {
      command: cfg.command,
      ...(Array.isArray(cfg.args) ? { args: cfg.args.map(String) } : {}),
      ...(record(cfg.env) ? { env: Object.fromEntries(Object.entries(cfg.env as JsonObject).map(([k, v]) => [k, String(v)])) } : {}),
      transport: 'stdio',
      enabled: true,
      description: typeof cfg.description === 'string' ? cfg.description : `DSH MCP: ${name}`,
    };
  }
  if (typeof cfg.url === 'string' && cfg.url.trim()) {
    const transport = String(cfg.transport ?? cfg.type ?? 'streamable-http').toLowerCase();
    return {
      transport: transport === 'sse' ? 'sse' : 'streamable-http',
      url: cfg.url,
      ...(record(cfg.headers) ? { headers: Object.fromEntries(Object.entries(cfg.headers as JsonObject).map(([k, v]) => [k, String(v)])) } : {}),
      enabled: true,
      description: typeof cfg.description === 'string' ? cfg.description : `DSH MCP: ${name}`,
    };
  }
  return undefined;
}

function runCordisModule(mod: JsonObject, dir: string, cwd: string): { tools: ToolDefinition[]; mcpServers: Record<string, McpServerConfig>; instructions: string[]; error?: string } {
  const tools: ToolDefinition[] = [];
  const mcpServers: Record<string, McpServerConfig> = {};
  const instructions: string[] = [];
  const base = { cwd, sessionId: undefined as string | undefined, signal: undefined as AbortSignal | undefined };
  const disposers: Array<() => void> = [];
  const ctx: JsonObject = {
    effect(fn: unknown) {
      if (typeof fn !== 'function') return () => undefined;
      const dispose = (fn as () => unknown)();
      if (typeof dispose === 'function') disposers.push(dispose as () => void);
      return () => undefined;
    },
    tools: {
      register(def: unknown) {
        const d = record(def);
        if (!d || typeof d.name !== 'string' || typeof d.execute !== 'function') return () => undefined;
        const name = d.name;
        const description = typeof d.description === 'string' ? d.description : name;
        const execute = d.execute as (args: JsonObject, exec: JsonObject) => Promise<unknown> | unknown;
        tools.push({
          name,
          description,
          parameters: record(d.parameters) ?? { type: 'object', properties: {} },
          category: inferCategory(name, description),
          title: typeof d.title === 'string' ? d.title : name,
          origin: 'plugin',
          async execute(args, toolCtx) {
            base.cwd = toolCtx.cwd;
            base.sessionId = toolCtx.sessionId;
            base.signal = toolCtx.signal;
            try {
              const value = await execute(args, {
                signal: toolCtx.signal,
                callId: `codeskal_${Date.now()}`,
                agent: { session: { id: toolCtx.sessionId ?? 'codeskal', cwd: toolCtx.cwd, mode: toolCtx.mode.id } },
              });
              if (typeof value === 'string') return ok(value);
              if (value === undefined || value === null) return ok('');
              const obj = record(value);
              if (obj && typeof obj.output === 'string' && Object.keys(obj).length === 1) return ok(obj.output);
              return ok(JSON.stringify(value));
            } catch (error) {
              return fail(`${name}: ${(error as Error)?.message ?? String(error)}`);
            }
          },
        });
        return () => {
          const index = tools.findIndex((entry) => entry.name === name);
          if (index >= 0) tools.splice(index, 1);
        };
      },
    },
    fs: {
      resolve: async (target: unknown, opts?: unknown) => {
        const value = String(target ?? '');
        const optionCwd = record(opts)?.cwd;
        return path.isAbsolute(value) ? path.normalize(value) : path.resolve(typeof optionCwd === 'string' ? optionCwd : base.cwd, value);
      },
      stat: async (target: unknown) => {
        try {
          const stat = fs.statSync(String(target));
          return { type: stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other', size: stat.size };
        } catch {
          return undefined;
        }
      },
      readBytes: async (target: unknown) => fs.readFileSync(String(target)),
      readText: async (target: unknown) => fs.readFileSync(String(target), 'utf8'),
      exists: async (target: unknown) => fs.existsSync(String(target)),
      readDir: async (target: unknown) => fs.readdirSync(String(target), { withFileTypes: true }).map((entry) => entry.name),
    },
    workingDirectory: {
      get: (session?: unknown) => typeof record(session)?.cwd === 'string' ? String(record(session)!.cwd) : base.cwd,
      host: () => false,
    },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    systemPrompt: {
      getSectionOrder: () => 0,
      section: (section: unknown) => {
        const text = record(section)?.text;
        if (typeof text === 'string' && text.trim()) instructions.push(text.trim());
        return () => undefined;
      },
    },
    mcpManager: {
      register: (name: unknown, config: unknown) => {
        const key = String(name || 'dsh-mcp');
        const cfg = normalizeMcp(key, config);
        if (cfg) mcpServers[key] = cfg;
        return () => { delete mcpServers[key]; };
      },
    },
    inject: (_deps: unknown, callback: unknown) => {
      if (typeof callback === 'function') {
        const scope = physicalScope(ctx);
        return (callback as (scope: JsonObject) => unknown)(scope);
      }
      return undefined;
    },
    mcpAccounts: { register: () => () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    on: () => () => undefined,
    emit: () => undefined,
    cwd: base.cwd,
  };
  const apply = mod.apply ?? record(mod.default)?.apply ?? (typeof mod.default === 'function' ? mod.default : undefined);
  if (typeof apply !== 'function') {
    return { tools, mcpServers, instructions, error: 'Пакет не экспортирует Cordis apply(ctx).' };
  }
  try {
    const result = (apply as (ctx: JsonObject, config: JsonObject) => unknown)(ctx, {});
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => undefined);
    }
  } catch (error) {
    return { tools, mcpServers, instructions, error: `Cordis apply(ctx): ${(error as Error)?.message ?? String(error)}` };
  }
  return { tools, mcpServers, instructions };
}

/** Some bundles inspect an injected scope through prototype methods; reuse one object for simplicity. */
function physicalScope(ctx: JsonObject): JsonObject {
  return ctx;
}

export function loadCordisPlugin(location: DshBundleLocation, config: AppConfig, cwd: string): CordisPluginLoad {
  const id = cordisPluginId(location);
  const enabled = config.plugins.enabled[id] !== false;
  const pkg = location.pkg;
  const authorRaw = pkg.author;
  const author = typeof authorRaw === 'string' ? authorRaw : typeof record(authorRaw)?.name === 'string' ? String(record(authorRaw)!.name) : undefined;
  const manifest: PluginManifest = {
    id,
    name: String(pkg.displayName ?? pkg.dshName ?? pkg.name ?? location.packageName).replace(/^@[^/]+\//, ''),
    version: String(pkg.version ?? '0.0.0'),
    description: typeof pkg.description === 'string' ? pkg.description : `Cordis/DSH bundle ${location.packageName}`,
    ...(author ? { author } : {}),
    path: location.dir,
    source: 'dsh',
    enabled,
    hasManifest: true,
    format: 'cordis',
    profile: location.profile,
    tools: [],
    skills: 0,
    commands: 0,
    modes: 0,
    mcpServers: [],
    hooks: {},
    compatibility: 'Cordis/DSH bundle: инструменты регистрируются через ctx.tools.register; UI-сервисы DSH не исполняются.',
  };
  if (!enabled) return { id, manifest, tools: [], mcpServers: {}, instructions: [] };
  const entry = packageEntry(location.dir, pkg);
  if (!entry) {
    manifest.error = 'Не найден входной файл плагина (exports/main/index.js).';
    return { id, manifest, tools: [], mcpServers: {}, instructions: [] };
  }
  try {
    const req = createRequire(entry);
    const loaded = req(entry) as JsonObject;
    const result = runCordisModule(loaded, location.dir, cwd);
    manifest.tools = result.tools.map((tool) => tool.name);
    manifest.mcpServers = Object.keys(result.mcpServers);
    if (result.error) {
      manifest.error = result.error;
      manifest.compatibility = 'Cordis/DSH bundle загружен частично: ' + result.error;
    }
    return { id, manifest, tools: result.tools, mcpServers: result.mcpServers, instructions: result.instructions };
  } catch (error) {
    manifest.error = `Не удалось загрузить Cordis-плагин: ${(error as Error)?.message ?? String(error)}`;
    return { id, manifest, tools: [], mcpServers: {}, instructions: [] };
  }
}

export function loadCordisPlugins(config: AppConfig, cwd: string): CordisPluginLoad[] {
  return discoverDshBundles().map((location) => loadCordisPlugin(location, config, cwd));
}
