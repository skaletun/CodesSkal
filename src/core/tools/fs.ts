import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type { Attachment, ImagePart, ToolResult } from '../types.js';
import { globToRegExp, toPosix, truncate, mimeForExtension, kindForMime } from '../util.js';
import { fail, ok, str, num, bool, type ToolDefinition } from './types.js';
import { resolveWithin } from '../util.js';
import { artifactsDir, uploadsDir } from '../config.js';
import { isPathInside } from '../util.js';

export const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.output', 'coverage', '.turbo',
  '.cache', '.parcel-cache', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.idea', '.vscode-test', 'target', 'vendor', '.gradle', '.dart_tool', 'release', 'out',
]);

const TEXT_SKIP = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.mp3', '.wav', '.mp4', '.mov', '.zip', '.exe', '.dll', '.pdf', '.woff', '.woff2', '.ttf']);

function rel(cwd: string, abs: string): string {
  return toPosix(path.relative(cwd, abs)) || '.';
}

/** Workspace-relative paths plus server-owned uploads/artifacts (attached files) are readable by tools. */
export function resolveReadable(cwd: string, target: string): string {
  try {
    return resolveWithin(cwd, target);
  } catch (error) {
    const abs = path.isAbsolute(target) ? path.resolve(target) : path.resolve(cwd, target);
    const allowedRoots = [uploadsDir(), artifactsDir()];
    if (allowedRoots.some((root) => isPathInside(root, abs))) return abs;
    throw error;
  }
}

export function unifiedDiff(file: string, before: string, after: string): string {
  return createTwoFilesPatch(`a/${file}`, `b/${file}`, before, after, '', '', { context: 3 });
}

export function diffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}

function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  return sample.includes(0);
}

interface WalkEntry {
  abs: string;
  rel: string;
  name: string;
  depth: number;
  isDir: boolean;
  size: number;
}

function walk(root: string, start: string, maxDepth: number, limit: number, ignore = IGNORED_DIRS): WalkEntry[] {
  const entries: WalkEntry[] = [];
  const visit = (dir: string, depth: number) => {
    if (entries.length >= limit || depth > maxDepth) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, 'en', { numeric: true });
    });
    for (const item of items) {
      if (entries.length >= limit) return;
      if (item.name === '.DS_Store' || item.name === 'Thumbs.db') continue;
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (ignore.has(item.name)) continue;
        entries.push({ abs, rel: rel(root, abs), name: item.name, depth, isDir: true, size: 0 });
        visit(abs, depth + 1);
      } else if (item.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(abs).size;
        } catch {
          // ignore
        }
        entries.push({ abs, rel: rel(root, abs), name: item.name, depth, isDir: false, size });
      }
    }
  };
  visit(start, 0);
  return entries;
}

export const readFileTool: ToolDefinition = {
  name: 'read_file',
  description: 'Read a UTF-8 text file from the workspace. Returns numbered lines. Use start_line/end_line (1-based, inclusive) for large files; by default up to 320 lines are returned.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root.' },
      start_line: { type: 'integer', description: 'First line to return (1-based).' },
      end_line: { type: 'integer', description: 'Last line to return (inclusive, 1-based).' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  category: 'read',
  title: 'Чтение файла',
  async execute(args, ctx) {
    const abs = resolveReadable(ctx.cwd, str(args, 'path'));
    if (!fs.existsSync(abs)) return fail(`Файл не найден: ${str(args, 'path')}`);
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return fail(`Это не файл: ${str(args, 'path')}`);
    const buffer = fs.readFileSync(abs);
    if (looksBinary(buffer)) return fail(`Файл бинарный (${buffer.length} байт). Для изображений используй view_image.`);
    const text = buffer.toString('utf8');
    const lines = text.split(/\r?\n/);
    const total = lines.length;
    const rawStart = args.start_line !== undefined ? Math.max(1, Math.trunc(num(args, 'start_line', 1))) : 1;
    const defaultEnd = Math.min(total, rawStart + 319);
    const end = args.end_line !== undefined ? Math.min(total, Math.max(rawStart, Math.trunc(num(args, 'end_line', defaultEnd)))) : defaultEnd;
    const start = Math.min(rawStart, total);
    const width = String(end).length;
    const selected = lines.slice(start - 1, end);
    const rendered = selected.map((line, i) => `${String(start + i).padStart(width, ' ')}│ ${line}`).join('\n');
    const header = `${rel(ctx.cwd, abs)} · строки ${start}–${end} из ${total}`;
    const footer = end < total ? `\n… ещё ${total - end} строк; продолжи с start_line=${end + 1}.` : '';
    return ok(`${header}\n${rendered}${footer}`, { summary: `${rel(ctx.cwd, abs)} · ${start}–${end} из ${total}` });
  },
};

export const writeFileTool: ToolDefinition = {
  name: 'write_file',
  description: 'Create a file or replace its entire contents. Parent directories are created automatically. Prefer edit_file for small changes to existing files.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root.' },
      content: { type: 'string', description: 'Complete new file contents.' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  category: 'write',
  title: 'Запись файла',
  async execute(args, ctx) {
    const target = str(args, 'path');
    const abs = resolveWithin(ctx.cwd, target);
    const before = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf8') : '';
    const existed = fs.existsSync(abs);
    const content = str(args, 'content');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    const diff = before === content ? '' : unifiedDiff(rel(ctx.cwd, abs), before, content);
    const { additions, deletions } = diffStats(diff);
    const summary = existed ? `Изменён ${rel(ctx.cwd, abs)} · +${additions} −${deletions}` : `Создан ${rel(ctx.cwd, abs)} · ${content.split(/\r?\n/).length} строк`;
    return ok(`${summary}`, { summary, diff: diff || undefined, metadata: { path: rel(ctx.cwd, abs), additions, deletions, created: !existed } });
  },
};

export const editFileTool: ToolDefinition = {
  name: 'edit_file',
  description: 'Replace an exact text fragment in a file. old_string must occur exactly once unless replace_all is true. Include enough surrounding context to make the match unique. Returns a unified diff.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root.' },
      old_string: { type: 'string', description: 'Exact text to find, including indentation and line breaks.' },
      new_string: { type: 'string', description: 'Replacement text.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
    },
    required: ['path', 'old_string', 'new_string'],
    additionalProperties: false,
  },
  category: 'write',
  title: 'Точечная правка',
  async execute(args, ctx) {
    const target = str(args, 'path');
    const abs = resolveWithin(ctx.cwd, target);
    if (!fs.existsSync(abs)) return fail(`Файл не найден: ${target}`);
    const before = fs.readFileSync(abs, 'utf8');
    const oldStr = str(args, 'old_string');
    const newStr = str(args, 'new_string');
    if (!oldStr) return fail('old_string не может быть пустым. Для перезаписи используй write_file.');
    if (oldStr === newStr) return fail('old_string и new_string совпадают — нечего менять.');
    const replaceAll = bool(args, 'replace_all', false);
    // Support CRLF files transparently.
    const useCrlf = before.includes('\r\n') && !oldStr.includes('\r\n');
    const normalizedBefore = before.replace(/\r\n/g, '\n');
    const normalizedOld = oldStr.replace(/\r\n/g, '\n');
    const normalizedNew = newStr.replace(/\r\n/g, '\n');
    const occurrences = normalizedBefore.split(normalizedOld).length - 1;
    if (occurrences === 0) return fail(`Фрагмент не найден в ${target}. Проверь пробелы, отступы и переносы строк.`);
    if (occurrences > 1 && !replaceAll) {
      return fail(`Фрагмент встречается ${occurrences} раз в ${target}. Добавь контекста или установи replace_all=true.`);
    }
    const nextNormalized = replaceAll
      ? normalizedBefore.split(normalizedOld).join(normalizedNew)
      : normalizedBefore.replace(normalizedOld, normalizedNew);
    let after = useCrlf ? nextNormalized.replace(/\n/g, '\r\n') : nextNormalized;
    if (after === before) after = nextNormalized;
    fs.writeFileSync(abs, after, 'utf8');
    const diff = unifiedDiff(rel(ctx.cwd, abs), before, after);
    const { additions, deletions } = diffStats(diff);
    const summary = `Изменён ${rel(ctx.cwd, abs)} · +${additions} −${deletions}`;
    return ok(summary, { summary, diff, metadata: { path: rel(ctx.cwd, abs), additions, deletions, occurrences: replaceAll ? occurrences : 1 } });
  },
};

export const deleteFileTool: ToolDefinition = {
  name: 'delete_file',
  description: 'Delete a single file inside the workspace. Fails for directories to avoid accidental recursive deletion.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'File path relative to the workspace root.' } },
    required: ['path'],
    additionalProperties: false,
  },
  category: 'write',
  title: 'Удаление файла',
  async execute(args, ctx) {
    const target = str(args, 'path');
    const abs = resolveWithin(ctx.cwd, target);
    if (!fs.existsSync(abs)) return fail(`Файл не найден: ${target}`);
    if (!fs.statSync(abs).isFile()) return fail(`Это не файл: ${target}. Каталоги не удаляются автоматически.`);
    const before = fs.readFileSync(abs, 'utf8');
    fs.unlinkSync(abs);
    const diff = unifiedDiff(rel(ctx.cwd, abs), before, '');
    const { deletions } = diffStats(diff);
    const summary = `Удалён ${rel(ctx.cwd, abs)} · −${deletions}`;
    return ok(summary, { summary, diff, metadata: { path: rel(ctx.cwd, abs), deletions } });
  },
};

export const listFilesTool: ToolDefinition = {
  name: 'list_files',
  description: 'List files and directories in the workspace as an indented tree. Common generated folders (node_modules, .git, dist) are skipped. Use path to focus on a subfolder and depth to control recursion.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Subfolder relative to the workspace root. Defaults to ".".' },
      depth: { type: 'integer', description: 'Maximum recursion depth (1–10). Default 4.' },
      limit: { type: 'integer', description: 'Maximum entries (1–1000). Default 250.' },
    },
    additionalProperties: false,
  },
  category: 'read',
  title: 'Просмотр файлов',
  async execute(args, ctx) {
    const startRel = str(args, 'path', '.') || '.';
    const start = resolveWithin(ctx.cwd, startRel);
    if (!fs.existsSync(start)) return fail(`Каталог не найден: ${startRel}`);
    if (!fs.statSync(start).isDirectory()) return fail(`Это не каталог: ${startRel}`);
    const depth = Math.min(10, Math.max(1, Math.trunc(num(args, 'depth', 4))));
    const limit = Math.min(1000, Math.max(1, Math.trunc(num(args, 'limit', 250))));
    const entries = walk(ctx.cwd, start, depth, limit + 1);
    const truncated = entries.length > limit;
    const shown = entries.slice(0, limit);
    const baseDepth = path.relative(ctx.cwd, start).split(path.sep).filter(Boolean).length;
    const lines = shown.map((e) => `${'  '.repeat(Math.max(0, e.depth - baseDepth))}${e.isDir ? '▸ ' : '  '}${e.name}${e.isDir ? '/' : `  (${e.size} Б)`}`);
    if (!lines.length) return ok(`${startRel}: пусто`, { summary: `${startRel}: пусто` });
    return ok(
      `${startRel === '.' ? 'Рабочая папка' : startRel}\n${lines.join('\n')}${truncated ? '\n… список обрезан, увеличь limit или используй grep.' : ''}`,
      { summary: `${entries.length - (truncated ? 1 : 0)} объектов в ${startRel === '.' ? 'корне' : startRel}` },
    );
  },
};

export const grepTool: ToolDefinition = {
  name: 'grep',
  description: 'Search text files in the workspace with a JavaScript regular expression. Returns path:line: text matches, skipping binaries and generated folders.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'Subfolder to search. Defaults to the workspace root.' },
      include: { type: 'string', description: 'Optional glob filter for file paths, e.g. "*.ts" or "src/**/*.tsx".' },
      case_sensitive: { type: 'boolean', description: 'Case-sensitive search. Default false.' },
      max_results: { type: 'integer', description: 'Maximum matching lines (1–300). Default 80.' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  category: 'read',
  title: 'Поиск по коду',
  async execute(args, ctx) {
    const patternText = str(args, 'pattern');
    let regex: RegExp;
    try {
      regex = new RegExp(patternText, bool(args, 'case_sensitive', false) ? 'g' : 'gi');
    } catch (error) {
      return fail(`Некорректное регулярное выражение: ${(error as Error).message}`);
    }
    const startRel = str(args, 'path', '.') || '.';
    const start = resolveWithin(ctx.cwd, startRel);
    if (!fs.existsSync(start)) return fail(`Путь не найден: ${startRel}`);
    const includeText = str(args, 'include');
    const includeRe = includeText ? globToRegExp(includeText.includes('/') ? includeText : `**/${includeText}`) : undefined;
    const maxResults = Math.min(300, Math.max(1, Math.trunc(num(args, 'max_results', 80))));
    const files = fs.statSync(start).isFile()
      ? [{ abs: start, rel: rel(ctx.cwd, start), name: path.basename(start), depth: 0, isDir: false, size: fs.statSync(start).size }]
      : walk(ctx.cwd, start, 20, 20000).filter((e) => !e.isDir);
    const lines: string[] = [];
    let matches = 0;
    let scanned = 0;
    let truncated = false;
    outer: for (const file of files) {
      if (!includeRe || includeRe.test(file.rel)) {
        if (TEXT_SKIP.has(path.extname(file.name).toLowerCase()) || file.size > 1_500_000) continue;
        let buffer: Buffer;
        try {
          buffer = fs.readFileSync(file.abs);
        } catch {
          continue;
        }
        if (looksBinary(buffer)) continue;
        scanned++;
        const contentLines = buffer.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < contentLines.length; i++) {
          const line = contentLines[i];
          regex.lastIndex = 0;
          if (!regex.test(line)) continue;
          matches++;
          if (lines.length < maxResults) {
            lines.push(`${file.rel}:${i + 1}: ${truncate(line.trim(), 260, '…')}`);
          } else {
            truncated = true;
            break outer;
          }
        }
      }
    }
    const summary = `${matches}${truncated ? '+' : ''} совпадений в ${scanned} файлах`;
    if (!lines.length) return ok(`Совпадений не найдено (${patternText}).`, { summary });
    return ok(`${lines.join('\n')}${truncated ? `\n… показаны первые ${maxResults}; сузь поиск.` : ''}`, { summary });
  },
};

export const viewImageTool: ToolDefinition = {
  name: 'view_image',
  description: 'Actually view a local image: the image pixels are attached to your next turn so a vision-capable model can inspect them. Works with PNG, JPEG, WebP, GIF, BMP, AVIF, SVG. Use it whenever the task depends on what an image shows.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Image path relative to the workspace (absolute paths inside the workspace are fine).' },
      question: { type: 'string', description: 'What you want to learn from the image. Included as a hint for your next turn.' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  category: 'media',
  title: 'Просмотр изображения',
  async execute(args, ctx) {
    const target = str(args, 'path');
    const abs = resolveReadable(ctx.cwd, target);
    if (!fs.existsSync(abs)) return fail(`Изображение не найдено: ${target}`);
    let sharp: (typeof import('sharp'))['default'];
    try {
      sharp = (await import('sharp')).default;
    } catch (error) {
      return fail(`Не удалось загрузить обработчик изображений sharp: ${(error as Error).message}`);
    }
    try {
      const image = sharp(abs, { animated: false, failOn: 'none' });
      const meta = await image.metadata();
      const width = meta.width ?? 0;
      const height = meta.height ?? 0;
      // The actual pixels are shared with the model; the browser receives a compact preview.
      const artifactDir = path.join(artifactsDir(), 'views');
      fs.mkdirSync(artifactDir, { recursive: true });
      const previewPath = path.join(artifactDir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
      await sharp(abs, { animated: false, failOn: 'none' })
        .rotate()
        .resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 88 })
        .toFile(previewPath);
      const part: ImagePart = {
        type: 'image',
        path: previewPath,
        mimeType: 'image/jpeg',
        alt: target,
      };
      const question = str(args, 'question');
      const output = [
        `Изображение: ${rel(ctx.cwd, abs)}`,
        `Формат: ${meta.format ?? 'unknown'} · ${width}×${height}px${meta.pages && meta.pages > 1 ? ` · кадров: ${meta.pages}` : ''}`,
        'Пиксели изображения прикреплены к следующему сообщению — рассмотри их внимательно.',
        question ? `Вопрос к изображению: ${question}` : '',
      ].filter(Boolean).join('\n');
      return ok(output, {
        summary: `${rel(ctx.cwd, abs)} · ${width}×${height}`,
        metadata: { path: rel(ctx.cwd, abs), width, height, format: meta.format, previewPath },
        media: [part],
      });
    } catch (error) {
      return fail(`Не удалось прочитать изображение ${target}: ${(error as Error).message}`);
    }
  },
};

export const attachmentFromPath = (abs: string, name = path.basename(abs)): Attachment => {
  const stat = fs.existsSync(abs) ? fs.statSync(abs) : undefined;
  const mimeType = mimeForExtension(abs);
  return {
    id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name,
    path: abs,
    kind: kindForMime(mimeType, abs),
    mimeType,
    size: stat?.size ?? 0,
  };
};
