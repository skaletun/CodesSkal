import type { ContentPart, ProviderAdapter, ProviderDelta, ProviderMessage, ProviderRequest, ToolCall, Usage } from '../types.js';
import { uid } from '../util.js';
import { parseSse, readHttpError, friendlyHttpHint } from './sse.js';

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

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { value: parsed };
  } catch {
    // Some local models emit trailing junk or fenced JSON; try the outermost braces.
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
        if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
      } catch {
        // fall through
      }
    }
    throw new Error(`Модель вернула некорректные аргументы инструмента: ${raw.slice(0, 200)}`);
  }
}

async function fetchWithRetries(request: ProviderRequest, body: Record<string, unknown>, endpoint: string, headers: Record<string, string>): Promise<Response> {
  const attempt = async (payload: Record<string, unknown>): Promise<{ response: Response; payload: Record<string, unknown> }> => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: request.signal,
    });
    return { response, payload };
  };
  let current = { ...body };
  let result = await attempt(current);
  for (let i = 0; i < 4 && !result.response.ok; i++) {
    const status = result.response.status;
    if (status !== 400 && status !== 422) break;
    const text = await result.response.clone().text();
    let changed = false;
    if (/stream_options|include_usage/i.test(text) && 'stream_options' in current) {
      delete current.stream_options;
      changed = true;
    } else if (/max_tokens/i.test(text) && 'max_tokens' in current) {
      // Newer reasoning models use max_completion_tokens.
      if (/max_completion_tokens|unsupported.*max_tokens|not supported.*max_tokens|use.*max_completion_tokens/i.test(text) || status === 400) {
        current = { ...current, max_completion_tokens: current.max_tokens };
        delete current.max_tokens;
        changed = true;
      }
    } else if (/temperature/i.test(text) && 'temperature' in current) {
      delete current.temperature;
      changed = true;
    } else if (/reasoning_effort/i.test(text) && 'reasoning_effort' in current) {
      delete current.reasoning_effort;
      changed = true;
    } else if (/tool_choice/i.test(text) && 'tool_choice' in current) {
      delete current.tool_choice;
      changed = true;
    }
    if (!changed) break;
    result = await attempt(current);
  }
  return result.response;
}

export class OpenAiCompatibleAdapter implements ProviderAdapter {
  async *stream(request: ProviderRequest): AsyncIterable<ProviderDelta> {
    const { profile } = request;
    if (!profile.baseUrl) throw new Error(`Не указан Base URL для провайдера «${profile.name}».`);
    const endpoint = chatEndpoint(profile.baseUrl);
    const messages = [{ role: 'system', content: request.system }, ...request.messages.map(convertMessage)];
    const body: Record<string, unknown> = {
      model: request.model || profile.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.temperature !== null && request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxTokens && request.maxTokens > 0) body.max_tokens = request.maxTokens;
    if (profile.reasoningEffort) body.reasoning_effort = profile.reasoningEffort;
    if (request.tools.length) {
      body.tools = request.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
      body.tool_choice = 'auto';
    }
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
      response = await fetchWithRetries(request, body, endpoint, headers);
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      throw new Error(`Не удалось подключиться к ${profile.name} (${endpoint}): ${(error as Error).message}`);
    }
    if (!response.ok) {
      const detail = await readHttpError(response);
      const hint = friendlyHttpHint(response.status, profile.name);
      throw new Error(`${profile.name}: ${detail}${hint ? `\n${hint}` : ''}`);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
      // Provider ignored stream:true and returned a complete completion.
      const data = (await response.json()) as Record<string, unknown>;
      yield* this.parseNonStream(data);
      return;
    }
    const pending = new Map<number, { id: string; name: string; args: string }>();
    let usage: Usage | undefined;
    let finishReason: string | undefined;
    let sawDone = false;
    let emittedTools = false;
    const emitTools = function* (pendingMap: Map<number, { id: string; name: string; args: string }>): Generator<ProviderDelta> {
      const sorted = [...pendingMap.entries()].sort((a, b) => a[0] - b[0]);
      for (const [, entry] of sorted) {
        if (!entry.name) continue;
        const call: ToolCall = { id: entry.id || uid('call_'), name: entry.name, arguments: parseArgs(entry.args) };
        yield { type: 'tool_call', call };
      }
      pendingMap.clear();
    };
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
        const err = chunk.error as { message?: string } | string;
        throw new Error(`${profile.name}: ${typeof err === 'string' ? err : err.message ?? JSON.stringify(err)}`);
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
    if (pending.size) {
      yield* emitTools(pending);
      emittedTools = true;
    }
    if (usage) yield { type: 'usage', usage };
    yield { type: 'done', finishReason: finishReason ?? (sawDone ? undefined : undefined) };
    if (!sawDone && false) yield { type: 'done' };
    void emittedTools;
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
        yield { type: 'tool_call', call: { id: call.id || uid('call_'), name: call.function.name, arguments: parseArgs(call.function.arguments ?? '{}') } };
      }
    }
    yield { type: 'done', finishReason: (choice?.finish_reason as string | undefined) ?? undefined };
  }
}
