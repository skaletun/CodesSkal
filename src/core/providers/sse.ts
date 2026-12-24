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
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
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
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export async function readHttpError(response: Response): Promise<string> {
  let text = '';
  try {
    text = await response.text();
  } catch {
    return `HTTP ${response.status}`;
  }
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string; detail?: string };
    const message =
      typeof parsed.error === 'string'
        ? parsed.error
        : parsed.error?.message || parsed.message || parsed.detail || text;
    return `HTTP ${response.status}: ${String(message).slice(0, 1200)}`;
  } catch {
    return `HTTP ${response.status}: ${text.replace(/\s+/g, ' ').slice(0, 800)}`;
  }
}

export function friendlyHttpHint(status: number, providerName: string): string {
  if (status === 401) return `Проверьте API-ключ ${providerName} в настройках.`;
  if (status === 403) return `Доступ запрещён провайдером ${providerName}. Проверьте ключ и регион.`;
  if (status === 404) return `Проверьте Base URL и название модели в настройках ${providerName}.`;
  if (status === 429) return `Лимит запросов ${providerName} исчерпан — подождите немного или смените модель.`;
  if (status >= 500) return `Сервер ${providerName} временно недоступен.`;
  return '';
}
