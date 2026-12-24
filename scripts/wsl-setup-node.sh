#!/usr/bin/env bash
# Helper used on Windows dev machines to provision Node 24 inside WSL for real Linux builds.
set -euo pipefail
mkdir -p "$HOME/tools"
cd "$HOME/tools"
if [ ! -x "$HOME/tools/node-v24.14.1-linux-x64/bin/node" ]; then
  curl -fsSL https://nodejs.org/dist/v24.14.1/node-v24.14.1-linux-x64.tar.xz -o node.tar.xz
  tar -xf node.tar.xz
  rm node.tar.xz
fi
export PATH="$HOME/tools/node-v24.14.1-linux-x64/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
node -v
npm -v
uname -m
