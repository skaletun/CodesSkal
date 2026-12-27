import { AlertCircle, ChevronDown, CircleSlash, Monitor } from 'lucide-react';
import type { ImagePart, ToolResult } from '../../core/types';
import { mediaUrl } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { truncateText } from '../lib/text';
import type { ToolStatus } from './ToolCard';

export function computerUseImage(result?: ToolResult): ImagePart | undefined {
  return result?.media?.find((part): part is ImagePart => part.type === 'image' && !!(part.path || part.dataUrl));
}

function namedItems(data: unknown, key: 'name' | 'title'): string[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap((item) => typeof item?.[key] === 'string' && item[key].trim() ? [item[key] as string] : []);
}

export function ComputerUseActivity({ args, result, status, progress, approvalRequired }: {
  args?: Record<string, unknown>;
  result?: ToolResult;
  status: ToolStatus;
  progress?: string;
  approvalRequired?: boolean;
}) {
  const { t } = useI18n();
  const meta = result?.metadata;
  const running = status === 'running';
  const rejected = status === 'rejected' || /отклонено пользователем/i.test(result?.summary ?? '');
  const cancelled = meta?.cancelled === true || result?.summary === 'Отменено';
  const failed = result?.ok === false && !rejected && !cancelled;
  const window = meta?.window;
  const title = window && typeof window === 'object' && 'title' in window && typeof window.title === 'string'
    ? window.title
    : undefined;
  const operation = meta?.operation ?? args?.operation;
  const mode = meta?.mode ?? args?.mode;
  const windows = namedItems(meta?.windows, 'title');
  const elements = namedItems(meta?.elements, 'name');
  const image = computerUseImage(result);
  const imageSrc = image?.dataUrl || (image?.path ? mediaUrl(image.path) : undefined);
  const requested = typeof meta?.requested === 'number' ? meta.requested : 0;
  const executed = typeof meta?.executed === 'number' ? meta.executed : 0;
  const count = requested > 0 && mode !== 'dry-run' && mode !== 'guide'
    ? t('chat.computer.steps', { executed, requested })
    : '';
  const issues = [...new Set([meta?.error, meta?.captureError, meta?.inspectionError]
    .filter((item): item is string => typeof item === 'string' && item.length > 0))];
  if (failed && !issues.length && result?.output) issues.push(result.output.replace(/^ComputerUse:\s*/i, ''));

  let label = t('chat.toolDone');
  if (running) label = progress || t(approvalRequired ? 'chat.computer.approval' : 'chat.computer.start');
  else if (rejected) label = t('chat.toolRejected');
  else if (cancelled) label = t('chat.computer.cancelled');
  else if (failed) label = t('chat.toolFailed');
  else if (operation === 'windows' || Array.isArray(meta?.windows)) label = t('chat.computer.windows', { count: windows.length });
  else if (requested > 0 && mode === 'dry-run') label = t('chat.computer.preview', { count: requested });
  else if (requested > 0 && mode === 'guide') label = t('chat.computer.guide', { count: requested });
  else if (count) label = count;
  else if (operation === 'inspect') label = t('chat.computer.inspected');
  else if (image) label = t('chat.computer.captured');
  else if (meta?.focusedWindow === true || args?.focus_window === true && meta?.mode === 'act') label = t('chat.computer.focused');

  const hasDetails = !!image || windows.length > 0 || elements.length > 0;
  const state = running ? 'running' : failed ? 'failed' : cancelled || rejected ? 'interrupted' : issues.length ? 'warning' : 'done';
  const icon = running ? <span className="tool-spinner" /> : failed || issues.length ? <AlertCircle size={15} />
    : cancelled || rejected ? <CircleSlash size={15} /> : <Monitor size={15} />;
  const line = (
    <>
      <span className="computer-activity-icon" aria-hidden="true">{icon}</span>
      <span className="computer-activity-label" role={running ? 'status' : undefined}>
        {label}
        {title && <span className="computer-activity-window"> · {title}</span>}
        {count && count !== label && <span className="computer-activity-window"> · {count}</span>}
      </span>
      {hasDetails && <ChevronDown size={14} className="computer-activity-chevron" aria-hidden="true" />}
    </>
  );
  const issuesView = issues.map((issue) => (
    <p className="computer-activity-issue" key={issue}>{truncateText(issue, 420, '…')}</p>
  ));
  const name = t('settings.nav.computer');

  return (
    <div className="computer-activity" data-tool="computer_use" data-status={state} aria-label={name} role="group">
      {hasDetails ? (
        <details>
          <summary className="computer-activity-line">{line}</summary>
          <div className="computer-activity-details">
            {imageSrc && <img src={imageSrc} alt={title || image?.alt || t('chat.computer.captured')} loading="lazy" />}
            {(windows.length > 0 || elements.length > 0) && (
              <ul>{[...windows, ...elements].map((item, index) => <li key={index}>{item}</li>)}</ul>
            )}
          </div>
        </details>
      ) : <div className="computer-activity-line">{line}</div>}
      {issuesView}
    </div>
  );
}
