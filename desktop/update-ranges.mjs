import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { matchesUpdateRange, UpdateError } from './update-state.mjs';

const chunkSize = 4 * 1024 * 1024;
const maxAttempts = 2;

export async function* downloadRange(fetchAsset, url, start, end, signal, timeoutMs = 12_000) {
  for (let offset = start; offset <= end; offset += chunkSize) {
    yield await downloadChunk(fetchAsset, url, offset, Math.min(end, offset + chunkSize - 1), signal, timeoutMs);
  }
}

async function downloadChunk(fetchAsset, url, start, end, signal, timeoutMs) {
  const range = `bytes=${start}-${end}`;
  const length = end - start + 1;

  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      const response = await fetchAsset(url.href, {
        headers: { Range: range },
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
      const headers = { 'content-range': response.headers.get('content-range') };
      if (!response.body || !matchesUpdateRange(range, response.status, headers)) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 408 || response.status === 429 || response.status >= 500) {
          throw new Error(`HTTP ${response.status}`);
        }
        throw new UpdateError('delta-unavailable');
      }

      // Commit a chunk only after the entire response has been read. Retrying a
      // partially received chunk must never duplicate bytes in the installer.
      const buffer = Buffer.allocUnsafe(length);
      let offset = 0;
      for await (const data of response.body) {
        if (offset + data.byteLength > length) throw new UpdateError('delta-unavailable');
        buffer.set(data, offset);
        offset += data.byteLength;
      }
      if (offset !== length) throw new Error('Incomplete update range');
      return buffer;
    } catch (error) {
      if (error instanceof UpdateError) throw error;
      if (attempt === maxAttempts || signal.aborted) throw new UpdateError('delta-unavailable', error);
    }
  }
}

// Let electron-updater keep planning and verifying the reconstructed installer.
// Use bounded fetches for the range requests, including their response bodies.
export function enableRangeDownloads(executor, fetchAsset, timeoutMs = 12_000) {
  const createRequest = executor.createRequest.bind(executor);
  executor.createRequest = (options, receive) => {
    const range = options.headers?.range ?? options.headers?.Range;
    if (!range) return createRequest(options, receive);

    const controller = new AbortController();
    const request = new EventEmitter();
    request.abort = () => controller.abort();
    request.end = () => {
      const bounds = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(bounds?.[1]);
      const end = Number(bounds?.[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
        request.emit('error', new UpdateError('delta-unavailable'));
        return;
      }
      const authority = options.hostname + (options.port ? `:${options.port}` : '');
      const url = new URL(`${options.protocol}//${authority}${options.path}`);
      const response = Readable.from(downloadRange(fetchAsset, url, start, end, controller.signal, timeoutMs), { objectMode: false });
      response.statusCode = 206;
      receive(response);
    };
    return request;
  };
}
