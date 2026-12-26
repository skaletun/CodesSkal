import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig, ProviderProfile } from './types.js';
import { deepMerge, ensureDir, readJsonFile, writeFileAtomic } from './util.js';

export function getHomeDir(): string {
  const dir = process.env.CODESKAL_HOME?.trim() || path.join(os.homedir(), '.codeskal');
  return path.resolve(dir);
}

/**
 * Home directory of the person using CodesSkal. In production this is os.homedir();
 * when CODESKAL_HOME is overridden (tests, portable profiles) it is the parent of that
 * directory unless CODESKAL_USER_HOME is set explicitly. This keeps external skill and
 * DSH discovery isolated in tests while still finding ~/.agents/skills, ~/.claude/skills,
 * ~/.codex/skills and ~/.dsh in normal installs.
 */
export function getUserHomeDir(): string {
  const explicit = process.env.CODESKAL_USER_HOME?.trim();
  if (explicit) return path.resolve(explicit);
  const override = process.env.CODESKAL_HOME?.trim();
  if (override) return path.dirname(path.resolve(override));
  return os.homedir();
}

export function ensureHome(): string {
  const home = getHomeDir();
  ensureDir(home);
  ensureDir(path.join(home, 'artifacts'));
  ensureDir(path.join(home, 'uploads'));
  ensureDir(path.join(home, 'plugins'));
  ensureDir(path.join(home, 'skills'));
  ensureDir(path.join(home, 'commands'));
  ensureDir(path.join(home, 'modes'));
  return home;
}

export function configPath(): string {
  return path.join(getHomeDir(), 'config.json');
}

export function dbPath(): string {
  return path.join(getHomeDir(), 'codeskal.db');
}

export function artifactsDir(): string {
  return ensureDir(path.join(getHomeDir(), 'artifacts'));
}

export function uploadsDir(): string {
  return ensureDir(path.join(getHomeDir(), 'uploads'));
}

function profile(input: Partial<ProviderProfile> & Pick<ProviderProfile, 'id' | 'name' | 'kind'>): ProviderProfile {
  return {
    baseUrl: '',
    apiKey: '',
    model: '',
    models: [],
    reasoningEffort: '',
    ...input,
  };
}

export function defaultConfig(): AppConfig {
  return {
    version: 1,
    provider: 'deepseek',
    profiles: {
      deepseek: profile({
        id: 'deepseek',
        name: 'DeepSeek',
        kind: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com',
        envKey: 'DEEPSEEK_API_KEY',
        model: 'deepseek-chat',
        models: ['deepseek-chat', 'deepseek-reasoner'],
        builtin: true,
        notes: 'Нативный API DeepSeek. Для reasoning-режима выберите deepseek-reasoner.',
      }),
      openai: profile({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        envKey: 'OPENAI_API_KEY',
        model: 'gpt-5',
        models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4o'],
        builtin: true,
        notes: 'Для изображений и аудио укажите vision/audio-модель в карточке провайдера.',
      }),
      anthropic: profile({
        id: 'anthropic',
        name: 'Anthropic',
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        envKey: 'ANTHROPIC_API_KEY',
        model: 'claude-sonnet-4-5',
        models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5'],
        builtin: true,
        notes: 'Messages API с нативным tool use, изображениями и extended thinking.',
      }),
      openrouter: profile({
        id: 'openrouter',
        name: 'OpenRouter',
        kind: 'openai-compatible',
        baseUrl: 'https://openrouter.ai/api/v1',
        envKey: 'OPENROUTER_API_KEY',
        model: 'anthropic/claude-sonnet-4.5',
        models: [
          'anthropic/claude-sonnet-4.5',
          'openai/gpt-5',
          'google/gemini-2.5-pro',
          'deepseek/deepseek-chat-v3.1',
        ],
        builtin: true,
        notes: 'Единый шлюз к сотням моделей. Укажите vision/audio-модель для работы с медиа.',
      }),
      ollama: profile({
        id: 'ollama',
        name: 'Ollama',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: 'ollama',
        envKey: 'OLLAMA_API_KEY',
        model: 'qwen2.5-coder:7b',
        models: ['qwen2.5-coder:7b', 'qwen3:8b', 'llama3.1:8b', 'gemma3:12b'],
        builtin: true,
        noKeyRequired: true,
        notes: 'Локальный сервер Ollama. Ключ не требуется; модель должна поддерживать tools.',
      }),
    },
    agent: {
      defaultMode: 'agent',
      maxSteps: 24,
      maxTokens: 4096,
      temperature: null,
      customInstructions: '',
      autoCompact: true,
      compactThreshold: 0.72,
      contextBudgetTokens: 64000,
    },
    media: {
      ffmpegPath: '',
      ffprobePath: '',
      videoFrames: 6,
    stt: {
      engine: 'auto',
      baseUrl: '',
      apiKey: '',
      model: 'whisper-1',
      language: '',
      localModel: 'onnx-community/whisper-tiny',
    },
    },
    computer: {
      mouseSpeed: 'normal',
      stepDelayMs: 180,
      mode: 'act',
    },
    mcpServers: {},
    plugins: { enabled: {} },
    updates: { channel: 'global', autoCheck: true },
    notifications: { enabled: true, sound: true, onlyWhenUnfocused: true, onComplete: true, onApproval: true, onError: true, volume: 0.65 },
    ui: { locale: 'ru' },
  };
}

function applyEnvToProfiles(config: AppConfig): AppConfig {
  const profiles = { ...config.profiles };
  for (const [id, raw] of Object.entries(profiles)) {
    const p = { ...raw };
    if (!p.apiKey && p.envKey && process.env[p.envKey]) p.apiKey = process.env[p.envKey]!;
    if (id === 'deepseek' && process.env.DEEPSEEK_BASE_URL) p.baseUrl = process.env.DEEPSEEK_BASE_URL;
    if (id === 'openai' && process.env.OPENAI_BASE_URL) p.baseUrl = process.env.OPENAI_BASE_URL;
    if (id === 'anthropic' && process.env.ANTHROPIC_BASE_URL) p.baseUrl = process.env.ANTHROPIC_BASE_URL;
    if (id === 'openrouter' && process.env.OPENROUTER_BASE_URL) p.baseUrl = process.env.OPENROUTER_BASE_URL;
    if (id === 'ollama' && process.env.OLLAMA_BASE_URL) p.baseUrl = process.env.OLLAMA_BASE_URL;
    // CODESKAL_API_KEY / CODESKAL_BASE_URL act as a generic fallback for custom endpoints.
    if (!p.apiKey && process.env.CODESKAL_API_KEY && !p.envKey) p.apiKey = process.env.CODESKAL_API_KEY;
    profiles[id] = p;
  }
  return { ...config, profiles };
}

function mergeComputerConfig(defaults: AppConfig['computer'], config?: Partial<AppConfig['computer']>): AppConfig['computer'] {
  // Older config files also have settings for the removed autonomous desktop mode.
  return {
    mouseSpeed: config?.mouseSpeed ?? defaults.mouseSpeed,
    stepDelayMs: config?.stepDelayMs ?? defaults.stepDelayMs,
    mode: config?.mode ?? defaults.mode,
  };
}

export function loadConfig(): AppConfig {
  ensureHome();
  const defaults = defaultConfig();
  let stored: Partial<AppConfig> = {};
  try {
    stored = JSON.parse(fs.readFileSync(configPath(), 'utf8')) as Partial<AppConfig>;
  } catch {
    stored = {};
  }
  // Profiles are merged individually so new built-in providers appear after upgrades while user edits survive.
  const mergedProfiles: Record<string, ProviderProfile> = { ...defaults.profiles };
  for (const [id, p] of Object.entries(stored.profiles ?? {})) {
    mergedProfiles[id] = { ...(defaults.profiles[id] ?? {}), ...p, id };
  }
  const merged = deepMerge(defaults, { ...stored, profiles: mergedProfiles, computer: mergeComputerConfig(defaults.computer, stored.computer) });
  merged.version = 1;
  if (!merged.profiles[merged.provider]) merged.provider = 'deepseek';
  return applyEnvToProfiles(merged);
}

/** Persist only user-owned data and keep env-derived values if they differ? We store what was passed. */
export function saveConfig(config: AppConfig): AppConfig {
  ensureHome();
  const defaults = defaultConfig();
  const clean = deepMerge(defaults, { ...config, computer: mergeComputerConfig(defaults.computer, config.computer) });
  clean.version = 1;
  if (!clean.profiles[clean.provider]) clean.provider = 'deepseek';
  writeFileAtomic(configPath(), `${JSON.stringify(clean, null, 2)}\n`);
  return applyEnvToProfiles(clean);
}

/** Raw config without env overlay — what is actually stored on disk. */
export function loadStoredConfig(): AppConfig {
  const defaults = defaultConfig();
  const stored = readJsonFile<Partial<AppConfig>>(configPath(), {});
  const mergedProfiles: Record<string, ProviderProfile> = { ...defaults.profiles };
  for (const [id, p] of Object.entries(stored.profiles ?? {})) {
    mergedProfiles[id] = { ...(defaults.profiles[id] ?? {}), ...p, id };
  }
  return deepMerge(defaults, { ...stored, profiles: mergedProfiles, computer: mergeComputerConfig(defaults.computer, stored.computer) });
}

export function getActiveProfile(config: AppConfig, id?: string): ProviderProfile {
  const pid = id || config.provider;
  const base = config.profiles[pid] ?? config.profiles[config.provider] ?? config.profiles.deepseek;
  if (!base) throw new Error('Не настроен ни один LLM-провайдер.');
  return applyEnvToProfiles({ ...config, profiles: { [base.id]: base } }).profiles[base.id]!;
}

export function providerReadiness(p: ProviderProfile): { ready: boolean; reason?: string } {
  if (!p.baseUrl) return { ready: false, reason: 'Не указан Base URL.' };
  if (!p.model) return { ready: false, reason: 'Не указана модель.' };
  if (!p.apiKey && !p.noKeyRequired && p.id !== 'ollama' && !p.baseUrl.includes('127.0.0.1') && !p.baseUrl.includes('localhost')) {
    return { ready: false, reason: 'Не указан API-ключ.' };
  }
  return { ready: true };
}

export function redactKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '••••';
  return `${key.slice(0, 3)}…${key.slice(-4)}`;
}
