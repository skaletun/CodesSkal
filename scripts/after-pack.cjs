// electron-builder afterPack hook: keep only the ONNX Runtime binaries and Transformers.js files
// needed by the Node backend on the target platform. Without this, node_modules carries Windows,
// macOS and Linux binaries (plus browser WASM builds) into every installer.
const fs = require('node:fs');
const path = require('node:path');
const { Arch } = require('builder-util');

function rm(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
}

exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName; // win32 | darwin | linux
  const arch = Arch[context.arch] || process.arch;
  const productFilename = context.packager.appInfo.productFilename;
  const resources = platform === 'darwin'
    ? path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  if (platform === 'win32' && !fs.existsSync(path.join(resources, 'app', 'dist', 'native', 'codeskal-computer-use.exe'))) {
    throw new Error('В сборке отсутствует служба ComputerUse. Выполните npm run build:computer.');
  }
  if (platform === 'win32' && !fs.existsSync(path.join(resources, 'app', 'dist', 'native', 'codeskal-run-command.exe'))) {
    throw new Error('В сборке отсутствует служба запуска команд. Выполните npm run build:run-command.');
  }
  if (platform === 'win32' && !fs.existsSync(path.join(resources, 'app', 'dist', 'native', 'codeskal-file-update.exe'))) {
    throw new Error('В сборке отсутствует помощник файлового обновления. Выполните npm run build:file-update.');
  }
  const nodeModules = path.join(resources, 'app', 'node_modules');
  if (!fs.existsSync(nodeModules)) return;

  // ONNX Runtime Node ships native libraries for six platform/arch pairs in one package.
  const ortBin = path.join(nodeModules, 'onnxruntime-node', 'bin', 'napi-v3');
  if (fs.existsSync(ortBin)) {
    for (const platformDir of fs.readdirSync(ortBin)) {
      const platformPath = path.join(ortBin, platformDir);
      if (!fs.statSync(platformPath).isDirectory()) { rm(platformPath); continue; }
      if (platformDir !== platform) { rm(platformPath); continue; }
      for (const archDir of fs.readdirSync(platformPath)) {
        if (archDir !== arch) rm(path.join(platformPath, archDir));
      }
      // The Linux package bundles a 327 MB CUDA provider + TensorRT provider. CodesSkal runs Whisper
      // on CPU by default, so optional GPU providers only bloat the AppImage/deb.
      const targetArchDir = path.join(platformPath, arch);
      if (fs.existsSync(targetArchDir)) {
        for (const file of fs.readdirSync(targetArchDir)) {
          if (/^libonnxruntime_providers_(cuda|tensorrt|rocm|coreml|qnn|openvino|directml|migraphx|nnapi|xnnpack).*\.(so|dylib)(\.\d+)*$/i.test(file)) rm(path.join(targetArchDir, file));
        }
      }
    }
  }

  // Transformers.js loads `onnxruntime-node` in Node/Electron; the browser bundle and its 20 MB WASM
  // (onnxruntime-web is a separate dependency) are never imported by the backend.
  rm(path.join(nodeModules, 'onnxruntime-web'));
  const hfDist = path.join(nodeModules, '@huggingface', 'transformers', 'dist');
  if (fs.existsSync(hfDist)) {
    for (const file of fs.readdirSync(hfDist)) {
      if (!/^transformers\.node(\.min)?\.(mjs|cjs)$/.test(file)) rm(path.join(hfDist, file));
    }
  }
};
