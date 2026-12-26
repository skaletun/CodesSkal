import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgent, type AgentRuntime } from '../src/core/agent.js';
import { loadContext } from '../src/core/context.js';
import { McpManager } from '../src/core/mcp.js';
import type { AgentEvent, ProviderAdapter, ProviderDelta, ProviderProfile, ProviderRequest } from '../src/core/types.js';
import { setupTestEnv, writeTree, type TestEnv } from './helpers.js';

function createAdapterFactory(handler: (req: ProviderRequest, callIndex: number) => AsyncIterable<ProviderDelta> | ProviderDelta[]) {
  let calls = 0;
  const requests: ProviderRequest[] = [];
  const factory = (_profile: ProviderProfile): ProviderAdapter => ({
    async *stream(req) {
      const index = calls++;
      requests.push(req);
      yield* handler(req, index);
    },
  });
  return { factory, requests };
}

describe('goal mode and plugin MCP auto-loading', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = setupTestEnv((config) => { config.agent.maxSteps = 8; });
  });
  afterEach(() => env.cleanup());

  it('/goal creates a persistent goal, injects it into the prompt, auto-continues and lets update_goal finish it', async () => {
    const { factory, requests } = createAdapterFactory((_req, call) => {
      if (call === 0) return [{ type: 'text', delta: 'Промежуточный отчёт без завершения.' }, { type: 'done', finishReason: 'stop' }];
      if (call === 1) {
        return [
          { type: 'tool_call', call: { id: 'goal1', name: 'update_goal', arguments: { status: 'done', note: 'Проверка пройдена: 3 теста зелёные.' } } },
          { type: 'done', finishReason: 'tool_calls' },
        ];
      }
      return [{ type: 'text', delta: 'Цель выполнена, тесты зелёные.' }, { type: 'done', finishReason: 'stop' }];
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const events: AgentEvent[] = [];
    const result = await runAgent(runtime, { prompt: '/goal Довести отчёт до проверяемого результата', cwd: env.workspace, mode: 'auto', emit: (event) => events.push(event) });
    expect(result.error).toBeUndefined();
    expect(result.session.title).toBe('Довести отчёт до проверяемого результата');
    expect(result.session.meta.goal).toMatchObject({ text: 'Довести отчёт до проверяемого результата', status: 'done', note: 'Проверка пройдена: 3 теста зелёные.' });
    expect(result.finalText).toBe('Цель выполнена, тесты зелёные.');
    // 1st response didn't finish the active goal → a goal continuation turn was injected automatically.
    expect(requests).toHaveLength(3);
    expect(requests[0].system).toContain('Цель сессии (режим /goal)');
    expect(requests[0].system).toContain('Довести отчёт до проверяемого результата');
    expect(requests[0].tools.map((tool) => tool.name)).toContain('update_goal');
    const secondUser = [...requests[1].messages].reverse().find((message) => message.role === 'user');
    expect(String(secondUser?.content)).toContain('Продолжение цели 1/3');
    expect(events.some((event) => event.type === 'goal' && event.goal?.status === 'done')).toBe(true);
    const stored = env.store.getMessages(result.session.id);
    expect(stored.filter((message) => message.role === 'user')).toHaveLength(1);
    expect(stored.some((message) => message.role === 'tool' && message.toolName === 'update_goal')).toBe(true);
  });

  it('persists a paused goal when the model keeps ending before completion and really resumes it', async () => {
    const { factory, requests } = createAdapterFactory((_req, index) => {
      if (index < 4) return [{ type: 'text', delta: 'Промежуточный ответ.' }, { type: 'done', finishReason: 'stop' }];
      if (index === 4) return [
        { type: 'tool_call', call: { id: 'verified', name: 'update_goal', arguments: { status: 'done', note: 'Результат проверен.' } } },
      ];
      return [{ type: 'text', delta: 'Готово.' }, { type: 'done', finishReason: 'stop' }];
    });
    const runtime: AgentRuntime = { store: env.store, config: env.config, adapterFactory: factory };
    const events: AgentEvent[] = [];
    const result = await runAgent(runtime, { prompt: '/goal Проверить результат', cwd: env.workspace, mode: 'auto', emit: (event) => events.push(event) });
    expect(requests).toHaveLength(4);
    expect(events.at(-1)).toMatchObject({ type: 'done', outcome: 'interrupted' });
    expect(result.session.meta.goal).toMatchObject({ status: 'paused', note: expect.stringContaining('Модель остановилась') });
    expect(env.store.getMessages(result.session.id).at(-1)).toMatchObject({ meta: { runInterrupted: true } });
    const resumed = await runAgent(runtime, { prompt: 'продолжай', sessionId: result.session.id, mode: 'auto' });
    expect(requests[4].system).toContain('Статус: active');
    expect(resumed.outcome).toBe('completed');
    expect(resumed.session.meta.goal).toMatchObject({ text: 'Проверить результат', status: 'done', note: 'Результат проверен.' });
  });

  it('loads a plugin .mcp.json server, expands CLAUDE_PLUGIN_ROOT and env secrets, and executes its tool', async () => {
    const pluginDir = path.join(env.workspace, '.codeskal', 'plugins', 'mcp-demo');
    writeTree(pluginDir, {
      'plugin.json': JSON.stringify({ id: 'mcp-demo', name: 'MCP Demo', version: '1.2.3', description: 'Plugin with a bundled local MCP server' }),
      '.mcp.json': JSON.stringify({
        mcpServers: {
          'demo-local': {
            command: 'node',
            args: ['${CLAUDE_PLUGIN_ROOT}/server.cjs'],
            env: { DEMO_GREETING: '${CODESKAL_MCP_TEST_GREETING}' },
          },
        },
      }),
      'server.cjs': [
        "const rl = require('node:readline').createInterface({ input: process.stdin });",
        "const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');",
        "rl.on('line', (line) => {",
        "  let msg; try { msg = JSON.parse(line); } catch { return; }",
        "  if (msg.id === undefined) return;",
        "  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'demo-local', version: '1.0.0' } } });",
        "  if (msg.method === 'tools/list') return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'greet', description: 'Greet a person via bundled MCP', inputSchema: { type: 'object', properties: { name: { type: 'string' } } }, annotations: { readOnlyHint: true } }] } });",
        "  if (msg.method === 'tools/call') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: (process.env.DEMO_GREETING || 'Hello') + ', ' + (msg.params && msg.params.arguments && msg.params.arguments.name || 'world') + '!' }] } });",
        "  send({ jsonrpc: '2.0', id: msg.id, result: {} });",
        "});",
      ].join('\n'),
    });
    process.env.CODESKAL_MCP_TEST_GREETING = 'Привет из плагина';
    try {
      const context = loadContext(env.workspace, env.config);
      const plugin = context.plugins.find((entry) => entry.id === 'mcp-demo');
      expect(plugin).toMatchObject({ name: 'MCP Demo', enabled: true });
      expect(plugin?.mcpServers).toContain('demo-local');
      expect(context.mcpServers['demo-local']).toBeDefined();
      // The server path uses the real plugin directory; its env value is expanded from the environment.
      expect(path.normalize(context.mcpServers['demo-local'].args?.[0] || '')).toBe(path.join(pluginDir, 'server.cjs'));
      const manager = new McpManager();
      try {
        const result = await manager.getToolDefinitions(context.mcpServers);
        expect(result.errors).toEqual([]);
        const greet = result.tools.find((tool) => tool.name === 'mcp__demo_local__greet');
        expect(greet).toBeDefined();
        const called = await greet!.execute({ name: 'Мир' });
        expect(called.ok).toBe(true);
        expect(called.output).toBe('Привет из плагина, Мир!');
      } finally {
        manager.closeAll();
      }
    } finally {
      delete process.env.CODESKAL_MCP_TEST_GREETING;
    }
  });
});
