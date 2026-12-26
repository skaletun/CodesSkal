import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, loadStoredConfig, saveConfig } from './config.js';
import type { McpServerConfig } from './types.js';
import { isPathInside, resolveWithin, writeFileAtomic } from './util.js';

export type ExtensionScope = 'project' | 'global';
export type ExtensionKind = 'skill' | 'plugin' | 'mcp' | 'tool';

export function extensionRoot(cwd: string, scope: ExtensionScope): string {
  const root = scope === 'global' ? getHomeDir() : path.join(cwd, '.codeskal');
  if (scope === 'project') {
    fs.mkdirSync(root, { recursive: true });
    if (!isPathInside(fs.realpathSync(cwd), fs.realpathSync(root))) throw new Error('Папка .codeskal находится вне рабочей папки.');
  }
  return root;
}

export function extensionId(id: string): string {
  if (!/^[a-z][a-z0-9-]{0,59}$/.test(id) || id === 'constructor' || id === 'prototype'
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)) {
    throw new Error('Укажите id латиницей: строчная буква, затем буквы, цифры или дефисы.');
  }
  return id;
}

export function extensionFolder(root: string, kind: 'skill' | 'plugin', id: string): string {
  const parent = path.join(root, kind === 'skill' ? 'skills' : 'plugins');
  fs.mkdirSync(parent, { recursive: true });
  if (!isPathInside(fs.realpathSync(root), fs.realpathSync(parent))) throw new Error('Папка расширений находится вне выбранной области.');
  return resolveWithin(parent, extensionId(id));
}

export function populateExtension(folder: string, write: () => void): void {
  try {
    fs.mkdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Расширение уже существует: ${folder}. Для изменений отредактируйте его файлы.`);
    throw error;
  }
  try {
    write();
  } catch (error) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

export function registerMcpServer(cwd: string, scope: ExtensionScope, id: string, server: McpServerConfig): string {
  extensionId(id);
  if (scope === 'global') {
    const config = loadStoredConfig();
    if (Object.hasOwn(config.mcpServers, id)) throw new Error(`MCP-сервер «${id}» уже настроен.`);
    config.mcpServers[id] = server;
    saveConfig(config);
    return path.join(getHomeDir(), 'config.json');
  }
  const root = extensionRoot(cwd, scope);
  const file = path.join(root, 'mcp.json');
  let json: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('mcp.json должен быть обычным файлом.');
    json = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('Некорректный формат mcp.json.');
  }
  const servers = 'mcpServers' in json ? json.mcpServers : json;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Некорректный список серверов в mcp.json.');
  if (Object.hasOwn(servers, id)) throw new Error(`MCP-сервер «${id}» уже есть в настройках проекта.`);
  const rootJson = 'mcpServers' in json ? json : {};
  writeFileAtomic(file, JSON.stringify({ ...rootJson, mcpServers: { ...servers, [id]: server } }, null, 2) + '\n');
  return file;
}

const stdioServer = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

// Keep stdout for MCP frames. Logs from the tool go to stderr.
console.log = console.info = console.debug = (...args) => console.error(...args);
const descriptor = path.join(__dirname, 'tool.json');
const handlerFile = path.join(__dirname, 'handler.cjs');
const readTool = () => JSON.parse(fs.readFileSync(descriptor, 'utf8'));
const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const send = (json) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...json }) + '\n');
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', async (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!request || !Object.hasOwn(request, 'id')) return;
  const { id, method, params = {} } = request;
  try {
    if (method === 'initialize') {
      const { protocolVersion } = params;
      send({ id, result: {
        protocolVersion: supported.includes(protocolVersion) ? protocolVersion : supported[0],
        capabilities: { tools: {} },
        serverInfo: { name: readTool().name, version: '1.0.0' },
      } });
    } else if (method === 'ping') {
      send({ id, result: {} });
    } else if (method === 'tools/list') {
      send({ id, result: { tools: [readTool()] } });
    } else if (method === 'tools/call') {
      if (params.name !== readTool().name) {
        send({ id, error: { code: -32602, message: 'Unknown tool: ' + params.name } });
        return;
      }
      delete require.cache[require.resolve(handlerFile)];
      const execute = require(handlerFile);
      const value = await execute(params.arguments ?? {});
      const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
      send({ id, result: { content: [{ type: 'text', text }] } });
    } else {
      send({ id, error: { code: -32601, message: 'Unsupported method: ' + method } });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (method === 'tools/call') send({ id, result: { isError: true, content: [{ type: 'text', text: message }] } });
    else send({ id, error: { code: -32603, message } });
  }
});
`.trimStart();

export function createExtensionFiles(cwd: string, input: {
  kind: ExtensionKind;
  scope: ExtensionScope;
  id: string;
  name: string;
  description: string;
  instructions?: string;
  inputSchema?: Record<string, unknown>;
  handler?: string;
}): { folder: string; files: string[]; serverId?: string } {
  const { kind, id, scope, name, description, instructions, inputSchema, handler } = input;
  extensionId(id);
  if (!name.trim() || !description.trim()) throw new Error('Укажите имя и назначение расширения.');
  if (kind === 'skill' && !instructions?.trim()) throw new Error('Для навыка нужны инструкции.');
  if (inputSchema && inputSchema.type !== 'object') throw new Error('input_schema должен описывать объект с аргументами.');
  const folder = extensionFolder(extensionRoot(cwd, scope), kind === 'skill' ? 'skill' : 'plugin', id);
  const files: Record<string, string> = {};
  const mcp = kind === 'mcp' || kind === 'tool';
  if (kind === 'skill') {
    files['SKILL.md'] = `---\nname: ${id}\ndescription: ${JSON.stringify(description.trim().replace(/\s+/g, ' '))}\n---\n\n${instructions!.trim()}\n`;
  } else {
    files['plugin.json'] = JSON.stringify({ id, name, version: '1.0.0', description }, null, 2) + '\n';
    if (instructions?.trim()) files['INSTRUCTIONS.md'] = instructions.trim() + '\n';
    if (mcp) {
      files['.mcp.json'] = JSON.stringify({ mcpServers: {
        [id]: { transport: 'stdio', command: '${CODESKAL_NODE}', args: ['${CODESKAL_PLUGIN_ROOT}/server.cjs'] },
      } }, null, 2) + '\n';
      files['server.cjs'] = stdioServer;
      files['tool.json'] = JSON.stringify({
        name: id, description,
        inputSchema: inputSchema ?? { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      }, null, 2) + '\n';
      files['handler.cjs'] = (handler?.trim() || 'module.exports = ({ text }) => String(text ?? "");') + '\n';
    }
  }
  populateExtension(folder, () => {
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(folder, file), content, { flag: 'wx' });
  });
  return { folder, files: Object.keys(files), ...(mcp ? { serverId: id } : {}) };
}
