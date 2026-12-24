import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, AudioAnalysis, MediaProbe, ProviderProfile, SttConfig } from '../types.js';
import { mimeForExtension } from '../util.js';
import { getHomeDir } from '../config.js';

export interface MediaBinaries {
  ffmpeg: string;
  ffprobe: string;
}

export function getMediaBinaries(config: AppConfig): MediaBinaries {
  return {
    ffmpeg: config.media.ffmpegPath || process.env.CODESKAL_FFMPEG_PATH || 'ffmpeg',
    ffprobe: config.media.ffprobePath || process.env.CODESKAL_FFPROBE_PATH || 'ffprobe',
  };
}

interface SpawnOutput {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  error?: string;
}

export function runProcess(
  bin: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal; maxBytes?: number } = {},
): Promise<SpawnOutput> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const child = spawn(bin, args, { cwd: options.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = '';
    let done = false;
    let truncated = false;
    const finish = (code: number | null, error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout: Buffer.concat(chunks), stderr, error });
    };
    const kill = () => {
      try {
        if (isWin && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else child.kill('SIGKILL');
      } catch {
        // ignore
      }
    };
    const onAbort = () => {
      kill();
      finish(null, 'Операция отменена.');
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      kill();
      finish(null, `Таймаут процесса ${path.basename(bin)}.`);
    }, options.timeoutMs ?? 120_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (options.maxBytes && bytes + chunk.length > options.maxBytes) {
        const remaining = options.maxBytes - bytes;
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        bytes = options.maxBytes;
        truncated = true;
        return;
      }
      chunks.push(chunk);
      bytes += chunk.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 300_000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => finish(-1, `Не удалось запустить ${bin}: ${error.message}`));
    child.on('close', (code) => finish(code));
    if (truncated) {
      // no-op; kept for readability of backpressure handling
    }
  });
}

export async function checkMediaTools(config: AppConfig): Promise<{ available: boolean; ffmpeg: string; ffprobe: string; version?: string; error?: string }> {
  const bins = getMediaBinaries(config);
  try {
    const res = await runProcess(bins.ffmpeg, ['-version'], { timeoutMs: 10_000 });
    const probe = await runProcess(bins.ffprobe, ['-version'], { timeoutMs: 10_000 });
    if (res.code !== 0 || probe.code !== 0) {
      return { available: false, ...bins, error: res.error || probe.error || res.stderr.split(/\r?\n/)[0] || 'ffmpeg/ffprobe не отвечают.' };
    }
    return { available: true, ...bins, version: res.stdout.toString('utf8').split(/\r?\n/)[0] };
  } catch (error) {
    return { available: false, ...bins, error: (error as Error).message };
  }
}

export async function probeMedia(file: string, config: AppConfig, signal?: AbortSignal): Promise<MediaProbe> {
  if (!fs.existsSync(file)) throw new Error(`Файл не найден: ${file}`);
  const bins = getMediaBinaries(config);
  const res = await runProcess(
    bins.ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    { timeoutMs: 30_000, signal },
  );
  if (res.error) throw new Error(res.error);
  if (res.code !== 0) throw new Error(`ffprobe: ${res.stderr.trim().split(/\r?\n/).slice(-2).join(' ') || 'не удалось прочитать файл'}`);
  const data = JSON.parse(res.stdout.toString('utf8')) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };
  const streams = data.streams ?? [];
  const format = data.format ?? {};
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const formatName = String(format.format_name ?? '');
  const ext = path.extname(file).toLowerCase();
  const imageExt = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.svg', '.tiff', '.tif', '.ico'].includes(ext);
  const stillCodecs = ['png', 'mjpeg', 'webp', 'gif', 'bmp', 'avif', 'tiff'];
  const durationSec = Number(format.duration) || Number(video?.duration) || Number(audio?.duration) || undefined;
  let kind: MediaProbe['kind'];
  if (imageExt || (video && !audio && stillCodecs.includes(String(video.codec_name)) && (durationSec === undefined || durationSec < 0.2))) kind = 'image';
  else if (video) kind = 'video';
  else if (audio) kind = 'audio';
  else kind = 'unknown';

  let fps: number | undefined;
  if (video && typeof video.avg_frame_rate === 'string') {
    const [a, b] = video.avg_frame_rate.split('/').map(Number);
    if (b) fps = Number((a / b).toFixed(3));
  }
  const rawTags = { ...(format.tags as Record<string, unknown> | undefined), ...(audio?.tags as Record<string, unknown> | undefined), ...(video?.tags as Record<string, unknown> | undefined) };
  const tags: Record<string, string> = {};
  for (const key of ['title', 'artist', 'album', 'album_artist', 'genre', 'date', 'comment', 'encoder', 'composer']) {
    const value = rawTags[key] ?? rawTags[key.toUpperCase()] ?? rawTags[key[0].toUpperCase() + key.slice(1)];
    if (typeof value === 'string' && value.trim()) tags[key] = value.trim();
  }
  return {
    kind,
    format: formatName.split(',')[0] || ext.replace('.', '') || 'unknown',
    durationSec: durationSec !== undefined ? Number(durationSec.toFixed(3)) : undefined,
    width: typeof video?.width === 'number' ? video.width : undefined,
    height: typeof video?.height === 'number' ? video.height : undefined,
    fps,
    videoCodec: video ? String(video.codec_name ?? '') : undefined,
    audioCodec: audio ? String(audio.codec_name ?? '') : undefined,
    sampleRate: audio ? Number(audio.sample_rate) || undefined : undefined,
    channels: audio ? Number(audio.channels) || undefined : undefined,
    bitrate: Number(format.bit_rate) || undefined,
    sizeBytes: Number(format.size) || fs.statSync(file).size,
    tags: Object.keys(tags).length ? tags : undefined,
  };
}

// ---------------------------------------------------------------------------
// DSP helpers (pure TypeScript, no native modules)
// ---------------------------------------------------------------------------

const SAMPLE_RATE = 22_050;
const FFT_SIZE = 1024;
const HOP = 512;
const MAX_ANALYSIS_SEC = 420;

export function fftMagnitudes(samples: Float32Array, offset: number, size: number, re: Float64Array, im: Float64Array, window: Float64Array): Float64Array {
  for (let i = 0; i < size; i++) {
    re[i] = (samples[offset + i] ?? 0) * window[i];
    im[i] = 0;
  }
  // Bit-reversal permutation.
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= size; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let i = 0; i < size; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < len / 2; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + len / 2] * curRe - im[i + j + len / 2] * curIm;
        const vIm = re[i + j + len / 2] * curIm + im[i + j + len / 2] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + len / 2] = uRe - vRe;
        im[i + j + len / 2] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
  const mags = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    mags[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
  }
  return mags;
}

const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  const meanA = a.reduce((s, v) => s + v, 0) / n;
  const meanB = b.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  return denA && denB ? num / Math.sqrt(denA * denB) : 0;
}

function db(value: number): number {
  return value > 0 ? 20 * Math.log10(value) : -120;
}

export function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

export async function parseLoudness(file: string, config: AppConfig): Promise<{ lufs?: number; lra?: number; truePeak?: number }> {
  const bins = getMediaBinaries(config);
  const res = await runProcess(bins.ffmpeg, ['-hide_banner', '-nostats', '-i', file, '-filter_complex', 'ebur128=peak=true', '-f', 'null', '-'], { timeoutMs: 180_000 });
  const text = res.stderr;
  const lufs = /Integrated loudness:\s*\n\s*I:\s*(-?[\d.]+|-inf)\s*LUFS/i.exec(text);
  const lra = /Loudness range:\s*\n\s*LRA:\s*([\d.]+|-inf)\s*LU/i.exec(text);
  const peak = /True peak:\s*\n\s*Peak:\s*(-?[\d.]+|-inf)\s*dBFS/i.exec(text);
  const toNum = (m: RegExpExecArray | null): number | undefined => {
    if (!m) return undefined;
    return m[1].toLowerCase() === '-inf' ? -Infinity : Number(m[1]);
  };
  return { lufs: toNum(lufs), lra: toNum(lra), truePeak: toNum(peak) };
}

export async function analyzeAudio(
  file: string,
  config: AppConfig,
  options: { signal?: AbortSignal; transcript?: string; transcriptSource?: string } = {},
): Promise<AudioAnalysis> {
  const probe = await probeMedia(file, config, options.signal);
  if (!probe.audioCodec && probe.kind !== 'audio') throw new Error('В файле нет аудиодорожки.');
  const bins = getMediaBinaries(config);
  const duration = probe.durationSec ?? 0;
  const [pcmRes, loud] = await Promise.all([
    runProcess(
      bins.ffmpeg,
      ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-t', String(MAX_ANALYSIS_SEC), '-f', 'f32le', 'pipe:1'],
      { timeoutMs: 180_000, signal: options.signal, maxBytes: SAMPLE_RATE * 4 * (MAX_ANALYSIS_SEC + 2) },
    ),
    parseLoudness(file, config).catch(() => ({} as { lufs?: number; lra?: number; truePeak?: number })),
  ]);
  if (pcmRes.error) throw new Error(pcmRes.error);
  if (pcmRes.code !== 0) throw new Error(`ffmpeg: ${pcmRes.stderr.trim().split(/\r?\n/).slice(-1)[0] || 'не удалось декодировать аудио'}`);
  const buffer = pcmRes.stdout;
  const sampleCount = Math.floor(buffer.length / 4);
  if (sampleCount < SAMPLE_RATE * 0.1) throw new Error('Аудио слишком короткое для анализа (менее 0.1 с).');
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) samples[i] = buffer.readFloatLE(i * 4);
  const analyzedSec = sampleCount / SAMPLE_RATE;
  const truncatedAudio = duration > analyzedSec + 0.5;

  // Basic levels, waveform and short-window RMS for silence / timeline.
  let sumSquares = 0;
  let peak = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = samples[i];
    sumSquares += s * s;
    const a = Math.abs(s);
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sumSquares / sampleCount);
  const windowSamples = Math.round(SAMPLE_RATE * 0.05);
  const frameRms: number[] = [];
  for (let start = 0; start + windowSamples <= sampleCount; start += windowSamples) {
    let sum = 0;
    for (let i = start; i < start + windowSamples; i++) sum += samples[i] * samples[i];
    frameRms.push(Math.sqrt(sum / windowSamples));
  }
  const silences: Array<{ startSec: number; endSec: number }> = [];
  const silenceThreshLinear = Math.pow(10, -45 / 20);
  let silenceStart = -1;
  for (let i = 0; i <= frameRms.length; i++) {
    const quiet = i < frameRms.length && frameRms[i] < silenceThreshLinear;
    if (quiet && silenceStart < 0) silenceStart = i;
    if (!quiet && silenceStart >= 0) {
      const startSec = silenceStart * 0.05;
      const endSec = i * 0.05;
      if (endSec - startSec >= 0.35 && silences.length < 16) silences.push({ startSec: Number(startSec.toFixed(2)), endSec: Number(endSec.toFixed(2)) });
      silenceStart = -1;
    }
  }
  const waveform: number[] = [];
  const WAVE_BUCKETS = 96;
  const bucketSize = Math.max(1, Math.floor(sampleCount / WAVE_BUCKETS));
  for (let b = 0; b < WAVE_BUCKETS; b++) {
    const start = b * bucketSize;
    const end = Math.min(sampleCount, start + bucketSize);
    let max = 0;
    for (let i = start; i < end; i += Math.max(1, Math.floor((end - start) / 400))) {
      const a = Math.abs(samples[i]);
      if (a > max) max = a;
    }
    waveform.push(Number(Math.min(1, max).toFixed(3)));
  }

  // STFT analysis.
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const window = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));
  const binHz = SAMPLE_RATE / FFT_SIZE;
  const chroma = new Array<number>(12).fill(0);
  const bandEdges: Array<[number, number]> = [[20, 80], [80, 250], [250, 2000], [2000, 4000], [4000, 11_025]];
  const bandEnergy = [0, 0, 0, 0, 0];
  let totalMag = 0;
  let totalPower = 0;
  let totalLogPower = 0;
  let weightedFreqSum = 0;
  let magFrames = 0;
  let centroidAcc = 0;
  let rolloffAcc = 0;
  let flatnessAcc = 0;
  const flux: number[] = [];
  let prevMags: Float64Array | null = null;
  const rmsGate = Math.max(rms * 0.12, 0.0005);
  for (let offset = 0; offset + FFT_SIZE <= sampleCount; offset += HOP) {
    // Skip low-energy frames for spectral averages, but keep flux computed for rhythm.
    const mags = fftMagnitudes(samples, offset, FFT_SIZE, re, im, window);
    // Energy flux on magnitude spectrum.
    let frameFlux = 0;
    if (prevMags) {
      for (let k = 1; k < mags.length; k++) {
        const diff = mags[k] - prevMags[k];
        if (diff > 0) frameFlux += diff;
      }
    } else {
      for (let k = 1; k < mags.length; k++) frameFlux += mags[k];
    }
    flux.push(frameFlux);
    prevMags = mags;
    // Frame RMS gate.
    let frameEnergy = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const s = samples[offset + i] ?? 0;
      frameEnergy += s * s;
    }
    const frameRmsVal = Math.sqrt(frameEnergy / FFT_SIZE);
    if (frameRmsVal < rmsGate) continue;
    magFrames++;
    let frameWeighted = 0;
    let frameMagSum = 0;
    let framePower = 0;
    let frameLog = 0;
    let frameNonZero = 0;
    for (let k = 1; k < mags.length; k++) {
      const f = k * binHz;
      if (f < 20 || f > 11_000) continue;
      const m = mags[k];
      const power = m * m;
      frameWeighted += f * m;
      frameMagSum += m;
      framePower += power;
      if (m > 1e-12) {
        frameLog += Math.log(power);
        frameNonZero++;
      }
      for (let b = 0; b < bandEdges.length; b++) {
        if (f >= bandEdges[b][0] && f < bandEdges[b][1]) bandEnergy[b] += power;
      }
      // Chroma: map frequency to MIDI note (A4 = 440 Hz), skip very low bins.
      if (f >= 55 && f <= 5000) {
        const midi = 69 + 12 * Math.log2(f / 440);
        const pc = ((Math.round(midi) % 12) + 12) % 12;
        chroma[pc] += power;
      }
    }
    if (frameMagSum > 0) {
      centroidAcc += frameWeighted / (frameMagSum * 1);
      // Rolloff 85%.
      let accum = 0;
      const threshold = frameMagSum * 0.85;
      for (let k = 1; k < mags.length; k++) {
        accum += mags[k];
        if (accum >= threshold) {
          rolloffAcc += k * binHz;
          break;
        }
      }
      if (framePower > 0 && frameNonZero > 1) {
        const arithmetic = framePower / frameNonZero;
        const geometric = Math.exp(frameLog / frameNonZero);
        flatnessAcc += geometric / arithmetic;
      }
    }
    totalMag += frameMagSum;
    totalPower += framePower;
    totalLogPower += frameLog;
    weightedFreqSum += frameWeighted;
  }
  const centroid = magFrames ? centroidAcc / magFrames : 0;
  const rolloff = magFrames ? rolloffAcc / magFrames : 0;
  const flatness = magFrames ? flatnessAcc / magFrames : 0;
  const brightness = centroid < 1000 ? 'dark' : centroid < 2800 ? 'balanced' : 'bright';
  const bandTotal = bandEnergy.reduce((s, v) => s + v, 0) || 1;
  const bands = {
    low: bandEnergy[0] / bandTotal,
    lowMid: bandEnergy[1] / bandTotal,
    mid: bandEnergy[2] / bandTotal,
    highMid: bandEnergy[3] / bandTotal,
    high: bandEnergy[4] / bandTotal,
  };

  // Tempo via autocorrelation of spectral flux (onset strength).
  let bpm: number | undefined;
  let bpmConfidence = 0;
  if (flux.length > 40) {
    const mean = flux.reduce((s, v) => s + v, 0) / flux.length;
    const centered = flux.map((v) => v - mean);
    let zeroEnergy = 0;
    for (const v of centered) zeroEnergy += v * v;
    if (zeroEnergy > 1e-9) {
      const hopSec = HOP / SAMPLE_RATE;
      let bestScore = 0;
      let bestBpm = 0;
      const scores: Array<{ bpm: number; score: number }> = [];
      for (let candidate = 55; candidate <= 190; candidate += 0.5) {
        const lag = 60 / candidate / hopSec;
        const whole = Math.floor(lag);
        const frac = lag - whole;
        let score = 0;
        for (let i = 0; i + whole + 1 < centered.length; i++) {
          const shifted = centered[i + whole] * (1 - frac) + centered[i + whole + 1] * frac;
          score += centered[i] * shifted;
        }
        score /= zeroEnergy;
        // Mild preference for musically common tempo range.
        const weight = candidate >= 75 && candidate <= 155 ? 1 : 0.9;
        scores.push({ bpm: candidate, score: score * weight });
        if (score * weight > bestScore) {
          bestScore = score * weight;
          bestBpm = candidate;
        }
      }
      if (bestBpm > 0 && bestScore > 0.07) {
        // Prefer half-tempo reading if the chosen one is very fast and an octave-lower candidate is competitive.
        const lower = scores.filter((s) => Math.abs(s.bpm - bestBpm / 2) <= 1).sort((a, b) => b.score - a.score)[0];
        if (lower && bestBpm > 150 && lower.score > bestScore * 0.82) bestBpm = lower.bpm;
        bpm = Number(bestBpm.toFixed(1));
        bpmConfidence = Number(Math.max(0, Math.min(1, bestScore * 1.6)).toFixed(2));
      }
    }
  }

  // Key estimation using Krumhansl-Schmuckler profiles.
  let key: string | undefined;
  let keyConfidence = 0;
  const chromaTotal = chroma.reduce((s, v) => s + v, 0);
  if (chromaTotal > 0 && magFrames > 8) {
    const normChroma = chroma.map((v) => v / chromaTotal);
    const candidates: Array<{ key: string; score: number }> = [];
    for (let tonic = 0; tonic < 12; tonic++) {
      for (const [mode, profile] of [['major', MAJOR_PROFILE], ['minor', MINOR_PROFILE]] as const) {
        const rotated = Array.from({ length: 12 }, (_, i) => profile[(i - tonic + 12) % 12]);
        candidates.push({ key: `${NOTE_NAMES[tonic]} ${mode}`, score: pearson(normChroma, rotated) });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    if (candidates[0] && candidates[0].score > 0.45) {
      key = candidates[0].key;
      keyConfidence = Number(Math.max(0, Math.min(1, candidates[0].score)).toFixed(2));
    }
  }

  // Energy timeline: up to 24 buckets.
  const energyBuckets = Math.min(24, Math.max(1, frameRms.length));
  const framesPerBucket = Math.max(1, Math.floor(frameRms.length / energyBuckets));
  const energyTimeline: Array<{ startSec: number; rmsDb: number }> = [];
  for (let b = 0; b < energyBuckets; b++) {
    const start = b * framesPerBucket;
    const end = Math.min(frameRms.length, start + framesPerBucket);
    if (start >= end) break;
    let sum = 0;
    for (let i = start; i < end; i++) sum += frameRms[i] * frameRms[i];
    energyTimeline.push({ startSec: Number((start * 0.05).toFixed(1)), rmsDb: Number(db(Math.sqrt(sum / (end - start))).toFixed(1)) });
  }

  const result: AudioAnalysis = {
    probe,
    durationSec: duration || analyzedSec,
    lufs: Number.isFinite(loud.lufs) ? Number(loud.lufs!.toFixed(1)) : undefined,
    loudnessRange: Number.isFinite(loud.lra) ? Number(loud.lra!.toFixed(1)) : undefined,
    truePeakDb: Number.isFinite(loud.truePeak) ? Number(loud.truePeak!.toFixed(1)) : undefined,
    peakDb: Number(db(peak).toFixed(1)),
    rmsDb: Number(db(rms).toFixed(1)),
    bpm,
    bpmConfidence,
    key,
    keyConfidence,
    spectralCentroidHz: Math.round(centroid),
    spectralRolloffHz: Math.round(rolloff),
    spectralFlatness: Number(flatness.toFixed(3)),
    brightness,
    bandEnergy: {
      low: Number(bands.low.toFixed(3)),
      lowMid: Number(bands.lowMid.toFixed(3)),
      mid: Number(bands.mid.toFixed(3)),
      highMid: Number(bands.highMid.toFixed(3)),
      high: Number(bands.high.toFixed(3)),
    },
    silences,
    energyTimeline,
    waveform,
    transcript: options.transcript,
    transcriptSource: options.transcriptSource,
    report: '',
  };
  result.report = buildAudioReport(result, truncatedAudio, analyzedSec);
  return result;
}

function pct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

function buildAudioReport(a: AudioAnalysis, truncatedAudio: boolean, analyzedSec: number): string {
  const p = a.probe;
  const lines: string[] = [];
  lines.push('🎧 АКУСТИЧЕСКИЙ АНАЛИЗ (реальные образцы сигнала)');
  lines.push(
    `Файл: ${p.format}${p.durationSec !== undefined ? ` · ${fmtTime(p.durationSec)}` : ''} · ${p.audioCodec ?? 'audio'}${p.sampleRate ? ` · ${p.sampleRate} Гц` : ''}${p.channels ? ` · ${p.channels} кан.` : ''}${p.bitrate ? ` · ${Math.round(p.bitrate / 1000)} кбит/с` : ''}`,
  );
  if (p.tags && Object.keys(p.tags).length) {
    lines.push(`Метаданные: ${Object.entries(p.tags).map(([k, v]) => `${k}="${v}"`).join('; ')}`);
  }
  lines.push('');
  lines.push('ГРОМКОСТЬ И ДИНАМИКА');
  if (a.lufs !== undefined) lines.push(`- Интегральная громкость (EBU R128): ${a.lufs} LUFS${a.loudnessRange !== undefined ? ` · диапазон громкости ${a.loudnessRange} LU` : ''}`);
  lines.push(`- RMS: ${a.rmsDb} dBFS · пик: ${a.peakDb} dBFS${a.truePeakDb !== undefined ? ` · true peak: ${a.truePeakDb} dBTP` : ''}`);
  const loudDesc = a.lufs !== undefined ? (a.lufs > -10 ? 'очень громко, плотный мастер' : a.lufs > -16 ? 'современно громкий мастер' : a.lufs > -23 ? 'умеренная громкость, есть динамика' : 'тихий / динамичный материал') : 'н/д';
  lines.push(`- Характер: ${loudDesc}`);
  lines.push('');
  lines.push('РИТМ');
  if (a.bpm !== undefined) lines.push(`- Темп: ≈ ${a.bpm} BPM (уверенность ${pct(a.bpmConfidence)} по автокорреляции спектрального потока)`);
  else lines.push('- Темп: устойчивый ритм не обнаружен (тишина, речь, эмбиент, свободный ритм или короткий фрагмент)');
  lines.push('');
  lines.push('ТОНАЛЬНОСТЬ И ТЕМБР');
  if (a.key) lines.push(`- Тональность: ${a.key} (оценка по хроме, уверенность ${pct(a.keyConfidence)})`);
  else lines.push('- Тональность: не выражена (шум, речь или атональный материал)');
  lines.push(`- Спектральный центроид: ${a.spectralCentroidHz} Гц · rolloff 85%: ${a.spectralRolloffHz} Гц · flatness: ${a.spectralFlatness}`);
  lines.push(`- Тембр: ${a.brightness === 'dark' ? 'тёмный, низкочастотный' : a.brightness === 'balanced' ? 'сбалансированный' : 'яркий, высокочастотный'} (${a.brightness})`);
  lines.push(`- Баланс полос: низкие 20–80 Гц ${pct(a.bandEnergy.low)} · низ-середина 80–250 Гц ${pct(a.bandEnergy.lowMid)} · середина 250–2000 Гц ${pct(a.bandEnergy.mid)} · верх-середина 2–4 кГц ${pct(a.bandEnergy.highMid)} · высокие 4–11 кГц ${pct(a.bandEnergy.high)}`);
  lines.push('');
  lines.push('ТИШИНА И ЭНЕРГИЯ');
  if (a.silences.length) lines.push(`- Паузы/тихие участки (< −45 dBFS): ${a.silences.map((s) => `${fmtTime(s.startSec)}–${fmtTime(s.endSec)}`).join(', ')}`);
  else lines.push('- Длительных пауз (< −45 dBFS) нет.');
  const maxDb = Math.max(...a.energyTimeline.map((x) => x.rmsDb));
  const bars = '▁▂▃▄▅▆▇█';
  const spark = a.energyTimeline.map((x) => bars[Math.max(0, Math.min(7, Math.round(((x.rmsDb + 60) / 60) * 7))) ]).join('');
  lines.push(`- Громкость по времени (${Math.round(analyzedSec)} с): ${spark}  (макс. RMS ${maxDb.toFixed(1)} dBFS)`);
  const quiet = a.energyTimeline.filter((x) => x.rmsDb < a.rmsDb - 12).length;
  const loudParts = a.energyTimeline.filter((x) => x.rmsDb > a.rmsDb + 3).length;
  lines.push(`- Контраст: ${loudParts} громких отрезков из ${a.energyTimeline.length}; ${quiet} заметно тише среднего.`);
  if (truncatedAudio) lines.push(`- Примечание: для спектрального анализа взяты первые ${Math.round(analyzedSec)} с из ${fmtTime(p.durationSec ?? analyzedSec)}.`);
  if (a.transcript) {
    lines.push('');
    lines.push(`РЕЧЬ (распознано${a.transcriptSource ? `, ${a.transcriptSource}` : ''}):`);
    lines.push(a.transcript);
  }
  return lines.join('\n');
}

export interface ResolvedStt extends SttConfig {
  source: 'config' | 'profile' | 'local';
  engine?: 'remote' | 'local';
}

export function resolveStt(config: AppConfig, profile: ProviderProfile): ResolvedStt | undefined {
  const stt = config.media.stt;
  const local = (): ResolvedStt => ({ ...stt, model: stt.localModel || 'onnx-community/whisper-tiny', engine: 'local', source: 'local' });
  const mode = stt.engine || 'auto';
  if (mode === 'local') return local();
  const remoteConfigured = Boolean(stt.baseUrl && stt.model);
  if (remoteConfigured) return { ...stt, source: 'config', engine: 'remote' };
  // An OpenAI profile with a key can still be used as a zero-config remote fallback in auto mode.
  if (mode === 'auto' && profile.id === 'openai' && profile.apiKey) {
    return { baseUrl: 'https://api.openai.com/v1', apiKey: profile.apiKey, model: 'whisper-1', source: 'profile', engine: 'remote' };
  }
  if (mode === 'remote') return undefined;
  // Built-in local Whisper (Transformers.js + onnxruntime): works offline after the one-time model download.
  return local();
}

type LocalTranscriber = (audio: Float32Array, options?: Record<string, unknown>) => Promise<{ text?: string } | Array<{ text?: string }>>;
const localTranscribers = new Map<string, Promise<LocalTranscriber>>();

/**
 * Transformers.js model directory that ships inside the installer (resources/app/models/transformers).
 * In development it lives at the repository root. CODESKAL_MODELS_DIR can override the location.
 */
export function findBundledTransformersDir(): string | undefined {
  const candidates: string[] = [];
  const override = process.env.CODESKAL_MODELS_DIR?.trim();
  if (override) candidates.push(path.resolve(override));
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, '..', 'models', 'transformers'));
    candidates.push(path.resolve(here, '..', '..', 'models', 'transformers'));
    candidates.push(path.resolve(here, '..', '..', '..', 'models', 'transformers'));
  } catch {
    // import.meta.url can be unavailable in unusual bundlers
  }
  candidates.push(path.resolve(process.cwd(), 'models', 'transformers'));
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isDirectory()) continue;
      if (fs.existsSync(path.join(candidate, 'onnx-community', 'whisper-tiny', 'config.json')) || fs.existsSync(path.join(candidate, 'Xenova', 'ast-finetuned-audioset-10-10-0.4593', 'config.json'))) return candidate;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

function configureTransformersEnv(env: { cacheDir: string; allowLocalModels: boolean; allowRemoteModels: boolean }, modelId: string): boolean {
  const bundled = findBundledTransformersDir();
  const bundledModel = !!bundled && fs.existsSync(path.join(bundled, modelId));
  env.cacheDir = bundledModel ? bundled! : path.join(getHomeDir(), 'models', 'transformers');
  env.allowLocalModels = true;
  // A bundled model is completely offline: no first-run download, no CDN dependency.
  env.allowRemoteModels = !bundledModel;
  return bundledModel;
}

async function loadLocalTranscriber(modelId: string): Promise<LocalTranscriber> {
  let pending = localTranscribers.get(modelId);
  if (!pending) {
    pending = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      configureTransformersEnv(env, modelId);
      const instance = await pipeline('automatic-speech-recognition', modelId, { dtype: 'q8' });
      return instance as unknown as LocalTranscriber;
    })();
    localTranscribers.set(modelId, pending);
    pending.catch(() => { localTranscribers.delete(modelId); });
  }
  return pending;
}

/**
 * Built-in speech recognition: decode any audio/video file with ffmpeg into 16 kHz mono PCM,
 * run multilingual Whisper through Transformers.js (ONNX Runtime), return text. The model is
 * cached under ~/.codeskal/models/transformers after a one-time download.
 */
export async function transcribeAudioLocal(file: string, stt: ResolvedStt, config?: AppConfig, signal?: AbortSignal): Promise<string> {
  const ffmpeg = config?.media.ffmpegPath || process.env.CODESKAL_FFMPEG_PATH || 'ffmpeg';
  const decoded = await runProcess(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1'], { signal, timeoutMs: 180_000, maxBytes: 16_000 * 2 * 60 * 30 });
  if (decoded.error || decoded.code !== 0 || decoded.stdout.length < 2) {
    throw new Error(`Локальный STT: не удалось декодировать аудио (${decoded.error || decoded.stderr.slice(0, 240) || `код ${decoded.code}`}).`);
  }
  const pcm = decoded.stdout;
  const available = pcm.length - (pcm.length % 2);
  const samples = new Float32Array(available / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  const modelId = stt.localModel || 'onnx-community/whisper-tiny';
  const transcriber = await loadLocalTranscriber(modelId);
  const language = stt.language?.trim().toLowerCase();
  const languageNames: Record<string, string> = { ru: 'russian', en: 'english', de: 'german', fr: 'french', es: 'spanish', it: 'italian', pt: 'portuguese', zh: 'chinese', ja: 'japanese', ko: 'korean', uk: 'ukrainian', tr: 'turkish', pl: 'polish', nl: 'dutch', ar: 'arabic', hi: 'hindi' };
  const languageName = language ? (languageNames[language] || language) : undefined;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  // Short microphone utterances (< 20 s) are faster and more accurate without the 30-second
  // sliding-window padding Whisper otherwise has to process on every tiny clip. Longer files
  // keep windowing so memory stays bounded.
  const durationSec = samples.length / 16000;
  const decode = async (opts: Record<string, unknown>): Promise<string> => {
    const output = await (transcriber as unknown as (input: Float32Array, options: Record<string, unknown>) => Promise<{ text?: string } | Array<{ text?: string }>>)(samples, opts);
    return (Array.isArray(output) ? output.map((part) => part?.text ?? '').join(' ') : output?.text ?? '').trim();
  };
  const maxTokens = Math.min(448, Math.max(48, Math.ceil(durationSec * 4.5) + 24));
  // hallucination_silence_threshold / no_speech handling: tiny whisper often invents "[MUSIC]",
  // "[BLANK_AUDIO]" or subtitle credits on silence/noise. Those are not user speech.
  const junk = /^(\[?(music|blank_audio|silence|noise|applause|laughter|inaudible|no speech|sound effects?|musique|música)[\]\s.!?…]*|\(?(music|blank audio|silence|applause|laughter|inaudible)\)?|субтитры.*|продолжение следует\.?)$/i;
  const clean = (raw: string): string => raw.replace(/\s+/g, ' ').replace(/\[(music|blank_audio|inaudible|silence|applause|laughter)\]|\((music|blank_audio|inaudible|silence|applause|laughter)\)/gi, ' ').replace(/\s+/g, ' ').trim();
  const cleanRules = { task: 'transcribe', ...(languageName ? { language: languageName } : {}), return_timestamps: false, max_new_tokens: maxTokens } as const;
  let text = '';
  try {
    text = clean(await decode(durationSec <= 24 ? cleanRules : { ...cleanRules, chunk_length_s: 30, stride_length_s: 5 }));
  } catch (first) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    // Older/alternate models may not support max_new_tokens: retry with the basic schema.
    text = clean(await decode({ task: 'transcribe', ...(languageName ? { language: languageName } : {}), return_timestamps: false }));
  }
  if (junk.test(text)) return '';
  return text;
}

export async function transcribeAudio(file: string, stt: ResolvedStt, signal?: AbortSignal, config?: AppConfig): Promise<string> {
  if (stt.engine === 'local') return transcribeAudioLocal(file, stt, config, signal);
  if (!stt.baseUrl) throw new Error('STT: не задан адрес удалённого сервиса.');
  const buffer = fs.readFileSync(file);
  const mimeType = mimeForExtension(file);
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), path.basename(file));
  form.append('model', stt.model);
  form.append('response_format', 'json');
  if (stt.language) form.append('language', stt.language);
  const base = stt.baseUrl.replace(/\/+$/, '');
  const endpoint = base.endsWith('/audio/transcriptions') ? base : `${base}/audio/transcriptions`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: stt.apiKey ? { authorization: `Bearer ${stt.apiKey}` } : undefined,
    body: form,
    signal,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`STT ${response.status}: ${text.slice(0, 500)}`);
  }
  const data = (await response.json()) as { text?: string };
  return (data.text ?? '').trim();
}

export function supportsNativeAudio(profile: ProviderProfile): boolean {
  if (profile.audioModel) return true;
  return profile.kind === 'openai-compatible' && /(audio|realtime|omni)/i.test(profile.model);
}

// ---------------------------------------------------------------------------
// Local audio understanding (AST AudioSet classifier, bundled with the app)
// ---------------------------------------------------------------------------

export const AST_AUDIO_MODEL = 'Xenova/ast-finetuned-audioset-10-10-0.4593';

export interface AudioContentLabel {
  label: string;
  score: number;
}

export interface AudioContentWindow {
  startSec: number;
  endSec: number;
  labels: AudioContentLabel[];
}

export interface AudioContentAnalysis {
  model: string;
  modelFile: string;
  bundled: boolean;
  windows: AudioContentWindow[];
  overall: AudioContentLabel[];
}

type LocalAudioClassifier = (audio: Float32Array, options?: Record<string, unknown>) => Promise<Array<{ label: string; score: number }>>;
const localClassifiers = new Map<string, Promise<LocalAudioClassifier>>();

async function loadLocalAudioClassifier(): Promise<{ classifier: LocalAudioClassifier; bundled: boolean }> {
  const bundledDir = findBundledTransformersDir();
  const bundled = !!bundledDir && fs.existsSync(path.join(bundledDir, AST_AUDIO_MODEL));
  let pending = localClassifiers.get(AST_AUDIO_MODEL);
  if (!pending) {
    pending = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      configureTransformersEnv(env, AST_AUDIO_MODEL);
      const instance = await pipeline('audio-classification', AST_AUDIO_MODEL, { dtype: 'q4' });
      return instance as unknown as LocalAudioClassifier;
    })();
    localClassifiers.set(AST_AUDIO_MODEL, pending);
    pending.catch(() => localClassifiers.delete(AST_AUDIO_MODEL));
  }
  return { classifier: await pending, bundled };
}

/**
 * Actually listen to an audio file with a local neural audio classifier (AST trained on AudioSet):
 * decodes real PCM with ffmpeg, feeds evenly spaced windows through ONNX Runtime and reports
 * what is audible (music, speech, instruments, sounds, ambience) with confidence and timestamps.
 * Works offline using the model bundled into the installer.
 */
export async function classifyAudioContent(
  file: string,
  config: AppConfig,
  options: { signal?: AbortSignal; maxWindows?: number } = {},
): Promise<AudioContentAnalysis> {
  const ffmpeg = config.media.ffmpegPath || process.env.CODESKAL_FFMPEG_PATH || 'ffmpeg';
  const decoded = await runProcess(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'], { signal: options.signal, timeoutMs: 180_000, maxBytes: 16_000 * 4 * 60 * 12 });
  if (decoded.error || decoded.code !== 0 || decoded.stdout.length < 1600) {
    throw new Error(`Не удалось декодировать аудио для прослушивания (${decoded.error || decoded.stderr.slice(0, 200) || `код ${decoded.code}`}).`);
  }
  if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const samples = new Float32Array(decoded.stdout.buffer, decoded.stdout.byteOffset, Math.floor(decoded.stdout.length / 4));
  const { classifier, bundled } = await loadLocalAudioClassifier();
  const durationSec = samples.length / 16_000;
  const maxWindows = Math.max(1, Math.min(6, Math.trunc(options.maxWindows ?? 4)));
  const windowSec = Math.min(6, Math.max(1, durationSec));
  const count = durationSec <= windowSec + 0.3 ? 1 : Math.min(maxWindows, Math.max(2, Math.ceil(durationSec / windowSec)));
  const starts: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = count === 1 ? 0 : (i * Math.max(0, durationSec - windowSec)) / (count - 1);
    if (!starts.some((existing) => Math.abs(existing - start) < 0.25)) starts.push(start);
  }
  const windows: AudioContentWindow[] = [];
  const aggregate = new Map<string, { max: number; sum: number; n: number }>();
  for (const startSec of starts) {
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const from = Math.max(0, Math.floor(startSec * 16_000));
    const to = Math.min(samples.length, Math.floor((startSec + windowSec) * 16_000));
    const slice = samples.subarray(from, to);
    const raw = await classifier(slice, { top_k: 8 });
    const labels = raw
      .filter((entry) => entry && typeof entry.label === 'string' && Number.isFinite(Number(entry.score)))
      .map((entry) => ({ label: entry.label, score: Number(Number(entry.score).toFixed(4)) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);
    windows.push({ startSec: Number(startSec.toFixed(2)), endSec: Number(Math.min(durationSec, startSec + windowSec).toFixed(2)), labels });
    for (const label of labels) {
      const current = aggregate.get(label.label) ?? { max: 0, sum: 0, n: 0 };
      current.max = Math.max(current.max, label.score);
      current.sum += label.score;
      current.n++;
      aggregate.set(label.label, current);
    }
  }
  const overall = [...aggregate.entries()]
    .map(([label, stat]) => ({ label, score: Number((stat.max * 0.6 + (stat.sum / stat.n) * 0.4).toFixed(4)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  return { model: AST_AUDIO_MODEL, modelFile: 'model_q4.onnx', bundled, windows, overall };
}

/** Common AudioSet labels translated for Russian-speaking users (other labels stay in English). */
const AUDIO_LABELS_RU: Record<string, string> = {
  'Music': 'музыка', 'Musical instrument': 'музыкальный инструмент', 'Piano': 'фортепиано', 'Keyboard (musical)': 'клавишные', 'Electric piano': 'электропиано',
  'Organ': 'орган', 'Guitar': 'гитара', 'Acoustic guitar': 'акустическая гитара', 'Electric guitar': 'электрогитара', 'Bass guitar': 'бас-гитара', 'String section': 'струнные',
  'Violin, fiddle': 'скрипка', 'Cello': 'виолончель', 'Harp': 'арфа', 'Drum': 'барабан', 'Drum kit': 'ударная установка', 'Snare drum': 'малый барабан', 'Hi-hat': 'хай-хэт', 'Cymbal': 'тарелки',
  'Synthesizer': 'синтезатор', 'Sampler': 'сэмплер', 'Electronic music': 'электронная музыка', 'Techno': 'техно', 'House music': 'хаус', 'Dubstep': 'дабстеп', 'Dance music': 'танцевальная музыка',
  'Pop music': 'поп-музыка', 'Rock music': 'рок', 'Heavy metal': 'хэви-метал', 'Punk rock': 'панк-рок', 'Jazz': 'джаз', 'Blues': 'блюз', 'Classical music': 'классическая музыка', 'Orchestra': 'оркестр',
  'Ambient music': 'эмбиент', 'Background music': 'фоновая музыка', 'Soundtrack music': 'саундтрек', 'Video game music': 'музыка из видеоигр', 'Theme music': 'основная тема', 'Funny music': 'шуточная музыка',
  'Scary music': 'тревожная музыка', 'Sad music': 'грустная музыка', 'Happy music': 'весёлая музыка', 'Exciting music': 'зажигательная музыка', 'Singing': 'пение', 'Choir': 'хор', 'Vocal music': 'вокал',
  'Humming': 'напевание', 'Male singing': 'мужской вокал', 'Female singing': 'женский вокал', 'Male speech, man speaking': 'мужская речь', 'Female speech, woman speaking': 'женская речь', 'Speech': 'речь',
  'Conversation': 'разговор', 'Child speech, kid speaking': 'детская речь', 'Whispering': 'шёпот', 'Laughter': 'смех', 'Applause': 'аплодисменты', 'Clapping': 'хлопки', 'Silence': 'тишина',
  'White noise': 'белый шум', 'Sound effect': 'звуковой эффект', 'Sine wave': 'синусоидальный тон', 'Beep, bleep': 'бип', 'Bell': 'колокольчик', 'Chirp tone': 'щебетание/тон', 'Dial tone': 'гудок', 'Busy signal': 'сигнал занято', 'Singing bowl': 'поющая чаша', 'Buzz': 'жужжание', 'Buzzer': 'зуммер',
  'Rain': 'дождь', 'Thunder': 'гром', 'Wind': 'ветер', 'Ocean': 'океан', 'Fire': 'огонь', 'Bird': 'птица', 'Bird vocalization, bird call, bird song': 'пение птиц', 'Dog': 'собака', 'Cat': 'кошка', 'Crowd': 'толпа', 'Footsteps': 'шаги', 'Door': 'дверь', 'Knock': 'стук', 'Telephone': 'телефон', 'Vehicle': 'транспорт', 'Car': 'машина', 'Engine': 'двигатель', 'Microwave oven': 'микроволновка', 'Whir': 'гул', 'Animal': 'животное', 'Inside, small room': 'небольшое помещение', 'Inside, large room or hall': 'большое помещение',
};

export function localizedAudioLabel(label: string, locale: 'ru' | 'en' = 'ru'): string {
  if (locale === 'en') return label;
  return AUDIO_LABELS_RU[label] ?? label;
}

function confidenceWord(score: number): string {
  if (score >= 0.5) return 'уверенно';
  if (score >= 0.2) return 'вероятно';
  if (score >= 0.06) return 'возможно';
  return 'слабо';
}

export function formatAudioContentReport(content: AudioContentAnalysis, options: { locale?: 'ru' | 'en' } = {}): string {
  const locale = options.locale ?? 'ru';
  const ru = locale === 'ru';
  const lines: string[] = [];
  lines.push(ru ? '🎵 ЧТО Я СЛЫШУ (локальная нейросетевая аудиомодель AST AudioSet)' : '🎵 WHAT I HEAR (local AST AudioSet neural audio model)');
  lines.push(ru
    ? `Модель слушает настоящий звук записи: ${content.model} (${content.modelFile}, ONNX Runtime, ${content.bundled ? 'встроена в CodesSkal · работает офлайн' : 'локальный кэш'}).`
    : `The model listens to the real audio: ${content.model} (${content.modelFile}, ONNX Runtime, ${content.bundled ? 'bundled with CodesSkal · offline' : 'local cache'}).`);
  lines.push(ru
    ? 'Это слуховое восприятие модели (музыка, инструменты, голоса, звуки и обстановка), а не вычисленные метрики. Названия классов — вероятностная оценка, а не абсолютная истина.'
    : 'This is the model\'s auditory perception (music, instruments, voices, sounds and ambience), not computed metrics. Class names are probabilistic, not absolute truth.');
  if (content.overall.length) {
    const top = content.overall.slice(0, 6).map((label) => `${localizedAudioLabel(label.label, locale)} — ${confidenceWord(label.score)}`).join('; ');
    lines.push(ru ? `- Общее впечатление: ${top}.` : `- Overall impression: ${top}.`);
  }
  if (content.windows.length) {
    lines.push(ru ? '- По ходу записи:' : '- Across the recording:');
    for (const window of content.windows) {
      const labels = window.labels.filter((label) => label.score >= 0.01).slice(0, 4);
      if (!labels.length) continue;
      lines.push(`  • ${fmtTime(window.startSec)}–${fmtTime(window.endSec)}: ${labels.map((label) => `${localizedAudioLabel(label.label, locale)} (${confidenceWord(label.score)})`).join(', ')}`);
    }
  }
  const top = content.overall[0]?.label.toLowerCase() ?? '';
  if (/\bmusic\b|song|singing|instrument|piano|guitar|drum|synthesizer|orchestra|jazz|rock|pop\b|classical/.test(top)) {
    lines.push(ru
      ? '- Я слышу музыку: различимы музыкальные классы и, где модель уверена, конкретные инструменты/жанр. Опирайся на этот отклик как на то, что действительно прозвучало.'
      : '- I hear music: musical classes and, where confident, instruments/genre are recognizable. Treat this as what actually sounded.');
  } else if (/speech|voice|male speech|female speech|conversation/.test(top)) {
    lines.push(ru ? '- Я слышу речь/голос; расшифровка речи приведена ниже, если модель речи её распознала.' : '- I hear speech/voice; the speech transcript is below when recognized.');
  } else if (top && !/silence/.test(top)) {
    lines.push(ru ? `- Главный звук записи по мнению модели: ${localizedAudioLabel(content.overall[0].label, locale)}.` : `- The dominant sound according to the model: ${content.overall[0].label}.`);
  }
  return lines.join('\n');
}
