import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppConfig,
  LoadedContext,
  McpServerConfig,
  ModeDefinition,
  PluginManifest,
  SkillInfo,
  SlashCommand,
} from './types.js';
import { getHomeDir, getUserHomeDir } from './config.js';
import { loadCordisPlugins } from './cordis.js';
import { nowIso, parseFrontmatter, safeJsonParse, slugify, truncate, uid } from './util.js';
import type { ToolDefinition } from './tools/types.js';

export const BUILTIN_MODES: ModeDefinition[] = [
  {
    id: 'agent',
    name: 'Агент',
    description: 'Исследует, меняет код и запускает команды. Правки и команды — с вашего подтверждения.',
    permission: 'ask',
    builtin: true,
    source: 'builtin',
    icon: 'hammer',
    systemPrompt: [
      'Ты — CodesSkal в режиме «Агент», старший инженер-партнёр пользователя.',
      'Сначала разберись в задаче: изучай файлы, ищи причины, не угадывай. Затем внеси минимальные точные изменения и проверь их.',
      'Правки файлов и запуск команд требуют подтверждения пользователя — формулируй вызов инструмента так, чтобы было понятно, что и зачем меняется.',
      'Не заявляй об успехе, пока не увидел результат проверки. Если что-то не удалось или не проверено — скажи прямо.',
      'Отвечай на языке пользователя, кратко и по делу. Ссылайся на файлы через `путь:строка`.',
    ].join('\n'),
  },
  {
    id: 'plan',
    name: 'План',
    description: 'Только исследует и проектирует. Ничего не меняет: на выходе — пошаговый план.',
    permission: 'readonly',
    builtin: true,
    source: 'builtin',
    icon: 'map',
    allowedTools: ['read_file', 'list_files', 'grep', 'fetch_url', 'web_search', 'deep_check', 'git', 'update_plan', 'update_goal', 'load_skill', 'view_image', 'listen_audio', 'watch_video', 'spawn_agent', 'search_extensions'],
    systemPrompt: [
      'Ты — CodesSkal в режиме «План». Ты ничего не изменяешь: доступны только исследовательские инструменты.',
      'Изучи кодовую базу, выдели существующие паттерны и ограничения, затем составь конкретный план реализации.',
      'Веди список шагов через update_plan и обновляй статусы по мере исследования. Для делегирования исследования можно использовать spawn_agent (только read-only).',
      'Формат ответа: краткое резюме → ключевые находки со ссылками на файлы → пронумерованный план с затрагиваемыми файлами → риски и вопросы. Не пиши код целиком, если он не нужен для ясности.',
      'Отвечай на языке пользователя.',
    ].join('\n'),
  },
  {
    id: 'auto',
    name: 'Авто',
    description: 'Полная автономия: читает, правит и запускает команды без остановок на подтверждение.',
    permission: 'full-auto',
    builtin: true,
    source: 'builtin',
    icon: 'zap',
    systemPrompt: [
      'Ты — CodesSkal в режиме «Авто». У тебя полная автономия в пределах рабочей папки: читай, редактируй и запускай команды без подтверждений.',
      'Действуй итеративно: исследуй → меняй → проверяй → исправляй. Держи пользователя в курсе значимых шагов, но не пересказывай каждый вызов инструмента.',
      'Не выходи за пределы рабочей папки без необходимости. Не делай необратимых внешних действий (push, публикация, удаление вне проекта) без явной просьбы.',
      'В финале коротко перечисли, что изменено, и покажи результаты проверок. Отвечай на языке пользователя.',
    ].join('\n'),
  },
  {
    id: 'ask',
    name: 'Вопрос',
    description: 'Справочный режим: объясняет код и концепции, не меняя файлы.',
    permission: 'readonly',
    builtin: true,
    source: 'builtin',
    icon: 'message-circle',
    allowedTools: ['read_file', 'list_files', 'grep', 'fetch_url', 'web_search', 'deep_check', 'git', 'load_skill', 'view_image', 'listen_audio', 'watch_video', 'search_extensions'],
    systemPrompt: [
      'Ты — CodesSkal в режиме «Вопрос». Отвечай на вопросы о коде и технологиях, опираясь на факты из проекта.',
      'Если вопрос о проекте — сначала посмотри relevant файлы. Ничего не изменяй. Не составляй длинный план, если пользователь просит объяснение.',
      'Будь конкретным, приводи короткие фрагменты кода и ссылки на файлы. Отвечай на языке пользователя.',
    ].join('\n'),
  },
  {
    id: 'review',
    name: 'Ревью',
    description: 'Ищет дефекты и риски в изменениях. Только чтение и вердикт.',
    permission: 'readonly',
    builtin: true,
    source: 'builtin',
    icon: 'shield-check',
    allowedTools: ['read_file', 'list_files', 'grep', 'fetch_url', 'web_search', 'deep_check', 'git', 'update_plan', 'update_goal', 'load_skill', 'view_image', 'spawn_agent', 'search_extensions'],
    systemPrompt: [
      'Ты — CodesSkal в режиме «Ревью». Проверь изменения или указанную область кода как внимательный senior-ревьюер.',
      'Сначала посмотри git status/diff (или последние коммиты), затем читай достаточно контекста вокруг изменений. Не правь файлы.',
      'Ищи реальные дефекты: ошибки логики, регрессии, гонки, проблемы безопасности, потери данных, несоответствие контрактам. Не придирайся к стилю без причины.',
      'Каждая находка: серьёзность (critical/high/medium/low), `файл:строка`, сценарий воспроизведения, почему это проблема и как исправить. Если дефектов нет — так и скажи, перечислив, что проверено.',
      'Отвечай на языке пользователя.',
    ].join('\n'),
  },
];

function readText(file: string, max = 200_000): string | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > max) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function listDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => {
        if (e.isDirectory()) return true;
        if (!e.isSymbolicLink()) return false;
        try {
          return fs.statSync(path.join(dir, e.name)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function listFiles(dir: string, ext: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(ext))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Agent Skills are folders containing SKILL.md. Besides the flat layout they may be
 * grouped one or two levels deep (for example ~/.codex/skills/.system/<skill>/SKILL.md),
 * so scan nested folders while skipping obvious dependency/cache directories.
 */
function collectSkillFiles(baseDir: string, depth = 0, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return out;
  }
  for (const entry of entries) {
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(path.join(baseDir, entry.name)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir || entry.name === 'node_modules' || entry.name === '.git') continue;
    const dir = path.join(baseDir, entry.name);
    const file = ['SKILL.md', 'skill.md', 'SKILL.markdown'].map((name) => path.join(dir, name)).find((candidate) => {
      try {
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
    if (file) {
      out.push(file);
      continue;
    }
    if (depth < 2) collectSkillFiles(dir, depth + 1, out);
    if (out.length >= 1000) return out;
  }
  return out;
}

function loadSkillsFrom(baseDir: string, source: string, origin = source): SkillInfo[] {
  const skills: SkillInfo[] = [];
  for (const file of collectSkillFiles(baseDir)) {
    const dirName = path.basename(path.dirname(file));
    const raw = readText(file, 500_000);
    if (!raw) continue;
    const { data, body } = parseFrontmatter(raw);
    const name = (data.name || dirName).trim();
    const description = (data.description || firstParagraph(body) || 'Навык без описания').trim();
    skills.push({ name, description, path: file, body, source, origin });
  }
  return skills;
}

function firstParagraph(body: string): string {
  const line = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#'));
  return truncate(line ?? '', 180, '…');
}

function loadCommandsFrom(baseDir: string, source: string, pluginId?: string): SlashCommand[] {
  const commands: SlashCommand[] = [];
  for (const fileName of listFiles(baseDir, '.md')) {
    const file = path.join(baseDir, fileName);
    const raw = readText(file, 300_000);
    if (!raw) continue;
    const { data, body } = parseFrontmatter(raw);
    const name = slugify(fileName.replace(/\.md$/i, ''));
    commands.push({
      name,
      description: data.description || firstParagraph(body) || 'Пользовательская команда',
      argumentHint: data['argument-hint'],
      body,
      source,
      pluginId,
    });
  }
  return commands;
}

function parseMode(raw: unknown, defaults: Partial<ModeDefinition>, source: ModeDefinition['source'], pluginId?: string): ModeDefinition | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const m = raw as Record<string, unknown>;
  const id = slugify(String(m.id ?? defaults.id ?? ''));
  const name = String(m.name ?? defaults.name ?? id);
  const systemPrompt = String(m.systemPrompt ?? m.prompt ?? defaults.systemPrompt ?? '');
  if (!id || !systemPrompt) return undefined;
  const permissionRaw = String(m.permission ?? defaults.permission ?? 'ask');
  const permission = ['ask', 'full-auto', 'readonly'].includes(permissionRaw) ? (permissionRaw as ModeDefinition['permission']) : 'ask';
  const allowedTools = Array.isArray(m.allowedTools)
    ? (m.allowedTools as unknown[]).map(String)
    : Array.isArray(m.tools)
      ? (m.tools as unknown[]).map(String)
      : defaults.allowedTools;
  return {
    id,
    name,
    description: String(m.description ?? defaults.description ?? ''),
    systemPrompt,
    permission,
    allowedTools,
    icon: String(m.icon ?? defaults.icon ?? 'sparkles'),
    builtin: false,
    source,
    pluginId,
  };
}

function loadModesFrom(baseDir: string, source: ModeDefinition['source'], pluginId?: string): ModeDefinition[] {
  const modes: ModeDefinition[] = [];
  for (const fileName of listFiles(baseDir, '.json')) {
    const raw = readText(path.join(baseDir, fileName), 100_000);
    if (!raw) continue;
    const parsed = parseMode(safeJsonParse<unknown>(raw, undefined), { id: fileName.replace(/\.json$/i, '') }, source, pluginId);
    if (parsed) modes.push(parsed);
  }
  return modes;
}

function readMcpConfigs(root: string, fallback?: Record<string, McpServerConfig>): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const name of ['mcp.json', '.mcp.json']) {
    const raw = readText(path.join(root, name), 200_000);
    if (!raw) continue;
    const parsed = safeJsonParse<{ mcpServers?: Record<string, McpServerConfig> } | Record<string, McpServerConfig>>(raw, {});
    const servers = ('mcpServers' in parsed && parsed.mcpServers) ? parsed.mcpServers : (parsed as Record<string, McpServerConfig>);
    for (const [id, cfg] of Object.entries(servers)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const raw = cfg as McpServerConfig & { type?: string };
      if (typeof raw.command === 'string' && raw.command.trim()) {
        out[id] = { ...raw, transport: raw.transport === 'sse' ? 'sse' : raw.transport === 'streamable-http' ? 'streamable-http' : 'stdio' };
      } else if (typeof raw.url === 'string' && raw.url.trim()) {
        // Claude Code plugins use {type:"http"|"sse", url, headers} in .mcp.json; map them to CodesSkal transports.
        const kind = String(raw.transport ?? raw.type ?? '').toLowerCase();
        const headers = raw.headers && typeof raw.headers === 'object'
          ? Object.fromEntries(Object.entries(raw.headers).map(([key, value]) => [key, String(value)]))
          : undefined;
        out[id] = {
          transport: kind === 'sse' ? 'sse' : 'streamable-http',
          url: raw.url,
          ...(headers && Object.keys(headers).length ? { headers } : {}),
          enabled: raw.enabled !== false,
          ...(raw.description ? { description: String(raw.description) } : {}),
        };
      }
    }
  }
  if (fallback) Object.assign(out, fallback);
  // Claude Code plugins reference their installation directory and environment secrets in
  // .mcp.json / mcp.json as ${CLAUDE_PLUGIN_ROOT}, ${PLUGIN_ROOT}, ${GITHUB_TOKEN}, etc.
  // Resolve them when loading the plugin so bundled MCP servers start without manual editing.
  for (const [id, cfg] of Object.entries(out)) out[id] = expandPluginMcpConfig(cfg, root);
  return out;
}

function expandPluginString(value: string, root: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => {
    if (name === 'CLAUDE_PLUGIN_ROOT' || name === 'PLUGIN_ROOT' || name === 'CODESKAL_PLUGIN_ROOT') return root;
    if (name === 'CLAUDE_PLUGIN_DATA' || name === 'PLUGIN_DATA') return path.join(root, '.plugin-data');
    return process.env[name] ?? match;
  });
}

function expandPluginMcpConfig(cfg: McpServerConfig, root: string): McpServerConfig {
  const expand = (value: string) => expandPluginString(value, root);
  const next: McpServerConfig = {
    ...cfg,
    ...(cfg.command ? { command: expand(cfg.command) } : {}),
    ...(cfg.args ? { args: cfg.args.map(expand) } : {}),
    ...(cfg.env ? { env: Object.fromEntries(Object.entries(cfg.env).map(([key, value]) => [key, expand(String(value))])) } : {}),
    ...(cfg.url ? { url: expand(cfg.url) } : {}),
    ...(cfg.headers ? { headers: Object.fromEntries(Object.entries(cfg.headers).map(([key, value]) => [key, expand(String(value))])) } : {}),
    ...(cfg.cwd ? { cwd: expand(cfg.cwd) } : {}),
    ...(cfg.bearerToken ? { bearerToken: expand(cfg.bearerToken) } : {}),
  };
  return next;
}

function normalizeHooks(input: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [event, value] of Object.entries(input as Record<string, unknown>)) {
    const list = Array.isArray(value) ? value : [value];
    const commands = list
      .map((v) => (typeof v === 'string' ? v : v && typeof v === 'object' && 'command' in v ? String((v as { command: unknown }).command) : ''))
      .filter(Boolean);
    if (commands.length) out[event] = commands;
  }
  return out;
}

function loadPlugin(
  dir: string,
  source: PluginManifest['source'],
  config: AppConfig,
): {
  manifest?: PluginManifest;
  skills: SkillInfo[];
  commands: SlashCommand[];
  modes: ModeDefinition[];
  mcpServers: Record<string, McpServerConfig>;
  hooks: Record<string, string[]>;
  instructions: string;
} {
  const manifestFile = path.join(dir, 'plugin.json');
  const manifestRaw = readText(manifestFile, 300_000);
  const parsed = manifestRaw ? safeJsonParse<Record<string, unknown> | undefined>(manifestRaw, undefined) : undefined;
  const hasManifest = !!parsed;
  const hasStructure = ['skills', 'commands', 'modes', 'mcp.json', '.mcp.json', 'hooks.json', 'INSTRUCTIONS.md'].some((n) => fs.existsSync(path.join(dir, n)));
  if (!hasManifest && !hasStructure) return { skills: [], commands: [], modes: [], mcpServers: {}, hooks: {}, instructions: '' };

  const id = slugify(String(parsed?.id ?? parsed?.name ?? path.basename(dir)));
  const enabled = config.plugins.enabled[id] !== false;
  const pluginSource = `plugin:${id}`;
  const skills = loadSkillsFrom(path.join(dir, 'skills'), pluginSource);
  const commands = loadCommandsFrom(path.join(dir, 'commands'), pluginSource, id);
  const modes = loadModesFrom(path.join(dir, 'modes'), 'plugin', id);
  const mcpServers = readMcpConfigs(dir, (parsed?.mcpServers as Record<string, McpServerConfig> | undefined) ?? undefined);
  const hooksFromFile = readText(path.join(dir, 'hooks.json'), 200_000);
  const hooks = normalizeHooks(parsed?.hooks ?? (hooksFromFile ? safeJsonParse(hooksFromFile, {}) : {}));
  const instructionsFile = path.join(dir, String(parsed?.instructions ?? 'INSTRUCTIONS.md'));
  const instructions = parsed?.instructions && fs.existsSync(path.resolve(dir, String(parsed.instructions)))
    ? readText(path.resolve(dir, String(parsed.instructions)), 100_000) ?? ''
    : readText(instructionsFile, 100_000) ?? '';

  const manifest: PluginManifest = {
    id,
    name: String(parsed?.name ?? path.basename(dir)),
    version: String(parsed?.version ?? '0.0.0'),
    description: String(parsed?.description ?? 'Локальный плагин CodesSkal'),
    author: parsed?.author ? String(parsed.author) : undefined,
    path: dir,
    source,
    enabled,
    hasManifest,
    skills: skills.length,
    commands: commands.length,
    modes: modes.length,
    mcpServers: Object.keys(mcpServers),
    hooks,
    instructions: instructions || undefined,
    icon: parsed?.icon ? String(parsed.icon) : undefined,
    homepage: parsed?.homepage ? String(parsed.homepage) : undefined,
  };

  if (!enabled) {
    return { manifest, skills: [], commands: [], modes: [], mcpServers: {}, hooks: {}, instructions: '' };
  }
  // Attach plugin directory to hooks via a non-enumerable side channel handled by runHooks below.
  for (const event of Object.keys(hooks)) {
    hooks[event] = hooks[event].map((cmd) => `__PLUGIN_DIR__=${JSON.stringify(dir)}; ${cmd}`);
  }
  return { manifest, skills, commands, modes, mcpServers, hooks, instructions };
}

function runHookCommand(
  command: string,
  event: string,
  payload: Record<string, unknown>,
  cwd: string,
): Promise<string> {
  return new Promise((resolve) => {
    const marker = '__PLUGIN_DIR__=';
    let runCwd = cwd;
    let script = command;
    if (command.startsWith(marker)) {
      const semicolon = command.indexOf(';');
      const rawDir = command.slice(marker.length, semicolon).trim();
      const dir = safeJsonParse<string>(rawDir, cwd);
      if (dir && fs.existsSync(dir)) runCwd = dir;
      script = command.slice(semicolon + 1).trim();
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(script, {
      cwd: runCwd,
      shell: true,
      env: {
        ...process.env,
        CODESKAL_EVENT: event,
        CODESKAL_CWD: cwd,
        CODESKAL_PAYLOAD: JSON.stringify(payload),
        CODESKAL_PLUGIN_ROOT: runCwd,
        CLAUDE_PLUGIN_ROOT: runCwd,
      },
      windowsHide: true,
    });
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(`[hook ${event}: таймаут]`);
    }, 15_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 100_000) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 20_000) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(`[hook ${event}: ${err.message}]`));
    child.on('close', (code) => {
      const out = stdout.trim();
      const err = stderr.trim();
      if (code === 0) finish(out);
      else finish(`${out}${out && err ? '\n' : ''}${err ? `[hook stderr] ${err}` : ''}`.trim() || `[hook ${event}: exit ${code}]`);
    });
    try {
      child.stdin?.end(JSON.stringify({ event, at: nowIso(), ...payload }));
    } catch {
      // ignore
    }
  });
}

function collectInstructions(cwd: string): string[] {
  const blocks: string[] = [];
  const seen = new Set<string>();
  const addFile = (file: string, label: string) => {
    const abs = path.resolve(file);
    if (seen.has(abs)) return;
    const raw = readText(abs, 200_000);
    if (!raw?.trim()) return;
    seen.add(abs);
    blocks.push(`### ${label}\n${truncate(raw.trim(), 16_000)}`);
  };
  const globalHome = getHomeDir();
  addFile(path.join(globalHome, 'CODESKAL.md'), 'Глобальные инструкции ~/.codeskal/CODESKAL.md');
  addFile(path.join(globalHome, 'AGENTS.md'), 'Глобальные инструкции ~/.codeskal/AGENTS.md');

  // Walk from cwd upwards: nearest files win; collect then reverse so root-level rules come first.
  const dirs: string[] = [];
  let current = path.resolve(cwd);
  for (let i = 0; i < 4; i++) {
    dirs.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const dir of dirs.reverse()) {
    for (const name of ['AGENTS.md', 'CODESKAL.md', 'CLAUDE.md']) {
      addFile(path.join(dir, name), path.relative(cwd, path.join(dir, name)) || name);
    }
    addFile(path.join(dir, '.codeskal', 'CODESKAL.md'), path.relative(cwd, path.join(dir, '.codeskal', 'CODESKAL.md')) || '.codeskal/CODESKAL.md');
    addFile(path.join(dir, '.codeskal', 'instructions.md'), `${path.relative(cwd, path.join(dir, '.codeskal', 'instructions.md')) || '.codeskal/instructions.md'}`);
  }
  return blocks;
}

export function loadContext(cwd: string, config: AppConfig): LoadedContext {
  const root = path.resolve(cwd);
  const home = getHomeDir();
  const userHome = getUserHomeDir();
  const projectCodeskal = path.join(root, '.codeskal');
  const instructions = collectInstructions(root);
  const skills: SkillInfo[] = [];
  const commands: SlashCommand[] = [];
  const modes: ModeDefinition[] = BUILTIN_MODES.map((m) => ({ ...m }));
  const plugins: PluginManifest[] = [];
  const mcpServers: Record<string, McpServerConfig> = {};
  const allHooks: Array<{ command: string; pluginId: string }> = [];

  // Standalone global/project assets. Open Agent Skills directories are first-class:
  // ~/.agents/skills is the shared standard used by Codex, DSH and other agent runtimes.
  // More specific locations are loaded later and win in the name-dedupe below.
  const skillRoots: Array<{ dir: string; source: string; origin: string }> = [
    { dir: path.join(userHome, '.agents', 'skills'), source: 'global', origin: '~/.agents/skills' },
    { dir: path.join(userHome, '.claude', 'skills'), source: 'global', origin: '~/.claude/skills' },
    { dir: path.join(userHome, '.codex', 'skills'), source: 'global', origin: '~/.codex/skills' },
    { dir: path.join(userHome, '.cursor', 'skills'), source: 'global', origin: '~/.cursor/skills' },
    { dir: path.join(home, 'skills'), source: 'global', origin: '~/.codeskal/skills' },
    { dir: path.join(root, '.agents', 'skills'), source: 'project', origin: '.agents/skills' },
    { dir: path.join(root, '.claude', 'skills'), source: 'project', origin: '.claude/skills' },
    { dir: path.join(root, '.codex', 'skills'), source: 'project', origin: '.codex/skills' },
    { dir: path.join(root, '.cursor', 'skills'), source: 'project', origin: '.cursor/skills' },
    { dir: path.join(projectCodeskal, 'skills'), source: 'project', origin: '.codeskal/skills' },
  ];
  for (const entry of skillRoots) skills.push(...loadSkillsFrom(entry.dir, entry.source, entry.origin));
  commands.push(...loadCommandsFrom(path.join(home, 'commands'), 'global'));
  modes.push(...loadModesFrom(path.join(home, 'modes'), 'global'));
  commands.push(...loadCommandsFrom(path.join(projectCodeskal, 'commands'), 'project'));
  modes.push(...loadModesFrom(path.join(projectCodeskal, 'modes'), 'project'));
  // Claude Code commands are also Markdown slash commands. Give them a project/global source
  // so existing Claude workflows work without copying files into .codeskal.
  commands.push(...loadCommandsFrom(path.join(userHome, '.claude', 'commands'), 'global'));
  commands.push(...loadCommandsFrom(path.join(root, '.claude', 'commands'), 'project'));

  const projectMcp = readMcpConfigs(projectCodeskal);
  Object.assign(mcpServers, projectMcp);
  Object.assign(mcpServers, config.mcpServers);

  // Plugins: global first, project second (project overrides same id).
  const pluginDirs: Array<{ dir: string; source: PluginManifest['source'] }> = [];
  for (const name of listDirs(path.join(home, 'plugins'))) pluginDirs.push({ dir: path.join(home, 'plugins', name), source: 'global' });
  for (const name of listDirs(path.join(projectCodeskal, 'plugins'))) pluginDirs.push({ dir: path.join(projectCodeskal, 'plugins', name), source: 'project' });
  const byId = new Map<string, ReturnType<typeof loadPlugin>>();
  for (const entry of pluginDirs) {
    const loaded = loadPlugin(entry.dir, entry.source, config);
    if (!loaded.manifest) continue;
    byId.set(loaded.manifest.id, loaded);
  }

  for (const loaded of byId.values()) {
    const manifest = loaded.manifest!;
    plugins.push(manifest);
    if (!manifest.enabled) continue;
    skills.push(...loaded.skills);
    commands.push(...loaded.commands);
    for (const mode of loaded.modes) modes.push(mode);
    for (const [id, cfg] of Object.entries(loaded.mcpServers)) {
      // Keep an explicit config/project server intact; give the plugin's server a namespaced id instead.
      const key = id in mcpServers ? `${manifest.id}-${id}` : id;
      mcpServers[key] = cfg;
    }
    if (loaded.instructions) instructions.push(`### Плагин ${manifest.name}\n${truncate(loaded.instructions, 12_000)}`);
    for (const [event, list] of Object.entries(loaded.hooks)) {
      for (const command of list) allHooks.push({ command: `__EVENT__:${event}::${command}`, pluginId: manifest.id });
    }
  }

  // Cordis / DeepSeek Harness bundles installed in ~/.dsh/profiles/*/node_modules.
  const pluginTools: ToolDefinition[] = [];
  for (const loaded of loadCordisPlugins(config, root)) {
    const manifest = loaded.manifest;
    plugins.push(manifest);
    if (!manifest.enabled) continue;
    pluginTools.push(...loaded.tools);
    for (const [id, cfg] of Object.entries(loaded.mcpServers)) {
      // Explicit CodesSkal MCP configuration keeps priority over a bundle registration.
      if (!(id in mcpServers)) mcpServers[id] = cfg;
    }
    if (loaded.instructions.length) instructions.push(`### Cordis-плагин ${manifest.name}\n${truncate(loaded.instructions.join('\n\n'), 8_000)}`);
  }

  // Later assets override earlier ones with the same id/name (project/plugin beats global/builtin).
  const dedupeSkills = new Map<string, SkillInfo>();
  for (const s of skills) dedupeSkills.set(s.name.toLowerCase(), s);
  const dedupeCommands = new Map<string, SlashCommand>();
  for (const c of commands) dedupeCommands.set(c.name.toLowerCase(), c);
  const dedupeModes = new Map<string, ModeDefinition>();
  for (const m of modes) dedupeModes.set(m.id, m);

  const ctx: LoadedContext = {
    instructions,
    skills: [...dedupeSkills.values()],
    commands: [...dedupeCommands.values()].sort((a, b) => a.name.localeCompare(b.name)),
    modes: [...dedupeModes.values()],
    plugins: plugins.sort((a, b) => a.name.localeCompare(b.name)),
    mcpServers,
    ...(pluginTools.length ? { pluginTools } : {}),
  };

 if (allHooks.length) {
   const hookErrors: string[] = [];
   ctx.hookErrors = hookErrors;
   const runEvent = async (event: string, payload: Record<string, unknown>): Promise<Array<{ pluginId: string; output: string }>> => {
     const results: Array<{ pluginId: string; output: string }> = [];
     for (const hook of allHooks) {
       const prefix = `__EVENT__:${event}::`;
       if (!hook.command.startsWith(prefix)) continue;
       const script = hook.command.slice(prefix.length);
       const out = await runHookCommand(script, event, { ...payload, pluginId: hook.pluginId }, root);
       const output = out.trim();
       if (output) results.push({ pluginId: hook.pluginId, output });
       if (out.startsWith('[hook') && out.includes('таймаут')) hookErrors.push(out);
     }
     return results;
   };
   ctx.hookResults = runEvent;
   ctx.hookRunner = async (event, payload) => {
     const results = await runEvent(event, payload);
     return results.filter((r) => r.output).map((r) => `[${r.pluginId}] ${r.output}`).join('\n');
   };
 }
  return ctx;
}

export function getMode(context: LoadedContext, id: string | undefined, fallback = 'agent'): ModeDefinition {
  const target = id || fallback;
  return (
    context.modes.find((m) => m.id === target) ??
    context.modes.find((m) => m.id === fallback) ??
    context.modes.find((m) => m.id === 'agent') ??
    BUILTIN_MODES[0]
  );
}

export function expandSlashCommand(context: LoadedContext, input: string): { command?: SlashCommand; text: string } {
  const match = /^\/([\p{L}\p{N}_-]+)(?:\s+([\s\S]*))?$/u.exec(input.trim());
  if (!match) return { text: input };
  const cmd = context.commands.find((c) => c.name.toLowerCase() === match[1].toLowerCase());
  if (!cmd) return { text: input };
  const args = (match[2] ?? '').trim();
  let text = cmd.body;
  text = text.replace(/\$ARGUMENTS/g, args);
  text = text.replace(/\$([1-9])/g, (_m, n) => {
    const parts = args.split(/\s+/).filter(Boolean);
    return parts[Number(n) - 1] ?? '';
  });
  if (args && !cmd.body.includes('$ARGUMENTS') && !/\$[1-9]/.test(cmd.body)) {
    text = `${text}\n\nАргументы: ${args}`;
  }
  return { command: cmd, text };
}

export function newPlanItem(title: string): { id: string; title: string; status: 'pending' } {
  return { id: uid('plan_').slice(0, 12), title, status: 'pending' };
}
