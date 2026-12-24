import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { artifactsDir } from '../config.js';
import { errorMessage } from '../util.js';

export interface SpeechResult {
  ok: boolean;
  buffer?: Buffer;
  mime?: string;
  engine?: string;
  cached?: boolean;
  error?: string;
}

let ttsQueue: Promise<unknown> = Promise.resolve();

function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ссылка ')
    .replace(/[*_#>~|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1400);
}

function runCommand(command: string, args: string[], options: { input?: string; timeoutMs?: number } = {}): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', error: errorMessage(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      resolve({ code: null, stdout, stderr, error: 'превышено время синтеза речи' });
    }, options.timeoutMs ?? 20_000);
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, error: error.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (options.input !== undefined) {
      try { child.stdin?.end(options.input, 'utf8'); } catch { /* ignore */ }
    } else {
      try { child.stdin?.end(); } catch { /* ignore */ }
    }
  });
}

function windowsSpeech(text: string, lang: string, outFile: string): Promise<{ ok: boolean; error?: string }> {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const text64 = Buffer.from(text, 'utf16le').toString('base64');
  const outEscaped = outFile.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Speech',
    `$text=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${text64}'))`,
    '$s=New-Object System.Speech.Synthesis.SpeechSynthesizer',
    `$want='${lang.startsWith('en') ? 'en' : lang.startsWith('ru') ? 'ru' : lang.split('-')[0]}'`,
    "$voices=$s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo }",
    "$voice=$voices | Where-Object { $_.Culture.Name -like \"$want-*\" } | Select-Object -First 1",
    'if (-not $voice) { $voice=$voices | Where-Object { $_.Culture.Name -like "ru-*" -or $_.Culture.Name -like "en-*" } | Select-Object -First 1 }',
    'if ($voice) { $s.SelectVoice($voice.Name) }',
    '$s.Rate=0; $s.Volume=100',
    `$s.SetOutputToWaveFile('${outEscaped}')`,
    '$s.Speak($text)',
    '$s.Dispose()',
  ].join('; ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return runCommand(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { timeoutMs: 20_000 }).then((res) => {
    if (res.error) return { ok: false, error: res.error };
    if (res.code !== 0) return { ok: false, error: (res.stderr || res.stdout || `powershell exit ${res.code}`).trim().slice(0, 400) };
    return { ok: fs.existsSync(outFile) && fs.statSync(outFile).size > 100 };
  });
}

async function commandExists(command: string): Promise<boolean> {
  const r = await runCommand(process.platform === 'win32' ? 'where.exe' : 'which', [command], { timeoutMs: 3000 });
  return r.code === 0;
}

/**
 * Offline system text-to-speech. Windows uses SAPI (System.Speech, WAV), macOS uses say,
 * Linux uses espeak-ng/espeak. Results are cached in the CodesSkal artifacts directory.
 */
export function synthesizeSpeech(text: string, options: { lang?: string; enabled?: boolean } = {}): Promise<SpeechResult> {
  // Voices such as SAPI share one process-wide state. Serialize synthesis requests so two
  // overlapping narrations can never select voices/overwrite the output of each other.
  const run = ttsQueue.then(() => synthesizeSpeechNow(text, options), () => synthesizeSpeechNow(text, options));
  ttsQueue = run.catch(() => undefined);
  return run;
}

async function synthesizeSpeechNow(text: string, options: { lang?: string; enabled?: boolean } = {}): Promise<SpeechResult> {
  const clean = cleanForSpeech(text);
  if (!clean) return { ok: false, error: 'Пустой текст для озвучивания.' };
  if (options.enabled === false) return { ok: false, error: 'Озвучивание отключено.' };
  const lang = options.lang || 'ru-RU';
  const engine = process.platform === 'win32' ? 'sapi' : process.platform === 'darwin' ? 'say' : 'espeak';
  const ext = process.platform === 'win32' ? 'wav' : process.platform === 'darwin' ? 'aiff' : 'wav';
  const mime = process.platform === 'darwin' ? 'audio/aiff' : 'audio/wav';
  const hash = createHash('sha1').update(`${engine}|${lang}|${clean}`).digest('hex');
  const cacheDir = path.join(artifactsDir(), 'tts');
  const cachedFile = path.join(cacheDir, `${hash}.${ext}`);
  try {
    if (fs.existsSync(cachedFile) && fs.statSync(cachedFile).size > 100) {
      return { ok: true, buffer: fs.readFileSync(cachedFile), mime, engine, cached: true };
    }
  } catch { /* regenerate */ }
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = path.join(cacheDir, `${hash}-${Date.now()}.${ext}`);
  let error: string | undefined;
  try {
    if (process.platform === 'win32') {
      const r = await windowsSpeech(clean, lang, file);
      if (!r.ok) error = r.error || 'SAPI не создал аудиофайл.';
    } else if (process.platform === 'darwin') {
      const voice = lang.startsWith('en') ? 'Samantha' : lang.startsWith('ru') ? 'Milena' : undefined;
      const args = ['-o', file, ...(voice ? ['-v', voice] : []), clean];
      const r = await runCommand('say', args, { timeoutMs: 20_000 });
      if (r.error || r.code !== 0) error = r.error || (r.stderr || r.stdout || 'say failed').slice(0, 300);
    } else {
      const cmd = (await commandExists('espeak-ng')) ? 'espeak-ng' : (await commandExists('espeak')) ? 'espeak' : undefined;
      if (!cmd) return { ok: false, engine, error: 'Установите espeak-ng для голосового озвучивания на Linux.' };
      const voice = lang.startsWith('en') ? 'en' : 'ru';
      const r = await runCommand(cmd, ['-v', voice, '-s', '155', '-w', file, '--stdin'], { input: clean, timeoutMs: 20_000 });
      if (r.error || r.code !== 0) error = r.error || (r.stderr || r.stdout || `${cmd} failed`).slice(0, 300);
    }
    if (!error) {
      if (!fs.existsSync(file) || fs.statSync(file).size <= 100) error = 'Синтезатор речи вернул пустое аудио.';
    }
    if (error) {
      try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch { /* ignore */ }
      return { ok: false, engine, error };
    }
    const buffer = fs.readFileSync(file);
    try { fs.renameSync(file, cachedFile); } catch { /* another process may have cached it; keep generated file */ }
    return { ok: true, buffer, mime, engine };
  } catch (e) {
    return { ok: false, engine, error: errorMessage(e) };
  }
}

export async function speechStatus(): Promise<{ available: boolean; engine: string; platform: string; error?: string }> {
  const engine = process.platform === 'win32' ? 'sapi' : process.platform === 'darwin' ? 'say' : (await commandExists('espeak-ng') ? 'espeak-ng' : await commandExists('espeak') ? 'espeak' : 'none');
  return { available: process.platform === 'win32' || process.platform === 'darwin' || engine !== 'none', engine, platform: process.platform };
}
