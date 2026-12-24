import type {
  AgentEvent,
  AppConfig,
  Attachment,
  ChatMessage,
  FileNode,
  GitFileChange,
  GitStatus,
  LoadedContext,
  MediaProbe,
  ModeDefinition,
  PlanItem,
  PluginManifest,
  ProviderProfile,
  Session,
  SkalDeepState,
} from '../../core/types';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function parseError(response: Response): Promise<string> {
  let text = '';
  try {
    text = await response.text();
  } catch {
    return `HTTP ${response.status}`;
  }
  try {
    const data = JSON.parse(text) as { error?: string; message?: string };
    return data.error || data.message || text || `HTTP ${response.status}`;
  } catch {
    return text || `HTTP ${response.status}`;
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        ...(init?.body && !(init.body instanceof Blob) && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch (error) {
    throw new ApiError(`Нет связи с локальным сервером CodesSkal. Он запущен? (${(error as Error).message})`, 0);
  }
  if (!response.ok) throw new ApiError(await parseError(response), response.status);
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('application/json')) return (await response.json()) as T;
  return (await response.text()) as unknown as T;
}

export const getJson = <T>(path: string) => api<T>(path);
export const postJson = <T>(path: string, body: unknown = {}) => api<T>(path, { method: 'POST', body: JSON.stringify(body) });
export const putJson = <T>(path: string, body: unknown) => api<T>(path, { method: 'PUT', body: JSON.stringify(body) });
export const patchJson = <T>(path: string, body: unknown) => api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
export const deleteJson = <T>(path: string) => api<T>(path, { method: 'DELETE' });

export function mediaUrl(filePath: string): string {
  return `/api/media?path=${encodeURIComponent(filePath)}`;
}

export interface Capabilities {
  version: string;
  home: string;
  configPath: string;
  platform: string;
  arch: string;
  node: string;
  media: { available: boolean; ffmpeg: string; ffprobe: string; version?: string; error?: string };
  profiles: Array<{ id: string; ready: boolean; reason?: string }>;
  stt: { configured: boolean; model?: string };
}

export interface ConfigResponse {
  config: AppConfig;
  capabilities: Capabilities;
}

export interface ContextResponse {
  cwd: string;
  modes: ModeDefinition[];
  commands: LoadedContext['commands'];
  skills: Array<{ name: string; description: string; source: string; origin?: string; path: string }>;
  plugins: PluginManifest[];
  instructions: string[];
  mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string>; enabled?: boolean; description?: string }>;
  hookErrors: string[];
  defaults: { mode: string; provider: string; profile: ProviderProfile };
}

export interface SessionDetail {
  session: Session;
  messages: ChatMessage[];
}

export interface WorkspacesResponse {
  current: string;
  recent: string[];
  home: string;
  platform: string;
}

export interface GitDiffResponse {
  diff: string;
  file: string | null;
  staged: boolean;
}

export interface FileResponse {
  path: string;
  name: string;
  size: number;
  sizeLabel: string;
  mimeType: string;
  binary: boolean;
  truncated: boolean;
  content: string;
}

export interface TerminalResponse {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  truncated?: boolean;
  command: string;
  cwd: string;
}

export async function uploadAttachment(file: File, cwd: string, sessionId?: string): Promise<Attachment> {
  const query = new URLSearchParams({ cwd, name: file.name, sessionId: sessionId || 'new' });
  const response = await fetch(`/api/upload?${query.toString()}`, {
    method: 'POST',
    headers: { 'content-type': file.type || 'application/octet-stream' },
    body: file,
  });
  if (!response.ok) throw new ApiError(await parseError(response), response.status);
  const data = (await response.json()) as { attachment: Attachment };
  return data.attachment;
}

/** POST /api/chat/stream and dispatch SSE AgentEvents until the stream ends. */
export async function streamChat(
  body: {
    sessionId?: string;
    prompt: string;
    attachments?: Attachment[];
    cwd?: string;
    mode?: string;
    profileId?: string;
    model?: string;
  },
  onEvent: (event: AgentEvent | { type: 'stream_end' }) => void,
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch('/api/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError(`Не удалось отправить запрос: ${(error as Error).message}`, 0);
  }
  if (!response.ok) throw new ApiError(await parseError(response), response.status);
  if (!response.body) throw new ApiError('Сервер не вернул поток ответа.', 500);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const dataLines: string[] = [];
        for (const line of raw.split('\n')) {
          if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
        }
        if (!dataLines.length) continue;
        const payload = dataLines.join('\n').trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          onEvent(JSON.parse(payload) as AgentEvent | { type: 'stream_end' });
        } catch {
          // Ignore malformed keep-alive / partial payloads.
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const dataLines = buffer.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
      if (dataLines.length) {
        try {
          onEvent(JSON.parse(dataLines.join('\n')) as AgentEvent);
        } catch {
          // ignore trailing fragment
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export type { GitStatus, GitFileChange, FileNode, MediaProbe, PlanItem, Session, ChatMessage, AppConfig, Attachment, ProviderProfile, SkalDeepState };

// Client-side shapes for /api/updates/check (mirrors the server response, without importing Node modules in the web bundle).
export type UpdateChannel = 'global' | 'latest';
export interface UpdateCheckResult {
  ok: boolean;
  channel: UpdateChannel;
  branch: string;
  label: string;
  repo: string;
  currentVersion: string;
  version?: string;
  available: boolean;
  notes: string[];
  publishedAt?: string;
  commit?: string;
  downloads: Record<string, string>;
  releaseUrl?: string;
  repoUrl: string;
  htmlUrl: string;
  manifestUrl: string;
  checkedAt: string;
  error?: string;
}
