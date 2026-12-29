import type { SequenceStep } from '../leads/followups.ts';
import { localToUtc, todayIn, wallTime } from './calendar.ts';
import {
  forecastCampaign,
  nextEligibleTime,
  type ForecastMailbox,
  type ForecastRecipient,
  type ForecastResult,
  type GlobalForecastLimits,
  type SharedLoad,
} from './forecast.ts';
import {
  avoidBusy,
  busyPoints,
  daySeed,
  mailboxPhase,
  minGapMs,
  planDay,
  windowCapacity,
  type BusyPoint,
} from './pacing.ts';
import { minutesOf, type CampaignSettings } from './settings.ts';

/**
 * Multi-day planning on top of the sending patterns: which day each message goes out (from the
 * forecast, so launch and forecast agree on every limit) and when inside that day (from the pattern).
 * Pure: the API and the worker read the inputs from the database, call these, and write the result.
 */

export interface SendingPeriod {
  date: string;
  /** The window's opening on that date. */
  open: number;
  /** The first usable instant: the opening, or `from` when that falls inside the window. */
  from: number;
  close: number;
}

/** The sending windows at or after `from`, in order, up to `maxDays` of them. */
export function sendingPeriods(settings: CampaignSettings, from: number, maxDays = 60): SendingPeriod[] {
  const out: SendingPeriod[] = [];
  const tz = settings.schedule.timeZone;
  const start = minutesOf(settings.schedule.windowStart);
  const end = minutesOf(settings.schedule.windowEnd);
  let at: number | null = nextEligibleTime(settings, from);
  while (at !== null && out.length < maxDays) {
    const date = wallTime(tz, at).date;
    const open = localToUtc(date, start, tz).at;
    const close = localToUtc(date, end, tz).at;
    out.push({ date, open, from: Math.max(at, open), close });
    at = nextEligibleTime(settings, close + 60_000);
  }
  return out;
}

/** The period of one local date, or null when it is not a sending date. */
export function periodOn(settings: CampaignSettings, date: string, now: number): SendingPeriod | null {
  const tz = settings.schedule.timeZone;
  const open = localToUtc(date, minutesOf(settings.schedule.windowStart), tz).at;
  const close = localToUtc(date, minutesOf(settings.schedule.windowEnd), tz).at;
  const first = nextEligibleTime(settings, Math.max(now, open));
  if (first === null || first >= close || wallTime(tz, first).date !== date) return null;
  return { date, open, from: first, close };
}

/**
 * One mailbox's share of the daily limits: its own limit, an equal part of its domain's limit and of
 * the campaign's allowance (gradual sending included). Used to size a day when a message is placed
 * or a backlog is re-planned; the worker's rolling counters remain the authority at send time.
 */
export function mailboxAllowance(
  settings: CampaignSettings,
  senders: readonly { id: string; domain: string }[],
  mailboxId: string,
  campaignAllowance: number,
  /** The mailbox's and its domain's global limits (shared with other campaigns); they only lower the share. */
  global?: { mailbox: number; domain: number },
): number {
  const own = senders.find((m) => m.id === mailboxId);
  const sameDomain = own ? senders.filter((m) => m.domain === own.domain).length : 1;
  return Math.max(
    1,
    Math.min(
      settings.limits.mailboxDaily,
      global?.mailbox ?? settings.limits.mailboxDaily,
      Math.floor(Math.min(settings.limits.domainDaily, global?.domain ?? Infinity) / Math.max(1, sameDomain)),
      Math.floor(campaignAllowance / Math.max(1, senders.length)),
    ),
  );
}

export type SlotKind = SequenceStep;

export interface PlannedSlot {
  mailbox: number;
  date: string;
  at: number;
  kind: SlotKind;
  /** Follow-up slots are projections: they are only scheduled once the previous step is confirmed sent. */
  projected: boolean;
}

export interface LaunchPlanInput {
  settings: CampaignSettings;
  mailboxes: ForecastMailbox[];
  recipients: ForecastRecipient[];
  now: number;
  /** Stable per campaign (its ID): the same inputs always give the same times. */
  seed: string;
  shared?: SharedLoad;
  /** This campaign's own work already planned (a running campaign adding people). */
  own?: SharedLoad;
  workspaceDaily?: number;
  /** Global mailbox and domain limits shared by every campaign (see ForecastInput). */
  globalLimits?: GlobalForecastLimits;
  launchedAt?: number | null;
  /** Times other campaigns already hold in each mailbox (by mailbox ID), kept clear of. */
  busy?: Record<string, BusyPoint[]>;
  /** Return slots (for the preview) for this many planned dates; 0 by default. */
  slotDays?: number;
}

export interface LaunchPlan {
  /** Planned first-send instant per recipient (input order); null when it does not fit before the end date. */
  times: (number | null)[];
  forecast: ForecastResult;
  slots: PlannedSlot[];
}

/**
 * Plan every person's initial email in time. The forecast decides the day (every limit, the hours left
 * today, gradual sending, other campaigns' use of shared ceilings, and room kept for the follow-ups that
 * day). The pattern then spreads that mailbox's whole load for the day (initial emails and expected
 * follow-ups together) through the window; the initial emails take evenly spaced places in it and the
 * rest stays free for follow-ups, which are placed into those gaps when they become due.
 */
export function planLaunchTimes(input: LaunchPlanInput): LaunchPlan {
  const { settings, mailboxes, recipients, now, seed } = input;
  const forecast = forecastCampaign({
    settings,
    recipients,
    mailboxes,
    now,
    shared: input.shared,
    own: input.own,
    workspaceDaily: input.workspaceDaily,
    globalLimits: input.globalLimits,
    launchedAt: input.launchedAt,
    detail: true,
  });
  const times: (number | null)[] = recipients.map(() => null);
  const slots: PlannedSlot[] = [];
  const plan = forecast.plan;
  if (!plan) return { times, forecast, slots };
  const gap = minGapMs(settings);
  const tz = settings.schedule.timeZone;
  const today = todayIn(tz, now);
  const slotDates = new Set(
    [...new Set(plan.loads.map((l) => l.date))].sort().slice(0, Math.max(0, input.slotDays ?? 0)),
  );
  // People by mailbox and planned date, in input order.
  const groups = new Map<string, number[]>();
  plan.initialDate.forEach((date, i) => {
    if (date === null) return;
    const key = `${String(recipients[i]?.mailbox ?? -1)}|${date}`;
    const list = groups.get(key);
    if (list) list.push(i);
    else groups.set(key, [i]);
  });
  for (const load of plan.loads) {
    const box = mailboxes[load.mailbox];
    if (!box) continue;
    const period = periodOn(settings, load.date, load.date === today ? now : 0);
    const people = groups.get(`${String(load.mailbox)}|${load.date}`) ?? [];
    if (!period) {
      for (const i of people) times[i] = nextEligibleTime(settings, now);
      continue;
    }
    const total = load.initial + load.followUp1 + load.followUp2;
    const busy = (input.busy?.[box.id] ?? []).filter((b) => b.at > period.from - b.gap && b.at < period.close + b.gap);
    const laid = avoidBusy(
      planDay({
        settings,
        open: period.from,
        close: period.close,
        count: total,
        seed: daySeed(seed, box.id, load.date),
        phase: mailboxPhase(settings, box.id),
        lanes: settings.senders.mailboxIds.length,
      }),
      busy,
      gap,
      period.close,
    );
    // Initial emails take evenly spaced places among the day's slots; the others are kept for follow-ups.
    const initialAt = new Set<number>();
    const want = Math.min(load.initial, laid.length);
    for (let k = 0; k < want; k += 1) initialAt.add(Math.floor(((k + 0.5) * laid.length) / want));
    let p = 0;
    let fu1 = load.followUp1;
    laid.forEach((at, k) => {
      const isInitial = initialAt.has(k);
      if (isInitial) {
        const i = people[p];
        p += 1;
        if (i !== undefined) times[i] = at;
      }
      if (slotDates.has(load.date)) {
        const kind: SlotKind = isInitial ? 'initial' : fu1-- > 0 ? 'follow_up_1' : 'follow_up_2';
        slots.push({ mailbox: load.mailbox, date: load.date, at, kind, projected: !isInitial });
      }
    });
    // Rare: times taken by other campaigns left fewer places than planned. Those people start at the
    // next window, where the worker paces them like any other message.
    const after = nextEligibleTime(settings, period.close + 60_000);
    for (; p < people.length; p += 1) {
      const i = people[p];
      if (i !== undefined) times[i] = after;
    }
  }
  return { times, forecast, slots };
}

/** Other work per local date in the schedule's time zone, as the API reports it. */
export interface DayCount {
  date: string;
  n: number;
}

export interface SharedScheduleLoad {
  mailboxes: { id: string; days: DayCount[]; campaigns: { id: string; name: string }[] }[];
  domains: { domain: string; days: DayCount[] }[];
  workspace: DayCount[];
}

/** Counts by local date, as the forecast expects them. */
export function sharedByDate(load: SharedScheduleLoad): SharedLoad {
  const byDate = (days: readonly DayCount[]) => Object.fromEntries(days.map((d) => [d.date, d.n]));
  return {
    mailbox: Object.fromEntries(load.mailboxes.map((m) => [m.id, byDate(m.days)])),
    domain: Object.fromEntries(load.domains.map((d) => [d.domain, byDate(d.days)])),
    workspace: byDate(load.workspace),
  };
}
export interface BacklogItem {
  id: string;
  dueAt: number;
  /** Follow-ups never move earlier than their current time (it is at or after their eligible time). */
  followUp: boolean;
  /** Waiting for a retry after nothing was submitted: a provider's retry time is never shortened. */
  retrying?: boolean;
}

/** The earliest a re-plan may put an item whose time is still ahead. */
const notEarlierThan = (it: BacklogItem, now: number) =>
  (it.followUp || it.retrying) && it.dueAt > now ? it.dueAt : -Infinity;

export interface BacklogInput {
  settings: CampaignSettings;
  seed: string;
  mailboxId: string;
  now: number;
  /** The campaign's open, scheduled messages from this mailbox. */
  items: BacklogItem[];
  /** This campaign's messages from this mailbox already reserved since the first period opened. */
  usedToday: number;
  /** The mailbox's daily share for this campaign (see mailboxAllowance). */
  allowance: number;
  /** Times other campaigns hold in this mailbox during the chunk (kept at the shared gap). */
  busy?: number[];
  /** Sending periods re-planned in one run. Whatever is carried past them continues in the next run. */
  chunkPeriods?: number;
}

export interface BacklogChange {
  id: string;
  dueAt: number;
  /**
   * 'replanned': its new planned time. 'replan_pending': carried past this run's periods; it waits, in its
   * original order, at the opening of the next period, where the worker continues the re-plan.
   */
  reason: 'replanned' | 'replan_pending';
}

export interface BacklogResult {
  changes: BacklogChange[];
  /** Carried past the campaign's last sending day (its end date): they cannot go out as planned. */
  ended: string[];
  /** The instants this run covered, for the caller's date-range queries. */
  coveredUntil: number | null;
}

/** Sending periods one recovery run covers by default: about two working weeks. */
export const RECOVERY_CHUNK_PERIODS = 10;

/** The periods a recovery run starting at `now` covers, plus the next one when the calendar goes on. */
export function recoveryPeriods(settings: CampaignSettings, now: number, chunk = RECOVERY_CHUNK_PERIODS) {
  return sendingPeriods(settings, now, chunk + 1);
}

/**
 * Controlled re-planning after downtime, one bounded chunk at a time. The first period's remaining
 * messages (overdue ones first, in their original order) are spread again through what is left of it
 * with the chosen pattern, never closer than half the gap of a full day at the mailbox's allowance, so a
 * backlog is not compressed into a burst. What does not fit moves on to the following periods, each
 * re-laid within its allowance, until nothing is carried. Whatever is still carried after the chunk
 * waits in order at the next period's opening ('replan_pending'), where the worker continues: there is
 * no horizon after which messages are left behind. Past the campaign's last sending day they are
 * reported as ended. Only instants change: no message is created, resent or moved to another mailbox,
 * follow-ups and pending retries never move earlier, and running it again with the same inputs changes
 * nothing further.
 */
export function replanBacklog(input: BacklogInput): BacklogResult {
  const { settings, now } = input;
  const chunk = Math.max(1, input.chunkPeriods ?? RECOVERY_CHUNK_PERIODS);
  const items = [...input.items].sort((a, b) => a.dueAt - b.dueAt || a.id.localeCompare(b.id));
  const all = recoveryPeriods(settings, now, chunk);
  const periods = all.slice(0, chunk);
  const after = all[chunk] ?? null;
  const gap = minGapMs(settings);
  const busy = busyPoints(settings, [], input.busy ?? []);
  const phase = mailboxPhase(settings, input.mailboxId);
  const changes: BacklogChange[] = [];
  let carry: BacklogItem[] = [];
  let next = 0;
  for (const [k, period] of periods.entries()) {
    const own: BacklogItem[] = [];
    while (next < items.length && (items[next]?.dueAt ?? Infinity) < period.close) {
      const it = items[next];
      if (it) own.push(it);
      next += 1;
    }
    if (k > 0 && carry.length === 0) break;
    const candidates = [...carry, ...own];
    if (candidates.length === 0) continue;
    const used = k === 0 ? input.usedToday : 0;
    // Not tighter than half the gap of a full day at this mailbox's allowance: a late start stretches into
    // later days instead of compressing. It depends only on the settings, so re-planning again is a no-op.
    const floor = k === 0 ? Math.max(gap, (period.close - period.open) / Math.max(1, input.allowance) / 2) : gap;
    const cap = Math.max(
      0,
      Math.min(input.allowance - used, windowCapacity(settings, period.close - period.from, floor)),
    );
    const take = candidates.slice(0, cap);
    carry = candidates.slice(cap);
    const laid = avoidBusy(
      planDay({
        settings,
        open: period.from,
        close: period.close,
        count: take.length,
        seed: daySeed(input.seed, input.mailboxId, period.date, 'replan'),
        phase,
        lanes: settings.senders.mailboxIds.length,
        gapMs: floor,
      }),
      busy.filter((b) => b.at > period.from - b.gap && b.at < period.close + b.gap),
      gap,
      period.close,
    );
    let prev = -Infinity;
    const leftover: BacklogItem[] = [];
    take.forEach((it, i) => {
      if (leftover.length > 0) {
        leftover.push(it);
        return;
      }
      const planned = laid[i];
      const at = planned === undefined ? Infinity : Math.max(planned, notEarlierThan(it, now), prev + gap);
      if (at >= period.close) {
        leftover.push(it);
        return;
      }
      prev = at;
      if (at !== it.dueAt) changes.push({ id: it.id, dueAt: at, reason: 'replanned' });
    });
    carry = [...leftover, ...carry];
  }
  const ended: string[] = [];
  if (carry.length > 0 && after) {
    // Continue in the next run, in order, at the next opening (a millisecond apart only to keep the order).
    carry.forEach((it, i) => {
      const at = Math.max(after.from + i, notEarlierThan(it, now));
      if (at !== it.dueAt) changes.push({ id: it.id, dueAt: at, reason: 'replan_pending' });
    });
  } else if (carry.length > 0) for (const it of carry) ended.push(it.id);
  const last = periods[periods.length - 1];
  return { changes, ended, coveredUntil: last ? last.close : null };
}
