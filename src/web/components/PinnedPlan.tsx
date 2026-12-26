import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Circle, ListChecks, Loader2 } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';

/**
 * Codex-style task plan pinned directly above the composer. It stays attached to the
 * input while the conversation scrolls, highlights the current step and can be collapsed
 * to a one-line progress strip. Plan state comes from update_plan events and session.meta.
 */
export function PinnedPlan() {
  const { locale } = useI18n();
  const plan = useAppStore((s) => s.plan);
  const streaming = useAppStore((s) => s.streaming);
  const [collapsed, setCollapsed] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  const activeId = streaming ? plan.find((item) => item.status === 'in_progress')?.id : undefined;
  const done = plan.filter((item) => item.status === 'done').length;
  const active = plan.find((item) => item.status === 'in_progress') || plan.find((item) => item.status === 'pending');
  const progress = plan.length ? done / plan.length : 0;
  const en = locale === 'en';

  useEffect(() => {
    if (collapsed || !activeId || !listRef.current) return;
    const row = listRef.current.querySelector<HTMLElement>(`[data-plan-id="${CSS.escape(activeId)}"]`);
    if (row) row.scrollIntoView({ block: 'nearest' });
  }, [activeId, collapsed]);

  // A completed plan stays visible until a new plan replaces it, but starts collapsed on reload.
  useEffect(() => {
    if (plan.length === 0) setCollapsed(false);
  }, [plan.length]);

  if (!plan.length) return null;
  return (
    <section className={`pinned-plan ${collapsed ? 'is-collapsed' : ''}`} aria-label={en ? 'Task plan' : 'План задачи'}>
      <div className="pinned-plan-head">
        <span className="pinned-plan-title"><ListChecks size={15} aria-hidden="true" /><span>{en ? 'Plan' : 'План'}</span><em>{done}/{plan.length}</em></span>
        {active && <span className="pinned-plan-active">{!streaming && (en ? 'Remaining · ' : 'Осталось · ')}{active.title}</span>}
        {!active && <span className="pinned-plan-active is-complete">{en ? 'All steps completed' : 'Все шаги выполнены'}</span>}
        <span className="pinned-plan-progress" aria-hidden="true"><i style={{ width: `${Math.round(progress * 100)}%` }} /></span>
        <button type="button" className="pinned-plan-toggle" onClick={() => setCollapsed((value) => !value)} aria-expanded={!collapsed} aria-label={collapsed ? (en ? 'Expand plan' : 'Развернуть план') : (en ? 'Collapse plan' : 'Свернуть план')} title={collapsed ? (en ? 'Expand plan' : 'Развернуть план') : (en ? 'Collapse plan' : 'Свернуть план')}>
          {collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
      </div>
      {!collapsed && (
        <ol className="pinned-plan-list" ref={listRef}>
          {plan.map((item, index) => {
            const working = streaming && item.status === 'in_progress';
            const status = !streaming && item.status === 'in_progress' ? 'pending' : item.status;
            return (
              <li key={item.id} data-plan-id={item.id} className={`pinned-plan-item is-${status}`}>
                <span className="pinned-plan-marker" aria-hidden="true">
                  {item.status === 'done' ? <Check size={13} /> : working ? <Loader2 size={13} className="spin" /> : <Circle size={11} />}
                </span>
                <span className="pinned-plan-step">{String(index + 1).padStart(2, '0')}</span>
                <span className="pinned-plan-text">{item.title}</span>
                {working && <span className="pinned-plan-state">{en ? 'in progress' : 'в работе'}</span>}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
