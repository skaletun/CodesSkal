import type { ProviderProfile } from '../types.js';

export type FastServiceTier = 'priority' | 'fast';

export function fastServiceTier(profile: ProviderProfile | undefined, model: string): FastServiceTier | undefined {
  if (profile?.kind !== 'openai-compatible' || !model.trim()) return undefined;
  const host = URL.parse(profile.baseUrl)?.hostname;
  if (host === 'openrouter.ai' || host === 'www.openrouter.ai') return 'priority';
  if (host === 'api.openai.com') {
    const snapshot = model.trim().replace(/-\d{4}-\d{2}-\d{2}$/, '');
    return /^(gpt-4o|gpt-4\.1(?:-mini|-nano)?|gpt-5(?:\.1|\.2|\.4|\.5)?|gpt-5\.6-sol)$/.test(snapshot) ? 'fast' : undefined;
  }
  return profile.fastServiceTier === 'fast' || profile.fastServiceTier === 'priority' ? profile.fastServiceTier : undefined;
}
