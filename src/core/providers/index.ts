import type { AppConfig, ProviderAdapter, ProviderDelta, ProviderMessage, ProviderProfile, ProviderRequest, ToolCall, Usage } from '../types.js';
import { materializeParts } from '../media/attachments.js';
import { OpenAiCompatibleAdapter } from './openai.js';
import { AnthropicAdapter } from './anthropic.js';

export function createAdapter(profile: ProviderProfile): ProviderAdapter {
  if (profile.kind === 'anthropic') return new AnthropicAdapter();
  return new OpenAiCompatibleAdapter();
}

/** Resolve on-disk images/audio into data URLs before sending to a provider. */
export async function prepareProviderRequest(request: ProviderRequest, config: AppConfig): Promise<ProviderRequest> {
  const messages: ProviderMessage[] = [];
  for (const message of request.messages) {
    if (message.parts?.length) {
      const parts = await materializeParts(message.parts, config, request.signal);
      messages.push({ ...message, parts });
    } else {
      messages.push(message);
    }
  }
  return { ...request, messages };
}

export interface CollectedCompletion {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  usage?: Usage;
  finishReason?: string;
}

/** Limit silence per response, while allowing long responses that are still producing data. */
export async function* streamProvider(adapter: ProviderAdapter, request: ProviderRequest, idleTimeoutMs = 120_000): AsyncGenerator<ProviderDelta> {
  const idle = new AbortController();
  const signal = request.signal ? AbortSignal.any([request.signal, idle.signal]) : idle.signal;
  const timeout = () => setTimeout(() => idle.abort(new DOMException(
    `${request.profile.name}: нет данных от модели в течение ${Math.ceil(idleTimeoutMs / 1000)} с.`, 'TimeoutError',
  )), idleTimeoutMs);
  let timer = timeout();
  try {
    signal.throwIfAborted();
    for await (const delta of adapter.stream({ ...request, signal })) {
      signal.throwIfAborted();
      clearTimeout(timer);
      timer = timeout();
      yield delta;
    }
    signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function collectCompletion(adapter: ProviderAdapter, request: ProviderRequest): Promise<CollectedCompletion> {
  let text = '';
  let reasoning = '';
  const toolCalls: ToolCall[] = [];
  let usage: Usage | undefined;
  let finishReason: string | undefined;
  for await (const delta of streamProvider(adapter, request)) {
    if (delta.type === 'text') text += delta.delta;
    else if (delta.type === 'reasoning') reasoning += delta.delta;
    else if (delta.type === 'tool_call') toolCalls.push(delta.call);
    else if (delta.type === 'usage') usage = delta.usage;
    else if (delta.type === 'done') finishReason = delta.finishReason;
  }
  return { text, reasoning, toolCalls, usage, finishReason };
}

export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage {
  return {
    inputTokens: (a?.inputTokens ?? 0) + (b?.inputTokens ?? 0),
    outputTokens: (a?.outputTokens ?? 0) + (b?.outputTokens ?? 0),
    totalTokens: (a?.totalTokens ?? 0) + (b?.totalTokens ?? 0),
    cachedTokens: (a?.cachedTokens ?? 0) + (b?.cachedTokens ?? 0) || undefined,
  };
}

export type { ProviderAdapter, ProviderDelta };
