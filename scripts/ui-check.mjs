#!/usr/bin/env node
// End-to-end UI verification with a real CodesSkal server, built web app, mock LLM
// (OpenAI-compatible HTTP). Saves screenshots to docs/screenshots.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import * as tar from 'tar';
import sharp from 'sharp';
import { MarketplaceService, startServer } from '../dist/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const shotsDir = process.env.CODESKAL_SCREENSHOTS_DIR || path.join(repoRoot, 'docs', 'screenshots');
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
git(['commit', '-m', 'Aurora Notes 0.9.0']);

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
      server: { name: 'io.demo/sqlite-mcp', title: 'Demo SQLite', description: 'Query local SQLite databases and inspect schemas safely.', version: '0.9.0', packages: [{ registryType: 'pypi', identifier: 'demo-sqlite-mcp', version: '0.9.0', runtimeHint: 'uvx', transport: { type: 'stdio' }, environmentVariables: [{ name: 'DB_PATH', description: 'Path to the database file', default: './data.db' }] }] },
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
const running = await startServer({ port: 0, host: '127.0.0.1', serveWeb: true, quiet: true, runtimeOptions: { marketplace, updateFetchImpl } });
const base = running.url;
const api = async (pathname, method = 'GET', body) => {
  const res = await fetch(`${base}${pathname}`, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${pathname}: ${data.error || res.status}`);
  return data;
};
await api('/api/config', 'PUT', {
  profiles: { deepseek: { baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'mock-key', model: 'mock-coder', models: ['mock-coder', 'mock-coder-pro'], builtin: true, fastServiceTier: 'priority' } },
  agent: { defaultMode: 'agent', maxSteps: 24 },
  computer: { stepDelayMs: 40, mouseSpeed: 'normal' },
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
  check('new session has one workspace picker', (await page.locator('.workspace-switcher').count()) === 1);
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
  const speedToggle = page.getByRole('button', { name: 'Быстрый режим', exact: true });
  const persistedFast = page.waitForResponse((response) => response.url().endsWith('/api/config') && response.request().method() === 'PUT');
  await speedToggle.click();
  await persistedFast;
  const chatFastRequest = page.waitForRequest((request) => request.url().endsWith('/api/chat/stream') && request.method() === 'POST');
  await page.locator('.composer-input').fill('Проверь проект и подготовь заметки о релизе');
  await page.locator('.composer-input').press('Enter');
  check('fast mode persists and applies to the submitted chat', (await speedToggle.getAttribute('aria-pressed')) === 'true'
    && (await chatFastRequest).postDataJSON().fastMode === true && (await api('/api/config')).config.ui.fastMode === true);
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
        check('plan reflects live completed and active steps', (await page.locator('.composer-dock .pinned-plan-item.is-done').count()) === 2 && (await page.locator('.pinned-plan-item.is-in_progress').innerText()).includes('Подготовить заметки о релизе'));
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
  const releaseChat = await api('/api/sessions/' + new URL(page.url()).pathname.split('/').pop());
  const releasePlan = releaseChat.session.meta.plan;
  check('completed plan leaves the composer and stays in session history', (await page.locator('.composer-dock .pinned-plan').count()) === 0 && releasePlan?.length === 3 && releasePlan.every((item) => item.status === 'done'));
  await shot('03-chat');
  await page.locator('.composer-input').fill('/fast');
  await page.locator('.composer-input').press('Enter');
  await page.waitForFunction(() => document.querySelector('.fast-mode-toggle')?.getAttribute('aria-pressed') === 'false');
  check('/fast switches the composer back to standard speed', (await speedToggle.getAttribute('aria-pressed')) === 'false');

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
  await page.locator('.palette-input').fill('Маркетплейс');
  await page.waitForTimeout(160);
  await shot('06-palette');
  check('command palette finds Marketplace', (await page.locator('.palette-list').innerText()).includes('Маркетплейс'));
  await page.keyboard.press('Escape');
  await page.waitForSelector('.palette-card', { state: 'detached' });

  check('removed studio is absent from the sidebar', (await page.getByRole('button', { name: 'SkalDeep', exact: true }).count()) === 0);
  await page.goto(`${base}/skaldeep`);
  await page.waitForURL(`${base}/`);
  check('old studio link returns to chat', await page.locator('.composer').isVisible());

  await page.goto(`${base}/settings/computer`);
  await page.getByRole('heading', { name: /ComputerUse/ }).waitFor();
  await page.getByRole('button', { name: 'Превью', exact: true }).click();
  const computerConfigSaved = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/config' && response.request().method() === 'PUT');
  await page.locator('.settings-inline-save button').click();
  const computerConfig = await (await computerConfigSaved).json();
  check('ComputerUse preferences save from settings', computerConfig.config?.computer?.mode === 'dry-run');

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

  // English locale switch then back to Russian.
  await page.locator('.settings-nav-item', { hasText: 'Система и данные' }).click();
  await page.waitForSelector('.data-language');
  await page.locator('.data-language .segment', { hasText: 'EN' }).click();
  await page.waitForTimeout(320);
  check('English locale applied', (await page.locator('.settings-nav-item').first().innerText()).includes('Appearance'));
  await shot('12-settings-english');
  await page.locator('.data-language .segment', { hasText: 'RU' }).click();
  await page.waitForTimeout(250);
  // Return to the paper-first default so Marketplace screenshots show the primary art direction.
  await page.locator('.settings-nav-item', { hasText: 'Внешний вид' }).click();
  await page.waitForSelector('.theme-grid');
  await page.locator('.theme-card', { hasText: 'Бумага' }).click();
  await page.waitForTimeout(500);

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

  // The marketplace fixture declares dummy MCP servers. Keep later chat turns offline.
  await api('/api/plugins/mk-official-demo-plugin/toggle', 'POST', { enabled: false, cwd: workspace });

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
  check('/goal is pinned and displays a waiting status when the agent is idle', pinnedGoalText.includes(goalText) && pinnedGoalText.includes('ждёт продолжения')
    && (await page.locator('.composer-dock .pinned-goal-running').count()) === 0);
  await page.waitForTimeout(250);
  await shot('28-goal-pinned');
  await page.locator('.pinned-goal .goal-btn').filter({ hasText: 'Пауза' }).click();
  await page.waitForSelector('.pinned-goal.is-paused', { timeout: 5000 });
  check('goal can be paused from the pinned bar', (await page.locator('.pinned-goal').innerText()).includes('на паузе'));
  await page.locator('.pinned-goal .goal-btn').filter({ hasText: 'Продолжить' }).click();
  await page.waitForSelector('.pinned-goal.is-active .pinned-goal-running', { timeout: 5000 });
  check('resuming a goal starts an actual run', (await page.locator('.composer .stop-btn').isVisible()));
  await page.locator('.pinned-goal .goal-btn').filter({ hasText: 'Выполнено' }).click();
  await page.waitForSelector('.pinned-goal.is-done', { timeout: 5000 });
  await page.locator('.composer .stop-btn').waitFor({ state: 'hidden' });
  const goalAfter = await api('/api/sessions');
  const storedGoal = goalAfter.sessions.find((s) => s.id === goalSession.id)?.meta?.goal;
  check('goal status is persisted and completion is shown', storedGoal?.status === 'done' && (await page.locator('.pinned-goal').innerText()).includes('выполнена'), `status=${storedGoal?.status}`);
  await page.locator('.pinned-goal .goal-btn.is-icon').click();
  await page.waitForFunction(() => !document.querySelector('.pinned-goal'), null, { timeout: 5000 });
  check('goal can be cleared', true);

  // An old cleanup must not call the navigation loader and abort a subsequent request.
  await page.waitForLoadState('networkidle');
  let markRefreshStarted;
  const refreshStarted = new Promise((resolve) => { markRefreshStarted = resolve; });
  let releaseRefresh;
  const heldRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
  let holdNextRefresh = true;
  const sessionsRoute = async (route) => {
    if (holdNextRefresh && route.request().method() === 'GET') {
      holdNextRefresh = false;
      markRefreshStarted();
      await heldRefresh;
    }
    await route.continue();
  };
  await page.route('**/api/sessions', sessionsRoute);
  try {
    await page.locator('.composer-input').fill('Очередь: проверка первого завершения');
    await page.locator('.composer-input').press('Enter');
    await Promise.race([
      refreshStarted,
      page.waitForTimeout(10000).then(() => { throw new Error('Old run did not start refreshing its session list'); }),
    ]);
    const nextRequest = page.waitForRequest((request) => request.url().endsWith('/api/chat/stream')
      && request.postData()?.includes('проверка второго запуска'));
    await page.locator('.composer-input').fill('Очередь: проверка второго запуска');
    await page.locator('.composer-input').press('Enter');
    await nextRequest;
    releaseRefresh();
    await page.locator('.assistant-markdown', { hasText: 'проверка второго запуска' }).waitFor();
    await page.locator('.composer .stop-btn').waitFor({ state: 'hidden' });
    check('an earlier run refreshing its history cannot stop a later run', !await page.locator('.assistant-markdown', { hasText: 'Выполнение прервано' }).count());
  } finally {
    releaseRefresh();
    await page.unroute('**/api/sessions', sessionsRoute);
  }

  // A closed connection without a terminal event is visible after the composer unlocks.
  let releaseInterrupted;
  const heldInterrupted = new Promise((resolve) => { releaseInterrupted = resolve; });
  const streamRoute = async (route) => {
    await heldInterrupted;
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"type":"message_start","messageId":"interrupted-check","role":"assistant"}\n\ndata: {"type":"stream_end"}\n\n',
    });
  };
  await page.route('**/api/chat/stream', streamRoute);
  try {
    await page.locator('.composer-input').fill('Проверка обрыва соединения');
    await page.locator('.composer-input').press('Enter');
    await page.locator('.composer .stop-btn').waitFor();
    await page.locator('.composer-input').fill('Очередь: сохранённый после сбоя вопрос');
    await page.locator('.composer-input').press('Enter');
    await page.locator('.queue-panel .queue-item').waitFor();
    releaseInterrupted();
    await page.locator('.chat-run-issue').waitFor();
    check('a stream that closes early displays a persistent error and releases the composer', (await page.locator('.chat-run-issue').innerText()).includes('Связь с агентом оборвалась')
      && (await page.locator('.composer .stop-btn').count()) === 0);
    check('a broken stream leaves queued messages available for an explicit restart', (await page.locator('.queue-panel').innerText()).includes('сохранённый после сбоя вопрос')
      && await page.locator('.queue-resume').isVisible());
  } finally {
    releaseInterrupted();
    await page.unroute('**/api/chat/stream', streamRoute);
  }
  await page.locator('.queue-resume').click();
  await page.locator('.assistant-markdown', { hasText: 'сохранённый после сбоя вопрос' }).waitFor();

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

  // Keep the first chat and its queue alive while a second chat has its own pending tool.
  const newChat = page.locator('.new-session-btn').first();
  const sendPrompt = async (prompt) => {
    await page.locator('.composer-input').fill(prompt);
    await page.locator('.composer-input').press('Enter');
  };
  await newChat.click();
  await page.waitForSelector('.empty-hero');
  await sendPrompt('Открытый ход для очереди');
  const steerApproval = page.locator('.approval-card', { hasText: 'steer-check.txt' });
  await steerApproval.waitFor();
  await sendPrompt('Вставить в этот ход');
  await page.locator('.queue-steer').click();
  await page.getByRole('button', { name: 'Передаётся…' }).waitFor();
  await page.keyboard.press('Escape');
  check('sending a selected queued message and pressing Escape leave the active tool running', await steerApproval.isVisible());
  await steerApproval.locator('.btn-secondary').click();
  await page.locator('.assistant-markdown', { hasText: 'Уточнение получено в текущем ходе.' }).waitFor();
  await page.locator('.composer .stop-btn').waitFor({ state: 'hidden' });
  const steeredHistory = await api(`/api/sessions/${new URL(page.url()).pathname.split('/').pop()}`);
  check('a selected queued message is delivered once in the current turn',
    steeredHistory.messages.filter((m) => m.content === 'Вставить в этот ход' && m.meta?.steerId).length === 1
      && !steeredHistory.messages.some((m) => m.meta?.runInterrupted)
      && !(await page.locator('.queue-panel').count()));
  await newChat.click();
  await page.waitForSelector('.empty-hero');
  await sendPrompt('Параллельная сессия A');
  const approvalA = page.locator('.approval-card', { hasText: 'parallel-A.txt' });
  await approvalA.waitFor();
  const idA = new URL(page.url()).pathname.split('/').pop();
  await sendPrompt('Очередь: продолжение в сессии A');
  await page.locator('.queue-panel .queue-item').waitFor();
  await newChat.click();
  await page.waitForSelector('.empty-hero');
  const rowA = page.locator('.session-row', { hasText: 'Параллельная сессия A' });
  await rowA.locator('.session-run-status[data-status="approval"]').waitFor();
  await sendPrompt('Параллельная сессия B');
  const approvalB = page.locator('.approval-card', { hasText: 'parallel-B.txt' });
  await approvalB.waitFor();
  const idB = new URL(page.url()).pathname.split('/').pop();
  const rowB = page.locator('.session-row', { hasText: 'Параллельная сессия B' });
  check('a second session starts while the original still waits for approval', idB !== idA
    && (await rowA.locator('.session-run-status[data-status="approval"]').count()) === 1
    && (await approvalA.count()) === 0 && (await page.locator('.queue-panel .queue-item').count()) === 0);
  await rowA.click();
  await approvalA.waitFor();
  check('returning to a running session restores its approval and queue', (await page.locator('.queue-panel').innerText()).includes('продолжение в сессии A')
    && (await rowB.locator('.session-run-status[data-status="approval"]').count()) === 1);
  await approvalA.locator('.btn-secondary').click();
  await rowB.click();
  await approvalB.waitFor();
  await page.locator('.composer .stop-btn').click();
  await rowB.locator('.session-run-status').waitFor({ state: 'hidden' });
  await rowA.locator('.session-run-status').waitFor({ state: 'hidden' });
  const finishedA = await api(`/api/sessions/${idA}`);
  const stoppedB = await api(`/api/sessions/${idB}`);
  check('stopping the selected session leaves the other session and its queue running', finishedA.messages.some((m) => m.content === 'Сессия A завершилась.')
    && finishedA.messages.some((m) => m.role === 'assistant' && m.content.includes('продолжение в сессии A'))
    && !stoppedB.messages.some((m) => m.content.includes('продолжение в сессии A') || m.content === 'Сессия B завершилась.'));

  let markDraftHeld;
  let releaseDraft;
  const draftHeld = new Promise((resolve) => { markDraftHeld = resolve; });
  const heldDraft = new Promise((resolve) => { releaseDraft = resolve; });
  const delayedDraft = async (route) => {
    if (route.request().postDataJSON().prompt === 'Первый чат до получения ID') {
      markDraftHeld();
      await heldDraft;
    }
    await route.continue();
  };
  await page.route('**/api/chat/stream', delayedDraft);
  try {
    await newChat.click();
    await sendPrompt('Первый чат до получения ID');
    await Promise.race([draftHeld, page.waitForTimeout(10000).then(() => { throw new Error('First draft did not start'); })]);
    await newChat.click();
    await sendPrompt('Второй чат до получения ID');
    await page.locator('.assistant-markdown', { hasText: 'Второй чат до получения ID' }).waitFor();
    const secondChat = page.url();
    releaseDraft();
    const oldDraft = page.locator('.session-row', { hasText: 'Первый чат до получения ID' });
    await oldDraft.waitFor();
    await oldDraft.locator('.session-run-status').waitFor({ state: 'hidden' });
    check('a background draft that receives its session ID late does not take over the open chat', page.url() === secondChat);
    await oldDraft.click();
    await page.locator('.assistant-markdown', { hasText: 'Первый чат до получения ID' }).waitFor();
  } finally {
    releaseDraft();
    await page.unroute('**/api/chat/stream', delayedDraft);
  }

  // The child can await approval while the parent's tools keep running in the same chat.
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.locator('.composer-input').fill('Проверка фоновой работы субагента');
  await page.locator('.composer-input').press('Enter');
  await page.waitForURL(/\/chat\/[^/]+$/);
  const parentChat = page.url();
  const spawnApproval = page.locator('.approval-card', { hasText: 'spawn_agent' });
  await spawnApproval.locator('.btn-secondary').click();
  const childApproval = page.locator('.approval-card', { hasText: 'subagent-check.txt' });
  await childApproval.waitFor();
  await page.locator('.tool-card[data-tool="read_file"]:not(.is-running)').waitFor();
  const subagentCard = page.locator('.tool-card[data-tool="spawn_agent"]');
  check('parent tools run while the child awaits approval in the original chat', page.url() === parentChat
    && (await page.locator('.chat-head h1').innerText()).includes('Проверка фоновой работы субагента')
    && (await childApproval.getAttribute('aria-label')) === 'Подтверждение для субагента'
    && (await subagentCard.getAttribute('data-subagent-status')) === 'running'
    && (await subagentCard.innerText()).includes('mock-coder-pro'));
  check('invalid tool JSON is shown on its own card and the parent keeps working', (await page.locator('.tool-card[data-tool="write_file"].is-failed').innerText()).includes('Некорректные или обрезанные аргументы'));
  const subagentsButton = page.getByRole('button', { name: 'Субагенты', exact: true });
  const subagentsPanel = page.locator('#subagents-popover');
  await subagentsButton.click();
  const runningSubagent = subagentsPanel.getByRole('button', { name: /Дочерняя проверка/ });
  check('subagents button lists the running worker with its model and approval status', (await runningSubagent.innerText()).includes('mock-coder-pro · Ждёт подтверждения')
    && (await subagentsButton.locator('.subagents-count').innerText()) === '1');
  await runningSubagent.click();
  check('the selected subagent exposes its task and current tool within the parent chat', page.url() === parentChat
    && (await subagentsPanel.innerText()).includes('Проверка подтверждения субагента')
    && (await subagentsPanel.locator('.subagent-step-tool').innerText()).includes('subagent-check.txt'));
  await shot('33-subagent-inspection');
  await page.keyboard.press('Escape');
  await subagentsPanel.waitFor({ state: 'hidden' });
  check('closing subagent inspection with Escape keeps the run and restores focus', await childApproval.isVisible()
    && await subagentsButton.evaluate((button) => button === document.activeElement));
  await childApproval.locator('.btn-ghost').click();
  await page.locator('.msg-row-assistant .assistant-markdown', { hasText: 'Отчёт субагента получен.' }).waitFor();
  await page.locator('.composer .stop-btn').waitFor({ state: 'hidden' });
  const parentConversation = await api('/api/sessions/' + new URL(parentChat).pathname.split('/').pop());
  check('the parent stores the child report and the final reply', parentConversation.messages.some((m) => m.toolName === 'wait_agent' && m.content.includes('Дочерняя проверка завершена.'))
    && parentConversation.messages.at(-1)?.content === 'Отчёт субагента получен.'
    && (await subagentCard.getAttribute('data-subagent-status')) === 'done');
  const allSessions = await api('/api/sessions?includeChildren=1');
  check('subagent progress never creates an additional chat', allSessions.sessions.every((item) => item.parentId !== parentConversation.session.id));
  await page.reload({ waitUntil: 'networkidle' });
  await subagentsButton.click();
  await subagentsPanel.getByRole('button', { name: /Дочерняя проверка/ }).click();
  check('the completed worker retains its activity and report after reopening the chat', (await subagentsPanel.innerText()).includes('Дочерняя проверка завершена.')
    && (await subagentsPanel.innerText()).includes('subagent-check.txt')
    && (await subagentsPanel.getByRole('status').innerText()) === 'Готово');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: 'networkidle' });
  await subagentsButton.click();
  await subagentsPanel.getByRole('button', { name: /Дочерняя проверка/ }).click();
  check('subagent inspector fits within the mobile viewport', await subagentsPanel.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return bounds.left >= 0 && bounds.right <= window.innerWidth && bounds.bottom <= window.innerHeight;
  }));
  await subagentsPanel.getByRole('button', { name: 'К списку субагентов' }).click();
  check('returning from a worker shows the completed list', await subagentsPanel.getByRole('region', { name: 'Завершённые' }).isVisible());

  const resumeChat = (await api('/api/sessions', 'POST', { cwd: workspace, title: 'Проверка возобновления субагента' })).session;
  await page.goto(`${base}/chat/${resumeChat.id}`, { waitUntil: 'networkidle' });
  await sendPrompt('Проверка фоновой работы субагента');
  await spawnApproval.locator('.btn-secondary').click();
  await childApproval.waitFor();
  await page.locator('.composer .stop-btn').click();
  await page.locator('.composer .stop-btn').waitFor({ state: 'hidden' });
  const interruptedWorker = (await api('/api/sessions/' + resumeChat.id)).messages.find((m) => m.toolResult?.subagent).toolResult.subagent;
  await page.reload({ waitUntil: 'networkidle' });
  await subagentsButton.click();
  await subagentsPanel.getByRole('button', { name: /Дочерняя проверка/ }).click();
  await subagentsPanel.getByRole('button', { name: 'Возобновить субагента' }).click();
  await page.locator('.assistant-markdown', { hasText: 'Дочерняя проверка возобновлена.' }).waitFor();
  const resumedWorker = (await api('/api/sessions/' + resumeChat.id)).messages.find((m) => m.toolResult?.subagent).toolResult.subagent;
  check('a stopped worker resumes with the same identity and model after reopening the chat',
    interruptedWorker.resumable && resumedWorker.id === interruptedWorker.id
      && resumedWorker.model === interruptedWorker.model && resumedWorker.status === 'done');

  // Author and call a new tool through the ordinary chat approval flow.
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.locator('.composer-input').fill('Создай и проверь инструмент форматирования заголовка');
  await page.locator('.composer-input').press('Enter');
  const createToolApproval = page.locator('.approval-card', { hasText: 'create_extension' });
  await createToolApproval.locator('.btn-secondary').click();
  const invokeToolApproval = page.locator('.approval-card', { hasText: 'mcp__format_title__format-title' });
  await invokeToolApproval.locator('.btn-secondary').click();
  const authoredTool = page.locator('.tool-card[data-tool="mcp__format_title__format-title"]');
  await authoredTool.waitFor();
  await page.locator('.msg-row-assistant .assistant-markdown', { hasText: 'Проверка инструмента прошла.' }).waitFor();
  const extensionSessionId = new URL(page.url()).pathname.split('/').pop();
  const extensionSession = await api('/api/sessions/' + extensionSessionId);
  check('chat creates and runs a new tool in the same session through standard approvals',
    extensionSession.messages.some((message) => message.toolName === 'mcp__format_title__format-title' && message.content === 'НОВЫЙ ИНСТРУМЕНТ'));

  const researchSession = (await api('/api/sessions', 'POST', { cwd: workspace, title: 'Проверка DeepCheck' })).session;
  await page.goto(base + '/chat/' + researchSession.id, { waitUntil: 'networkidle' });
  const researchId = '653568be-b111-4da5-8fde-8a425a171dad';
  const researchFile = path.join(home, 'artifacts', 'deepcheck', researchId, 'report.md');
  fs.mkdirSync(path.dirname(researchFile), { recursive: true });
  fs.writeFileSync(researchFile, '# DeepCheck\n\nПроверочный отчёт.');
  let researchPrompt = '';
  const researchRoute = async (route) => {
    researchPrompt = route.request().postDataJSON().prompt;
    const call = { id: 'check-research', name: 'deep_check', arguments: { topic: 'Проверка отчёта' } };
    const result = { ok: true, output: 'Отчёт DeepCheck готов.', deepCheck: {
      id: researchId, title: 'Проверка отчёта', pagesRead: 2, imagesReviewed: 1, partial: false,
    } };
    const message = running.runtime.store.addMessage(researchSession.id, {
      role: 'tool', content: result.output, toolName: call.name, toolCallId: call.id, toolResult: result,
    });
    const events = [
      { type: 'run_start', sessionId: researchSession.id, runId: 'research-ui-test' },
      { type: 'tool_start', call, approvalRequired: false },
      { type: 'tool_progress', callId: call.id, message: 'Читает источники' },
      { type: 'tool_end', call, result, message },
      { type: 'done', sessionId: researchSession.id, outcome: 'completed' },
      { type: 'stream_end' },
    ];
    await route.fulfill({ contentType: 'text/event-stream', body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') });
  };
  await page.route('**/api/chat/stream', researchRoute);
  try {
    await page.getByRole('button', { name: 'DeepCheck', exact: true }).click();
    check('DeepCheck opens as a composer action', (await page.locator('.composer-input').inputValue()) === '/deepcheck ');
    await page.locator('.composer-input').fill('/deepcheck Проверка отчёта');
    await page.locator('.composer-input').press('Enter');
    const download = page.getByRole('link', { name: 'Скачать отчёт', exact: true });
    await download.waitFor();
    const saved = await fetch(base + '/api/deepcheck/reports/' + researchId);
    check('DeepCheck sends the research command and exposes the report download', researchPrompt === '/deepcheck Проверка отчёта'
      && (await download.getAttribute('href')) === '/api/deepcheck/reports/' + researchId
      && saved.ok && (await saved.text()).includes('Проверочный отчёт'));
    await page.reload({ waitUntil: 'networkidle' });
    check('DeepCheck report download stays available in session history', await download.isVisible());
    await shot('34-deepcheck');
  } finally {
    await page.unroute('**/api/chat/stream', researchRoute);
  }

  const computerSession = (await api('/api/sessions', 'POST', { cwd: workspace, title: 'Проверка ComputerUse' })).session;
  const computerCall = { id: 'check-computer', name: 'computer_use', arguments: { operation: 'inspect' } };
  const framePng = await sharp({ create: { width: 320, height: 180, channels: 3, background: '#293d5c' } }).png().toBuffer();
  const frame = {
    type: 'image', mimeType: 'image/png', alt: 'Проверочный снимок',
    dataUrl: `data:image/png;base64,${framePng.toString('base64')}`,
  };
  const computerResult = { ok: true, output: 'Технический frame_id', media: [frame],
    metadata: { operation: 'inspect', window: { title: 'Проверочное окно' } } };
  running.runtime.store.addMessage(computerSession.id, {
    role: 'tool', content: computerResult.output, toolName: computerCall.name, toolCallId: computerCall.id, toolResult: computerResult,
  });
  running.runtime.store.addMessage(computerSession.id, {
    role: 'user', content: 'Медиа из результата инструмента', parts: [frame],
    meta: { toolMedia: true, toolCallId: computerCall.id, toolName: computerCall.name },
  });
  await page.goto(base + '/chat/' + computerSession.id, { waitUntil: 'networkidle' });
  const computerRow = page.locator('.computer-activity');
  await computerRow.locator('summary').waitFor();
  const computerLabel = await computerRow.locator('summary').innerText();
  check('ComputerUse history has one compact activity with no separate controls or media card',
    await computerRow.count() === 1 && await computerRow.locator('button').count() === 0
    && await page.locator('.msg-row-media').count() === 0
    && computerLabel.includes('Осмотрено окно') && computerLabel.includes('Проверочное окно'),
    computerLabel);
  await computerRow.locator('summary').press('Enter');
  const computerImage = computerRow.getByRole('img', { name: 'Проверочное окно' });
  await computerImage.waitFor();
  await computerImage.evaluate((image) => image.decode());
  check('ComputerUse shows the uncut frame in the same row', await computerImage.isVisible());

  const liveCall = { ...computerCall, id: 'check-computer-live', arguments: { action: { type: 'wait', amount: 900 } } };
  const liveResult = { ok: false, output: 'Не удалось получить кадр.',
    metadata: { operation: 'act', mode: 'act', executed: 1, requested: 2, captureError: 'Не удалось получить кадр.' } };
  await page.evaluate(({ sessionId, call }) => {
    const fetchDefault = window.fetch;
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/api/chat/stream')) return fetchDefault(input, init);
      const encode = (event) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encode({ type: 'run_start', sessionId, runId: 'computer-ui-test' }));
          controller.enqueue(encode({ type: 'tool_start', call, approvalRequired: false }));
          controller.enqueue(encode({ type: 'tool_progress', callId: call.id, message: 'Ждёт (2/2)' }));
          window.finishComputerTest = (events) => {
            for (const event of events) controller.enqueue(encode(event));
            controller.close();
            window.fetch = fetchDefault;
          };
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } }));
    };
  }, { sessionId: computerSession.id, call: liveCall });
  await sendPrompt('Проверь ход ComputerUse');
  const runningComputer = computerRow.filter({ hasText: 'Ждёт (2/2)' });
  await runningComputer.waitFor();
  check('ComputerUse reports live actions without an extra button', await runningComputer.locator('button').count() === 0);
  const liveMessage = running.runtime.store.addMessage(computerSession.id, {
    role: 'tool', content: liveResult.output, toolName: liveCall.name, toolCallId: liveCall.id, toolResult: liveResult,
  });
  await page.evaluate(({ sessionId, call, result, message }) => window.finishComputerTest([
    { type: 'tool_end', call, result, message }, { type: 'done', sessionId, outcome: 'completed' }, { type: 'stream_end' },
  ]), { sessionId: computerSession.id, call: liveCall, result: liveResult, message: liveMessage });
  const failedComputer = page.locator('.computer-activity[data-status="failed"]');
  await failedComputer.waitFor();
  check('ComputerUse shows the error and partial action count directly in the chat',
    (await failedComputer.innerText()).includes('Выполнено 1 из 2') && (await failedComputer.innerText()).includes(liveResult.output)
    && await runningComputer.count() === 0);

  // Mobile layout sanity.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForSelector('.empty-hero');
  await page.waitForTimeout(350);
  await shot('16-mobile-hero');
  check('mobile page has no horizontal overflow', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), await page.evaluate(() => `${document.documentElement.scrollWidth}/${window.innerWidth}`));
  const mobileSuggestions = page.locator('.hero-suggestion');
  check('mobile suggestions fit their buttons', await mobileSuggestions.evaluateAll((buttons) => buttons.length === 4 && buttons.every((button) => {
    const label = button.querySelector('.suggestion-text');
    const labelBounds = label.getBoundingClientRect();
    const bounds = button.getBoundingClientRect();
    return label.scrollWidth <= label.clientWidth + 1 && labelBounds.right <= bounds.right && bounds.right <= window.innerWidth;
  })));
  const prompt = await mobileSuggestions.first().getAttribute('title');
  await mobileSuggestions.first().click();
  check('quick start inserts the full prompt', (await page.locator('.composer-input').inputValue()) === prompt);
  await page.locator('.hero-workspace-btn').click();
  await page.locator('#workspace-path-input-hero').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  check('mobile workspace picker returns keyboard focus when closed', await page.locator('.hero-workspace-btn').evaluate((button) => button === document.activeElement));
  await page.locator('.topbar-panel-toggle').click();
  await page.locator('.right-panel.is-open').waitFor();
  check('mobile inspector can be opened from the toolbar', (await page.locator('.topbar-panel-toggle').getAttribute('aria-expanded')) === 'true');
  await page.locator('.topbar-panel-toggle').click();
  await page.locator('.right-panel.is-closed').waitFor({ state: 'attached' });
  check('mobile sidebar is off-canvas by default', await page.evaluate(() => getComputedStyle(document.querySelector('.sidebar')).transform !== 'none'));
  await page.locator('.topbar-sidebar-toggle').click();
  await page.waitForTimeout(340);
  await shot('17-mobile-sidebar');
  check('mobile sidebar opens as a drawer', await page.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().left >= -2 && el.getBoundingClientRect().width > 250));
  await page.locator('.sidebar-scrim').click({ position: { x: 360, y: 200 } });
  await page.waitForTimeout(300);
  await page.locator('.composer-input').fill('Проверь мобильный ввод');
  check('mobile composer accepts typing', (await page.locator('.composer-input').inputValue()).includes('мобильный'));

  await page.locator('.composer-input').clear();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.locator('.hero-title').waitFor();
  check('small mobile starts at the heading with a compact empty composer', await page.evaluate(() => {
    const title = document.querySelector('.hero-title').getBoundingClientRect();
    const composer = document.querySelector('.composer').getBoundingClientRect();
    const send = document.querySelector('.send-btn').getBoundingClientRect();
    return title.top >= document.querySelector('.topbar').getBoundingClientRect().bottom && composer.height < 132 && send.right <= composer.right;
  }));
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto(`${base}/chat/${queueSessionId}`, { waitUntil: 'networkidle' });
  await page.locator('.chat-head').waitFor();
  check('mobile chat toolbar keeps the workspace selector, subagents and inspector accessible', await page.locator('.topbar .workspace-btn, .subagents-trigger, .topbar-panel-toggle').evaluateAll((buttons) => buttons.length === 3 && buttons.every((button) => {
    const bounds = button.getBoundingClientRect();
    return bounds.width >= 24 && bounds.left >= 0 && bounds.right <= window.innerWidth;
  })));
  await page.goto(`${base}/marketplace`, { waitUntil: 'networkidle' });
  await page.locator('.mkt-row:not(.mkt-skeleton)').first().waitFor();
  await shot('18-mobile-marketplace');
  check('mobile marketplace rows fit their scrolling container', await page.locator('.mkt-page').evaluate((page) => page.scrollWidth <= page.clientWidth + 1));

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
