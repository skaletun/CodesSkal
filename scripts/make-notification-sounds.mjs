// Synthesises the soft CodesSkal notification chimes (no external samples or licences).
// Run: node scripts/make-notification-sounds.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'public', 'sounds');
fs.mkdirSync(outDir, { recursive: true });
const RATE = 44100;

function render(notes, duration, { gain = 0.55, wave = 'bell' } = {}) {
  const total = Math.floor(RATE * duration);
  const samples = new Float32Array(total);
  for (const note of notes) {
    const { freq, at, a = 1, len = 0.75 } = note;
    const start = Math.floor(at * RATE);
    for (let i = 0; i < Math.floor(len * RATE) && start + i < total; i++) {
      const t = i / RATE;
      const attack = Math.min(1, t / 0.012);
      const env = attack * Math.exp(-t * (3.9 / len));
      const phase = 2 * Math.PI * freq * t;
      let value;
      if (wave === 'wood') value = Math.sin(phase) * 0.7 + Math.sin(phase * 2.01) * 0.16;
      else value = Math.sin(phase) * 0.72 + Math.sin(phase * 2) * 0.2 + Math.sin(phase * 3.01) * 0.08 + Math.sin(phase * 4.02) * 0.025;
      samples[start + i] += value * env * a;
    }
  }
  // Short fade-out so the tail never clicks.
  const fade = Math.floor(RATE * 0.04);
  for (let i = 0; i < fade; i++) samples[total - 1 - i] *= i / fade;
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  const scale = peak > 0 ? gain / peak : 1;
  const data = Buffer.alloc(total * 2);
  for (let i = 0; i < total; i++) data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * scale * 32767))), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24); header.writeUInt32LE(RATE * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const sounds = {
  // Agent finished: warm rising C-major chime (C5 → E5 → G5), gentle and short.
  'notify-done.wav': render([
    { freq: 523.25, at: 0, a: 0.86, len: 0.72 },
    { freq: 659.25, at: 0.115, a: 0.82, len: 0.72 },
    { freq: 783.99, at: 0.235, a: 0.95, len: 0.85 },
  ], 1.2),
  // Needs your approval: soft two-note question (G5 → B5) with a quieter second voice.
  'notify-approval.wav': render([
    { freq: 783.99, at: 0, a: 0.82, len: 0.5 },
    { freq: 987.77, at: 0.16, a: 0.95, len: 0.7 },
    { freq: 1318.51, at: 0.16, a: 0.25, len: 0.6 },
  ], 1.05),
  // Error: soft descending minor third (E4 → C4), wooden and calm rather than alarming.
  'notify-error.wav': render([
    { freq: 329.63, at: 0, a: 0.9, len: 0.5 },
    { freq: 261.63, at: 0.165, a: 0.95, len: 0.75 },
  ], 1.1, { wave: 'wood', gain: 0.5 }),
  // Goal / milestone: bright G5 → C6 answer chime.
  'notify-goal.wav': render([
    { freq: 783.99, at: 0, a: 0.76, len: 0.52 },
    { freq: 1046.5, at: 0.13, a: 0.8, len: 0.66 },
    { freq: 1318.51, at: 0.25, a: 0.6, len: 0.8 },
  ], 1.25),
};
for (const [name, buffer] of Object.entries(sounds)) {
  fs.writeFileSync(path.join(outDir, name), buffer);
  console.log(`${name}: ${buffer.length} bytes`);
}
