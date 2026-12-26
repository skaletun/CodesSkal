import fs from 'node:fs';
import path from 'node:path';
import type { ContentPart, ProviderAdapter, ProviderDelta, ProviderMessage, ProviderRequest, Usage } from '../types.js';
import { getHomeDir } from '../config.js';
import { errorMessage, uid } from '../util.js';
import { incompleteProviderResponse, parseSse, providerHttpError, parseHttpErrorDetails, providerStreamError } from './sse.js';
import { decodeToolCall } from './tool-call.js';

function chatEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(base)) return base;
  return `${base}/chat/completions`;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''))
      .join('');
  }
  return '';
}

function toOpenAiContent(parts: ContentPart[]): unknown[] {
  const out: unknown[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text) out.push({ type: 'text', text: part.text });
    } else if (part.type === 'image') {
      let url = part.dataUrl;
      if (!url && part.path) {
        // Should already be materialized, but keep a safe fallback.
        url = `data:${part.mimeType || 'image/png'};base64,${Buffer.from('').toString('base64')}`;
      }
      if (url) out.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
    } else if (part.type === 'audio') {
      if (part.dataUrl) {
        const comma = part.dataUrl.indexOf(',');
        const base64 = comma >= 0 ? part.dataUrl.slice(comma + 1) : part.dataUrl;
        const mimeFormat = part.format || (part.mimeType.includes('wav') ? 'wav' : 'mp3');
        out.push({ type: 'input_audio', input_audio: { data: base64, format: mimeFormat } });
      }
    }
  }
  return out;
}

function convertMessage(message: ProviderMessage): Record<string, unknown> {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId ?? '', content: message.content };
  }
  if (message.role === 'assistant') {
    const out: Record<string, unknown> = { role: 'assistant', content: message.content || null };
    if (message.toolCalls?.length) {
      out.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
      }));
    }
    return out;
  }
  const hasNonText = message.parts?.some((p) => p.type === 'image' || p.type === 'audio');
  if (hasNonText && message.parts?.length) {
    const parts: ContentPart[] = [...message.parts];
    // Providers disagree on whether user content may be empty; keep at least one text part.
    if (!parts.some((p) => p.type === 'text' && p.text.trim())) {
      parts.unshift({ type: 'text', text: message.content || ' ' });
    }
    return { role: 'user', content: toOpenAiContent(parts) };
  }
  return { role: 'user', content: message.content };
}

/**
 * Repair interrupted tool turns for OpenAI-compatible gateways. An assistant message with
 * tool_calls must be followed by exactly one tool result per call before any next user,
 * assistant or system message. CodesSkal stores every completed tool message, but a stop,
 * crash, old bug or trimmed history can leave a tool_call without its result — gateways
 * such as TookenClub reject the whole turn with 400 interrupted_tool_turn. The synthetic
 * result keeps the history valid and tells the model that the call was interrupted.
 */
export function sanitizeOpenAiMessages(input: Array<Record<string, unknown>>): { messages: Array<Record<string, unknown>>; repaired: number } {
  const out: Array<Record<string, unknown>> = [];
  let pending: string[] | null = null;
  let repaired = 0;
  const interrupted = 'Результат выполнения инструмента не был получен: предыдущий ход был прерван. Если результат ещё актуален, вызови инструмент повторно.';
  const flushPending = (): void => {
    if (!pending) return;
    for (const id of pending) {
      out.push({ role: 'tool', tool_call_id: id, content: interrupted });
      repaired++;
    }
    pending = null;
  };
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const message = raw;
    if (message.role === 'tool') {
      const id = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
      if (pending && id && pending.includes(id)) {
        out.push(message);
        pending = pending.filter((item) => item !== id);
        if (!pending.length) pending = null;
      } else {
        // Orphan/duplicate tool result cannot be attached to any assistant call in this position.
        repaired++;
      }
      continue;
    }
    flushPending();
    out.push(message);
    if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const calls = message.tool_calls as Array<Record<string, unknown>>;
      const ids = calls.map((call, index) => {
        const id = typeof call?.id === 'string' && call.id ? call.id : `call_repaired_${out.length}_${index}`;
        if (call.id !== id) {
          call.id = id;
          repaired++;
        }
        if (call.type !== 'function') call.type = 'function';
        return id;
      });
      pending = ids;
    }
  }
  flushPending();
  return { messages: out, repaired };
}

export interface RequestDialect {
  tokenParam?: 'max_tokens' | 'max_completion_tokens' | 'none';
  streamOptions?: boolean;
  temperature?: boolean;
  reasoningEffort?: boolean;
  tools?: boolean;
  toolChoice?: boolean;
  maxOutputTokensCap?: number;
  updatedAt?: string;
}

// Remember what a particular gateway/model accepted. Like OpenCode's provider options,
// quirks are discovered automatically and subsequent requests start with the right shape.
function requestDialectFile(): string {
  return path.join(getHomeDir(), 'models', 'request-dialects.json');
}

function requestDialectKey(baseUrl: string, model: string): string {
  try {
    const url = new URL(baseUrl.trim());
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}|${model}`;
  } catch {
    return `${baseUrl.trim().replace(/\/+$/, '')}|${model}`;
  }
}

export function loadRequestDialect(baseUrl: string, model: string): RequestDialect {
  try {
    const all = JSON.parse(fs.readFileSync(requestDialectFile(), 'utf8')) as Record<string, RequestDialect>;
    const stored = all[requestDialectKey(baseUrl, model)];
    return stored && typeof stored === 'object' ? { ...stored } : {};
  } catch {
    return {};
  }
}

function saveRequestDialect(baseUrl: string, model: string, dialect: RequestDialect): void {
  try {
    const file = requestDialectFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let all: Record<string, RequestDialect> = {};
    try { all = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, RequestDialect>; } catch { /* new cache */ }
    all[requestDialectKey(baseUrl, model)] = { ...dialect, updatedAt: new Date().toISOString() };
    fs.writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, 'utf8');
  } catch {
    // the cache is an optimization only; never fail a request because it could not be saved
  }
}

function buildOpenAiBody(profile: ProviderRequest['profile'], request: ProviderRequest, messages: Array<Record<string, unknown>>, dialect: RequestDialect): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model || profile.model,
    messages,
    stream: true,
  };
  if (request.serviceTier) body.service_tier = request.serviceTier;
  if (dialect.streamOptions !== false) body.stream_options = { include_usage: true };
  if (request.temperature !== null && request.temperature !== undefined && dialect.temperature !== false) body.temperature = request.temperature;
  if (request.maxTokens && request.maxTokens > 0 && dialect.tokenParam !== 'none') {
    const value = dialect.maxOutputTokensCap ? Math.min(request.maxTokens, dialect.maxOutputTokensCap) : request.maxTokens;
    body[dialect.tokenParam === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens'] = value;
  }
  if (profile.reasoningEffort && dialect.reasoningEffort !== false) body.reasoning_effort = profile.reasoningEffort;
  if (request.tools.length && dialect.tools !== false) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    if (dialect.toolChoice !== false) body.tool_choice = 'auto';
  }
  return body;
}

function trimMessagesForContext(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const system = messages[0]?.role === 'system' ? [messages[0]] : [];
  const rest = messages.slice(system.length);
  if (rest.length <= 3) return messages;
  let cut = Math.max(1, Math.floor(rest.length / 2));
  while (cut < rest.length - 1 && rest[cut]?.role !== 'user') cut++;
  const kept = rest.slice(cut);
  const candidate = [...system, ...kept];
  // Keep tool-call pairs intact after cutting at a user turn.
  return sanitizeOpenAiMessages(candidate).messages;
}

async function fetchWithRetries(request: ProviderRequest, body: Record<string, unknown>, endpoint: string, headers: Record<string, string>, options: { baseUrl: string; model: string; dialect: RequestDialect }): Promise<Response> {
  const attempt = async (payload: Record<string, unknown>): Promise<Response> => fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: request.signal,
  });
  let current: Record<string, unknown> = { ...body };
  let response = await attempt(current);
  const dialect = options.dialect;
  let dirty = false;
  const triedTokenParams = new Set<string>();
  if ('max_tokens' in current) triedTokenParams.add('max_tokens');
  if ('max_completion_tokens' in current) triedTokenParams.add('max_completion_tokens');
  const switchToken = (target: 'max_tokens' | 'max_completion_tokens' | 'none'): void => {
    const value = Number(current.max_tokens ?? current.max_completion_tokens ?? request.maxTokens ?? 0) || undefined;
    const capped = value && dialect.maxOutputTokensCap ? Math.min(value, dialect.maxOutputTokensCap) : value;
    delete current.max_tokens;
    delete current.max_completion_tokens;
    dialect.tokenParam = target;
    triedTokenParams.add(target === 'none' ? 'none' : target);
    if (target !== 'none' && capped) current[target] = capped;
    dirty = true;
  };
  for (let i = 0; i < 10 && !response.ok; i++) {
    const status = response.status;
    if (status !== 400 && status !== 422) break;
    const text = await response.clone().text();
    const details = parseHttpErrorDetails(status, text);
    const param = (details.param ?? '').toLowerCase();
    const code = (details.code ?? '').toLowerCase();
    const hay = `${code} ${param} ${details.message} ${details.title ?? ''} ${details.raw}`.toLowerCase();
    // "invalid_request" alone is a generic envelope code; only parameter-specific wording counts as unsupported.
    const descriptive = `${param} ${details.message} ${details.title ?? ''} ${/unsupported|not[_-]?supported/.test(code) ? 'unsupported' : ''}`.toLowerCase();
    if ('service_tier' in current && /service[_ -]tier/.test(descriptive)) break;
    const unsupported = /(unsupported|not supported|invalid (param|parameter|value|field)|unknown (param|parameter|field)|unrecognized|unexpected (param|parameter|field)|not allowed|does not support|not permitted|only.{0,30}supported)/.test(descriptive);
    let changed = false;
    const removeField = (field: string, apply: () => void): void => {
      if (!(field in current)) return;
      delete current[field];
      apply();
      dirty = true;
      changed = true;
      // Also drop tool_choice when tools disappear so it cannot dangle.
      if (field === 'tools' && 'tool_choice' in current) delete current.tool_choice;
    };
    if ((/stream_options|include_usage/.test(hay) || param.startsWith('stream_options')) && 'stream_options' in current) {
      removeField('stream_options', () => { dialect.streamOptions = false; });
    } else if ('temperature' in current && (param === 'temperature' || (/temperature/.test(hay) && (unsupported || /default value|must be|only.{0,20}default/.test(hay))))) {
      removeField('temperature', () => { dialect.temperature = false; });
    } else if ('reasoning_effort' in current && (param === 'reasoning_effort' || (/reasoning_effort/.test(hay) && (unsupported || /not supported with|does not support/.test(hay))))) {
      removeField('reasoning_effort', () => { dialect.reasoningEffort = false; });
    } else if ('tool_choice' in current && (param === 'tool_choice' || (/tool_choice/.test(hay) && unsupported))) {
      removeField('tool_choice', () => { dialect.toolChoice = false; });
    } else if ('tools' in current && (param === 'tools' || /(function calling|tool use|tools?).{0,35}(unsupported|not supported|invalid|not available)|(unsupported|not supported|invalid).{0,35}tools?/.test(hay))) {
      removeField('tools', () => { dialect.tools = false; });
    } else if (param.startsWith('max_tokens') || param === 'max_completion_tokens' || /max_completion_tokens/.test(hay) || (/max_tokens/.test(hay) && unsupported)) {
      const wantsCompletion = /max_completion_tokens/.test(hay) || param === 'max_completion_tokens';
      if (wantsCompletion && 'max_completion_tokens' in current) {
        // Some gateways say "use max_tokens instead" / reject max_completion_tokens. Try the other spelling once.
        if (!triedTokenParams.has('max_tokens')) { switchToken('max_tokens'); changed = true; }
        else { switchToken('none'); changed = true; }
      } else if ('max_tokens' in current && (wantsCompletion || unsupported)) {
        switchToken('max_completion_tokens');
        changed = true;
      } else if ('max_completion_tokens' in current) {
        switchToken(!triedTokenParams.has('max_tokens') ? 'max_tokens' : 'none');
        changed = true;
      } else if ('max_tokens' in current) {
        switchToken('none');
        changed = true;
      }
    } else if (!(code === 'interrupted_tool_turn' || /^messages\[\d+\]$/.test(param)) && (code.includes('context') || code.includes('too_many_tokens') || /(context[ _-]?(length|window)|maximum context|too many tokens|reduce the length|exceeds?.{0,30}tokens|превыш.{0,30}контекст|размер контекста)/.test(hay))) {
      const currentValue = Number(current.max_tokens ?? current.max_completion_tokens ?? 0);
      if (currentValue > 512) {
        const target = Math.max(512, Math.floor(currentValue / 2));
        dialect.maxOutputTokensCap = Math.min(dialect.maxOutputTokensCap ?? target, target);
        if ('max_tokens' in current) current = { ...current, max_tokens: Math.min(currentValue, target) };
        else if ('max_completion_tokens' in current) current = { ...current, max_completion_tokens: Math.min(currentValue, target) };
        dirty = true;
        changed = true;
      } else if (Array.isArray(current.messages) && current.messages.length > 3) {
        const trimmed = trimMessagesForContext(current.messages as Array<Record<string, unknown>>);
        if (trimmed.length < current.messages.length) {
          current = { ...current, messages: trimmed };
          changed = true;
        }
      }
      if (!changed && (currentValue > 0 || 'max_tokens' in current || 'max_completion_tokens' in current)) {
        switchToken('none');
        changed = true;
      }
    }
    if (!changed) {
      // Generic "request parameters are invalid" gateway answer with no param hint:
      // shed optional fields one at a time, least disruptive first.
      if ('temperature' in current) removeField('temperature', () => { dialect.temperature = false; });
      else if ('reasoning_effort' in current) removeField('reasoning_effort', () => { dialect.reasoningEffort = false; });
      else if ('stream_options' in current) removeField('stream_options', () => { dialect.streamOptions = false; });
      else if ('tool_choice' in current) removeField('tool_choice', () => { dialect.toolChoice = false; });
      else if ('tools' in current) removeField('tools', () => { dialect.tools = false; });
      else if ('max_tokens' in current) switchToken('max_completion_tokens');
      else if ('max_completion_tokens' in current) switchToken('none');
    }
    if (!changed) break;
    response = await attempt(current);
  }
  if (response.ok && dirty) saveRequestDialect(options.baseUrl, options.model, dialect);
  return response;
}

export class OpenAiCompatibleAdapter implements ProviderAdapter {
  async *stream(request: ProviderRequest): AsyncIterable<ProviderDelta> {
    const { profile } = request;
    if (!profile.baseUrl) throw new Error(`Не указан Base URL для провайдера «${profile.name}».`);
    const endpoint = chatEndpoint(profile.baseUrl);
    const model = request.model || profile.model;
    const converted = [{ role: 'system', content: request.system }, ...request.messages.map(convertMessage)];
    // Always send a structurally valid tool transcript: interrupted turns are repaired locally
    // instead of surfacing a raw 400 from strict gateways.
    const messages = sanitizeOpenAiMessages(converted).messages;
    const dialect = loadRequestDialect(profile.baseUrl, model);
    const body = buildOpenAiBody(profile, request, messages, dialect);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(profile.headers ?? {}),
    };
    if (profile.apiKey) headers.authorization = `Bearer ${profile.apiKey}`;
    if (/openrouter\.ai/i.test(profile.baseUrl)) {
      headers['http-referer'] = 'https://codeskal.local';
      headers['x-title'] = 'CodesSkal';
    }

    let response: Response;
    try {
      response = await fetchWithRetries(request, body, endpoint, headers, { baseUrl: profile.baseUrl, model, dialect });
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      throw new Error(`Не удалось подключиться к ${profile.name} (${endpoint}): ${errorMessage(error)}`, { cause: error });
    }
    if (!response.ok) throw await providerHttpError(response, profile.name);
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
      // Provider ignored stream:true and returned a complete completion.
      const data = (await response.json()) as Record<string, unknown>;
      if (data.error) throw providerStreamError(profile.name, data.error);
      if (request.serviceTier && data.service_tier !== undefined && (typeof data.service_tier === 'string' || data.service_tier === null)) {
        yield { type: 'service_tier', tier: data.service_tier };
      }
      yield* this.parseNonStream(data);
      return;
    }
    const pending = new Map<number, { id: string; name: string; args: string }>();
    let usage: Usage | undefined;
    let finishReason: string | undefined;
    let sawDone = false;
    let reportedTier: string | null | undefined;
    for await (const sse of parseSse(response, request.signal)) {
      const data = sse.data.trim();
      if (!data) continue;
      if (data === '[DONE]') {
        sawDone = true;
        break;
      }
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (chunk.error) {
        throw providerStreamError(profile.name, chunk.error);
      }
      if (request.serviceTier && chunk.service_tier !== reportedTier && (typeof chunk.service_tier === 'string' || chunk.service_tier === null)) {
        reportedTier = chunk.service_tier;
        yield { type: 'service_tier', tier: reportedTier };
      }
      const rawUsage = chunk.usage as Record<string, unknown> | undefined;
      if (rawUsage) {
        usage = {
          inputTokens: Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0),
          outputTokens: Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0),
          totalTokens: Number(rawUsage.total_tokens ?? 0) || Number(rawUsage.prompt_tokens ?? 0) + Number(rawUsage.completion_tokens ?? 0),
          cachedTokens: Number((rawUsage.prompt_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens ?? 0) || undefined,
        };
      }
      const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
      const choice = choices?.[0];
      if (!choice) continue;
      finishReason = (choice.finish_reason as string | null) ?? finishReason;
      const delta = choice.delta as Record<string, unknown> | undefined;
      if (!delta) continue;
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', delta: reasoning };
      const text = contentText(delta.content);
      if (text) yield { type: 'text', delta: text };
      const toolDeltas = delta.tool_calls as Array<Record<string, unknown>> | undefined;
      if (Array.isArray(toolDeltas)) {
        for (const tc of toolDeltas) {
          const index = Number(tc.index ?? 0);
          const entry = pending.get(index) ?? { id: '', name: '', args: '' };
          if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
          const fn = tc.function as { name?: string; arguments?: string } | undefined;
          if (fn?.name) entry.name += fn.name;
          if (typeof fn?.arguments === 'string') entry.args += fn.arguments;
          pending.set(index, entry);
        }
      }
    }
    if (!sawDone && !finishReason) {
      throw incompleteProviderResponse(profile.name, 'Поток ответа оборвался до завершения.');
    }
    for (const [, entry] of [...pending].sort(([first], [second]) => first - second)) {
      if (!entry.name) continue;
      const id = entry.id || uid('call_');
      const call = decodeToolCall(id, entry.name, entry.args, true, finishReason === 'length');
      yield { type: 'tool_call', call };
    }
    if (usage) yield { type: 'usage', usage };
    yield { type: 'done', finishReason };
  }

  private *parseNonStream(data: Record<string, unknown>): Generator<ProviderDelta> {
    const choices = data.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    const message = choice?.message as Record<string, unknown> | undefined;
    const usageRaw = data.usage as Record<string, unknown> | undefined;
    if (usageRaw) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: Number(usageRaw.prompt_tokens ?? 0),
          outputTokens: Number(usageRaw.completion_tokens ?? 0),
          totalTokens: Number(usageRaw.total_tokens ?? 0),
        },
      };
    }
    if (message) {
      const reasoning = message.reasoning_content ?? message.reasoning;
      if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', delta: reasoning };
      const text = contentText(message.content);
      if (text) yield { type: 'text', delta: text };
      const calls = message.tool_calls as Array<{ id?: string; function?: { name?: string; arguments?: string } }> | undefined;
      for (const call of calls ?? []) {
        if (!call.function?.name) continue;
        yield { type: 'tool_call', call: decodeToolCall(call.id || uid('call_'), call.function.name, call.function.arguments ?? '', true, choice?.finish_reason === 'length') };
      }
    }
    yield { type: 'done', finishReason: (choice?.finish_reason as string | undefined) ?? undefined };
  }
}
