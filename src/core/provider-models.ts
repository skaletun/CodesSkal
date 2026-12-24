import type { ProviderKind } from './types.js';

export type ModelCapabilitySource = 'metadata' | 'ollama' | 'heuristics';

export interface DiscoveredModel {
  id: string;
  name?: string;
  ownedBy?: string;
  contextLength?: number;
  created?: number;
  capabilities: {
    chat: boolean;
    vision: boolean;
    audio: boolean;
    tools: boolean;
    reasoning: boolean;
  };
  capabilitySource: ModelCapabilitySource;
}

export interface DiscoverProviderModelsInput {
  kind?: ProviderKind | string;
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
  providerName?: string;
  currentModel?: string;
  currentVisionModel?: string;
  currentAudioModel?: string;
}

export interface DiscoverProviderModelsResult {
  source: 'openai-compatible' | 'anthropic' | 'ollama-native';
  endpoint: string;
  ids: string[];
  textModels: string[];
  visionModels: string[];
  audioModels: string[];
  reasoningModels: string[];
  models: DiscoveredModel[];
  recommended: {
    model: string;
    visionModel?: string;
    audioModel?: string;
  };
  warnings: string[];
}

interface RawModel {
  id: string;
  name?: string;
  ownedBy?: string;
  contextLength?: number;
  created?: number;
  inputModalities: string[];
  modalitiesKnown: boolean;
  supportedParameters: string[];
  supportedKnown: boolean;
  capabilities?: string[];
  explicitVision?: boolean;
  explicitAudio?: boolean;
  explicitTools?: boolean;
  index: number;
}

interface JsonAttempt {
  ok: boolean;
  status?: number;
  data?: unknown;
  text?: string;
  error?: string;
}

const REQUEST_TIMEOUT_MS = 12_000;
const MAX_MODELS = 2000;

/** Models that are definitely not chat/completions targets (embeddings, images, speech, rerankers, …). */
const NON_CHAT_MODEL = /(?:embed(?:ding)?|rerank|moderation|whisper|transcrib|speech|(?:^|[-_/])tts(?:[-_/]|$)|dall-?e|gpt-image|image[-_]?gen|imagen|stable[-_]?diffusion|sdxl|(?:^|[-_/])flux(?:[-_/.:]|$)|midjourney|ideogram|recraft|text[-_]to[-_]video|video[-_]?gen|(?:^|[-_/])veo(?:[-_/.\d]|$)|cogvideo|(?:^|[-_/])sora(?:[-_/.\d]|$)|musicgen|audio[-_]?gen|(?:^|[-_/])bark(?:[-_/.:]|$)|xtts|sentiment|classifier|guard(?:[-_/.:]|$)|reward|(?:^|[-_/])ocr(?:[-_/.:]|$)|(?:^|[-_/])clip(?:[-_/.:]|$)|nomic-embed|all-minilm|(?:^|[-_/])bge-|(?:^|[-_/])e5-|(?:^|[-_/])gte-|jina-embed|voyage-|cohere-embed|arctic-embed|granite-embedding|paraphrase|distilbert|realtime|text-davinci|text-babbage|text-curie|text-ada|codestral-embed)/i;

const AUDIO_MODEL = /(?:[-_/]audio(?:[-_/]|$)|audio[-_]preview|[-_/]omni(?:[-_/.:]|$)|qwen[^. ]*-omni|voxtral|phi-4[-_]multimodal|gpt-4o[-_]?(?:mini[-_]?)?audio|speech[-_]?audio)/i;
const VISION_MODEL = /(?:[-_/]vl(?:\d|[-_/.:]|$)|[-_/]vision(?:[-_/.:]|$)|[-_/]multimodal(?:[-_/.:]|$)|vision[-_/]|llava|bakllava|moondream|minicpm[-_/]?v|internvl|pixtral|mllama|llama[-_ ]?3\.2.*vision|llama[-_ ]?4|gemma[-_ ]?3(?!.*(?:1b|270m))|gpt-4o(?!.*(?:transcribe|tts))|gpt-4\.1|gpt-4\.5|gpt-4[-_]turbo|gpt-4[-_]vision|gpt-5|(?:^|[-_/])o[134](?:[-_/.:]|$)|claude[-_ ]?(?:3|4|sonnet|opus|haiku)|gemini[-_ ]?(?:1\.5|2|3|pro|flash)|grok[-_ ]?(?:2.*vision|4)|qwen.*(?:vl|omni|2[-_]?audio)|glm[-_ ]?4(?:\.\d)?v|yi[-_ ]?vl|deepseek[-_ ]?vl|kimi[-_ ]?vl|minicpm[-_ ]?o|molmo|paligemma|idefics|phi[-_ ]?3\.5.*vision|phi[-_ ]?4.*multimodal|janus)/i;

const REASONING_MODEL = /(?:reason(?:er|ing)|[-_/]r1(?:[-_/.:]|$)|thinking|deepseek[-_/ ]?r1|(?:^|[-_/])qwq|(?:^|[-_/])o[134](?:[-_/.:]|$)|gpt-5|claude.*(?:opus|sonnet).*4|glm.*(?:4\.5|4\.6|z1)|qwen3(?!.*coder)|magistral|minimax[-_ ]?m2|kimi[-_ ]?k2.*thinking)/i;

const KNOWN_CHAT_SCORES: Array<[RegExp, number]> = [
  [/mock-coder-pro/i, 48],
  [/mock-coder/i, 34],
  [/claude.*(?:sonnet).*4(?:[.-]?5)?/i, 46],
  [/claude.*(?:opus).*4/i, 40],
  [/claude.*(?:haiku).*4/i, 30],
  [/claude.*3[.-]?7.*sonnet/i, 26],
  [/claude.*3(?:[.-]?5)?.*(?:sonnet|opus)/i, 22],
  [/gemini.*3.*pro/i, 46],
  [/gemini.*3.*flash/i, 37],
  [/gemini.*2\.5.*pro/i, 42],
  [/gemini.*2\.5.*flash/i, 34],
  [/gemini.*2\.0.*flash/i, 26],
  [/gpt[-_ ]?5(?:\.\d)?(?!.*(?:realtime|tts|transcribe))/i, 44],
  [/gpt[-_ ]?4\.1(?!.*(?:realtime|tts|transcribe))/i, 36],
  [/gpt[-_ ]?4o(?!.*(?:mini|audio|realtime|transcribe|tts|search))/i, 32],
  [/gpt[-_ ]?4o.*mini(?!.*audio)/i, 25],
  [/deepseek[-_/ ]?(?:chat|v3)(?:\.\d)?(?!.*reasoner)/i, 39],
  [/deepseek[-_/ ]?(?:reasoner|r1)/i, 30],
  [/deepseek[-_/ ]?v2(?:\.\d)?/i, 22],
  [/qwen3[-_/ ]?coder/i, 37],
  [/qwen2\.5[-_/ ]?coder/i, 31],
  [/qwen3(?!.*vl)/i, 27],
  [/qwen2\.5(?!.*(?:vl|coder|math))/i, 21],
  [/qwen[-_ ]?(?:max|plus)/i, 28],
  [/qwq/i, 23],
  [/kimi[-_ ]?k2/i, 30],
  [/glm[-_ ]?4(?:\.\d)?(?!v)/i, 27],
  [/grok[-_ ]?4/i, 28],
  [/grok[-_ ]?3/i, 22],
  [/llama.*4/i, 30],
  [/llama.*3\.3/i, 26],
  [/llama.*3\.1/i, 22],
  [/llama.*3/i, 18],
  [/mistral.*large/i, 25],
  [/mistral.*medium/i, 21],
  [/codestral/i, 24],
  [/mixtral/i, 18],
  [/phi[-_ ]?4/i, 21],
  [/gemma[-_ ]?3/i, 22],
  [/gemma[-_ ]?2/i, 15],
  [/mi(?:ni)?cpm/i, 15],
  [/command[-_ ]?r(?:plus)?/i, 23],
  [/o4[-_ ]?mini/i, 29],
  [/o3[-_ ]?(?:mini|pro)?/i, 30],
  [/o1[-_ ]?(?:mini|pro)?/i, 24],
  [/codex[-_ ]?mini/i, 24],
  [/gpt[-_ ]?4[-_ ]?turbo/i, 24],
  [/gpt[-_ ]?4(?!o|\.1|\.5|turbo|vision|-mini|-32k)/i, 18],
  [/gpt[-_ ]?3\.5/i, 12],
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim();
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => typeof item === 'string' ? item.toLowerCase() : typeof item === 'object' && item ? firstString((item as Record<string, unknown>).id, (item as Record<string, unknown>).name)?.toLowerCase() : undefined).filter((item): item is string => Boolean(item));
}

function baseUrlForError(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function parseOpenAiModel(raw: unknown, index: number): RawModel | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const id = firstString(obj.id, obj.name, obj.model, obj.model_name);
  if (!id) return undefined;
  const architecture = asRecord(obj.architecture);
  const modalities: string[] = [];
  const pushModalities = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string') modalities.push(item.toLowerCase());
    } else if (typeof value === 'string') {
      const input = value.split('->')[0] ?? value;
      for (const item of input.split(/[+,/]/)) modalities.push(item.trim().toLowerCase());
    }
  };
  pushModalities(architecture?.input_modalities);
  pushModalities(architecture?.modality);
  pushModalities(obj.input_modalities);
  pushModalities(obj.modalities);
  const capabilitiesObj = asRecord(obj.capabilities);
  const supported = stringList(obj.supported_parameters ?? obj.supportedParameters ?? capabilitiesObj?.parameters);
  const caps = stringList(obj.capabilities ?? obj.capability_list);
  const explicitVision = typeof obj.supports_vision === 'boolean' ? obj.supports_vision
    : typeof obj.vision === 'boolean' ? obj.vision
      : typeof capabilitiesObj?.vision === 'boolean' ? capabilitiesObj.vision : undefined;
  const explicitAudio = typeof obj.supports_audio === 'boolean' ? obj.supports_audio
    : typeof obj.audio === 'boolean' ? obj.audio
      : typeof capabilitiesObj?.audio === 'boolean' ? capabilitiesObj.audio : undefined;
  const explicitTools = typeof obj.supports_tools === 'boolean' ? obj.supports_tools
    : typeof obj.supports_function_calling === 'boolean' ? obj.supports_function_calling
      : typeof capabilitiesObj?.tools === 'boolean' ? capabilitiesObj.tools : undefined;
  const topProvider = asRecord(obj.top_provider);
  return {
    id,
    name: firstString(obj.name, obj.display_name, obj.displayName),
    ownedBy: firstString(obj.owned_by, obj.ownedBy, obj.provider),
    contextLength: firstNumber(obj.context_length, obj.context_window, obj.contextLength, topProvider?.context_length),
    created: firstNumber(obj.created, obj.created_at),
    inputModalities: [...new Set(modalities.filter(Boolean))],
    modalitiesKnown: modalities.length > 0,
    supportedParameters: supported,
    supportedKnown: supported.length > 0,
    capabilities: caps.length ? caps : undefined,
    explicitVision,
    explicitAudio,
    explicitTools,
    index,
  };
}

function parseAnthropicModel(raw: unknown, index: number): RawModel | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const id = firstString(obj.id, obj.name, obj.model);
  if (!id) return undefined;
  return {
    id,
    name: firstString(obj.display_name, obj.displayName, obj.name),
    ownedBy: 'Anthropic',
    created: firstNumber(obj.created_at, obj.created),
    inputModalities: ['text', 'image'],
    modalitiesKnown: true,
    supportedParameters: ['tools'],
    supportedKnown: true,
    index,
  };
}

function parseModelList(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) return data;
  const obj = asRecord(data);
  if (!obj) return undefined;
  for (const key of ['data', 'models', 'items', 'result']) {
    if (Array.isArray(obj[key])) return obj[key] as unknown[];
  }
  return undefined;
}

async function requestJson(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<JsonAttempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    if (!response.ok) return { ok: false, status: response.status, text: text.slice(0, 500), error: `HTTP ${response.status}` };
    try {
      return { ok: true, status: response.status, data: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, status: response.status, text: text.slice(0, 300), error: 'Ответ сервера — не JSON.' };
    }
  } catch (error) {
    if ((error as Error).name === 'AbortError') return { ok: false, error: `Таймаут ${Math.round(timeoutMs / 1000)} с` };
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    return { ok: false, error: cause?.code || cause?.message || (error as Error).message || 'Сетевая ошибка' };
  } finally {
    clearTimeout(timer);
  }
}

function modelUrls(baseUrl: string): { openai: string[]; anthropic: string; ollamaRoot: string } {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  let path = parsed.pathname.replace(/\/+$/, '');
  const root = `${parsed.origin}${path.replace(/\/(?:v\d+(?:beta)?|api)(?:\/.*)?$/i, '').replace(/\/(?:chat\/completions|models)$/i, '')}`;
  let openai: string[];
  if (/\/models$/i.test(path)) openai = [`${parsed.origin}${path}`];
  else if (/\/chat\/completions$/i.test(path)) openai = [`${parsed.origin}${path.replace(/\/chat\/completions$/i, '')}/models`];
  else if (/\/v\d+(?:beta)?$/i.test(path)) openai = [`${parsed.origin}${path}/models`];
  else {
    const base = `${parsed.origin}${path}`;
    openai = [`${base}/models`, `${base}/v1/models`];
  }
  let anthropicPath: string;
  if (/\/v1\/models$/i.test(path)) anthropicPath = path;
  else if (/\/v1$/i.test(path)) anthropicPath = `${path}/models`;
  else if (/\/v1\/messages$/i.test(path)) anthropicPath = path.replace(/\/messages$/i, '/models');
  else anthropicPath = `${path}/v1/models`;
  return { openai: [...new Set(openai)], anthropic: `${parsed.origin}${anthropicPath}`, ollamaRoot: root };
}

function authHeaders(kind: string, apiKey: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json', ...extra };
  if (kind === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function failureMessage(kind: string, attempt: JsonAttempt, urls: string[], apiKeyProvided: boolean): string {
  const url = baseUrlForError(urls[urls.length - 1] ?? '');
  if (attempt.status === 401 || attempt.status === 403) {
    return kind === 'anthropic'
      ? `Anthropic отклонил ключ (HTTP ${attempt.status}). Проверьте API-ключ и Base URL.`
      : `Провайдер отклонил ключ (HTTP ${attempt.status}). Проверьте API-ключ и Base URL.${apiKeyProvided ? '' : ' Ключ не указан.'}`;
  }
  if (attempt.status === 404) return `Список моделей не найден (HTTP 404). Проверьте Base URL — обычно нужен адрес вида https://host/v1. Запрос: ${urls.join(' → ')}.`;
  if (attempt.status === 429) return 'Провайдер ограничил частоту запросов (HTTP 429). Повторите проверку через несколько секунд.';
  if (attempt.status && attempt.status >= 500) return `Провайдер временно недоступен (HTTP ${attempt.status}). ${attempt.text?.slice(0, 180) ?? ''}`.trim();
  if (/Таймаут/i.test(attempt.error ?? '')) return `Провайдер не ответил за ${Math.round(REQUEST_TIMEOUT_MS / 1000)} с (${url}). Проверьте Base URL и доступность сервера.`;
  return `Не удалось получить список моделей от ${url}: ${attempt.error || 'неизвестная ошибка'}. Проверьте Base URL, ключ и доступность сервера.`;
}

function deriveOllamaRoot(baseUrl: string): string {
  try {
    return modelUrls(baseUrl).ollamaRoot;
  } catch {
    return baseUrl.replace(/\/+$/, '').replace(/\/(?:v1|api)(?:\/.*)?$/i, '');
  }
}

interface OllamaProbe {
  root: string;
  models: RawModel[];
}

/** Best-effort native Ollama probe: gives model capabilities (`/api/show`) and works when /v1/models is absent. */
async function probeOllama(baseUrl: string, apiKey: string | undefined, headers: Record<string, string>): Promise<OllamaProbe | undefined> {
  const root = deriveOllamaRoot(baseUrl);
  const tags = await requestJson(`${root}/api/tags`, { method: 'GET', headers }, 3500);
  if (!tags.ok) return undefined;
  const tagsObj = asRecord(tags.data);
  const rawModels = Array.isArray(tagsObj?.models) ? tagsObj!.models as unknown[] : parseModelList(tags.data) ?? [];
  const models: RawModel[] = [];
  for (let i = 0; i < rawModels.length; i++) {
    const item = asRecord(rawModels[i]);
    if (!item) continue;
    const id = firstString(item.name, item.model, item.id);
    if (!id) continue;
    const details = asRecord(item.details);
    const families = stringList(details?.families);
    models.push({
      id,
      name: firstString(item.name, item.model),
      ownedBy: 'Ollama',
      contextLength: firstNumber(item.context_length),
      created: firstNumber(item.modified_at ? Date.parse(String(item.modified_at)) : undefined),
      inputModalities: [],
      modalitiesKnown: false,
      supportedParameters: [],
      supportedKnown: false,
      capabilities: families.length ? families : undefined,
      index: i,
    });
  }
  if (!models.length) return undefined;
  // Native /api/show returns capabilities such as ["completion","tools","vision","thinking"].
  // It is metadata-only and cheap for local Ollama, so enrich a bounded set with limited concurrency.
  const enrichLimit = Math.min(models.length, 48);
  let cursor = 0;
  const worker = async () => {
    while (cursor < enrichLimit) {
      const model = models[cursor++];
      const show = await requestJson(`${root}/api/show`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ name: model.id, model: model.id }) }, 3000);
      const showObj = asRecord(show.data);
      const caps = stringList(showObj?.capabilities);
      if (caps.length) {
        model.capabilities = caps;
        model.explicitVision = caps.includes('vision');
        model.explicitAudio = caps.includes('audio');
        model.explicitTools = caps.includes('tools');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, enrichLimit) }, () => worker()));
  return { root, models };
}

function classifyModel(raw: RawModel): DiscoveredModel {
  const id = raw.id;
  const lower = id.toLowerCase();
  const caps = raw.capabilities;
  const cap = (name: string) => caps?.includes(name) === true;
  const chat = !NON_CHAT_MODEL.test(lower) && !/[/_.-](?:embed|rerank|moderation|whisper|tts)[/_.:-]/i.test(lower);
  const modalities = new Set(raw.inputModalities);
  const heuristicVision = VISION_MODEL.test(lower);
  const heuristicAudio = AUDIO_MODEL.test(lower);

  let vision: boolean;
  if (cap('vision')) vision = true;
  else if (raw.explicitVision !== undefined) vision = raw.explicitVision || modalities.has('image') || modalities.has('video');
  else if (modalities.size) vision = modalities.has('image') || modalities.has('video');
  else vision = heuristicVision && chat;

  let audio: boolean;
  if (cap('audio')) audio = true;
  else if (raw.explicitAudio !== undefined) audio = raw.explicitAudio || modalities.has('audio');
  else if (modalities.size) audio = modalities.has('audio');
  else audio = heuristicAudio && chat;

  let tools: boolean;
  if (cap('tools') || cap('function_calling')) tools = true;
  else if (raw.explicitTools !== undefined) tools = raw.explicitTools;
  else if (raw.supportedKnown) tools = raw.supportedParameters.some((p) => /^(tools?|tool_choice|function_calling|parallel_tool_calls)$/i.test(p));
  else if (cap('completion')) tools = false;
  else tools = chat;

  const reasoning = Boolean(
    raw.supportedKnown && raw.supportedParameters.some((p) => /(?:reason|thinking)/i.test(p))
    || cap('thinking')
    || REASONING_MODEL.test(lower),
  );
  const capabilitySource: ModelCapabilitySource = cap('completion') ? 'ollama' : (raw.modalitiesKnown || raw.explicitVision !== undefined || raw.explicitAudio !== undefined || raw.supportedKnown || Boolean(caps?.length) ? 'metadata' : 'heuristics');
  return {
    id,
    name: raw.name && raw.name !== id ? raw.name : undefined,
    ownedBy: raw.ownedBy,
    contextLength: raw.contextLength,
    created: raw.created,
    capabilities: { chat, vision: chat && vision, audio: chat && audio, tools: chat && tools, reasoning: chat && reasoning },
    capabilitySource,
  };
}

function knownChatScore(lower: string): number {
  for (const [pattern, score] of KNOWN_CHAT_SCORES) if (pattern.test(lower)) return score;
  return 10;
}

function chatScore(model: DiscoveredModel): number {
  const lower = model.id.toLowerCase();
  let score = knownChatScore(lower);
  if (model.capabilities.tools) score += 8;
  else if (model.capabilities.audio) score -= 0;
  if (/(?:^|[-_/:. ])(?:chat|instruct)(?:$|[-_/:. ])/i.test(lower)) score += 4;
  if (/coder|code(?:llama)?/i.test(lower) && !/embed|vision|vl/i.test(lower)) score += 4;
  if (/(?:^|[-_/:. ])(?:mini|nano|lite|small|tiny|flash)(?:$|[-_/:. ])/i.test(lower)) score -= 4;
  if (/(?:preview|experimental|(?:^|[-_/:. ])beta(?:$|[-_/:. ])|(?:^|[-_/:. ])alpha(?:$|[-_/:. ]))/i.test(lower)) score -= 5;
  if (/:free(?:$|[-_/.:])|[-_/]free(?:$|[-_/.:])/i.test(lower)) score -= 12;
  if (/thinking|[-_/]exp(?:[-_/.:]|$)/i.test(lower)) score -= 2;
  if (model.capabilities.audio) score -= 2;
  if (typeof model.contextLength === 'number') {
    if (model.contextLength >= 128_000) score += 2;
    else if (model.contextLength >= 32_000) score += 1;
  }
  return score;
}

function visionScore(model: DiscoveredModel): number {
  const lower = model.id.toLowerCase();
  let score = chatScore(model);
  if (/(?:^|[-_/])qwen.*vl|qwen.*omni/i.test(lower)) score += 6;
  if (/pixtral|llava|internvl|minicpm[-_/]?v|phi[-_ ]?3\.5.*vision|phi[-_ ]?4.*multimodal|gemma[-_ ]?3/i.test(lower)) score += 4;
  if (model.capabilities.audio && /audio|omni/i.test(lower) && !/vl|vision/i.test(lower)) score -= 5;
  if (/gpt-4o-audio|gpt-4o-mini-audio|realtime/i.test(lower)) score -= 12;
  if (/gpt-4o|gpt-4\.1|gpt-5|claude|gemini|grok/i.test(lower)) score += 3;
  return score;
}

function audioScore(model: DiscoveredModel): number {
  const lower = model.id.toLowerCase();
  let score = chatScore(model) + 8;
  if (/audio[-_ ]?preview/i.test(lower)) score += 10;
  if (/qwen.*omni|qwen.*audio/i.test(lower)) score += 8;
  if (/omni/i.test(lower)) score += 5;
  if (/phi[-_ ]?4.*multimodal|voxtral/i.test(lower)) score += 6;
  if (/realtime/i.test(lower)) score -= 20;
  if (model.capabilities.tools) score += 3;
  return score;
}

function canonicalId(ids: string[], candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const exact = ids.find((id) => id === candidate);
  if (exact) return exact;
  return ids.find((id) => id.toLowerCase() === candidate.toLowerCase());
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) throw new Error('Укажите Base URL провайдера.');
  let url: URL;
  try { url = new URL(trimmed); } catch { throw new Error(`Некорректный Base URL: «${trimmed}». Пример: https://api.example.com/v1`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Base URL должен начинаться с http:// или https://.');
  return trimmed.replace(/\/+$/, '');
}

export async function discoverProviderModels(input: DiscoverProviderModelsInput): Promise<DiscoverProviderModelsResult> {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const kind = input.kind === 'anthropic' ? 'anthropic' : 'openai-compatible';
  const apiKey = input.apiKey?.trim() || undefined;
  const urls = modelUrls(baseUrl);
  const warnings: string[] = [];
  const raws: RawModel[] = [];
  let source: DiscoverProviderModelsResult['source'] = 'openai-compatible';
  let endpoint = urls.openai[0] ?? baseUrl;

  if (kind === 'anthropic') {
    source = 'anthropic';
    endpoint = urls.anthropic;
    let nextUrl: string | undefined = `${urls.anthropic}?limit=1000`;
    let pages = 0;
    let lastAttempt: JsonAttempt | undefined;
    while (nextUrl && pages < 10) {
      const attempt = await requestJson(nextUrl, { method: 'GET', headers: authHeaders(kind, apiKey) });
      lastAttempt = attempt;
      if (!attempt.ok) break;
      const list = parseModelList(attempt.data);
      if (!list) {
        lastAttempt = { ok: false, status: attempt.status, error: 'Ответ Anthropic не содержит массива data с моделями.' };
        break;
      }
      for (const item of list) {
        const parsed = parseAnthropicModel(item, raws.length);
        if (parsed) raws.push(parsed);
      }
      pages++;
      const obj = asRecord(attempt.data);
      if (obj?.has_more === true && typeof obj.last_id === 'string' && obj.last_id) nextUrl = `${urls.anthropic}?limit=1000&after_id=${encodeURIComponent(obj.last_id)}`;
      else nextUrl = undefined;
    }
    if (!raws.length) {
      throw new Error(failureMessage(kind, lastAttempt ?? { ok: false, error: 'Пустой ответ' }, [endpoint], Boolean(apiKey)));
    }
  } else {
    // Native Ollama probe runs in parallel with the standard OpenAI-compatible request; it is optional.
    const ollamaPromise = probeOllama(baseUrl, apiKey, authHeaders('openai-compatible', apiKey));
    let lastAttempt: JsonAttempt | undefined;
    let lastUrl = '';
    let openAiModels: RawModel[] = [];
    let openAiWorked = false;
    for (const url of urls.openai) {
      const attempt = await requestJson(url, { method: 'GET', headers: authHeaders('openai-compatible', apiKey) });
      lastAttempt = attempt;
      lastUrl = url;
      if (attempt.ok) {
        const list = parseModelList(attempt.data);
        if (!list) {
          lastAttempt = { ...attempt, ok: false, error: 'Ответ сервера не содержит списка моделей (data/models).' };
          continue;
        }
        openAiWorked = true;
        endpoint = url;
        openAiModels = list.map((item, index) => parseOpenAiModel(item, index)).filter((item): item is RawModel => Boolean(item));
        if (openAiModels.length) break;
        // A valid but empty list: keep trying the next URL candidate (e.g. /models vs /v1/models).
      } else if (attempt.status === 401 || attempt.status === 403 || attempt.status === 429) {
        break;
      }
    }
    const ollama = await ollamaPromise;
    const byId = new Map<string, RawModel>();
    for (const raw of openAiModels) if (!byId.has(raw.id.toLowerCase())) byId.set(raw.id.toLowerCase(), { ...raw });
    if (ollama?.models.length) {
      if (!byId.size) {
        source = 'ollama-native';
        endpoint = `${ollama.root}/api/tags`;
      }
      for (const native of ollama.models) {
        const key = native.id.toLowerCase();
        const existing = byId.get(key);
        if (existing) {
          existing.capabilities = native.capabilities ?? existing.capabilities;
          existing.explicitVision = native.explicitVision ?? existing.explicitVision;
          existing.explicitAudio = native.explicitAudio ?? existing.explicitAudio;
          existing.explicitTools = native.explicitTools ?? existing.explicitTools;
          existing.contextLength ??= native.contextLength;
          existing.name = existing.name || native.name;
        } else {
          byId.set(key, { ...native, index: byId.size });
        }
      }
    }
    raws.push(...byId.values());
    if (!raws.length) {
      if (openAiWorked && openAiModels.length === 0) {
        throw new Error(`Провайдер ответил, но список моделей пуст (${baseUrlForError(endpoint)}). Убедитесь, что у ключа есть доступ к моделям.`);
      }
      throw new Error(failureMessage(kind, lastAttempt ?? { ok: false, error: 'Пустой ответ' }, lastUrl ? [lastUrl] : urls.openai, Boolean(apiKey)));
    }
  }

  // Deduplicate and bound metadata before ranking.
  const unique = new Map<string, RawModel>();
  for (const raw of raws) if (!unique.has(raw.id.toLowerCase())) unique.set(raw.id.toLowerCase(), raw);
  const discovered = [...unique.values()].slice(0, MAX_MODELS).map(classifyModel);
  if (unique.size > MAX_MODELS) warnings.push(`Показаны первые ${MAX_MODELS} моделей из ${unique.size}.`);

  const chatModels = discovered.filter((m) => m.capabilities.chat).map((m) => ({ model: m, score: chatScore(m) }));
  chatModels.sort((a, b) => b.score - a.score || a.model.id.localeCompare(b.model.id));
  const textModels = chatModels.map((entry) => entry.model.id);
  const visionModels = chatModels.filter((entry) => entry.model.capabilities.vision).map((entry) => ({ ...entry, score: visionScore(entry.model) })).sort((a, b) => b.score - a.score || a.model.id.localeCompare(b.model.id)).map((entry) => entry.model.id);
  const audioModels = chatModels.filter((entry) => entry.model.capabilities.audio).map((entry) => ({ ...entry, score: audioScore(entry.model) })).sort((a, b) => b.score - a.score || a.model.id.localeCompare(b.model.id)).map((entry) => entry.model.id);
  const reasoningModels = chatModels.filter((entry) => entry.model.capabilities.reasoning).map((entry) => entry.model.id);
  const chatSet = new Set(textModels);
  const otherModels = discovered.filter((m) => !chatSet.has(m.id)).map((m) => m.id).sort((a, b) => a.localeCompare(b));
  const ids = [...textModels, ...otherModels];
  const byId = new Map(discovered.map((m) => [m.id, m]));
  const orderedModels = ids.map((id) => byId.get(id)!).filter(Boolean);

  const currentModel = canonicalId(ids, input.currentModel);
  const currentVision = canonicalId(visionModels, input.currentVisionModel);
  const currentAudio = canonicalId(audioModels, input.currentAudioModel);
  const recommended: DiscoverProviderModelsResult['recommended'] = {
    model: currentModel ?? textModels[0] ?? '',
    visionModel: currentVision ?? visionModels[0],
    audioModel: currentAudio ?? audioModels[0],
  };
  if (!textModels.length) warnings.push('Чат-модели не найдены: все доступные модели выглядят как embedding, изображения или аудио. Выберите модель вручную.');
  if (!visionModels.length) warnings.push('Модели с поддержкой изображений не найдены — vision-модель не выбрана.');

  return {
    source,
    endpoint,
    ids,
    textModels,
    visionModels,
    audioModels,
    reasoningModels,
    models: orderedModels,
    recommended,
    warnings,
  };
}
