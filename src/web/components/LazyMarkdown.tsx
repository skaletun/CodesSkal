import { lazy, Suspense } from 'react';

const MarkdownImpl = lazy(() => import('./Markdown').then((module) => ({ default: module.Markdown })));

/**
 * Markdown + GFM parser is one of the heaviest parts of a chat client. It loads on demand
 * after the first message appears; before that, the same text is shown as a readable fallback.
 */
export function Markdown({ children, className = '' }: { children: string; className?: string }) {
  return (
    <Suspense fallback={<div className={`markdown markdown-fallback ${className}`}>{children}</div>}>
      <MarkdownImpl className={className}>{children}</MarkdownImpl>
    </Suspense>
  );
}
