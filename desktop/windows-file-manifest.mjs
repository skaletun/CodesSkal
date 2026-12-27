export const windowsFileManifest = 'win-x64-files.json';
export const windowsFileArchive = 'win-x64-files.pack';
export const windowsUpdateDirectory = '.codeskal-file-update';
export const windowsManifestLimit = 8 * 1024 * 1024;

export function isWindowsUpdatePath(relative) {
  if (typeof relative !== 'string' || relative.length > 1024) return false;
  const parts = relative.split('/');
  const first = parts[0].toLowerCase();
  if (first === windowsUpdateDirectory || first === 'uninstall codesskal.exe') return false;
  return parts.every(part => part.length > 0 && part.length <= 255 && !/[<>:"\\|?*\x00-\x1F]/.test(part) &&
    !/[ .]$/.test(part) && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part));
}

export function validateWindowsFileManifest(manifest, version) {
  if (manifest?.format !== 1 || manifest.version !== version || !Array.isArray(manifest.files) ||
      !manifest.files.length || manifest.files.length > 30_000) throw new Error('Invalid Windows file manifest');
  const files = new Map();
  let offset = 0;
  for (const file of manifest.files) {
    if (!isWindowsUpdatePath(file?.path) || !/^[a-f0-9]{64}$/.test(file.sha256 ?? '') ||
        !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 768 * 1024 * 1024 ||
        !Number.isSafeInteger(file.length) || file.length <= 0 || file.length > 768 * 1024 * 1024 ||
        file.offset !== offset || files.has(file.path.toLowerCase())) throw new Error('Invalid Windows file entry');
    offset += file.length;
    if (offset > 2 * 1024 ** 3) throw new Error('Windows file archive exceeds its size limit');
    files.set(file.path.toLowerCase(), file);
  }
  for (const key of files.keys()) {
    let parent = key;
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'));
      if (files.has(parent)) throw new Error('Conflicting Windows file paths');
    }
  }
  if (!files.has('codesskal.exe') || !files.has('resources/app/package.json') || !files.has('resources/app/desktop/main.mjs')) {
    throw new Error('Windows file manifest is missing app entries');
  }
  return files;
}
