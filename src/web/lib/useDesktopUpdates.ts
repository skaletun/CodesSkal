import { useEffect } from 'react';
import { useAppStore } from '../store/useAppStore';
import { desktopUpdateSnapshot } from './desktopUpdateStorage';

export function useDesktopUpdates() {
  const update = useAppStore((state) => state.desktopUpdate);
  const busy = useAppStore((state) => state.streaming || state.queuedMessages.length > 0);

  useEffect(() => {
    const bridge = window.codeskalDesktop?.updates;
    if (!bridge) return;
    let active = true;
    let received = false;
    const unsubscribe = bridge.subscribe((desktopUpdate) => {
      received = true;
      if (active) useAppStore.setState({ desktopUpdate });
    });
    void bridge.getState().then((desktopUpdate) => {
      if (active && !received) useAppStore.setState({ desktopUpdate });
    }).catch(() => undefined);
    return () => { active = false; unsubscribe(); };
  }, []);

  useEffect(() => {
    const bridge = window.codeskalDesktop?.updates;
    if (!bridge || update?.phase !== 'ready' || busy) return;
    const timer = window.setTimeout(async () => {
      const state = useAppStore.getState();
      if (state.streaming || state.queuedMessages.length > 0) return;
      try {
        await bridge.install(desktopUpdateSnapshot(state.activeSessionId));
      } catch {
        useAppStore.setState({ desktopUpdate: { ...update, phase: 'error', reason: 'install-failed' } });
      }
    }, update.waiting ? 1600 : 150);
    return () => window.clearTimeout(timer);
  }, [update, busy]);
}
