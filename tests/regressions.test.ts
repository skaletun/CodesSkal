import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAgent, type AgentRuntime } from '../src/core/agent.js';
import { loadConfig } from '../src/core/config.js';
import { getMode, loadContext } from '../src/core/context.js';
import { createAdapter } from '../src/core/providers/index.js';
import { executeTool } from '../src/core/tools/index.js';
import type { ToolDefinition } from '../src/core/tools/types.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import type { AgentEvent, Attachment, ProviderDelta, ProviderRequest } from '../src/core/types.js';
import { setupTestEnv, writeTree, type TestEnv } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('0.4.x regressions and compatibility', () => {
  it('stopping an agent stream does not leave an unhandled AbortError (server stays alive)', async () => {
    const provider = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let i = 0;
      const timer = setInterval(() => {
        try { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `слово${i++} ` } }] })}\n\n`); } catch { /* ignore */ }
        if (i > 500) clearInterval(timer);
      }, 50);
      res.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => provider.close(() => resolve())));
    const port = (provider.address() as { port: number }).port;
    const env = setupTestEnv((config) => {
      config.profiles.deepseek.baseUrl = `http://127.0.0.1:${port}/v1`;
      config.profiles.deepseek.apiKey = 'test-key';
    });
    cleanups.push(() => env.cleanup());
    writeTree(env.workspace, { 'README.md': '# Mention me\n', 'src/feature.ts': 'export const feature = true;\n' });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => { process.off('unhandledRejection', onUnhandled); });
    const running: RunningServer = await startServer({ port: 0, host: '127.0.0.1', serveWeb: false, quiet: true, runtimeOptions: { adapterFactory: createAdapter } });
    cleanups.push(() => running.close());

    // Workspace file index used by the composer "@" picker.
    const mentions = await (await fetch(`${running.url}/api/fs/mentions?cwd=${encodeURIComponent(env.workspace)}&q=read`)).json() as { items: Array<{ path: string; kind: string }> };
    expect(mentions.items[0]).toMatchObject({ path: 'README.md', kind: 'file' });
    const byPath = await (await fetch(`${running.url}/api/fs/mentions?cwd=${encodeURIComponent(env.workspace)}&q=feature`)).json() as { items: Array<{ path: string }> };
    expect(byPath.items[0]?.path).toBe('src/feature.ts');

    // Simulate the UI's Stop button: abort the browser fetch while the model is streaming.
    for (let round = 0; round < 2; round++) {
      const controller = new AbortController();
      const response = await fetch(`${running.url}/api/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: `Расскажи длинную историю ${round}`, cwd: env.workspace, mode: 'auto' }),
        signal: controller.signal,
      });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let gotText = false;
      for (let i = 0; i < 60 && !gotText; i++) {
        const { value } = await reader.read();
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes('text_delta')) gotText = true;
      }
      expect(gotText).toBe(true);
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(unhandled.map((error) => (error as Error)?.name)).toEqual([]);
    const health = await (await fetch(`${running.url}/api/health`)).json() as { ok: boolean };
    expect(health.ok).toBe(true);
  }, 30_000);

  it('discovers open agent skills and runs Cordis/DSH bundle tools with the built-in host', async () => {
    const env = setupTestEnv();
    cleanups.push(() => env.cleanup());
    const userHome = path.dirname(env.home);
    writeTree(env.workspace, {
      'note.txt': 'hello from workspace\n',
      '.claude/skills/project-skill/SKILL.md': '---\nname: project-skill\ndescription: Project skill from Claude layout\n---\nProject instructions.',
    });
    writeTree(userHome, {
      '.agents/skills/agent-one/SKILL.md': '---\nname: agent-one\ndescription: Shared Agent Skills directory skill\n---\nDo one.',
      '.codex/skills/.system/nested-skill/SKILL.md': '---\nname: nested-skill\ndescription: Nested system skill\n---\nNested.',
      '.dsh/profiles/desktop/package.json': JSON.stringify({ name: 'dsh-profile-desktop', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@local/dsh-test-bundle'] } } }),
      '.dsh/profiles/desktop/node_modules/@local/dsh-test-bundle/package.json': JSON.stringify({ name: '@local/dsh-test-bundle', version: '2.3.4', type: 'module', description: 'Cordis test bundle', exports: { '.': './index.js' }, dsh: { bundle: { patch: './cordis.patch.yml' } } }),
      '.dsh/profiles/desktop/node_modules/@local/dsh-test-bundle/index.js': [
        "export const name = 'dsh-test-bundle';",
        'export function apply(ctx) {',
        '  ctx.effect(() => ctx.tools.register({',
        "    name: 'cordis_echo', description: 'Echo a text using Cordis fs and workingDirectory APIs',",
        "    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },",
        '    async execute(args, exec) {',
        '      const cwd = ctx.workingDirectory.get(exec.agent?.session);',
        "      const file = await ctx.fs.resolve('note.txt', { cwd });",
        '      const stat = await ctx.fs.stat(file);',
        "      const bytes = await ctx.fs.readBytes(file);",
        '      return `echo:${args.text}:${cwd}:${stat?.type}:${bytes.toString("utf8").trim()}:${ctx.sandboxPolicy.resolve({ session: exec.agent.session }).mode}`;',
        '    },',
        '  }));',
        "  ctx.mcpManager.register('dsh-test-remote', { transport: 'streamable-http', url: 'https://mcp.dsh.example/mcp' });",
        "  ctx.systemPrompt.section({ name: 'dsh-test', order: 0, text: 'Cordis guidance from bundle.' });",
        '}',
      ].join('\n'),
    });

    const config = loadConfig();
    const context = loadContext(env.workspace, config);
    expect(context.skills.map((skill) => skill.name)).toEqual(expect.arrayContaining(['agent-one', 'nested-skill', 'project-skill']));
    expect(context.skills.find((skill) => skill.name === 'agent-one')?.origin).toBe('~/.agents/skills');
    expect(context.skills.find((skill) => skill.name === 'nested-skill')?.origin).toBe('~/.codex/skills');
    expect(context.skills.find((skill) => skill.name === 'project-skill')?.origin).toBe('.claude/skills');
    const plugin = context.plugins.find((entry) => entry.id === 'dsh-desktop-local-dsh-test-bundle');
    expect(plugin).toMatchObject({ source: 'dsh', format: 'cordis', enabled: true, version: '2.3.4', tools: ['cordis_echo'], mcpServers: ['dsh-test-remote'] });
    expect(context.mcpServers['dsh-test-remote']).toMatchObject({ transport: 'streamable-http', url: 'https://mcp.dsh.example/mcp' });
    expect(context.instructions.join('\n')).toContain('Cordis guidance from bundle.');
    expect((context.pluginTools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(['cordis_echo']);

    const profile = config.profiles[config.provider];
    const toolResult = await executeTool('cordis_echo', { text: 'hi' }, {
      cwd: env.workspace, config, store: env.store, context, profile, mode: getMode(context, 'agent'), depth: 0, extraTools: context.pluginTools as ToolDefinition[],
    });
    expect(toolResult.ok, toolResult.output).toBe(true);
    expect(toolResult.output).toContain(`echo:hi:${env.workspace}:file:hello from workspace:danger-full-access`);

    // Disabling the bundle through config hides its tools while keeping it listed.
    const disabled = loadConfig();
    disabled.plugins.enabled['dsh-desktop-local-dsh-test-bundle'] = false;
    const offContext = loadContext(env.workspace, disabled);
    expect(offContext.plugins.find((entry) => entry.id === 'dsh-desktop-local-dsh-test-bundle')).toMatchObject({ enabled: false });
    expect(offContext.pluginTools).toBeUndefined();
  });

  it('@ file attachment content is inlined into the model turn while stored text stays clean', async () => {
    const env = setupTestEnv();
    cleanups.push(() => env.cleanup());
    writeTree(env.workspace, { 'README.md': '# Mentioned guide\n\nUnique phrase ZEBRA_42 is here.\n' });
    const requests: ProviderRequest[] = [];
    const adapterFactory = () => ({
      async *stream(request: ProviderRequest): AsyncIterable<ProviderDelta> {
        requests.push(request);
        yield { type: 'text', delta: 'Прочитал README.' };
        yield { type: 'done', finishReason: 'stop' };
      },
    });
    const runtime = { store: env.store, config: env.config, adapterFactory } as unknown as AgentRuntime;
    const attachment: Attachment = { id: 'mention_readme', name: 'README.md', path: path.join(env.workspace, 'README.md'), kind: 'file', mimeType: 'text/markdown', size: 58 };
    const events: AgentEvent[] = [];
    const result = await runAgent(runtime, { prompt: 'Что в прикреплённом файле?', attachments: [attachment], cwd: env.workspace, mode: 'auto', profileId: 'deepseek', model: 'test-model', emit: (event) => events.push(event) });
    expect(result.error).toBeUndefined();
    const userToModel = requests[0].messages.find((message) => message.role === 'user');
    expect(userToModel?.content).toContain('Содержимое файла');
    expect(userToModel?.content).toContain('ZEBRA_42');
    expect(env.store.getMessages(result.session.id).find((message) => message.role === 'user')?.content).toBe('Что в прикреплённом файле?');
  });

  it('listen_audio really hears music with the bundled AST model (offline) instead of only computing numbers', async () => {
    const env = setupTestEnv((config) => { config.media.stt.engine = 'remote'; config.media.stt.baseUrl = ''; });
    cleanups.push(() => env.cleanup());
    // Synthesize a short multi-instrument musical clip (chords, melody, kick, hi-hat) as real 16 kHz WAV.
    const sr = 16_000;
    const total = sr * 4;
    const pcm = new Float32Array(total);
    const note = (freq: number, start: number, dur: number, amp: number, wave: 'tri' | 'saw') => {
      const s0 = Math.floor(start * sr);
      const len = Math.floor(dur * sr);
      for (let i = 0; i < len && s0 + i < total; i++) {
        const t = i / sr;
        const envValue = Math.min(1, t * 80) * Math.max(0, 1 - (t / dur) ** 3);
        let v = 0;
        if (wave === 'tri') for (let h = 1; h <= 5; h += 2) v += Math.sin(2 * Math.PI * freq * h * t) / (h * h);
        else { for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * freq * h * t) / h; v *= 0.55; }
        pcm[s0 + i] += v * envValue * amp;
      }
    };
    const chords = [[130.81, 164.81, 196, 261.63], [146.83, 185, 220, 293.66], [110, 138.59, 164.81, 220], [123.47, 155.56, 185, 246.94]];
    for (let b = 0; b < 8; b++) {
      const start = b * 0.5;
      const s0 = Math.floor(start * sr);
      for (let i = 0; i < sr * 0.22 && s0 + i < total; i++) {
        const t = i / sr;
        pcm[s0 + i] += Math.sin(2 * Math.PI * (120 * Math.exp(-t * 22) + 45) * t) * Math.exp(-t * 18) * 0.55;
      }
      for (let h = 0; h < 2; h++) {
        const hs = Math.floor((start + h * 0.25) * sr);
        for (let i = 0; i < sr * 0.06 && hs + i < total; i++) {
          const t = i / sr;
          const n = Math.sin(i * 12.9898 + hs) * 43758.5453;
          pcm[hs + i] += ((n - Math.floor(n)) * 2 - 1) * Math.exp(-t * 80) * 0.16;
        }
      }
    }
    for (let c = 0; c < 4; c++) {
      const chord = chords[c];
      for (let j = 0; j < chord.length; j++) {
        note(chord[j], c + 0.01, 0.95, j === 3 ? 0.12 : 0.2, 'saw');
        note(chord[j] / 2, c + 0.01, 0.95, 0.12, 'tri');
      }
      for (let k = 0; k < 4; k++) note(chord[k % chord.length] * 2, c + k * 0.25 + 0.05, 0.22, 0.1, 'tri');
    }
    let max = 0;
    for (const value of pcm) max = Math.max(max, Math.abs(value));
    const data = Buffer.alloc(44 + total * 2);
    data.write('RIFF', 0); data.writeUInt32LE(36 + total * 2, 4); data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
    data.writeUInt32LE(sr, 24); data.writeUInt32LE(sr * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(total * 2, 40);
    for (let i = 0; i < total; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, pcm[i] / max * 0.88)) * 32767), 44 + i * 2);
    fs.writeFileSync(path.join(env.workspace, 'music.wav'), data);
    const context = loadContext(env.workspace, env.config);
    const profile = env.config.profiles[env.config.provider];
    const toolCtx = { cwd: env.workspace, config: env.config, store: env.store, context, profile, mode: getMode(context, 'auto'), depth: 0 };
    const heard = await executeTool('listen_audio', { path: 'music.wav' }, toolCtx);
    expect(heard.ok).toBe(true);
    expect(heard.output).toContain('ЧТО Я СЛЫШУ');
    expect(heard.output).toMatch(/музыка/i);
    expect(heard.output).toContain('встроена в CodesSkal · работает офлайн');
    expect(heard.output).toContain('Я слышу музыку');
    expect(heard.output).not.toContain('LUFS');
    expect(heard.summary).toContain('музыка');
    const detailed = await executeTool('listen_audio', { path: 'music.wav', details: true }, toolCtx);
    expect(detailed.ok).toBe(true);
    expect(detailed.output).toContain('LUFS');
    expect(detailed.output).toContain('ЧТО Я СЛЫШУ');
  }, 60_000);
});
