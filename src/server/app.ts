import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentEvent,
  AppConfig,
  ApprovalDecision,
  ApprovalRequest,
  Attachment,
  FileNode,
  GoalInfo,
  GoalStatus,
  McpServerConfig,
  ProviderProfile,
  Session,
} from '../core/types.js';
import { quickCompletion, runAgent } from '../core/agent.js';
import {
  checkMediaTools,
  getMediaBinaries,
  probeMedia,
  resolveStt,
  runProcess,
  transcribeAudio,
} from '../core/media/audio.js';
import { getActiveProfile, getHomeDir, loadConfig, providerReadiness, saveConfig, uploadsDir } from '../core/config.js';
import { getGitDiff, getGitLog, getGitStatus, gitCommit, gitInit } from '../core/git.js';
import { loadContext } from '../core/context.js';
import { beginMcpOAuth, completeMcpOAuth } from '../core/mcp-oauth.js';
import { discoverProviderModels } from '../core/provider-models.js';
import { checkForUpdates, type UpdateChannel } from '../core/updater.js';
import { speechStatus, synthesizeSpeech } from '../core/media/tts.js';
import { formatBytes, deepMerge, ensureDir, errorMessage, kindForMime, mimeForExtension, nowIso, readJsonFile, resolveWithin, safeJsonParse, slugify, toPosix, uid } from '../core/util.js';
import { runShellCommand } from '../core/tools/shell.js';
import { IGNORED_DIRS } from '../core/tools/fs.js';
import { probeComputer } from '../core/computer.js';
import { SkalDeepEngine } from '../core/skaldeep.js';
import { createRuntime, type AppRuntime } from './context.js';

export const APP_VERSION = '0.9.1-latest.1';
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

function assertDirectory(dir: unknown, label = 'Рабочая папка'): string {
  if (typeof dir !== 'string' || !dir.trim()) throw new HttpError(400, `${label}: путь не указан.`);
  const abs = path.resolve(dir.trim());
  if (!fs.existsSync(abs)) throw new HttpError(400, `${label} не найдена: ${abs}`);
  if (!fs.statSync(abs).isDirectory()) throw new HttpError(400, `${label} не является каталогом: ${abs}`);
  return abs;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch((error) => {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // ignore
        }
      } else {
        next(error);
      }
    });
  };
}

function rememberWorkspace(runtime: AppRuntime, cwd: string): void {
  try {
    const existing = runtime.store.getKv<string[]>('recentWorkspaces', []);
    const next = [cwd, ...existing.filter((p) => p !== cwd)].slice(0, 12);
    runtime.store.setKv('recentWorkspaces', next);
  } catch {
    // recent workspaces are a convenience only
  }
}

async function capabilities(runtime: AppRuntime) {
  const config = runtime.config;
  const [media, readiness] = await Promise.all([
    checkMediaTools(config).catch((error) => ({ available: false, ffmpeg: getMediaBinaries(config).ffmpeg, ffprobe: getMediaBinaries(config).ffprobe, error: errorMessage(error) })),
    Promise.resolve(Object.values(config.profiles).map((p) => ({ id: p.id, ...providerReadiness(p) }))),
  ]);
  return {
    version: APP_VERSION,
    home: getHomeDir(),
    configPath: path.join(getHomeDir(), 'config.json'),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    media,
    profiles: readiness,
    stt: config.media.stt.baseUrl ? { configured: true, model: config.media.stt.model } : { configured: false },
  };
}

function validateProfile(input: Partial<ProviderProfile>, base?: ProviderProfile): ProviderProfile {
  const p: ProviderProfile = {
    ...(base ?? { id: '', name: '', kind: 'openai-compatible', baseUrl: '', apiKey: '', model: '', models: [] }),
    ...input,
  };
  p.id = base?.id ?? (input.id ? slugify(input.id) : '');
  p.name = String(p.name || '').trim() || p.id;
  p.kind = p.kind === 'anthropic' ? 'anthropic' : 'openai-compatible';
  p.baseUrl = String(p.baseUrl || '').trim();
  p.apiKey = String(p.apiKey ?? '');
  p.model = String(p.model || '').trim();
  p.models = Array.isArray(p.models) ? p.models.map(String).map((s) => s.trim()).filter(Boolean) : [];
  if (p.model && !p.models.includes(p.model)) p.models.unshift(p.model);
  p.visionModel = String(p.visionModel ?? '').trim() || undefined;
  p.audioModel = String(p.audioModel ?? '').trim() || undefined;
  p.reasoningEffort = ['low', 'medium', 'high'].includes(String(p.reasoningEffort)) ? p.reasoningEffort : '';
  if (!p.baseUrl) throw new HttpError(400, 'Укажите Base URL провайдера.');
  if (!p.model) throw new HttpError(400, 'Укажите модель по умолчанию.');
  return p;
}

function renderSessionMarkdown(session: Session, messages: ReturnType<AppRuntime['store']['getMessages']>): string {
  const lines: string[] = [];
  lines.push(`# ${session.title}`);
  lines.push('');
  lines.push(`- Проект: \`${session.cwd}\``);
  lines.push(`- Режим: ${session.mode}`);
  lines.push(`- Провайдер / модель: ${session.provider} / ${session.model}`);
  lines.push(`- Создана: ${session.createdAt}`);
  lines.push('');
  for (const m of messages) {
    if (m.meta?.toolMedia) {
      lines.push(`> ${m.content}`);
      lines.push('');
      continue;
    }
    if (m.role === 'user') {
      if (m.meta?.toolMedia) continue;
      lines.push(`## Пользователь`);
      lines.push('');
      lines.push(m.content);
      lines.push('');
    } else if (m.role === 'assistant') {
      if (m.meta?.error) {
        lines.push(`> ${m.content}`);
        lines.push('');
        continue;
      }
      if (m.reasoning) {
        lines.push('<details><summary>Рассуждение</summary>');
        lines.push('');
        lines.push(m.reasoning);
        lines.push('');
        lines.push('</details>');
        lines.push('');
      }
      lines.push(`## CodesSkal`);
      lines.push('');
      if (m.content) lines.push(m.content);
      lines.push('');
      for (const call of m.toolCalls ?? []) {
        lines.push(`- Вызов \`${call.name}\`: \`${JSON.stringify(call.arguments).slice(0, 400)}\``);
      }
      if (m.toolCalls?.length) lines.push('');
    } else if (m.role === 'tool') {
      lines.push(`<details><summary>Результат ${m.toolName ?? 'инструмента'}</summary>`);
      lines.push('');
      lines.push('```');
      lines.push(m.content);
      lines.push('```');
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  }
  return lines.join('\n');
}

export interface CreateAppOptions {
  runtime?: AppRuntime;
  serveWeb?: boolean;
}

export function createApp(options: CreateAppOptions = {}) {
  const runtime = options.runtime ?? createRuntime();
  const app = express();
  app.disable('x-powered-by');
  const jsonParser = express.json({ limit: '12mb' });
  app.use((req, res, next) => (req.path === '/api/upload' ? next() : jsonParser(req, res, next)));

  // -------------------------------------------------------------------------
  // Health and config
  // -------------------------------------------------------------------------
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, name: 'CodesSkal', version: APP_VERSION, pid: process.pid, startedAt: runtime.startedAt, platform: process.platform });
  });

  // Offline system speech synthesis for SkalDeep narration and voice replies.
  app.get('/api/tts/status', asyncRoute(async (_req, res) => {
    res.json(await speechStatus());
  }));

  app.post('/api/tts', asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as { text?: string; lang?: string };
    const text = String(body.text ?? '').trim();
    if (!text) throw new HttpError(400, 'Пустой текст для озвучивания.');
    const result = await synthesizeSpeech(text, { lang: typeof body.lang === 'string' && body.lang.trim() ? body.lang.trim() : 'ru-RU' });
    if (!result.ok || !result.buffer) throw new HttpError(503, result.error || 'Синтез речи недоступен.');
    res.setHeader('Content-Type', result.mime || 'audio/wav');
    res.setHeader('Content-Length', String(result.buffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.send(result.buffer);
  }));

  // GitHub release channels: Global = branch "global" (stable), Latest = branch "dev-latest" (preview).
  app.get('/api/updates/check', asyncRoute(async (req, res) => {
    const config = runtime.reloadConfig();
    const requested = typeof req.query.channel === 'string' ? req.query.channel : '';
    const channel: UpdateChannel = requested === 'latest' || requested === 'global' ? requested : (config.updates?.channel ?? 'global');
    const result = await checkForUpdates(channel, { currentVersion: APP_VERSION, ...(runtime.updateFetchImpl ? { fetchImpl: runtime.updateFetchImpl } : {}) });
    res.json(result);
  }));

  app.get('/api/config', asyncRoute(async (_req, res) => {
    const config = runtime.reloadConfig();
    const caps = await capabilities(runtime);
    res.json({ config, capabilities: caps });
  }));

  app.put('/api/config', asyncRoute(async (req, res) => {
    const patch = (req.body ?? {}) as Partial<AppConfig>;
    delete (patch as Record<string, unknown>).version;
    const current = loadConfig();
    const merged = deepMerge(current, patch);
    merged.version = 1;
    if (patch.agent?.maxSteps !== undefined) merged.agent.maxSteps = Math.min(64, Math.max(1, Math.trunc(Number(merged.agent.maxSteps) || 24)));
    if (patch.agent?.maxTokens !== undefined) merged.agent.maxTokens = Math.min(32_000, Math.max(256, Math.trunc(Number(merged.agent.maxTokens) || 4096)));
    if (patch.agent?.temperature !== undefined) {
      const t = patch.agent.temperature === null ? null : Number(patch.agent.temperature);
      merged.agent.temperature = t === null || !Number.isFinite(t) ? null : Math.min(2, Math.max(0, t));
    }
    if (merged.agent.autoCompact !== undefined) merged.agent.autoCompact = merged.agent.autoCompact !== false && (merged.agent.autoCompact as unknown) !== 'false';
    if (patch.agent?.compactThreshold !== undefined) {
      const value = Number(merged.agent.compactThreshold);
      merged.agent.compactThreshold = Number.isFinite(value) ? Math.min(0.95, Math.max(0.3, value)) : 0.72;
    }
    if (patch.agent?.contextBudgetTokens !== undefined) {
      const value = Number(merged.agent.contextBudgetTokens);
      merged.agent.contextBudgetTokens = Number.isFinite(value) ? Math.min(1_000_000, Math.max(800, Math.trunc(value))) : 64_000;
    }
    if (patch.computer?.maxSteps !== undefined) merged.computer.maxSteps = Math.min(80, Math.max(1, Math.trunc(Number(merged.computer.maxSteps) || 30)));
    if (merged.computer.continuous !== undefined) merged.computer.continuous = merged.computer.continuous !== false && (merged.computer.continuous as unknown) !== 'false';
    if (patch.computer?.continuousFps !== undefined) {
      const value = Number(merged.computer.continuousFps);
      merged.computer.continuousFps = Number.isFinite(value) ? Math.min(10, Math.max(1, Math.round(value))) : 4;
    }
    if (patch.computer?.mode !== undefined) merged.computer.mode = ['act', 'dry-run', 'guide'].includes(String(patch.computer.mode)) ? patch.computer.mode : 'act';
    if (patch.computer?.approvalMode !== undefined) merged.computer.approvalMode = ['risky', 'all', 'off'].includes(String(patch.computer.approvalMode)) ? patch.computer.approvalMode : 'risky';
    if (patch.computer?.verifyFinish !== undefined) merged.computer.verifyFinish = merged.computer.verifyFinish !== false && (merged.computer.verifyFinish as unknown) !== 'false';
    if (patch.media?.videoFrames !== undefined) merged.media.videoFrames = Math.min(12, Math.max(1, Math.trunc(Number(merged.media.videoFrames) || 6)));
    if (merged.media?.stt) {
      merged.media.stt.engine = ['auto', 'local', 'remote'].includes(String(merged.media.stt.engine)) ? merged.media.stt.engine : 'auto';
      merged.media.stt.localModel = String(merged.media.stt.localModel || '').trim() || 'onnx-community/whisper-tiny';
    }
    if (patch.ui?.locale !== undefined) merged.ui.locale = patch.ui.locale === 'en' ? 'en' : 'ru';
    if (patch.updates?.channel !== undefined) merged.updates.channel = patch.updates.channel === 'latest' ? 'latest' : 'global';
    if (patch.updates?.autoCheck !== undefined) merged.updates.autoCheck = merged.updates.autoCheck !== false && (merged.updates.autoCheck as unknown) !== 'false';
    if (patch.notifications) {
      const n = merged.notifications;
      for (const key of ['enabled', 'sound', 'onlyWhenUnfocused', 'onComplete', 'onApproval', 'onError'] as const) {
        if (patch.notifications[key] !== undefined) (n[key] as boolean) = patch.notifications[key] !== false && (patch.notifications[key] as unknown) !== 'false';
      }
      if (patch.notifications.volume !== undefined) {
        const volume = Number(merged.notifications.volume);
        merged.notifications.volume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0.65;
      }
    }
    if (merged.mcpServers && typeof merged.mcpServers === 'object') {
      const cleaned: Record<string, McpServerConfig> = {};
      for (const [id, server] of Object.entries(merged.mcpServers)) {
        if (!server || typeof server !== 'object') continue;
        const command = typeof server.command === 'string' ? server.command.trim() : '';
        const url = typeof server.url === 'string' ? server.url.trim() : '';
        const transport = server.transport === 'sse' ? 'sse' : server.transport === 'streamable-http' || (server.transport as string) === 'http' ? 'streamable-http' : command ? 'stdio' : url ? 'streamable-http' : 'stdio';
        if (transport === 'stdio' && !command) continue;
        if (transport !== 'stdio') {
          if (!url) continue;
          try {
            const parsed = new URL(url);
            if (!/^https?:$/.test(parsed.protocol)) continue;
          } catch {
            continue;
          }
        }
        const headers = server.headers && typeof server.headers === 'object'
          ? Object.fromEntries(Object.entries(server.headers).filter(([k, v]) => k.trim() && v !== undefined && v !== null).map(([k, v]) => [k.trim(), String(v)]))
          : undefined;
        const oauth = server.oauth && typeof server.oauth === 'object' ? { ...server.oauth } : undefined;
        cleaned[slugify(id)] = {
          ...(command ? {
            command,
            args: Array.isArray(server.args) ? server.args.map(String) : [],
            env: server.env && typeof server.env === 'object' ? Object.fromEntries(Object.entries(server.env).map(([k, v]) => [k, String(v)])) : {},
          } : {}),
          transport,
          ...(url ? { url } : {}),
          ...(headers && Object.keys(headers).length ? { headers } : {}),
          ...(server.bearerToken ? { bearerToken: String(server.bearerToken) } : {}),
          ...(server.bearerTokenEnv ? { bearerTokenEnv: String(server.bearerTokenEnv) } : {}),
          ...(oauth ? { oauth } : {}),
          ...(server.cwd ? { cwd: String(server.cwd) } : {}),
          enabled: server.enabled !== false,
          ...(server.description ? { description: String(server.description) } : {}),
        };
      }
      merged.mcpServers = cleaned;
    }
    const saved = saveConfig(merged);
    runtime.config = loadConfig();
    runtime.skaldeep.setContinuous(runtime.config.computer.continuous !== false);
    const caps = await capabilities(runtime);
    res.json({ config: runtime.config, capabilities: caps, saved: saved.provider });
  }));

  app.post('/api/providers/discover-models', asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const baseUrl = String(body.baseUrl ?? '').trim();
    if (!baseUrl) throw new HttpError(400, 'Укажите Base URL провайдера.');
    const kind = body.kind === 'anthropic' ? 'anthropic' : 'openai-compatible';
    const profileId = typeof body.profileId === 'string' && body.profileId ? body.profileId : undefined;
    const config = runtime.reloadConfig();
    const existing = profileId ? config.profiles[profileId] : undefined;
    let apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    // A stored key is reused only when the form did not send one (e.g. built-in profile edited from its card).
    if (!apiKey && existing?.apiKey) apiKey = existing.apiKey;
    if (!apiKey) {
      const envCandidates = [existing?.envKey, kind === 'anthropic' ? 'ANTHROPIC_API_KEY' : undefined, 'CODESKAL_API_KEY'].filter((name): name is string => Boolean(name));
      for (const envName of envCandidates) {
        if (process.env[envName]) { apiKey = process.env[envName]!; break; }
      }
    }
    try {
      const result = await discoverProviderModels({
        kind,
        baseUrl,
        apiKey: apiKey || undefined,
        providerId: profileId,
        providerName: typeof body.name === 'string' ? body.name : undefined,
        currentModel: typeof body.currentModel === 'string' ? body.currentModel : undefined,
        currentVisionModel: typeof body.currentVisionModel === 'string' ? body.currentVisionModel : undefined,
        currentAudioModel: typeof body.currentAudioModel === 'string' ? body.currentAudioModel : undefined,
      });
      res.json(result);
    } catch (error) {
      throw new HttpError(422, errorMessage(error));
    }
  }));

  app.post('/api/profiles', (req, res) => {
    const body = req.body as Partial<ProviderProfile>;
    let candidate: ProviderProfile;
    try {
      candidate = validateProfile(body);
    } catch (error) {
      throw error;
    }
    const config = loadConfig();
    let id = candidate.id || slugify(candidate.name);
    if (!id) throw new HttpError(400, 'Укажите имя или id провайдера.');
    if (config.profiles[id]) {
      if (body.id) throw new HttpError(409, `Провайдер с id «${id}» уже существует.`);
      let n = 2;
      while (config.profiles[`${id}-${n}`]) n++;
      id = `${id}-${n}`;
    }
    candidate.id = id;
    candidate.builtin = false;
    config.profiles[id] = candidate;
    saveConfig(config);
    runtime.config = loadConfig();
    res.status(201).json({ profile: runtime.config.profiles[id], config: runtime.config });
  });

  app.put('/api/profiles/:id', (req, res) => {
    const config = loadConfig();
    const existing = config.profiles[req.params.id];
    if (!existing) throw new HttpError(404, `Провайдер «${req.params.id}» не найден.`);
    const updated = validateProfile(req.body as Partial<ProviderProfile>, existing);
    updated.builtin = existing.builtin;
    updated.envKey = existing.envKey;
    updated.noKeyRequired = existing.noKeyRequired;
    updated.notes = existing.notes;
    config.profiles[existing.id] = updated;
    saveConfig(config);
    runtime.config = loadConfig();
    res.json({ profile: runtime.config.profiles[existing.id], config: runtime.config });
  });

  app.delete('/api/profiles/:id', (req, res) => {
    const config = loadConfig();
    const profile = config.profiles[req.params.id];
    if (!profile) throw new HttpError(404, 'Провайдер не найден.');
    if (profile.builtin) throw new HttpError(400, 'Встроенный провайдер нельзя удалить — его можно отключить или изменить.');
    if (config.provider === profile.id) throw new HttpError(400, 'Нельзя удалить активного провайдера. Сначала выберите другой.');
    delete config.profiles[profile.id];
    saveConfig(config);
    runtime.config = loadConfig();
    res.json({ ok: true, config: runtime.config });
  });

  app.post('/api/profiles/:id/activate', (req, res) => {
    const config = loadConfig();
    if (!config.profiles[req.params.id]) throw new HttpError(404, 'Провайдер не найден.');
    config.provider = req.params.id;
    saveConfig(config);
    runtime.config = loadConfig();
    res.json({ config: runtime.config, capabilities: { active: runtime.config.provider } });
  });

  // -------------------------------------------------------------------------
  // Workspaces
  // -------------------------------------------------------------------------
  app.get('/api/workspaces', (_req, res) => {
    const recent = runtime.store.getKv<string[]>('recentWorkspaces', []);
    res.json({ current: process.cwd(), recent, home: getHomeDir(), platform: process.platform });
  });

  app.post('/api/workspaces', (req, res) => {
    const dir = assertDirectory((req.body as { path?: string }).path);
    rememberWorkspace(runtime, dir);
    res.json({ path: dir, recent: runtime.store.getKv<string[]>('recentWorkspaces', []) });
  });

  // -------------------------------------------------------------------------
  // Context (modes, commands, skills, plugins, MCP)
  // -------------------------------------------------------------------------
  app.get('/api/context', (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' ? req.query.cwd : process.cwd());
    const config = runtime.reloadConfig();
    const ctx = loadContext(cwd, config);
    res.json({
      cwd,
      modes: ctx.modes,
      commands: ctx.commands,
    skills: ctx.skills.map((s) => ({ name: s.name, description: s.description, source: s.source, origin: s.origin, path: s.path })),
      plugins: ctx.plugins,
      instructions: ctx.instructions.map((b) => b.split('\n')[0]?.replace(/^###\s*/, '') ?? ''),
      mcpServers: ctx.mcpServers,
      hookErrors: ctx.hookErrors ?? [],
      defaults: { mode: config.agent.defaultMode, provider: config.provider, profile: getActiveProfile(config) },
    });
  });

  app.post('/api/modes', (req, res) => {
    const body = (req.body ?? {}) as { cwd?: string; id?: string; name?: string; description?: string; systemPrompt?: string; permission?: string; allowedTools?: string[] };
    const cwd = assertDirectory(body.cwd || process.cwd());
    const name = String(body.name ?? '').trim();
    const systemPrompt = String(body.systemPrompt ?? '').trim();
    if (!name) throw new HttpError(400, 'Укажите название режима.');
    if (!systemPrompt) throw new HttpError(400, 'Опишите системную инструкцию режима.');
    const id = slugify(String(body.id || name));
    if (!id) throw new HttpError(400, 'Некорректный id режима.');
    const permission = ['ask', 'full-auto', 'readonly'].includes(String(body.permission)) ? body.permission : 'ask';
    const dir = path.join(cwd, '.codeskal', 'modes');
    ensureDir(dir);
    const file = path.join(dir, `${id}.json`);
    if (fs.existsSync(file)) throw new HttpError(409, `Режим «${id}» уже существует в .codeskal/modes.`);
    const definition: Record<string, unknown> = {
      id,
      name: name.slice(0, 80),
      description: String(body.description ?? '').trim().slice(0, 300),
      systemPrompt,
      permission,
    };
    if (Array.isArray(body.allowedTools) && body.allowedTools.length) definition.allowedTools = body.allowedTools.map(String).map((s) => s.trim()).filter(Boolean);
    fs.writeFileSync(file, `${JSON.stringify(definition, null, 2)}\n`, 'utf8');
    const ctx = loadContext(cwd, runtime.reloadConfig());
    res.status(201).json({ mode: ctx.modes.find((m) => m.id === id), modes: ctx.modes, path: file });
  });

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------
  app.get('/api/sessions', (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const includeChildren = req.query.includeChildren === '1';
    const cwd = typeof req.query.cwd === 'string' && req.query.cwd ? path.resolve(req.query.cwd) : undefined;
    res.json({ sessions: runtime.store.listSessions({ search, includeChildren, cwd, limit: 500 }) });
  });

  app.post('/api/sessions', (req, res) => {
    const body = (req.body ?? {}) as { cwd?: string; title?: string; mode?: string; provider?: string; model?: string };
    const cwd = assertDirectory(body.cwd || process.cwd());
    const config = runtime.reloadConfig();
    const profile = getActiveProfile(config, body.provider || config.provider);
    const ctx = loadContext(cwd, config);
    const mode = ctx.modes.find((m) => m.id === (body.mode || config.agent.defaultMode)) ? (body.mode || config.agent.defaultMode) : 'agent';
    const session = runtime.store.createSession({
      cwd,
      title: body.title?.trim() || 'Новая сессия',
      provider: profile.id,
      model: (body.model || profile.model || '').trim(),
      mode,
    });
    rememberWorkspace(runtime, cwd);
    res.status(201).json({ session });
  });

  app.get('/api/sessions/:id', (req, res) => {
    const session = runtime.store.getSession(req.params.id);
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    res.json({ session, messages: runtime.store.getMessages(session.id) });
  });

  app.patch('/api/sessions/:id', (req, res) => {
    const session = runtime.store.getSession(req.params.id);
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    const body = (req.body ?? {}) as { title?: string; pinned?: boolean; mode?: string; provider?: string; model?: string };
    const patch: Parameters<typeof runtime.store.updateSession>[1] = {};
    if (body.title !== undefined) {
      const title = String(body.title).trim().slice(0, 120);
      if (!title) throw new HttpError(400, 'Заголовок не может быть пустым.');
      patch.title = title;
    }
    if (body.pinned !== undefined) patch.pinned = !!body.pinned;
    const config = runtime.config;
    if (body.mode !== undefined) {
      const ctx = loadContext(session.cwd, config);
      if (!ctx.modes.some((m) => m.id === body.mode)) throw new HttpError(400, 'Неизвестный режим.');
      patch.mode = body.mode;
    }
    if (body.provider !== undefined) {
      if (!config.profiles[body.provider]) throw new HttpError(400, 'Неизвестный провайдер.');
      patch.provider = body.provider;
    }
    if (body.model !== undefined) {
      const model = String(body.model).trim();
      if (!model) throw new HttpError(400, 'Модель не может быть пустой.');
      patch.model = model;
    }
    const updated = runtime.store.updateSession(session.id, patch);
    res.json({ session: updated });
  });

  // /goal: persistent session objective. PUT creates/updates text/status/note, DELETE clears it.
  app.put('/api/sessions/:id/goal', (req, res) => {
    const session = runtime.store.getSession(req.params.id);
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    const body = (req.body ?? {}) as { text?: string; status?: string; note?: string };
    const existing = session.meta.goal ?? undefined;
    let goal: GoalInfo | undefined = existing ? { ...existing } : undefined;
    if (body.text !== undefined) {
      const text = String(body.text).trim().slice(0, 2000);
      if (!text) throw new HttpError(400, 'Текст цели не может быть пустым.');
      const now = nowIso();
      goal = { text, status: 'active', createdAt: existing?.text === text && existing.createdAt ? existing.createdAt : now, updatedAt: now };
    }
    if (!goal) throw new HttpError(400, 'Сначала задайте цель: /goal <текст>.');
    if (body.status !== undefined) {
      const allowed: GoalStatus[] = ['active', 'paused', 'done', 'blocked'];
      if (!allowed.includes(body.status as GoalStatus)) throw new HttpError(400, 'Неизвестный статус цели.');
      goal = { ...goal, status: body.status as GoalStatus, updatedAt: nowIso() };
    }
    if (body.note !== undefined) {
      const note = String(body.note).trim().slice(0, 4000);
      const next: GoalInfo = { ...goal, updatedAt: nowIso() };
      if (note) next.note = note; else delete next.note;
      goal = next;
    }
    const updated = runtime.store.updateSession(req.params.id, { meta: { goal: goal ?? null } });
    res.json({ session: updated, goal: goal ?? null });
  });

  app.delete('/api/sessions/:id/goal', (req, res) => {
    const session = runtime.store.getSession(req.params.id);
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    const updated = runtime.store.updateSession(req.params.id, { meta: { goal: null } });
    res.json({ session: updated, goal: null });
  });

  app.delete('/api/sessions/:id', (req, res) => {
    const ok = runtime.store.deleteSession(req.params.id);
    if (!ok) throw new HttpError(404, 'Сессия не найдена.');
    res.json({ ok: true });
  });

  // Rollback / edit / delete a user request. mode=from removes the selected request and
  // everything after it (rewind); mode=turn removes only that request with its assistant/tool turn.
  app.delete('/api/sessions/:id/messages/:messageId', (req, res) => {
    const session = runtime.store.getSession(req.params.id);
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    const message = runtime.store.getMessage(req.params.messageId);
    if (!message || message.sessionId !== session.id) throw new HttpError(404, 'Сообщение не найдено.');
    if (message.role !== 'user') throw new HttpError(400, 'Откатить или удалить можно только запрос пользователя.');
    if (message.meta && (message.meta as { toolMedia?: boolean }).toolMedia) throw new HttpError(400, 'Это служебное вложение инструмента, а не запрос пользователя.');
    const mode = req.query.mode === 'turn' ? 'turn' : 'from';
    const removed = mode === 'turn'
      ? runtime.store.deleteMessageTurn(session.id, message.id)
      : runtime.store.truncateAfterMessage(session.id, message.id, true);
    const updated = runtime.store.updateSession(session.id, { meta: { plan: [], compaction: undefined } });
    res.json({ ok: true, mode, removed, session: updated, messages: runtime.store.getMessages(session.id) });
  });

  app.post('/api/sessions/:id/fork', (req, res) => {
    const source = runtime.store.getSession(req.params.id);
    if (!source) throw new HttpError(404, 'Сессия не найдена.');
    const upTo = (req.body as { upToMessageId?: string } | undefined)?.upToMessageId;
    const forked = runtime.store.forkSession(source.id, upTo);
    if (!forked) throw new HttpError(500, 'Не удалось создать ветку.');
    res.status(201).json({ session: forked });
  });

  app.get('/api/sessions/:id/export', (req, res) => {
    const session = runtime.store.getSession(req.params.id);
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    const messages = runtime.store.getMessages(session.id);
    const format = req.query.format === 'json' ? 'json' : 'md';
    const asciiName = `codeskal-${session.id.slice(-8)}.${format}`;
    const utfName = `${session.title.slice(0, 60).replace(/[\\/:*?"<>|]/g, ' ')}.${format}`;
    res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(utfName)}`);
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.send(JSON.stringify({ exportedAt: nowIso(), app: 'CodesSkal', version: APP_VERSION, session, messages }, null, 2));
    } else {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.send(renderSessionMarkdown(session, messages));
    }
  });

  app.post('/api/sessions/:id/compact', asyncRoute(async (req, res) => {
    const session = runtime.store.getSession(String(req.params.id));
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    const messages = runtime.store.getMessages(session.id).filter((m) => m.role === 'user' || (m.role === 'assistant' && !m.meta?.error && m.content));
    if (messages.length < 2) throw new HttpError(400, 'История ещё слишком короткая для сжатия.');
    const profile = getActiveProfile(runtime.config, session.provider);
    const readiness = providerReadiness(profile);
    if (!readiness.ready) throw new HttpError(400, `Провайдер не готов: ${readiness.reason}`);
    const transcriptText = messages
      .map((m) => `${m.role === 'user' ? 'Пользователь' : 'Агент'}: ${m.content}`)
      .join('\n\n')
      .slice(-48_000);
    const summary = await quickCompletion(runtime, {
      profile,
      model: session.model || profile.model,
      system: 'Ты сжимаешь историю диалога инженерного агента. Верни структурированное резюме на языке диалога: цель, принятые решения, изменённые файлы и пути, результаты проверок, открытые вопросы и следующие шаги. Не теряй конкретные имена файлов, команд и договорённостей. Пиши плотно, без воды.',
      messages: [{ role: 'user', content: `Сделай компактное, но полное резюме этой сессии для продолжения работы:\n\n${transcriptText}` }],
      maxTokens: 2400,
      purpose: 'compact',
    });
    if (!summary.text.trim()) throw new HttpError(502, 'Модель вернула пустое резюме.');
    const fork = runtime.store.createSession({
      title: `${session.title} — сжато`,
      cwd: session.cwd,
      provider: session.provider,
      model: session.model,
      mode: session.mode,
      meta: { forkedFrom: session.id, compactedFrom: session.id, approvedTools: session.meta.approvedTools },
    });
    runtime.store.addMessage(fork.id, {
      role: 'user',
      content: 'Краткое резюме предыдущей части сессии (контекст для продолжения):',
      meta: { expandedText: `Краткое резюме предыдущей части сессии. Продолжай работу с учётом этих договорённостей и фактов:\n\n${summary.text}` },
    });
    runtime.store.addMessage(fork.id, { role: 'assistant', content: 'Контекст восстановлен. Продолжаем.' });
    const fresh = runtime.store.getSession(fork.id) ?? fork;
    res.status(201).json({ session: fresh });
  }));

  // -------------------------------------------------------------------------
  // Chat SSE stream
  // -------------------------------------------------------------------------
  app.post('/api/chat/stream', async (req, res) => {
    const body = (req.body ?? {}) as {
      sessionId?: string;
      prompt?: string;
      attachments?: Attachment[];
      cwd?: string;
      mode?: string;
      profileId?: string;
      model?: string;
    };
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    const attachments = Array.isArray(body.attachments) ? body.attachments.filter((a) => a && typeof a.path === 'string' && fs.existsSync(a.path)) : [];
    if (!prompt.trim() && !attachments.length) throw new HttpError(400, 'Пустой запрос.');
    const existing = body.sessionId ? runtime.store.getSession(body.sessionId) : undefined;
    if (body.sessionId && !existing) throw new HttpError(404, 'Сессия не найдена.');
    let cwd: string | undefined;
    if (!existing) cwd = assertDirectory(body.cwd && body.cwd.trim() ? body.cwd : process.cwd());
    if (body.mode) {
      const ctx = loadContext(existing?.cwd ?? cwd!, runtime.config);
      if (!ctx.modes.some((m) => m.id === body.mode)) throw new HttpError(400, `Неизвестный режим: ${body.mode}`);
    }
    if (body.profileId && !runtime.config.profiles[body.profileId]) throw new HttpError(400, `Неизвестный провайдер: ${body.profileId}`);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    const send = (event: AgentEvent | { type: 'stream_end' }) => {
      if (closed || res.writableEnded) return;
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        closed = true;
      }
    };
    const heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) {
        try {
          res.write(': keep-alive\n\n');
        } catch {
          // ignore
        }
      }
    }, 15_000);
    const controller = new AbortController();
    const streamPending = new Set<string>();
    const approve = (request: ApprovalRequest): Promise<ApprovalDecision> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          runtime.pendingApprovals.delete(request.id);
          streamPending.delete(request.id);
          resolve({ approved: false });
        }, 15 * 60_000);
        runtime.pendingApprovals.set(request.id, {
          request,
          timer,
          resolve: (decision) => {
            streamPending.delete(request.id);
            resolve(decision);
          },
        });
        streamPending.add(request.id);
      });
    res.on('close', () => {
      if (!res.writableEnded) {
        closed = true;
        controller.abort();
        for (const id of streamPending) {
          const entry = runtime.pendingApprovals.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            runtime.pendingApprovals.delete(id);
            entry.resolve({ approved: false });
          }
        }
        streamPending.clear();
      }
    });
    try {
      const result = await runAgent(runtime, {
        sessionId: body.sessionId,
        prompt,
        attachments,
        cwd,
        mode: body.mode,
        profileId: body.profileId,
        model: body.model,
        signal: controller.signal,
        emit: send,
        approve,
      });
      if (result.session?.cwd) rememberWorkspace(runtime, result.session.cwd);
    } catch (error) {
      send({ type: 'error', message: errorMessage(error), sessionId: body.sessionId });
    } finally {
      clearInterval(heartbeat);
      for (const id of streamPending) {
        const entry = runtime.pendingApprovals.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          runtime.pendingApprovals.delete(id);
          entry.resolve({ approved: false });
        }
      }
      streamPending.clear();
      if (!closed && !res.writableEnded) {
        send({ type: 'stream_end' });
        res.end();
        closed = true;
      }
    }
  });

  app.post('/api/approvals/:id', (req, res) => {
    const entry = runtime.pendingApprovals.get(req.params.id);
    if (!entry) throw new HttpError(404, 'Запрос на подтверждение уже неактуален.');
    const body = (req.body ?? {}) as { approved?: boolean; remember?: boolean };
    clearTimeout(entry.timer);
    runtime.pendingApprovals.delete(entry.request.id);
    entry.resolve({ approved: body.approved === true, remember: body.remember === true });
    res.json({ ok: true });
  });

  // -------------------------------------------------------------------------
  // Files, upload and media
  // -------------------------------------------------------------------------
  app.get('/api/fs/tree', (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' ? req.query.cwd : process.cwd());
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    const dir = resolveWithin(cwd, relPath || '.');
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new HttpError(404, 'Каталог не найден.');
    const skip = new Set([...IGNORED_DIRS, '.codeskal-uploads', '.vite']);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      throw new HttpError(500, `Не удалось прочитать каталог: ${errorMessage(error)}`);
    }
    const nodes: FileNode[] = [];
    for (const entry of entries) {
      if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') continue;
      if (entry.isDirectory() && skip.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = toPosix(path.relative(cwd, abs));
      if (entry.isDirectory()) {
        nodes.push({ name: entry.name, path: rel, type: 'directory' });
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(abs).size;
        } catch {
          // ignore
        }
        nodes.push({ name: entry.name, path: rel, type: 'file', size });
      }
    }
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name, 'en', { numeric: true });
    });
    res.json({ path: relPath || '', nodes: nodes.slice(0, 600) });
  });

  app.get('/api/fs/file', (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' ? req.query.cwd : process.cwd());
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!relPath) throw new HttpError(400, 'Не указан путь к файлу.');
    const abs = resolveWithin(cwd, relPath);
    if (!fs.existsSync(abs)) throw new HttpError(404, 'Файл не найден.');
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new HttpError(400, 'Это не файл.');
    const mimeType = mimeForExtension(abs);
    const maxBytes = 400_000;
    const fd = fs.openSync(abs, 'r');
    const length = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(length);
    try {
      fs.readSync(fd, buf, 0, length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const binary = buf.subarray(0, Math.min(length, 8192)).includes(0) || (!mimeType.startsWith('text/') && !/\.(ts|tsx|js|jsx|mjs|cjs|json|md|css|html|py|rs|go|java|c|cpp|h|yml|yaml|toml|xml|svg|sql|sh|ps1|txt)$/i.test(abs) && !mimeType.startsWith('application/json'));
    res.json({
      path: relPath,
      name: path.basename(abs),
      size: stat.size,
      sizeLabel: formatBytes(stat.size),
      mimeType,
      binary,
      truncated: stat.size > maxBytes,
      content: binary ? '' : buf.toString('utf8'),
    });
  });

  // Workspace file mentions for the composer's "@" picker. Returns ranked real files
  // (path, size, mime, attachment kind); the client attaches the chosen file directly.
  const mentionIndexCache = new Map<string, { at: number; files: Array<{ path: string; name: string; absolute: string; size: number; mimeType: string; kind: 'image' | 'audio' | 'video' | 'file' }> }>();
  app.get('/api/fs/mentions', (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' && req.query.cwd ? req.query.cwd : process.cwd());
    const query = (typeof req.query.q === 'string' ? req.query.q : '').trim().toLowerCase();
    const limit = Math.min(40, Math.max(1, Math.trunc(Number(req.query.limit) || 18)));
    const started = Date.now();
    const cached = mentionIndexCache.get(cwd);
    let files = cached && started - cached.at < 2000 ? cached.files : undefined;
    if (!files) {
      files = [];
      const skip = new Set([...IGNORED_DIRS, '.codeskal', '.codeskal-uploads', '.vite', '.DS_Store']);
      let visited = 0;
      const cap = 9000;
      const visit = (dir: string, depth: number) => {
        if (visited >= cap || files!.length >= 3500 || depth > 9) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
        for (const entry of entries) {
          if (visited >= cap || files!.length >= 3500) break;
          visited++;
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!skip.has(entry.name)) visit(abs, depth + 1);
          } else if (entry.isFile()) {
            let size = 0;
            try { size = fs.statSync(abs).size; } catch { continue; }
            const mimeType = mimeForExtension(abs);
            files!.push({ path: toPosix(path.relative(cwd, abs)), name: entry.name, absolute: abs, size, mimeType, kind: kindForMime(mimeType, abs) });
          }
        }
      };
      visit(cwd, 0);
      mentionIndexCache.set(cwd, { at: Date.now(), files });
    }
    const tokens = query.split(/\s+/).filter(Boolean);
    const scored: Array<{ file: (typeof files)[number]; score: number }> = [];
    for (const file of files) {
      const lowerName = file.name.toLowerCase();
      const lowerPath = file.path.toLowerCase();
      const depth = file.path.split('/').length;
      let score = 0;
      if (!query) {
        score = 50 - depth * 5 - Math.min(12, file.path.length / 14);
      } else if (lowerName === query || lowerName.replace(/\.[^.]+$/, '') === query) {
        score = 190;
      } else if (lowerName.startsWith(query)) {
        score = 130;
      } else if (lowerName.includes(query)) {
        score = 95;
      } else if (lowerPath.includes(query)) {
        score = 70;
      } else {
        let cursor = 0;
        let matched = true;
        for (const ch of query.replace(/\s+/g, '')) {
          cursor = lowerName.indexOf(ch, cursor);
          if (cursor < 0) { matched = false; break; }
          cursor++;
        }
        if (matched) score = 38;
        else if (tokens.length > 1 && tokens.every((token) => lowerPath.includes(token))) score = 50;
        else continue;
      }
      score -= Math.min(22, depth * 1.6 + lowerPath.length / 28);
      scored.push({ file, score });
    }
    scored.sort((a, b) => b.score - a.score || a.file.path.length - b.file.path.length);
    res.json({ query, cwd, items: scored.slice(0, limit).map((entry) => entry.file), scanned: files.length });
  });

  app.get('/api/media', (req, res) => {
    const p = typeof req.query.path === 'string' ? req.query.path : '';
    if (!p) throw new HttpError(400, 'Не указан путь.');
    const abs = path.resolve(p);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new HttpError(404, 'Файл не найден.');
    res.setHeader('Content-Type', mimeForExtension(abs));
    res.setHeader('Cache-Control', 'private, max-age=30');
    res.sendFile(abs, { dotfiles: 'allow' });
  });

  app.post('/api/stt/transcribe', express.raw({ type: () => true, limit: '30mb' }), asyncRoute(async (req, res) => {
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buffer.length) throw new HttpError(400, 'Пустая аудиозапись.');
    const mime = String(req.headers['content-type'] || 'audio/webm').split(';')[0].toLowerCase();
    const ext = mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : mime.includes('mpeg') ? 'mp3' : 'webm';
    const config = loadConfig();
    const stt = resolveStt(config, getActiveProfile(config));
    if (!stt) throw new HttpError(400, 'Распознавание речи отключено. Включите встроенный Whisper или укажите удалённый STT в настройках «Медиа и голос».');
    const dir = ensureDir(path.join(uploadsDir(), 'voice'));
    const file = path.join(dir, `${uid('voice_')}.${ext}`);
    fs.writeFileSync(file, buffer);
    try {
      const text = await transcribeAudio(file, stt, undefined, config);
      res.json({ ok: true, text, engine: stt.engine || 'remote', model: stt.model });
    } finally {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
  }));

  app.post('/api/upload', express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }), (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' && req.query.cwd ? req.query.cwd : process.cwd());
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? slugify(req.query.sessionId).slice(0, 48) : 'shared';
    const rawName = typeof req.query.name === 'string' ? req.query.name : typeof req.headers['x-filename'] === 'string' ? decodeURIComponent(req.headers['x-filename']) : 'file.bin';
    const safeName = path.basename(rawName).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 140) || 'file.bin';
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buffer.length) throw new HttpError(400, 'Пустой файл.');
    if (buffer.length > MAX_UPLOAD_BYTES) throw new HttpError(413, 'Файл слишком большой (максимум 256 МБ).');
    const dir = ensureDir(path.join(uploadsDir(), 'sessions', sessionId));
    const target = path.join(dir, `${uid('u_').slice(0, 12)}-${safeName}`);
    fs.writeFileSync(target, buffer);
    const headerMime = typeof req.headers['content-type'] === 'string' && req.headers['content-type'] !== 'application/octet-stream' ? req.headers['content-type'].split(';')[0] : '';
    const mimeType = headerMime || mimeForExtension(safeName);
    const attachment: Attachment = {
      id: uid('att_'),
      name: safeName,
      path: target,
      kind: kindForMime(mimeType, safeName),
      mimeType,
      size: buffer.length,
    };
    void cwd;
    res.status(201).json({ attachment });
  });

  app.get('/api/media/info', asyncRoute(async (req, res) => {
    const p = typeof req.query.path === 'string' ? req.query.path : '';
    if (!p) throw new HttpError(400, 'Не указан путь.');
    const abs = path.resolve(p);
    const info = await probeMedia(abs, runtime.config);
    res.json({ info });
  }));

  // -------------------------------------------------------------------------
  // Git
  // -------------------------------------------------------------------------
  app.get('/api/git/status', (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' ? req.query.cwd : process.cwd());
    res.json(getGitStatus(cwd));
  });

  app.get('/api/git/diff', (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' ? req.query.cwd : process.cwd());
    const file = typeof req.query.file === 'string' && req.query.file ? req.query.file : undefined;
    const staged = req.query.staged === '1' || req.query.staged === 'true';
    res.json({ diff: getGitDiff(cwd, { file, staged }), file: file ?? null, staged });
  });

  app.get('/api/git/log', (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' ? req.query.cwd : process.cwd());
    const limit = Number(req.query.limit) || 12;
    res.json({ commits: getGitLog(cwd, limit) });
  });

  app.post('/api/git/commit', (req, res) => {
    const body = (req.body ?? {}) as { cwd?: string; message?: string };
    const cwd = assertDirectory(body.cwd || process.cwd());
    const message = String(body.message ?? '').slice(0, 5000);
    const result = gitCommit(cwd, message);
    res.json({ ...result, status: getGitStatus(cwd) });
  });

  app.post('/api/git/init', (req, res) => {
    const cwd = assertDirectory((req.body as { cwd?: string } | undefined)?.cwd || process.cwd());
    const result = gitInit(cwd);
    res.json({ ...result, status: getGitStatus(cwd) });
  });

  // -------------------------------------------------------------------------
  // User terminal panel
  // -------------------------------------------------------------------------
  app.get('/api/pty/shells', (_req, res) => {
    res.json({ shells: runtime.pty.listShells(), platform: process.platform });
  });

  app.get('/api/pty', (_req, res) => {
    res.json({ sessions: runtime.pty.list() });
  });

  app.post('/api/pty', (req, res) => {
    const body = (req.body ?? {}) as { cwd?: string; shellId?: string; cols?: number; rows?: number };
    const cwd = assertDirectory(body.cwd || process.cwd());
    try {
      const session = runtime.pty.create({ cwd, shellId: body.shellId, cols: body.cols, rows: body.rows });
      res.status(201).json({ session });
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
  });

  app.delete('/api/pty/:id', (req, res) => {
    const id = String(req.params.id);
    const existed = runtime.pty.kill(id);
    res.json({ ok: existed });
  });

  app.post('/api/terminal/run', asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as { cwd?: string; command?: string; timeoutMs?: number };
    const cwd = assertDirectory(body.cwd || process.cwd());
    const command = String(body.command ?? '').trim();
    if (!command) throw new HttpError(400, 'Пустая команда.');
    if (command.length > 8000) throw new HttpError(400, 'Слишком длинная команда.');
    const timeout = Math.min(300_000, Math.max(1000, Math.trunc(Number(body.timeoutMs) || 120_000)));
    const result = await runShellCommand(command, { cwd, timeoutMs: timeout, maxOutput: 120_000 });
    res.json({ ...result, command, cwd });
  }));

  // -------------------------------------------------------------------------
  // Marketplace: official MCP Registry, open skill repositories, Claude plugin catalogs
  // -------------------------------------------------------------------------
  const marketplaceValue = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
  app.get('/api/marketplace/mcp', asyncRoute(async (req, res) => {
    try {
      const page = await runtime.marketplace.browseMcp({
        q: marketplaceValue(req.query.q),
        cursor: marketplaceValue(req.query.cursor),
        limit: Number(req.query.limit) || undefined,
        category: marketplaceValue(req.query.category),
        installedOnly: req.query.installed === '1' || req.query.installed === 'true',
        all: req.query.all === '1' || req.query.all === 'true',
      });
      res.json(page);
    } catch (error) {
      throw new HttpError(502, errorMessage(error));
    }
  }));

  app.get('/api/marketplace/skills', asyncRoute(async (req, res) => {
    try {
      const page = await runtime.marketplace.browseSkills({
        q: marketplaceValue(req.query.q),
        category: marketplaceValue(req.query.category),
        installedOnly: req.query.installed === '1' || req.query.installed === 'true',
      });
      res.json(page);
    } catch (error) {
      throw new HttpError(502, errorMessage(error));
    }
  }));

  app.get('/api/marketplace/plugins', asyncRoute(async (req, res) => {
    try {
      const page = await runtime.marketplace.browsePlugins({
        q: marketplaceValue(req.query.q),
        category: marketplaceValue(req.query.category),
        page: Number(req.query.page) || undefined,
        limit: Number(req.query.limit) || undefined,
        installedOnly: req.query.installed === '1' || req.query.installed === 'true',
      });
      res.json(page);
    } catch (error) {
      throw new HttpError(502, errorMessage(error));
    }
  }));

  app.get('/api/marketplace/installed', asyncRoute(async (_req, res) => {
    res.json({ installed: await runtime.marketplace.listInstalled() });
  }));

  app.post('/api/marketplace/install', asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as { itemId?: string; methodId?: string; values?: { env?: unknown; headers?: unknown } };
    const itemId = String(body.itemId ?? '').trim();
    if (!itemId) throw new HttpError(400, 'Не указан элемент маркетплейса.');
    const cleanMap = (value: unknown): Record<string, string> | undefined => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, val]) => [key, String(val ?? '')]))
      : undefined;
    try {
      const result = await runtime.marketplace.install(itemId, {
        methodId: typeof body.methodId === 'string' ? body.methodId : undefined,
        values: { env: cleanMap(body.values?.env), headers: cleanMap(body.values?.headers) },
      });
      runtime.reloadConfig();
      res.status(201).json(result);
    } catch (error) {
      throw new HttpError(422, errorMessage(error));
    }
  }));

  app.post('/api/marketplace/uninstall', asyncRoute(async (req, res) => {
    const itemId = String((req.body as { itemId?: string } | undefined)?.itemId ?? '').trim();
    if (!itemId) throw new HttpError(400, 'Не указан элемент маркетплейса.');
    try {
      const result = await runtime.marketplace.uninstall(itemId);
      runtime.reloadConfig();
      res.json(result);
    } catch (error) {
      throw new HttpError(422, errorMessage(error));
    }
  }));

  app.post('/api/marketplace/refresh', (req, res) => {
    const kindRaw = (req.body as { kind?: string } | undefined)?.kind;
    const kind = kindRaw === 'mcp' || kindRaw === 'skill' || kindRaw === 'plugin' || kindRaw === 'all' ? kindRaw : 'all';
    runtime.marketplace.clearCache(kind);
    res.json({ ok: true, kind });
  });

  // -------------------------------------------------------------------------
  // Plugins and MCP inspection
  // -------------------------------------------------------------------------
  app.get('/api/plugins', (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' && req.query.cwd ? req.query.cwd : process.cwd());
    const config = runtime.reloadConfig();
    const ctx = loadContext(cwd, config);
    const examplesDir = path.join(runtime.appRoot, 'examples', 'plugins');
    let examples: Array<{ id: string; name: string; description: string }> = [];
    try {
      examples = fs.readdirSync(examplesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => {
          const manifest = readJsonFile<{ id?: string; name?: string; description?: string }>(path.join(examplesDir, e.name, 'plugin.json'), {});
          return { id: e.name, name: manifest.name || e.name, description: manifest.description || '' };
        });
    } catch {
      examples = [];
    }
    res.json({
      plugins: ctx.plugins,
      mcpServers: ctx.mcpServers,
      homeDir: getHomeDir(),
      globalPluginsDir: path.join(getHomeDir(), 'plugins'),
      projectPluginsDir: path.join(cwd, '.codeskal', 'plugins'),
      examples,
    });
  });

  app.post('/api/plugins/:id/toggle', (req, res) => {
    const id = slugify(req.params.id);
    const enabled = (req.body as { enabled?: boolean } | undefined)?.enabled !== false;
    const config = loadConfig();
    config.plugins.enabled[id] = enabled;
    saveConfig(config);
    runtime.reloadConfig();
    const cwd = assertDirectory(typeof req.body?.cwd === 'string' && req.body.cwd ? req.body.cwd : process.cwd());
    res.json({ ok: true, plugins: loadContext(cwd, runtime.config).plugins });
  });

  app.post('/api/plugins/install', (req, res) => {
    const source = String((req.body as { path?: string } | undefined)?.path ?? '').trim();
    if (!source) throw new HttpError(400, 'Укажите путь к папке плагина.');
    const src = assertDirectory(source, 'Папка плагина');
    const manifestPath = path.join(src, 'plugin.json');
    if (!fs.existsSync(manifestPath)) throw new HttpError(400, 'В папке плагина нет plugin.json.');
    const manifest = readJsonFile<Record<string, unknown>>(manifestPath, {});
    if (!manifest.name) throw new HttpError(400, 'В plugin.json должно быть поле name.');
    const id = slugify(String(manifest.id ?? manifest.name));
    const dest = path.join(getHomeDir(), 'plugins', id);
    if (fs.existsSync(dest)) throw new HttpError(409, `Плагин «${id}» уже установлен. Удалите его или обновите папку вручную.`);
    fs.cpSync(src, dest, { recursive: true });
    const config = loadConfig();
    config.plugins.enabled[id] = true;
    saveConfig(config);
    runtime.reloadConfig();
    res.status(201).json({ ok: true, id });
  });

  app.post('/api/plugins/install-example', (req, res) => {
    const exampleId = slugify(String((req.body as { id?: string } | undefined)?.id ?? ''));
    const src = path.join(runtime.appRoot, 'examples', 'plugins', exampleId);
    if (!exampleId || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) throw new HttpError(404, 'Пример плагина не найден.');
    const manifest = readJsonFile<Record<string, unknown>>(path.join(src, 'plugin.json'), {});
    const id = slugify(String(manifest.id ?? manifest.name ?? exampleId));
    const dest = path.join(getHomeDir(), 'plugins', id);
    if (fs.existsSync(dest)) {
      // Reinstalling an example refreshes it with the shipped version.
      fs.rmSync(dest, { recursive: true, force: true });
    }
    fs.cpSync(src, dest, { recursive: true });
    const config = loadConfig();
    config.plugins.enabled[id] = true;
    saveConfig(config);
    runtime.reloadConfig();
    res.status(201).json({ ok: true, id });
  });

  app.delete('/api/plugins/:id', (req, res) => {
    const id = slugify(req.params.id);
    const dest = path.join(getHomeDir(), 'plugins', id);
    if (!fs.existsSync(dest)) throw new HttpError(404, 'Установленный плагин не найден в глобальной папке плагинов.');
    fs.rmSync(dest, { recursive: true, force: true });
    const config = loadConfig();
    delete config.plugins.enabled[id];
    saveConfig(config);
    runtime.reloadConfig();
    res.json({ ok: true });
  });

  app.post('/api/mcp/oauth/start', asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as { id?: string; redirectUri?: string };
    const id = String(body.id ?? '').trim();
    if (!id) throw new HttpError(400, 'Укажите id MCP-сервера.');
    const config = runtime.reloadConfig();
    if (!config.mcpServers[id]) throw new HttpError(404, `MCP-сервер «${id}» не найден в конфигурации. Сначала сохраните настройки.`);
    const fallback = 'http://127.0.0.1:4317/api/mcp/oauth/callback';
    const result = await beginMcpOAuth(id, body.redirectUri || fallback);
    res.json(result);
  }));

  app.get('/api/mcp/oauth/callback', async (req, res) => {
    const page = (title: string, message: string, ok: boolean) => `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c0d0e;color:#f2f0e9;font:15px/1.6 Manrope,system-ui,sans-serif}main{max-width:420px;padding:32px;text-align:center}h1{font-size:1.35rem;margin:0 0 8px;color:${ok ? '#d1eb78' : '#ff8b7d'}}p{color:#b3b3ac;margin:0 0 18px}</style></head><body><main><h1>${title}</h1><p>${message}</p><p style="font-size:12px;color:#868882">CodesSkal · OAuth для MCP</p></main><script>try{if(window.opener)window.opener.postMessage({type:'codeskal-oauth',ok:${ok}}, '*');}catch(e){}setTimeout(function(){window.close();},${ok ? 500 : 2500});</script></body></html>`;
    try {
      if (req.query.error) throw new Error(String(req.query.error_description || req.query.error));
      const result = await completeMcpOAuth(String(req.query.code ?? ''), String(req.query.state ?? ''));
      runtime.reloadConfig();
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(page('Готово — доступ получен', `OAuth-токен для MCP-сервера «${result.serverId}» сохранён. Это окно можно закрыть.`, true));
    } catch (error) {
      res.status(400).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(page('Не удалось завершить OAuth', errorMessage(error), false));
    }
  });

  app.post('/api/mcp/inspect', asyncRoute(async (req, res) => {
    const cwd = assertDirectory(typeof (req.body as { cwd?: string } | undefined)?.cwd === 'string' ? (req.body as { cwd: string }).cwd : process.cwd());
    const ctx = loadContext(cwd, runtime.config);
    const servers = ctx.mcpServers;
    const results = await runtime.mcp.inspect(servers);
    res.json({ results, servers: Object.keys(servers) });
  }));

  // -------------------------------------------------------------------------
  // SkalDeep (real-time computer use)
  // -------------------------------------------------------------------------
  app.get('/api/skaldeep/state', (_req, res) => {
    res.json({ state: runtime.skaldeep.snapshot(), config: { computer: runtime.config.computer, model: getActiveProfile(runtime.config).visionModel || getActiveProfile(runtime.config).model, profile: getActiveProfile(runtime.config).name } });
  });

  app.get('/api/skaldeep/events', (req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const send = (event: unknown) => {
      if (res.writableEnded) return;
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        // ignore
      }
    };
    const unsubscribe = runtime.skaldeep.subscribeEvents(send);
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        try {
          res.write(': keep-alive\n\n');
        } catch {
          // ignore
        }
      }
    }, 15_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.post('/api/skaldeep/start', asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as { goal?: string; voice?: boolean; continuous?: boolean };
    const goal = String(body.goal ?? '').trim();
    if (!goal) throw new HttpError(400, 'Опишите цель для SkalDeep.');
    const state = await runtime.skaldeep.start(goal, { voice: body.voice !== false, continuous: typeof body.continuous === 'boolean' ? body.continuous : undefined });
    res.status(201).json({ state });
  }));

  app.post('/api/skaldeep/continuous', (req, res) => {
    const enabled = (req.body as { enabled?: boolean } | undefined)?.enabled === true;
    const config = loadConfig();
    config.computer.continuous = enabled;
    saveConfig(config);
    runtime.config = loadConfig();
    runtime.skaldeep.setContinuous(enabled);
    res.json({ ok: true, enabled, state: runtime.skaldeep.snapshot() });
  });

  app.post('/api/skaldeep/steer', (req, res) => {
    const text = String((req.body as { text?: string } | undefined)?.text ?? '').trim();
    if (!text) throw new HttpError(400, 'Пустое указание.');
    const handled = runtime.skaldeep.steer(text);
    res.json({ ok: handled, state: runtime.skaldeep.snapshot() });
  });

  // Human approval for consequential SkalDeep actions (send / pay / delete / explicit model risk).
  app.post('/api/skaldeep/approve', (req, res) => {
    const body = (req.body ?? {}) as { approved?: boolean; remember?: boolean };
    const handled = runtime.skaldeep.resolveApproval(body.approved !== false, body.remember === true);
    res.json({ ok: handled, state: runtime.skaldeep.snapshot() });
  });

  app.post('/api/skaldeep/mode', (req, res) => {
    const mode = String((req.body as { mode?: string } | undefined)?.mode ?? '');
    if (!['act', 'dry-run', 'guide'].includes(mode)) throw new HttpError(400, 'Неизвестный режим SkalDeep.');
    const config = loadConfig();
    config.computer.mode = mode as AppConfig['computer']['mode'];
    saveConfig(config);
    runtime.config = loadConfig();
    runtime.skaldeep.setMode(config.computer.mode);
    res.json({ ok: true, mode: config.computer.mode, state: runtime.skaldeep.snapshot() });
  });

  app.post('/api/skaldeep/pause', (_req, res) => {
    runtime.skaldeep.pause();
    res.json({ state: runtime.skaldeep.snapshot() });
  });
  app.post('/api/skaldeep/resume', (_req, res) => {
    runtime.skaldeep.resume();
    res.json({ state: runtime.skaldeep.snapshot() });
  });
  app.post('/api/skaldeep/stop', (_req, res) => {
    runtime.skaldeep.stop();
    res.json({ state: runtime.skaldeep.snapshot() });
  });
  // Called by the desktop overlay's voice layer while TTS is actually playing. Held only for
  // the active run; the engine auto-expires the hold after 45 s if the renderer crashes.
  app.post('/api/skaldeep/audio-hold', (req, res) => {
    const speaking = (req.body as { speaking?: boolean } | undefined)?.speaking === true;
    runtime.skaldeep.setInputPaused(speaking);
    res.json({ ok: true, inputPaused: runtime.skaldeep.snapshot().inputPaused === true });
  });
  app.post('/api/skaldeep/reset', asyncRoute(async (_req, res) => {
    await runtime.skaldeep.reset();
    res.json({ state: runtime.skaldeep.snapshot() });
  }));
  // Read-only diagnostics: recent audit events of the current run (no screenshots or secrets).
  app.get('/api/skaldeep/audit', (req, res) => {
    const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100));
    res.json({ runId: runtime.skaldeep.snapshot().id, entries: runtime.skaldeep.recentAudit(limit) });
  });

  // -------------------------------------------------------------------------
  // Doctor
  // -------------------------------------------------------------------------
  app.get('/api/doctor', asyncRoute(async (req, res) => {
    const cwd = assertDirectory(typeof req.query.cwd === 'string' && req.query.cwd ? req.query.cwd : process.cwd());
    const config = runtime.reloadConfig();
    const ctx = loadContext(cwd, config);
    const [media, computer, mcpResults] = await Promise.all([
      checkMediaTools(config),
      probeComputer(config),
      runtime.mcp.inspect(Object.fromEntries(Object.entries(ctx.mcpServers).filter(([, s]) => s.enabled !== false))).catch((error) => [{ id: '*', ok: false, error: errorMessage(error) }]),
    ]);
    const git = getGitStatus(cwd);
    const profile = getActiveProfile(config);
    res.json({
      version: APP_VERSION,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      home: getHomeDir(),
      cwd,
      provider: { id: profile.id, name: profile.name, model: profile.model, ...providerReadiness(profile) },
      media,
      computer,
      git: { isRepo: git.isRepo, branch: git.branch, root: git.root },
      mcp: mcpResults,
      plugins: ctx.plugins.map((p) => ({ id: p.id, enabled: p.enabled, error: p.error })),
    stt: {
      configured: (config.media.stt.engine || 'auto') !== 'remote' || Boolean(config.media.stt.baseUrl && config.media.stt.model),
      engine: config.media.stt.engine || 'auto',
      localModel: config.media.stt.localModel,
      remoteConfigured: Boolean(config.media.stt.baseUrl && config.media.stt.model),
    },
      hooks: ctx.hookErrors ?? [],
    });
  }));

  // -------------------------------------------------------------------------
  // Static web app
  // -------------------------------------------------------------------------
  if (options.serveWeb !== false) {
    const webDir = path.join(runtime.appRoot, 'dist', 'web');
    const indexFile = path.join(webDir, 'index.html');
    if (fs.existsSync(webDir)) {
      app.use(express.static(webDir, {
        index: false,
        setHeaders(res, filePath) {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
          else res.setHeader('Cache-Control', 'public, max-age=86400');
        },
      }));
    }
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
      if (fs.existsSync(indexFile)) {
        res.setHeader('Cache-Control', 'no-cache');
        return res.sendFile(indexFile);
      }
      next();
    });
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API-маршрут не найден.' });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const status = error instanceof HttpError ? error.status : (error as { status?: number; type?: string }).type === 'entity.too.large' ? 413 : 500;
    const message =
      (error as { type?: string }).type === 'entity.too.large'
        ? 'Слишком большой запрос (лимит 256 МБ для файлов и 12 МБ для JSON).'
        : errorMessage(error);
    if (status >= 500) console.error('[CodesSkal API]', error);
    res.status(status).json({ error: message });
  });

  return { app, runtime };
}

export { createRuntime };
export type { AppRuntime };
