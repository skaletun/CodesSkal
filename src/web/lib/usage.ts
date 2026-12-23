import type { Usage } from '../../core/types';

export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage {
  return {
    inputTokens: (a?.inputTokens ?? 0) + (b?.inputTokens ?? 0),
    outputTokens: (a?.outputTokens ?? 0) + (b?.outputTokens ?? 0),
    totalTokens: (a?.totalTokens ?? 0) + (b?.totalTokens ?? 0),
    cachedTokens: ((a?.cachedTokens ?? 0) + (b?.cachedTokens ?? 0)) || undefined,
  };
}
