import fs from 'node:fs';
import path from 'node:path';
import type { ContentPart, ImagePart, MediaProbe } from '../types.js';
import { fmtTime, analyzeAudio, classifyAudioContent, formatAudioContentReport, localizedAudioLabel, probeMedia, resolveStt, supportsNativeAudio, transcribeAudio, type AudioContentAnalysis } from '../media/audio.js';
import { extractVideoFrames, describeProbeLine } from '../media/video.js';
import { prepareAudioPart, prepareImagePart } from '../media/attachments.js';
import { fail, ok, str, num, bool } from './types.js';
import type { ToolDefinition } from './types.js';
import { formatBytes } from '../util.js';
import { resolveReadable } from './fs.js';

export const listenAudioTool: ToolDefinition = {
  name: 'listen_audio',
  description: 'Actually listen to a local audio file (music, voice memo, soundtrack) with bundled local neural models — not by reading tags or only calculating numbers. The AST AudioSet model hears music, genre, instruments, voice, sounds and ambience with timestamps; bundled Whisper transcribes speech/vocals. Returns what the model hears in words. Set details=true only if measured loudness/tempo/key are also needed. When a native audio model is configured, the audio is additionally attached to the next turn.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Audio (or video) file path relative to the workspace.' },
      transcribe: { type: 'boolean', description: 'Attempt speech transcription if STT is configured. Default true.' },
      language: { type: 'string', description: 'Optional ISO-639-1 language hint for speech transcription.' },
      details: { type: 'boolean', description: 'Also append measured acoustic metrics (LUFS, RMS, BPM, key, spectrum). Default false: the answer is the model\'s listening impression.' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  category: 'media',
  title: 'Прослушивание аудио',
  async execute(args, ctx) {
    const target = str(args, 'path');
    const abs = resolveReadable(ctx.cwd, target);
    if (!fs.existsSync(abs)) return fail(`Аудиофайл не найден: ${target}`);
    const stt = resolveStt(ctx.config, ctx.profile);
    let transcript: string | undefined;
    let transcriptSource: string | undefined;
    if (stt && bool(args, 'transcribe', true)) {
      try {
        const language = str(args, 'language') || stt.language || undefined;
        transcript = await transcribeAudio(abs, { ...stt, language }, ctx.signal, ctx.config);
        transcriptSource = stt.engine === 'local' ? `встроенный Whisper (локально) · ${stt.model}` : `${stt.source === 'config' ? 'STT' : 'OpenAI Whisper'} · ${stt.model}`;
      } catch (error) {
        transcriptSource = `ошибка STT: ${(error as Error).message}`;
      }
    }
    let analysis;
    try {
      analysis = await analyzeAudio(abs, ctx.config, { signal: ctx.signal, transcript: transcript || undefined, transcriptSource: transcript ? transcriptSource : undefined });
    } catch (error) {
      return fail(`Не удалось проанализировать аудио ${target}: ${(error as Error).message}`);
    }
    const media: ContentPart[] = [];
    let nativeNote = '';
    if (supportsNativeAudio(ctx.profile)) {
      try {
        const prepared = await prepareAudioPart({ type: 'audio', path: abs, mimeType: '' }, ctx.config, { signal: ctx.signal });
        media.push(prepared);
        nativeNote = `\n\nСамо аудио прикреплено к следующему сообщению (${ctx.profile.audioModel || ctx.profile.model}) — послушай его напрямую, включая мелодию, настроение, тембр и речь, и сопоставь с отчётом.`;
      } catch (error) {
        nativeNote = `\n\n(Не удалось прикрепить аудио напрямую: ${(error as Error).message})`;
      }
    } else {
      nativeNote = '\n\nПрямое аудио-вложение провайдеру не подключено: запись прослушана локальной нейросетевой аудиомоделью AST' + (transcript ? ' и расшифрована локальным Whisper.' : '. Для более тонкого разбора включите STT или укажите аудиомодель провайдера.');
    }
    if (transcriptSource && !transcript) nativeNote += `\nРаспознавание речи: ${transcriptSource}`;
    let content: AudioContentAnalysis | undefined;
    let contentError: string | undefined;
    try {
      content = await classifyAudioContent(abs, ctx.config, { signal: ctx.signal, maxWindows: 4 });
    } catch (error) {
      contentError = (error as Error)?.message ?? String(error);
    }
    const contentReport = content
      ? formatAudioContentReport(content, { locale: 'ru' })
      : `Локальная аудиомодель AST не смогла прослушать запись${contentError ? `: ${contentError}` : '.'}`;
    const speechReport = transcript
      ? `\n\n🗣 РЕЧЬ / ВОКАЛ (расшифровано локальным Whisper${transcriptSource ? `, ${transcriptSource}` : ''}):\n${transcript}`
      : stt && bool(args, 'transcribe', true)
        ? `\n\n🗣 Речь не распознана${transcriptSource?.startsWith('ошибка') ? ` (${transcriptSource})` : ' — вероятно, инструментальная музыка, тишина или шум.'}`
        : '';
    const metrics = bool(args, 'details', false)
      ? `\n\n———\n${analysis.report}`
      : '';
    const topLabel = content?.overall[0];
    const output = `${contentReport}${speechReport}${metrics}${nativeNote}`;
    return ok(output, {
      summary: `${path.basename(target)} · ${fmtTime(analysis.durationSec)}${topLabel ? ` · ${localizedAudioLabel(topLabel.label)}` : ''}`,
      metadata: { path: target, analysis: { ...analysis, report: undefined, waveform: undefined }, audioContent: content },
      media: media.length ? media : undefined,
    });
  },
};

export const watchVideoTool: ToolDefinition = {
  name: 'watch_video',
  description: 'Actually watch a local video file. Extracts evenly spaced frames (JPEG) across the whole duration and attaches those frames to your next turn for visual inspection; also reads metadata and (when possible) audio loudness, tempo and speech transcript. Use view timestamps via timestamps when you need specific moments.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Video file path relative to the workspace.' },
      frames: { type: 'integer', description: 'Number of evenly spaced frames (1–12). Default from settings (6).' },
      timestamps: { type: 'array', items: { type: 'number' }, description: 'Optional specific moments in seconds; overrides frames.' },
      include_audio: { type: 'boolean', description: 'Also analyze the audio track. Default true.' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  category: 'media',
  title: 'Просмотр видео',
  async execute(args, ctx) {
    const target = str(args, 'path');
    const abs = resolveReadable(ctx.cwd, target);
    if (!fs.existsSync(abs)) return fail(`Видео не найдено: ${target}`);
    const timestamps = Array.isArray(args.timestamps) ? (args.timestamps as unknown[]).map(Number).filter(Number.isFinite) : undefined;
    const count = args.frames !== undefined ? Math.min(12, Math.max(1, Math.trunc(num(args, 'frames', ctx.config.media.videoFrames)))) : ctx.config.media.videoFrames;
    let extraction;
    try {
      extraction = await extractVideoFrames(abs, ctx.config, { count, timestamps, signal: ctx.signal });
    } catch (error) {
      return fail(`Не удалось извлечь кадры из ${target}: ${(error as Error).message}`);
    }
    const media: ContentPart[] = [];
    for (const frame of extraction.frames) {
      const part: ImagePart = { type: 'image', path: frame.path, mimeType: 'image/jpeg', alt: `${path.basename(target)} @ ${fmtTime(frame.timestampSec)}` };
      media.push(await prepareImagePart(part, ctx.signal));
    }
    const lines: string[] = [];
    lines.push(`🎬 ВИДЕО: ${path.basename(target)}`);
    const probed = await probeMedia(abs, ctx.config).catch(() => undefined);
    const info: MediaProbe = {
      kind: 'video',
      format: probed?.format ?? path.extname(abs).slice(1),
      ...probed,
      durationSec: extraction.durationSec,
      width: probed?.width ?? extraction.width,
      height: probed?.height ?? extraction.height,
    };
    lines.push(`Параметры: ${describeProbeLine(info)}`);
    lines.push(`Извлечено кадров: ${extraction.frames.length} (${fmtTime(extraction.durationSec)} видео). Кадры прикреплены к следующему сообщению — рассмотри каждый по порядку.`);
    lines.push('');
    lines.push('РАСКАДРОВКА:');
    for (const frame of extraction.frames) {
      lines.push(`- Кадр ${frame.index}: ${fmtTime(frame.timestampSec)} (${frame.timestampSec.toFixed(2)} с) — ${path.relative(extraction.dir, frame.path)}`);
    }
    let audioSummary = '';
    if (bool(args, 'include_audio', true)) {
      let audio;
      try {
        audio = await analyzeAudio(abs, ctx.config, { signal: ctx.signal });
        audioSummary = `\n\nЗВУКОВАЯ ДОРОЖКА\nГромкость: ${audio.lufs !== undefined ? `${audio.lufs} LUFS` : 'н/д'} · RMS ${audio.rmsDb} dBFS · пик ${audio.peakDb} dBFS${audio.bpm ? ` · темп ≈ ${audio.bpm} BPM` : ''}${audio.key ? ` · тональность ${audio.key}` : ''}\nРечь: `;
        const stt = resolveStt(ctx.config, ctx.profile);
        let transcript = '';
        if (stt) {
          try {
            transcript = await transcribeAudio(abs, stt, ctx.signal, ctx.config);
          } catch (error) {
            audioSummary += `ошибка STT (${(error as Error).message.slice(0, 160)})`;
          }
        }
        if (transcript) audioSummary += transcript || '(тишина / речь не распознана)';
        else if (!stt) audioSummary += 'STT отключён — речь не расшифрована; доступен акустический анализ.';
      } catch (error) {
        audioSummary = `\n\nЗВУКОВАЯ ДОРОЖКА: анализ не удался (${(error as Error).message.slice(0, 200)})`;
      }
    }
    const output = `${lines.join('\n')}${audioSummary}`;
    return ok(output, {
      summary: `${path.basename(target)} · ${extraction.frames.length} кадров${extraction.durationSec ? ` · ${fmtTime(extraction.durationSec)}` : ''}`,
      metadata: { path: target, durationSec: extraction.durationSec, frames: extraction.frames.map((f) => ({ index: f.index, timestampSec: f.timestampSec, path: f.path })), artifactsDir: extraction.dir },
      media,
    });
  },
};

/** Simpler helper used by the UI to reference a media file by absolute path without workspace restrictions. */
export function mediaUrlForFile(absPath: string): string {
  return `/api/media?path=${encodeURIComponent(absPath)}`;
}

export function describeSize(bytes: number): string {
  return formatBytes(bytes);
}
