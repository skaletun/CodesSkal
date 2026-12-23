import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig, VideoFrame } from '../types.js';
import { artifactsDir } from '../config.js';
import { formatBytes, uid } from '../util.js';
import { fmtTime, getMediaBinaries, probeMedia, runProcess } from './audio.js';

export interface ExtractFramesOptions {
  count?: number;
  timestamps?: number[];
  maxWidth?: number;
  signal?: AbortSignal;
  outDir?: string;
}

export async function extractVideoFrames(file: string, config: AppConfig, options: ExtractFramesOptions = {}): Promise<{ frames: VideoFrame[]; width?: number; height?: number; durationSec: number; dir: string }> {
  const probe = await probeMedia(file, config, options.signal);
  const duration = Math.max(0.05, probe.durationSec ?? 0);
  const maxCount = 12;
  let timestamps: number[];
  if (options.timestamps?.length) {
    timestamps = options.timestamps
      .map(Number)
      .filter((t) => Number.isFinite(t))
      .slice(0, maxCount)
      .map((t) => Math.min(Math.max(0, t), Math.max(0, duration - 0.05)))
      .sort((a, b) => a - b);
  } else {
    const count = Math.min(maxCount, Math.max(1, Math.trunc(options.count ?? config.media.videoFrames ?? 6)));
    const start = duration > 1 ? duration * 0.04 : 0;
    const end = duration > 1 ? duration * 0.96 : Math.max(0, duration - 0.05);
    if (count === 1) timestamps = [Number(((start + end) / 2).toFixed(3))];
    else timestamps = Array.from({ length: count }, (_, i) => Number((start + ((end - start) * i) / (count - 1)).toFixed(3)));
  }
  const bins = getMediaBinaries(config);
  const dir = options.outDir || path.join(artifactsDir(), 'frames', uid('vid_'));
  fs.mkdirSync(dir, { recursive: true });
  const maxWidth = Math.min(1600, Math.max(320, options.maxWidth ?? 1280));
  const frames: VideoFrame[] = [];
  let lastWidth: number | undefined;
  let lastHeight: number | undefined;
  for (let i = 0; i < timestamps.length; i++) {
    const timestamp = timestamps[i];
    const scale = `scale='min(${maxWidth},iw)':-2:flags=lanczos`;
    let res = await runProcess(
      bins.ffmpeg,
      ['-v', 'error', '-ss', String(timestamp), '-i', file, '-frames:v', '1', '-vf', scale, '-q:v', '3', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'],
      { timeoutMs: 60_000, signal: options.signal, maxBytes: 15 * 1024 * 1024 },
    );
    if ((res.code !== 0 || !res.stdout.length) && timestamp > 0.1) {
      // Seeking exactly to a keyframe boundary can fail near the end; fall back slightly earlier.
      const alt = Math.max(0, timestamp - Math.min(0.3, duration * 0.02));
      res = await runProcess(
        bins.ffmpeg,
        ['-v', 'error', '-ss', String(alt), '-i', file, '-frames:v', '1', '-vf', scale, '-q:v', '3', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'],
        { timeoutMs: 60_000, signal: options.signal, maxBytes: 15 * 1024 * 1024 },
      );
    }
    if (res.error === 'Операция отменена.') throw new Error(res.error);
    if (res.code !== 0 || !res.stdout.length) continue;
    const framePath = path.join(dir, `frame-${String(i + 1).padStart(2, '0')}-${timestamp.toFixed(2).replace('.', '_')}s.jpg`);
    fs.writeFileSync(framePath, res.stdout);
    frames.push({ index: frames.length + 1, timestampSec: timestamp, path: framePath, mimeType: 'image/jpeg' });
  }
  if (!frames.length) throw new Error('ffmpeg не смог извлечь ни одного кадра из видео.');
  // Read dimensions from the first frame if ffprobe didn't expose them (e.g. odd containers).
  if (lastWidth === undefined) {
    try {
      const sharp = (await import('sharp')).default;
      const meta = await sharp(frames[0].path).metadata();
      lastWidth = meta.width;
      lastHeight = meta.height;
    } catch {
      // optional
    }
  }
  return { frames, width: lastWidth, height: lastHeight, durationSec: duration, dir };
}

export function describeProbeLine(probe: Awaited<ReturnType<typeof probeMedia>>): string {
  const parts: string[] = [];
  if (probe.width && probe.height) parts.push(`${probe.width}×${probe.height}`);
  if (probe.durationSec !== undefined) parts.push(fmtTime(probe.durationSec));
  if (probe.fps) parts.push(`${probe.fps} fps`);
  if (probe.videoCodec) parts.push(probe.videoCodec);
  if (probe.audioCodec) parts.push(`audio: ${probe.audioCodec}${probe.sampleRate ? ` ${probe.sampleRate} Гц` : ''}${probe.channels ? ` ${probe.channels} кан.` : ''}`);
  if (probe.bitrate) parts.push(`${Math.round(probe.bitrate / 1000)} кбит/с`);
  if (probe.sizeBytes) parts.push(formatBytes(probe.sizeBytes));
  return parts.join(' · ');
}
