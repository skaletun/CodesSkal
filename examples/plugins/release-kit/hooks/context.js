// Release Kit hook: runs on every user prompt. It receives the event as JSON on stdin
// and returns extra context on stdout. Keep it fast and deterministic.
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  let event = {};
  try { event = JSON.parse(input); } catch { /* ignore */ }
  const prompt = String(event.prompt || '');
  if (/релиз|release|changelog|верси|version/i.test(prompt)) {
    process.stdout.write('Release Kit: пользователь работает с релизом. Загрузи навык changelog через load_skill и опирайся только на реальные git-изменения. Перед выводом перечисли, что проверено.');
  }
});
