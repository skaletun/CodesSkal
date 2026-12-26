import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { DesktopElement } from './computer.js';

// Keep UI Automation out of the server process. A stalled application can block
// a UIA query, so the helper can be terminated without interrupting the agent.
const script = `
$ErrorActionPreference = 'Stop'
$encoding = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $encoding
[Console]::OutputEncoding = $encoding
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$cache = New-Object System.Windows.Automation.CacheRequest
$element = [System.Windows.Automation.AutomationElement]
$properties = @($element::NameProperty, $element::BoundingRectangleProperty,
  $element::ControlTypeProperty, $element::HasKeyboardFocusProperty)
foreach ($property in $properties) { $cache.Add($property) }
$visible = New-Object System.Windows.Automation.PropertyCondition($element::IsOffscreenProperty, $false)
$enabled = New-Object System.Windows.Automation.PropertyCondition($element::IsEnabledProperty, $true)
$unnamed = New-Object System.Windows.Automation.PropertyCondition($element::NameProperty, '')
$named = New-Object System.Windows.Automation.NotCondition($unnamed)
$conditions = New-Object System.Windows.Automation.AndCondition($visible, $enabled, $named)

while ($line = [Console]::ReadLine()) {
  $request = ConvertFrom-Json -InputObject $line
  $result = @{ id = $request.id; elements = @() }
  try {
    $root = $element::FromHandle([IntPtr][long]$request.handle)
    if ($null -eq $root) { throw 'Window not available' }
    $scope = $cache.Activate()
    try { $items = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $conditions) }
    finally { $scope.Dispose() }
    $result.elements = @(for ($i = 0; $i -lt [Math]::Min(120, $items.Count); $i++) {
      try {
        $item = $items[$i].Cached
        $rect = $item.BoundingRectangle
        if ($rect.IsEmpty -or $rect.Width -lt 1 -or $rect.Height -lt 1) { continue }
        $name = $item.Name.Trim()
        if (!$name) { continue }
        @{
          name = $name.Substring(0, [Math]::Min(140, $name.Length))
          role = $item.ControlType.ProgrammaticName.Replace('ControlType.', '')
          focused = $item.HasKeyboardFocus
          bounds = @{ left = [int]$rect.X; top = [int]$rect.Y; width = [int]$rect.Width; height = [int]$rect.Height }
        }
      } catch { continue }
    })
  } catch {
    $result.error = $_.Exception.Message
  }
  [Console]::WriteLine((ConvertTo-Json -InputObject $result -Depth 5 -Compress))
}
`;

let worker: ChildProcessWithoutNullStreams | undefined;
let nextId = 0;
let idleTimer: NodeJS.Timeout | undefined;
const pending = new Map<number, (error?: Error, elements?: DesktopElement[]) => void>();

function stop(child: ChildProcessWithoutNullStreams, error: Error): void {
  if (worker !== child) return;
  clearTimeout(idleTimer);
  worker = undefined;
  child.kill();
  for (const complete of pending.values()) complete(error);
}

function start(): ChildProcessWithoutNullStreams {
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Mta',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
  worker = child;
  child.stderr.resume();
  child.once('error', (error) => stop(child, error));
  child.once('exit', () => stop(child, new Error('Служба Windows UI Automation завершилась.')));
  child.stdin.on('error', (error) => stop(child, error));
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (worker !== child) return;
    try {
      const result = JSON.parse(line) as { id: number; error?: string; elements: DesktopElement[] };
      pending.get(result.id)?.(result.error ? new Error(result.error) : undefined, result.elements);
    } catch {
      stop(child, new Error('Windows UI Automation вернула некорректный ответ.'));
    }
  });
  return child;
}

export async function inspectWindowsElements(handle: string): Promise<DesktopElement[]> {
  clearTimeout(idleTimer);
  const child = worker ?? start();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => stop(child, new Error('Окно не ответило на запрос Windows UI Automation.')), 2500);
    pending.set(id, (error, elements) => {
      clearTimeout(timer);
      pending.delete(id);
      if (!pending.size && worker === child) {
        idleTimer = setTimeout(() => stop(child, new Error('Windows UI Automation закрыта по таймауту простоя.')), 12_000);
      }
      if (error) reject(error);
      else resolve(elements ?? []);
    });
    child.stdin.write(JSON.stringify({ id, handle }) + '\n');
  });
}
