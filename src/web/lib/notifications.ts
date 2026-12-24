import type { AppConfig } from '../../core/types';

export type NotificationKind = 'done' | 'approval' | 'error' | 'goal';

export interface SystemNotificationPayload {
  kind: NotificationKind;
  title: string;
  body: string;
  tag?: string;
}

const SOUND_FILES: Record<NotificationKind, string> = {
  done: 'notify-done.wav',
  approval: 'notify-approval.wav',
  error: 'notify-error.wav',
  goal: 'notify-goal.wav',
};

let currentAudio: HTMLAudioElement | undefined;

export function isWindowFocused(): boolean {
  try {
    return document.visibilityState === 'visible' && document.hasFocus();
  } catch {
    return true;
  }
}

/** Play one of the bundled soft chimes. Never throws (autoplay policies / headless browsers are fine). */
export function playNotificationSound(kind: NotificationKind, volume = 0.65): void {
  if (typeof Audio === 'undefined') return;
  try {
    currentAudio?.pause();
    currentAudio = new Audio(`${import.meta.env.BASE_URL || '/'}sounds/${SOUND_FILES[kind] || SOUND_FILES.done}`);
    currentAudio.volume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0.65));
    void currentAudio.play().catch(() => undefined);
  } catch {
    // Audio may be unavailable in a locked-down environment; notifications still work.
  }
}

/** Show an OS notification (Electron native via IPC, or Web Notifications in the browser). */
export async function notifySystem(config: AppConfig | null | undefined, payload: SystemNotificationPayload, options: { force?: boolean; playSound?: boolean } = {}): Promise<boolean> {
  const settings = config?.notifications;
  const enabled = settings?.enabled !== false;
  if (!enabled && !options.force) return false;
  const soundEnabled = settings?.sound !== false;
  if (soundEnabled && options.playSound !== false) playNotificationSound(payload.kind, settings?.volume ?? 0.65);
  // When the user is actively looking at the window, the chime and in-app UI are enough.
  if (!options.force && settings?.onlyWhenUnfocused !== false && isWindowFocused()) return false;
  try {
    if (window.codeskalDesktop?.notify) {
      const res = await window.codeskalDesktop.notify({ title: payload.title, body: payload.body, tag: payload.tag });
      return res?.ok !== false;
    }
    if (typeof Notification !== 'undefined') {
      if (Notification.permission === 'default') await Notification.requestPermission();
      if (Notification.permission === 'granted') {
        const notice = new Notification(payload.title, { body: payload.body, tag: payload.tag, icon: '/favicon.svg' });
        notice.onclick = () => { window.focus(); notice.close(); };
        return true;
      }
    }
  } catch {
    // Notification permission errors shouldn't affect the agent run.
  }
  return false;
}

/** Settings → Notifications: play the chime and show a real OS notification immediately. */
export async function testSystemNotification(config: AppConfig | null | undefined, kind: NotificationKind = 'done'): Promise<boolean> {
  const en = config?.ui.locale === 'en';
  const ruTitle: Record<NotificationKind, string> = { done: 'CodesSkal завершил задачу', approval: 'Нужно ваше подтверждение', error: 'Ошибка в ходе выполнения', goal: 'Цель достигнута' };
  const enTitle: Record<NotificationKind, string> = { done: 'CodesSkal finished the task', approval: 'Your approval is needed', error: 'Something went wrong', goal: 'Goal achieved' };
  const title = en ? enTitle[kind] : ruTitle[kind];
  const body = en ? 'System notifications and the soft chime are working.' : 'Системные уведомления и приятный звук работают.';
  const base = config ?? ({ notifications: { enabled: true, sound: true, onlyWhenUnfocused: false, onComplete: true, onApproval: true, onError: true, volume: 0.65 } } as unknown as AppConfig);
  return notifySystem({ ...base, notifications: { ...base.notifications, enabled: true, sound: true, onlyWhenUnfocused: false } }, { kind, title, body, tag: `codeskal-test-${kind}` }, { force: true });
}
