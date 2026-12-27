import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import sharp from 'sharp';
import { ComputerController, type DesktopRect } from '../src/core/computer.js';
import { LegacyComputerController } from '../src/core/computer-legacy.js';
import { computerRequest } from '../src/core/computer-worker.js';
import type { AppConfig } from '../src/core/types.js';

if (process.platform !== 'win32') throw new Error('This benchmark requires an interactive Windows desktop.');
const samples = Number(process.argv[2] ?? 100);
assert(Number.isInteger(samples) && samples >= 10 && samples <= 1000);
const title = `CodesSkal ComputerUse benchmark ${process.pid}`;
const fixture = `
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type @'
using System.Runtime.InteropServices;
public static class BenchmarkDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr context);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr handle);
}
'@
[void][BenchmarkDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))
[System.Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object System.Windows.Forms.Form
$form.Text = '${title}'
$form.ClientSize = [Drawing.Size]::new(720,440)
$form.StartPosition = 'CenterScreen'
$form.BackColor = [Drawing.Color]::FromArgb(28,85,157)
$form.TopMost = $true
$button = New-Object System.Windows.Forms.Button
$button.Text = 'Benchmark click target'
$button.Location = [Drawing.Point]::new(90,90)
$button.Size = [Drawing.Size]::new(240,75)
$button.Add_Click({[Console]::WriteLine('click')})
$form.Controls.Add($button)
$edit = New-Object System.Windows.Forms.TextBox
$edit.AccessibleName = 'Benchmark text field'
$edit.Multiline = $true
$edit.AcceptsTab = $true
$edit.Location = [Drawing.Point]::new(90,210)
$edit.Size = [Drawing.Size]::new(530,65)
$edit.Font = [Drawing.Font]::new('Segoe UI',14)
$edit.Add_TextChanged({
  [Console]::WriteLine('text=' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($edit.Text)))
})
$form.Controls.Add($edit)
$drag = New-Object System.Windows.Forms.Panel
$drag.Location = [Drawing.Point]::new(90,300)
$drag.Size = [Drawing.Size]::new(530,84)
$drag.BackColor = [Drawing.Color]::FromArgb(215,226,240)
$drag.Add_MouseDown({[Console]::WriteLine('down')})
$drag.Add_MouseUp({[Console]::WriteLine('up')})
$form.Controls.Add($drag)
$form.Add_Shown({
  $form.Activate()
  [void][BenchmarkDpi]::SetForegroundWindow($form.Handle)
  $locations = foreach ($control in @($button,$edit,$drag)) { $p = $control.PointToScreen([Drawing.Point]::new(20,15)); @($p.X,$p.Y) }
  [Console]::WriteLine('ready=' + ($locations -join ',') + ',' + $form.Handle.ToInt64())
})
[void]$form.ShowDialog()
`;

const temp = mkdtempSync(path.join(tmpdir(), 'codeskal-computer-'));
const input = path.join(temp, 'fixture.ps1');
writeFileSync(input, fixture);
const app = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', input]);
const lines = createInterface({ input: app.stdout });
app.stderr.pipe(process.stderr);
let observe: ((line: string) => void) | undefined;
let lastText = '';
lines.on('line', (line) => {
  if (line.startsWith('text=')) lastText = Buffer.from(line.slice(5), 'base64').toString('utf8');
  observe?.(line);
});

async function event(test: (line: string) => boolean, action: () => Promise<unknown>, timeout = 4000, description = 'input'): Promise<string> {
  let deadline: NodeJS.Timeout | undefined;
  const result = new Promise<string>((resolve, reject) => {
    observe = (line) => { if (test(line)) resolve(line); };
    deadline = setTimeout(() => reject(new Error(`The benchmark window did not receive ${description}.`)), timeout);
  });
  try {
    const [line] = await Promise.all([result, action()]);
    return line;
  } finally {
    clearTimeout(deadline);
    observe = undefined;
  }
}

function point(x: number, y: number, rect: DesktopRect) {
  return { x: 1000 * (x - rect.left) / rect.width, y: 1000 * (y - rect.top) / rect.height };
}

function statistics(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (q: number) => Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(2));
  return { p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

async function timed<T>(operation: () => Promise<T>): Promise<{ elapsed: number; value: T }> {
  const started = performance.now();
  const value = await operation();
  return { elapsed: performance.now() - started, value };
}

try {
  const ready = await event((line) => line.startsWith('ready='), async () => {}, 15_000);
  const [clickX, clickY, textX, textY, dragX, dragY, handle] = ready.slice(6).split(',').map(Number);
  const drivers = [
    { name: 'nut-js', driver: new LegacyComputerController() },
    { name: 'Rust', driver: new ComputerController() },
  ].map((item) => ({
    ...item, capture: [] as number[], click: [] as number[], region: [] as number[],
    inspect: [] as number[], text: [] as number[], bytes: [] as number[], textFailures: 0,
  }));
  const config = { mouseSpeed: 'fast' } as AppConfig['computer'];
  const capture = { maxWidth: 1368, quality: 72 };
  for (const { name, driver } of drivers) {
    driver.configure(config);
    const first = await timed(() => driver.capture(capture));
    const image = await sharp(first.value.jpeg).metadata();
    assert.equal(image.format, 'jpeg');
    assert.equal(image.width, first.value.width);
    assert.equal(image.height, first.value.height);
    console.log(JSON.stringify({ backend: name, firstFrameMs: Number(first.elapsed.toFixed(2)),
      screen: [first.value.screenWidth, first.value.screenHeight], image: [image.width, image.height] }));
  }
  const target = await drivers[1].driver.windowInfo(String(handle)).catch(async (error) => {
    const windows = await Promise.all(drivers.map(async ({ name, driver }) => ({
      name, target: (await driver.listWindows()).find((entry) => entry.title === title),
      activeIsTarget: await driver.windowInfo('active').then((entry) => entry.title === title, () => false),
    })));
    throw new Error(`Fixture HWND ${handle} unavailable: ${JSON.stringify(windows)}`, { cause: error });
  });
  assert.equal(target.title, title);
  if (!target.active) await drivers[1].driver.windowInfo(target.id, true);
  await sleep(250);
  const active = await drivers[1].driver.windowInfo('active');
  assert.equal(active.title, title, 'The fixture must be the foreground window before injecting input.');
  assert((await drivers[1].driver.listWindows()).some((item) => item.title === title && item.active));
  const perDriver = await Promise.all(drivers.map(async (item) => {
    const window = await item.driver.windowInfo('active');
    assert.equal(window.title, title);
    return { ...item, window };
  }));
  // Alternate which driver goes first to reduce bias from OS scheduling and desktop state.
  for (let index = 0; index < samples; index++) {
    for (const item of index % 2 ? [...perDriver].reverse() : perDriver) {
      const { name, driver, window } = item;
      assert.equal((await driver.windowInfo('active')).title, title);
      const frame = await timed(() => driver.capture(capture));
      item.capture.push(frame.elapsed);
      item.bytes.push(frame.value.jpeg.length);
      assert.equal((await driver.windowInfo('active')).title, title);
      const start = performance.now();
      await event((line) => line === 'click', () =>
        driver.execute({ type: 'click', ...point(clickX, clickY, window.bounds) }, { screen: window.bounds }),
      4000, `click ${index + 1} from ${name}`);
      item.click.push(frame.elapsed + performance.now() - start);
      if (index >= Math.min(samples, 20)) continue;
      const region = await timed(() => driver.capture({ ...capture, region: window.bounds }));
      item.region.push(region.elapsed);
      if (index === 0) {
        const { data, info } = await sharp(region.value.jpeg).raw().toBuffer({ resolveWithObject: true });
        const offset = (55 * info.width + 45) * info.channels;
        const color = [...data.subarray(offset, offset + 3)];
        console.log(JSON.stringify({ backend: name, windowBackgroundRgb: color }));
        const blue = [28, 85, 157];
        const expected = name === 'Rust' ? [blue] : [blue, [...blue].reverse()];
        assert(expected.some((rgb) => color.every((channel, i) => Math.abs(channel - rgb[i]) < 22)),
          `${name} capture did not match the fixture's background`);
      }
      const inspect = await timed(() => driver.listElements(window));
      assert(inspect.value.some((entry) => entry.name === 'Benchmark click target'), `${name} omitted the click target`);
      item.inspect.push(inspect.elapsed);
      assert.equal((await driver.windowInfo('active')).title, title);
      await driver.execute({ type: 'click', ...point(textX, textY, window.bounds) }, { screen: window.bounds });
      await driver.execute({ type: 'hotkey', keys: ['CTRL', 'A'] }, { screen: window.bounds });
      const expected = `Тест 日本語 😀 — ${name} ${index}`;
      const echoed = `text=${Buffer.from(expected).toString('base64')}`;
      try {
        const typed = await timed(() => event((line) => line === echoed,
          () => driver.execute({ type: 'type', text: expected }, { screen: window.bounds }), 700));
        item.text.push(typed.elapsed);
      } catch {
        item.textFailures++;
      }
    }
  }

  const { driver, window } = perDriver[1];
  assert.equal((await driver.windowInfo('active')).title, title);
  await driver.execute({ type: 'click', ...point(textX, textY, window.bounds) }, { screen: window.bounds });
  await driver.execute({ type: 'hotkey', keys: ['CTRL', 'A'] }, { screen: window.bounds });
  const multiline = 'Первая строка\n\tsecond 😀';
  await event((line) => line.startsWith('text=') && lastText.replaceAll('\r\n', '\n') === multiline,
    () => driver.execute({ type: 'type', text: multiline }, { screen: window.bounds }),
  4000, 'multiline input');
  const cancellation = new AbortController();
  const start = point(dragX, dragY, window.bounds);
  const end = point(dragX + 300, dragY, window.bounds);
  assert.equal(await event((line) => {
    if (line === 'down') cancellation.abort(new Error('benchmark cancellation'));
    return line === 'up';
  }, () => assert.rejects(driver.execute({ type: 'drag', ...start, toX: end.x, toY: end.y },
    { signal: cancellation.signal, screen: window.bounds }), /benchmark cancellation/), 4000, 'mouse-up after cancellation'), 'up');

  const childPid = Number(execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='codeskal-computer-use.exe'").ProcessId`],
  { encoding: 'utf8', windowsHide: true }).trim());
  assert(childPid > 0);
  const interrupted = assert.rejects(computerRequest({ op: 'execute', speed: 'fast', action: { type: 'wait', amount: 10_000 } }),
    /завершилась|соединение/);
  await sleep(100);
  process.kill(childPid);
  await interrupted;
  const recovered = await timed(() => driver.capture(capture));
  assert.equal((await sharp(recovered.value.jpeg).metadata()).format, 'jpeg');
  await assert.rejects(computerRequest({ op: 'unsupported' }));
  assert.equal((await driver.windowInfo('active')).title, title);
  for (const item of perDriver) {
    console.log(JSON.stringify({ backend: item.name, samples, windowSamples: item.inspect.length,
      fullFrameMs: statistics(item.capture), frameToClickMs: statistics(item.click),
      windowFrameMs: statistics(item.region), inspectMs: statistics(item.inspect),
      unicodeMs: item.text.length ? statistics(item.text) : null, unicodeErrors: item.textFailures,
      jpegBytes: statistics(item.bytes) }));
  }
  console.log(JSON.stringify({ dragReleasedAfterCancellation: true, workerRecoveredMs: Number(recovered.elapsed.toFixed(2)),
    badRequestDidNotStopWorker: true, multilineExact: true }));
  assert.equal(perDriver[1].textFailures, 0, 'Rust must deliver exact Unicode in the fixture.');
} finally {
  app.kill();
  lines.close();
  rmSync(temp, { recursive: true, force: true });
}
