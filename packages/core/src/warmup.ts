import { addDays, daysBetween, isoWeekday, wallTime } from './campaigns/calendar.ts';
import { LIMIT_CEILINGS, WORKSPACE_DAILY_CEILING, isValidTimeZone } from './campaigns/settings.ts';

/**
 * Warm-up: a per-mailbox ramp of the daily allowance, scheduled delivery tests to consenting test
 * recipients, and a planning calculator. The allowance is capacity, never a quota: nothing is sent to
 * fill it. A ramp only ever lowers the mailbox's limit.
 */

export const WARMUP_LIMITS = {
  /** A mailbox's daily allowance never passes the platform ceiling. */
  maxDaily: LIMIT_CEILINGS.mailboxDaily,
  /** A sanity bound on stored durations and gaps (ten years), not a product minimum or maximum. */
  maxDays: 3650,
  subject: 200,
  body: 5000,
} as const;

/** ISO weekdays: 1 = Monday . 7 = Sunday. */
export const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

export interface SendingWindow {
  sendDays: number[];
  /** Minutes after local midnight. */
  windowStart: number;
  windowEnd: number;
  timeZone: string;
}

export interface RampConfig extends SendingWindow {
  startDaily: number;
  targetDaily: number;
  /** Sending days from the starting allowance (day 1) to the target (the last day). */
  durationDays: number;
  startDate: string;
}

export interface Ramp extends RampConfig {
  state: 'active' | 'paused';
  /** Ramp days already completed before the current running stretch (0-based day index). */
  progressDays: number;
  /** When the current running stretch began; null while paused. */
  runningSince: number | null;
}

export type RampStatus = 'scheduled' | 'ramping' | 'at_target' | 'paused' | 'held';

const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const whole = (v: number, min: number, max: number) => Number.isInteger(v) && v >= min && v <= max;

export function windowProblem(w: SendingWindow): string | null {
  if (w.sendDays.length === 0 || w.sendDays.some((d) => !whole(d, 1, 7))) return 'Choose at least one sending day.';
  if (!whole(w.windowStart, 0, 1439) || !whole(w.windowEnd, 1, 1440) || w.windowEnd <= w.windowStart)
    return 'The sending window must end after it starts.';
  if (!isValidTimeZone(w.timeZone)) return 'Choose a valid time zone.';
  return null;
}

export function rampProblem(r: RampConfig): string | null {
  const max = WARMUP_LIMITS.maxDaily;
  if (!whole(r.startDaily, 1, max)) return `The starting allowance is a whole number from 1 to ${String(max)}.`;
  if (!whole(r.targetDaily, 1, max)) return `The target allowance is a whole number from 1 to ${String(max)}.`;
  if (r.targetDaily < r.startDaily) return 'The target must be at least the starting allowance.';
  if (!whole(r.durationDays, 1, WARMUP_LIMITS.maxDays)) return 'Enter the length in sending days.';
  if (r.durationDays === 1 && r.targetDaily !== r.startDaily)
    return 'A ramp of one day cannot go from the start to a higher target.';
  if (!isDate(r.startDate)) return 'Choose a start date.';
  return windowProblem(r);
}

/**
 * The allowance on ramp day `index` (0-based). Rounded down, so the target is reached on the last day
 * of the duration and never before it.
 */
export function rampAllowance(
  r: Pick<RampConfig, 'startDaily' | 'targetDaily' | 'durationDays'>,
  index: number,
): number {
  if (r.durationDays <= 1) return r.targetDaily;
  const k = Math.min(Math.max(0, Math.floor(index)), r.durationDays - 1);
  return r.startDaily + Math.floor(((r.targetDaily - r.startDaily) * k) / (r.durationDays - 1));
}

/** How many sending days lie in [from, to], both included. */
export function sendingDaysBetween(from: string, to: string, sendDays: readonly number[]): number {
  if (to < from) return 0;
  const total = daysBetween(from, to) + 1;
  const days = new Set(sendDays);
  let count = Math.floor(total / 7) * days.size;
  const first = isoWeekday(from);
  for (let k = 0; k < total % 7; k += 1) if (days.has(((first - 1 + k) % 7) + 1)) count += 1;
  return count;
}

/** The date of the n-th sending day (n >= 1) on or after `from`. */
export function nthSendingDay(from: string, sendDays: readonly number[], n: number): string {
  const days = new Set(sendDays);
  if (days.size === 0) return from;
  const weeks = Math.max(0, Math.floor((n - 1) / days.size));
  let date = addDays(from, weeks * 7);
  let left = n - weeks * days.size;
  for (;;) {
    if (days.has(isoWeekday(date))) left -= 1;
    if (left <= 0) return date;
    date = addDays(date, 1);
  }
}

const later = (a: string, b: string) => (a > b ? a : b);

/** The first date the current running stretch counts from, or null while paused. */
const anchorOf = (r: Ramp): string | null =>
  r.state === 'paused' || r.runningSince === null
    ? null
    : later(wallTime(r.timeZone, r.runningSince).date, r.startDate);

/** The ramp day index on a local date. A warning on `heldOn` stops the count there. */
export function rampDayIndexOn(r: Ramp, date: string, heldOn: string | null = null): number {
  const anchor = anchorOf(r);
  const last = r.durationDays - 1;
  if (anchor === null) return Math.min(last, r.progressDays);
  const until = heldOn !== null && heldOn < date ? heldOn : date;
  const counted = sendingDaysBetween(anchor, until, r.sendDays);
  return Math.min(last, r.progressDays + Math.max(0, counted - 1));
}

export interface RampToday {
  status: RampStatus;
  /** 1-based ramp day. */
  day: number;
  allowance: number;
  /** When the target is reached if nothing pauses it; null while paused or held. */
  targetDate: string | null;
}

/**
 * Today's allowance and status. `heldAt` is the first warning (a delivery failure or a sending hold)
 * since the running stretch began: the allowance stays where it was until a person resumes.
 */
export function rampToday(r: Ramp, now: number, heldAt: number | null = null): RampToday {
  const today = wallTime(r.timeZone, now).date;
  const heldOn = heldAt === null ? null : wallTime(r.timeZone, heldAt).date;
  const index = rampDayIndexOn(r, today, heldOn);
  const anchor = anchorOf(r);
  const status: RampStatus =
    anchor === null
      ? 'paused'
      : heldAt !== null
        ? 'held'
        : today < r.startDate
          ? 'scheduled'
          : index >= r.durationDays - 1
            ? 'at_target'
            : 'ramping';
  return {
    status,
    day: index + 1,
    allowance: rampAllowance(r, index),
    targetDate:
      anchor === null || heldAt !== null
        ? null
        : nthSendingDay(anchor, r.sendDays, Math.max(1, r.durationDays - r.progressDays)),
  };
}

/** The allowance on a future date (planning): paused and held ramps stay where they are. */
export function rampAllowanceOn(r: Ramp, date: string, heldAt: number | null = null): number {
  return rampAllowance(r, rampDayIndexOn(r, date, heldAt === null ? null : wallTime(r.timeZone, heldAt).date));
}

// ---------------------------------------------------------------------------
// Scheduled delivery tests
// ---------------------------------------------------------------------------

export interface TestScheduleConfig extends SendingWindow {
  mailboxIds: string[];
  /** At most this many test messages per mailbox per sending day. Fewer when no recipient is due. */
  testsPerMailbox: number;
  /** A recipient receives at most one test in this many days. */
  recipientGapDays: number;
  subject: string;
  body: string;
}

export function scheduleProblem(s: TestScheduleConfig): string | null {
  if (s.mailboxIds.length === 0) return 'Choose at least one sending mailbox.';
  if (!whole(s.testsPerMailbox, 1, WARMUP_LIMITS.maxDaily))
    return `Tests per mailbox per day is a whole number from 1 to ${String(WARMUP_LIMITS.maxDaily)}.`;
  if (!whole(s.recipientGapDays, 1, WARMUP_LIMITS.maxDays))
    return 'A recipient gets at most one test a day, so the gap is at least 1 day.';
  if (!s.subject.trim() || s.subject.length > WARMUP_LIMITS.subject) return 'Write a subject of up to 200 characters.';
  if (!s.body.trim() || s.body.length > WARMUP_LIMITS.body) return 'Write a message of up to 5,000 characters.';
  return windowProblem(s);
}

export interface DueRecipient {
  address: string;
  /** Local date of the latest test to this recipient, or null. */
  lastTested: string | null;
}

/**
 * Who each mailbox writes to today: recipients whose gap has passed, longest-waiting first, dealt
 * round-robin. `room` is how many more tests each mailbox may queue today. Nobody appears twice.
 */
export function pickTestRecipients(input: {
  room: { mailboxId: string; room: number }[];
  recipients: DueRecipient[];
  today: string;
  gapDays: number;
}): { mailboxId: string; address: string }[] {
  const due = input.recipients
    .filter((r) => r.lastTested === null || daysBetween(r.lastTested, input.today) >= input.gapDays)
    .sort((a, b) => (a.lastTested ?? '').localeCompare(b.lastTested ?? '') || a.address.localeCompare(b.address));
  const boxes = input.room.filter((b) => b.room > 0).map((b) => ({ ...b }));
  if (boxes.length === 0) return [];
  // Which mailbox starts rotates by day, so a recipient does not always hear from the same one.
  let turn = Math.abs(daysBetween('2026-01-01', input.today)) % boxes.length;
  const out: { mailboxId: string; address: string }[] = [];
  for (const r of due) {
    let tries = 0;
    while (tries < boxes.length && (boxes[turn % boxes.length]?.room ?? 0) <= 0) {
      turn += 1;
      tries += 1;
    }
    const box = boxes[turn % boxes.length];
    if (!box || box.room <= 0) break;
    out.push({ mailboxId: box.mailboxId, address: r.address });
    box.room -= 1;
    turn += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Planning calculator
// ---------------------------------------------------------------------------

export interface PlanInput {
  mailboxes: number;
  domains: number;
  startDaily: number;
  targetDaily: number;
  durationDays: number;
  startDate: string;
  sendDays: number[];
  outreachRecipients: number;
  emailsPerRecipient: number;
  testRecipients: number;
  /** Test messages per mailbox per sending day (0 = no testing). */
  testsPerMailbox: number;
  testGapDays: number;
  domainDaily: number;
  workspaceDaily: number;
}

export interface PlanDay {
  day: number;
  date: string;
  perMailbox: number;
  capacity: number;
  tests: number;
  outreach: number;
  totalOutreach: number;
}

export interface PlanResult {
  days: PlanDay[];
  dailyCapacityAtTarget: number;
  testsPerDay: number;
  outreachPerDayAtTarget: number;
  /** Everything that could be sent during the ramp: capacity, tests and outreach. */
  rampCapacity: number;
  rampOutreach: number;
  rampTests: number;
  totalMessages: number;
  /** Sending days to finish the intended outreach, or null when it never finishes. */
  completionDays: number | null;
  completionDate: string | null;
  /** Mailboxes needed to finish within the duration, or null when limits make it impossible. */
  requiredMailboxes: number | null;
  requiredDomains: number | null;
  /** Consenting recipients needed to run the chosen tests every sending day within the gap. */
  testRecipientsNeeded: number;
  targetAchievable: boolean;
  fitsDuration: boolean;
  notes: string[];
}

/** The most sending days any stretch of `gap` calendar days can hold. */
export function sendingDaysInGap(gap: number, sendDays: readonly number[]): number {
  const days = new Set(sendDays);
  const full = Math.floor(gap / 7) * days.size;
  let best = 0;
  for (let first = 0; first < 7; first += 1) {
    let n = 0;
    for (let k = 0; k < gap % 7; k += 1) if (days.has(((first + k) % 7) + 1)) n += 1;
    best = Math.max(best, n);
  }
  return full + best;
}

export function planProblem(p: PlanInput): string | null {
  const count = (v: number) => whole(v, 0, 1_000_000_000);
  if (!whole(p.mailboxes, 1, 100_000)) return 'Enter the number of sending mailboxes.';
  if (!whole(p.domains, 1, 100_000)) return 'Enter the number of domains.';
  if (!whole(p.startDaily, 1, 1_000_000)) return 'Enter a starting volume per mailbox.';
  if (!whole(p.targetDaily, 1, 1_000_000) || p.targetDaily < p.startDaily)
    return 'The target per mailbox must be at least the starting volume.';
  if (!whole(p.durationDays, 1, WARMUP_LIMITS.maxDays)) return 'Enter the duration in sending days.';
  if (p.durationDays === 1 && p.targetDaily !== p.startDaily)
    return 'A duration of one day cannot go from the start to a higher target.';
  if (!isDate(p.startDate)) return 'Choose a start date.';
  if (p.sendDays.length === 0) return 'Choose at least one sending day.';
  if (!count(p.outreachRecipients) || !count(p.testRecipients) || !count(p.testsPerMailbox))
    return 'Recipient and test numbers are whole numbers of zero or more.';
  if (!whole(p.emailsPerRecipient, 1, 3)) return 'Each recipient gets 1 to 3 emails (up to two follow-ups).';
  if (!whole(p.testGapDays, 1, WARMUP_LIMITS.maxDays)) return 'The recipient gap is at least 1 day.';
  return null;
}

/**
 * The calculator. Everything is an upper bound under the given limits: campaign windows, follow-up
 * delays and company limits can only make the real sending slower.
 */
export function calculatePlan(p: PlanInput): PlanResult {
  const domainDaily = Math.min(p.domainDaily, LIMIT_CEILINGS.domainDaily);
  const workspaceDaily = Math.min(p.workspaceDaily, WORKSPACE_DAILY_CEILING);
  const target = Math.min(p.targetDaily, WARMUP_LIMITS.maxDaily);
  const ramp = { startDaily: Math.min(p.startDaily, target), targetDaily: target, durationDays: p.durationDays };
  const shared = Math.min(p.domains * domainDaily, workspaceDaily);
  const gapSlots = Math.max(1, sendingDaysInGap(p.testGapDays, p.sendDays));
  // On average each recipient is tested once per gap.
  const testRate = Math.floor(p.testRecipients / gapSlots);
  const dayOf = (mailboxes: number, index: number) => {
    const perMailbox = rampAllowance(ramp, index);
    const capacity = Math.min(mailboxes * perMailbox, shared);
    const tests = Math.min(mailboxes * p.testsPerMailbox, testRate, capacity);
    return { perMailbox, capacity, tests, outreach: capacity - tests };
  };
  const duringRamp = (mailboxes: number) => {
    let capacity = 0;
    let tests = 0;
    for (let k = 0; k < p.durationDays; k += 1) {
      const d = dayOf(mailboxes, k);
      capacity += d.capacity;
      tests += d.tests;
    }
    return { capacity, tests, outreach: capacity - tests };
  };

  const days: PlanDay[] = [];
  let date = nthSendingDay(p.startDate, p.sendDays, 1);
  let total = 0;
  for (let k = 0; k < p.durationDays; k += 1) {
    const d = dayOf(p.mailboxes, k);
    total += d.outreach;
    days.push({ day: k + 1, date, ...d, totalOutreach: total });
    date = nthSendingDay(addDays(date, 1), p.sendDays, 1);
  }
  const inRamp = duringRamp(p.mailboxes);
  const atTarget = dayOf(p.mailboxes, p.durationDays - 1);
  const totalMessages = p.outreachRecipients * p.emailsPerRecipient;

  let completionDays: number | null = null;
  if (totalMessages > 0) {
    const inside = days.find((d) => d.totalOutreach >= totalMessages);
    if (inside) completionDays = inside.day;
    else if (atTarget.outreach > 0)
      completionDays = p.durationDays + Math.ceil((totalMessages - total) / atTarget.outreach);
  }

  let requiredMailboxes: number | null = null;
  if (totalMessages > 0) {
    // More mailboxes stop helping once the shared limits are full from the first day.
    let low = 1;
    let high = Math.max(1, Math.ceil(shared / Math.max(1, ramp.startDaily)));
    if (duringRamp(high).outreach >= totalMessages) {
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (duringRamp(mid).outreach >= totalMessages) high = mid;
        else low = mid + 1;
      }
      requiredMailboxes = low;
    }
  }
  // With the domains as entered the shared limit may be the block; more domains lift it.
  const needForDomains = requiredMailboxes ?? p.mailboxes;
  const requiredDomains = Math.max(1, Math.ceil((needForDomains * target) / Math.max(1, domainDaily)));

  const notes: string[] = [];
  if (p.targetDaily > WARMUP_LIMITS.maxDaily)
    notes.push(`A mailbox sends at most ${String(WARMUP_LIMITS.maxDaily)} a day, so the target is capped there.`);
  if (p.mailboxes * target > p.domains * domainDaily)
    notes.push(`The domain limit (${String(domainDaily)} a day each) holds the total below the mailbox targets.`);
  if (p.mailboxes * target > workspaceDaily)
    notes.push(`The workspace limit (${String(workspaceDaily)} a day) holds the total below the mailbox targets.`);
  if (p.testsPerMailbox > 0 && p.mailboxes * p.testsPerMailbox > testRate)
    notes.push('There are not enough test recipients for every planned test, so fewer tests are sent.');
  if (totalMessages > 0 && requiredMailboxes === null)
    notes.push('More mailboxes alone cannot finish in this time: allow more days, domains or workspace capacity.');

  const targetAchievable =
    p.targetDaily <= WARMUP_LIMITS.maxDaily &&
    p.mailboxes * target <= Math.min(p.domains * domainDaily, workspaceDaily);
  return {
    days,
    dailyCapacityAtTarget: atTarget.capacity,
    testsPerDay: atTarget.tests,
    outreachPerDayAtTarget: atTarget.outreach,
    rampCapacity: inRamp.capacity,
    rampOutreach: inRamp.outreach,
    rampTests: inRamp.tests,
    totalMessages,
    completionDays,
    completionDate: completionDays === null ? null : nthSendingDay(p.startDate, p.sendDays, completionDays),
    requiredMailboxes,
    requiredDomains: totalMessages > 0 ? requiredDomains : null,
    testRecipientsNeeded: p.mailboxes * p.testsPerMailbox * gapSlots,
    targetAchievable,
    fitsDuration: totalMessages === 0 || (completionDays !== null && completionDays <= p.durationDays),
    notes,
  };
}
