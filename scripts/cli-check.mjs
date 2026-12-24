#!/usr/bin/env node
// End-to-end CLI verification against the built dist/cli.js and the mock OpenAI-compatible provider.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cli = path.join(root, 'dist', 'cli.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-cli-e2e-'));
const home = path.join(tmp, 'home');
const ws = path.join(tmp, 'aurora-notes');
fs.cpSync(path.join(root, 'examples', 'demo-project'), ws, { recursive: true });
for (const args of [['init'], ['config', 'user.email', 'cli@codeskal.local'], ['config', 'user.name', 'CodesSkal CLI'], ['add', '-A'], ['commit', '-m', 'Initial demo']]) {
  const res = spawnSync('git', args, { cwd: ws, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
}

const mock = spawn(process.execPath, [path.join(root, 'scripts', 'mock-provider.mjs'), '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
const mockPort = await new Promise((resolve, reject) => {
  let buffer = '';
  const timer = setTimeout(() => reject(new Error('mock provider start timeout')), 10000);
  mock.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    const m = /MOCK_PORT=(\d+)/.exec(buffer);
    if (m) { clearTimeout(timer); resolve(Number(m[1])); }
  });
});

const env = { ...process.env, CODESKAL_HOME: home, NO_COLOR: '1' };
for (const key of ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'CODESKAL_API_KEY']) delete env[key];
function run(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: options.cwd || ws, env: { ...env, ...(options.env || {}) }, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
try {
  let res = await run(['--version']);
  check('cli --version', res.code === 0 && res.stdout.includes('CodesSkal 0.9.1-latest.1'));
  res = await run(['run', '--mode', 'auto', 'Привет'], { env: { CODESKAL_HOME: path.join(tmp, 'empty-home') } });
  check('cli run reports missing API key clearly', res.code === 2 && res.stdout.includes('не готов') && res.stdout.includes('codeskal config set'), `exit ${res.code}`);

  for (const [key, value] of [
    ['profiles.deepseek.baseUrl', `http://127.0.0.1:${mockPort}/v1`],
    ['profiles.deepseek.apiKey', 'mock-key'],
    ['profiles.deepseek.model', 'mock-coder'],
    ['profiles.deepseek.models', '["mock-coder","mock-coder-pro"]'],
  ]) {
    res = await run(['config', 'set', key, value]);
    if (res.code !== 0) throw new Error(`config set ${key} failed: ${res.stdout} ${res.stderr}`);
  }
  res = await run(['config', 'get', 'profiles.deepseek.model']);
  check('cli config get', res.code === 0 && res.stdout.trim() === 'mock-coder');
  res = await run(['models']);
  check('cli models shows ready DeepSeek', res.code === 0 && res.stdout.includes('DeepSeek') && res.stdout.includes('готов'));
  res = await run(['doctor', '--cwd', ws]);
  check('cli doctor reports media + screen + provider', res.code === 0 && res.stdout.includes('Провайдер DeepSeek/mock-coder: готов') && res.stdout.includes('ffmpeg/ffprobe:') && res.stdout.includes('Захват экрана (SkalDeep):'));

  res = await run(['run', '--mode', 'auto', '--cwd', ws, 'Проверь проект и подготовь заметки о релизе']);
  fs.writeFileSync(path.join(tmp, 'run-auto.log'), res.stdout + '\n---STDERR---\n' + res.stderr);
  check('cli run auto executes tools and finishes', res.code === 0 && res.stdout.includes('Релиз готов к проверке') && res.stdout.includes('RELEASE_NOTES.md'), `exit ${res.code}`);
  check('cli run auto created RELEASE_NOTES.md', fs.existsSync(path.join(ws, 'RELEASE_NOTES.md')));
  check('cli run auto shows tool activity', res.stdout.includes('Запись') || res.stdout.includes('Запись файла') || res.stdout.includes('План'), '');

  res = await run(['sessions', 'list']);
  check('cli sessions list', res.code === 0 && res.stdout.includes('Проверь проект и подготовь заметки о релизе'));
  const idMatch = /([0-9a-f]{10})\s+Проверь проект/.exec(res.stdout);
  if (idMatch) {
    const sessionId = idMatch[1];
    res = await run(['sessions', 'show', sessionId]);
    check('cli sessions show', res.code === 0 && res.stdout.includes('Релиз готов к проверке'));
    const exportPath = path.join(tmp, 'export.md');
    res = await run(['sessions', 'export', sessionId, exportPath]);
    check('cli sessions export', res.code === 0 && fs.existsSync(exportPath) && fs.readFileSync(exportPath, 'utf8').includes('## CodesSkal'));
    res = await run(['config', 'get', 'profiles.deepseek.model']);
    check('cli config survives multiple runs', res.stdout.trim() === 'mock-coder');
  } else check('cli session id parsed', false);

  res = await run(['run', '--mode', 'plan', '--json', '--cwd', ws, 'Объясни проект']);
  const events = res.stdout.split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  check('cli run --json emits NDJSON events', res.code === 0 && events.some((e) => e.type === 'text_delta') && events.some((e) => e.type === 'done'), `events=${events.length}`);
  check('cli run plan does not modify tracked files', spawnSync('git', ['diff', '--quiet'], { cwd: ws, windowsHide: true }).status === 0);

  res = await run(['plugin', 'example', 'release-kit']);
  check('cli plugin example installs', res.code === 0 && fs.existsSync(path.join(home, 'plugins', 'release-kit', 'plugin.json')));
  res = await run(['plugin', 'list']);
  check('cli plugin list shows installed plugin', res.code === 0 && res.stdout.includes('Release Kit'));
  res = await run(['plugin', 'disable', 'release-kit']);
  res = await run(['plugin', 'list']);
  check('cli plugin disable', res.stdout.includes('выключен'));
  res = await run(['plugin', 'remove', 'release-kit']);
  check('cli plugin remove', res.code === 0 && !fs.existsSync(path.join(home, 'plugins', 'release-kit')));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  mock.kill();
  await new Promise((resolve) => setTimeout(resolve, 120));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} CLI checks passed.`);
if (failed) process.exitCode = 1;
