#!/usr/bin/env node
// End-to-end UI verification with a real CodesSkal server, built web app, mock LLM
// (OpenAI-compatible HTTP) and a simulated desktop for SkalDeep. Saves screenshots to docs/screenshots.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import sharp from 'sharp';
import * as tar from 'tar';
import { MarketplaceService, startServer } from '../dist/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const shotsDir = path.join(repoRoot, 'docs', 'screenshots');
fs.mkdirSync(shotsDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-ui-'));
const home = path.join(tmp, 'home');
const workspace = path.join(tmp, 'aurora-notes');
const secondProject = path.join(tmp, 'second-project');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(secondProject, { recursive: true });
fs.writeFileSync(path.join(secondProject, 'README.md'), '# Second project\n\nChosen from the new-session workspace picker.\n');
fs.cpSync(path.join(repoRoot, 'examples', 'demo-project'), workspace, { recursive: true });

function git(args) {
  const res = spawnSync('git', args, { cwd: workspace, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
}
git(['init']);
git(['config', 'user.email', 'demo@codeskal.local']);
git(['config', 'user.name', 'CodesSkal Demo']);
git(['add', '-A']);
git(['commit', '-m', 'Aurora Notes 0.9.1-latest.1']);

function mockDesktopSvg() {
  const width = 1280;
  const height = 720;
  const notes = [
    ['Сегодня', 'Собрать заметки по релизу 0.9.1-latest.1'],
    ['Идеи', 'Добавить экспорт в Markdown'],
    ['Покупки', 'Хлеб, кофе, зелёный чай'],
    ['Встреча', 'Обсудить парсер аргументов'],
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1c3b34"/><stop offset="0.55" stop-color="#305b4c"/><stop offset="1" stop-color="#15232b"/></linearGradient>
    <linearGradient id="win" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b211b"/><stop offset="1" stop-color="#121712"/></linearGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="18" stdDeviation="22" flood-color="#000" flood-opacity="0.38"/></filter>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#sky)"/>
  <circle cx="1080" cy="110" r="190" fill="#c8f060" opacity="0.08"/>
  <circle cx="1080" cy="110" r="140" fill="#c8f060" opacity="0.09"/>
  <rect x="0" y="0" width="${width}" height="36" fill="#0b0f0c" opacity="0.9"/>
  <text x="20" y="24" fill="#d7ddcf" font-family="Segoe UI, sans-serif" font-size="13">Рабочий стол</text>
  <text x="1070" y="24" fill="#c8f060" font-family="Consolas, monospace" font-size="12">SkalDeep demo · 14:32</text>
  <g filter="url(#shadow)">
    <rect x="168" y="76" width="944" height="560" rx="14" fill="url(#win)" stroke="#beccb3" stroke-opacity="0.16"/>
    <rect x="168" y="76" width="944" height="42" rx="14" fill="#222a21"/>
    <circle cx="192" cy="97" r="6" fill="#ff8263"/><circle cx="212" cy="97" r="6" fill="#f2b84b"/><circle cx="232" cy="97" r="6" fill="#79d99b"/>
    <text x="256" y="102" fill="#bfc7b6" font-family="Segoe UI, sans-serif" font-size="13" font-weight="600">Aurora Notes</text>
    <rect x="190" y="118" width="212" height="498" rx="8" fill="#121711" stroke="#beccb3" stroke-opacity="0.08"/>
    <text x="208" y="148" fill="#8b9784" font-family="Consolas, monospace" font-size="11" letter-spacing="1.4">ЗАМЕТКИ</text>
    <rect x="200" y="160" width="192" height="36" rx="7" fill="#c8f060"/>
    <text x="260" y="184" fill="#111609" font-family="Segoe UI, sans-serif" font-size="14" font-weight="700">+ Новая заметка</text>
    ${notes.map(([title, body], i) => `<g><rect x="200" y="${222 + i * 82}" width="192" height="70" rx="7" fill="${i === 0 ? '#232d20' : '#181e17'}" stroke="${i === 0 ? '#c8f060' : '#b9c7ae'}" stroke-opacity="${i === 0 ? '0.35' : '0.08'}"/>
      <text x="213" y="${246 + i * 82}" fill="#edf0e5" font-family="Segoe UI, sans-serif" font-size="14" font-weight="650">${title}</text>
      <text x="213" y="${267 + i * 82}" fill="#9ba793" font-family="Segoe UI, sans-serif" font-size="12">${body}</text></g>`).join('')}
    <rect x="426" y="118" width="662" height="498" rx="8" fill="#10150f" stroke="#beccb3" stroke-opacity="0.08"/>
    <text x="458" y="164" fill="#f1f2e8" font-family="Georgia, serif" font-size="32" font-style="italic">Заметки дня</text>
    <text x="458" y="190" fill="#899681" font-family="Consolas, monospace" font-size="11">4 заметки · обновлено только что</text>
    <rect x="458" y="214" width="598" height="1" fill="#beccb3" opacity="0.11"/>
    <rect x="458" y="238" width="598" height="106" rx="10" fill="#1a2219" stroke="#c8f060" stroke-opacity="0.22"/>
    <text x="478" y="270" fill="#c8f060" font-family="Consolas, monospace" font-size="11" letter-spacing="1">СЕГОДНЯ</text>
    <text x="478" y="300" fill="#f1f2e8" font-family="Segoe UI, sans-serif" font-size="20" font-weight="650">Собрать заметки по релизу 0.9.1-latest.1</text>
    <text x="478" y="324" fill="#a8b3a0" font-family="Segoe UI, sans-serif" font-size="14">Проверить README, changelog и подготовить черновик.</text>
    <rect x="458" y="360" width="290" height="100" rx="10" fill="#171d16" stroke="#beccb3" stroke-opacity="0.08"/>
    <text x="476" y="390" fill="#8f9c87" font-family="Consolas, monospace" font-size="10" letter-spacing="1">ИДЕИ</text>
    <text x="476" y="418" fill="#e7ebe0" font-family="Segoe UI, sans-serif" font-size="16" font-weight="600">Добавить экспорт в Markdown</text>
    <text x="476" y="441" fill="#8f9c87" font-family="Segoe UI, sans-serif" font-size="13">Позже: шаблоны и теги</text>
    <rect x="766" y="360" width="290" height="100" rx="10" fill="#171d16" stroke="#beccb3" stroke-opacity="0.08"/>
    <text x="784" y="390" fill="#8f9c87" font-family="Consolas, monospace" font-size="10" letter-spacing="1">ВСТРЕЧА</text>
    <text x="784" y="418" fill="#e7ebe0" font-family="Segoe UI, sans-serif" font-size="16" font-weight="600">Обсудить парсер аргументов</text>
    <text x="784" y="441" fill="#8f9c87" font-family="Segoe UI, sans-serif" font-size="13">Четверг, 11:00</text>
    <rect x="458" y="480" width="598" height="110" rx="10" fill="#151b14" stroke="#beccb3" stroke-opacity="0.08"/>
    <text x="478" y="506" fill="#c8f060" font-family="Consolas, monospace" font-size="11">SkalDeep</text>
    <text x="478" y="532" fill="#d3dacb" font-family="Segoe UI, sans-serif" font-size="15">Вижу экран и готов помочь с заметками.</text>
    <text x="478" y="556" fill="#899681" font-family="Consolas, monospace" font-size="11">курсор → кнопка «Новая заметка»</text>
  </g>
  <g>
    <rect x="0" y="660" width="${width}" height="60" fill="#0a0e0b" opacity="0.94"/>
    <rect x="470" y="676" width="340" height="32" rx="16" fill="#1a2119" stroke="#beccb3" stroke-opacity="0.13"/>
    <circle cx="494" cy="692" r="6" fill="#c8f060"/><rect x="516" y="684" width="52" height="16" rx="4" fill="#2a3426"/>
    <rect x="584" y="676" width="46" height="32" rx="4" fill="#c8f060" opacity="0.16"/>
    <text x="604" y="698" fill="#c8f060" font-family="Consolas, monospace" font-size="13">Aurora</text>
    <text x="1050" y="698" fill="#b7c1ae" font-family="Consolas, monospace" font-size="12">14:32</text>
  </g>
  </svg>`;
}
const desktopBase64 = (await sharp(Buffer.from(mockDesktopSvg())).jpeg({ quality: 82 }).toBuffer()).toString('base64');
const desktopDataUrl = `data:image/jpeg;base64,${desktopBase64}`;
const fakeComputer = {
  configure() {},
  async screenInfo() { return { width: 1280, height: 720 }; },
  async capture() {
    await new Promise((resolve) => setTimeout(resolve, 70));
    const jpeg = Buffer.from(desktopBase64, 'base64');
    return { dataUrl: desktopDataUrl, base64: desktopBase64, jpeg, screenWidth: 1280, screenHeight: 720, width: 1280, height: 720, capturedAt: new Date().toISOString() };
  },
  async execute(action) {
    await new Promise((resolve) => setTimeout(resolve, action.type === 'wait' ? 160 : 360));
  },
};

// 1. Mock OpenAI-compatible provider over real HTTP.
const mock = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'mock-provider.mjs'), '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
let mockStderr = '';
mock.stderr.on('data', (d) => { mockStderr += d.toString(); });
const mockPort = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error(`Mock provider did not start. ${mockStderr}`)), 10000);
  mock.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    const match = /MOCK_PORT=(\d+)/.exec(buf);
    if (match) { clearTimeout(timer); resolve(Number(match[1])); }
  });
  mock.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Mock provider exited early (${code}). ${mockStderr}`)); });
});

process.env.CODESKAL_HOME = home;
process.env.DSH_HOME = path.join(tmp, '.dsh');
delete process.env.DEEPSEEK_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.OPENROUTER_API_KEY;
delete process.env.CODESKAL_API_KEY;

// Open Agent Skills + Cordis/DSH bundle fixtures. CODESKAL_HOME=tmp/home makes tmp the test user home,
// so CodesSkal discovers these exactly like real ~/.agents/skills and ~/.dsh/profiles/* bundles.
fs.mkdirSync(path.join(tmp, '.agents', 'skills', 'demo-agent-skill'), { recursive: true });
fs.writeFileSync(path.join(tmp, '.agents', 'skills', 'demo-agent-skill', 'SKILL.md'), '---\nname: demo-agent-skill\ndescription: Demo skill installed in the shared ~/.agents/skills directory\n---\n\n# Demo agent skill\n\nAlways leave a short verification note.\n');
const dshProfileDir = path.join(tmp, '.dsh', 'profiles', 'desktop');
const dshBundleDir = path.join(dshProfileDir, 'node_modules', '@local', 'dsh-demo-bundle');
fs.mkdirSync(dshBundleDir, { recursive: true });
fs.writeFileSync(path.join(dshProfileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@local/dsh-demo-bundle'] } } }, null, 2));
fs.writeFileSync(path.join(dshBundleDir, 'package.json'), JSON.stringify({ name: '@local/dsh-demo-bundle', version: '1.2.0', private: true, type: 'module', description: 'Demo Cordis toolkit loaded from a DSH profile', exports: { '.': './index.js' }, dsh: { bundle: { patch: './cordis.patch.yml' } } }, null, 2));
fs.writeFileSync(path.join(dshBundleDir, 'cordis.patch.yml'), '- insert:\n    - id: dsh-demo-bundle\n      name: \'@local/dsh-demo-bundle\'\n      config: {}\n');
fs.writeFileSync(path.join(dshBundleDir, 'index.js'), [
  "export const name = 'dsh-demo-bundle';",
  "export function apply(ctx) {",
  "  ctx.tools.register({",
  "    name: 'cordis_demo_ping',",
  "    description: 'Return a greeting from the Cordis bundle and echo the supplied text.',",
  "    parameters: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },",
  "    async execute(args) { return 'Cordis услышал: ' + (args.text || 'привет'); },",
  "  });",
  "}",
  '',
].join('\n'));

// Local, deterministic marketplace fixtures: the marketplace UI and its real backend service run against
// open-catalog-shaped data served through an injected fetch, so CI does not depend on GitHub or registry uptime.
async function makeMarketplaceTar(prefix, files) {
  const root = fs.mkdtempSync(path.join(tmp, 'mkt-tar-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(root, prefix, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    const stream = tar.c({ gzip: true, cwd: root, portable: true }, [prefix]);
    const chunks = [];
    await new Promise((resolve, reject) => {
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('end', resolve);
      stream.on('error', reject);
    });
    return Buffer.concat(chunks);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function createMarketplaceFixture() {
  const registryServers = [
    {
      server: { name: 'com.demo/github-mcp', title: 'Demo GitHub MCP', description: 'Search repositories, issues and pull requests in GitHub.', version: '1.4.0', websiteUrl: 'https://example.org/github-mcp', repository: { url: 'https://github.com/demo/github-mcp', source: 'github' }, packages: [{ registryType: 'npm', identifier: 'demo-github-mcp', version: '1.4.0', runtimeHint: 'npx', transport: { type: 'stdio' }, packageArguments: [{ type: 'positional', value: '--readonly' }], environmentVariables: [{ name: 'DEMO_TOKEN', description: 'Personal access token for the demo server', isRequired: true, isSecret: true }] }] },
      _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true, updatedAt: '2026-01-02T10:00:00Z' } },
    },
    {
      server: { name: 'io.demo/remote-notes', title: 'Demo Notes', description: 'Remote notes server over Streamable HTTP with an optional authorization header.', version: '2.0.0', websiteUrl: 'https://example.org/notes', remotes: [{ type: 'streamable-http', url: 'https://notes.demo.local/mcp', headers: [{ name: 'Authorization', description: 'Bearer token for the demo notes server', isSecret: true, placeholder: 'Bearer …' }] }] },
      _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true, updatedAt: '2026-01-03T10:00:00Z' } },
    },
    {
      server: { name: 'io.demo/sqlite-mcp', title: 'Demo SQLite', description: 'Query local SQLite databases and inspect schemas safely.', version: '0.9.1-latest.1', packages: [{ registryType: 'pypi', identifier: 'demo-sqlite-mcp', version: '0.9.1-latest.1', runtimeHint: 'uvx', transport: { type: 'stdio' }, environmentVariables: [{ name: 'DB_PATH', description: 'Path to the database file', default: './data.db' }] }] },
      _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
    },
    {
      server: { name: 'io.demo/browser-mcp', title: 'Demo Browser', description: 'Browser automation and web search with Playwright.', version: '3.1.0', repository: { url: 'https://github.com/demo/browser-mcp', source: 'github' }, remotes: [{ type: 'streamable-http', url: 'https://browser.demo.local/mcp' }] },
      _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
    },
  ];
  const officialCatalog = {
    name: 'claude-plugins-official',
    plugins: [
      { name: 'demo-plugin', displayName: 'Demo Plugin', description: 'Plugin with skills, commands, MCP configuration and adapted hooks.', author: { name: 'CodesSkal Demo' }, category: 'productivity', source: './plugins/demo-plugin', homepage: 'https://example.org/demo-plugin' },
      { name: 'github-tools', displayName: 'GitHub Tools', description: 'Review pull requests, triage issues and inspect repositories from your agent.', author: { name: 'Octo Demo' }, category: 'development', source: './plugins/github-tools', homepage: 'https://example.org/github-tools' },
      { name: 'design-review', displayName: 'Design Review', description: 'Check UI consistency and accessibility during design reviews.', author: { name: 'Studio Demo' }, category: 'design', source: './plugins/design-review', homepage: 'https://example.org/design-review' },
    ],
  };
  const communityCatalog = {
    name: 'claude-community',
    plugins: [
      { name: 'compliance-check', description: 'Community plugin for security and compliance checks.', category: 'security', source: { source: 'url', url: 'https://github.com/community/compliance-plugin.git', sha: '1111222233334444555566667777888899990000' }, homepage: 'https://example.org/compliance' },
      { name: 'data-explorer', description: 'Community plugin for database exploration.', category: 'database', source: { source: 'url', url: 'https://github.com/community/data-plugin.git', sha: 'aaaabbbbccccddddeeeeffff0000111122223333' }, homepage: 'https://example.org/data' },
    ],
  };
  const anthropicSkills = await makeMarketplaceTar('skills-main', {
    'skills/demo-docs/SKILL.md': '---\nname: demo-docs\ndescription: Create polished documents and docs from Markdown outlines\n---\n\n# Demo Docs\n\nTurn rough notes into clear structured documents.',
    'skills/demo-design/SKILL.md': '---\nname: demo-design\ndescription: Design UI themes and canvas layouts for product pages\n---\n\n# Demo Design\n\nBuild coherent interface themes.',
  });
  const openaiSkills = await makeMarketplaceTar('skills-main', {
    'skills/.curated/openai-demo/SKILL.md': '---\nname: openai-demo\ndescription: Build web apps with tests and TypeScript code for OpenAI projects\n---\n\nBuild apps carefully.',
  });
  const obraSkills = await makeMarketplaceTar('superpowers-main', {
    'skills/obra-demo/SKILL.md': '---\nname: obra-demo\ndescription: Brainstorm and plan a software workflow before coding\n---\n\nPlan first.',
  });
  const vercelSkills = await makeMarketplaceTar('skills-main', {
    'skills/vercel-demo/SKILL.md': '---\nname: vercel-demo\ndescription: Find and install agent skills from open repositories\n---\n\nDiscover skills.',
  });
  const pluginArchive = await makeMarketplaceTar('claude-plugins-official-main', {
    'plugins/demo-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo-plugin', version: '1.3.0', description: 'Demo plugin from the official catalog', author: { name: 'CodesSkal Demo' }, homepage: 'https://example.org/demo-plugin' }),
    'plugins/demo-plugin/skills/demo-plugin-skill/SKILL.md': '---\nname: demo-plugin-skill\ndescription: Skill shipped inside the demo plugin\n---\n\nFollow the demo checklist.',
    'plugins/demo-plugin/commands/demo-command.md': '---\ndescription: Run the demo plugin command\n---\n\nHello $ARGUMENTS from the demo plugin.',
    'plugins/demo-plugin/hooks/hooks.json': JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hook.js' }] }] } }),
    'plugins/demo-plugin/hook.js': 'console.log("demo hook");',
    'plugins/demo-plugin/.mcp.json': JSON.stringify({ mcpServers: { 'demo-plugin-remote': { type: 'http', url: 'https://demo-plugin.example/mcp', headers: { 'X-Plugin': 'demo' } }, 'demo-plugin-local': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] } } }),
    'plugins/demo-plugin/server.js': 'console.log("demo plugin mcp");',
  });
  const archives = {
    'anthropics/skills': anthropicSkills,
    'openai/skills': openaiSkills,
    'obra/superpowers': obraSkills,
    'vercel-labs/skills': vercelSkills,
    'anthropics/claude-plugins-official': pluginArchive,
  };
  const fetchImpl = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (parsed.hostname === 'registry.modelcontextprotocol.io') {
      if (parsed.pathname.startsWith('/v0/servers/')) {
        const encoded = parsed.pathname.slice('/v0/servers/'.length).replace(/\/versions\/latest$/, '');
        const found = registryServers.find((entry) => entry.server.name === decodeURIComponent(encoded));
        return found ? json(found) : json({ error: 'not found' }, 404);
      }
      const search = (parsed.searchParams.get('search') || '').toLowerCase();
      const limit = Number(parsed.searchParams.get('limit') || 24);
      const filtered = registryServers.filter((entry) => !search || `${entry.server.name} ${entry.server.title} ${entry.server.description}`.toLowerCase().includes(search));
      return json({ servers: filtered.slice(0, limit), metadata: { count: filtered.length } });
    }
    if (parsed.hostname === 'raw.githubusercontent.com') {
      if (parsed.pathname.includes('claude-plugins-official/main/.claude-plugin/marketplace.json')) return json(officialCatalog);
      if (parsed.pathname.includes('claude-plugins-community/main/.claude-plugin/marketplace.json')) return json(communityCatalog);
    }
    if (parsed.hostname === 'codeload.github.com') {
      const key = ['anthropics/skills', 'openai/skills', 'obra/superpowers', 'vercel-labs/skills', 'anthropics/claude-plugins-official'].find((repo) => parsed.pathname.startsWith(`/${repo}/tar.gz/`));
      if (key) return new Response(archives[key]);
    }
    return json({ error: `no marketplace fixture for ${url}` }, 404);
  };
  return new MarketplaceService({ fetchImpl, cacheDir: path.join(tmp, 'marketplace-cache') });
}

// The server advertises process.cwd() as the default workspace; run it from the demo copy.
process.chdir(workspace);
const marketplace = await createMarketplaceFixture();
// Deterministic GitHub branch update manifests: branch "global" is the stable channel,
// branch "dev-latest" is the newer preview channel.
const appVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
const versionParts = appVersion.split('.').map(Number);
const latestVersion = `${versionParts[0]}.${versionParts[1]}.${versionParts[2] + 1}-latest.1`;
const updateFetchImpl = async (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const parsed = new URL(url);
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (parsed.hostname === 'raw.githubusercontent.com' || parsed.hostname === 'api.github.com') {
    const branch = parsed.hostname === 'raw.githubusercontent.com'
      ? parsed.pathname.match(/^\/skaletun\/CodesSkal\/(global|dev-latest)\/UPDATE\.json$/)?.[1]
      : new URLSearchParams(parsed.search).get('ref');
    if (branch === 'global') return json({
      version: appVersion, channel: 'global', publishedAt: '2026-12-24T10:00:00Z', commit: 'global050abcdef',
      notes: ['Кастомный установщик Windows с брендингом Skaldraft', 'Проверка обновлений: Global из ветки global, Latest из dev-latest', 'Локальные аудиомодели и вложения через @'],
      downloads: { windows: 'https://github.com/skaletun/CodesSkal/releases', linux: 'https://github.com/skaletun/CodesSkal/releases' },
      releaseUrl: 'https://github.com/skaletun/CodesSkal/releases',
    });
    if (branch === 'dev-latest') return json({
      version: latestVersion, channel: 'latest', publishedAt: '2026-12-25T10:00:00Z', commit: 'devlatest0abcdef',
      notes: ['Свежая сборка из ветки dev-latest — может содержать ошибки', 'Новые эксперименты с интерфейсом и инструментами', 'Проверяйте на своём проекте перед повседневным использованием'],
      downloads: { windows: `https://github.com/skaletun/CodesSkal/releases/tag/v${latestVersion}`, linux: `https://github.com/skaletun/CodesSkal/releases/tag/v${latestVersion}` },
      releaseUrl: `https://github.com/skaletun/CodesSkal/releases/tag/v${latestVersion}`,
    });
  }
  return new Response(JSON.stringify({ error: `no update fixture for ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
};
const running = await startServer({ port: 0, host: '127.0.0.1', serveWeb: true, quiet: true, runtimeOptions: { computer: fakeComputer, marketplace, updateFetchImpl } });
const base = running.url;
const api = async (pathname, method = 'GET', body) => {
  const res = await fetch(`${base}${pathname}`, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${pathname}: ${data.error || res.status}`);
  return data;
};
await api('/api/config', 'PUT', {
  profiles: { deepseek: { baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'mock-key', model: 'mock-coder', models: ['mock-coder', 'mock-coder-pro'], builtin: true } },
  agent: { defaultMode: 'agent', maxSteps: 24 },
  computer: { stepDelayMs: 40, voiceAutoSpeak: false, mouseSpeed: 'normal' },
  ui: { locale: 'ru' },
});

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const consoleErrors = [];
const pageErrors = [];
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
page.on('pageerror', (error) => pageErrors.push(error.message));
const shot = async (name) => { await page.screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: false }); };
const results = [];
const check = (name, condition, detail = '') => { results.push({ name, ok: !!condition, detail }); console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };

try {
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForSelector('.empty-hero', { timeout: 15000 });
  await page.waitForTimeout(350);
  await shot('01-hero');
  check('hero rendered', await page.locator('.hero-title').isVisible());
  const swRegistered = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return false;
    for (let i = 0; i < 24; i++) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      if (registrations.length > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return false;
  });
  check('PWA service worker registered for offline shell', swRegistered);
  check('no setup warning after mock provider config', (await page.locator('.setup-banner').count()) === 0);
  check('Russian UI by default', (await page.locator('.new-session-btn').innerText()).includes('Новая сессия'));
  check('no horizontal overflow on desktop', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));

  // Chat run with real tool calls and human approvals.
  await page.locator('.composer-input').fill('Проверь проект и подготовь заметки о релизе');
  await page.locator('.composer-input').press('Enter');
  let approvalsClicked = 0;
  const deadline = Date.now() + 45000;
  let sawApproval = false;
  let sawApprovalShot = false;
  while (Date.now() < deadline) {
    const finalVisible = await page.locator('.msg-row-assistant .assistant-markdown').filter({ hasText: 'Релиз готов к проверке' }).count();
    const approval = page.locator('.approval-card');
    if (await approval.count()) {
      sawApproval = true;
      if (!sawApprovalShot) {
        sawApprovalShot = true;
        await page.waitForTimeout(260);
        await shot('02-approval');
        check('approval card shows a concrete diff', (await approval.locator('.approval-detail').innerText()).includes('RELEASE_NOTES.md'));
        check('approval offers allow / always / reject actions', (await approval.locator('.approval-actions .btn').count()) === 3);
      }
      const title = await approval.locator('.approval-title').innerText();
      const button = approvalsClicked === 0 ? approval.locator('.approval-actions .btn-secondary') : approval.locator('.approval-actions .btn-primary');
      if (await button.count()) {
        await button.click();
        approvalsClicked++;
        console.log(`  approved: ${title}`);
        await page.waitForTimeout(260);
      }
    }
    if (finalVisible && approvalsClicked >= 2 && (await page.locator('.composer .stop-btn').count()) === 0) break;
    await page.waitForTimeout(120);
  }
  await page.waitForFunction(() => !document.querySelector('.composer .stop-btn') && !document.querySelector('.chat-loading'), null, { timeout: 20000 });
  await page.waitForTimeout(600);
  const finalText = await page.locator('.msg-row-assistant .assistant-markdown').last().innerText();
  check('assistant completed release task', finalText.includes('Релиз готов к проверке'), `approvals clicked: ${approvalsClicked}`);
  check('two approvals were requested in Agent mode', approvalsClicked === 2 && sawApproval, `count=${approvalsClicked}`);
  check('tool cards were rendered', (await page.locator('.tool-card').count()) >= 6, `cards=${await page.locator('.tool-card').count()}`);
  check('plan is pinned above the composer with completed steps', (await page.locator('.pinned-plan .pinned-plan-item.is-done').count()) === 3 && (await page.locator('.composer-dock .pinned-plan').count()) === 1);
  await shot('03-chat');

  // Automatic context compaction: lower the budget for this session and send one more message.
  await api('/api/config', 'PUT', { agent: { autoCompact: true, contextBudgetTokens: 900, compactThreshold: 0.4 } });
  await page.locator('.composer-input').fill('Кратко повтори, что уже сделано');
  await page.locator('.composer-input').press('Enter');
  await page.waitForSelector('.compaction-banner', { timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('.composer .stop-btn') && !document.querySelector('.chat-loading'), null, { timeout: 20000 });
  await page.waitForTimeout(500);
  await page.locator('.compaction-toggle').click();
  const compactionText = await page.locator('.compaction-banner').innerText();
  check('automatic compaction banner is shown with a real summary', compactionText.includes('Контекст сжат автоматически') && compactionText.includes('Старая') === false && compactionText.includes('RELEASE_NOTES.md'));
  await page.locator('.messages-scroll').evaluate((el) => el.scrollTo({ top: 0 }));
  await page.waitForTimeout(220);
  await shot('03b-compaction');
  await api('/api/config', 'PUT', { agent: { contextBudgetTokens: 64000, compactThreshold: 0.72 } });
  await page.locator('.messages-scroll').evaluate((el) => el.scrollTo({ top: el.scrollHeight }));

  // Git tab and diff.
  if ((await page.locator('.right-panel.is-open').count()) === 0) {
    await page.locator('.topbar-panel-toggle').click();
    await page.waitForSelector('.right-panel.is-open');
    await page.waitForTimeout(240);
  }
  await page.locator('.right-tab', { hasText: 'Git' }).click();
  await page.waitForSelector('.git-file-row', { timeout: 8000 });
  await page.locator('.git-file-row', { hasText: 'RELEASE_NOTES.md' }).click();
  await page.waitForSelector('.git-diff .diff-view', { timeout: 8000 });
  await page.waitForTimeout(200);
  await shot('04-git-diff');
  check('git panel shows the new untracked file diff', (await page.locator('.git-diff').innerText()).includes('+'));

  // File explorer + preview modal.
  await page.locator('.right-tab', { hasText: 'Файлы' }).click();
  await page.waitForSelector('.ft-row', { timeout: 8000 });
  await page.locator('.ft-row', { hasText: 'README.md' }).click();
  await page.waitForSelector('.file-preview-modal .file-preview-code', { timeout: 8000 });
  await page.waitForTimeout(200);
  await shot('05-file-preview');
  check('file preview modal shows numbered content', (await page.locator('.file-preview-code .fp-ln').count()) > 5);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.file-preview-modal', { state: 'detached', timeout: 4000 });

  // Real PTY terminal (xterm.js + node-pty over WebSocket).
  await page.locator('.right-tab', { hasText: 'Терминал' }).click();
  await page.waitForSelector('.terminal-toolbar', { timeout: 12000 });
  await page.waitForSelector('.terminal-status-dot.status-connected', { timeout: 20000 });
  await page.waitForTimeout(400);
  await page.locator('.terminal-host').click({ position: { x: 110, y: 90 } });
  await page.keyboard.type('node -e "console.log([\'UI\', \'PTY\', 6*7].join(\'_\'))"');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (document.querySelector('.terminal-host')?.textContent || '').includes('UI_PTY_42'), null, { timeout: 15000 });
  check('PTY terminal executes interactive input', true);
  await shot('05b-terminal');

  // Command palette.
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.palette-card');
  await page.locator('.palette-input').fill('SkalDeep');
  await page.waitForTimeout(160);
  await shot('06-palette');
  check('command palette finds SkalDeep', (await page.locator('.palette-list').innerText()).includes('SkalDeep'));
  await page.keyboard.press('Escape');
  await page.waitForSelector('.palette-card', { state: 'detached' });

  // Settings: appearance, paper theme, providers, data.
  await page.goto(`${base}/settings`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.theme-grid');
  await page.waitForTimeout(280);
  await page.locator('.theme-card', { hasText: 'Обсидиан' }).click();
  await page.waitForTimeout(500);
  await shot('07-settings-appearance');
  await page.locator('.theme-card', { hasText: 'Бумага' }).click();
  await page.waitForTimeout(700);
  await page.locator('.settings-page').evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(220);
  check('Paper theme applied', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'paper');
  await shot('08-settings-paper');
  await page.locator('.theme-card', { hasText: 'Обсидиан' }).click();
  await page.waitForTimeout(180);
  await page.locator('.settings-nav-item', { hasText: 'Модель и провайдеры' }).click();
  await page.waitForSelector('.providers-layout');
  await page.waitForTimeout(280);
  await shot('09-settings-providers');
  check('provider editor shows mock deepseek profile', (await page.locator('.provider-editor').innerText()).includes('mock-coder'));
  // Custom provider: check models button queries GET /v1/models and fills model hints + default/vision/audio models.
  await page.locator('.provider-add-btn').click();
  await page.waitForSelector('#new-profile-name');
  await page.locator('#new-profile-name').fill('Mock Gateway');
  await page.locator('#new-profile-id').fill('mock-gateway');
  await page.locator('#profile-baseurl').fill(`http://127.0.0.1:${mockPort}/v1`);
  await page.locator('#profile-apikey').fill('mock-key');
  await page.waitForFunction(() => !document.querySelector('.discover-models-btn')?.disabled);
  await page.locator('.discover-models-btn').click();
  await page.waitForSelector('.model-discovery-result', { timeout: 15000 });
  const discoveredDefault = await page.locator('#profile-model').inputValue();
  const discoveredModels = await page.locator('#profile-models').inputValue();
  const discoveredVision = await page.locator('#profile-vision').inputValue();
  const discoveredAudio = await page.locator('#profile-audio').inputValue();
  check(
    'model check fills default, vision and audio models automatically',
    discoveredDefault === 'mock-coder-pro' && discoveredVision === 'mock-vision' && discoveredAudio === 'mock-audio-preview',
    `default=${discoveredDefault}; vision=${discoveredVision}; audio=${discoveredAudio}`,
  );
  check(
    'model check adds every discovered model, including non-chat ones, to hints',
    ['mock-coder', 'mock-coder-pro', 'mock-vision', 'mock-audio-preview', 'text-embedding-3-small', 'whisper-1', 'tts-1', 'dall-e-3'].every((m) => discoveredModels.includes(m)),
  );
  check('model discovery shows a summary of found models', (await page.locator('.model-discovery-counts').innerText()).includes('8 моделей'));
  // Dismiss the transient toast and centre the auto-filled model fields for a readable screenshot.
  for (const closeButton of await page.locator('.toast-close').all()) await closeButton.click().catch(() => undefined);
  await page.locator('#profile-models').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(280);
  await shot('09b-provider-discovery');
  await page.locator('.provider-editor-foot-right .btn-primary').click();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.provider-list-item')).some((el) => el.textContent?.includes('Mock Gateway')), null, { timeout: 10000 });
  const savedGateway = await api('/api/config');
  const gatewayProfile = savedGateway.config.profiles['mock-gateway'];
  check(
    'custom provider saves discovered model catalog',
    gatewayProfile?.model === 'mock-coder-pro' && gatewayProfile?.visionModel === 'mock-vision' && gatewayProfile?.audioModel === 'mock-audio-preview' && gatewayProfile?.models?.length === 8,
    `models=${gatewayProfile?.models?.length}`,
  );
  await page.locator('.settings-nav-item', { hasText: 'Агент и режимы' }).click();
  await page.waitForSelector('.modes-grid');
  await page.waitForTimeout(220);
  await shot('10-settings-agent');
  await page.locator('.settings-nav-item', { hasText: 'Система и данные' }).click();
  await page.waitForSelector('.data-facts');
  await page.locator('.settings-section-head .btn', { hasText: 'Проверить окружение' }).click();
  await page.waitForSelector('.doctor-list', { timeout: 25000 });
  await page.waitForTimeout(260);
  await shot('11-diagnostics');
  check('diagnostics runs', (await page.locator('.doctor-row').count()) >= 4);
  // MCP remote transports and OAuth controls.
  await page.locator('.settings-nav-item', { hasText: 'MCP-серверы' }).click();
  await page.waitForSelector('.mcp-quick-add');
  await page.locator('.mcp-quick-add .rule-chip-btn', { hasText: 'HTTP / SSE' }).click();
  await page.waitForSelector('.mcp-oauth-bar');
  check('MCP settings expose HTTP/SSE transport and OAuth flow', (await page.locator('.mcp-transport-select').inputValue()) === 'streamable-http' && (await page.locator('.mcp-oauth-bar .btn').count()) === 1);
  await page.locator('.mcp-oauth-bar').scrollIntoViewIfNeeded();
  await page.waitForTimeout(180);
  await shot('11b-settings-mcp');
  // Built-in local STT option.
  await page.locator('.settings-nav-item', { hasText: 'Медиа и голос' }).click();
  await page.waitForSelector('#stt-engine');
  check('media settings offer built-in local Whisper', (await page.locator('#stt-engine option[value="local"]').count()) === 1 && (await page.locator('#stt-engine').inputValue()) === 'auto');
  await page.locator('#stt-engine').scrollIntoViewIfNeeded();
  await page.waitForTimeout(180);
  await shot('11c-settings-stt');
  // Cordis/DSH bundles and skills from open agent directories.
  await page.locator('.settings-nav-item', { hasText: 'Плагины и навыки' }).click();
  await page.waitForSelector('.plugin-cards');
  await page.waitForFunction(() => document.querySelector('.plugin-cards')?.textContent?.includes('dsh-demo-bundle'), null, { timeout: 10000 });
  await page.locator('.settings-page').evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(240);
  const pluginSettingsText = await page.locator('.settings-content').innerText();
  check('settings shows installed Cordis/DSH bundle as a plugin', pluginSettingsText.includes('dsh-demo-bundle') && pluginSettingsText.includes('DSH / Cordis') && pluginSettingsText.includes('Demo Cordis toolkit'));
  check('settings discovers skills from ~/.agents/skills', pluginSettingsText.includes('demo-agent-skill') && pluginSettingsText.includes('~/.agents/skills'));
  await shot('11d-settings-plugins');

  // Update checker: Global (stable branch) and Latest (dev-latest preview).
  await page.locator('.settings-nav-item', { hasText: 'Обновления' }).click();
  await page.waitForSelector('.updates-settings');
  await page.waitForSelector('.updates-uptodate', { timeout: 10000 });
  const globalUpdateText = await page.locator('.updates-settings').innerText();
  check('Global update channel reports the stable branch as up to date', globalUpdateText.includes('Установлена последняя версия') && globalUpdateText.includes('Global') && globalUpdateText.includes('global'));
  await page.locator('.updates-channel', { hasText: 'Latest' }).click();
  await page.waitForSelector('.updates-available', { timeout: 10000 });
  const latestUpdateText = await page.locator('.updates-settings').innerText();
  check('Latest update channel reads the dev-latest branch and shows a newer preview', latestUpdateText.includes(`v${latestVersion}`) && latestUpdateText.includes('dev-latest') && latestUpdateText.includes('может содержать ошибки'));
  const sidebarBadge = await page.locator('.sidebar-update-link .sidebar-update-badge').innerText();
  check('available update is visible in the sidebar', sidebarBadge === 'Latest');
  const updateCfg = await api('/api/config');
  check('update channel choice is persisted', updateCfg.config.updates?.channel === 'latest' && updateCfg.config.updates?.autoCheck === true);
  await page.locator('.updates-result-section').scrollIntoViewIfNeeded();
  await page.waitForTimeout(220);
  await shot('11e-settings-updates');
  await page.locator('.updates-channel', { hasText: 'Global' }).click();
  await page.waitForSelector('.updates-uptodate', { timeout: 10000 });

  // English locale switch then back to Russian for SkalDeep.
  await page.locator('.settings-nav-item', { hasText: 'Система и данные' }).click();
  await page.waitForSelector('.data-language');
  await page.locator('.data-language .segment', { hasText: 'EN' }).click();
  await page.waitForTimeout(320);
  check('English locale applied', (await page.locator('.settings-nav-item').first().innerText()).includes('Appearance'));
  await shot('12-settings-english');
  await page.locator('.data-language .segment', { hasText: 'RU' }).click();
  await page.waitForTimeout(250);
  // Return to the paper-first default so SkalDeep and Marketplace shots show the primary art direction.
  await page.locator('.settings-nav-item', { hasText: 'Внешний вид' }).click();
  await page.waitForSelector('.theme-grid');
  await page.locator('.theme-card', { hasText: 'Бумага' }).click();
  await page.waitForTimeout(500);

  // SkalDeep cockpit with simulated desktop.
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForSelector('.empty-hero');
  await page.locator('.sidebar-link', { hasText: 'SkalDeep' }).click();
  await page.waitForSelector('.deep-page');
  await page.waitForTimeout(300);
  await shot('13-skaldeep-idle');
  check('SkalDeep exposes Act, Dry-run and Guide modes', (await page.locator('.deep-mode-btn').count()) === 3 && (await page.locator('.deep-mode-btn.is-active').innerText()).includes('Действие'));

  // Dry run: plans the exact same steps but posts no mouse or keyboard input.
  await page.locator('.deep-mode-btn', { hasText: 'Превью' }).click();
  await page.waitForFunction(() => document.querySelector('.deep-mode-btn.is-active')?.textContent?.includes('Превью'), null, { timeout: 5000 });
  await page.locator('#deep-goal').fill('Открой окно новой заметки в Aurora Notes');
  await page.locator('.deep-start').click();
  await page.waitForSelector('.deep-done-note', { timeout: 20000 });
  await page.waitForTimeout(200);
  const dryState = await api('/api/skaldeep/state');
  check('dry-run mode completes a plan without real input', dryState.state.mode === 'dry-run' && dryState.state.status === 'done' && dryState.state.steps.length === 3 && (await page.locator('.deep-mode-chip').innerText()).includes('Только предпросмотр'), `mode=${dryState.state.mode} steps=${dryState.state.steps.length}`);
  await shot('13b-skaldeep-dryrun');
  await page.locator('.deep-reset-btn').click();
  await page.waitForSelector('.deep-live-tag.status-idle', { timeout: 5000 });

  // Safety gate: typing + Enter is classified as a potential send; approval is required before any input is posted.
  await page.locator('.deep-mode-btn', { hasText: 'Действие' }).click();
  await page.waitForFunction(() => document.querySelector('.deep-mode-btn.is-active')?.textContent?.includes('Действие'), null, { timeout: 5000 });
  await page.locator('#deep-goal').fill('Отправь сообщение «Готово»');
  await page.locator('.deep-start').click();
  await page.waitForSelector('.deep-approval-card', { timeout: 10000 });
  const approvalText = await page.locator('.deep-approval-card').innerText();
  check('risky send asks for confirmation with a readable action preview', approvalText.includes('Нужно ваше подтверждение') && approvalText.includes('Важное действие') && approvalText.includes('Отправка сообщения') && approvalText.includes('ENTER') && approvalText.includes('Разрешить') && approvalText.includes('Отклонить'));
  check('SkalDeep is visibly waiting for approval', (await page.locator('.deep-live-tag').innerText()).includes('Ждёт подтверждения'));
  await page.waitForTimeout(180);
  await shot('13c-skaldeep-approval');
  await page.locator('.deep-approval-card .btn-primary').click();
  await page.waitForSelector('.deep-done-note', { timeout: 15000 });
  const approvedState = await api('/api/skaldeep/state');
  check('approved action runs and verifier confirms completion', approvedState.state.status === 'done' && approvedState.state.pendingApproval === undefined && approvedState.state.verification?.status === 'verified' && (await page.locator('.deep-page').innerText()).includes('Сообщение отправлено.'), `verification=${approvedState.state.verification?.status}`);
  await page.locator('.deep-reset-btn').click();
  await page.waitForSelector('.deep-live-tag.status-idle', { timeout: 5000 });

  const continuousToggle = page.locator('.deep-continuous-toggle');
  if ((await continuousToggle.getAttribute('aria-pressed')) !== 'true') {
    await continuousToggle.click();
    await page.waitForFunction(() => document.querySelector('.deep-continuous-toggle')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
  }
  await page.locator('#deep-goal').fill('Открой окно новой заметки в Aurora Notes');
  await page.locator('.deep-start').click();
  await page.waitForSelector('.deep-action-chip', { timeout: 12000 });
  await page.waitForTimeout(190);
  await shot('14-skaldeep-running');
  await page.waitForSelector('.deep-done-note', { timeout: 20000 });
  await page.waitForTimeout(260);
  await shot('15-skaldeep-done');
  await page.waitForSelector('.deep-watch-banner', { timeout: 5000 });
  const deepText = await page.locator('.deep-page').innerText();
  check('SkalDeep finishes with a summary', deepText.includes('Открыто окно создания заметки'));
  check('SkalDeep shows timeline steps', (await page.locator('.deep-step').count()) === 3, `steps=${await page.locator('.deep-step').count()}`);
  check('continuous SkalDeep stays in watch mode after finish', deepText.toLowerCase().includes('наблюдает') && (await page.locator('.deep-watch-banner').count()) === 1 && (await page.locator('.deep-continuous-toggle').getAttribute('aria-pressed')) === 'true');
  // New objective in watch mode starts a fresh phase in the same session.
  await page.locator('.deep-steer-input').fill('Теперь открой настройки');
  await page.locator('.deep-steer-input').press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.deep-step').length >= 6 && !!document.querySelector('.deep-watch-banner'), null, { timeout: 20000 });
  await page.waitForTimeout(250);
  check('new objective continues the continuous session', (await page.locator('.deep-step').count()) === 6, `steps=${await page.locator('.deep-step').count()}`);
  await shot('15b-skaldeep-watch');
  await page.locator('.deep-reset-btn').click();
  await page.waitForSelector('.deep-live-tag.status-stopped', { timeout: 5000 });
  check('Stop ends continuous SkalDeep', (await page.locator('.deep-live-tag.status-stopped').count()) === 1);

  // Interactive overlay served by the real backend: voice runtime, HUD controls, idle wake pill and voice-driven approval.
  {
    const overlay = await context.newPage();
    const overlayErrors = [];
    overlay.on('pageerror', (e) => overlayErrors.push(String(e)));
    await overlay.goto(base + '/overlay.html', { waitUntil: 'domcontentloaded' });
    await overlay.waitForFunction(() => typeof window.SkalDeepVoice === 'function' && typeof window.SkalDeepSpeech === 'function' && document.querySelectorAll('#hud button').length >= 7, null, { timeout: 8000 });
    // The browser preview has no Electron preload; in the desktop app the same calls go through codeskalDesktop IPC.
    await overlay.evaluate(() => { if (!window.codeskalDesktop) window.__overlayInteractivity = []; window.codeskalDesktop = { isDesktop: false, setOverlayInteractive: (v) => { (window.__overlayInteractivity = window.__overlayInteractivity || []).push(v); } }; });
    check('overlay exposes voice runtime, HUD controls and interactive bridge', overlayErrors.length === 0 && (await overlay.locator('#hud .hud-controls button').count()) >= 4 && (await overlay.locator('#approvalRow button').count()) === 3);
    const iconBox = await overlay.evaluate(() => {
      document.body.classList.add('is-active');
      const el = document.querySelector('#micBtn svg'); el.style.width = ''; el.style.height = '';
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    check('HUD icons keep their 16px size (no global SVG stretching bug)', iconBox.width >= 14 && iconBox.width <= 20 && iconBox.height >= 14 && iconBox.height <= 20, JSON.stringify(iconBox));
    await overlay.evaluate(() => { document.body.classList.remove('is-active'); document.body.classList.add('is-lit', 'is-wake'); document.getElementById('wake').style.display = 'inline-flex'; });
    await overlay.evaluate(() => { document.body.classList.remove('is-active'); });
    const wakeBox = await overlay.locator('#wake').boundingBox();
    check('idle overlay pill is a real command bar with text input and mic toggle', !!wakeBox && wakeBox.width > 400 && wakeBox.height >= 40 && (await overlay.locator('#wakeInput').isVisible()) && (await overlay.locator('#wakeSend').isVisible()) && (await overlay.locator('#wakeMic').isVisible()), JSON.stringify(wakeBox));
    // Background SSE state pushes the HUD when a task waits for confirmation.
    await page.locator('.sidebar-link', { hasText: 'SkalDeep' }).click();
    await page.waitForSelector('.deep-page');
    await page.locator('.deep-mode-btn', { hasText: 'Действие' }).click();
    await page.waitForFunction(() => document.querySelector('.deep-mode-btn.is-active')?.textContent?.includes('Действие'), null, { timeout: 5000 });
    await overlay.evaluate(() => { document.body.classList.add('is-lit', 'is-wake'); document.getElementById('wake').style.display = 'inline-flex'; });
    const strayAudit = await overlay.evaluate(() => {
      const allowed = new Set(['svg', 'hud', 'wake']);
      const extras = [...document.querySelectorAll('#stage > svg:not(#svg)')];
      const wakeRect = document.getElementById('wake').getBoundingClientRect();
      const big = [...document.querySelectorAll('#hud svg, #wake svg')].map((el) => ({ id: el.parentElement?.id, r: el.getBoundingClientRect() })).filter((x) => x.r.width > 0 && (x.r.width > 40 || x.r.height > 40 || x.r.left < wakeRect.left - 2 || x.r.right > wakeRect.right + 2 || x.r.top < wakeRect.top - 2 || x.r.bottom > wakeRect.bottom + 2));
      const alpha = extras.length;
      allowed.clear();
      return { extras: alpha, big: big.length, wake: [wakeRect.x | 0, wakeRect.y | 0, wakeRect.width | 0, wakeRect.height | 0], icons: [...document.querySelectorAll('#wake svg')].map((el) => { const r = el.getBoundingClientRect(); return [r.width | 0, r.height | 0]; }) };
    });
    check('no stray or oversized SVG escapes the HUD/wake pill (giant white glyph regression)', strayAudit.extras === 0 && strayAudit.big === 0 && strayAudit.icons.every(([w, h]) => w >= 10 && w <= 20 && h >= 10 && h <= 20), JSON.stringify(strayAudit));
    // The previous reset leaves a stopped state. Switch to a fresh non-continuous run from API for deterministic overlay check.
    await api('/api/skaldeep/reset', 'POST', {});
    await api('/api/skaldeep/start', 'POST', { goal: 'Отправь сообщение «Готово»', voice: false, continuous: false });
    await overlay.waitForFunction(() => document.body.classList.contains('is-active') && document.getElementById('approvalRow')?.classList.contains('is-visible'), null, { timeout: 10000 });
    check('overlay HUD shows live task, caption and approval buttons from SSE', (await overlay.locator('#hudStatus').innerText()).includes('Ждёт подтверждения') && (await overlay.locator('#hudGoal').innerText()).includes('Отправь сообщение') && (await overlay.locator('#captionText').innerText()).includes('ENTER') && (await overlay.locator('#approveBtn').isVisible()));
    // Approve directly from the overlay.
    await overlay.locator('#approveBtn').click();
    let afterOverlayApprove = { state: { status: 'unknown', verification: undefined } };
    for (let i = 0; i < 60; i++) {
      afterOverlayApprove = await api('/api/skaldeep/state');
      if (['done', 'error', 'stopped'].includes(afterOverlayApprove.state.status)) break;
      await overlay.waitForTimeout(150);
    }
    await overlay.waitForFunction(() => !document.body.classList.contains('is-active'), null, { timeout: 5000 });
    check('overlay HUD shows completion status after approval', (await overlay.locator('#hudStatus').innerText()).includes('Готово'));
    check('approving in overlay drives the engine to completion', afterOverlayApprove.state.status === 'done' && afterOverlayApprove.state.verification?.status === 'verified', 'status=' + afterOverlayApprove.state.status);
    // Pause/resume/stop buttons wired to real endpoints while active.
    await api('/api/skaldeep/reset', 'POST', {});
    await api('/api/skaldeep/start', 'POST', { goal: 'Открой окно новой заметки в Aurora Notes', voice: false, continuous: false });
    await overlay.waitForFunction(() => document.getElementById('hudStatus')?.textContent?.includes('Действует'), null, { timeout: 10000 });
    await overlay.locator('#pauseBtn').click();
    await overlay.waitForFunction(() => document.getElementById('hudStatus')?.textContent?.includes('Пауза'), null, { timeout: 5000 });
    check('overlay pause button pauses the real run', (await api('/api/skaldeep/state')).state.status === 'paused');
    await overlay.locator('#pauseBtn').click();
    await overlay.waitForFunction(() => !document.getElementById('hudStatus')?.textContent?.includes('Пауза'), null, { timeout: 5000 });
    await overlay.locator('#stopBtn').click();
    await overlay.waitForFunction(() => !document.body.classList.contains('is-active'), null, { timeout: 5000 });
    check('overlay stop button ends the run', (await api('/api/skaldeep/state')).state.status === 'stopped');
    // Idle wake pill command bar: typing a goal and pressing Enter starts SkalDeep.
    await overlay.evaluate(() => { document.getElementById('wakeInput').value = 'Открой окно новой заметки в Aurora Notes'; });
    await overlay.locator('#wakeInput').press('Enter');
    await overlay.waitForFunction(() => document.querySelectorAll('.deep-step').length >= 1 || document.getElementById('hudStatus')?.textContent?.includes('Действует'), null, { timeout: 10000 });
    const wakeStarted = await api('/api/skaldeep/state');
    check('text command from idle overlay starts a real SkalDeep run', wakeStarted.state.status !== 'idle' && wakeStarted.state.goal.includes('Aurora Notes'), 'status=' + wakeStarted.state.status);
    await api('/api/skaldeep/stop', 'POST', {});
    await overlay.close();
  }

  // Marketplace: browse, search, inspect, install and uninstall MCP servers, skills and plugins.
  await page.locator('.sidebar-link', { hasText: 'Маркетплейс' }).click();
  await page.waitForSelector('.mkt-page');
  await page.waitForFunction(() => document.querySelectorAll('.mkt-row:not(.mkt-skeleton)').length >= 3, null, { timeout: 15000 });
  check('marketplace shows featured MCP servers', (await page.locator('.mkt-row').first().innerText()).length > 0 && (await page.locator('.mkt-row').filter({ hasText: 'Demo GitHub MCP' }).count()) === 1);
  await page.waitForTimeout(220);
  await shot('20-marketplace-mcp');
  await page.locator('.mkt-search input').fill('github');
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('.mkt-row')];
    return cards.length === 1 && cards[0].textContent.includes('Demo GitHub MCP');
  }, null, { timeout: 10000 });
  await page.locator('.mkt-row').first().click();
  await page.waitForSelector('.mkt-drawer');
  check('MCP detail offers npm method with required environment input', (await page.locator('.mkt-drawer').innerText()).includes('DEMO_TOKEN') && (await page.locator('.mkt-method.is-selected').innerText()).includes('npm'));
  await page.locator('.mkt-field input').fill('demo-secret-token');
  await page.locator('.mkt-drawer-foot-right .btn-primary').click();
  await page.waitForSelector('.mkt-installed-box', { timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector('.mkt-drawer-foot-right .btn-primary')?.disabled, null, { timeout: 15000 });
  await page.waitForTimeout(260);
  const cfgAfterMcp = await api('/api/config');
  const installedMcp = cfgAfterMcp.config.mcpServers?.['com-demo-github-mcp'];
  check('marketplace installs MCP server with env and generated args', installedMcp?.transport === 'stdio' && installedMcp?.env?.DEMO_TOKEN === 'demo-secret-token' && Array.isArray(installedMcp?.args) && installedMcp.args.includes('--readonly'), `command=${installedMcp?.command} args=${JSON.stringify(installedMcp?.args)}`);
  await shot('21-marketplace-mcp-installed');
  await page.locator('.mkt-drawer-close').click();
  await page.waitForSelector('.mkt-drawer', { state: 'detached' });
  for (const closeButton of await page.locator('.toast-close').all()) await closeButton.click().catch(() => undefined);

  // Skills tab.
  await page.locator('.mkt-tab', { hasText: 'Навыки' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.mkt-row:not(.mkt-skeleton)').length >= 4, null, { timeout: 15000 });
  check('marketplace skills tab lists open skills', (await page.locator('.mkt-row').count()) >= 4);
  await page.locator('.mkt-search input').fill('design');
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('.mkt-row:not(.mkt-skeleton)')];
    return cards.length === 1 && cards[0].textContent.includes('demo-design');
  }, null, { timeout: 10000 });
  await page.waitForTimeout(220);
  await shot('22-marketplace-skill');
  await page.locator('.mkt-row').first().click();
  await page.waitForSelector('.mkt-drawer');
  await page.locator('.mkt-drawer-foot-right .btn-primary').click();
  await page.waitForSelector('.mkt-installed-box', { timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector('.mkt-drawer-foot-right .btn-primary')?.disabled, null, { timeout: 15000 });
  await page.waitForTimeout(240);
  const installedSkillFile = path.join(home, 'skills', 'mk-anthropic-demo-design', 'SKILL.md');
  check('marketplace installs skill folder', fs.existsSync(installedSkillFile) && fs.readFileSync(installedSkillFile, 'utf8').includes('Demo Design'));
  await shot('22b-marketplace-skill-installed');
  await page.locator('.mkt-drawer-close').click();
  for (const closeButton of await page.locator('.toast-close').all()) await closeButton.click().catch(() => undefined);

  // Plugins tab.
  await page.locator('.mkt-tab', { hasText: 'Плагины' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.mkt-row:not(.mkt-skeleton)').length >= 4, null, { timeout: 15000 });
  await page.locator('.mkt-search input').fill('Demo Plugin');
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('.mkt-row:not(.mkt-skeleton)')];
    return cards.some((card) => card.textContent.includes('Demo Plugin')) && cards.length === 1;
  }, null, { timeout: 10000 });
  check('marketplace plugin tab lists official catalog', (await page.locator('.mkt-row').first().innerText()).includes('Demo Plugin'));
  await page.waitForTimeout(220);
  await shot('23-marketplace-plugin');
  await page.locator('.mkt-row').first().click();
  await page.waitForSelector('.mkt-drawer');
  await page.locator('.mkt-drawer-foot-right .btn-primary').click();
  await page.waitForSelector('.mkt-installed-box', { timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('.mkt-drawer-foot-right .btn-primary')?.disabled, null, { timeout: 15000 });
  await page.waitForTimeout(260);
  const marketplacePluginDir = path.join(home, 'plugins', 'mk-official-demo-plugin');
  const installedManifest = fs.existsSync(path.join(marketplacePluginDir, 'plugin.json')) ? JSON.parse(fs.readFileSync(path.join(marketplacePluginDir, 'plugin.json'), 'utf8')) : {};
  const adaptedHooks = fs.existsSync(path.join(marketplacePluginDir, 'hooks.json')) ? JSON.parse(fs.readFileSync(path.join(marketplacePluginDir, 'hooks.json'), 'utf8')) : {};
  check('marketplace installs and adapts Claude plugin files', installedManifest.version === '1.3.0' && fs.existsSync(path.join(marketplacePluginDir, 'skills', 'demo-plugin-skill', 'SKILL.md')) && fs.existsSync(path.join(marketplacePluginDir, 'commands', 'demo-command.md')) && adaptedHooks['session.start']?.[0] === 'node ./hook.js');
  const pluginsAfter = await api(`/api/plugins?cwd=${encodeURIComponent(workspace)}`);
  const loadedPlugin = pluginsAfter.plugins.find((p) => p.id === 'mk-official-demo-plugin');
  check('installed plugin is discovered with skills, commands and MCP servers', loadedPlugin?.skills === 1 && loadedPlugin?.commands === 1 && loadedPlugin?.mcpServers?.length === 2, JSON.stringify({ skills: loadedPlugin?.skills, commands: loadedPlugin?.commands, mcp: loadedPlugin?.mcpServers }));
  await shot('24-marketplace-plugin-installed');
  await page.locator('.mkt-drawer-close').click();

  // Installed-only filter on the plugins tab.
  await page.locator('.mkt-installed-filter').click();
  await page.waitForFunction(() => document.querySelectorAll('.mkt-row:not(.mkt-skeleton)').length === 1, null, { timeout: 10000 });
  check('installed-only filter shows installed plugin', (await page.locator('.mkt-row').first().innerText()).includes('Demo Plugin'));
  await page.locator('.mkt-installed-filter').click();

  // Uninstall the MCP server through the drawer (two-step confirmation).
  await page.locator('.mkt-tab', { hasText: 'MCP-серверы' }).click();
  await page.waitForSelector('.mkt-row:not(.mkt-skeleton)');
  await page.locator('.mkt-search input').fill('github');
  await page.waitForFunction(() => [...document.querySelectorAll('.mkt-row:not(.mkt-skeleton)')].some((card) => card.textContent.includes('Demo GitHub MCP')), null, { timeout: 10000 });
  await page.locator('.mkt-row').filter({ hasText: 'Demo GitHub MCP' }).click();
  await page.waitForSelector('.mkt-installed-box');
  await page.locator('.mkt-drawer-foot .btn-danger-text, .mkt-drawer-foot .btn-danger').first().click();
  await page.locator('.mkt-drawer-foot .btn-danger').click();
  await page.waitForFunction(() => !document.querySelector('.mkt-installed-box'), null, { timeout: 10000 });
  const cfgAfterUninstall = await api('/api/config');
  check('marketplace uninstall removes MCP server from config', !cfgAfterUninstall.config.mcpServers?.['com-demo-github-mcp']);
  await page.locator('.mkt-drawer-close').click();

  // "@" file mentions: search the real workspace index, attach via keyboard/click, inline into model context.
  await page.locator('.new-session-btn').click();
  await page.waitForSelector('.empty-hero');
  await page.locator('.composer-input').fill('Опиши @READ');
  await page.waitForSelector('.mention-menu .mention-item', { timeout: 10000 });
  const mentionText = await page.locator('.mention-menu').innerText();
  check('@ opens a ranked workspace file picker', mentionText.includes('README.md') && mentionText.includes('Прикрепить файл из проекта'));
  await page.waitForTimeout(160);
  await shot('25-mention-picker');
  await page.locator('.mention-item', { hasText: 'README.md' }).first().click();
  await page.waitForSelector('.composer-attachments .attachment-chip', { timeout: 5000 });
  const mentionChip = await page.locator('.composer-attachments .attachment-chip').first().innerText();
  const mentionValue = await page.locator('.composer-input').inputValue();
  check('@ mention becomes a real file attachment', mentionChip.includes('README.md') && mentionValue === 'Опиши ' && !mentionValue.includes('@READ'), `chip=${mentionChip.replace(/\s+/g, ' ')} input=${JSON.stringify(mentionValue)}`);
  const mentionsApi = await api(`/api/fs/mentions?cwd=${encodeURIComponent(workspace)}&q=READ`);
  check('workspace mention index ranks README first', mentionsApi.items?.[0]?.path === 'README.md' && mentionsApi.items[0].kind === 'file', `items=${mentionsApi.items?.length}`);
  await page.locator('.composer-attachments .attachment-remove').first().click();

  // New-session workspace picker right in the hero (no need to find the topbar switcher).
  await page.locator('.hero-workspace-btn').click();
  await page.waitForSelector('.hero-workspace-pop');
  check('new session exposes a workspace picker', (await page.locator('.hero-workspace-pop').innerText()).includes('Рабочая папка сессии') && (await page.locator('#workspace-path-input-hero').count()) === 1);
  await page.waitForTimeout(160);
  await shot('26-workspace-picker');
  await page.locator('#workspace-path-input-hero').fill(secondProject);
  await page.locator('.hero-workspace-pop .workspace-input-row .btn').click();
  await page.waitForFunction(() => document.querySelector('.hero-workspace-btn')?.textContent?.includes('second-project'), null, { timeout: 10000 });
  const workspacesAfterPick = await api('/api/workspaces');
  check('workspace picker switches the new session folder', workspacesAfterPick.recent?.some((entry) => fs.existsSync(entry) && fs.realpathSync.native(entry) === fs.realpathSync.native(secondProject)), `recent=${JSON.stringify(workspacesAfterPick.recent)}`);

  // Reasoning effort selector on the right side of the composer.
  for (const closeToast of await page.locator('.toast-close').all()) await closeToast.click().catch(() => undefined);
  if ((await page.locator('.right-panel.is-open').count()) > 0) {
    await page.locator('.topbar-panel-toggle').click();
    await page.waitForTimeout(280);
  }
  await page.locator('.reasoning-trigger').click();
  await page.waitForSelector('.reasoning-popover');
  const reasoningOptions = await page.locator('.reasoning-option').allInnerTexts();
  check('reasoning selector offers Default, Low, Medium and High', reasoningOptions.length === 4 && reasoningOptions[0].includes('По умолчанию') && reasoningOptions[0].includes('Низкий') === false && reasoningOptions.join(' ').includes('Средний') && reasoningOptions.join(' ').includes('Высокий'), reasoningOptions.map((x) => x.split('\n')[0]).join(' / '));
  await page.waitForTimeout(180);
  await shot('27-reasoning-effort');
  await page.locator('.reasoning-option').nth(2).click();
  await page.waitForFunction(() => document.querySelector('.reasoning-trigger-value')?.textContent?.includes('Средний'), null, { timeout: 5000 });
  const cfgReasoning = await api('/api/config');
  check('reasoning effort is saved in the provider profile', Object.values(cfgReasoning.config.profiles).some((p) => p.reasoningEffort === 'medium'));
  check('reasoning selector sits in the right composer toolbar', await page.evaluate(() => !!document.querySelector('.composer-toolbar .toolbar-right .reasoning-trigger')));
  // Restore the default effort so the remaining checks use the original profile.
  await page.locator('.reasoning-trigger').click();
  await page.locator('.reasoning-option').first().click();
  await page.waitForFunction(() => document.querySelector('.reasoning-trigger-value')?.textContent?.includes('По умолчанию'), null, { timeout: 5000 });

  // Notifications settings: OS popups, soft chimes, volume and event toggles.
  await page.goto(`${base}/settings/notifications`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.notifications-settings');
  const notifyText = await page.locator('.notifications-settings').innerText();
  check('notifications settings describe system popups and the soft chime', notifyText.includes('Системные уведомления') && notifyText.includes('Приятный звук') && notifyText.includes('C5–E5–G5') && notifyText.includes('Задача выполнена') && notifyText.includes('Нужно подтверждение'));
  check('notifications settings expose three event toggles and a volume control', (await page.locator('.notify-event').count()) === 3 && (await page.locator('#notify-volume').count()) === 1 && (await page.locator('.notify-row [role="switch"]').count()) === 3);
  await page.locator('.notify-test-btn').click();
  await page.waitForTimeout(420);
  check('test notification button runs without errors', pageErrors.length === 0);
  await page.waitForTimeout(160);
  await shot('29-notifications-settings');
  await page.locator('.notify-event').filter({ hasText: 'Ошибка выполнения' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.notify-event')[2]?.getAttribute('aria-checked') === 'false', null, { timeout: 5000 });
  const notifyCfg = await api('/api/config');
  check('notification event preference is persisted', notifyCfg.config.notifications?.onError === false && notifyCfg.config.notifications?.sound === true);
  await page.locator('.notify-event').filter({ hasText: 'Ошибка выполнения' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.notify-event')[2]?.getAttribute('aria-checked') === 'true', null, { timeout: 5000 });

  // /goal: persistent objective pinned above the composer with pause / resume / done controls.
  const goalText = 'Довести релиз CodesSkal до конца: тесты, установщик, README и публикация';
  const goalSession = (await api('/api/sessions', 'POST', { cwd: workspace, title: 'Цель: релиз CodesSkal', mode: 'agent', provider: 'mock-gateway', model: 'mock-coder' })).session;
  await api(`/api/sessions/${goalSession.id}/goal`, 'PUT', { text: goalText });
  await page.goto(`${base}/chat/${goalSession.id}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.pinned-goal', { timeout: 10000 });
  for (const closeToast of await page.locator('.toast-close').all()) await closeToast.click().catch(() => undefined);
  const pinnedGoalText = await page.locator('.pinned-goal').innerText();
  check('/goal objective is pinned above the composer', pinnedGoalText.includes(goalText) && pinnedGoalText.includes('в работе') && await page.evaluate(() => document.querySelector('.composer-dock .pinned-goal')?.nextElementSibling?.classList.contains('composer-zone') || !!document.querySelector('.composer-dock .pinned-goal')), '');
  await page.waitForTimeout(250);
  await shot('28-goal-pinned');
  await page.locator('.pinned-goal .goal-btn').filter({ hasText: 'Пауза' }).click();
  await page.waitForSelector('.pinned-goal.is-paused', { timeout: 5000 });
  check('goal can be paused from the pinned bar', (await page.locator('.pinned-goal').innerText()).includes('на паузе'));
  await page.locator('.pinned-goal .goal-btn').filter({ hasText: 'Продолжить' }).click();
  await page.waitForSelector('.pinned-goal.is-active', { timeout: 5000 });
  await page.locator('.pinned-goal .goal-btn').filter({ hasText: 'Выполнено' }).click();
  await page.waitForSelector('.pinned-goal.is-done', { timeout: 5000 });
  const goalAfter = await api('/api/sessions');
  const storedGoal = goalAfter.sessions.find((s) => s.id === goalSession.id)?.meta?.goal;
  check('goal status is persisted and completion is shown', storedGoal?.status === 'done' && (await page.locator('.pinned-goal').innerText()).includes('выполнена'), `status=${storedGoal?.status}`);
  await page.locator('.pinned-goal .goal-btn.is-icon').click();
  await page.waitForFunction(() => !document.querySelector('.pinned-goal'), null, { timeout: 5000 });
  check('goal can be cleared', true);

  // User message queue: send follow-ups while the current answer is streaming.
  await page.locator('.new-session-btn').first().click();
  await page.waitForSelector('.empty-hero', { timeout: 8000 });
  await page.locator('.composer-input').fill('Очередь: первый вопрос');
  await page.locator('.composer-input').press('Enter');
  await page.waitForSelector('.composer .stop-btn', { timeout: 5000 });
  await page.locator('.composer-input').fill('Очередь: второй вопрос');
  await page.locator('.composer-input').press('Enter');
  await page.waitForSelector('.queue-panel .queue-item', { timeout: 4000 });
  await page.locator('.composer-input').fill('Очередь: третий вопрос');
  await page.locator('.composer-input').press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.queue-panel .queue-item').length === 2, null, { timeout: 4000 });
  const queuedTexts = await page.locator('.queue-panel .queue-item-text').allInnerTexts();
  check('follow-up messages can be queued while streaming', queuedTexts.length === 2 && queuedTexts[0].includes('второй') && queuedTexts[1].includes('третий'), queuedTexts.join(' | '));
  check('queue has clear-all and per-message remove controls', (await page.locator('.queue-clear').count()) === 1 && (await page.locator('.queue-remove').count()) === 2);
  await shot('03c-message-queue');
  await page.waitForFunction(() => document.querySelectorAll('.msg-row-user .user-text').length === 3 && !document.querySelector('.composer .stop-btn') && !document.querySelector('.queue-panel'), null, { timeout: 20000 });
  await page.waitForTimeout(350);
  const queuedOrder = await page.locator('.msg-row-user .user-text').allInnerTexts();
  const queuedAnswers = await page.locator('.msg-row-assistant .assistant-markdown').allInnerTexts();
  check('queued messages are sent automatically in FIFO order', queuedOrder.length === 3 && queuedOrder[0].includes('первый') && queuedOrder[1].includes('второй') && queuedOrder[2].includes('третий'));
  check('every queued message receives its own answer', queuedAnswers.length >= 3 && queuedAnswers.some((text) => text.includes('второй вопрос')) && queuedAnswers.some((text) => text.includes('третий вопрос')), `answers=${queuedAnswers.length}`);
  const queueSessionId = new URL(page.url()).pathname.split('/').pop();
  const queueStored = await api(`/api/sessions/${queueSessionId}`);
  check('queue is persisted as ordinary session messages', queueStored.messages.filter((m) => m.role === 'user').length === 3 && queueStored.messages.filter((m) => m.role === 'assistant' && m.content).length >= 3);

  // Edit a previous request: the old turn and everything after it are rewound, then the edited request is resent.
  const firstUserRow = page.locator('.msg-row-user').filter({ hasText: 'Очередь: первый вопрос' }).first();
  await firstUserRow.hover();
  await firstUserRow.locator('.user-action-btn').first().click();
  await page.waitForSelector('.user-edit-input', { timeout: 4000 });
  await page.locator('.user-edit-input').fill('Исправленный первый вопрос');
  await shot('03d-message-edit');
  await page.locator('.user-edit-btn.primary').click();
  await page.waitForFunction(() => document.querySelectorAll('.msg-row-user .user-text').length === 1 && !document.querySelector('.composer .stop-btn') && document.querySelector('.msg-row-assistant .assistant-markdown'), null, { timeout: 15000 });
  await page.waitForTimeout(300);
  const editedUsers = await page.locator('.msg-row-user .user-text').allInnerTexts();
  const editedAnswers = await page.locator('.msg-row-assistant .assistant-markdown').allInnerTexts();
  const editedStored = await api(`/api/sessions/${queueSessionId}`);
  check('editing rewinds later turns and resends the edited request', editedUsers.length === 1 && editedUsers[0].includes('Исправленный первый вопрос') && editedAnswers.some((text) => text.includes('Исправленный первый вопрос')), editedUsers.join(' | '));
  check('edited history contains exactly the new request and answer', editedStored.messages.filter((m) => m.role === 'user').length === 1 && editedStored.messages.filter((m) => m.role === 'assistant' && m.content).length === 1);

  // Rollback: removes this request and everything after it, then restores the prompt into the composer.
  const editedRow = page.locator('.msg-row-user').first();
  await editedRow.hover();
  await editedRow.locator('.user-action-btn').nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll('.msg-row-user').length === 0 && !document.querySelector('.msg-row-assistant .assistant-markdown'), null, { timeout: 8000 });
  await page.waitForTimeout(250);
  const rolledStored = await api(`/api/sessions/${queueSessionId}`);
  check('rollback removes the request and all following history', rolledStored.messages.length === 0, `messages=${rolledStored.messages.length}`);
  check('rollback restores the request text into the composer', (await page.locator('.composer-input').inputValue()).includes('Исправленный первый вопрос'));

  // Delete one turn: only that request + answer disappear, later turns stay.
  await page.locator('.composer-input').fill('Удалить этот вопрос');
  await page.locator('.composer-input').press('Enter');
  await page.waitForFunction(() => !document.querySelector('.composer .stop-btn') && document.querySelectorAll('.msg-row-assistant .assistant-markdown').length >= 1, null, { timeout: 12000 });
  await page.waitForTimeout(250);
  await page.locator('.composer-input').fill('Оставить этот вопрос');
  await page.locator('.composer-input').press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.msg-row-user .user-text').length === 2 && !document.querySelector('.composer .stop-btn') && document.querySelectorAll('.msg-row-assistant .assistant-markdown').length >= 2, null, { timeout: 12000 });
  await page.waitForTimeout(250);
  const deleteRow = page.locator('.msg-row-user').filter({ hasText: 'Удалить этот вопрос' }).first();
  await deleteRow.hover();
  page.once('dialog', (dialog) => dialog.accept());
  await deleteRow.locator('.user-action-btn').nth(2).click();
  await page.waitForFunction(() => document.querySelectorAll('.msg-row-user .user-text').length === 1 && !document.querySelector('.composer .stop-btn'), null, { timeout: 8000 });
  await page.waitForTimeout(300);
  const afterDeleteUsers = await page.locator('.msg-row-user .user-text').allInnerTexts();
  const afterDeleteAnswers = await page.locator('.msg-row-assistant .assistant-markdown').allInnerTexts();
  const deletedStored = await api(`/api/sessions/${queueSessionId}`);
  check('delete removes only the chosen request and its answer', afterDeleteUsers.length === 1 && afterDeleteUsers[0].includes('Оставить этот вопрос') && afterDeleteAnswers.length === 1 && afterDeleteAnswers[0].includes('Оставить этот вопрос') && !afterDeleteAnswers[0].includes('Удалить этот вопрос'), afterDeleteUsers.join(' | '));
  check('deleting one turn preserves the remaining stored history', deletedStored.messages.filter((m) => m.role === 'user').length === 1 && deletedStored.messages.filter((m) => m.role === 'assistant' && m.content).length === 1);

  // Mobile layout sanity.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForSelector('.empty-hero');
  await page.waitForTimeout(350);
  await shot('16-mobile-hero');
  check('mobile page has no horizontal overflow', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), await page.evaluate(() => `${document.documentElement.scrollWidth}/${window.innerWidth}`));
  check('mobile sidebar is off-canvas by default', await page.evaluate(() => getComputedStyle(document.querySelector('.sidebar')).transform !== 'none'));
  await page.locator('.topbar-sidebar-toggle').click();
  await page.waitForTimeout(340);
  await shot('17-mobile-sidebar');
  check('mobile sidebar opens as a drawer', await page.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().left >= -2 && el.getBoundingClientRect().width > 250));
  await page.locator('.sidebar-scrim').click({ position: { x: 360, y: 200 } });
  await page.waitForTimeout(300);
  await page.locator('.composer-input').fill('Проверь мобильный ввод');
  check('mobile composer accepts typing', (await page.locator('.composer-input').inputValue()).includes('мобильный'));

  console.log('\nBrowser console errors:', consoleErrors.length ? consoleErrors : 'none');
  console.log('Page errors:', pageErrors.length ? pageErrors : 'none');
  check('no browser page errors', pageErrors.length === 0, pageErrors.join(' | '));
  const seriousConsoleErrors = consoleErrors.filter((e) => !/favicon|Failed to load resource.*(401|404)/i.test(e));
  check('no unexpected browser console errors', seriousConsoleErrors.length === 0, seriousConsoleErrors.join(' | '));
} catch (error) {
  console.error('UI check failed:', error);
  try { await shot('zz-failure'); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  await browser.close();
  await running.close();
  mock.kill();
  await new Promise((resolve) => setTimeout(resolve, 150));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} UI checks passed. Screenshots: ${shotsDir}`);
// Child PTY/handles may outlive the assertions briefly; exit explicitly so CI and `npm run check` never hang.
process.exit(failed.length || process.exitCode ? 1 : 0);
