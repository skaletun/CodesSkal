import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { isWindowsUpdatePath, validateWindowsFileManifest, windowsFileArchive, windowsFileManifest, windowsManifestLimit } from '../desktop/windows-file-manifest.mjs';

const compress = promisify(gzip);
const input = path.resolve(process.argv[2] ?? 'release/win-unpacked');
const output = path.resolve(process.argv[3] ?? path.dirname(input));
if (output === input || output.startsWith(input + path.sep)) throw new Error('Update output must be outside the packaged app');
const { version } = JSON.parse(await fs.readFile(path.join(input, 'resources/app/package.json'), 'utf8'));
const temporary = path.join(output, randomUUID() + '.files.tmp');
const files = [];
let offset = 0;
await fs.mkdir(output, { recursive: true });
const archive = await fs.open(temporary, 'wx');

async function addDirectory(directory, prefix = '') {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))) {
    const relative = prefix + entry.name;
    const source = path.join(directory, entry.name);
    if (!isWindowsUpdatePath(relative)) throw new Error(`Unsupported file path: ${relative}`);
    if (entry.isDirectory()) {
      await addDirectory(source, relative + '/');
    } else if (entry.isFile()) {
      const data = await fs.readFile(source);
      const encoded = await compress(data, { level: 3 });
      await archive.writeFile(encoded);
      files.push({ path: relative, offset, length: encoded.length, size: data.length,
        sha256: createHash('sha256').update(data).digest('hex') });
      offset += encoded.length;
    } else {
      throw new Error(`Unsupported file type: ${relative}`);
    }
  }
}

try {
  await addDirectory(input);
  const manifest = { format: 1, version, files };
  validateWindowsFileManifest(manifest, version);
  const encoded = JSON.stringify(manifest) + '\n';
  if (Buffer.byteLength(encoded) > windowsManifestLimit) throw new Error('Windows file manifest exceeds its size limit');
  await archive.close();
  await fs.rename(temporary, path.join(output, windowsFileArchive));
  await fs.writeFile(path.join(output, windowsFileManifest), encoded);
  console.log(`Prepared Windows file update for ${version} (${files.length} files, ${offset} bytes)`);
} finally {
  await archive.close().catch(() => undefined);
  await fs.rm(temporary, { force: true });
}
