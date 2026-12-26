import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { MarketplaceService } from '../src/core/marketplace.js';
import { loadConfig } from '../src/core/config.js';
import { loadContext } from '../src/core/context.js';
import { setupTestEnv, writeTree, type TestEnv } from './helpers.js';

async function makeArchive(prefix: string, files: Record<string, string>): Promise<Buffer> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-mkt-fixture-'));
  try {
    writeTree(root, Object.fromEntries(Object.entries(files).map(([rel, content]) => [`${prefix}/${rel}`, content])));
    const stream = tar.c({ gzip: true, cwd: root, portable: true }, [prefix]);
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
    return Buffer.concat(chunks);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

interface FetchCall {
  url: string;
  method: string;
}

function fixtureFetch(routes: Record<string, (url: URL, init?: RequestInit) => Response | Promise<Response>>): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, method: init?.method || 'GET' });
    const parsed = new URL(url);
    const handler = routes[url] || routes[`${parsed.origin}${parsed.pathname}`] || routes[`${parsed.hostname}${parsed.pathname}`];
    if (!handler) return new Response(JSON.stringify({ error: `no fixture for ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
    return handler(parsed, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('MarketplaceService', () => {
  const envs: TestEnv[] = [];
  afterEach(() => { while (envs.length) envs.pop()!.cleanup(); });

  it('installs a skill from the exact GitHub folder even if it is outside public catalogues', async () => {
    const env = setupTestEnv();
    envs.push(env);
    const archive = await makeArchive('demo-repo-stable', {
      'extras/built-in/SKILL.md': '---\nname: imported-skill\ndescription: Imported helper\n---\n\nUse the helper.',
      'extras/built-in/references/checklist.md': '# Checklist',
      'extras/unrelated/SKILL.md': '---\nname: unrelated-skill\ndescription: Not requested\n---\n',
    });
    const { fetchImpl, calls } = fixtureFetch({
      'https://codeload.github.com/owner/demo-repo/tar.gz/stable': () => new Response(new Uint8Array(archive)),
    });
    const service = new MarketplaceService({ fetchImpl });
    const installed = await service.installFromSource('skill', 'https://github.com/owner/demo-repo/tree/stable/extras/built-in', { cwd: env.workspace, scope: 'project' });
    expect(installed.id).toBe('built-in');
    expect(fs.existsSync(path.join(installed.folder, 'references/checklist.md'))).toBe(true);
    expect(loadContext(env.workspace, loadConfig()).skills.map((skill) => skill.name)).toContain('imported-skill');
    expect(loadContext(env.workspace, loadConfig()).skills.map((skill) => skill.name)).not.toContain('unrelated-skill');
    expect(calls.map((entry) => entry.url)).toEqual(['https://codeload.github.com/owner/demo-repo/tar.gz/stable']);
  });

  it('lists MCP servers from the official registry, converts transports/packages and installs/uninstalls them', async () => {
    const env = setupTestEnv();
    envs.push(env);
    const entries = [
      {
        server: {
          name: 'com.test/remote-mcp', title: 'Remote Test MCP', description: 'Remote filesystem and search server', version: '1.2.0',
          websiteUrl: 'https://remote.example', icons: [{ src: 'https://remote.example/icon.png' }],
          remotes: [{ type: 'streamable-http', url: 'https://remote.example/mcp', headers: [{ name: 'X-API-Key', description: 'API key', isSecret: true, placeholder: 'key…' }] }],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true, updatedAt: '2026-01-01T00:00:00Z' } },
      },
      {
        server: {
          name: 'io.test/fs-mcp', title: 'Test FS MCP', description: 'Local filesystem MCP server for tests', version: '0.4.0',
          repository: { url: 'https://github.com/test/fs-mcp', source: 'github' },
          packages: [{
            registryType: 'npm', identifier: '@modelcontext/test-fs', version: '0.4.0', runtimeHint: 'npx', transport: { type: 'stdio' },
            packageArguments: [{ type: 'positional', value: '--root' }, { type: 'named', name: 'mode', value: 'readonly' }],
            environmentVariables: [{ name: 'API_TOKEN', description: 'Access token', isRequired: true, isSecret: true }],
          }],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
      },
      {
        server: {
          name: 'io.test/py-mcp', title: 'Python Test MCP', description: 'PyPI database MCP server', version: '2.0.0',
          packages: [{ registryType: 'pypi', identifier: 'test-py-mcp', version: '2.0.0', transport: { type: 'stdio' }, environmentVariables: [{ name: 'DSN', default: 'sqlite:///local.db' }] }],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
      },
      {
        server: { name: 'io.test/old-mcp', title: 'Old deprecated', description: 'Deprecated version', version: '0.1.0', remotes: [{ type: 'sse', url: 'https://old.example/sse' }] },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deprecated', isLatest: false } },
      },
    ];
    const single = (name: string) => ({ server: entries.find((e) => e.server.name === name)!.server, _meta: entries.find((e) => e.server.name === name)!._meta });
    const { fetchImpl, calls } = fixtureFetch({
      'registry.modelcontextprotocol.io/v0/servers/com.test%2Fremote-mcp/versions/latest': () => jsonResponse(single('com.test/remote-mcp')),
      'registry.modelcontextprotocol.io/v0/servers/io.test%2Ffs-mcp/versions/latest': () => jsonResponse(single('io.test/fs-mcp')),
      'registry.modelcontextprotocol.io/v0/servers/io.test%2Fpy-mcp/versions/latest': () => jsonResponse(single('io.test/py-mcp')),
      'registry.modelcontextprotocol.io/v0/servers': (url) => jsonResponse({ servers: entries, metadata: { nextCursor: 'next-page-cursor', count: entries.length } }),
    });
    const service = new MarketplaceService({ fetchImpl });
    const page = await service.browseMcp({ q: 'test filesystem', all: true });
    expect(page.items).toHaveLength(3);
    expect(page.items.map((i) => i.name)).not.toContain('io.test/old-mcp');
    expect(page.nextCursor).toBe('next-page-cursor');
    expect(page.categories?.map((c) => c.id)).toEqual(expect.arrayContaining(['files', 'database']));
    const remote = page.items.find((i) => i.name === 'com.test/remote-mcp')!;
    expect(remote).toMatchObject({ source: 'MCP Registry', version: '1.2.0', author: 'com.test', category: 'files' });
    expect(remote.methods[0]).toMatchObject({ id: 'remote-0', runtime: 'remote', transport: 'streamable-http', url: 'https://remote.example/mcp' });
    const fsItem = page.items.find((i) => i.name === 'io.test/fs-mcp')!;
    expect(fsItem.methods[0]).toMatchObject({ id: 'npm-0', runtime: 'npx', transport: 'stdio' });
    expect(fsItem.methods[0].command).toMatch(/^npx(\.cmd)?$/);
    expect(fsItem.methods[0].args).toEqual(['-y', '@modelcontext/test-fs@0.4.0', '--root', '--mode', 'readonly']);
    expect(fsItem.methods[0].envVars?.[0]).toMatchObject({ name: 'API_TOKEN', required: true, secret: true });
    const pyItem = page.items.find((i) => i.name === 'io.test/py-mcp')!;
    expect(pyItem.methods[0]).toMatchObject({ id: 'pypi-0', runtime: 'uvx' });
    expect(pyItem.methods[0].command).toMatch(/^uvx(\.exe)?$/);
    expect(pyItem.methods[0].args).toEqual(['test-py-mcp==2.0.0']);
    expect(pyItem.methods[0].envVars?.[0]?.defaultValue).toBe('sqlite:///local.db');
    expect(calls.some((c) => c.url.includes('version=latest'))).toBe(true);

    // Remote install: headers from values; installed state is decorated on subsequent browse.
    const installed = await service.install(remote.id, { methodId: 'remote-0', values: { headers: { 'X-API-Key': 'secret-123' } } });
    expect(installed.record).toMatchObject({ itemId: remote.id, kind: 'mcp', installId: 'com-test-remote-mcp', methodId: 'remote-0', version: '1.2.0' });
    expect(loadConfig().mcpServers['com-test-remote-mcp']).toMatchObject({ transport: 'streamable-http', url: 'https://remote.example/mcp', headers: { 'X-API-Key': 'secret-123' }, enabled: true });
    const reinstall = await service.install(remote.id, { methodId: 'remote-0', values: { headers: { 'X-API-Key': 'new-key' } } });
    expect(reinstall.record.installId).toBe('com-test-remote-mcp');
    expect(Object.keys(loadConfig().mcpServers).filter((key) => key.includes('remote-mcp'))).toHaveLength(1);
    expect(loadConfig().mcpServers['com-test-remote-mcp'].headers?.['X-API-Key']).toBe('new-key');

    // npm install requires the required environment variable and keeps package args/env.
    await expect(service.install(fsItem.id, { methodId: 'npm-0', values: {} })).rejects.toThrow(/API_TOKEN/);
    expect(loadConfig().mcpServers['io-test-fs-mcp']).toBeUndefined();
    const fsInstalled = await service.install(fsItem.id, { methodId: 'npm-0', values: { env: { API_TOKEN: 'token-42' } } });
    expect(fsInstalled.record.installId).toBe('io-test-fs-mcp');
    const fsConfig = loadConfig().mcpServers['io-test-fs-mcp'];
    expect(fsConfig).toMatchObject({ transport: 'stdio', env: { API_TOKEN: 'token-42' }, enabled: true });
    expect(fsConfig.args).toEqual(['-y', '@modelcontext/test-fs@0.4.0', '--root', '--mode', 'readonly']);

    const after = await service.browseMcp({ q: 'test', all: true });
    expect(after.items.find((i) => i.id === remote.id)).toMatchObject({ installed: true, installId: 'com-test-remote-mcp', installedMethodId: 'remote-0', installedValues: { headers: { 'X-API-Key': 'new-key' } } });
    expect(after.items.find((i) => i.id === fsItem.id)).toMatchObject({ installed: true, installedValues: { env: { API_TOKEN: 'token-42' } } });
    const onlyInstalled = await service.browseMcp({ q: 'test', all: true, installedOnly: true });
    expect(onlyInstalled.items.map((i) => i.name).sort()).toEqual(['com.test/remote-mcp', 'io.test/fs-mcp']);
    expect((await service.browseMcp({ q: 'test', category: 'database' })).items.map((i) => i.name)).toEqual(['io.test/py-mcp']);
    expect((await service.listInstalled()).map((r) => r.itemId).sort()).toEqual([remote.id, fsItem.id].sort());

    await service.uninstall(remote.id);
    expect(loadConfig().mcpServers['com-test-remote-mcp']).toBeUndefined();
    expect((await service.browseMcp({ q: 'test' })).items.find((i) => i.id === remote.id)?.installed).toBe(false);
    await service.uninstall(fsItem.id);
    expect(loadConfig().mcpServers['io-test-fs-mcp']).toBeUndefined();
  });

  it('downloads official/open skill archives, installs a skill, detects updates and removes it', async () => {
    const env = setupTestEnv();
    envs.push(env);
    let skillBody = 'Fresh instructions from the open skill.';
    const routes: Record<string, () => Response> = {};
    const archiveKey = (repo: string) => `codeload.github.com/${repo}/tar.gz/refs/heads/main`;
    const installKey = (repo: string) => `codeload.github.com/${repo}/tar.gz/main`;
    const skillArchive = async () => makeArchive('skills-main', {
      'README.md': '# repo',
      'skills/demo-skill/SKILL.md': `---\nname: demo-skill\ndescription: A demo skill for testing documents and docs\n---\n\n# Demo\n\n${skillBody}\n`,
      'skills/demo-skill/script.mjs': 'console.log("demo");',
      'skills/second-skill/SKILL.md': '---\nname: second-skill\ndescription: A design skill for UI work\n---\nDesign things.',
    });
    let skillArchiveBuffer = await skillArchive();
    let otherBuffers: Record<string, Buffer> = {};
    routes[archiveKey('anthropics/skills')] = () => new Response(skillArchiveBuffer);
    routes[installKey('anthropics/skills')] = () => new Response(skillArchiveBuffer);
    const otherRepos = ['openai/skills', 'obra/superpowers', 'vercel-labs/skills'];
    await Promise.all(otherRepos.map(async (repo) => {
      const code = repo.split('/')[0];
      const buf = await makeArchive(`${code}-main`, {
        [`${repo === 'openai/skills' ? 'skills/.curated' : 'skills'}/${code}-skill/SKILL.md`]: `---\nname: ${code}-skill\ndescription: Build web apps with tests and TypeScript code for ${code}\n---\nDo ${code} work.`,
      });
      otherBuffers[repo] = buf;
      routes[archiveKey(repo)] = () => new Response(buf);
      routes[installKey(repo)] = () => new Response(buf);
    }));
    const { fetchImpl } = fixtureFetch(routes);
    const service = new MarketplaceService({ fetchImpl });
    const page = await service.browseSkills();
    expect(page.total).toBe(5);
    expect(page.sources?.map((s) => s.id)).toEqual(expect.arrayContaining(['anthropic', 'openai', 'superpowers', 'vercel']));
    expect(page.warnings).toEqual([]);
    const demo = page.items.find((i) => i.name === 'demo-skill')!;
    expect(demo).toMatchObject({ kind: 'skill', sourceKey: 'anthropic', category: 'writing', folder: 'demo-skill' });
    expect(demo.snippet).toContain('Fresh instructions');
    expect(page.items.find((i) => i.name === 'second-skill')!.category).toBe('design');
    expect(page.items.some((i) => i.name === 'openai-skill' && i.category === 'development')).toBe(true);
    expect((await service.browseSkills({ q: 'design' })).items.map((i) => i.name)).toEqual(['second-skill']);
    expect((await service.browseSkills({ category: 'design' })).items.map((i) => i.name)).toEqual(['second-skill']);

    const installed = await service.install(demo.id);
    expect(installed.record).toMatchObject({ kind: 'skill', installId: 'mk-anthropic-demo-skill', name: 'demo-skill' });
    const skillDir = path.join(env.home, 'skills', 'mk-anthropic-demo-skill');
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('Fresh instructions');
    expect(fs.existsSync(path.join(skillDir, 'script.mjs'))).toBe(true);
    expect(loadContext(env.workspace, loadConfig()).skills.some((s) => s.name === 'demo-skill')).toBe(true);
    const after = await service.browseSkills({ installedOnly: true });
    expect(after.items.map((i) => i.name)).toEqual(['demo-skill']);
    expect(after.items[0]).toMatchObject({ installed: true, updateAvailable: false });

    // Update: changed skill changes its fingerprint; cached catalog refresh marks updateAvailable.
    skillBody = 'Updated instructions v2.';
    skillArchiveBuffer = await skillArchive();
    service.clearCache('skill');
    const updatedCatalog = await service.browseSkills();
    const updatedDemo = updatedCatalog.items.find((i) => i.id === demo.id)!;
    expect(updatedDemo.installed).toBe(true);
    expect(updatedDemo.updateAvailable).toBe(true);
    // loadContext cannot know about catalog updates, only the marketplace UI/API does.
    const updatedInstall = await service.install(demo.id);
    expect(updatedInstall.record.fingerprint).toBe(updatedDemo.sha);
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('Updated instructions v2.');
    expect((await service.browseSkills()).items.find((i) => i.id === demo.id)?.updateAvailable).toBe(false);
    await service.uninstall(demo.id);
    expect(fs.existsSync(skillDir)).toBe(false);
    expect((await service.browseSkills({ installedOnly: true })).items).toEqual([]);
    void otherBuffers;
  });

  it('paginates/filters plugin catalogs and installs Claude-format plugins with skills, commands, MCP and hooks', async () => {
    const env = setupTestEnv();
    envs.push(env);
    const pluginArchive = await makeArchive('claude-plugins-official-main', {
      'plugins/alpha-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'alpha-plugin', version: '1.2.3', description: 'Alpha from manifest', author: { name: 'Acme Inc' }, homepage: 'https://alpha.example' }),
      'plugins/alpha-plugin/commands/hello.md': '---\ndescription: Say hello\n---\nSay hello to $ARGUMENTS.',
      'plugins/alpha-plugin/skills/alpha-skill/SKILL.md': '---\nname: alpha-skill\ndescription: Alpha skill for tests\n---\nDo alpha work.',
      'plugins/alpha-plugin/hooks/hooks.json': JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hook.js' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node $CLAUDE_PLUGIN_ROOT/guard.js' }] }], Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] } }),
      'plugins/alpha-plugin/.mcp.json': JSON.stringify({ mcpServers: { 'alpha-remote': { type: 'http', url: 'https://mcp.alpha.example/mcp', headers: { 'X-A': '1' } }, 'alpha-local': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'], env: { ROOT: '$CLAUDE_PLUGIN_ROOT' } } } }),
      'plugins/alpha-plugin/hook.js': 'console.log("hook");',
      'plugins/alpha-plugin/guard.js': 'console.log("guard");',
      'plugins/alpha-plugin/server.js': 'console.log("mcp");',
    });
    const officialCatalog = {
      name: 'claude-plugins-official',
      plugins: [
        { name: 'alpha-plugin', displayName: 'Alpha Plugin', description: 'Official plugin for alpha tasks', author: { name: 'Acme Inc' }, category: 'productivity', source: './plugins/alpha-plugin', homepage: 'https://alpha.example' },
        { name: 'broken-command', description: 'Platform-only plugin', category: 'development', source: { source: 'command', command: 'xcrun agent plugin path' } },
        { name: 'external-plugin', description: 'External git-subdir plugin', author: { name: 'Beta' }, category: 'Developer Tools', homepage: 'https://beta.example', source: { source: 'git-subdir', url: 'https://github.com/beta/plugins.git', path: 'plugins/ext', ref: 'v1.0.0', sha: 'abcdef1234567890' } },
      ],
    };
    const communityCatalog = {
      name: 'claude-community',
      plugins: [
        { name: 'gamma-plugin', description: 'Community plugin for testing', source: { source: 'url', url: 'https://github.com/gamma/plugin.git', sha: '1111222233334444555566667777888899990000' }, homepage: 'https://gamma.example' },
        { name: 'delta-plugin', description: 'Another community plugin for database work', source: { source: 'url', url: 'https://github.com/delta/plugin.git', sha: 'aaaabbbbccccddddeeeeffff0000111122223333' }, category: 'database' },
      ],
    };
    const { fetchImpl } = fixtureFetch({
      'raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json': () => jsonResponse(officialCatalog),
      'raw.githubusercontent.com/anthropics/claude-plugins-community/main/.claude-plugin/marketplace.json': () => jsonResponse(communityCatalog),
      'codeload.github.com/anthropics/claude-plugins-official/tar.gz/main': () => new Response(pluginArchive),
    });
    const service = new MarketplaceService({ fetchImpl });
    const page1 = await service.browsePlugins({ limit: 2, page: 1 });
    expect(page1.total).toBe(4);
    expect(page1.pages).toBe(2);
    expect(page1.items).toHaveLength(2);
    expect(page1.items[0]).toMatchObject({ id: 'plugin:official:alpha-plugin', kind: 'plugin', name: 'alpha-plugin', title: 'Alpha Plugin', author: 'Acme Inc', category: 'productivity', sourceType: 'relative', subdir: 'plugins/alpha-plugin', sourceKey: 'official' });
    expect(page1.items.map((i) => i.name)).toEqual(['alpha-plugin', 'external-plugin']);
    const page2 = await service.browsePlugins({ limit: 2, page: 2 });
    expect(page2.items.map((i) => i.name)).toEqual(['delta-plugin', 'gamma-plugin']);
    expect(page2.items).toHaveLength(2);
    expect(page1.categories?.map((c) => c.id)).toEqual(expect.arrayContaining(['productivity', 'development', 'database']));
    const page3 = await service.browsePlugins({ limit: 2, page: 3 });
    expect(page3.page).toBe(2);
    expect(page3.items.map((i) => i.name)).toEqual(['delta-plugin', 'gamma-plugin']);
    expect((await service.browsePlugins()).items.find((i) => i.name === 'external-plugin')).toMatchObject({ category: 'development', author: 'Beta', sourceType: 'git-subdir', sha: 'abcdef1234567890' });
    expect((await service.browsePlugins()).items.find((i) => i.name === 'broken-command')).toBeUndefined();
    expect((await service.browsePlugins({ q: 'database' })).items.map((i) => i.name)).toEqual(['delta-plugin']);
    expect((await service.browsePlugins({ category: 'database' })).items.map((i) => i.name)).toEqual(['delta-plugin']);
    expect((await service.browsePlugins({ q: 'alpha' })).items.map((i) => i.name)).toEqual(['alpha-plugin']);

    const alpha = (await service.browsePlugins({ q: 'alpha' })).items[0];
    const installed = await service.install(alpha.id);
    expect(installed.record).toMatchObject({ itemId: 'plugin:official:alpha-plugin', kind: 'plugin', installId: 'mk-official-alpha-plugin', version: '1.2.3' });
    const pluginDir = path.join(env.home, 'plugins', 'mk-official-alpha-plugin');
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8')) as Record<string, unknown>;
    expect(manifest).toMatchObject({ id: 'mk-official-alpha-plugin', name: 'alpha-plugin', version: '1.2.3', author: 'Acme Inc', description: 'Alpha from manifest' });
    expect(loadConfig().plugins.enabled['mk-official-alpha-plugin']).toBe(true);
    const adaptedMcp = JSON.parse(fs.readFileSync(path.join(pluginDir, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, { args?: string[]; env?: Record<string, string> }> };
    expect(adaptedMcp.mcpServers['alpha-local'].args?.[0]).toBe(`${pluginDir}/server.js`);
    expect(adaptedMcp.mcpServers['alpha-local'].env?.ROOT).toBe(pluginDir);
    const adaptedHooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8')) as Record<string, string[]>;
    expect(adaptedHooks).toEqual({ 'session.start': ['node ./hook.js'], 'tool.before': ['node ./guard.js'] });

    const ctx = loadContext(env.workspace, loadConfig());
    const plugin = ctx.plugins.find((p) => p.id === 'mk-official-alpha-plugin')!;
    expect(plugin).toMatchObject({ name: 'alpha-plugin', version: '1.2.3', skills: 1, commands: 1, enabled: true });
    expect([...plugin.mcpServers].sort()).toEqual(['alpha-local', 'alpha-remote']);
    expect(plugin.hooks['session.start']?.[0]).toContain('node ./hook.js');
    expect(ctx.skills.some((s) => s.name === 'alpha-skill')).toBe(true);
    expect(ctx.commands.some((c) => c.name === 'hello')).toBe(true);
    expect(ctx.mcpServers['alpha-remote']).toMatchObject({ transport: 'streamable-http', url: 'https://mcp.alpha.example/mcp', headers: { 'X-A': '1' } });
    expect(ctx.mcpServers['alpha-local']).toMatchObject({ transport: 'stdio', command: 'node', args: [`${pluginDir}/server.js`] });
    expect(ctx.mcpServers['alpha-local'].env?.ROOT).toBe(pluginDir);
    expect((await service.browsePlugins({ q: 'alpha' })).items[0]).toMatchObject({ installed: true, updateAvailable: false });
    expect((await service.browsePlugins({ installedOnly: true })).items.map((i) => i.name)).toEqual(['alpha-plugin']);
    await service.uninstall(alpha.id);
    expect(fs.existsSync(pluginDir)).toBe(false);
    expect(loadConfig().plugins.enabled['mk-official-alpha-plugin']).toBeUndefined();
    expect((await service.listInstalled())).toEqual([]);
  });
});
