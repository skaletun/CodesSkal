const desktopPreferenceKeys = ['codeskal.prefs.v2', 'codeskal.console.history.v1', 'codeskal.terminal.shell'];

export function desktopUpdateSnapshot(sessionId?: string) {
  const storage: Record<string, string> = {};
  for (const key of desktopPreferenceKeys) {
    const value = localStorage.getItem(key);
    if (value !== null) storage[key] = value;
  }
  return { sessionId, storage };
}

let restoration: Promise<boolean> | undefined;

export function restoreDesktopUpdatePreferences(): Promise<boolean> {
  restoration ??= (async () => {
    const updates = window.codeskalDesktop?.updates;
    if (!updates) return false;
    try {
      const resume = await updates.resume();
      if (!resume) return false;
      for (const key of desktopPreferenceKeys) {
        const value = resume.storage[key];
        if (typeof value === 'string') localStorage.setItem(key, value);
      }
      await updates.clearResume(resume.id).catch(() => undefined);
      return true;
    } catch (error) {
      console.warn('Could not restore desktop update preferences', error);
      return false;
    }
  })();
  return restoration;
}
