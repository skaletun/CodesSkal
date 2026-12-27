import { useState } from 'react';
import {
  AudioLines,
  BookOpenCheck,
  Check,
  ChevronDown,
  CircleSlash,
  Download,
  FilePenLine,
  FilePlus2,
  FileSearch,
  FileText,
  GitBranch,
  GitCommitHorizontal,
  Globe2,
  Image as ImageIcon,
  ListChecks,
  Monitor,
  Plug,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  Users,
  Video,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { ChatMessage, ToolCall, ToolResult } from '../../core/types';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { truncateText } from '../lib/text';
import { DiffView } from './DiffView';
import { ComputerUseActivity } from './ComputerUseActivity';

export type ToolStatus = 'running' | 'done' | 'rejected';

const TOOL_ICONS: Record<string, LucideIcon> = {
  read_file: FileText,
  write_file: FilePlus2,
  edit_file: FilePenLine,
  delete_file: Trash2,
  list_files: FileSearch,
  grep: Search,
  run_command: Terminal,
  computer_use: Monitor,
  git: GitBranch,
  git_commit: GitCommitHorizontal,
  fetch_url: Globe2,
  web_search: Search,
  deep_check: BookOpenCheck,
  view_image: ImageIcon,
  listen_audio: AudioLines,
  watch_video: Video,
  update_plan: ListChecks,
  load_skill: BookOpenCheck,
  spawn_agent: Users,
  wait_agent: Users,
  search_extensions: Search,
  install_extension: Plug,
  create_extension: FilePlus2,
  refresh_extensions: RefreshCw,
};

const TOOL_LABELS: Record<string, [string, string]> = {
  read_file: ['Чтение файла', 'Read file'],
  write_file: ['Запись файла', 'Write file'],
  edit_file: ['Точечная правка', 'Edit file'],
  delete_file: ['Удаление файла', 'Delete file'],
  list_files: ['Просмотр файлов', 'List files'],
  grep: ['Поиск по коду', 'Search code'],
  run_command: ['Команда в терминале', 'Run command'],
  computer_use: ['ComputerUse', 'ComputerUse'],
  git: ['Git', 'Git'],
  git_commit: ['Коммит', 'Commit'],
  fetch_url: ['Веб-страница', 'Fetch URL'],
  web_search: ['Веб-поиск', 'Web search'],
  deep_check: ['DeepCheck', 'DeepCheck'],
  view_image: ['Просмотр изображения', 'View image'],
  listen_audio: ['Прослушивание аудио', 'Listen to audio'],
  watch_video: ['Просмотр видео', 'Watch video'],
  update_plan: ['План работы', 'Update plan'],
  load_skill: ['Навык', 'Load skill'],
  spawn_agent: ['Субагент', 'Subagent'],
  wait_agent: ['Отчёты субагентов', 'Subagent reports'],
  search_extensions: ['Поиск расширений', 'Find extensions'],
  install_extension: ['Установка расширения', 'Install extension'],
  create_extension: ['Создание расширения', 'Create extension'],
  refresh_extensions: ['Обновление расширений', 'Reload extensions'],
};

export function toolTitle(name: string, locale: 'ru' | 'en'): string {
  if (TOOL_LABELS[name]) return TOOL_LABELS[name][locale === 'en' ? 1 : 0];
  if (name.startsWith('mcp__')) {
    const parts = name.split('__');
    return `MCP · ${parts.slice(2).join('__') || parts[1] || name}`;
  }
  return name;
}

export function toolIcon(name: string): LucideIcon {
  if (TOOL_ICONS[name]) return TOOL_ICONS[name];
  if (name.startsWith('mcp__')) return Plug;
  return Terminal;
}

export function toolArgHint(name: string, args: Record<string, unknown> | undefined, locale: 'ru' | 'en'): string {
  if (!args) return '';
  const s = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : '');
  if (name === 'run_command') return truncateText(s('command').replace(/\s+/g, ' '), 120, '…');
  if (name === 'read_file' || name === 'write_file' || name === 'edit_file' || name === 'delete_file' || name === 'view_image' || name === 'listen_audio' || name === 'watch_video') {
    return s('path') || '—';
  }
  if (name === 'list_files') return s('path') || '.';
  if (name === 'grep') return `/${s('pattern')}/${s('include') ? ` · ${s('include')}` : ''}`;
  if (name === 'git' || name === 'git_commit') return [s('action'), s('file'), s('message')].filter(Boolean).join(' · ');
  if (name === 'fetch_url') return truncateText(s('url'), 100, '…');
  if (name === 'web_search') return truncateText(s('query'), 100, '…');
  if (name === 'deep_check') return truncateText(s('topic'), 100, '…');
  if (name === 'load_skill') return s('name');
  if (name === 'search_extensions') return s('query') || s('kind');
  if (name === 'install_extension') return truncateText(s('item_id') || s('source') || s('id'), 120, '…');
  if (name === 'create_extension') return s('name') || s('id');
  if (name === 'refresh_extensions') return s('server_id');
  if (name === 'spawn_agent') return truncateText((s('title') || s('task')).split('\n')[0], 100, '…');
  if (name === 'update_plan') return `${Array.isArray(args.items) ? args.items.length : 0} ${locale === 'en' ? 'steps' : 'шагов'}`;
  return truncateText(JSON.stringify(args), 110, '…');
}

interface ToolCardProps {
  toolName: string;
  args?: Record<string, unknown>;
  result?: ToolResult;
  status: ToolStatus;
  message?: ChatMessage;
  live?: boolean;
  progress?: string;
  approvalRequired?: boolean;
}

export function ToolCard(props: ToolCardProps) {
  if (props.toolName === 'computer_use') return <ComputerUseActivity {...props} />;
  return <StandardToolCard {...props} />;
}

function StandardToolCard({ toolName, args, result, status, live = false, progress }: ToolCardProps) {
  const { t, locale } = useI18n();
  const prefs = useAppStore((s) => s.prefs);
  const subagent = result?.subagent;
  const subagentStatus = subagent?.status;
  const failed = subagentStatus === 'failed' || (result ? !result.ok && status !== 'rejected' : false);
  const rejected = status === 'rejected' || (!!result?.summary && /отклонено пользователем/i.test(result.summary));
  const running = status === 'running' || subagentStatus === 'running';
  const [open, setOpen] = useState<boolean>(false);
  const Icon = toolIcon(toolName);
  const title = toolTitle(toolName, locale);
  const hint = toolArgHint(toolName, args, locale);
  const subagentLabels = locale === 'en'
    ? { running: 'Working', done: 'Completed', failed: 'Failed', cancelled: 'Interrupted' }
    : { running: 'В работе', done: 'Завершил работу', failed: 'Ошибка', cancelled: 'Прерван' };
  const summary = subagentStatus ? subagentLabels[subagentStatus] : result?.summary || (running ? progress || t('chat.toolRunning') : failed ? t('chat.toolFailed') : rejected ? t('chat.toolRejected') : t('chat.toolDone'));
  const duration = result?.durationMs ? `${result.durationMs < 1000 ? `${Math.round(result.durationMs)} мс` : `${(result.durationMs / 1000).toFixed(result.durationMs < 10_000 ? 1 : 0)} с`}` : '';
  const hasDetails = !!(args || result);

  const outputText = subagent?.report || result?.output || '';
  const hasDiff = !!result?.diff;

  return (
    <div className={`tool-card ${running ? 'is-running' : ''} ${failed ? 'is-failed' : ''} ${rejected ? 'is-rejected' : ''} ${open ? 'is-open' : ''}`} data-tool={toolName} data-subagent-status={subagentStatus}>
      <button
        type="button"
        className="tool-head"
        onClick={() => hasDetails && setOpen((v) => !v)}
        aria-expanded={hasDetails ? open : undefined}
      >
        <span className="tool-icon"><Icon size={15} /></span>
        <span className="tool-main">
          <span className="tool-title-row">
            <span className="tool-title">{title}</span>
            {(subagent?.title || hint) && <code className="tool-hint" title={subagent?.title || hint}>{subagent?.title || hint}</code>}
          </span>
          <span className="tool-sub">
            {running ? (
              <><span className="tool-spinner" aria-hidden="true" /><span role={progress ? 'status' : undefined}>{summary}</span></>
            ) : failed ? (
              <><X size={12} /> <span>{summary}</span></>
            ) : rejected || subagentStatus === 'cancelled' ? (
              <><CircleSlash size={12} /> <span>{summary}</span></>
            ) : (
              <><Check size={12} /> <span>{summary}</span></>
            )}
            {duration && <span className="tool-duration">· {duration}</span>}
            {subagent && <code className="tool-hint" title={`${subagent.profile} / ${subagent.model}`}>{subagent.profile} / {subagent.model}</code>}
            {live && <span className="tool-live-note">· live</span>}
          </span>
        </span>
        {hasDetails && <ChevronDown size={15} className="tool-chevron" aria-hidden="true" />}
      </button>
      {result?.deepCheck && (
        <div className="deepcheck-report-row">
          <span>{locale === 'en'
            ? `Sources read: ${result.deepCheck.pagesRead} · Images reviewed: ${result.deepCheck.imagesReviewed}`
            : `Прочитано источников: ${result.deepCheck.pagesRead} · Рассмотрено фото: ${result.deepCheck.imagesReviewed}`}</span>
          <a className="btn btn-secondary btn-sm" href={`/api/deepcheck/reports/${encodeURIComponent(result.deepCheck.id)}`} download>
            <Download size={14} /> {locale === 'en' ? 'Download report' : 'Скачать отчёт'}
          </a>
        </div>
      )}
      {open && hasDetails && (
        <div className="tool-body">
          {prefs.showToolArgs && args && (
            <div className="tool-section">
              <div className="tool-section-label">{t('chat.args')}</div>
              <pre className="tool-args">{JSON.stringify(args, null, 2)}</pre>
            </div>
          )}
          {running && <div className="tool-running-line"><span className="tool-spinner" /> {t('chat.toolRunning')}…</div>}
          {!running && hasDiff && (
            <div className="tool-section">
              <DiffView diff={result!.diff!} maxLines={180} compact />
            </div>
          )}
          {!running && outputText && (!hasDiff || failed || rejected) && (
            <div className="tool-section">
              {hasDiff && <div className="tool-section-label">{t('chat.result')}</div>}
              <pre className="tool-output">{truncateText(outputText, 9000, '\n… [вывод сокращён в карточке]')}</pre>
            </div>
          )}
          {!running && !outputText && !hasDiff && (
            <div className="tool-empty">{rejected ? t('chat.toolRejected') : t('chat.noResult')}</div>
          )}
        </div>
      )}
    </div>
  );
}
