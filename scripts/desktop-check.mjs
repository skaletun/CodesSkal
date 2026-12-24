// Electron smoke test: launches the real desktop app (dev or packaged) with Playwright and verifies
// that the embedded backend, native screen capture and a real PTY work — including with Node.js removed from PATH.
import { _electron as electron } from 'playwright';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const mode = process.argv.includes('--packaged') ? 'packaged' : 'dev';
const minimalPath = process.argv.includes('--minimal-path');
const shotsDir = path.join(root, 'docs', 'screenshots');
fs.mkdirSync(shotsDir, { recursive: true });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeskal-desktop-'));
const home = path.join(temp, 'home');
const workspace = path.join(temp, 'workspace');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(workspace, { recursive: true });

const env = { ...process.env, CODESKAL_HOME: home, CODESKAL_PORT: '0' };
delete env.ELECTRON_RUN_AS_NODE;
// ffmpeg is an external media tool: resolve it with the host's normal PATH once and pass its explicit
// location so the app can still decode audio/STT when --minimal-path removes Node.js and ffmpeg from PATH.
if (!env.CODESKAL_FFMPEG_PATH) {
  const locate = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['ffmpeg'], { encoding: 'utf8', windowsHide: true });
  const found = locate.status === 0 ? locate.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line && fs.existsSync(line)) : undefined;
  if (found) env.CODESKAL_FFMPEG_PATH = found;
}
if (minimalPath) {
  const win = process.env.SystemRoot || 'C:\\Windows';
  env.PATH = [path.join(win, 'System32'), win, path.join(win, 'System32', 'WindowsPowerShell', 'v1.0')].join(';');
  env.Path = env.PATH;
  const probe = spawnSync('where.exe', ['node.exe'], { env, encoding: 'utf8', windowsHide: true });
  if (probe.status === 0) throw new Error(`Test setup error: node.exe is still on PATH (${probe.stdout.trim()})`);
}

const executablePath = process.env.CODESKAL_DESKTOP_EXE || path.join(root, 'release', 'win-unpacked', 'CodesSkal.exe');
const options = mode === 'packaged'
  ? { executablePath, args: [], env, timeout: 60_000 }
  : { args: ['desktop/main.mjs'], cwd: root, env, timeout: 60_000 };
console.log(`Launching ${mode}${minimalPath ? ' (no Node.js on PATH)' : ''}…`);
const app = await electron.launch(options);
let failed = false;
try {
  const page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForSelector('.app-shell', { timeout: 45_000 });
  await page.waitForSelector('.hero-title', { timeout: 30_000 });
  const info = await page.evaluate(() => window.codeskalDesktop?.getInfo());
  if (!info?.url) throw new Error('Backend URL was not exposed by preload');
  const health = await page.evaluate(() => fetch('/api/health').then((r) => r.json()));
  if (!health?.ok) throw new Error('Health endpoint did not respond OK');
  const doctor = await page.evaluate((cwd) => fetch(`/api/doctor?cwd=${encodeURIComponent(cwd)}`).then((r) => r.json()), workspace);
  if (!doctor?.computer?.ok) throw new Error(`Native screen capture failed: ${doctor?.computer?.error || 'unknown error'}`);
  const versions = await app.evaluate(({ app: electronApp }) => ({ electron: process.versions.electron, node: process.versions.node, packaged: electronApp.isPackaged }));
  console.log('PASS desktop shell loads the embedded backend');
  console.log('PASS self-contained runtime:', JSON.stringify({ ...versions, appVersion: info.version, backendNode: doctor.node, platform: doctor.platform, minimalPath }));
  console.log('PASS native screen capture works:', JSON.stringify(doctor.computer));
  await page.waitForTimeout(700);
  const windows = app.windows();
  const overlay = windows.find((window) => window.url().includes('/overlay.html'));
  if (!overlay) throw new Error('SkalDeep transparent overlay window did not load');
  await overlay.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => undefined);
  await overlay.waitForFunction(() => typeof window.SkalDeepVoice === 'function' && typeof window.SkalDeepSpeech === 'function' && !!window.codeskalDesktop?.setOverlayInteractive && !!document.getElementById('hud')?.querySelector('#micBtn'), null, { timeout: 10_000 });
  const overlayErrors = [];
  overlay.on('pageerror', (error) => overlayErrors.push(String(error?.message || error)));
  await overlay.reload({ waitUntil: 'domcontentloaded' });
  await overlay.waitForFunction(() => typeof window.SkalDeepVoice === 'function' && typeof window.SkalDeepSpeech === 'function' && !!window.codeskalDesktop?.setOverlayInteractive, null, { timeout: 10_000 });
  await overlay.waitForTimeout(350);
  if (overlayErrors.length) throw new Error(`SkalDeep overlay runtime error: ${overlayErrors.join(' | ')}`);
  const overlayVoice = await overlay.evaluate(async () => {
    const response = await fetch('/api/tts/status');
    return { tts: await response.json(), hud: !!document.querySelector('#hud .hud-controls'), mic: !!document.getElementById('micBtn') };
  });
  if (!overlayVoice.hud || !overlayVoice.mic || !overlayVoice.tts?.available) throw new Error(`SkalDeep overlay voice setup incomplete: ${JSON.stringify(overlayVoice)}`);
  console.log(`PASS SkalDeep overlay window loaded with interactive HUD + voice runtime (${windows.length} Electron windows)`, JSON.stringify(overlayVoice));

  // Optional end-to-end built-in STT check inside the real Electron runtime (WASM/ONNX native modules).
  const sttSample = process.env.CODESKAL_STT_SAMPLE;
  if (sttSample && fs.existsSync(sttSample)) {
    const base64 = fs.readFileSync(sttSample).toString('base64');
    const transcript = await page.evaluate(async (encoded) => {
      const binary = atob(encoded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const response = await fetch('/api/stt/transcribe', { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: bytes });
      return { status: response.status, body: await response.json() };
    }, base64);
    if (transcript.status !== 200 || !String(transcript.body?.text || '').trim()) throw new Error(`Local STT failed: ${JSON.stringify(transcript).slice(0, 500)}`);
    console.log(`PASS built-in local STT in packaged runtime (${transcript.body.engine}/${transcript.body.model}): "${transcript.body.text}"`);
  }
  // Native OS notification bridge (custom chime is played by the renderer; Electron popup is silent).
  const nativeNotice = await page.evaluate(() => window.codeskalDesktop?.notify?.({ title: 'CodesSkal', body: 'Проверка системного уведомления' }));
  if (!nativeNotice?.ok) throw new Error(`Native notification failed: ${JSON.stringify(nativeNotice)}`);
  console.log('PASS Electron native notification bridge accepted a notification');

// Open the real PTY terminal through the UI to prove node-pty works inside the packaged runtime.
if ((await page.locator('.right-panel.is-open').count()) === 0) {
  await page.locator('.topbar-panel-toggle').click();
  await page.waitForSelector('.right-panel.is-open');
  await page.waitForTimeout(280);
}
await page.locator('.right-tab', { hasText: /Терминал|Terminal/ }).click();
  await page.waitForSelector('.terminal-status-dot.status-connected', { timeout: 25_000 });
  await page.locator('.terminal-host').click({ position: { x: 100, y: 85 } });
  await page.keyboard.type("Write-Output ('SKAL_PKG_' + (6*7))");
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (document.querySelector('.terminal-host')?.textContent || '').includes('SKAL_PKG_42'), null, { timeout: 15_000 });
  console.log('PASS real PTY terminal connected and executed a command');
  const shotName = mode === 'packaged' ? '19-desktop-packaged.png' : '18-desktop-electron.png';
  await page.screenshot({ path: path.join(shotsDir, shotName) });
  console.log(`Screenshot: ${path.join('docs', 'screenshots', shotName)}`);
} catch (error) {
  failed = true;
  console.error('Desktop check failed:', error);
  try {
    const page = await app.firstWindow({ timeout: 2000 });
    await page.screenshot({ path: path.join(shotsDir, 'zz-desktop-failure.png') });
  } catch { /* ignore */ }
} finally {
  await app.close().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 600));
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* ignore locked files */ }
}
process.exit(failed ? 1 : 0);
