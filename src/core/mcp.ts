import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AudioPart, ImagePart, McpServerConfig, ToolResult } from './types.js';
import type { ToolDefinition } from './tools/types.js';
import { artifactsDir, getHomeDir } from './config.js';
import { mimeForExtension, slugify, truncate, uid } from './util.js';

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

class McpClient {
  readonly id: string;
  readonly config: McpServerConfig;
  readonly signature: string;
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private buffer = '';
  private ready = false;
  private closed = false;
  private initPromise?: Promise<void>;
  private stderrTail = '';
  tools: McpToolInfo[] = [];

  constructor(id: string, config: McpServerConfig) {
    this.id = id;
    this.config = config;
    this.signature = JSON.stringify(config);
    const command = config.command;
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    this.proc = spawn(command, config.args ?? [], {
      cwd: config.cwd ? path.resolve(getHomeDir(), config.cwd) : undefined,
      env: { ...process.env, ...(config.env ?? {}) },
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
    this.proc.on('error', (error) => this.failAll(new Error(`MCP-сервер «${id}»: ${error.message}`)));
    this.proc.on('exit', (code) => {
      this.closed = true;
      this.failAll(new Error(`MCP-сервер «${id}» завершился (код ${code ?? '—'}). ${this.stderrTail.trim().slice(-300)}`.trim()));
    });
  }

  private failAll(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private onData(chunk: string): void {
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
        this.pending.delete(Number(message.id));
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message || `MCP error ${message.error.code}`));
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

  request(method: string, params: Record<string, unknown> | undefined, timeoutMs = 30_000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error(`MCP-сервер «${this.id}» не запущен.`));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP-сервер «${this.id}» не ответил на ${method} за ${Math.round(timeoutMs / 1000)} с.${this.stderrTail.trim() ? ` ${this.stderrTail.trim().slice(-250)}` : ''}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  async ensureInitialized(): Promise<void> {
    if (this.ready) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.request(
          'initialize',
          {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'CodesSkal', version: '0.1.0' },
          },
          15_000,
        );
        this.notify('notifications/initialized');
        this.ready = true;
      })();
      try {
        await this.initPromise;
      } catch (error) {
        this.initPromise = undefined;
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

  async callTool(name: string, args: Record<string, unknown>): Promise<{ content?: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }> {
    await this.ensureInitialized();
    return (await this.request('tools/call', { name, arguments: args }, 180_000)) as {
      content?: Array<Record<string, unknown>>;
      structuredContent?: unknown;
      isError?: boolean;
    };
  }

  close(): void {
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

function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 52);
}

export class McpManager {
  private clients = new Map<string, McpClient>();

  private async client(serverId: string, config: McpServerConfig): Promise<McpClient> {
    const existing = this.clients.get(serverId);
    if (existing && existing.signature === JSON.stringify(config)) return existing;
    if (existing) existing.close();
    const client = new McpClient(serverId, config);
    this.clients.set(serverId, client);
    return client;
  }

  async getToolDefinitions(servers: Record<string, McpServerConfig>): Promise<{ tools: ToolDefinition[]; errors: string[] }> {
    const tools: ToolDefinition[] = [];
    const errors: string[] = [];
    for (const [serverId, config] of Object.entries(servers)) {
      if (!config || config.enabled === false || !config.command) continue;
      try {
        const client = await this.client(serverId, config);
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
                const result = await this.callTool(serverId, tool.name, args);
                return result;
              } catch (error) {
                return { ok: false, output: `MCP ${serverId}/${tool.name}: ${(error as Error).message}` };
              }
            },
          });
        }
      } catch (error) {
        errors.push(`MCP «${serverId}»: ${(error as Error).message}`);
      }
    }
    return { tools, errors };
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
    const client = this.clients.get(serverId);
    if (!client) return { ok: false, output: `MCP-сервер «${serverId}» не подключён.` };
    const result = await client.callTool(toolName, args);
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

  async inspect(servers: Record<string, McpServerConfig>): Promise<Array<{ id: string; ok: boolean; tools?: Array<{ name: string; description?: string }>; error?: string }>> {
    const out: Array<{ id: string; ok: boolean; tools?: Array<{ name: string; description?: string }>; error?: string }> = [];
    for (const [id, config] of Object.entries(servers)) {
      if (!config?.command) {
        out.push({ id, ok: false, error: 'Не указана команда запуска.' });
        continue;
      }
      try {
        const client = await this.client(id, { ...config, enabled: true });
        const tools = await client.listTools();
        out.push({ id, ok: true, tools: tools.map((t) => ({ name: t.name, description: t.description })) });
      } catch (error) {
        out.push({ id, ok: false, error: (error as Error).message });
      }
    }
    return out;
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
