import { Children, isValidElement, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { Check, Copy } from 'lucide-react';
import { useI18n } from '../lib/i18n';

function nodeToText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeToText).join('');
  if (isValidElement(node)) return nodeToText((node.props as { children?: ReactNode }).children);
  return '';
}

function CodeBlock({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const codeElement = Children.toArray(children).find((child) => isValidElement(child)) as React.ReactElement<{ className?: string; children?: ReactNode }> | undefined;
  const className = codeElement?.props?.className ?? '';
  const language = /language-([\w-]+)/.exec(className)?.[1] ?? 'text';
  const rawText = nodeToText(codeElement?.props?.children ?? '').replace(/\n$/, '');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(rawText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard may be unavailable in insecure contexts
    }
  };
  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{language}</span>
        <button type="button" className="code-copy" onClick={copy} aria-label={t('chat.copyCode')}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? t('chat.copied') : t('common.copy')}</span>
        </button>
      </div>
      <pre>
        <code className={className}>{codeElement?.props?.children}</code>
      </pre>
    </div>
  );
}

export function Markdown({ children, className = '' }: { children: string; className?: string }) {
  return (
    <div className={`markdown ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          pre({ children: preChildren }) {
            return <CodeBlock>{preChildren}</CodeBlock>;
          },
          a({ href, children: linkChildren }) {
            return (
              <a href={href} target="_blank" rel="noreferrer noopener">
                {linkChildren}
              </a>
            );
          },
          table({ children: tableChildren }) {
            return (
              <div className="md-table-wrap">
                <table>{tableChildren}</table>
              </div>
            );
          },
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
