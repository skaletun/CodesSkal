import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig, ContentPart, ImagePart, AudioPart } from '../types.js';
import { mimeForExtension } from '../util.js';
import { getMediaBinaries, runProcess } from './audio.js';

const MAX_IMAGE_EDGE = 1800;

export async function prepareImagePart(part: ImagePart, signal?: AbortSignal): Promise<ImagePart> {
  if (part.dataUrl || !part.path) return part;
  try {
    const sharp = (await import('sharp')).default;
    const meta = await sharp(part.path, { animated: false, failOn: 'none' }).metadata();
    const tooLarge = Math.max(meta.width ?? 0, meta.height ?? 0) > MAX_IMAGE_EDGE || fs.statSync(part.path).size > 2_500_000;
    if (!tooLarge) {
      const mime = mimeForExtension(part.path);
      const dataUrl = `data:${mime};base64,${fs.readFileSync(part.path).toString('base64')}`;
      return { ...part, dataUrl, mimeType: mime };
    }
    const buffer = await sharp(part.path, { animated: false, failOn: 'none' })
      .rotate()
      .resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 86 })
      .toBuffer();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return { ...part, dataUrl: `data:image/jpeg;base64,${buffer.toString('base64')}`, mimeType: 'image/jpeg' };
  } catch (error) {
    if (part.path && fs.existsSync(part.path)) {
      const mime = part.mimeType || mimeForExtension(part.path);
      return { ...part, dataUrl: `data:${mime};base64,${fs.readFileSync(part.path).toString('base64')}`, mimeType: mime };
    }
    throw error;
  }
}

export async function prepareAudioPart(part: AudioPart, config: AppConfig, options: { maxSeconds?: number; forceMp3?: boolean; signal?: AbortSignal } = {}): Promise<AudioPart> {
  if (part.dataUrl) return part;
  if (!part.path) return part;
  const input = part.path;
  const mime = mimeForExtension(input);
  const maxSeconds = options.maxSeconds ?? 900;
  const direct = !options.forceMp3 && (mime === 'audio/wav' || mime === 'audio/mpeg') && fs.statSync(input).size <= 12 * 1024 * 1024;
  if (direct) {
    return { ...part, dataUrl: `data:${mime};base64,${fs.readFileSync(input).toString('base64')}`, mimeType: mime, format: mime === 'audio/wav' ? 'wav' : 'mp3' };
  }
  const bins = getMediaBinaries(config);
  // Compress to mono MP3 so long recordings stay within provider limits.
  const res = await runProcess(
    bins.ffmpeg,
    ['-v', 'error', '-i', input, '-vn', '-ac', '1', '-ar', '24000', '-b:a', '56k', '-t', String(maxSeconds), '-f', 'mp3', 'pipe:1'],
    { timeoutMs: 120_000, signal: options.signal, maxBytes: 24 * 1024 * 1024 },
  );
  if (res.code === 0 && res.stdout.length) {
    return { ...part, dataUrl: `data:audio/mpeg;base64,${res.stdout.toString('base64')}`, mimeType: 'audio/mpeg', format: 'mp3' };
  }
  if (fs.statSync(input).size <= 18 * 1024 * 1024) {
    return { ...part, dataUrl: `data:${mime};base64,${fs.readFileSync(input).toString('base64')}`, mimeType: mime, format: mime === 'audio/wav' ? 'wav' : 'mp3' };
  }
  throw new Error(`Не удалось подготовить аудио ${path.basename(input)}: ${res.error || res.stderr.slice(0, 200)}`);
}

export async function materializeParts(parts: ContentPart[] | undefined, config: AppConfig, signal?: AbortSignal): Promise<ContentPart[] | undefined> {
  if (!parts?.length) return parts;
  const out: ContentPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') out.push(part);
    else if (part.type === 'image') out.push(await prepareImagePart(part, signal));
    else if (part.type === 'audio') out.push(await prepareAudioPart(part, config, { signal }));
  }
  return out;
}
