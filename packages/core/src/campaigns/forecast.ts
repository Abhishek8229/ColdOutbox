import type { SequenceStep } from '../leads/followups.ts';
import {
  addDays,
  daysBetween,
  formatOffset,
  isoWeekday,
  localToUtc,
  offsetMinutes,
  todayIn,
  wallTime,
} from './calendar.ts';
import { rampAllowanceOn, type Ramp } from '../warmup.ts';
import { type CampaignLimits, type CampaignSettings, WORKSPACE_DAILY_CEILING, minutesOf } from './settings.ts';
import { effectiveGlobalLimit } from './global-limits.ts';
import { windowCapacity } from './pacing.ts';

/**
 * Campaign forecast (1.40, 2.13): a worst-case, no-reply plan of when each
 * step could go out under the schedule and every limit together. Pure
 * arithmetic over counts. It never sends, reserves capacity, creates work or
 * touches live counters, and it never raises a limit to meet a date.
 *
 * Follow-up 1 is planned only after the initial email's planned day plus its
 * delay, and Follow-up 2 only after Follow-up 1's. A reply, bounce or opt-out
 * would cancel the rest; the forecast assumes none, so it is the most work
 * the campaign could create.
 */

export interface ForecastRecipient {
  /** Index into `mailboxes`. */
  mailbox: number;
  /** Company group key; null for people at public mail services. */
  company: string | null;
}

export interface ForecastMailbox {
  id: string;
  email: string;
  domain: string;
}

export interface ForecastInput {
  settings: CampaignSettings;
  recipients: ForecastRecipient[];
  mailboxes: ForecastMailbox[];
  now: number;
  /** Days to look ahead at most. */
  horizonDays?: number;
  /**
   * Work other campaigns already planned or reserved, by local date in the schedule's time zone. It
   * uses up the shared platform ceilings (per mailbox, per domain, per workspace) and is never
   * promised again; the campaign's own limits keep counting this campaign only.
   */
  shared?: SharedLoad;
  /**
   * This campaign's own work already planned or reserved (a running campaign adding people). It uses up
   * the campaign's own limits as well as the shared ceilings.
   */
  own?: SharedLoad;
  /** The workspace's daily limit (at most the platform ceiling). */
  workspaceDaily?: number;
  /**
   * Global limits shared by every campaign: mailbox ID → limit and sending domain → limit. Missing
   * entries use the platform ceiling. They cap the shared room like the ceilings do, never raise it.
   */
  globalLimits?: GlobalForecastLimits;
  /** When the campaign launched, for gradual sending; omitted means it would launch now. */
  launchedAt?: number | null;
  /** Also return which day each person's initial email is planned and each mailbox's load per day. */
  detail?: boolean;
}

export interface GlobalForecastLimits {
  /** Mailbox ID to its warm-up ramp: the day's allowance also caps the mailbox. */
  ramp?: Record<string, Ramp & { heldAt: number | null }>;
  mailbox?: Record<string, number>;
  domain?: Record<string, number>;
}

export interface SharedLoad {
  /** Mailbox ID → local date → messages. */
  mailbox?: Record<string, Record<string, number>>;
  /** Sending domain → local date → messages. */
  domain?: Record<string, Record<string, number>>;
  /** Local date → messages across the workspace. */
  workspace?: Record<string, number>;
}

export interface MailboxDayLoad {
  /** Index into `mailboxes`. */
  mailbox: number;
  date: string;
  initial: number;
  followUp1: number;
  followUp2: number;
}

export interface ForecastPlan {
  /** Planned local date of each recipient's initial email (input order); null when it did not fit. */
  initialDate: (string | null)[];
  loads: MailboxDayLoad[];
}

export const LIMITING_FACTORS = [
  'mailbox',
  'domain',
  'campaign',
  'workspace',
  'company',
  'contact',
  'window',
  'shared',
  'global',
  'end_date',
  'horizon',
] as const;
export type LimitingFactor = (typeof LIMITING_FACTORS)[number];

export const LIMITING_TEXT: Record<LimitingFactor, string> = {
  mailbox: 'A mailbox reached its daily limit for this campaign.',
  domain: 'A sending domain reached its daily limit.',
  campaign: 'The campaign reached its daily limit.',
  workspace: 'The workspace reached its fixed daily ceiling.',
  company: 'A company reached its daily limit for people contacted.',
  contact: 'A person already had a message that day.',
  window: 'The sending hours left that day fit fewer emails than the limits allow, at the chosen pattern.',
  shared: 'Other campaigns already use part of a shared mailbox, domain or workspace ceiling that day.',
  global: 'A global sending limit for a mailbox, domain or the workspace is lower than this campaign allows.',
  end_date: 'The end date came before every message fitted.',
  horizon: 'The forecast stops two years ahead.',
};

export interface ForecastDay {
  date: string;
  initial: number;
  followUp1: number;
  followUp2: number;
}

export interface ForecastResult {
  startDate: string | null;
  firstSendDate: string | null;
  lastSendDate: string | null;
  /** First instant a message could go out, in UTC milliseconds. */
  nextEligibleAt: number | null;
  sendingDays: number;
  calendarDays: number;
  days: ForecastDay[];
  totals: { initial: number; followUp1: number; followUp2: number; total: number; maxPossible: number };
  peakDay: number;
  averagePerSendingDay: number;
  perMailbox: {
    id: string;
    email: string;
    domain: string;
    initial: number;
    followUps: number;
    total: number;
    peak: number;
  }[];
  perDomain: { domain: string; mailboxes: number; total: number; peak: number }[];
  /** People whose initial email did not fit, and messages that did not fit, by step. */
  unfinished: { contacts: number; messages: number; initial: number; followUp1: number; followUp2: number };
  /** Indexes of recipients (in input order) whose sequence did not fit completely. First 100. */
  unfittedRecipients: number[];
  limiting: { factor: LimitingFactor; days: number }[];
  clockChanges: { date: string; from: string; to: string }[];
  windowNotes: string[];
  /** Minutes between messages from one mailbox on a busy day, roughly. */
  spacingMinutes: number | null;
  problems: string[];
  /** With `detail`: the per-person, per-mailbox-day plan the launch lays out in time. */
  plan?: ForecastPlan;
}

const STEP_KEY: Record<SequenceStep, 'initial' | 'followUp1' | 'followUp2'> = {
  initial: 'initial',
  follow_up_1: 'followUp1',
  follow_up_2: 'followUp2',
};

export function isExcluded(settings: CampaignSettings, date: string): boolean {
  return settings.schedule.excluded.some((e) => date >= e.from && date <= e.to);
}

export function isSendingDate(settings: CampaignSettings, date: string): boolean {
  const s = settings.schedule;
  if (s.startDate && date < s.startDate) return false;
  if (s.endDate && date > s.endDate) return false;
  if (!s.days.includes(isoWeekday(date))) return false;
  return !isExcluded(settings, date);
}

/** The first instant at or after `now` inside the sending window, or null when none exists before the end date. */
export function nextEligibleTime(settings: CampaignSettings, now: number, maxDays = 800): number | null {
  const s = settings.schedule;
  if (!s.startDate || s.days.length === 0) return null;
  const start = minutesOf(s.windowStart);
  const end = minutesOf(s.windowEnd);
  if (end <= start) return null;
  const today = todayIn(s.timeZone, now);
  let date = s.startDate > today ? s.startDate : today;
  for (let i = 0; i < maxDays; i += 1, date = addDays(date, 1)) {
    if (s.endDate && date > s.endDate) return null;
    if (!isSendingDate(settings, date)) continue;
    const open = localToUtc(date, start, s.timeZone).at;
    const close = localToUtc(date, end, s.timeZone).at;
    if (now < open) return open;
    if (now < close) return now;
  }
  return null;
}

/**
 * Plan every step day by day. Follow-ups that are due go before new initial
 * emails, so people already contacted are not left waiting. Mailboxes take
 * turns, one message each, so the campaign and domain limits are shared
 * fairly. Bounded: at most `horizonDays` days and every message is touched a
 * small, fixed number of times.
 */
export function forecastCampaign(input: ForecastInput): ForecastResult {
  const { settings, recipients, mailboxes, now } = input;
  const horizon = Math.min(input.horizonDays ?? 730, 1500);
  const s = settings.schedule;
  const choice = settings.sequence.followUps;
  const delays = [settings.sequence.followUp1.delayDays, settings.sequence.followUp2.delayDays];
  const limits: CampaignLimits = settings.limits;
  const problems: string[] = [];
  const empty: ForecastResult = {
    startDate: s.startDate,
    firstSendDate: null,
    lastSendDate: null,
    nextEligibleAt: null,
    sendingDays: 0,
    calendarDays: 0,
    days: [],
    totals: { initial: 0, followUp1: 0, followUp2: 0, total: 0, maxPossible: recipients.length * (choice + 1) },
    peakDay: 0,
    averagePerSendingDay: 0,
    perMailbox: mailboxes.map((m) => ({ ...m, initial: 0, followUps: 0, total: 0, peak: 0 })),
    perDomain: [],
    unfinished: {
      contacts: recipients.length,
      messages: recipients.length * (choice + 1),
      initial: recipients.length,
      followUp1: choice >= 1 ? recipients.length : 0,
      followUp2: choice >= 2 ? recipients.length : 0,
    },
    unfittedRecipients: recipients.slice(0, 100).map((_, i) => i),
    limiting: [],
    clockChanges: [],
    windowNotes: [],
    spacingMinutes: null,
    problems,
  };
  if (!s.startDate) problems.push('Choose a start date to see a forecast.');
  if (s.days.length === 0) problems.push('Choose at least one sending day.');
  if (minutesOf(s.windowEnd) - minutesOf(s.windowStart) < 30) problems.push('The sending window is too short.');
  if (mailboxes.length === 0) problems.push('Choose at least one sending mailbox.');
  if (problems.length > 0 || !s.startDate) return empty;
  if (recipients.length === 0) {
    return {
      ...empty,
      nextEligibleAt: nextEligibleTime(settings, now),
      unfittedRecipients: [],
      unfinished: { contacts: 0, messages: 0, initial: 0, followUp1: 0, followUp2: 0 },
    };
  }

  const windowStart = minutesOf(s.windowStart);
  const windowEnd = minutesOf(s.windowEnd);
  const today = todayIn(s.timeZone, now);
  const localToday = today;
  let first = s.startDate > today ? s.startDate : today;
  // Past today's window: the first chance is tomorrow.
  if (first === today && wallTime(s.timeZone, now).minutes >= windowEnd) first = addDays(first, 1);
  const shared = input.shared ?? {};
  const own = input.own ?? {};
  const workspaceLimit = Math.min(input.workspaceDaily ?? WORKSPACE_DAILY_CEILING, WORKSPACE_DAILY_CEILING);
  const globalMailbox = (id: string, date: string) => {
    const limit = effectiveGlobalLimit('mailbox', input.globalLimits?.mailbox?.[id] ?? null);
    const ramp = input.globalLimits?.ramp?.[id];
    return ramp ? Math.min(limit, rampAllowanceOn(ramp, date, ramp.heldAt)) : limit;
  };
  const globalDomain = (name: string) => effectiveGlobalLimit('domain', input.globalLimits?.domain?.[name] ?? null);
  const launchDate =
    input.launchedAt !== undefined && input.launchedAt !== null ? todayIn(s.timeZone, input.launchedAt) : first;
  /** The campaign's allowance on a date: gradual sending grows it day by day, never above the limit. */
  const campaignAllowance = (date: string): number => {
    const g = settings.gradual;
    if (!g) return limits.campaignDaily;
    return Math.min(limits.campaignDaily, g.startDaily + g.stepDaily * Math.max(0, daysBetween(launchDate, date)));
  };
  const detail = input.detail === true;
  const initialDate: (string | null)[] = detail ? recipients.map(() => null) : [];
  const loads: MailboxDayLoad[] = [];

  interface DomainState {
    name: string;
    left: number;
    sent: number;
    total: number;
    peak: number;
    bound: 'shared' | 'global' | null;
  }
  interface RecipientState {
    index: number;
    company: string | null;
    lastSent: number;
    done: number;
  }
  interface FollowUp {
    who: RecipientState;
    step: SequenceStep;
    due: number;
  }
  interface BoxState {
    id: string;
    email: string;
    domain: DomainState;
    initial: RecipientState[];
    initialHead: number;
    /** Due follow-ups per step, each queue in due order. */
    fu: [FollowUp[], FollowUp[]];
    fuHead: [number, number];
    left: number;
    sent: number;
    deferred: RecipientState[];
    stats: { initial: number; followUps: number; total: number; peak: number };
    /** Today's limit was set by the sending hours or by other campaigns, not by this campaign's limit. */
    bound: 'window' | 'shared' | 'global' | null;
    day: { initial: number; followUp1: number; followUp2: number };
  }

  const domainStates = new Map<string, DomainState>();
  for (const m of mailboxes)
    if (!domainStates.has(m.domain))
      domainStates.set(m.domain, { name: m.domain, left: 0, sent: 0, total: 0, peak: 0, bound: null });
  const boxes: BoxState[] = mailboxes.map((m) => ({
    id: m.id,
    email: m.email,
    domain: domainStates.get(m.domain) ?? { name: m.domain, left: 0, sent: 0, total: 0, peak: 0, bound: null },
    initial: [],
    initialHead: 0,
    fu: [[], []],
    fuHead: [0, 0],
    left: 0,
    sent: 0,
    deferred: [],
    stats: { initial: 0, followUps: 0, total: 0, peak: 0 },
    bound: null,
    day: { initial: 0, followUp1: 0, followUp2: 0 },
  }));
  const people: RecipientState[] = recipients.map((r, index) => ({
    index,
    company: r.company,
    lastSent: -1,
    done: 0,
  }));
  people.forEach((p, i) => {
    const box = boxes[recipients[i]?.mailbox ?? -1];
    if (box) box.initial.push(p);
  });

  const days: ForecastDay[] = [];
  const limiting = new Map<LimitingFactor, number>();
  const clockChanges: ForecastResult['clockChanges'] = [];
  const windowNotes: string[] = [];
  let prevOffset: number | null = null;
  let sendingDays = 0;
  let firstSend: string | null = null;
  let lastSend: string | null = null;
  let remaining = recipients.length * (choice + 1);
  let date = first;
  let dayIndex = 0;
  let stoppedBy: LimitingFactor | null = null;

  for (; dayIndex < horizon && remaining > 0; dayIndex += 1, date = addDays(first, dayIndex)) {
    if (s.endDate && date > s.endDate) {
      stoppedBy = 'end_date';
      break;
    }
    if (!isSendingDate(settings, date)) continue;
    const open = localToUtc(date, windowStart, s.timeZone);
    const offset = offsetMinutes(s.timeZone, open.at);
    if (prevOffset !== null && offset !== prevOffset)
      clockChanges.push({ date, from: formatOffset(prevOffset), to: formatOffset(offset) });
    prevOffset = offset;
    if (open.adjusted === 'gap' && windowNotes.length < 10)
      windowNotes.push(
        `${date}: ${s.windowStart} does not exist because the clocks go forward; sending starts at the first valid minute after it.`,
      );
    if (open.adjusted === 'repeated' && windowNotes.length < 10)
      windowNotes.push(
        `${date}: ${s.windowStart} happens twice because the clocks go back; the first occurrence is used.`,
      );

    for (const d of domainStates.values()) {
      const mine = own.domain?.[d.name]?.[date] ?? 0;
      const cap = globalDomain(d.name);
      const room = Math.max(0, cap - (shared.domain?.[d.name]?.[date] ?? 0) - mine);
      d.left = Math.min(Math.max(0, limits.domainDaily - mine), room);
      d.bound = room < limits.domainDaily - mine ? (cap < limits.domainDaily ? 'global' : 'shared') : null;
      d.sent = 0;
    }
    // The sending hours left on this date, and how many messages the pattern fits into them.
    const close = localToUtc(date, windowEnd, s.timeZone).at;
    const from = date === localToday ? Math.max(now, open.at) : open.at;
    const fits = windowCapacity(settings, close - from);
    for (const b of boxes) {
      const mine = own.mailbox?.[b.id]?.[date] ?? 0;
      const cap = globalMailbox(b.id, date);
      const room = Math.max(0, cap - (shared.mailbox?.[b.id]?.[date] ?? 0) - mine);
      const limit = Math.max(0, limits.mailboxDaily - mine);
      const hours = Math.max(0, fits - mine);
      b.left = Math.min(limit, room, hours);
      b.bound = b.left < limit ? (hours <= room ? 'window' : cap < limits.mailboxDaily ? 'global' : 'shared') : null;
      b.sent = 0;
      b.deferred = [];
      b.day = { initial: 0, followUp1: 0, followUp2: 0 };
    }
    const ownTotal = own.workspace?.[date] ?? 0;
    let campaignLeft = Math.max(0, campaignAllowance(date) - ownTotal);
    const workspaceRoom = Math.max(0, workspaceLimit - (shared.workspace?.[date] ?? 0) - ownTotal);
    let workspaceLeft = workspaceRoom;
    const companyCount = new Map<string, number>();
    const factorsToday = new Set<LimitingFactor>();
    const today: ForecastDay = { date, initial: 0, followUp1: 0, followUp2: 0 };

    /** A limit that stops this mailbox for the rest of the day. */
    const exhausted = (b: BoxState): LimitingFactor | null =>
      b.left <= 0
        ? (b.bound ?? 'mailbox')
        : b.domain.left <= 0
          ? (b.domain.bound ?? 'domain')
          : campaignLeft <= 0
            ? 'campaign'
            : workspaceLeft <= 0
              ? workspaceRoom < workspaceLimit
                ? 'shared'
                : workspaceLimit < WORKSPACE_DAILY_CEILING
                  ? 'global'
                  : 'workspace'
              : null;
    /** A limit that only stops this person today. */
    const personBlocked = (who: RecipientState): LimitingFactor | null => {
      if (who.lastSent === dayIndex) return 'contact';
      if (who.company && (companyCount.get(who.company) ?? 0) >= limits.companyDaily) return 'company';
      return null;
    };
    const record = (b: BoxState, who: RecipientState, step: SequenceStep) => {
      b.left -= 1;
      b.sent += 1;
      b.domain.left -= 1;
      b.domain.sent += 1;
      campaignLeft -= 1;
      workspaceLeft -= 1;
      who.lastSent = dayIndex;
      who.done += 1;
      if (who.company) companyCount.set(who.company, (companyCount.get(who.company) ?? 0) + 1);
      today[STEP_KEY[step]] += 1;
      b.day[STEP_KEY[step]] += 1;
      if (detail && step === 'initial') initialDate[who.index] = date;
      b.stats.total += 1;
      if (step === 'initial') b.stats.initial += 1;
      else b.stats.followUps += 1;
      remaining -= 1;
      // The next step becomes due its delay in calendar days after this one, never earlier.
      if (step === 'initial' && choice >= 1)
        b.fu[0].push({ who, step: 'follow_up_1', due: dayIndex + (delays[0] ?? 1) });
      if (step === 'follow_up_1' && choice >= 2)
        b.fu[1].push({ who, step: 'follow_up_2', due: dayIndex + (delays[1] ?? 1) });
    };

    /** One message for a mailbox: the oldest due follow-up first, else the next initial email. */
    const take = (b: BoxState): boolean => {
      // Bounded scan: a few people skipped per turn when a company or contact limit blocks them.
      for (let attempts = 0; attempts < 8; attempts += 1) {
        const stop = exhausted(b);
        if (stop) {
          factorsToday.add(stop);
          return false;
        }
        const a = b.fu[0][b.fuHead[0]];
        const c = b.fu[1][b.fuHead[1]];
        const dueA = a && a.due <= dayIndex ? a : null;
        const dueC = c && c.due <= dayIndex ? c : null;
        const which: 0 | 1 | null = dueA && dueC ? (dueA.due <= dueC.due ? 0 : 1) : dueA ? 0 : dueC ? 1 : null;
        if (which !== null) {
          const fu = which === 0 ? dueA : dueC;
          if (!fu) return false;
          b.fuHead[which] += 1;
          const blocked = personBlocked(fu.who);
          if (blocked) {
            factorsToday.add(blocked);
            // Try again tomorrow; the order of the rest is kept.
            b.fu[which].push({ ...fu, due: dayIndex + 1 });
            continue;
          }
          record(b, fu.who, fu.step);
          return true;
        }
        const who = b.initial[b.initialHead];
        if (!who) return false;
        b.initialHead += 1;
        const blocked = personBlocked(who);
        if (blocked) {
          factorsToday.add(blocked);
          b.deferred.push(who);
          continue;
        }
        record(b, who, 'initial');
        return true;
      }
      return false;
    };

    let progress = true;
    while (progress) {
      progress = false;
      for (const b of boxes) if (take(b)) progress = true;
    }
    for (const [index, b] of boxes.entries()) {
      if (detail && b.sent > 0) loads.push({ mailbox: index, date, ...b.day });
      // Initial emails skipped today for a company limit go first tomorrow.
      if (b.deferred.length > 0) b.initial.splice(b.initialHead, 0, ...b.deferred);
      // Drop consumed queue heads now and then so memory stays bounded.
      for (const k of [0, 1] as const) {
        if (b.fuHead[k] > 1000) {
          b.fu[k].splice(0, b.fuHead[k]);
          b.fuHead[k] = 0;
        }
      }
      if (b.sent > b.stats.peak) b.stats.peak = b.sent;
    }
    for (const d of domainStates.values()) {
      d.total += d.sent;
      if (d.sent > d.peak) d.peak = d.sent;
    }

    const total = today.initial + today.followUp1 + today.followUp2;
    for (const f of factorsToday) limiting.set(f, (limiting.get(f) ?? 0) + 1);
    if (total > 0) {
      sendingDays += 1;
      firstSend ??= date;
      lastSend = date;
      days.push(today);
    }
  }
  if (remaining > 0 && !stoppedBy && dayIndex >= horizon) stoppedBy = 'horizon';
  if (stoppedBy) limiting.set(stoppedBy, (limiting.get(stoppedBy) ?? 0) + 1);

  const totals = { initial: 0, followUp1: 0, followUp2: 0, total: 0, maxPossible: recipients.length * (choice + 1) };
  for (const d of days) {
    totals.initial += d.initial;
    totals.followUp1 += d.followUp1;
    totals.followUp2 += d.followUp2;
  }
  totals.total = totals.initial + totals.followUp1 + totals.followUp2;
  const unfitted: number[] = [];
  let unfinishedContacts = 0;
  for (const p of people) {
    if (p.done < choice + 1) {
      unfinishedContacts += 1;
      if (unfitted.length < 100) unfitted.push(p.index);
    }
  }
  const peakDay = days.reduce((m, d) => Math.max(m, d.initial + d.followUp1 + d.followUp2), 0);
  const busiest = boxes.reduce((m, b) => Math.max(m, b.stats.peak), 0);
  return {
    startDate: s.startDate,
    firstSendDate: firstSend,
    lastSendDate: lastSend,
    nextEligibleAt: nextEligibleTime(settings, now),
    sendingDays,
    calendarDays: firstSend && lastSend ? daysBetween(firstSend, lastSend) + 1 : 0,
    days,
    totals,
    peakDay,
    averagePerSendingDay: sendingDays > 0 ? Math.round((totals.total / sendingDays) * 10) / 10 : 0,
    perMailbox: boxes.map((b) => ({ id: b.id, email: b.email, domain: b.domain.name, ...b.stats })),
    perDomain: [...domainStates.values()].map((d) => ({
      domain: d.name,
      mailboxes: boxes.filter((b) => b.domain === d).length,
      total: d.total,
      peak: d.peak,
    })),
    unfinished: {
      contacts: unfinishedContacts,
      messages: totals.maxPossible - totals.total,
      initial: recipients.length - totals.initial,
      followUp1: (choice >= 1 ? recipients.length : 0) - totals.followUp1,
      followUp2: (choice >= 2 ? recipients.length : 0) - totals.followUp2,
    },
    unfittedRecipients: unfitted,
    limiting: [...limiting.entries()].map(([factor, n]) => ({ factor, days: n })).sort((a, b) => b.days - a.days),
    clockChanges,
    windowNotes,
    spacingMinutes: busiest > 0 ? Math.max(1, Math.floor((windowEnd - windowStart) / busiest)) : null,
    problems,
    ...(detail ? { plan: { initialDate, loads } } : {}),
  };
}
