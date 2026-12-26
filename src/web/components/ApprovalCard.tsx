import { Check, CheckCheck, ShieldAlert, X } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';

export function ApprovalCard() {
  const { t, locale } = useI18n();
  const pending = useAppStore((s) => s.pendingApprovals);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const busyId = useAppStore((s) => s.approvalBusyId);
  const respond = useAppStore((s) => s.respondApproval);
  if (!pending.length) return null;
  const request = pending[0];
  const isSubagent = !!request.subagent || (!!activeSessionId && !!request.sessionId && request.sessionId !== activeSessionId);
  const approvalLabel = isSubagent ? (locale === 'en' ? 'Subagent approval' : 'Подтверждение для субагента') : t('chat.approval');
  const approvalHint = isSubagent ? (locale === 'en' ? 'The subagent is waiting for your decision.' : 'Субагент ждёт вашего решения.') : t('chat.approvalHint');
  const busy = busyId === request.id;
  const lines = request.detail.split(/\r?\n/);
  const shown = lines.length > 60 ? [...lines.slice(0, 60), `… ещё ${lines.length - 60} строк`] : lines;
  return (
    <section className="approval-card" aria-live="assertive" aria-label={approvalLabel}>
      <div className="approval-accent" aria-hidden="true" />
      <header className="approval-head">
        <span className="approval-shield"><ShieldAlert size={17} /></span>
        <div className="approval-head-text">
          <div className="approval-kicker">
            {approvalLabel}
            {request.subagent && <span> · {request.subagent.title}</span>}
            {pending.length > 1 && <span className="approval-queue">{t('chat.approvalQueue', { current: 1, total: pending.length })}</span>}
          </div>
          <h3 className="approval-title">{request.title}</h3>
        </div>
        <span className="approval-tool">{request.tool}</span>
      </header>
      <pre className="approval-detail" tabIndex={0}>
        {shown.map((line, index) => {
          const cls = line.startsWith('+') && !line.startsWith('+++') ? 'is-add' : line.startsWith('-') && !line.startsWith('---') ? 'is-del' : line.startsWith('@@') ? 'is-hunk' : line.startsWith('…') ? 'is-muted' : '';
          return <span key={index} className={`approval-line ${cls}`}>{line || ' '}{'\n'}</span>;
        })}
      </pre>
      <footer className="approval-foot">
          <span className="approval-hint">{approvalHint}</span>
        <div className="approval-actions">
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void respond(request.id, false, false)}>
            <X size={14} /> {t('chat.reject')}
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void respond(request.id, true, false)}>
            <Check size={14} /> {t('chat.allowOnce')}
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void respond(request.id, true, true)}>
            <CheckCheck size={14} /> {t('chat.allowAlways')}
          </button>
        </div>
      </footer>
    </section>
  );
}
