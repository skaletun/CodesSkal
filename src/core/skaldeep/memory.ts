/**
 * Working memory for SkalDeep: compact, deduplicated notes about observations and actions,
 * fed back to the planner so long tasks don't rely solely on raw screenshot history.
 */
import type { SkalDeepMemoryEntry } from '../types.js';
import type { ProviderMessage } from '../types.js';

export class WorkingMemory {
  private entries: SkalDeepMemoryEntry[] = [];
  constructor(private readonly maxEntries = 40) {}

  add(entry: SkalDeepMemoryEntry): void {
    const clean = entry.text.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const last = this.entries[this.entries.length - 1];
    // Collapse repeated observations/outcomes to keep the prompt focused.
    if (last && last.kind === entry.kind && last.text === clean) { last.at = entry.at; return; }
    this.entries.push({ ...entry, text: clean.slice(0, 280) });
    if (this.entries.length > this.maxEntries) this.entries.splice(0, this.entries.length - this.maxEntries);
  }

  /** Formats memory for the planner prompt: short bullet list with latest state last. */
  format(limit = 14): string {
    if (!this.entries.length) return '';
    const recent = this.entries.slice(-limit);
    const lines = recent.map((entry) => {
      const mark = entry.kind === 'action' ? (entry.ok === false ? '✗' : entry.ok === true ? '✓' : '·') : entry.kind === 'steer' ? '↪' : '•';
      return `${mark} ${entry.text}`;
    });
    return `\n\nРАБОЧАЯ ПАМЯТЬ (последние ${recent.length} событий, не повторяй уже сделанное без нужды):\n${lines.join('\n')}`;
  }

  snapshot(): SkalDeepMemoryEntry[] { return this.entries.map((entry) => ({ ...entry })); }
  clear(): void { this.entries = []; }
}

/**
 * Compact rolling history of provider messages: keeps the newest turns and always pairs
 * screenshot-user turns with their assistant replies. Older screenshots drop their pixels first.
 */
export function trimHistory(history: ProviderMessage[], maxImages = 2, maxMessages = 20): void {
  let imagesKept = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i];
    if (item.role === 'user' && item.parts?.some((part) => part.type === 'image')) {
      imagesKept++;
      if (imagesKept > maxImages) history[i] = { ...item, parts: item.parts.filter((part) => part.type !== 'image') };
    }
  }
  while (history.length > maxMessages) {
    history.shift();
    while (history.length && history[0].role !== 'user') history.shift();
  }
}
