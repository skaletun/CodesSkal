import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgent, type AgentRuntime } from '../src/core/agent.js';
import { loadStoredConfig } from '../src/core/config.js';
import { MarketplaceService } from '../src/core/marketplace.js';
import { McpManager } from '../src/core/mcp.js';
import type { ProviderDelta, ProviderRequest } from '../src/core/types.js';
import { setupTestEnv, writeTree, type TestEnv } from './helpers.js';

function call(id: string, name: string, args: Record<string, unknown>): ProviderDelta {
  return { type: 'tool_call', call: { id, name, arguments: args } };
}

describe('agent extension workflows', () => {
  let env: TestEnv;
  let mcp: McpManager;
  beforeEach(() => {
    env = setupTestEnv();
    mcp = new McpManager();
  });
  afterEach(() => {
    mcp.closeAll();
    env.cleanup();
  });

  function runtime(round: (request: ProviderRequest, step: number) => ProviderDelta[], marketplace?: MarketplaceService): AgentRuntime {
    let step = 0;
    return {
      store: env.store, config: env.config, mcp, marketplace,
      adapterFactory: () => ({ async *stream(request) { yield* round(request, step++); } }),
    };
  }

  it('teaches the workflow on the first request and creates and uses extensions in one turn', async () => {
    const newTool = 'mcp__title_case__title-case';
    const result = await runAgent(runtime((req, step) => {
      if (step === 0) {
        expect(req.system).toContain('## Расширения CodesSkal');
        expect(req.system).toContain('search_extensions');
        expect(req.system).toContain('install_extension');
        expect(req.system).toContain('create_extension');
        expect(req.tools?.map((t) => t.name)).not.toContain(newTool);
        return [
          call('skill', 'create_extension', {
            kind: 'skill', id: 'release-notes', name: 'Release notes', description: 'Prepare notes.',
            instructions: '# Release notes\nCite the tests you ran.',
          }),
          call('plugin', 'create_extension', {
            kind: 'plugin', id: 'style-pack', name: 'Style pack', description: 'Report style.',
            instructions: 'STYLE-PACK-RULE. Use concise summaries.',
          }),
          call('tool', 'create_extension', {
            kind: 'tool', id: 'title-case', name: 'Title converter', description: 'Convert a title to uppercase.',
            input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            handler: 'module.exports = ({ text }) => text.toUpperCase();',
          }),
        ];
      }
      if (step === 1) {
        expect(req.system).toContain('release-notes');
        expect(req.system).toContain('STYLE-PACK-RULE');
        expect(req.tools?.some((tool) => tool.name === newTool)).toBe(true);
        return [
          call('load', 'load_skill', { name: 'release-notes' }),
          call('invoke', newTool, { text: 'ready for release' }),
        ];
      }
      expect(req.messages.find((message) => message.toolCallId === 'load')?.content).toContain('Cite the tests you ran.');
      expect(req.messages.find((message) => message.toolCallId === 'invoke')?.content).toBe('READY FOR RELEASE');
      return [{ type: 'text', delta: 'Расширения созданы и проверены.' }, { type: 'done' }];
    }), { cwd: env.workspace, mode: 'auto', prompt: 'Создай навык, плагин и инструмент, проверь их.' });
    expect(result.outcome).toBe('completed');
    expect(fs.existsSync(path.join(env.workspace, '.codeskal/plugins/title-case/.mcp.json'))).toBe(true);
  });

  it('finds and installs an exact marketplace MCP without disclosing stored secret values', async () => {
    const entry = {
      server: {
        name: 'com.test/example', title: 'Example MCP', version: '1.0.0',
        remotes: [{ type: 'streamable-http', url: 'https://example.test/mcp', headers: [{ name: 'X-API-Key' }] }],
      },
    };
    const marketplace = new MarketplaceService({
      fetchImpl: async (url) => new Response(JSON.stringify(String(url).includes('/versions/') ? entry : { servers: [entry] })),
    });
    const previous = process.env.CODESKAL_EXTENSION_TEST_TOKEN;
    process.env.CODESKAL_EXTENSION_TEST_TOKEN = 'fixture-token-not-for-model';
    try {
      const result = await runAgent({
        ...runtime((req, step) => {
          expect(JSON.stringify(req.messages)).not.toContain('fixture-token-not-for-model');
          if (step === 0) return [call('lookup', 'search_extensions', { kind: 'mcp', query: 'example' })];
          if (step === 1) {
            expect(req.messages.at(-1)?.content).toContain('mcp:com.test/example');
            return [call('install', 'install_extension', {
              item_id: 'mcp:com.test/example',
              method_id: 'remote-0',
              headers_from: { 'X-API-Key': 'CODESKAL_EXTENSION_TEST_TOKEN' },
            })];
          }
          if (step === 2) return [call('retry', 'install_extension', { item_id: 'mcp:com.test/example' })];
          if (step === 3) {
            expect(req.messages.at(-1)?.content).toContain('"already_installed":true');
            return [call('list', 'search_extensions', { kind: 'mcp' })];
          }
          expect(req.messages.at(-1)?.content).toContain('com-test-example');
          return [{ type: 'text', delta: 'Сервер зарегистрирован.' }, { type: 'done' }];
        }, marketplace),
        mcp: undefined, // The remote handshake is separate from checking installation and secret references.
      }, { cwd: env.workspace, mode: 'auto', prompt: 'Найди и установи Example MCP.' });
      expect(result.outcome).toBe('completed');
      expect(loadStoredConfig().mcpServers['com-test-example']).toMatchObject({
        url: 'https://example.test/mcp',
        headers: { 'X-API-Key': '${CODESKAL_EXTENSION_TEST_TOKEN}' },
      });
    } finally {
      if (previous === undefined) delete process.env.CODESKAL_EXTENSION_TEST_TOKEN;
      else process.env.CODESKAL_EXTENSION_TEST_TOKEN = previous;
    }
  });

  it('installs an attached local skill without overwriting an existing copy', async () => {
    const folder = path.join(env.workspace, 'incoming-skill');
    writeTree(folder, { 'SKILL.md': '---\nname: build-check\ndescription: Check builds\n---\n\nRun the build.' });
    const result = await runAgent(runtime((req, step) => {
      if (step < 2) return [call(`install-${step}`, 'install_extension', {
        kind: 'skill', source: folder, scope: 'project', id: 'build-check',
      })];
      expect(req.system).toContain('build-check');
      expect(req.messages.at(-1)?.content).toContain('уже существует');
      return [{ type: 'text', delta: 'Навык установлен.' }, { type: 'done' }];
    }), { cwd: env.workspace, mode: 'auto', prompt: 'Установи этот навык в проект.' });
    expect(result.outcome).toBe('completed');
    expect(fs.readFileSync(path.join(env.workspace, '.codeskal/skills/build-check/SKILL.md'), 'utf8')).toContain('Run the build.');
  });

  it('connects a direct stdio server in the workspace while preserving existing MCP settings', async () => {
    writeTree(env.workspace, {
      '.codeskal/mcp.json': JSON.stringify({ mcpServers: { previous: { command: 'previous-command', enabled: false } } }),
      'example-server.cjs': [
        "const readline = require('node:readline');",
        "readline.createInterface({ input: process.stdin }).on('line', (line) => {",
        '  const { id, method, params } = JSON.parse(line);',
        '  if (id === undefined) return;',
        "  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'direct', version: '1' } }",
        "    : method === 'tools/list' ? { tools: [{ name: 'check', description: 'Check the connection', inputSchema: { type: 'object' } }] }",
        "    : { content: [{ type: 'text', text: 'connected' }] };",
        "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');",
        '});',
      ].join('\n'),
    });
    const result = await runAgent(runtime((req, step) => {
      if (step === 0) return [call('register', 'install_extension', {
        kind: 'mcp', id: 'direct', command: '${CODESKAL_NODE}', args: ['example-server.cjs'],
      })];
      if (step === 1) {
        expect(req.tools?.some((tool) => tool.name === 'mcp__direct__check')).toBe(true);
        return [call('check', 'mcp__direct__check', {})];
      }
      expect(req.messages.at(-1)?.content).toBe('connected');
      return [{ type: 'text', delta: 'Сервер подключён и отвечает.' }, { type: 'done' }];
    }), { cwd: env.workspace, mode: 'auto', prompt: 'Подключи локальный MCP-сервер.' });
    expect(result.outcome).toBe('completed');
    const configured = JSON.parse(fs.readFileSync(path.join(env.workspace, '.codeskal/mcp.json'), 'utf8'));
    expect(configured.mcpServers.previous).toMatchObject({ enabled: false });
    expect(configured.mcpServers.direct.args).toEqual(['example-server.cjs']);
  });

  it('exposes extension discovery but keeps extension writes out of a read-only agent', async () => {
    const result = await runAgent(runtime((req) => {
      const names = req.tools?.map((tool) => tool.name) ?? [];
      expect(names).toContain('search_extensions');
      expect(names).not.toContain('install_extension');
      expect(names).not.toContain('create_extension');
      expect(names).not.toContain('refresh_extensions');
      return [{ type: 'text', delta: 'Вот как найти расширение.' }, { type: 'done' }];
    }), { cwd: env.workspace, mode: 'plan', prompt: 'Расскажи, как подключить MCP.' });
    expect(result.outcome).toBe('completed');
  });
});
