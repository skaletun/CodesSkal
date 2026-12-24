#!/usr/bin/env bash
# Headless smoke test of the packaged Linux app in WSL: launches the real binary under Xvfb and queries its backend.
set -euo pipefail
export PATH="$HOME/tools/node-v24.14.1-linux-x64/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
cd /root/codeskal-linux-build/release/linux-unpacked
export CODESKAL_HOME=/tmp/codeskal-linux-home
rm -rf "$CODESKAL_HOME"
mkdir -p "$CODESKAL_HOME"
nohup xvfb-run -a -s "-screen 0 1440x920x24" ./codeskal --no-sandbox --disable-gpu --remote-debugging-port=9333 > /tmp/codeskal-linux-app.log 2>&1 &
APP_PID=$!
sleep 8
node -e '
fetch("http://127.0.0.1:9333/json/list").then(r => r.json()).then(async list => {
  console.log("targets", list.length, list.map(x => x.url).slice(0, 4));
  const page = list.find(x => x.type === "page" && /^http:\/\/127\.0\.0\.1:\d+\//.test(x.url));
  if (!page) throw new Error("no CodesSkal page target");
  const port = new URL(page.url).port;
  const health = await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.json());
  console.log("health", JSON.stringify(health));
  const doctor = await fetch(`http://127.0.0.1:${port}/api/doctor?cwd=${encodeURIComponent("/tmp")}`).then(r => r.json());
  console.log("doctor", JSON.stringify({ platform: doctor.platform, node: doctor.node, computerOk: doctor.computer?.ok, computerError: doctor.computer?.error, stt: doctor.stt }));
}).catch(e => { console.error(e); process.exit(1); })'
STATUS=$?
echo '--- app log (tail) ---'
tail -12 /tmp/codeskal-linux-app.log || true
pkill -f 'release/linux-unpacked/codeskal' 2>/dev/null || true
pkill -f 'Xvfb' 2>/dev/null || true
exit "$STATUS"
