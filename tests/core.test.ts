import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getMode, loadContext, expandSlashCommand } from '../src/core/context.js';
import { CodesSkalStore } from '../src/core/store.js';
import { getGitDiff, getGitLog, getGitStatus, gitCommit, gitInit } from '../src/core/git.js';
import { executeTool } from '../src/core/tools/index.js';
import type { ToolContext } from '../src/core/tools/types.js';
import { configPath, loadConfig, loadStoredConfig, saveConfig, getActiveProfile, providerReadiness } from '../src/core/config.js';
import { checkMediaTools, analyzeAudio } from '../src/core/media/audio.js';
import { extractVideoFrames } from '../src/core/media/video.js';
import { setupTestEnv, writeTree, type TestEnv } from './helpers.js';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';

function makeToolCtx(env: TestEnv, overrides: Partial<ToolContext> = {}): ToolContext {
  const context = loadContext(env.workspace, env.config);
  return {
    cwd: env.workspace,
    config: env.config,
    store: env.store,
    context,
    profile: getActiveProfile(env.config),
    mode: getMode(context, 'auto'),
    depth: 0,
    ...overrides,
  };
}

describe('store', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = setupTestEnv();
  });
  afterEach(() => env.cleanup());

  it('persists sessions, messages, plans, search, fork and delete', () => {
    const session = env.store.createSession({ title: 'Починить парсер', cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'agent' });
    env.store.addMessage(session.id, { role: 'user', content: 'Найди проблему в парсере' });
    const assistant = env.store.addMessage(session.id, {
      role: 'assistant',
      content: 'Смотрю файл.',
      reasoning: 'Сначала прочитаю parser.ts',
      toolCalls: [{ id: 'call_1', name: 'read_file', arguments: { path: 'parser.ts' } }],
    });
    env.store.addMessage(session.id, { role: 'tool', content: '1│ export const parse = ...', toolCallId: 'call_1', toolName: 'read_file', toolResult: { ok: true, output: '1│ export const parse = ...', summary: 'parser.ts' } });
    const updated = env.store.updateSession(session.id, { meta: { plan: [{ id: 'p1', title: 'Прочитать код', status: 'done' }] } });
    expect(updated?.meta.plan?.[0].title).toBe('Прочитать код');
    expect(env.store.listSessions({ search: 'парсере' }).map((s) => s.id)).toContain(session.id);
    expect(env.store.listSessions({ search: 'несуществующий' })).toHaveLength(0);

    const forked = env.store.forkSession(session.id, assistant.id)!;
    expect(forked.title).toContain('ветка');
    expect(env.store.getMessages(forked.id)).toHaveLength(2);
    expect(forked.meta.forkedFrom).toBe(session.id);

    env.store.deleteSession(session.id);
    expect(env.store.getSession(session.id)).toBeUndefined();
  });

  it('deletes messages after a point and stores KV values', () => {
    const session = env.store.createSession({ cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat' });
    const m1 = env.store.addMessage(session.id, { role: 'user', content: 'one' });
    env.store.addMessage(session.id, { role: 'assistant', content: 'two' });
    const changed = env.store.truncateAfterMessage(session.id, m1.id);
    expect(changed).toBe(1);
    expect(env.store.getMessages(session.id)).toHaveLength(1);
    env.store.setKv('recentWorkspaces', [env.workspace]);
    expect(env.store.getKv<string[]>('recentWorkspaces', [])).toEqual([env.workspace]);
  });
});

describe('context loading', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = setupTestEnv();
  });
  afterEach(() => env.cleanup());

  it('reads AGENTS.md/CODESKAL.md, skills, commands and mode JSON', () => {
    writeTree(env.workspace, {
      'AGENTS.md': 'Always write tests.',
      '.codeskal/CODESKAL.md': 'Ответы на русском.',
      '.codeskal/skills/deploy/SKILL.md': '---\nname: deploy\ndescription: Deploy checklist\n---\n# Deploy\nRun checks first.',
      '.codeskal/commands/review-pr.md': '---\ndescription: Review a PR\nargument-hint: "<number>"\n---\nReview PR $1 with $ARGUMENTS.',
      '.codeskal/modes/architect.json': JSON.stringify({ id: 'architect', name: 'Архитектор', description: 'Design only', permission: 'readonly', systemPrompt: 'Design systems carefully.', allowedTools: ['read_file'] }),
    });
    const ctx = loadContext(env.workspace, loadConfig());
    expect(ctx.instructions.join('\n')).toContain('Always write tests.');
    expect(ctx.instructions.join('\n')).toContain('Ответы на русском.');
    expect(ctx.skills.map((s) => s.name)).toContain('deploy');
    expect(ctx.commands.find((c) => c.name === 'review-pr')?.argumentHint).toBe('<number>');
    const mode = getMode(ctx, 'architect');
    expect(mode.permission).toBe('readonly');
    expect(mode.allowedTools).toEqual(['read_file']);
    const expanded = expandSlashCommand(ctx, '/review-pr 42 срочно');
    expect(expanded.command?.name).toBe('review-pr');
    expect(expanded.text).toBe('Review PR 42 with 42 срочно.');
  });

  it('loads a plugin with skill, command, mode and prompt hook', async () => {
    const pluginDir = path.join(env.workspace, '.codeskal', 'plugins', 'sample-plugin');
    writeTree(pluginDir, {
      'plugin.json': JSON.stringify({ id: 'sample-plugin', name: 'Sample', version: '1.2.3', description: 'Sample plugin', hooks: { 'user.prompt': 'node hook.js' } }),
      'INSTRUCTIONS.md': 'PLUGIN RULES: use the sample skill.',
      'skills/sample-skill/SKILL.md': '---\nname: sample-skill\ndescription: Does sample work\n---\nSample skill body.',
      'commands/hello.md': '---\ndescription: Say hello\n---\nHello $ARGUMENTS!',
      'modes/helper.json': JSON.stringify({ id: 'helper', name: 'Помощник', permission: 'readonly', systemPrompt: 'Help carefully.', allowedTools: ['read_file'] }),
      'hook.js': "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('HOOK-CONTEXT'));",
    });
    const ctx = loadContext(env.workspace, loadConfig());
    expect(ctx.plugins.map((p) => p.id)).toContain('sample-plugin');
    expect(ctx.skills.find((s) => s.name === 'sample-skill')?.body).toContain('Sample skill body');
    expect(ctx.commands.find((c) => c.name === 'hello')?.body).toBe('Hello $ARGUMENTS!');
    expect(ctx.modes.find((m) => m.id === 'helper')?.name).toBe('Помощник');
    expect(ctx.instructions.join('\n')).toContain('PLUGIN RULES');
    expect(ctx.hookRunner).toBeTypeOf('function');
    const out = await ctx.hookRunner!('user.prompt', { prompt: 'test' });
    expect(out).toContain('HOOK-CONTEXT');

    // Disabled plugins contribute nothing.
    const config = loadConfig();
    config.plugins.enabled['sample-plugin'] = false;
    saveConfig(config);
    const disabled = loadContext(env.workspace, loadConfig());
    expect(disabled.plugins.find((p) => p.id === 'sample-plugin')?.enabled).toBe(false);
    expect(disabled.commands.find((c) => c.name === 'hello')).toBeUndefined();
  });
});

it('upgrades the old output default while preserving explicit token limits', () => {
  const env = setupTestEnv();
  try {
    expect(loadConfig().agent.maxTokens).toBe(16_384);
    for (const [version, tokens, expected] of [[1, 4096, 16_384], [1, 8192, 8192], [2, 4096, 4096]]) {
      fs.writeFileSync(configPath(), JSON.stringify({ version, agent: { maxTokens: tokens } }));
      expect(loadConfig().agent.maxTokens).toBe(expected);
      expect(loadStoredConfig().agent.maxTokens).toBe(expected);
    }
  } finally {
    env.cleanup();
  }
});

describe('built-in tools', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = setupTestEnv();
    writeTree(env.workspace, { 'src/a.ts': 'export const a = 1;\nexport const b = 2;\n', 'README.md': '# Demo\nhello world\n' });
  });
  afterEach(() => env.cleanup());

  it('reads, edits, writes, greps, lists and deletes files inside the workspace', async () => {
    const ctx = makeToolCtx(env);
    const read = await executeTool('read_file', { path: 'src/a.ts' }, ctx);
    expect(read.ok).toBe(true);
    expect(read.output).toContain('1│ export const a = 1;');

    const edit = await executeTool('edit_file', { path: 'src/a.ts', old_string: 'export const a = 1;', new_string: 'export const a = 42;' }, ctx);
    expect(edit.ok).toBe(true);
    expect(edit.summary).toContain('+1 −1');
    expect(edit.diff).toContain('+export const a = 42;');
    expect(fs.readFileSync(path.join(env.workspace, 'src/a.ts'), 'utf8')).toContain('42');

    const missing = await executeTool('edit_file', { path: 'src/a.ts', old_string: 'nope', new_string: 'x' }, ctx);
    expect(missing.ok).toBe(false);
    const write = await executeTool('write_file', { path: 'docs/new.md', content: '# New\n' }, ctx);
    expect(write.ok).toBe(true);
    expect(fs.existsSync(path.join(env.workspace, 'docs/new.md'))).toBe(true);

    const grep = await executeTool('grep', { pattern: 'export const', include: '*.ts' }, ctx);
    expect(grep.ok).toBe(true);
    expect(grep.output).toContain('src/a.ts:1');
    const list = await executeTool('list_files', { depth: 3 }, ctx);
    expect(list.output).toContain('src/');
    expect(list.output).toContain('README.md');

    const escape = await executeTool('write_file', { path: '../outside.txt', content: 'nope' }, ctx);
    expect(escape.ok).toBe(false);
    const del = await executeTool('delete_file', { path: 'docs/new.md' }, ctx);
    expect(del.ok).toBe(true);
    expect(fs.existsSync(path.join(env.workspace, 'docs/new.md'))).toBe(false);
  });

  it('runs shell commands and reports exit codes', async () => {
    const ctx = makeToolCtx(env);
    const ok = await executeTool('run_command', { command: 'node -e "console.log(2+2)"' }, ctx);
    expect(ok.ok).toBe(true);
    expect(ok.output).toContain('4');
    expect(ok.output).toContain('[exit 0');
    const bad = await executeTool('run_command', { command: 'node -e "process.exit(3)"' }, ctx);
    expect(bad.ok).toBe(false);
    expect(bad.output).toContain('[exit 3');
    const out = await executeTool('run_command', { command: 'node -e "console.error(\'oops\'); process.exit(1)"' }, ctx);
    expect(out.output).toContain('[stderr]');
    expect(out.output).toContain('oops');
  });

  it('updates the plan and loads skills', async () => {
    writeTree(env.workspace, { '.codeskal/skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo skill\n---\nStep one.\nStep two.' });
    const session = env.store.createSession({ cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat' });
    const events: string[] = [];
    const context = loadContext(env.workspace, env.config);
    const ctx = makeToolCtx(env, { sessionId: session.id, context, emit: (e) => events.push(e.type) });
    const plan = await executeTool('update_plan', { items: [{ title: 'Изучить код', status: 'done' }, { title: 'Написать тесты', status: 'in_progress' }] }, ctx);
    expect(plan.ok).toBe(true);
    expect(events).toContain('plan');
    expect(env.store.getSession(session.id)?.meta.plan).toHaveLength(2);
    const [first, second] = env.store.getSession(session.id)!.meta.plan!;
    const invalid = await executeTool('update_plan', { updates: [{ id: second.id, status: 'failed' }] }, ctx);
    expect(invalid.ok).toBe(false);
    expect(env.store.getSession(session.id)?.meta.plan).toEqual([first, second]);
    const changed = await executeTool('update_plan', { updates: [{ id: second.id, status: 'completed' }] }, ctx);
    expect(changed.ok).toBe(true);
    expect(env.store.getSession(session.id)?.meta.plan).toEqual([first, { ...second, status: 'done' }]);
    const skill = await executeTool('load_skill', { name: 'demo' }, ctx);
    expect(skill.ok).toBe(true);
    expect(skill.output).toContain('Step two.');
    const missing = await executeTool('load_skill', { name: 'unknown-skill' }, ctx);
    expect(missing.ok).toBe(false);
  });

  it('views a real image via sharp and returns image media for the model', async () => {
    const sharp = (await import('sharp')).default;
    fs.mkdirSync(path.join(env.workspace, 'assets'), { recursive: true });
    await sharp({ create: { width: 64, height: 40, channels: 4, background: { r: 200, g: 240, b: 96, alpha: 1 } } }).png().toFile(path.join(env.workspace, 'assets/logo.png'));
    const ctx = makeToolCtx(env);
    const result = await executeTool('view_image', { path: 'assets/logo.png', question: 'Какого цвета изображение?' }, ctx);
    expect(result.ok).toBe(true);
    expect(result.media?.[0]?.type).toBe('image');
    const part = result.media?.[0];
    if (part?.type === 'image') {
      expect(part.path && fs.existsSync(part.path)).toBe(true);
      const meta = await sharp(part.path!).metadata();
      expect(meta.width).toBe(64);
    }
    const binary = await executeTool('read_file', { path: 'assets/logo.png' }, ctx);
    expect(binary.ok).toBe(false);
  });
});

describe('git service', () => {
  it('initializes a repo, reports status/diff/log and commits', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'codeskal-git-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
      expect(gitInit(dir).ok).toBe(true);
      const initial = getGitStatus(dir);
      expect(initial.isRepo).toBe(true);
      expect(initial.files.some((f) => f.path === 'a.txt' && f.status === 'untracked')).toBe(true);
      const untrackedDiff = getGitDiff(dir, { file: 'a.txt' });
      expect(untrackedDiff).toContain('+hello');
      // Configure local identity so the commit works on clean machines.
      const { spawnSync } = await import('node:child_process');
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true });
      spawnSync('git', ['config', 'user.name', 'CodesSkal Test'], { cwd: dir, windowsHide: true });
      const commit = gitCommit(dir, 'Initial commit');
      expect(commit.ok).toBe(true);
      expect(commit.hash).toBeTruthy();
      expect(getGitStatus(dir).files).toHaveLength(0);
      fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\nworld\n');
      const changed = getGitStatus(dir);
      expect(changed.files[0]).toMatchObject({ path: 'a.txt', status: 'modified' });
      expect(getGitDiff(dir, { file: 'a.txt' })).toContain('+world');
      expect(getGitDiff(dir, { file: 'a.txt', staged: true })).toBe('');
      expect(getGitLog(dir, 5)[0]?.subject).toBe('Initial commit');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('media pipeline', () => {
  it('analyses real audio and extracts real video frames with ffmpeg', async () => {
    const env = setupTestEnv();
    try {
      const tools = await checkMediaTools(env.config);
      if (!tools.available) return; // optional dependency on dev machines without ffmpeg
      const { spawnSync } = await import('node:child_process');
      const audio = path.join(env.root, 'tone.mp3');
      const synth = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libmp3lame', '-b:a', '96k', audio], { windowsHide: true });
      expect(synth.status).toBe(0);
      const analysis = await analyzeAudio(audio, env.config);
      expect(analysis.durationSec).toBeGreaterThan(2.5);
      expect(analysis.lufs).toBeTypeOf('number');
      expect(analysis.key).toBeTruthy();
      expect(analysis.spectralCentroidHz).toBeGreaterThan(300);
      expect(analysis.spectralCentroidHz).toBeLessThan(700);
      expect(analysis.report).toContain('АКУСТИЧЕСКИЙ АНАЛИЗ');
      expect(analysis.waveform.length).toBeGreaterThan(10);

      const video = path.join(env.root, 'clip.mp4');
      const videoSynth = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=12:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video], { windowsHide: true });
      expect(videoSynth.status).toBe(0);
      const frames = await extractVideoFrames(video, env.config, { count: 4 });
      expect(frames.frames).toHaveLength(4);
      for (const frame of frames.frames) {
        expect(fs.existsSync(frame.path)).toBe(true);
        expect(fs.statSync(frame.path).size).toBeGreaterThan(100);
        expect(frame.timestampSec).toBeGreaterThanOrEqual(0);
        expect(frame.timestampSec).toBeLessThanOrEqual(2);
      }
      const report = await executeTool('watch_video', { path: video, frames: 3 }, makeToolCtx(env, { cwd: env.root }));
      expect(report.ok).toBe(true);
      expect(report.media?.length).toBe(3);
      expect(report.output).toContain('ЗВУКОВАЯ ДОРОЖКА');
    } finally {
      env.cleanup();
    }
  });
});
