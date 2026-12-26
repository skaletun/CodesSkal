import type { ContentPart, ProviderAdapter, ProviderDelta, ProviderMessage, ProviderRequest, Usage } from '../types.js';
import { errorMessage, uid } from '../util.js';
import { incompleteProviderResponse, parseSse, providerHttpError, providerStreamError } from './sse.js';
import { decodeToolCall } from './tool-call.js';

function messagesEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (/\/v1\/messages$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return `${base}/messages`;
  return `${base}/v1/messages`;
}

interface AnthropicBlock {
  type: string;
  [key: string]: unknown;
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicBlock[];
}

function blocksFromParts(parts: ContentPart[] | undefined, fallbackText: string): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = [];
  let hadText = false;
  for (const part of parts ?? []) {
    if (part.type === 'text') {
      if (part.text) {
        blocks.push({ type: 'text', text: part.text });
        hadText = true;
      }
    } else if (part.type === 'image') {
      if (part.dataUrl) {
        const match = /^data:([^;]+);base64,(.*)$/s.exec(part.dataUrl);
        if (match) {
          blocks.push({ type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } });
        }
      }
    } else if (part.type === 'audio') {
      // Messages API has no native audio block; explain the omission in text so the model knows.
      blocks.push({ type: 'text', text: '[аудиовложение передано не может быть прослушано этой моделью напрямую]' });
    }
  }
  if (!hadText && (!parts || parts.length === 0 || fallbackText)) {
    blocks.unshift({ type: 'text', text: fallbackText || ' ' });
  } else if (!hadText && fallbackText && blocks.length === 0) {
    blocks.push({ type: 'text', text: fallbackText });
  }
  return blocks.length ? blocks : [{ type: 'text', text: ' ' }];
}

function convertMessages(messages: ProviderMessage[]): AnthropicMessage[] {
  const converted: AnthropicMessage[] = [];
  const push = (role: 'user' | 'assistant', blocks: AnthropicBlock[]) => {
    const last = converted[converted.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else converted.push({ role, content: [...blocks] });
  };
  for (const message of messages) {
    if (message.role === 'user') {
      push('user', blocksFromParts(message.parts, message.content));
    } else if (message.role === 'assistant') {
      const blocks: AnthropicBlock[] = [];
      if (message.content) blocks.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments ?? {} });
      }
      push('assistant', blocks.length ? blocks : [{ type: 'text', text: ' ' }]);
    } else if (message.role === 'tool') {
      const resultContent: AnthropicBlock[] = [{ type: 'text', text: message.content || '(пустой результат)' }];
      push('user', [{ type: 'tool_result', tool_use_id: message.toolCallId ?? '', content: resultContent }]);
    }
  }
  return converted;
}

export class AnthropicAdapter implements ProviderAdapter {
  async *stream(request: ProviderRequest): AsyncIterable<ProviderDelta> {
    const { profile } = request;
    if (!profile.baseUrl) throw new Error(`Не указан Base URL для провайдера «${profile.name}».`);
    const endpoint = messagesEndpoint(profile.baseUrl);
    const body: Record<string, unknown> = {
      model: request.model || profile.model,
      max_tokens: request.maxTokens && request.maxTokens > 0 ? request.maxTokens : 4096,
      system: request.system || undefined,
      messages: convertMessages(request.messages),
      stream: true,
    };
    if (request.temperature !== null && request.temperature !== undefined) body.temperature = request.temperature;
    const effort = profile.reasoningEffort;
    if (effort) {
      const budget = effort === 'low' ? 1024 : effort === 'medium' ? 4096 : 8192;
      body.thinking = { type: 'enabled', budget_tokens: budget };
      delete body.temperature;
      body.max_tokens = Math.max(Number(body.max_tokens), budget + 2048);
    }
    if (request.tools.length) {
      body.tools = request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
      body.tool_choice = { type: 'auto' };
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': '2023-06-01',
      ...(profile.headers ?? {}),
    };
    if (profile.apiKey) {
      headers['x-api-key'] = profile.apiKey;
      headers.authorization = `Bearer ${profile.apiKey}`;
    }
    let response: Response;
    try {
      response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: request.signal });
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      throw new Error(`Не удалось подключиться к ${profile.name} (${endpoint}): ${errorMessage(error)}`, { cause: error });
    }
    if (!response.ok) throw await providerHttpError(response, profile.name);
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
      const data = (await response.json()) as Record<string, unknown>;
      if (data.error) throw providerStreamError(profile.name, data.error);
      const usage = data.usage as Record<string, number> | undefined;
      if (usage) yield { type: 'usage', usage: { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0, totalTokens: (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) } };
      const blocks = (data.content as Array<Record<string, unknown>> | undefined) ?? [];
      for (const block of blocks) {
        if (block.type === 'text' && typeof block.text === 'string') yield { type: 'text', delta: block.text };
        else if (block.type === 'thinking' && typeof block.thinking === 'string') yield { type: 'reasoning', delta: block.thinking };
        else if (block.type === 'tool_use') {
          yield { type: 'tool_call', call: decodeToolCall(String(block.id ?? uid('call_')), String(block.name ?? 'unknown_tool'), block.input) };
        }
      }
      yield { type: 'done', finishReason: (data.stop_reason as string | undefined) ?? undefined };
      return;
    }

    const toolBlocks = new Map<number, { id: string; name: string; json: string; initial?: unknown }>();
    let usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let usageChanged = false;
    let stopReason: string | undefined;
    let sawStop = false;
    for await (const sse of parseSse(response, request.signal)) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(sse.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = String(payload.type ?? sse.event ?? '');
      if (type === 'message_start') {
        const message = payload.message as { usage?: Record<string, number> } | undefined;
        if (message?.usage) {
          usage.inputTokens = message.usage.input_tokens ?? 0;
          usage.cachedTokens = message.usage.cache_read_input_tokens || undefined;
          usageChanged = true;
          yield { type: 'usage', usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens } };
        }
      } else if (type === 'content_block_start') {
        const index = Number(payload.index ?? 0);
        const block = payload.content_block as Record<string, unknown> | undefined;
        if (!block) continue;
        if (block.type === 'tool_use') {
          toolBlocks.set(index, {
            id: String(block.id ?? uid('call_')),
            name: String(block.name ?? 'unknown_tool'),
            json: '',
            initial: block.input,
          });
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          yield { type: 'text', delta: block.text };
        }
      } else if (type === 'content_block_delta') {
        const index = Number(payload.index ?? 0);
        const delta = payload.delta as Record<string, unknown> | undefined;
        if (!delta) continue;
        if (delta.type === 'text_delta' && typeof delta.text === 'string') yield { type: 'text', delta: delta.text };
        else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') yield { type: 'reasoning', delta: delta.thinking };
        else if (delta.type === 'input_json_delta') {
          const entry = toolBlocks.get(index);
          if (entry && typeof delta.partial_json === 'string') entry.json += delta.partial_json;
        }
      } else if (type === 'content_block_stop') {
        const index = Number(payload.index ?? 0);
        const entry = toolBlocks.get(index);
        if (entry) {
          toolBlocks.delete(index);
          yield { type: 'tool_call', call: decodeToolCall(entry.id, entry.name, entry.json || entry.initial) };
        }
      } else if (type === 'message_delta') {
        const delta = payload.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) stopReason = delta.stop_reason;
        const rawUsage = payload.usage as Record<string, number> | undefined;
        if (rawUsage?.output_tokens !== undefined) {
          usage.outputTokens = rawUsage.output_tokens;
          usage.totalTokens = usage.inputTokens + usage.outputTokens;
          usageChanged = true;
        }
      } else if (type === 'message_stop') {
        sawStop = true;
        break;
      } else if (type === 'error') {
        throw providerStreamError(profile.name, payload.error);
      }
    }
    if (!sawStop && !stopReason) {
      throw incompleteProviderResponse(profile.name, 'Поток ответа оборвался до завершения.');
    }
    // A block without content_block_stop is incomplete. Keep its ID so the
    // model receives a rejection and can resend it without executing it.
    for (const [, entry] of [...toolBlocks].sort(([first], [second]) => first - second)) {
      yield { type: 'tool_call', call: { id: entry.id, name: entry.name, arguments: {}, argumentError: true } };
    }
    if (usageChanged) yield { type: 'usage', usage };
    yield { type: 'done', finishReason: stopReason };
  }
}
