import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { McpManager } from '../src/core/mcp.js';
import { setupTestEnv } from './helpers.js';

const mockServerSource = [
  "let buffer = '';",
  "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
  'const tools = [',
  "  { name: 'echo', description: 'Echo text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: true, title: 'Echo tool' } },",
  "  { name: 'make_image', description: 'Return an image', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },",
  "  { name: 'mutate', description: 'Mutating action', inputSchema: { type: 'object', properties: {} } },",
  '];',
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => {",
  '  buffer += chunk;',
  "  let idx; while ((idx = buffer.indexOf('\\n')) >= 0) {",
  '    const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1);',
  '    if (!line) continue;',
  '    let msg; try { msg = JSON.parse(line); } catch { continue; }',
  "    if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'mock-mcp', version: '1.0.0' } } }); }",
  "    else if (msg.method === 'tools/list') { send({ jsonrpc: '2.0', id: msg.id, result: { tools } }); }",
  "    else if (msg.method === 'tools/call') {",
  '      const { name, arguments: args } = msg.params;',
  "      if (name === 'echo') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo: ' + args.text }], structuredContent: { length: String(args.text).length } } });",
  "      else if (name === 'make_image') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'image follows' }, { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', mimeType: 'image/png' }] } });",
  "      else if (name === 'mutate') send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'mutation failed' }] } });",
  '      else send({ jsonrpc: \'2.0\', id: msg.id, error: { code: -32601, message: \'unknown tool\' } });',
  '    }',
  '  }',
  '});',
].join('\n');

describe('MCP stdio client', () => {
  const managers: McpManager[] = [];
  afterEach(() => {
    while (managers.length) managers.pop()!.closeAll();
  });

  it('initializes a stdio server, lists tools with annotations and calls them with text and image results', async () => {
    const env = setupTestEnv();
    try {
      const script = path.join(env.root, 'mock-mcp-server.mjs');
      fs.writeFileSync(script, mockServerSource, 'utf8');
      const manager = new McpManager();
      managers.push(manager);
      const servers = { mock: { command: process.execPath, args: [script], enabled: true } };
      const { tools, errors } = await manager.getToolDefinitions(servers);
      expect(errors).toEqual([]);
      expect(tools.map((t) => t.name)).toEqual(['mcp__mock__echo', 'mcp__mock__make_image', 'mcp__mock__mutate']);
      const echo = tools.find((t) => t.name === 'mcp__mock__echo')!;
      expect(echo.category).toBe('read');
      expect(echo.title).toBe('Echo tool');
      expect(tools.find((t) => t.name === 'mcp__mock__mutate')!.category).toBe('exec');
      const ctx = {} as never;
      const echoed = await echo.execute({ text: 'привет' }, ctx);
      expect(echoed.ok).toBe(true);
      expect(echoed.output).toContain('echo: привет');
      expect(echoed.output).toContain('structuredContent');
      const imageResult = await tools.find((t) => t.name === 'mcp__mock__make_image')!.execute({}, ctx);
      expect(imageResult.ok).toBe(true);
      expect(imageResult.media?.[0]?.type).toBe('image');
      const imagePart = imageResult.media?.[0];
      if (imagePart?.type === 'image') {
        expect(imagePart.path && fs.existsSync(imagePart.path)).toBe(true);
        expect(fs.readFileSync(imagePart.path!).subarray(0, 4).toString('hex')).toBe('89504e47');
      }
      const failing = await tools.find((t) => t.name === 'mcp__mock__mutate')!.execute({}, ctx);
      expect(failing.ok).toBe(false);
      expect(failing.output).toContain('mutation failed');

      const inspected = await manager.inspect(servers);
      expect(inspected[0]).toMatchObject({ id: 'mock', ok: true });
      expect(inspected[0].tools?.map((t) => t.name)).toContain('echo');
    } finally {
      env.cleanup();
    }
  });

  it('reports actionable errors for a missing server executable', async () => {
    const env = setupTestEnv();
    try {
      const manager = new McpManager();
      managers.push(manager);
      const { tools, errors } = await manager.getToolDefinitions({ broken: { command: 'codeskal-command-that-does-not-exist-xyz', args: [], enabled: true } });
      expect(tools).toEqual([]);
      expect(errors.length).toBe(1);
      expect(errors[0]).toContain('broken');
    } finally {
      env.cleanup();
    }
  });
});
