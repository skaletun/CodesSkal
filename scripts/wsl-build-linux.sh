#!/usr/bin/env bash
# Build real Linux AppImage + .deb artifacts on a Windows machine using WSL (Ubuntu) as the Linux host.
# The repository is copied to the Linux filesystem first so Windows node_modules never leak into the build.
set -euo pipefail
export PATH="$HOME/tools/node-v24.14.1-linux-x64/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK_DIR="${CODESKAL_LINUX_WORK:-$HOME/codeskal-linux-build}"
REUSE="${CODESKAL_LINUX_REUSE:-0}"
if [ "$REUSE" != "1" ]; then
  rm -rf "$WORK_DIR"
fi
mkdir -p "$WORK_DIR"
cd "$ROOT_DIR"
tar --exclude=./node_modules --exclude=./dist --exclude=./release --exclude=./.git --exclude='./*.log' --exclude=./_extract --exclude=./docs/screenshots -cf - . | tar -xf - -C "$WORK_DIR"
cd "$WORK_DIR"
echo "== Linux build in $(pwd) =="
node -v
if [ "$REUSE" != "1" ] || [ ! -d node_modules ]; then
  npm ci --no-audit --no-fund
fi
npm run build
npx electron-builder --linux AppImage deb --x64 --publish never
mkdir -p "$ROOT_DIR/release/linux"
cp -v release/CodesSkal-*.AppImage release/CodesSkal-*.deb "$ROOT_DIR/release/linux/"
ls -lh "$ROOT_DIR/release/linux"
