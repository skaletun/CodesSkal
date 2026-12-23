import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Hammer, ListChecks, Map, MessageCircle, ShieldCheck, Sparkles, Zap, type LucideIcon } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';

const ICONS: Record<string, LucideIcon> = {
  hammer: Hammer,
  map: Map,
  zap: Zap,
  'message-circle': MessageCircle,
  'shield-check': ShieldCheck,
  sparkles: Sparkles,
  plan: Map,
  agent: Hammer,
  auto: Zap,
  ask: MessageCircle,
  review: ShieldCheck,
};

export function modeIcon(id: string, icon?: string): LucideIcon {
  return ICONS[icon || ''] ?? ICONS[id] ?? Sparkles;
}

export function ModeControl() {
  const { t, modeLabel, modeDescription } = useI18n();
  const context = useAppStore((s) => s.context);
  const selectedMode = useAppStore((s) => s.selectedMode);
  const setMode = useAppStore((s) => s.setMode);
  const streaming = useAppStore((s) => s.streaming);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  const modes = context?.modes ?? [];
  const primary = modes.filter((m) => ['plan', 'agent', 'auto'].includes(m.id));
  const current = modes.find((m) => m.id === selectedMode);
  const isPrimary = primary.some((m) => m.id === selectedMode);
  const CurrentIcon = modeIcon(current?.id ?? selectedMode, current?.icon);

  return (
    <div className="mode-control" ref={wrapRef}>
      <div className="segmented" role="group" aria-label={t('mode.label')}>
        {primary.map((mode) => {
          const Icon = modeIcon(mode.id, mode.icon);
          const active = selectedMode === mode.id;
          return (
            <button
              key={mode.id}
              type="button"
              className={`segment ${active ? 'is-active' : ''}`}
              onClick={() => { void setMode(mode.id); setMenuOpen(false); }}
              title={modeDescription(mode)}
              aria-pressed={active}
            >
              <Icon size={14} strokeWidth={2} />
              <span>{modeLabel(mode)}</span>
            </button>
          );
        })}
        {!isPrimary && current && (
          <button type="button" className="segment is-active" title={modeDescription(current)} aria-pressed="true">
            <CurrentIcon size={14} />
            <span>{modeLabel(current)}</span>
          </button>
        )}
      </div>
      <button
        type="button"
        className={`mode-more ${menuOpen ? 'is-open' : ''}`}
        onClick={() => setMenuOpen((v) => !v)}
        aria-label={t('mode.all')}
        aria-expanded={menuOpen}
        title={t('mode.all')}
      >
        <ChevronDown size={15} />
      </button>
      {menuOpen && (
        <div className="mode-menu popover-card" role="menu">
          <div className="popover-title">
            <ListChecks size={14} />
            <span>{t('mode.all')}</span>
          </div>
          <div className="mode-menu-list">
            {modes.map((mode) => {
              const Icon = modeIcon(mode.id, mode.icon);
              const active = selectedMode === mode.id;
              return (
                <button
                  key={mode.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`mode-option ${active ? 'is-active' : ''}`}
                  onClick={() => { void setMode(mode.id); setMenuOpen(false); }}
                >
                  <span className="mode-option-icon"><Icon size={16} /></span>
                  <span className="mode-option-text">
                    <span className="mode-option-title">
                      {modeLabel(mode)}
                      {!mode.builtin && <em>{mode.source === 'plugin' ? 'plugin' : 'custom'}</em>}
                    </span>
                    <span className="mode-option-desc">{modeDescription(mode)}</span>
                  </span>
                  <span className="mode-option-side">
                    {active && <Check size={15} className="mode-check" />}
                    <span className={`perm-badge perm-${mode.permission}`}>{t(`mode.perm.${mode.permission}`)}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <div className="popover-foot">
            <span>{streaming ? t('chat.streaming') : current ? modeDescription(current) : ''}</span>
          </div>
        </div>
      )}
    </div>
  );
}
