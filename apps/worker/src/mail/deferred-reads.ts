import { isMailProviderError, type MailProviderError } from '@coldoutbox/providers';
import type { Logger } from '@coldoutbox/runtime';

/**
 * Microsoft messages whose details could not be read. One such message must not stop the page it arrived in, so
 * only its provider message ID is remembered (in the mailbox's sync cursor) while the sync moves on:
 *
 * - It is tried again after 1, 5, 30, 120 and 720 minutes, then no more until the mailbox reports a change to it.
 * - It stays on the list until it is read or the provider says it no longer exists.
 * - While it is on the list the mailbox's reply history is incomplete, so follow-ups from it do not go.
 *
 * Throttling, lost authorization and outages are the mailbox's problem, not the message's: they are thrown, and
 * the whole sync backs off without saving the page.
 */
export interface DeferredRead {
  id: string;
  /** Failed reads so far. */
  tries: number;
  /** Not before this time (epoch milliseconds). */
  next: number;
}

const RETRY_MINUTES = [1, 5, 30, 120, 720];
const MAX_TRIES = RETRY_MINUTES.length + 1;
/** After this many failures in a row, a run asks for no more message details. */
const FAILURE_STREAK = 3;
/** Far above what single bad messages produce; past it the sync backs off rather than grow the cursor. */
const MAX_DEFERRED = 500;
const MAILBOX_WIDE: MailProviderError['kind'][] = [
  'rate_limited',
  'auth_revoked',
  'permission_missing',
  'admin_policy',
];

export class DeferredReads {
  private readonly entries = new Map<string, DeferredRead>();
  private streak = 0;
  private answered = false;
  private paused = false;
  private stopped = false;
  private readonly earlierFailures: number;
  private readonly logger: Logger;

  constructor(saved: unknown, earlierFailures: number, logger: Logger) {
    this.earlierFailures = earlierFailures;
    this.logger = logger;
    for (const e of Array.isArray(saved) ? (saved as Partial<DeferredRead>[]) : []) {
      if (typeof e.id === 'string') this.entries.set(e.id, { id: e.id, tries: e.tries ?? 0, next: e.next ?? 0 });
    }
  }

  list(): DeferredRead[] {
    return [...this.entries.values()];
  }

  /** Listed messages that may be tried now, oldest wait first. */
  due(): string[] {
    const now = Date.now();
    return this.list()
      .filter((e) => e.tries < MAX_TRIES && e.next <= now)
      .sort((a, b) => a.next - b.next)
      .map((e) => e.id);
  }

  /** Listed messages that may not be tried now. */
  blocked(): string[] {
    const now = Date.now();
    return this.list()
      .filter((e) => e.tries >= MAX_TRIES || e.next > now)
      .map((e) => e.id);
  }

  /** Given up on until the mailbox reports a change. */
  exhausted(): string[] {
    return this.list()
      .filter((e) => e.tries >= MAX_TRIES)
      .map((e) => e.id);
  }

  /** When the next automatic retry is due, or null when none is planned. */
  nextRetryAt(): number | null {
    const times = this.list()
      .filter((e) => e.tries < MAX_TRIES)
      .map((e) => e.next);
    return times.length > 0 ? Math.min(...times) : null;
  }

  resolve(id: string): void {
    this.entries.delete(id);
  }

  /** The mailbox reported the message removed: one more try finds out whether it still exists. */
  removed(id: string): void {
    const entry = this.entries.get(id);
    if (entry) this.entries.set(id, { id, tries: Math.min(entry.tries, MAX_TRIES - 1), next: 0 });
  }

  /**
   * One provider read of one message. Null when it was not made (not due, or too many failures in a row) or
   * failed for this message alone; it is then on the list. A success leaves the list unchanged: the caller
   * resolves the message once everything about it was read.
   */
  async read<T>(id: string, request: () => Promise<T>): Promise<{ value: T } | null> {
    if (this.stopped) return null;
    const entry = this.entries.get(id);
    const now = Date.now();
    // An exhausted entry gets one try each time the mailbox reports the message.
    if (entry && entry.tries < MAX_TRIES && entry.next > now) return null;
    if (this.paused) {
      if (!entry) this.put({ id, tries: 0, next: now });
      return null;
    }
    try {
      const value = await request();
      this.answered = true;
      this.streak = 0;
      return { value };
    } catch (error) {
      const kind = isMailProviderError(error) ? error.kind : null;
      if (kind && MAILBOX_WIDE.includes(kind)) {
        this.stopped = true;
        throw error;
      }
      this.streak += 1;
      if (this.streak >= FAILURE_STREAK) {
        // Nothing answered: treat it as an outage and back off, but not for ever, or a few bad messages with
        // nothing else to read would stall the mailbox again.
        if (!this.answered && this.earlierFailures < FAILURE_STREAK) {
          this.stopped = true;
          throw error;
        }
        this.paused = true;
      }
      const tries = Math.min(MAX_TRIES, (entry?.tries ?? 0) + 1);
      this.put({ id, tries, next: Date.now() + (RETRY_MINUTES[tries - 1] ?? 0) * 60_000 });
      this.logger.warn(
        { kind: kind ?? 'unknown', tries, ...(kind ? {} : { err: error }) },
        'a message could not be read; kept for a later try',
      );
      return null;
    }
  }

  private put(entry: DeferredRead): void {
    if (!this.entries.has(entry.id) && this.entries.size >= MAX_DEFERRED) {
      this.stopped = true;
      throw new Error('too many messages could not be read');
    }
    this.entries.set(entry.id, entry);
  }
}
