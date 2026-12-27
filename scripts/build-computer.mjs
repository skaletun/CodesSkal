import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const manifest = fileURLToPath(new URL('../native/computer-use/Cargo.toml', import.meta.url));
  const target = fileURLToPath(new URL('../native/computer-use/target', import.meta.url));
  const dist = new URL('../dist/native/', import.meta.url);
  const triple = 'x86_64-pc-windows-msvc';
  execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', manifest, '--target-dir', target, '--target', triple],
    { cwd: root, stdio: 'inherit', windowsHide: true });
  mkdirSync(dist, { recursive: true });
  copyFileSync(new URL(`../native/computer-use/target/${triple}/release/codeskal-computer-use.exe`, import.meta.url),
    new URL('codeskal-computer-use.exe', dist));
}
