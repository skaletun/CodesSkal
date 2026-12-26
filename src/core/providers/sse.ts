export interface SseMessage {
  event?: string;
  data: string;
}

/** Incrementally parses a text/event-stream response body into messages. */
export async function* parseSse(response: Response, signal?: AbortSignal): AsyncGenerator<SseMessage> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event: string | undefined;
  let dataLines: string[] = [];
  const flush = (): SseMessage | undefined => {
    if (!dataLines.length) {
      event = undefined;
      return undefined;
    }
    const message: SseMessage = { event, data: dataLines.join('\n') };
    event = undefined;
    dataLines = [];
    return message;
  };
  const onAbort = () => {
    try {
      // reader.cancel() rejects with the stream's AbortError when the same signal
      // also aborts the underlying fetch. This detached promise must be handled,
      // otherwise Node reports an unhandled rejection and can stop the server.
      void reader.cancel().catch(() => undefined);
    } catch {
      // ignore
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const trailingCr = buffer.endsWith('\r');
      if (trailingCr) buffer = buffer.slice(0, -1);
      buffer = buffer.replace(/\r\n?/g, '\n');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line === '') {
          const msg = flush();
          if (msg) yield msg;
        } else if (line.startsWith(':')) {
          // comment / keep-alive
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''));
        } else if (line.trim().startsWith('{')) {
          // Some compatible endpoints omit the "data:" prefix.
          dataLines.push(line.trim());
        }
      }
      if (trailingCr) buffer += '\r';
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      if (buffer.trim().startsWith('data:')) dataLines.push(buffer.trim().slice(5).trim());
      else if (buffer.trim().startsWith('{')) dataLines.push(buffer.trim());
    }
    const msg = flush();
    if (msg) yield msg;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    onAbort();
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export interface ProviderHttpErrorDetails {
  status: number;
  message: string;
  code?: string;
  param?: string;
  title?: string;
  action?: string;
  raw: string;
}

/** Parse structured gateway errors (TookenClub, OpenRouter, OpenAI, LiteLLM, …), falling back to text. */
export function parseHttpErrorDetails(status: number, text: string): ProviderHttpErrorDetails {
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string; code?: unknown; type?: unknown; param?: unknown; error_code?: unknown; title?: unknown; action?: unknown } | string;
      message?: string;
      detail?: string;
      code?: unknown;
      param?: unknown;
    };
    const err = typeof parsed.error === 'object' && parsed.error ? parsed.error : undefined;
    const message = typeof parsed.error === 'string'
      ? parsed.error
      : err?.message || parsed.message || parsed.detail || (err?.title ? String(err.title) : '') || text;
    const code = String(err?.error_code ?? err?.code ?? parsed.code ?? err?.type ?? '').trim() || undefined;
    const param = String(err?.param ?? parsed.param ?? '').trim() || undefined;
    return {
      status,
      message: String(message).slice(0, 1200),
      ...(code ? { code } : {}),
      ...(param ? { param } : {}),
      ...(err?.title ? { title: String(err.title).slice(0, 200) } : {}),
      ...(err?.action ? { action: String(err.action).slice(0, 400) } : {}),
      raw: text,
    };
  } catch {
    return { status, message: text.replace(/\s+/g, ' ').trim().slice(0, 1200) || `HTTP ${status}`, raw: text };
  }
}

export async function readHttpError(response: Response): Promise<string> {
  let text = '';
  try {
    text = await response.text();
  } catch {
    return `HTTP ${response.status}`;
  }
  const details = parseHttpErrorDetails(response.status, text);
  const tags = [details.code, details.param].filter(Boolean).filter((tag) => !details.message.includes(String(tag)));
  return `HTTP ${response.status}: ${details.message}${tags.length ? ` (${tags.join(', ')})` : ''}`;
}

export function friendlyHttpHint(status: number, providerName: string): string {
  if (status === 401) return `Проверьте API-ключ ${providerName} в настройках.`;
  if (status === 403) return `Доступ запрещён провайдером ${providerName}. Проверьте ключ и регион.`;
  if (status === 404) return `Проверьте Base URL и название модели в настройках ${providerName}.`;
  if (status === 429) return `Лимит запросов ${providerName} исчерпан — подождите немного или смените модель.`;
  if (status >= 500) return `Сервер ${providerName} временно недоступен.`;
  return '';
}

const transientStatuses = new Set([408, 429, 500, 502, 503, 504, 529]);
const transientCodes = new Set(['overloaded_error', 'rate_limit_error', 'server_error', 'api_error', 'temporarily_unavailable']);
const connectionCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

class TransientProviderError extends Error {
  constructor(message: string, readonly retryAfterMs = 0) {
    super(message);
  }
}

export function incompleteProviderResponse(provider: string, reason: string): Error {
  return new TransientProviderError(`${provider}: ${reason}`);
}

export async function providerHttpError(response: Response, provider: string): Promise<Error> {
  const detail = await readHttpError(response);
  const hint = friendlyHttpHint(response.status, provider);
  const message = `${provider}: ${detail}${hint ? `\n${hint}` : ''}`;
  if (!transientStatuses.has(response.status) || /insufficient_quota|billing_hard_limit/i.test(detail)) return new Error(message);
  const retryAfter = response.headers.get('retry-after');
  const parsed = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : retryAfter ? Date.parse(retryAfter) - Date.now() : 0;
  return new TransientProviderError(message, Number.isNaN(parsed) ? 0 : Math.max(0, parsed));
}

export function providerStreamError(provider: string, data: unknown): Error {
  const error = data as { message?: string; type?: string; code?: string } | undefined;
  const message = `${provider}: ${typeof data === 'string' ? data : error?.message || 'Ошибка потока ответа'}`;
  return transientCodes.has(error?.code || error?.type || '') ? new TransientProviderError(message) : new Error(message);
}

export function providerRetryDelay(error: unknown, failures: number): number | undefined {
  if (failures >= 2) return undefined;
  if (error instanceof TransientProviderError) {
    // Let the user decide when retrying requires a longer wait.
    if (error.retryAfterMs > 10_000) return undefined;
    return Math.max(error.retryAfterMs, 400 * (failures + 1));
  }
  const direct = error as { code?: string; cause?: { code?: string; cause?: { code?: string } } } | undefined;
  if ((error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))
    || [direct?.code, direct?.cause?.code, direct?.cause?.cause?.code].some((code) => typeof code === 'string' && connectionCodes.has(code))) {
    return 400 * (failures + 1);
  }
  return undefined;
}
