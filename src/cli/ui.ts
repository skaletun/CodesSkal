import type { AgentEvent, ApprovalRequest, ToolCall } from '../core/types.js';
import { formatDuration, truncate } from '../core/util.js';

export interface Palette {
  enabled: boolean;
  bold(s: string): string;
  dim(s: string): string;
  lime(s: string): string;
  green(s: string): string;
  red(s: string): string;
  yellow(s: string): string;
  cyan(s: string): string;
  blue(s: string): string;
  italic(s: string): string;
}

export function makePalette(enabled: boolean): Palette {
  const wrap = (open: string) => (s: string) => (enabled ? `\x1b[${open}m${s}\x1b[0m` : s);
  return {
    enabled,
    bold: wrap('1'),
    dim: wrap('2'),
    italic: wrap('3'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    blue: wrap('34'),
    cyan: wrap('36'),
    lime: wrap('38;5;190'),
  };
}

export function toolHint(call: ToolCall): string {
  const args = call.arguments ?? {};
  const pathArg = typeof args.path === 'string' ? args.path : '';
  switch (call.name) {
    case 'run_command':
      return truncate(String(args.command ?? '').replace(/\s+/g, ' '), 88, '…');
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'delete_file':
    case 'list_files':
    case 'grep':
    case 'view_image':
    case 'listen_audio':
    case 'watch_video':
      return [pathArg || '.', args.pattern ? `/${String(args.pattern)}/` : '', args.include ? String(args.include) : ''].filter(Boolean).join(' · ');
    case 'git':
    case 'git_commit':
      return [String(args.action ?? ''), String(args.file ?? ''), String(args.message ?? '')].filter(Boolean).join(' · ');
    case 'fetch_url':
      return truncate(String(args.url ?? ''), 88, '…');
    case 'web_search':
      return truncate(String(args.query ?? ''), 88, '…');
    case 'spawn_agent':
      return truncate(String(args.title || args.task || '').split('\n')[0], 80, '…');
    case 'load_skill':
      return String(args.name ?? '');
    case 'search_extensions':
      return String(args.query ?? args.kind ?? '');
    case 'install_extension':
      return truncate(String(args.item_id ?? args.source ?? args.id ?? ''), 88, '…');
    case 'create_extension':
      return String(args.name ?? args.id ?? '');
    case 'refresh_extensions':
      return String(args.server_id ?? '');
    case 'update_plan':
      return `${Array.isArray(args.items) ? args.items.length : 0} шагов`;
    default:
      return truncate(JSON.stringify(args), 86, '…');
  }
}

const TOOL_LABELS: Record<string, string> = {
  search_extensions: 'Поиск расширений',
  install_extension: 'Установка расширения',
  create_extension: 'Создание расширения',
  refresh_extensions: 'Обновление расширений',
  read_file: 'Чтение',
  write_file: 'Запись',
  edit_file: 'Правка',
  delete_file: 'Удаление',
  list_files: 'Файлы',
  grep: 'Поиск',
  run_command: 'Команда',
  git: 'Git',
  git_commit: 'Коммит',
  fetch_url: 'Веб',
  web_search: 'Поиск в вебе',
  view_image: 'Изображение',
  listen_audio: 'Аудио',
  watch_video: 'Видео',
  update_plan: 'План',
  load_skill: 'Навык',
  spawn_agent: 'Субагент',
  wait_agent: 'Отчёты субагентов',
};

export class TerminalRenderer {
  readonly palette: Palette;
  private currentMessage = '';
  private inText = false;
  private inReasoning = false;
  private sawErrorText = false;
  private printedAnything = false;
  toolDurations = new Map<string, number>();
  planItems: Array<{ title: string; status: string }> = [];
  notices: Array<{ message: string; level?: string }> = [];
  private out: NodeJS.WriteStream;

  constructor(palette: Palette, out: NodeJS.WriteStream = process.stdout) {
    this.palette = palette;
    this.out = out;
  }

  private write(text: string): void {
    this.out.write(text);
  }

  private breakLine(): void {
    if (this.inText || this.inReasoning) {
      this.write('\n');
      this.inText = false;
      this.inReasoning = false;
    }
  }

  onEvent(event: AgentEvent): void {
    const c = this.palette;
    switch (event.type) {
      case 'message_start': {
        this.breakLine();
        this.currentMessage = '';
        this.sawErrorText = false;
        break;
      }
      case 'reasoning_delta': {
        if (!this.inReasoning) {
          this.breakLine();
          this.write(c.dim('  ✧ '));
          this.inReasoning = true;
        }
        this.write(c.dim(event.delta));
        break;
      }
      case 'text_delta': {
        if (this.inReasoning) {
          this.write('\n');
          this.inReasoning = false;
        }
        if (!this.inText) {
          this.write(c.lime('◆ ') + '');
          this.inText = true;
        }
        this.currentMessage += event.delta;
        if (this.currentMessage.trimStart().startsWith('⚠️')) this.sawErrorText = true;
        this.write(event.delta);
        this.printedAnything = true;
        break;
      }
      case 'tool_start': {
        this.breakLine();
        const label = TOOL_LABELS[event.call.name] ?? event.call.name;
        this.write(`${c.dim('  ⚒')} ${c.bold(label)} ${c.dim(toolHint(event.call))}${event.approvalRequired ? c.yellow('  · нужно подтверждение') : ''}\n`);
        this.printedAnything = true;
        break;
      }
      case 'tool_end': {
        const ok = event.result.ok;
        const symbol = ok ? c.green('✓') : c.red('✗');
        const label = event.result.summary || (ok ? 'Готово' : truncate(event.result.output.split('\n')[0] ?? 'Ошибка', 90, '…'));
        const dur = event.result.durationMs ? ` ${c.dim(`· ${formatDuration(event.result.durationMs)}`)}` : '';
        this.write(`    ${symbol} ${label}${dur}\n`);
        if (!ok && event.result.summary) {
          const firstLine = event.result.output.split('\n')[0] ?? '';
          if (firstLine && firstLine !== event.result.summary) this.write(c.dim(`      ${truncate(firstLine, 110, '…')}\n`));
        }
        break;
      }
      case 'plan': {
        this.planItems = event.items.map((i) => ({ title: i.title, status: i.status }));
        break;
      }
      case 'subagent_status': {
        this.breakLine();
        const { title, model, status } = event.subagent;
        const labels = { running: 'в работе', done: 'готово', failed: 'ошибка', cancelled: 'прерван' };
        this.write(c.dim(`  Субагент ${title} (${model}) · ${labels[status]}\n`));
        break;
      }
      case 'approval_required': {
        this.breakLine();
        break;
      }
      case 'notice': {
        this.breakLine();
        const icon = event.level === 'error' ? c.red('!') : event.level === 'warn' ? c.yellow('!') : c.dim('i');
        this.write(c.dim(`  ${icon} ${event.message}\n`));
        this.notices.push({ message: event.message, level: event.level });
        break;
      }
      case 'error': {
        if (!this.sawErrorText) {
          this.breakLine();
          this.write(`${c.red('✗ Ошибка:')} ${event.message}\n`);
        }
        break;
      }
      case 'title':
      case 'usage':
      case 'run_start':
      case 'message_end':
      case 'session_created':
      case 'extensions_changed':
      case 'approval_resolved':
      case 'done':
        break;
    }
  }

  finish(): void {
    this.breakLine();
  }

  get hasOutput(): boolean {
    return this.printedAnything;
  }
}

export function printApproval(palette: Palette, request: ApprovalRequest): void {
  const c = palette;
  const out = process.stdout;
  out.write(`\n${c.yellow('◆')} ${c.bold(request.title)}\n`);
  if (request.subagent) out.write(c.dim(`  Субагент: ${request.subagent.title}\n`));
  const lines = request.detail.split(/\r?\n/);
  const max = 70;
  const shown = lines.length > max ? [...lines.slice(0, max), `… ещё ${lines.length - max} строк`] : lines;
  for (const line of shown) {
    const colored = line.startsWith('+') && !line.startsWith('+++') ? c.green(line)
      : line.startsWith('-') && !line.startsWith('---') ? c.red(line)
      : line.startsWith('@@') ? c.cyan(line)
      : c.dim(line);
    out.write(`  ${colored}\n`);
  }
}

export function renderMarkdownLite(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
}
