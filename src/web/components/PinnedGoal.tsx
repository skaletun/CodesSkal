import { Check, CirclePause, CirclePlay, Flag, Pause, Play, Square, Target, Trash2, TriangleAlert } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';

/**
 * Pinned session goal (set with /goal <objective>). Lives above the task plan and composer,
 * survives reloads through session.meta.goal, and exposes pause / resume / done / clear.
 */
export function PinnedGoal() {
  const { locale } = useI18n();
  const en = locale === 'en';
  const goal = useAppStore((s) => s.session?.meta.goal);
  const streaming = useAppStore((s) => s.streaming);
  const updateGoal = useAppStore((s) => s.updateGoal);
  const clearGoal = useAppStore((s) => s.clearGoal);
  if (!goal) return null;
  const working = goal.status === 'active' && streaming;
  const canResume = goal.status === 'paused' || goal.status === 'blocked' || (goal.status === 'active' && !streaming);
  const statusLabel = { active: working ? (en ? 'in progress' : 'в работе') : (en ? 'waiting to continue' : 'ждёт продолжения'), paused: en ? 'paused' : 'на паузе', done: en ? 'done' : 'выполнена', blocked: en ? 'blocked' : 'заблокирована' }[goal.status];
  const StatusIcon = goal.status === 'done' ? Check : goal.status === 'paused' ? CirclePause : goal.status === 'blocked' ? TriangleAlert : CirclePlay;
  return (
    <section className={`pinned-goal is-${goal.status}`} aria-label={en ? 'Session goal' : 'Цель сессии'}>
      <span className="pinned-goal-icon"><Target size={16} aria-hidden="true" /></span>
      <div className="pinned-goal-main">
        <div className="pinned-goal-head">
          <span className="pinned-goal-label">{en ? 'Goal' : 'Цель'}</span>
          <span className="pinned-goal-status"><StatusIcon size={12} /> {statusLabel}</span>
          {working && <span className="pinned-goal-running"><i />{en ? 'agent is working' : 'агент работает'}</span>}
        </div>
        <p className="pinned-goal-text">{goal.text}</p>
        {goal.note && <p className="pinned-goal-note"><Flag size={12} /> {goal.note}</p>}
      </div>
      <div className="pinned-goal-actions">
        {goal.status === 'active' && (
          <button type="button" className="goal-btn" onClick={() => void updateGoal('paused')} title={en ? 'Pause goal' : 'Приостановить цель'}><Pause size={13} /> {en ? 'Pause' : 'Пауза'}</button>
        )}
        {canResume && (
          <button type="button" className="goal-btn" onClick={() => void updateGoal('active')} title={en ? 'Resume goal' : 'Продолжить цель'}><Play size={13} /> {en ? 'Resume' : 'Продолжить'}</button>
        )}
        {goal.status !== 'done' && (
          <button type="button" className="goal-btn is-done" onClick={() => void updateGoal('done')} title={en ? 'Mark goal completed' : 'Отметить цель выполненной'}><Square size={12} fill="currentColor" /> {en ? 'Done' : 'Выполнено'}</button>
        )}
        <button type="button" className="goal-btn is-icon" onClick={() => void clearGoal()} aria-label={en ? 'Clear goal' : 'Убрать цель'} title={en ? 'Clear goal' : 'Убрать цель'}><Trash2 size={14} /></button>
      </div>
    </section>
  );
}
