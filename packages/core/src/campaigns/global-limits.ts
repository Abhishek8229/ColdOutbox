import { addDays, localToUtc, wallTime } from './calendar.ts';
import { LIMIT_CEILINGS, WORKSPACE_DAILY_CEILING } from './settings.ts';

/**
 * Global sending limits: one workspace-wide allowance, one per sending domain and one per mailbox
 * address, shared by every campaign, follow-up, manual reply and inbox test. Each is a rolling 24-hour
 * count of reservations (the same counters the worker checks before every submission), never a
 * calendar-day count. A campaign cannot raise them; the strictest applicable limit always wins.
 *
 * Unconfigured means the documented default: the platform ceiling (mailbox 200, domain 600) and, for
 * the workspace, its existing daily limit. Zero means sending is paused at that level, never unlimited.
 * A value that is not a whole number in range is treated as zero: an unreadable setting stops sending.
 */

export type GlobalLimitScope = 'workspace' | 'domain' | 'mailbox';

export const GLOBAL_LIMIT_CEILINGS: Record<GlobalLimitScope, number> = {
  workspace: WORKSPACE_DAILY_CEILING,
  domain: LIMIT_CEILINGS.domainDaily,
  mailbox: LIMIT_CEILINGS.mailboxDaily,
};

/** The share of a limit at which its capacity is shown as nearly used. */
export const NEAR_LIMIT_SHARE = 0.8;

/** An increase this many times the current limit, or by this many messages, asks for confirmation. */
export const LARGE_INCREASE = { factor: 2, messages: 100 } as const;

export const GLOBAL_LIMITS_TEXT = {
  intro:
    'Global limits apply across all campaigns and mailboxes in this workspace. Every applicable limit is checked before sending. The lowest applicable limit always takes priority.',
  workspace:
    'Maximum emails this workspace can send across all campaigns, domains and mailboxes within any rolling 24-hour period.',
  rolling: 'Daily activity resets at midnight. Sending limits use the previous 24 hours.',
  zero: 'A limit of 0 pauses sending at that level.',
  sent: 'Sent means the provider accepted the message (later confirmed in the Sent folder or not). It does not mean it reached the inbox. Uncertain outcomes are counted separately.',
} as const;

/** The limit the worker compares against: a configured value capped at the ceiling, else the default. */
export function effectiveGlobalLimit(scope: GlobalLimitScope, configured: number | null | undefined): number {
  const ceiling = GLOBAL_LIMIT_CEILINGS[scope];
  if (configured === null || configured === undefined) return ceiling;
  return safeLimit(configured, ceiling);
}

/** A limit as a whole number in [0, ceiling]. Anything unreadable is 0 (paused), never the ceiling. */
export function safeLimit(value: unknown, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return 0;
  return Math.min(value, ceiling);
}

/** A problem with a value a person typed, or null when it may be saved. */
export function globalLimitProblem(scope: GlobalLimitScope, value: unknown): string | null {
  const ceiling = GLOBAL_LIMIT_CEILINGS[scope];
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'Enter a whole number.';
  if (!Number.isInteger(value)) return 'Enter a whole number.';
  if (value < 0) return 'The limit cannot be negative.';
  if (value > ceiling) return `At most ${ceiling.toLocaleString('en')} (the platform ceiling).`;
  return null;
}

/** Capacity left under a limit; never negative (a limit lowered below what was already used shows 0). */
export const remainingCapacity = (limit: number, used: number): number => Math.max(0, limit - used);

export type CapacityState = 'normal' | 'near' | 'reached' | 'paused';

export function capacityState(limit: number, used: number): CapacityState {
  if (limit <= 0) return 'paused';
  if (used >= limit) return 'reached';
  if (used >= Math.ceil(limit * NEAR_LIMIT_SHARE)) return 'near';
  return 'normal';
}

export const CAPACITY_TEXT: Record<CapacityState, string> = {
  normal: 'Available',
  near: 'Nearly used',
  reached: 'Limit reached',
  paused: 'Paused',
};

/** Whether a change raises a limit enough to ask the person to confirm it. */
export function isLargeIncrease(from: number, to: number): boolean {
  if (to <= from) return false;
  return to - from >= LARGE_INCREASE.messages || (from > 0 && to >= from * LARGE_INCREASE.factor && to - from >= 10);
}

/** Canonical keys: lowercased, trimmed. Mailboxes by address, so a reconnected mailbox keeps its limit. */
export const mailboxLimitKey = (email: string): string => email.trim().toLowerCase();
export const domainLimitKey = (domain: string): string => domain.trim().toLowerCase().replace(/\.$/, '');

/**
 * The calendar day for reporting ("sent today"): midnight to midnight in the workspace's reporting time
 * zone, as UTC instants. Daylight-saving days are 23 or 25 hours long; the bounds come from local
 * midnights, never from adding 24 hours.
 */
export function reportingDay(timeZone: string, at: number): { date: string; from: number; to: number } {
  const date = wallTime(timeZone, at).date;
  return { date, from: localToUtc(date, 0, timeZone).at, to: localToUtc(addDays(date, 1), 0, timeZone).at };
}

/** Local dates from `from` to `to` inclusive (YYYY-MM-DD), at most `max` of them. */
export function datesBetween(from: string, to: string, max = 400): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < max; d = addDays(d, 1)) out.push(d);
  return out;
}

/**
 * Real sending needs a daily limit a person chose for each sending mailbox or its domain: the platform
 * ceiling alone is a safety ceiling, not a volume anyone decided on. Returns the addresses without one.
 */
export function mailboxesWithoutChosenLimit(
  mailboxes: readonly { email: string; domain: string }[],
  entries: readonly { scope: 'domain' | 'mailbox'; key: string }[],
): string[] {
  const chosen = new Set(entries.map((e) => `${e.scope}:${e.key}`));
  return mailboxes
    .filter(
      (m) => !chosen.has(`mailbox:${mailboxLimitKey(m.email)}`) && !chosen.has(`domain:${domainLimitKey(m.domain)}`),
    )
    .map((m) => m.email);
}

export const limitNotChosenText = (emails: readonly string[]): string =>
  `Choose a daily limit for ${emails.join(', ')} (or ${emails.length === 1 ? 'its domain' : 'their domains'}) in Global Limits before real sending.`;
