import type { Attachment } from './types.js';

interface FollowUp {
  id: string;
  prompt: string;
  attachments: Attachment[];
}

/** Delivers explicit mid-run follow-ups at a tool/model boundary without cancelling the run. */
export class RunInbox {
  private queue: FollowUp[] = [];
  private accepted = new Set<string>();
  private arrival = new AbortController();
  private closed = false;

  get pending(): boolean { return this.queue.length > 0; }
  get arrivalSignal(): AbortSignal { return this.arrival.signal; }
  get next(): FollowUp | undefined { return this.queue[0]; }

  enqueue(message: FollowUp): boolean {
    if (this.accepted.has(message.id)) return true;
    if (this.closed || this.queue.length >= 32) return false;
    this.accepted.add(message.id);
    this.queue.push(message);
    this.arrival.abort();
    return true;
  }

  consume(): void {
    this.queue.shift();
    if (!this.pending) this.arrival = new AbortController();
  }

  close(): void { this.closed = true; }
}
