/** Presentational primitives of the SkalDeep studio. */
import { memo, useState } from 'react';
import { Brain, ChevronDown, Circle, Eye, Loader2, Pause, ShieldAlert, Square, Check, AudioLines, Gauge } from 'lucide-react';
import type { SkalDeepAction, SkalDeepMemoryEntry, SkalDeepState, SkalDeepStatus, SkalDeepStep } from '../../../core/types';
import { useI18n } from '../../lib/i18n';

const STATUS_ICONS: Record<SkalDeepStatus, typeof Circle> = {
  idle: Circle, running: Loader2, paused: Pause, awaiting_approval: ShieldAlert, watching: Eye, done: Check, stopped: Square, error: Eye,
};
export { STATUS_ICONS };

export function activityLabel(activity: string | undefined, en: boolean): string {
  switch (activity) {
    case 'observing': return en ? 'Looking at the screen' : 'Смотрю на экран';
    case 'planning': return en ? 'Thinking' : 'Думаю';
    case 'acting': return en ? 'Acting' : 'Действую';
    case 'waiting': return en ? 'Waiting for you' : 'Жду вас';
    case 'verifying': return en ? 'Checking result' : 'Проверяю результат';
    case 'recovering': return en ? 'Recovering' : 'Восстанавливаюсь';
    case 'speaking': return en ? 'Speaking' : 'Говорит · ввод на паузе';
    case 'guiding': return en ? 'Guiding' : 'Подсказываю';
    default: return en ? 'Working' : 'Работаю';
  }
}

export function formatClock(iso: string | undefined, locale: string): string {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString(locale === 'en' ? 'en-US' : 'ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** Live activity chip + optional input-pause indicator shown in the stage header. */
export function ActivityChip({ state, locale }: { state: SkalDeepState | null; locale: string }) {
  const en = locale === 'en';
  const activity = state?.activity;
  if (!activity || activity === 'idle') return null;
  return (
    <span className={`deep-activity-chip activity-${activity}`} title={state?.notice || ''}>
      <span className="activity-pip" aria-hidden="true" />
      {activityLabel(activity, en)}
    </span>
  );
}

/** A single timeline step with expandable thought, policy badge, risk and screen outcome. */
export const StepCard = memo(function StepCard({ step }: { step: SkalDeepStep }) {
  const { locale, t } = useI18n();
  const [showThought, setShowThought] = useState(false);
  const en = locale === 'en';
  const finished = step.actions.some((a) => a.type === 'finish');
  return (
    <article className={`deep-step ${step.error ? 'has-error' : ''} ${finished ? 'is-finish' : ''}`}>
      <div className="deep-step-rail">
        <span className="deep-step-num">{String(step.index).padStart(2, '0')}</span>
        <span className="deep-step-line" aria-hidden="true" />
      </div>
      <div className="deep-step-body">
        <div className="deep-step-head">
          <span className="deep-step-time">{formatClock(step.at, locale)}</span>
          {step.say && <span className="deep-step-say"><span className="deep-say-mark">◆</span> {step.say}</span>}
          {!step.say && step.thought && <span className="deep-step-say is-thought">{step.thought}</span>}
          {step.durationMs !== undefined && <span className="deep-step-dur">{(step.durationMs / 1000).toFixed(1)} {en ? 's' : 'с'}</span>}
        </div>
        {(step.policy?.risky || step.screenChanged !== undefined || step.error) && (
          <div className="deep-step-badges">
            {step.policy?.risky && <span className="deep-badge is-risk" title={step.policy.reason || ''}>{en ? 'check' : 'проверка'}</span>}
            {step.screenChanged === true && <span className="deep-badge is-changed">{en ? 'screen changed' : 'экран изменился'}</span>}
            {step.screenChanged === false && <span className="deep-badge is-unchanged">{en ? 'screen unchanged' : 'экран не изменился'}</span>}
          </div>
        )}
        {step.say && step.thought && (
          <div className="deep-step-thought-wrap">
            <button type="button" className="deep-thought-toggle" onClick={() => setShowThought((v) => !v)} aria-expanded={showThought}>
              <Brain size={12} /> {t('skaldeep.thought')} <ChevronDown size={12} className={showThought ? 'is-open' : ''} />
            </button>
            {showThought && <p className="deep-thought-text">{step.thought}</p>}
          </div>
        )}
        {step.actions.length > 0 && (
          <div className="deep-action-chips">
            {step.actions.map((action, index) => {
              const executed = index < step.executed.length;
              return (
                <span key={index} className={`deep-action-chip type-${action.type} ${executed ? 'is-done' : ''}`} title={JSON.stringify(action)}>
                  <span className="deep-action-icon">{ACTION_ICONS[action.type] ?? '·'}</span>
          <span className="deep-action-text">{actionLabelRu(action, en).replace(/^\S+\s*/, '')}</span>
                </span>
              );
            })}
          </div>
        )}
        {step.error && <div className="deep-step-error">{step.error}</div>}
      </div>
    </article>
  );
});

const ACTION_ICONS: Record<string, string> = {
  click: '↖', double_click: '↖↖', right_click: '↖', middle_click: '↖', move: '→', drag: '⇢', scroll: '↕',
  type: '⌨', key: '⌨', hotkey: '⌘', wait: '◷', say: '◆', finish: '✓', inspect: '◎',
};

export function actionLabelRu(action: SkalDeepAction, en = false): string {
  const icon = ACTION_ICONS[action.type] ?? '·';
  if (action.type === 'type') return `${icon} ${action.text ? `«${action.text.length > 48 ? `${action.text.slice(0, 47)}…` : action.text}»` : ''}`;
  if (action.type === 'key') return `${icon} ${action.key ?? ''}`;
  if (action.type === 'hotkey') return `${icon} ${(action.keys ?? []).join(' + ')}`;
  if (action.type === 'scroll') return `${icon} ${action.direction ?? 'down'} × ${action.amount ?? 3}`;
  if (action.type === 'wait') return `${icon} ${action.amount ?? 500} ${en ? 'ms' : 'мс'}`;
  if (action.type === 'finish') return `${icon} ${action.summary || 'finish'}`;
  if (action.type === 'say') return `${icon} ${action.text ?? ''}`;
  if (action.type === 'inspect') return `${icon} ${en ? 'inspect' : 'осмотр'}`;
  if (action.x !== undefined && action.y !== undefined) {
    if (action.type === 'drag') return `${icon} ${action.x},${action.y} → ${action.toX ?? 0},${action.toY ?? 0}`;
    return `${icon} ${action.x}, ${action.y}`;
  }
  return `${icon} ${action.type}`;
}

/** Compact rolling memory panel (latest observations/actions). */
export function MemoryList({ entries, en }: { entries: SkalDeepMemoryEntry[]; en: boolean }) {
  if (!entries.length) return null;
  const recent = entries.slice(-6);
  return (
    <div className="deep-memory">
      <div className="deep-memory-head"><Gauge size={12} /><span>{en ? 'Working memory' : 'Рабочая память'}</span><span className="deep-memory-count">{entries.length}</span></div>
      <div className="deep-memory-list">
        {recent.map((entry, index) => (
          <div key={index} className={`deep-memory-item kind-${entry.kind} ${entry.ok === false ? 'is-bad' : ''}`} title={entry.text}><i /> <span>{entry.text}</span></div>
        ))}
      </div>
    </div>
  );
}

/** Accessible live region used for voice interim and state announcements. */
export function LiveInterim({ text }: { text: string }) {
  if (!text) return null;
  return <div className="deep-interim" role="status" aria-live="polite"><AudioLines size={13} /><span>{text}</span></div>;
}
