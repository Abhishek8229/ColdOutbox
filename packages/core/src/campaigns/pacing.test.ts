import { describe, expect, it } from 'vitest';
import { forecastCampaign } from './forecast.ts';
import {
  MIN_GAP_MS,
  avoidBusy,
  busyPoints,
  campaignGapMs,
  sharedGapMs,
  formatGap,
  minGapMs,
  pacingFigures,
  placeInPeriod,
  planDay,
  windowCapacity,
} from './pacing.ts';
import {
  planLaunchTimes,
  replanBacklog,
  sendingPeriods,
  type BacklogItem,
  type BacklogResult,
} from './schedule-plan.ts';
import { wallTime } from './calendar.ts';
import {
  changedSections,
  defaultSettings,
  normalizeSettings,
  settingsProblems,
  type CampaignSettings,
} from './settings.ts';

const MIN = 60_000;
const OPEN = Date.parse('2027-01-04T08:30:00Z'); // a Monday
const CLOSE = Date.parse('2027-01-04T13:00:00Z');
const MAILBOXES = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
];

function settings(patch: (s: CampaignSettings) => void = () => undefined): CampaignSettings {
  const s = defaultSettings('UTC');
  s.schedule = {
    ...s.schedule,
    startDate: '2027-01-04',
    days: [1, 2, 3, 4, 5],
    windowStart: '08:30',
    windowEnd: '13:00',
  };
  s.senders.mailboxIds = [MAILBOXES[0] ?? ''];
  s.limits = { mailboxDaily: 20, domainDaily: 600, campaignDaily: 2000, companyDaily: 20 };
  s.sequence.followUps = 0;
  s.pacing = { pattern: 'randomized' };
  patch(s);
  return normalizeSettings(s);
}

const gaps = (t: number[]) => t.slice(1).map((x, i) => x - (t[i] ?? 0));
const inside = (t: number[], open: number, close: number) => t.every((x) => x >= open && x < close);
const ordered = (t: number[]) => t.every((x, i) => i === 0 || x > (t[i - 1] ?? 0));

describe('fixed distribution', () => {
  it('spaces 20 emails exactly 13 minutes 30 seconds apart through 8:30 to 13:00', () => {
    const s = settings((x) => (x.pacing = { pattern: 'fixed' }));
    const t = planDay({ settings: s, open: OPEN, close: CLOSE, count: 20, seed: 'a' });
    expect(t).toHaveLength(20);
    expect(new Date(t[0] ?? 0).toISOString()).toBe('2027-01-04T08:30:00.000Z');
    expect(new Date(t[1] ?? 0).toISOString()).toBe('2027-01-04T08:43:30.000Z');
    expect(new Date(t[19] ?? 0).toISOString()).toBe('2027-01-04T12:46:30.000Z');
    expect(new Set(gaps(t))).toEqual(new Set([13.5 * MIN]));
    const f = pacingFigures(s, CLOSE - OPEN, 20);
    expect(formatGap(f.averageGapMs ?? 0)).toBe('13 minutes 30 seconds');
    // No rounding drift over a long run: the 7th of 7 in a 7-hour window is exactly 6 hours in.
    const long = planDay({ settings: s, open: 0, close: 7 * 3_600_000, count: 7, seed: 'a' });
    expect(long[6]).toBe(6 * 3_600_000);
  });
});

describe('randomized distribution', () => {
  const s = settings();
  const t = planDay({ settings: s, open: OPEN, close: CLOSE, count: 20, seed: 'campaign:mailbox:2027-01-04' });

  it('covers the whole window in balanced slots with varied, never-too-short gaps', () => {
    expect(t).toHaveLength(20);
    expect(ordered(t)).toBe(true);
    expect(inside(t, OPEN, CLOSE)).toBe(true);
    const slot = (CLOSE - OPEN) / 20;
    // Each message stays inside its own slot: no clusters and no long empty stretches.
    t.forEach((x, k) => {
      expect(x).toBeGreaterThanOrEqual(OPEN + k * slot);
      expect(x).toBeLessThan(OPEN + (k + 1) * slot);
    });
    const g = gaps(t);
    expect(Math.min(...g)).toBeGreaterThanOrEqual(Math.max(MIN_GAP_MS, 0.4 * slot) - 1);
    expect(Math.max(...g)).toBeLessThanOrEqual(1.6 * slot + 1);
    expect(new Set(g.map((x) => Math.round(x / 1000))).size).toBeGreaterThan(10);
    // The first is near the opening and the last near the close.
    expect(t[0] ?? 0).toBeLessThan(OPEN + slot);
    expect(t[19] ?? 0).toBeGreaterThan(CLOSE - slot);
  });

  it('is stable for one seed and varies between days and mailboxes', () => {
    expect(planDay({ settings: s, open: OPEN, close: CLOSE, count: 20, seed: 'campaign:mailbox:2027-01-04' })).toEqual(
      t,
    );
    const nextDay = planDay({ settings: s, open: OPEN, close: CLOSE, count: 20, seed: 'campaign:mailbox:2027-01-05' });
    expect(nextDay).not.toEqual(t);
    const other = planDay({
      settings: s,
      open: OPEN,
      close: CLOSE,
      count: 20,
      seed: 'campaign:other:2027-01-04',
      phase: 0.5,
      lanes: 2,
    });
    expect(other).not.toEqual(t);
    expect(other.filter((x) => t.includes(x))).toHaveLength(0);
  });

  it('keeps the two-minute floor when the window is crowded, and plans a single email inside the window', () => {
    const crowded = planDay({ settings: s, open: OPEN, close: OPEN + 60 * MIN, count: 200, seed: 'x' });
    expect(crowded).toHaveLength(30);
    expect(Math.min(...gaps(crowded))).toBeGreaterThanOrEqual(MIN_GAP_MS - 1);
    expect(inside(crowded, OPEN, OPEN + 60 * MIN)).toBe(true);
    const one = planDay({ settings: s, open: OPEN, close: CLOSE, count: 1, seed: 'x' });
    expect(one).toHaveLength(1);
    expect(inside(one, OPEN, CLOSE)).toBe(true);
    expect(planDay({ settings: s, open: OPEN, close: OPEN, count: 5, seed: 'x' })).toEqual([]);
  });
});

describe('several mailboxes', () => {
  it('gives each mailbox its own lane, so combined sends interleave instead of clustering', () => {
    const s = settings((x) => (x.senders.mailboxIds = [...MAILBOXES]));
    const all = MAILBOXES.flatMap((id, k) =>
      planDay({ settings: s, open: OPEN, close: CLOSE, count: 4, seed: `c:${id}`, phase: k / 3, lanes: 3 }),
    ).sort((a, b) => a - b);
    expect(all).toHaveLength(12);
    // A 67.5-minute slot per mailbox, three lanes: combined gaps never fall below a few minutes.
    expect(Math.min(...gaps(all))).toBeGreaterThanOrEqual(5 * MIN);
  });
});

describe('custom interval', () => {
  it('keeps every gap inside the chosen range and treats equal values as a fixed interval', () => {
    const s = settings((x) => (x.pacing = { pattern: 'custom', minMinutes: 10, maxMinutes: 20 }));
    const t = planDay({ settings: s, open: OPEN, close: CLOSE, count: 20, seed: 'c' });
    expect(t).toHaveLength(20);
    expect(inside(t, OPEN, CLOSE)).toBe(true);
    for (const g of gaps(t)) {
      expect(g).toBeGreaterThanOrEqual(10 * MIN - 1);
      expect(g).toBeLessThanOrEqual(20 * MIN + 1);
    }
    const eq = settings((x) => (x.pacing = { pattern: 'custom', minMinutes: 15, maxMinutes: 15 }));
    const e = planDay({ settings: eq, open: OPEN, close: CLOSE, count: 10, seed: 'c' });
    expect(new Set(gaps(e))).toEqual(new Set([15 * MIN]));
    expect(e[0]).toBe(OPEN);
    expect(minGapMs(eq)).toBe(15 * MIN);
  });

  it('fits only what the minimum interval allows and says when the range cannot cover the window', () => {
    const s = settings((x) => (x.pacing = { pattern: 'custom', minMinutes: 15, maxMinutes: 20 }));
    // 270 minutes at 15 minutes apart: 18 emails (the first at the opening, the 18th 255 minutes later).
    expect(windowCapacity(s, CLOSE - OPEN)).toBe(18);
    expect(planDay({ settings: s, open: OPEN, close: CLOSE, count: 30, seed: 'c' })).toHaveLength(18);
    const few = pacingFigures(s, CLOSE - OPEN, 5);
    expect(few.shortOfWindow).toBe(true);
    const t = planDay({ settings: s, open: OPEN, close: CLOSE, count: 5, seed: 'c' });
    for (const g of gaps(t)) expect(g).toBeLessThanOrEqual(20 * MIN + 1);
  });

  it('is validated: bounds are clamped when stored and an inverted range is a problem to fix', () => {
    const s = normalizeSettings({
      ...defaultSettings('UTC'),
      pacing: { pattern: 'custom', minMinutes: 0, maxMinutes: 99_999 },
    });
    expect(s.pacing).toEqual({ pattern: 'custom', minMinutes: 2, maxMinutes: 720 });
    const inverted = settings((x) => (x.pacing = { pattern: 'custom', minMinutes: 30, maxMinutes: 10 }));
    expect(settingsProblems('x', inverted, 1).map((p) => p.field)).toContain('pacing');
    // An inverted range never plans a gap below the minimum.
    const t = planDay({ settings: inverted, open: OPEN, close: CLOSE, count: 5, seed: 'c' });
    expect(Math.min(...gaps(t))).toBeGreaterThanOrEqual(30 * MIN - 1);
  });
});

describe('settings compatibility', () => {
  it('keeps campaigns saved before patterns on the original fixed pace, and records a change of pattern', () => {
    const legacy = normalizeSettings(defaultSettings('UTC'));
    expect('pacing' in legacy).toBe(false);
    expect(minGapMs(legacy)).toBe(16 * MIN); // 480 minutes over 30 a day
    const t = planDay({ settings: legacy, open: 0, close: 480 * MIN, count: 30, seed: 'x' });
    expect(new Set(gaps(t))).toEqual(new Set([16 * MIN]));
    const changed = normalizeSettings({ ...legacy, pacing: { pattern: 'fixed' } });
    expect(changedSections(legacy, changed)).toEqual(['schedule']);
  });
});

describe('placing and avoiding busy times', () => {
  const at2 = (at: number) => ({ at, gap: 2 * MIN });
  it('moves clashing times just past a busy one and drops what no longer fits', () => {
    const out = avoidBusy([OPEN, OPEN + 10 * MIN], [at2(OPEN + MIN)], 2 * MIN, CLOSE);
    expect(out).toEqual([OPEN + 3 * MIN, OPEN + 10 * MIN]);
    expect(avoidBusy([CLOSE - MIN], [at2(CLOSE - MIN)], 2 * MIN, CLOSE)).toEqual([]);
  });

  it('places a follow-up into the longest free stretch after its eligible time', () => {
    const busy = [OPEN, OPEN + 20 * MIN, OPEN + 120 * MIN, OPEN + 130 * MIN].map(at2);
    const at = placeInPeriod({ start: OPEN + 5 * MIN, close: CLOSE, busy, seed: 's', randomized: false });
    // The longest free stretch is after 10:42 (10:40 plus the gap), to the close.
    expect(at).toBe(Math.floor(OPEN + 132 * MIN + (CLOSE - 1 - OPEN - 132 * MIN) / 2));
    expect(placeInPeriod({ start: OPEN + 5 * MIN, close: CLOSE, busy: [], seed: 's', randomized: false })).toBe(
      OPEN + 5 * MIN,
    );
    // A full stretch: nothing fits and the caller tries the next day.
    const full = Array.from({ length: 136 }, (_, k) => at2(OPEN + k * 2 * MIN));
    expect(placeInPeriod({ start: OPEN, close: CLOSE, busy: full, seed: 's', randomized: true })).toBeNull();
  });

  it('keeps a custom interval from its own messages and only the shared gap from other campaigns', () => {
    const a = settings((x) => (x.pacing = { pattern: 'custom', minMinutes: 30, maxMinutes: 40 }));
    const b = settings((x) => (x.pacing = { pattern: 'custom', minMinutes: 10, maxMinutes: 20 }));
    const r = settings();
    expect([sharedGapMs(a), campaignGapMs(a)]).toEqual([2 * MIN, 30 * MIN]);
    expect([sharedGapMs(r), campaignGapMs(r)]).toEqual([2 * MIN, 0]);
    // A's own message at 9:00 keeps A 30 minutes away; B's message at 9:40 only 2 minutes.
    const busyForA = busyPoints(a, [OPEN + 30 * MIN], [OPEN + 70 * MIN]);
    expect(busyForA).toEqual([
      { at: OPEN + 30 * MIN, gap: 30 * MIN },
      { at: OPEN + 70 * MIN, gap: 2 * MIN },
    ]);
    expect(avoidBusy([OPEN + 40 * MIN, OPEN + 71 * MIN], busyForA, 30 * MIN, CLOSE)).toEqual([
      OPEN + 60 * MIN,
      OPEN + 90 * MIN,
    ]);
    // B, seeing A's messages as another campaign's, keeps only 2 minutes from them and 10 from its own.
    const busyForB = busyPoints(b, [OPEN + 50 * MIN], [OPEN + 30 * MIN]);
    expect(avoidBusy([OPEN + 31 * MIN], busyForB, 10 * MIN, CLOSE)).toEqual([OPEN + 32 * MIN]);
    // Legacy campaigns keep their fixed pace from every campaign's messages, as before.
    const legacy = normalizeSettings({ ...defaultSettings('UTC') });
    expect(sharedGapMs(legacy)).toBe(16 * MIN);
    expect(campaignGapMs(legacy)).toBe(0);
  });
});
describe('calendar', () => {
  it('skips quiet days, excluded dates and stops at the end date', () => {
    const s = settings((x) => {
      x.schedule.excluded = [{ from: '2027-01-05', to: '2027-01-05', label: 'Holiday' }];
      x.schedule.endDate = '2027-01-11';
    });
    const dates = sendingPeriods(s, OPEN - 3_600_000).map((p) => p.date);
    expect(dates).toEqual(['2027-01-04', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-11']);
  });

  it('keeps planned times inside the local window across a clock change', () => {
    const s = settings((x) => {
      x.schedule.timeZone = 'America/New_York';
      x.schedule.startDate = '2027-03-12';
      x.schedule.days = [1, 2, 3, 4, 5, 6, 7];
      x.schedule.windowStart = '09:00';
      x.schedule.windowEnd = '17:00';
    });
    const periods = sendingPeriods(s, Date.parse('2027-03-12T00:00:00Z'), 4);
    for (const p of periods) {
      expect(p.close - p.open).toBe(8 * 3_600_000);
      const t = planDay({ settings: s, open: p.from, close: p.close, count: 25, seed: p.date });
      for (const x of t) {
        const w = wallTime('America/New_York', x);
        expect(w.date).toBe(p.date);
        expect(w.minutes).toBeGreaterThanOrEqual(9 * 60);
        expect(w.minutes).toBeLessThan(17 * 60);
      }
    }
  });
});

describe('capacity in the forecast', () => {
  const mailboxes = MAILBOXES.map((id, i) => ({ id, email: `box${String(i)}@one.test`, domain: 'one.test' }));

  it('fits only what the custom interval allows and only what is left of today', () => {
    const s = settings((x) => (x.pacing = { pattern: 'custom', minMinutes: 15, maxMinutes: 20 }));
    const s30 = { ...s, limits: { ...s.limits, mailboxDaily: 30 } };
    const recipients = Array.from({ length: 30 }, () => ({ mailbox: 0, company: null }));
    const f = forecastCampaign({ settings: s30, recipients, mailboxes: mailboxes.slice(0, 1), now: OPEN - MIN });
    expect(f.days[0]).toMatchObject({ date: '2027-01-04', initial: 18 });
    expect(f.limiting.map((l) => l.factor)).toContain('window');
    // At 12:00 an hour is left: five emails at least 15 minutes apart.
    const late = forecastCampaign({
      settings: s30,
      recipients,
      mailboxes: mailboxes.slice(0, 1),
      now: OPEN + 210 * MIN,
    });
    expect(late.days[0]).toMatchObject({ date: '2027-01-04', initial: 4 });
  });

  it('counts other campaigns against the shared ceilings and gradual sending day by day', () => {
    const s = settings();
    const recipients = Array.from({ length: 20 }, () => ({ mailbox: 0, company: null }));
    const shared = forecastCampaign({
      settings: s,
      recipients,
      mailboxes: mailboxes.slice(0, 1),
      now: OPEN - MIN,
      shared: { mailbox: { [MAILBOXES[0] ?? '']: { '2027-01-04': 195 } } },
    });
    expect(shared.days[0]?.initial).toBe(5);
    expect(shared.limiting.map((l) => l.factor)).toContain('shared');
    const gradual = forecastCampaign({
      settings: { ...s, gradual: { startDaily: 5, stepDaily: 2 } },
      recipients,
      mailboxes: mailboxes.slice(0, 1),
      now: OPEN - MIN,
    });
    expect(gradual.days.slice(0, 3).map((d) => d.initial)).toEqual([5, 7, 8]);
  });
});

describe('launch plan', () => {
  const mailboxes = MAILBOXES.map((id, i) => ({ id, email: `box${String(i)}@one.test`, domain: 'one.test' }));

  it('shares each day between initial emails and expected follow-ups, inside the window and the limits', () => {
    const s = settings((x) => {
      x.sequence.followUps = 1;
      x.sequence.followUp1.delayDays = 1;
    });
    const recipients = Array.from({ length: 40 }, () => ({ mailbox: 0, company: null }));
    const plan = planLaunchTimes({
      settings: s,
      mailboxes: mailboxes.slice(0, 1),
      recipients,
      now: OPEN - MIN,
      seed: 'camp',
      slotDays: 5,
    });
    expect(plan.times.every((t) => t !== null)).toBe(true);
    const byDay = new Map<string, number[]>();
    for (const t of plan.times) {
      const d = wallTime('UTC', t ?? 0).date;
      byDay.set(d, [...(byDay.get(d) ?? []), t ?? 0]);
    }
    for (const [, list] of byDay) {
      list.sort((a, b) => a - b);
      expect(Math.min(...gaps(list), Infinity)).toBeGreaterThanOrEqual(MIN_GAP_MS - 1);
    }
    // Every day holds at most the mailbox limit, initial emails and projected follow-ups together.
    const slotsByDay = new Map<string, number>();
    for (const sl of plan.slots) slotsByDay.set(sl.date, (slotsByDay.get(sl.date) ?? 0) + 1);
    for (const n of slotsByDay.values()) expect(n).toBeLessThanOrEqual(20);
    expect(plan.slots.some((sl) => sl.kind === 'follow_up_1' && sl.projected)).toBe(true);
    // Stable: the same inputs give the same times.
    expect(
      planLaunchTimes({ settings: s, mailboxes: mailboxes.slice(0, 1), recipients, now: OPEN - MIN, seed: 'camp' })
        .times,
    ).toEqual(plan.times);
  });

  it('does not line up several mailboxes and keeps clear of times other campaigns hold', () => {
    const s = settings((x) => (x.senders.mailboxIds = [...MAILBOXES]));
    const recipients = Array.from({ length: 60 }, (_, i) => ({ mailbox: i % 3, company: null }));
    const busy = { [MAILBOXES[0] ?? '']: [{ at: OPEN + 30 * MIN, gap: 2 * MIN }] };
    const plan = planLaunchTimes({ settings: s, mailboxes, recipients, now: OPEN - MIN, seed: 'camp', busy });
    const all = plan.times.map((t) => t ?? 0);
    expect(new Set(all).size).toBe(60);
    const first = plan.times.filter((_, i) => i % 3 === 0).map((t) => t ?? 0);
    expect(first.every((t) => Math.abs(t - (OPEN + 30 * MIN)) >= 2 * MIN)).toBe(true);
  });
});

describe('recovery after downtime', () => {
  const s = settings((x) => (x.pacing = { pattern: 'fixed' }));
  const planned = planDay({ settings: s, open: OPEN, close: CLOSE, count: 20, seed: 'x' });
  const items = planned.slice(8).map((dueAt, i) => ({ id: `i${String(i).padStart(2, '0')}`, dueAt, followUp: false }));
  const timeOf = (r: BacklogResult, it: BacklogItem) => r.changes.find((c) => c.id === it.id)?.dueAt ?? it.dueAt;

  it('spreads the rest of the day again from the return time instead of sending the backlog at once', () => {
    const now = Date.parse('2027-01-04T11:00:00Z');
    const r = replanBacklog({ settings: s, seed: 'c', mailboxId: 'm', now, items, usedToday: 8, allowance: 20 });
    const times = items.map((it) => timeOf(r, it)).sort((a, b) => a - b);
    expect(times).toHaveLength(12);
    expect(times.every((t) => t >= now && t < CLOSE)).toBe(true);
    expect(Math.min(...gaps(times))).toBeGreaterThanOrEqual(6.75 * MIN - 1);
    // Repeating it with the same inputs changes nothing further.
    const again = items.map((it) => ({ ...it, dueAt: timeOf(r, it) }));
    expect(
      replanBacklog({ settings: s, seed: 'c', mailboxId: 'm', now, items: again, usedToday: 8, allowance: 20 }).changes,
    ).toEqual([]);
  });

  it('defers what no longer fits to the next sending day without exceeding its allowance', () => {
    const tomorrow = planDay({ settings: s, open: OPEN + 86_400_000, close: CLOSE + 86_400_000, count: 20, seed: 'y' });
    const all = [
      ...items,
      ...tomorrow.map((dueAt, i) => ({ id: `t${String(i).padStart(2, '0')}`, dueAt, followUp: false })),
    ];
    const now = Date.parse('2027-01-04T12:50:00Z');
    const r = replanBacklog({ settings: s, seed: 'c', mailboxId: 'm', now, items: all, usedToday: 8, allowance: 20 });
    const final = all.map((it) => timeOf(r, it));
    const today = final.filter((t) => t < CLOSE);
    expect(today.length).toBeLessThanOrEqual(2);
    expect(today.every((t) => t >= now)).toBe(true);
    const day2 = final.filter((t) => t >= OPEN + 86_400_000 && t < CLOSE + 86_400_000);
    expect(day2).toHaveLength(20);
    expect(final.filter((t) => t >= CLOSE + 86_400_000).length).toBe(32 - today.length - 20);
    expect(final.every((t) => t >= now)).toBe(true);
  });

  it('never moves a follow-up earlier than its time', () => {
    const now = Date.parse('2027-01-04T11:00:00Z');
    const late = { id: 'f', dueAt: CLOSE - 5 * MIN, followUp: true };
    const r = replanBacklog({
      settings: s,
      seed: 'c',
      mailboxId: 'm',
      now,
      items: [...items.slice(0, 3), late],
      usedToday: 8,
      allowance: 20,
    });
    const f = r.changes.find((c) => c.id === 'f');
    expect(f === undefined || f.dueAt >= late.dueAt).toBe(true);
  });
});

/**
 * Simulated time for a long backlog: the worker runs the re-plan, every message planned before the
 * next run "goes out", and the run continues where it parked the rest ('replan_pending'), exactly as
 * the worker does when it reaches that opening. Returns each message's final time.
 */
function simulateRecovery(input: {
  settings: CampaignSettings;
  items: BacklogItem[];
  now: number;
  allowance: number;
  busy?: number[];
  mailboxId?: string;
}) {
  const due = new Map(input.items.map((it) => [it.id, it.dueAt]));
  const follow = new Map(input.items.map((it) => [it.id, it.followUp]));
  const sentAt = new Map<string, number>();
  const ended = new Set<string>();
  let now = input.now;
  let runs = 0;
  for (; runs < 500; runs += 1) {
    const open = [...due.entries()].filter(([id]) => !sentAt.has(id) && !ended.has(id));
    if (open.length === 0) break;
    const r = replanBacklog({
      settings: input.settings,
      seed: 'sim',
      mailboxId: input.mailboxId ?? MAILBOXES[0] ?? '',
      now,
      items: open.map(([id, dueAt]) => ({ id, dueAt, followUp: follow.get(id) ?? false })),
      usedToday: 0,
      allowance: input.allowance,
      busy: input.busy,
    });
    for (const c of r.changes) due.set(c.id, c.dueAt);
    for (const id of r.ended) ended.add(id);
    const pending = r.changes.filter((c) => c.reason === 'replan_pending').map((c) => c.dueAt);
    if (pending.length === 0) {
      for (const [id] of open) if (!ended.has(id)) sentAt.set(id, due.get(id) ?? 0);
      break;
    }
    // Time moves to the next run: everything planned before it goes out.
    const next = Math.min(...pending);
    for (const [id] of open) {
      const at = due.get(id) ?? 0;
      if (!ended.has(id) && at < next) sentAt.set(id, at);
    }
    now = next;
  }
  return { sentAt, ended, runs };
}

describe('long recovery in chunks', () => {
  const s = settings((x) => {
    x.schedule.windowStart = '09:00';
    x.schedule.windowEnd = '17:00';
    x.pacing = { pattern: 'randomized' };
  });
  const DAY = 86_400_000;
  // A 20-a-day plan over 90 sending days; the worker was down for the first three of them.
  const periods = sendingPeriods(s, Date.parse('2027-01-04T00:00:00Z'), 90);
  const items: BacklogItem[] = periods.flatMap((p, d) =>
    planDay({ settings: s, open: p.from, close: p.close, count: 20, seed: p.date }).map((dueAt, k) => ({
      id: `d${String(d).padStart(3, '0')}-${String(k).padStart(2, '0')}`,
      dueAt,
      followUp: k % 4 === 3,
    })),
  );
  const back = (periods[3]?.open ?? 0) - 3_600_000;

  it('continues past 60 sending days, chunk by chunk, losing and duplicating nothing', () => {
    const { sentAt, ended, runs } = simulateRecovery({ settings: s, items, now: back, allowance: 20 });
    expect(runs).toBeGreaterThan(5);
    expect(ended.size).toBe(0);
    expect(sentAt.size).toBe(items.length);
    const times = [...sentAt.values()].sort((a, b) => a - b);
    expect(times.every((t) => t >= back)).toBe(true);
    expect(Math.min(...gaps(times))).toBeGreaterThanOrEqual(MIN_GAP_MS - 1);
    // Every message inside a sending window, never more than 20 on one day, and the backlog only adds days.
    const perDay = new Map<string, number>();
    for (const t of times) {
      const w = wallTime('UTC', t);
      expect(w.minutes).toBeGreaterThanOrEqual(9 * 60);
      expect(w.minutes).toBeLessThan(17 * 60);
      expect([6, 7]).not.toContain(new Date(t).getUTCDay() === 0 ? 7 : new Date(t).getUTCDay());
      perDay.set(w.date, (perDay.get(w.date) ?? 0) + 1);
    }
    expect(Math.max(...perDay.values())).toBeLessThanOrEqual(20);
    expect(perDay.size).toBe(90);
    // Spans far more than 60 sending days, and the 60 overdue messages only push the end out by three days.
    const last = times[times.length - 1] ?? 0;
    expect(last).toBeGreaterThan((periods[60]?.open ?? 0) + 25 * DAY);
    // Follow-ups never earlier than planned.
    for (const it of items) if (it.followUp) expect(sentAt.get(it.id) ?? 0).toBeGreaterThanOrEqual(it.dueAt);
  });

  it('keeps clear of slots other campaigns already hold in the mailbox', () => {
    const busy = periods.slice(3, 30).map((p) => p.from + 60 * MIN);
    const { sentAt } = simulateRecovery({ settings: s, items, now: back, allowance: 20, busy });
    for (const t of sentAt.values()) for (const b of busy) expect(Math.abs(t - b)).toBeGreaterThanOrEqual(2 * MIN);
    expect(sentAt.size).toBe(items.length);
  });

  it('survives a restart: running the same step twice changes nothing more', () => {
    const open = items.map((it) => ({ ...it }));
    const r1 = replanBacklog({
      settings: s,
      seed: 'sim',
      mailboxId: 'm',
      now: back,
      items: open,
      usedToday: 0,
      allowance: 20,
    });
    const applied = open.map((it) => ({ ...it, dueAt: r1.changes.find((c) => c.id === it.id)?.dueAt ?? it.dueAt }));
    const r2 = replanBacklog({
      settings: s,
      seed: 'sim',
      mailboxId: 'm',
      now: back,
      items: applied,
      usedToday: 0,
      allowance: 20,
    });
    expect(r1.changes.some((c) => c.reason === 'replan_pending')).toBe(true);
    expect(r2.changes).toEqual([]);
  });

  it('reports what the end date leaves unsent instead of stranding it', () => {
    const ending = { ...s, schedule: { ...s.schedule, endDate: periods[70]?.date ?? null } };
    const kept = items.filter((it) => it.dueAt < (periods[71]?.open ?? 0));
    const { sentAt, ended } = simulateRecovery({ settings: ending, items: kept, now: back, allowance: 20 });
    expect(sentAt.size + ended.size).toBe(kept.length);
    expect(ended.size).toBe(60);
    for (const t of sentAt.values()) expect(wallTime('UTC', t).date <= (periods[70]?.date ?? '')).toBe(true);
  });
});

describe('long-running coordination', () => {
  const mailboxes = MAILBOXES.map((id, i) => ({ id, email: `box${String(i)}@one.test`, domain: 'one.test' }));

  it('counts other campaigns on a shared mailbox on every date, 14, 31, 90, 120 and 180 days ahead', () => {
    const s = settings((x) => {
      x.limits.mailboxDaily = 200;
      x.schedule.days = [1, 2, 3, 4, 5, 6, 7];
      x.schedule.windowStart = '08:00';
      x.schedule.windowEnd = '18:00';
    });
    const busyDates: Record<string, number> = {};
    for (const p of sendingPeriods(s, OPEN - MIN, 200)) busyDates[p.date] = 150;
    const recipients = Array.from({ length: 9500 }, () => ({ mailbox: 0, company: null }));
    const f = forecastCampaign({
      settings: s,
      recipients,
      mailboxes: mailboxes.slice(0, 1),
      now: OPEN - MIN,
      shared: { mailbox: { [MAILBOXES[0] ?? '']: busyDates } },
    });
    expect(f.days.length).toBeGreaterThan(180);
    for (const d of f.days.slice(0, 190)) expect(d.initial + d.followUp1 + d.followUp2).toBeLessThanOrEqual(50);
    // When the other campaign leaves, the same dates open up again.
    const alone = forecastCampaign({ settings: s, recipients, mailboxes: mailboxes.slice(0, 1), now: OPEN - MIN });
    expect(Math.max(...alone.days.map((d) => d.initial + d.followUp1 + d.followUp2))).toBe(200);
  });
});

describe('nine campaigns, nine mailboxes, three domains', () => {
  const ids = Array.from({ length: 9 }, (_, i) => `0000000${String(i)}-0000-4000-8000-000000000000`);
  const boxes = ids.map((id, i) => ({
    id,
    email: `box${String(i)}@d${String(Math.floor(i / 3))}.example`,
    domain: `d${String(Math.floor(i / 3))}.example`,
  }));
  const patterns = ['randomized', 'fixed', 'custom'] as const;

  it('plans months of initial emails and follow-ups within every limit, all accounted for', () => {
    const now = Date.parse('2027-01-04T07:00:00Z');
    const shared = {
      mailbox: {} as Record<string, Record<string, number>>,
      domain: {} as Record<string, Record<string, number>>,
      workspace: {} as Record<string, number>,
    };
    const add = (rec: Record<string, number>, date: string, n: number) => (rec[date] = (rec[date] ?? 0) + n);
    const perDomainDay = new Map<string, number>();
    let total = 0;
    for (const [k, box] of boxes.entries()) {
      const s = settings((x) => {
        x.senders.mailboxIds = [box.id];
        x.schedule.windowStart = '09:00';
        x.schedule.windowEnd = '17:00';
        x.limits = { mailboxDaily: 20, domainDaily: 60, campaignDaily: 2000, companyDaily: 20 };
        x.sequence.followUps = 1;
        x.sequence.followUp1.delayDays = 3;
        const pattern = patterns[k % 3] ?? 'randomized';
        x.pacing = pattern === 'custom' ? { pattern, minMinutes: 10, maxMinutes: 20 } : { pattern };
      });
      const recipients = Array.from({ length: 1200 }, (_, i) => ({
        mailbox: 0,
        company: `co${String(k)}-${String(i % 400)}`,
      }));
      const plan = planLaunchTimes({
        settings: s,
        mailboxes: [box],
        recipients,
        now,
        seed: `campaign-${String(k)}`,
        shared,
      });
      const f = plan.forecast;
      // Every person planned, every message accounted for: 1,200 initial emails and 1,200 follow-ups.
      expect(plan.times.every((t) => t !== null)).toBe(true);
      expect(f.totals).toMatchObject({ initial: 1200, followUp1: 1200, total: 2400 });
      expect(f.unfinished.messages).toBe(0);
      expect(f.calendarDays).toBeGreaterThan(150);
      // Never more than 20 a day from the mailbox, follow-ups included.
      for (const l of f.plan?.loads ?? []) {
        const n = l.initial + l.followUp1 + l.followUp2;
        expect(n).toBeLessThanOrEqual(20);
        add((shared.mailbox[box.id] ??= {}), l.date, n);
        add((shared.domain[box.domain] ??= {}), l.date, n);
        add(shared.workspace, l.date, n);
        perDomainDay.set(`${box.domain}|${l.date}`, (perDomainDay.get(`${box.domain}|${l.date}`) ?? 0) + n);
      }
      // Times inside the window, spaced by the campaign's own minimum.
      const times = plan.times.map((t) => t ?? 0).sort((a, b) => a - b);
      const minGap = s.pacing?.pattern === 'custom' ? 10 * MIN : MIN_GAP_MS;
      const byDay = new Map<string, number[]>();
      for (const t of times) {
        const w = wallTime('UTC', t);
        expect(w.minutes).toBeGreaterThanOrEqual(9 * 60);
        expect(w.minutes).toBeLessThan(17 * 60);
        byDay.set(w.date, [...(byDay.get(w.date) ?? []), t]);
      }
      for (const list of byDay.values())
        if (list.length > 1) expect(Math.min(...gaps(list))).toBeGreaterThanOrEqual(minGap - 1);
      total += f.totals.total;
    }
    expect(total).toBe(9 * 2400);
    // The three mailboxes of a domain together stay at the intended 60 a day.
    expect(Math.max(...perDomainDay.values())).toBeLessThanOrEqual(60);
    expect(Math.max(...Object.values(shared.workspace))).toBeLessThanOrEqual(180);
  });

  it('under global limits of 20, 60 and 180, recovers a two-day outage with no duplicate, burst, early send or excess', () => {
    const DAY = 86_400_000;
    const now = Date.parse('2027-01-04T07:00:00Z'); // Monday, before the window
    // The worker is down from Tuesday's opening until an hour into Thursday's window.
    const downFrom = Date.parse('2027-01-05T09:00:00Z');
    const back = Date.parse('2027-01-07T10:00:00Z');
    const globalLimits = {
      mailbox: Object.fromEntries(boxes.map((b) => [b.id, 20])),
      domain: { 'd0.example': 60, 'd1.example': 60, 'd2.example': 60 },
    };
    const shared = {
      mailbox: {} as Record<string, Record<string, number>>,
      domain: {} as Record<string, Record<string, number>>,
      workspace: {} as Record<string, number>,
    };
    const add = (rec: Record<string, number>, date: string, n: number) => (rec[date] = (rec[date] ?? 0) + n);
    const sends: { box: number; domain: string; at: number }[] = [];
    for (const [k, box] of boxes.entries()) {
      const pattern = patterns[k % 3] ?? 'randomized';
      // Campaign limits far above the global ones: the global limits must be what holds.
      const s = settings((x) => {
        x.senders.mailboxIds = [box.id];
        x.schedule.windowStart = '09:00';
        x.schedule.windowEnd = '17:00';
        x.limits = { mailboxDaily: 200, domainDaily: 600, campaignDaily: 2000, companyDaily: 20 };
        x.sequence.followUps = k % 2 === 0 ? 1 : 2;
        x.sequence.followUp1.delayDays = 2;
        x.sequence.followUp2.delayDays = 3;
        x.pacing = pattern === 'custom' ? { pattern, minMinutes: 10, maxMinutes: 20 } : { pattern };
      });
      const recipients = Array.from({ length: 120 }, (_, i) => ({
        mailbox: 0,
        company: `co${String(k)}-${String(i)}`,
      }));
      const plan = planLaunchTimes({
        settings: s,
        mailboxes: [box],
        recipients,
        now,
        seed: `campaign-${String(k)}`,
        shared,
        workspaceDaily: 180,
        globalLimits,
      });
      expect(plan.times.every((t) => t !== null)).toBe(true);
      for (const l of plan.forecast.plan?.loads ?? []) {
        const n = l.initial + l.followUp1 + l.followUp2;
        add((shared.mailbox[box.id] ??= {}), l.date, n);
        add((shared.domain[box.domain] ??= {}), l.date, n);
        add(shared.workspace, l.date, n);
      }
      // What went out before the outage is sent; its follow-ups are due at their eligible time.
      const initial = plan.times.map((t, i) => ({ id: `c${String(k)}-i${String(i)}`, dueAt: t ?? 0 }));
      const sentEarly = initial.filter((x) => x.dueAt < downFrom);
      const items: BacklogItem[] = [
        ...initial.filter((x) => x.dueAt >= downFrom).map((x) => ({ ...x, followUp: false })),
        ...sentEarly.map((x) => ({ id: `${x.id}-f1`, dueAt: x.dueAt + 2 * DAY, followUp: true })),
      ];
      const { sentAt, ended } = simulateRecovery({ settings: s, items, now: back, allowance: 20, mailboxId: box.id });
      // Nothing lost, nothing sent twice: every item exactly once.
      expect(ended.size).toBe(0);
      expect(sentAt.size).toBe(items.length);
      for (const it of items) {
        const at = sentAt.get(it.id) ?? 0;
        // No early send: nothing before the worker came back, no follow-up before its eligible time.
        expect(at).toBeGreaterThanOrEqual(back);
        if (it.followUp) expect(at).toBeGreaterThanOrEqual(it.dueAt);
        const w = wallTime('UTC', at);
        expect(w.minutes).toBeGreaterThanOrEqual(9 * 60);
        expect(w.minutes).toBeLessThan(17 * 60);
        expect([0, 6]).not.toContain(new Date(at).getUTCDay());
      }
      // No burst: the backlog keeps the campaign's own minimum gap, the custom one included.
      const times = [...sentEarly.map((x) => x.dueAt), ...sentAt.values()].sort((a, b) => a - b);
      const minGap = pattern === 'custom' ? 10 * MIN : MIN_GAP_MS;
      expect(Math.min(...gaps(times))).toBeGreaterThanOrEqual(minGap - 1);
      for (const at of times) sends.push({ box: k, domain: box.domain, at });
    }
    // Every day within the mailbox, domain and workspace limits, across all nine campaigns.
    const count = (key: (x: (typeof sends)[number]) => string) => {
      const m = new Map<string, number>();
      for (const x of sends) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
      return Math.max(...m.values());
    };
    const date = (at: number) => wallTime('UTC', at).date;
    expect(count((x) => `${String(x.box)}|${date(x.at)}`)).toBeLessThanOrEqual(20);
    expect(count((x) => `${x.domain}|${date(x.at)}`)).toBeLessThanOrEqual(60);
    expect(count((x) => date(x.at))).toBeLessThanOrEqual(180);
    // The plan shares calendar days. The rolling 24 hours is enforced by the worker at send time, which
    // defers a message to the moment its window frees (covered by the sending-patterns and global-limits
    // integration tests), so a day planned after a full day can start later than shown, never send more.
    // Nothing planned on the outage days themselves goes out late inside them.
    expect(sends.some((x) => x.at >= downFrom && x.at < back)).toBe(false);
  });
});
