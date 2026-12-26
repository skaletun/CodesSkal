import fs from 'node:fs';
import http from 'node:http';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { McpManager } from '../src/core/mcp.js';
import { beginMcpOAuth, completeMcpOAuth } from '../src/core/mcp-oauth.js';
import { loadConfig, saveConfig } from '../src/core/config.js';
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

  it('cancels a single pending tool request without disconnecting the shared stdio server', async () => {
    const env = setupTestEnv();
    const manager = new McpManager();
    try {
      const script = path.join(env.root, 'cancel-mcp.mjs');
      const receipt = path.join(env.root, 'cancelled.json');
      const source = mockServerSource
        .replace("else if (name === 'mutate') send", "else if (name === 'mutate') returnSlow(msg.id); else if (name === 'unused') send")
        .replace("else if (msg.method === 'tools/list')", `else if (msg.method === 'notifications/cancelled') writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ requested: msg.params.requestId, running }));\n    else if (msg.method === 'tools/list')`);
      fs.writeFileSync(script, `import { writeFileSync } from 'node:fs';\nlet running;\nfunction returnSlow(id) { running = id; }\n${source}`, 'utf8');
      const registered = await manager.getToolDefinitions({ test: { command: process.execPath, args: [script] } });
      expect(registered.errors).toEqual([]);
      const controller = new AbortController();
      const slow = manager.callTool('test', 'mutate', {}, '', controller.signal);
      const cancelled = expect(slow).rejects.toMatchObject({ name: 'AbortError' });
      expect((await manager.callTool('test', 'echo', { text: 'while waiting' })).output).toContain('while waiting');
      controller.abort();
      await cancelled;
      expect((await manager.callTool('test', 'echo', { text: 'after stop' })).output).toContain('after stop');
      const notice = JSON.parse(fs.readFileSync(receipt, 'utf8'));
      expect(notice.requested).toBe(notice.running);
    } finally {
      manager.closeAll();
      env.cleanup();
    }
  });

  it('keeps same-named MCP servers isolated while agents use different workspaces', async () => {
    const env = setupTestEnv();
    const manager = new McpManager();
    try {
      const first = path.join(env.root, 'first');
      const second = path.join(env.root, 'second');
      const servers = [first, second].map((workspace, index) => {
        fs.mkdirSync(workspace);
        const script = path.join(workspace, 'mcp.mjs');
        fs.writeFileSync(script, mockServerSource.replace('echo: ', `workspace ${index}: `), 'utf8');
        return { shared: { command: process.execPath, args: [script] } };
      });
      const a = await manager.getToolDefinitions(servers[0], first);
      const b = await manager.getToolDefinitions(servers[1], second);
      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);
      const echoA = a.tools.find((tool) => tool.name === 'mcp__shared__echo')!;
      const echoB = b.tools.find((tool) => tool.name === 'mcp__shared__echo')!;
      const resultA = await echoA.execute({ text: 'а' }, {} as never);
      expect(resultA.output).toContain('workspace 0: а');
      manager.closeServer('shared', first);
      const resultB = await echoB.execute({ text: 'б' }, {} as never);
      expect(resultB.output).toContain('workspace 1: б');
    } finally {
      manager.closeAll();
      env.cleanup();
    }
  });
});

describe('MCP HTTP transports and OAuth', () => {
  const managers: McpManager[] = [];
  afterEach(() => { while (managers.length) managers.pop()!.closeAll(); });

  it('speaks Streamable HTTP (JSON + SSE responses, session id, bearer auth) and legacy HTTP+SSE', async () => {
    const seen: Array<{ path: string; auth?: string; session?: string; protocol?: string; testHeader?: string }> = [];
    const streamResponses: http.ServerResponse[] = [];
    const tools = [{ name: 'echo', description: 'Echo', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname === '/sse') {
          if (req.headers.authorization !== 'Bearer sse-secret') { res.writeHead(401); res.end('no auth'); return; }
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          res.write('event: endpoint\ndata: /sse/messages?session=abc\n\n');
          streamResponses.push(res);
          return;
        }
        if (url.pathname === '/mcp' && req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
        const message = raw ? JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> } : {};
        seen.push({ path: url.pathname, auth: req.headers.authorization, session: req.headers['mcp-session-id'] as string | undefined, protocol: req.headers['mcp-protocol-version'] as string | undefined, testHeader: req.headers['x-test'] as string | undefined });
        if (url.pathname === '/mcp' || url.pathname === '/sse/messages') {
          const expected = url.pathname === '/mcp' ? 'Bearer http-secret' : 'Bearer sse-secret';
          if (req.headers.authorization !== expected) { res.writeHead(401); res.end('unauthorized'); return; }
          if (message.id === undefined) { res.writeHead(202); res.end(); return; }
          let result: unknown;
          if (message.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'http-mock', version: '1.0' } };
          else if (message.method === 'tools/list') result = { tools };
          else if (message.method === 'tools/call') {
            const args = (message.params?.arguments ?? {}) as { text?: string };
            result = { content: [{ type: 'text', text: `http echo: ${args.text}` }], structuredContent: { transport: url.pathname === '/mcp' ? 'streamable' : 'sse' } };
          } else result = {};
          const rpc = { jsonrpc: '2.0', id: message.id, result };
          if (url.pathname === '/mcp') {
            if (message.method === 'tools/list') {
              res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' });
              res.write(': keep-alive\n\n');
              res.write(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`);
              res.end();
            } else {
              res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
              res.end(JSON.stringify(rpc));
            }
          } else {
            res.writeHead(202); res.end();
            const sse = streamResponses.find((r) => !r.writableEnded);
            sse?.write(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`);
          }
          return;
        }
        res.writeHead(404); res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const manager = new McpManager();
      managers.push(manager);
      const servers = {
        stream: { transport: 'streamable-http' as const, url: `${base}/mcp`, bearerToken: 'http-secret', headers: { 'x-test': 'stream-header' } },
        legacy: { transport: 'sse' as const, url: `${base}/sse`, bearerToken: 'sse-secret' },
      };
      const { tools: defs, errors } = await manager.getToolDefinitions(servers);
      expect(errors).toEqual([]);
      expect(defs.map((d) => d.name)).toEqual(['mcp__stream__echo', 'mcp__legacy__echo']);
      const direct = await manager.callTool('stream', 'echo', { text: 'раз' });
      expect(direct.ok).toBe(true);
      expect(direct.output).toContain('http echo: раз');
      expect(direct.output).toContain('"transport":"streamable"');
      const legacy = await manager.callTool('legacy', 'echo', { text: 'два' });
      expect(legacy.ok).toBe(true);
      expect(legacy.output).toContain('http echo: два');
      expect(legacy.output).toContain('"transport":"sse"');
      const streamCalls = seen.filter((s) => s.path === '/mcp');
      expect(streamCalls.every((s) => s.auth === 'Bearer http-secret')).toBe(true);
      expect(streamCalls.every((s) => s.testHeader === 'stream-header')).toBe(true);
      expect(streamCalls.some((s) => s.method === 'GET')).toBe(false);
      // initialize had no session yet; every later request carries the session id and protocol version.
      expect(streamCalls[0].session).toBeUndefined();
      expect(streamCalls.slice(1).every((s) => s.session === 'sess-1')).toBe(true);
      expect(streamCalls.filter((s) => s.protocol).every((s) => s.protocol === '2025-06-18')).toBe(true);
      const inspected = await manager.inspect({ stream: { ...servers.stream, enabled: true }, broken: { transport: 'streamable-http', url: '' } });
      expect(inspected.find((i) => i.id === 'stream')).toMatchObject({ ok: true });
      expect(inspected.find((i) => i.id === 'broken')).toMatchObject({ ok: false });
      // A 401 produces an actionable error mentioning auth settings.
      const failed = await new McpManager().getToolDefinitions({ unauth: { transport: 'streamable-http', url: `${base}/mcp` } });
      expect(failed.errors[0]).toMatch(/401|Bearer|OAuth/);
    } finally {
      for (const r of streamResponses) { try { r.end(); } catch { /* ignore */ } }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('discovers OAuth metadata, registers a client, completes PKCE, stores tokens and refreshes them for MCP calls', async () => {
    const env = setupTestEnv();
    const issued: string[] = [];
    let pendingChallenge = '';
    let refreshCalls = 0;
    let lastAuth = '';
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const json = (body: unknown, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (url.pathname === '/.well-known/oauth-protected-resource/mcp') return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
        if (url.pathname === '/.well-known/oauth-authorization-server') return json({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, scopes_supported: ['mcp:read', 'mcp:tools'] });
        if (url.pathname === '/register') {
          const body = JSON.parse(raw) as { redirect_uris: string[] };
          expect(body.redirect_uris[0]).toContain('/api/mcp/oauth/callback');
          return json({ client_id: 'codeskal-client', client_secret: 'client-secret', redirect_uris: body.redirect_uris });
        }
        if (url.pathname === '/token') {
          const form = new URLSearchParams(raw);
          expect(form.get('client_id')).toBe('codeskal-client');
          if (form.get('grant_type') === 'authorization_code') {
            const challenge = createHash('sha256').update(String(form.get('code_verifier'))).digest('base64url');
            if (challenge !== pendingChallenge || form.get('client_secret') !== 'client-secret' || form.get('redirect_uri') !== 'http://127.0.0.1:4317/api/mcp/oauth/callback') return json({ error: 'invalid_grant' }, 400);
            issued.push('oauth-access-123');
            return json({ access_token: 'oauth-access-123', refresh_token: 'refresh-123', token_type: 'Bearer', expires_in: 3600 });
          }
          if (form.get('grant_type') === 'refresh_token') {
            refreshCalls++;
            expect(form.get('refresh_token')).toBe('refresh-123');
            issued.push('oauth-refreshed-456');
            return json({ access_token: 'oauth-refreshed-456', token_type: 'Bearer', expires_in: 3600 });
          }
          return json({ error: 'unsupported_grant_type' }, 400);
        }
        if (url.pathname === '/mcp') {
          lastAuth = String(req.headers.authorization ?? '');
          if (!/^Bearer oauth-(access-123|refreshed-456)$/.test(lastAuth)) return json({ error: 'unauthorized' }, 401);
          const message = JSON.parse(raw) as { id?: number; method?: string };
          if (message.id === undefined) { res.writeHead(202); return res.end(); }
          const result = message.method === 'initialize'
            ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'oauth-mcp', version: '1' } }
            : message.method === 'tools/list'
              ? { tools: [{ name: 'whoami', description: 'Auth check' }] }
              : { content: [{ type: 'text', text: `authorized with ${lastAuth}` }] };
          return json({ jsonrpc: '2.0', id: message.id, result });
        }
        res.writeHead(404); res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;
    try {
      const config = loadConfig();
      config.mcpServers = { protected: { transport: 'streamable-http', url: `${origin}/mcp`, enabled: true } };
      saveConfig(config);
      const redirectUri = 'http://127.0.0.1:4317/api/mcp/oauth/callback';
      const flow = await beginMcpOAuth('protected', redirectUri);
      const authUrl = new URL(flow.authorizationUrl);
      expect(authUrl.origin + authUrl.pathname).toBe(`${origin}/authorize`);
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authUrl.searchParams.get('client_id')).toBe('codeskal-client');
      expect(authUrl.searchParams.get('response_type')).toBe('code');
      expect(authUrl.searchParams.get('scope')).toBe('mcp:read mcp:tools');
      expect(authUrl.searchParams.get('resource')).toBe(`${origin}/mcp`);
      pendingChallenge = authUrl.searchParams.get('code_challenge') ?? '';
      const state = authUrl.searchParams.get('state') ?? '';
      await expect(completeMcpOAuth('wrong', 'unknown-state')).rejects.toThrow(/не найдена/i);
      const completed = await completeMcpOAuth('auth-code-1', state);
      expect(completed).toEqual({ ok: true, serverId: 'protected' });
      const after = loadConfig().mcpServers.protected;
      expect(after.oauth?.accessToken).toBe('oauth-access-123');
      expect(after.oauth?.refreshToken).toBe('refresh-123');
      expect(after.oauth?.expiresAt).toBeGreaterThan(Date.now());
      const manager = new McpManager();
      managers.push(manager);
      const { tools, errors } = await manager.getToolDefinitions({ protected: after });
      expect(errors).toEqual([]);
      expect(tools.map((t) => t.name)).toEqual(['mcp__protected__whoami']);
      const called = await manager.callTool('protected', 'whoami', {});
      expect(called.output).toContain('Bearer oauth-access-123');
      // Simulate an expired access token: the client must refresh using the persisted refresh_token.
      const stale = loadConfig();
      stale.mcpServers.protected.oauth!.expiresAt = Date.now() - 1000;
      saveConfig(stale);
      manager.closeAll();
      const freshManager = new McpManager();
      managers.push(freshManager);
      const fresh = await freshManager.getToolDefinitions({ protected: { ...stale.mcpServers.protected, oauth: { ...stale.mcpServers.protected.oauth!, accessToken: 'oauth-access-123', expiresAt: Date.now() - 1000 } } });
      expect(fresh.errors).toEqual([]);
      const refreshed = await freshManager.callTool('protected', 'whoami', {});
      expect(refreshed.output).toMatch(/oauth-access-123|oauth-refreshed-456/);
      expect(refreshCalls).toBeGreaterThanOrEqual(1);
      expect(loadConfig().mcpServers.protected.oauth?.accessToken).toBe('oauth-refreshed-456');
      expect(issued).toContain('oauth-refreshed-456');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      env.cleanup();
    }
  });
});
