import fs from 'node:fs';
import path from 'node:path';
import { artifactsDir } from '../config.js';
import { nowIso } from '../util.js';

export interface AuditEntry {
  at: string;
  runId: string;
  step?: number;
  kind: 'run-start' | 'model' | 'policy' | 'action' | 'outcome' | 'approval' | 'steer' | 'verify' | 'run-end' | 'voice';
  data: Record<string, unknown>;
}

/**
 * Append-only JSONL action log. Privacy: screenshots and typed secrets are never written —
 * only action summaries and outcomes. One file per day, best-effort (never breaks a run).
 */
export class AuditLog {
  private file: string;
  constructor(private readonly enabled = true) {
    const dir = path.join(artifactsDir(), 'skaldeep', 'audit');
    this.file = path.join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
  }
  write(entry: Omit<AuditEntry, 'at'>): void {
    if (!this.enabled) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify({ at: nowIso(), ...entry })}\n`, 'utf8');
    } catch { /* logging is best-effort */ }
  }
  readRecent(limit = 100): AuditEntry[] {
    try {
      const lines = fs.readFileSync(this.file, 'utf8').trim().split('\n').slice(-limit);
      return lines.map((line) => JSON.parse(line) as AuditEntry);
    } catch { return []; }
  }
  get path(): string { return this.file; }
}

/** Redact secrets before putting action text into logs. */
export function redactAction(text: string): string {
  if (/password|пароль|secret|token|api[_ -]?key/i.test(text)) return '[секрет скрыт]';
  if (text.length > 160) return `${text.slice(0, 120)}… (${text.length} симв.)`;
  return text;
}
