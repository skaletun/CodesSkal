interface DiffViewProps {
  diff: string;
  maxLines?: number;
  compact?: boolean;
}

interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'hunk' | 'meta';
  oldNo?: number;
  newNo?: number;
  text: string;
}

function parseDiff(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const raw of diff.replace(/\r\n/g, '\n').split('\n')) {
    if (raw.startsWith('@@')) {
      const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
      }
      lines.push({ kind: 'hunk', text: raw });
    } else if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('diff ') || raw.startsWith('index ') || raw.startsWith('===')) {
      lines.push({ kind: 'meta', text: raw });
    } else if (raw.startsWith('+')) {
      lines.push({ kind: 'add', newNo: newNo++, text: raw.slice(1) });
    } else if (raw.startsWith('-')) {
      lines.push({ kind: 'del', oldNo: oldNo++, text: raw.slice(1) });
    } else if (raw.startsWith('\\')) {
      lines.push({ kind: 'meta', text: raw });
    } else {
      lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: raw.startsWith(' ') ? raw.slice(1) : raw });
    }
  }
  return lines;
}

export function DiffView({ diff, maxLines, compact = false }: DiffViewProps) {
  let lines = parseDiff(diff);
  if (maxLines && lines.length > maxLines) lines = [...lines.slice(0, maxLines), { kind: 'meta', text: `… ещё ${parseDiff(diff).length - maxLines} строк` }];
  return (
    <div className={`diff-view ${compact ? 'diff-compact' : ''}`} role="region" aria-label="Diff">
      {lines.map((line, index) => (
        <div key={index} className={`diff-line diff-${line.kind}`}>
          <span className="diff-no">{line.oldNo ?? ''}</span>
          <span className="diff-no">{line.newNo ?? ''}</span>
          <span className="diff-sign">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}</span>
          <code className="diff-text">{line.text || ' '}</code>
        </div>
      ))}
    </div>
  );
}
