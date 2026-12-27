import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, CircleCheck, CircleSlash, CircleX, Loader2, Users, X } from 'lucide-react';
import type { SubagentActivity } from '../../core/types';
import { useI18n } from '../lib/i18n';
import { useAppStore } from '../store/useAppStore';
import { toolTitle } from './ToolCard';

function flattenAgents(agent: SubagentActivity): SubagentActivity[] {
  return [
    agent,
    ...(agent.children ?? []).flatMap(flattenAgents),
  ];
}

const statusIcons = {
  running: Loader2,
  waiting: Loader2,
  done: CircleCheck,
  failed: CircleX,
  cancelled: CircleSlash,
};

export function SubagentsButton() {
  const { t, locale } = useI18n();
  const messages = useAppStore((s) => s.messages);
  const approvals = useAppStore((s) => s.pendingApprovals);
  const streaming = useAppStore((s) => s.streaming);
  const resumeSubagent = useAppStore((s) => s.resumeSubagent);
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const agents = useMemo(() => messages.flatMap(({ toolResult }) => toolResult?.subagent ? flattenAgents(toolResult.subagent) : []).reverse(), [messages]);
  const running = agents.filter((agent) => agent.status === 'running');
  const finished = agents.filter((agent) => agent.status !== 'running');
  const selected = agents.find((agent) => agent.id === selectedId);
  const waitingIds = new Set(approvals.map((approval) => approval.subagent?.id));

  function close() {
    setOpen(false);
    setSelectedId(undefined);
    trigger.current?.focus();
  }

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) {
        setOpen(false);
        setSelectedId(undefined);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);

  useEffect(() => {
    if (open) heading.current?.focus();
  }, [open, selected?.id]);

  function statusOf(agent: SubagentActivity) {
    return agent.status === 'running' && waitingIds.has(agent.id) ? 'waiting' : agent.status;
  }

  function renderGroup(label: string, group: SubagentActivity[]) {
    if (group.length === 0) return null;
    return (
      <section className="subagent-group" aria-label={label}>
        <h3>{label}</h3>
        <ul className="subagent-list">
          {group.map((agent) => {
            const status = statusOf(agent);
            const Icon = statusIcons[status];
            return (
              <li key={agent.id}>
                <button type="button" className="subagent-row" onClick={() => setSelectedId(agent.id)}>
                  <Icon size={16} className={status === 'running' ? 'spin' : ''} data-status={status} />
                  <span className="subagent-row-text">
                    <strong>{agent.title}</strong>
                    <span>{agent.model} · {t(`subagents.${status}`)}</span>
                  </span>
                  <ChevronRight className="subagent-row-arrow" size={15} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    );
  }

  return (
    <div className="subagents-control" ref={root}>
      <button
        ref={trigger}
        type="button"
        className={`icon-btn subagents-trigger ${open ? 'is-active' : ''}`}
        aria-label={t('subagents.title')}
        title={t('subagents.title')}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? 'subagents-popover' : undefined}
        onClick={() => open ? close() : setOpen(true)}
      >
        <Users size={16} aria-hidden="true" />
        <span className="subagents-trigger-label">{t('subagents.title')}</span>
        {running.length > 0 && <span className="subagents-count" aria-hidden="true">{running.length}</span>}
      </button>
      {open && (
        <div className="subagents-popover" id="subagents-popover" role="dialog" aria-labelledby="subagents-heading">
          <header className="subagents-header">
            {selected && (
              <button type="button" className="icon-btn" onClick={() => setSelectedId(undefined)} aria-label={t('subagents.back')}>
                <ArrowLeft size={16} />
              </button>
            )}
            <h2 id="subagents-heading" ref={heading} tabIndex={-1}>{selected?.title ?? t('subagents.title')}</h2>
            <button type="button" className="icon-btn" onClick={close} aria-label={t('subagents.close')}>
              <X size={16} />
            </button>
          </header>
          <div className="subagents-body" key={selected?.id ?? 'list'}>
            {selected ? (
              <div className="subagent-detail">
                <div className="subagent-meta">
                  <span data-status={statusOf(selected)} role="status">{t(`subagents.${statusOf(selected)}`)}</span>
                  <span>{selected.profile} / {selected.model}</span>
                </div>
                {selected.resumable && messages.some(({ toolResult }) => toolResult?.subagent?.id === selected.id) && (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={streaming}
                    onClick={() => resumeSubagent(selected.id, selected.title)}>
                    {locale === 'en' ? 'Resume subagent' : 'Возобновить субагента'}
                  </button>
                )}
                {selected.task && <section><h3>{t('subagents.task')}</h3><p>{selected.task}</p></section>}
                {!!selected.steps?.length && (
                  <section>
                    <h3>{t('subagents.activity')}</h3>
                    <ul className="subagent-steps">
                      {selected.steps.map((step) => {
                        if (step.kind === 'message') return <li key={step.id} className="subagent-step-message">{step.text}</li>;
                        const status = step.status === 'running' && selected.status !== 'running' ? 'cancelled' : step.status;
                        const Icon = statusIcons[status];
                        return (
                          <li key={step.id} className="subagent-step-tool">
                            <Icon size={14} className={status === 'running' ? 'spin' : ''} data-status={status} aria-label={t(`subagents.${status}`)} />
                            <span>{toolTitle(step.name, locale)}{step.target && <code>{step.target}</code>}</span>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                )}
                {selected.report && <section><h3>{t('subagents.report')}</h3><p>{selected.report}</p></section>}
              </div>
            ) : (
              <>
                {agents.length === 0 && <p className="subagents-empty">{t('subagents.empty')}</p>}
                {renderGroup(t('subagents.active'), running)}
                {renderGroup(t('subagents.finished'), finished)}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
