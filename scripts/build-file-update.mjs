import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  const crate = new URL('../native/file-update/', import.meta.url);
  const target = new URL('target/', crate);
  const dist = new URL('../dist/native/', import.meta.url);
  const triple = 'x86_64-pc-windows-msvc';
  execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', fileURLToPath(new URL('Cargo.toml', crate)),
    '--target-dir', fileURLToPath(target), '--target', triple], { stdio: 'inherit', windowsHide: true });
  mkdirSync(dist, { recursive: true });
  copyFileSync(new URL(`${triple}/release/codeskal-file-update.exe`, target), new URL('codeskal-file-update.exe', dist));
}
