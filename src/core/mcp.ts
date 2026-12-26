import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AudioPart, ImagePart, McpServerConfig, ToolResult } from './types.js';
import type { ToolDefinition } from './tools/types.js';
import { artifactsDir, getHomeDir } from './config.js';
import { mcpAuthorizationHeader } from './mcp-oauth.js';
import { mimeForExtension, slugify, truncate, uid } from './util.js';

const MCP_PROTOCOL_VERSION = '2025-06-18';

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
  params?: unknown;
}

interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

interface ToolCallResult {
  content?: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
}

export type McpTransport = 'stdio' | 'streamable-http' | 'sse';

export function mcpTransport(config: McpServerConfig): McpTransport {
  if (config.transport === 'sse') return 'sse';
  if (config.transport === 'streamable-http' || config.transport === ('http' as McpTransport)) return 'streamable-http';
  if (config.transport === 'stdio') return 'stdio';
  return config.url && !config.command ? 'streamable-http' : 'stdio';
}

function isUsableServer(config: McpServerConfig | undefined): config is McpServerConfig {
  if (!config || config.enabled === false) return false;
  return mcpTransport(config) === 'stdio' ? Boolean(config.command?.trim()) : Boolean(config.url?.trim());
}

function rpcFailure(message: JsonRpcResponse): Error {
  return new Error(message.error?.message || `MCP error ${message.error?.code ?? 'unknown'}`);
}

type PendingRpc = Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>;

function enqueueRpc(pending: PendingRpc, id: number, timeoutMs: number, timeoutError: () => Error,
  signal: AbortSignal | undefined, send: () => void, cancel: () => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const cleanup = () => {
      pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const entry = {
      resolve: (value: unknown) => { cleanup(); resolve(value); },
      reject: (error: unknown) => { cleanup(); reject(error); },
    };
    const onAbort = () => { entry.reject(signal?.reason); cancel(); };
    const timer = setTimeout(() => { entry.reject(timeoutError()); cancel(); }, timeoutMs);
    pending.set(id, entry);
    signal?.addEventListener('abort', onAbort, { once: true });
    try { send(); } catch (error) { entry.reject(error); }
  });
}

function setHeader(headers: Record<string, string>, name: string, value: string): void {
  for (const key of Object.keys(headers)) if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
  headers[name] = value;
}

async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event = 'message';
  let dataLines: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          if (dataLines.length) yield { event, data: dataLines.join('\n') };
          event = 'message';
          dataLines = [];
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon >= 0 ? line.slice(0, colon) : line;
        let fieldValue = colon >= 0 ? line.slice(colon + 1) : '';
        if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);
        if (field === 'event') event = fieldValue;
        else if (field === 'data') dataLines.push(fieldValue);
      }
    }
    if (dataLines.length) yield { event, data: dataLines.join('\n') };
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

function headersWithAuth(base: Record<string, string>, authorization: string | undefined, extra: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) headers[key] = expandRuntimeVars(String(value));
  if (authorization) setHeader(headers, 'authorization', authorization);
  for (const [key, value] of Object.entries(extra)) setHeader(headers, key, value);
  return headers;
}

/** Expand ${ENV_VAR} placeholders used by plugin and registry MCP manifests. */
function expandRuntimeVars(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => process.env[name] ?? (name === 'CODESKAL_NODE' ? process.execPath : match));
}

abstract class McpClientBase {
  readonly id: string;
  readonly config: McpServerConfig;
  readonly signature: string;
  tools: McpToolInfo[] = [];
  protected ready = false;
  protected initialized = false;
  protected closed = false;
  protected initPromise?: Promise<void>;

  constructor(id: string, config: McpServerConfig) {
    this.id = id;
    this.config = config;
    this.signature = JSON.stringify(config);
  }

  /** Called once before initialize; legacy SSE opens its long-lived event stream here. */
  protected async prepare(): Promise<void> { /* stdio and streamable HTTP need no preparation */ }
  abstract request(method: string, params: Record<string, unknown> | undefined, timeoutMs?: number, signal?: AbortSignal): Promise<unknown>;
  abstract notify(method: string, params?: Record<string, unknown>): Promise<void> | void;
  abstract close(): void;

  get isClosed(): boolean { return this.closed; }

  async ensureInitialized(): Promise<void> {
    if (this.ready) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.prepare();
        await this.request(
          'initialize',
          {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'CodesSkal', version: '0.9.12' },
          },
          15_000,
        );
        await this.notify('notifications/initialized');
        this.initialized = true;
        this.ready = true;
      })();
      try {
        await this.initPromise;
      } catch (error) {
        this.initPromise = undefined;
        this.close();
        throw error;
      }
    } else {
      await this.initPromise;
    }
  }

  async listTools(): Promise<McpToolInfo[]> {
    await this.ensureInitialized();
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = (await this.request('tools/list', cursor ? { cursor } : {}, 20_000)) as { tools?: McpToolInfo[]; nextCursor?: string };
      tools.push(...(result.tools ?? []));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    this.tools = tools;
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolCallResult> {
    await this.ensureInitialized();
    signal?.throwIfAborted();
    return (await this.request('tools/call', { name, arguments: args }, 180_000, signal)) as ToolCallResult;
  }
}

class StdioMcpClient extends McpClientBase {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending: PendingRpc = new Map();
  private buffer = '';
  private stderrTail = '';

  constructor(id: string, config: McpServerConfig) {
    super(id, config);
    const command = expandRuntimeVars(config.command ?? '');
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    this.proc = spawn(command, (config.args ?? []).map(expandRuntimeVars), {
      cwd: config.cwd ? path.resolve(getHomeDir(), expandRuntimeVars(config.cwd)) : undefined,
      env: { ...process.env, ...Object.fromEntries(Object.entries(config.env ?? {}).map(([key, value]) => [key, expandRuntimeVars(String(value))])) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: useShell,
    }) as ChildProcessWithoutNullStreams;
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-1500);
    });
    const processError = (error: Error) => {
      this.failAll(new Error(`MCP-сервер «${id}»: ${error.message}`));
      this.close();
    };
    this.proc.on('error', processError);
    this.proc.stdin.on('error', processError);
    this.proc.on('exit', (code) => {
      this.closed = true;
      this.failAll(new Error(`MCP-сервер «${id}» завершился (код ${code ?? '—'}). ${this.stderrTail.trim().slice(-300)}`.trim()));
    });
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
  }

  private onData(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      // Some servers still emit Content-Length framed messages; handle both.
      if (line.toLowerCase().startsWith('content-length:')) continue;
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (message.id !== undefined && this.pending.has(Number(message.id))) {
        const entry = this.pending.get(Number(message.id))!;
        if (message.error) entry.reject(rpcFailure(message));
        else entry.resolve(message.result);
      } else if (message.id !== undefined && message.method) {
        // Server-to-client request: answer minimally so it does not block.
        if (message.method === 'ping') this.write({ jsonrpc: '2.0', id: message.id, result: {} });
        else if (message.method === 'roots/list') this.write({ jsonrpc: '2.0', id: message.id, result: { roots: [] } });
        else this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
      }
    }
  }

  private write(payload: unknown): void {
    if (this.closed) throw new Error(`MCP-сервер «${this.id}» не запущен.`);
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method: string, params: Record<string, unknown> | undefined, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(`MCP-сервер «${this.id}» не запущен.`));
    const id = this.nextId++;
    return enqueueRpc(this.pending, id, timeoutMs,
      () => new Error(`MCP-сервер «${this.id}» не ответил на ${method} за ${Math.round(timeoutMs / 1000)} с.${this.stderrTail.trim() ? ` ${this.stderrTail.trim().slice(-250)}` : ''}`),
      signal, () => this.write({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }), () => {
        if (method === 'initialize') return;
        try { this.notify('notifications/cancelled', { requestId: id }); } catch { /* the transport already closed */ }
      });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('MCP-клиент закрыт.'));
    try {
      this.proc.stdin.end();
      this.proc.kill();
    } catch {
      // ignore
    }
  }
}

/** MCP Streamable HTTP transport (2025-03-26 / 2025-06-18): JSON or SSE response per POST, optional Mcp-Session-Id. */
class HttpMcpClient extends McpClientBase {
  private nextId = 1;
  private sessionId?: string;

  private async headers(extra: Record<string, string>): Promise<Record<string, string>> {
    let authorization: string | undefined;
    try {
      authorization = await mcpAuthorizationHeader(this.id, this.config);
    } catch {
      // auth resolution errors surface as HTTP 401 below
    }
    const conditional: Record<string, string> = { ...extra };
    if (this.sessionId) setHeader(conditional, 'mcp-session-id', this.sessionId);
    if (this.initialized) setHeader(conditional, 'mcp-protocol-version', MCP_PROTOCOL_VERSION);
    return headersWithAuth(this.config.headers ?? {}, authorization, conditional);
  }

  private async post(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal, onSent?: () => void): Promise<unknown> {
    const url = this.config.url ? expandRuntimeVars(this.config.url) : this.config.url;
    if (!url) throw new Error(`MCP «${this.id}»: не указан url.`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      const headers = await this.headers({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' });
      requestSignal.throwIfAborted();
      onSent?.();
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: requestSignal,
      });
      const sid = response.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        const authHint = response.status === 401 ? ' Проверьте Bearer-токен или выполните OAuth-вход в настройках MCP.' : '';
        throw new Error(`MCP-сервер «${this.id}» ответил HTTP ${response.status}.${authHint}${body.trim() ? ` ${body.trim().slice(0, 220)}` : ''}`);
      }
      if (payload.id === undefined || response.status === 202) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        return undefined;
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('text/event-stream') && response.body) {
        for await (const event of sseEvents(response.body)) {
          if (event.event !== 'message' && event.event !== '') continue;
          let data: unknown;
          try { data = JSON.parse(event.data); } catch { continue; }
          const messages = Array.isArray(data) ? data as JsonRpcResponse[] : [data as JsonRpcResponse];
          const match = messages.find((m) => m && m.id === payload.id);
          if (match) {
            controller.abort();
            if (match.error) throw rpcFailure(match);
            return match.result;
          }
        }
        throw new Error(`MCP-сервер «${this.id}» закрыл SSE-поток без ответа на ${String(payload.method)}.`);
      }
      const text = await response.text();
      if (!text.trim()) return undefined;
      let data: unknown;
      try { data = JSON.parse(text); } catch { throw new Error(`MCP-сервер «${this.id}» вернул некорректный JSON на ${String(payload.method)}.`); }
      const messages = Array.isArray(data) ? data as JsonRpcResponse[] : [data as JsonRpcResponse];
      const match = messages.find((m) => m && m.id === payload.id);
      if (match?.error) throw rpcFailure(match);
      return match?.result;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if ((error as Error).name === 'AbortError') throw new Error(`MCP-сервер «${this.id}» не ответил на ${String(payload.method)} за ${Math.round(timeoutMs / 1000)} с.`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async request(method: string, params: Record<string, unknown> | undefined, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const id = this.nextId++;
    let sent = false;
    try {
      return await this.post({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }, timeoutMs, signal, () => { sent = true; });
    } catch (error) {
      if (sent && signal?.aborted) void this.notify('notifications/cancelled', { requestId: id }).catch(() => undefined);
      throw error;
    }
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    await this.post({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }, 15_000);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.sessionId && this.config.url) {
      const sessionId = this.sessionId;
      void this.headers({}).then((headers) => fetch(this.config.url!, { method: 'DELETE', headers: { ...headers, 'mcp-session-id': sessionId }, signal: AbortSignal.timeout(1500) })).catch(() => undefined);
    }
  }
}

/** Legacy MCP HTTP+SSE transport: long-lived GET SSE stream announces a POST endpoint via `event: endpoint`. */
class SseMcpClient extends McpClientBase {
  private nextId = 1;
  private abort = new AbortController();
  private endpoint?: string;
  private pending: PendingRpc = new Map();
  private started = false;
  private endpointReady?: Promise<void>;
  private resolveEndpoint?: () => void;
  private rejectEndpoint?: (error: Error) => void;

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
  }

  private async headers(extra: Record<string, string>): Promise<Record<string, string>> {
    let authorization: string | undefined;
    try { authorization = await mcpAuthorizationHeader(this.id, this.config); } catch { /* handled by HTTP status */ }
    return headersWithAuth(this.config.headers ?? {}, authorization, extra);
  }

  protected async prepare(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const url = this.config.url ? expandRuntimeVars(this.config.url) : this.config.url;
    if (!url) throw new Error(`MCP «${this.id}»: не указан url.`);
    this.endpointReady = new Promise<void>((resolve, reject) => { this.resolveEndpoint = resolve; this.rejectEndpoint = reject; });
    const timer = setTimeout(() => this.rejectEndpoint?.(new Error(`MCP SSE «${this.id}» не прислал endpoint за 15 с.`)), 15_000);
    const connect = async () => {
      const response = await fetch(url, { method: 'GET', headers: await this.headers({ accept: 'text/event-stream' }), signal: this.abort.signal });
      if (!response.ok) throw new Error(`MCP SSE «${this.id}» ответил HTTP ${response.status}.`);
      if (!response.body) throw new Error(`MCP SSE «${this.id}» не прислал поток событий.`);
      void this.consume(response.body);
    };
    try { await Promise.all([this.endpointReady, connect()]); } finally { clearTimeout(timer); }
  }

  private async consume(body: ReadableStream<Uint8Array>): Promise<void> {
    try {
      for await (const event of sseEvents(body)) {
        if (event.event === 'endpoint') {
          try {
            this.endpoint = new URL(event.data.trim(), this.config.url).toString();
            this.resolveEndpoint?.();
          } catch (error) {
            this.rejectEndpoint?.(error as Error);
          }
          continue;
        }
        if (event.event !== 'message' && event.event !== '') continue;
        let message: JsonRpcResponse;
        try { message = JSON.parse(event.data) as JsonRpcResponse; } catch { continue; }
        if (message.id === undefined) continue;
        if (this.pending.has(Number(message.id))) {
          const entry = this.pending.get(Number(message.id))!;
          if (message.error) entry.reject(rpcFailure(message));
          else entry.resolve(message.result);
        } else if (message.method) {
          // Respond to server-initiated pings through the POST endpoint.
          if (message.method === 'ping') void this.post({ jsonrpc: '2.0', id: message.id, result: {} }).catch(() => undefined);
        }
      }
      if (!this.closed) {
        const error = new Error(`MCP SSE-поток «${this.id}» закрыт сервером.`);
        this.rejectEndpoint?.(error);
        this.failAll(error);
        this.close();
      }
    } catch (error) {
      if (!this.closed) {
        this.rejectEndpoint?.(error as Error);
        this.failAll(error as Error);
        this.close();
      }
    }
  }

  private async post(payload: Record<string, unknown>): Promise<ToolCallResult | undefined> {
    if (!this.endpoint) throw new Error(`MCP SSE «${this.id}» ещё не готов.`);
    const response = await fetch(this.endpoint, { method: 'POST', headers: await this.headers({ 'content-type': 'application/json', accept: 'application/json' }), body: JSON.stringify(payload), signal: this.abort.signal });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`MCP SSE «${this.id}»: POST ${response.status}. ${text.trim().slice(0, 200)}`);
    }
    if (response.status === 202) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      return undefined;
    }
    const text = await response.text();
    if (!text.trim()) return undefined;
    const data = JSON.parse(text) as JsonRpcResponse;
    if (data.error) throw rpcFailure(data);
    return data.result as ToolCallResult | undefined;
  }

  request(method: string, params: Record<string, unknown> | undefined, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(`MCP-клиент «${this.id}» закрыт.`));
    const id = this.nextId++;
    return enqueueRpc(this.pending, id, timeoutMs,
      () => new Error(`MCP SSE «${this.id}» не ответил на ${method} за ${Math.round(timeoutMs / 1000)} с.`),
      signal, () => {
        const payload = { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };
        void this.post(payload).then((direct) => {
          if (direct !== undefined) this.pending.get(id)?.resolve(direct);
        }, (error) => this.pending.get(id)?.reject(error));
      }, () => {
        if (method !== 'initialize') void this.notify('notifications/cancelled', { requestId: id }).catch(() => undefined);
      });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    await this.post({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    this.failAll(new Error('MCP SSE-клиент закрыт.'));
  }
}

function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 52);
}

function clientKey(serverId: string, workspace: string, inspection = false): string {
  return JSON.stringify([workspace, serverId, inspection]);
}

export class McpManager {
  private clients = new Map<string, McpClientBase>();

  private client(key: string, serverId: string, config: McpServerConfig): McpClientBase {
    const existing = this.clients.get(key);
    if (existing && !existing.isClosed && existing.signature === JSON.stringify(config)) return existing;
    if (existing) existing.close();
    let client: McpClientBase;
    const transport = mcpTransport(config);
    if (transport === 'streamable-http') client = new HttpMcpClient(serverId, config);
    else if (transport === 'sse') client = new SseMcpClient(serverId, config);
    else client = new StdioMcpClient(serverId, config);
    this.clients.set(key, client);
    return client;
  }

  async getToolDefinitions(servers: Record<string, McpServerConfig>, workspace = ''): Promise<{ tools: ToolDefinition[]; errors: string[]; unavailable: string[] }> {
    const tools: ToolDefinition[] = [];
    const errors: string[] = [];
    const unavailable: string[] = [];
    for (const [serverId, config] of Object.entries(servers)) {
      if (!isUsableServer(config)) continue;
      try {
        const client = this.client(clientKey(serverId, workspace), serverId, config);
        const list = await client.listTools();
        const serverPart = slugify(serverId).replace(/-/g, '_').slice(0, 24);
        for (const tool of list) {
          const exposedName = `mcp__${serverPart}__${sanitizeToolName(tool.name)}`;
          const readOnly = tool.annotations?.readOnlyHint === true;
          tools.push({
            name: exposedName,
            description: `[MCP ${serverId}] ${tool.description ?? tool.name}`,
            parameters: tool.inputSchema ?? { type: 'object', properties: {} },
            category: readOnly ? 'read' : 'exec',
            title: tool.annotations?.title || tool.name,
            execute: async (args, ctx) => {
              try {
                return await this.callTool(serverId, tool.name, args, workspace, ctx?.signal);
              } catch (error) {
                return { ok: false, output: `MCP ${serverId}/${tool.name}: ${(error as Error).message}` };
              }
            },
          });
        }
      } catch (error) {
        unavailable.push(serverId);
        errors.push(`MCP «${serverId}»: ${(error as Error).message}`);
      }
    }
    return { tools, errors, unavailable };
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>, workspace = '', signal?: AbortSignal): Promise<ToolResult> {
    const client = this.clients.get(clientKey(serverId, workspace));
    if (!client) return { ok: false, output: `MCP-сервер «${serverId}» не подключён.` };
    const result = await client.callTool(toolName, args, signal);
    const texts: string[] = [];
    const media: Array<ImagePart | AudioPart> = [];
    for (const item of result.content ?? []) {
      if (item.type === 'text' && typeof item.text === 'string') texts.push(item.text);
      else if (item.type === 'image' && typeof item.data === 'string') {
        const mime = String(item.mimeType ?? 'image/png');
        const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png';
        const dir = path.join(artifactsDir(), 'mcp');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${uid('mcp_')}.${ext}`);
        fs.writeFileSync(file, Buffer.from(item.data, 'base64'));
        media.push({ type: 'image', path: file, mimeType: mime, alt: `MCP ${serverId}` });
      } else if (item.type === 'audio' && typeof item.data === 'string') {
        const mime = String(item.mimeType ?? 'audio/wav');
        const ext = mime.split('/')[1]?.split(';')[0] ?? 'wav';
        const dir = path.join(artifactsDir(), 'mcp');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${uid('mcp_')}.${ext}`);
        fs.writeFileSync(file, Buffer.from(item.data, 'base64'));
        media.push({ type: 'audio', path: file, mimeType: mime, format: mime.includes('wav') ? 'wav' : 'mp3', alt: `MCP ${serverId}` });
      } else if (item.type === 'resource' && item.resource && typeof item.resource === 'object') {
        const res = item.resource as { text?: string; uri?: string; mimeType?: string; blob?: string };
        if (typeof res.text === 'string') texts.push(res.text);
        else if (res.blob && res.mimeType?.startsWith('image/')) {
          const dir = path.join(artifactsDir(), 'mcp');
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `${uid('mcp_')}.png`);
          fs.writeFileSync(file, Buffer.from(res.blob, 'base64'));
          media.push({ type: 'image', path: file, mimeType: res.mimeType, alt: res.uri });
        } else if (res.uri) texts.push(`[resource ${res.uri}]`);
      } else if (item.type === 'resource_link' && typeof item.uri === 'string') {
        texts.push(`[resource ${item.uri}]`);
      }
    }
    if (result.structuredContent !== undefined) {
      texts.push(`structuredContent: ${JSON.stringify(result.structuredContent)}`);
    }
    let output = texts.join('\n').trim() || 'MCP-инструмент завершился без текстового вывода.';
    output = truncate(output, 48_000);
    return {
      ok: !result.isError,
      output,
      summary: `${serverId} · ${toolName}`,
      media: media.length ? media : undefined,
      metadata: { serverId, toolName, isError: !!result.isError },
    };
  }

  async inspect(servers: Record<string, McpServerConfig>, workspace = ''): Promise<Array<{ id: string; ok: boolean; tools?: Array<{ name: string; description?: string }>; error?: string }>> {
    const out: Array<{ id: string; ok: boolean; tools?: Array<{ name: string; description?: string }>; error?: string }> = [];
    for (const [id, config] of Object.entries(servers)) {
      if (!isUsableServer({ ...config, enabled: true })) {
        const transport = mcpTransport(config);
        out.push({ id, ok: false, error: transport === 'stdio' ? 'Не указана команда запуска.' : 'Не указан URL MCP-сервера.' });
        continue;
      }
      try {
        const client = this.client(clientKey(id, workspace, true), id, { ...config, enabled: true });
        const tools = await client.listTools();
        out.push({ id, ok: true, tools: tools.map((t) => ({ name: t.name, description: t.description })) });
      } catch (error) {
        out.push({ id, ok: false, error: (error as Error).message });
      }
    }
    return out;
  }

  closeServer(id: string, workspace = ''): void {
    const key = clientKey(id, workspace);
    this.clients.get(key)?.close();
    this.clients.delete(key);
  }

  closeAll(): void {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}

export function describeMcpError(id: string, error: unknown): string {
  return `MCP «${id}»: ${(error as Error).message}`;
}

// Re-export only to keep mime helper tree-shakeable for callers that format attachments.
export const mimeTypeForFile = mimeForExtension;
