import {
  PACING_LIMITS,
  customInterval,
  minutesOf,
  type CampaignSettings,
  type SendingPacing,
  type SendingPattern,
} from './settings.ts';

/**
 * Sending patterns: how the planned send times of one mailbox are spread through one sending
 * window. Pure arithmetic over instants and a seed. Nothing here reads a clock, a database or a
 * provider. The same functions plan times at launch, re-plan after downtime, place follow-ups,
 * size daily capacity in the forecast and draw the preview, so all of them agree.
 *
 * Patterns only decide when a message is planned. The worker still rechecks every approval, stop,
 * limit and hold at the moment of sending, and the minimum gap between two messages from one
 * mailbox (two minutes, or the custom minimum) is enforced there as well.
 */

const MINUTE = 60_000;
export const MIN_GAP_MS = PACING_LIMITS.floorMinutes * MINUTE;

/** Largest jitter of the randomized pattern, as a share of one slot. */
const RANDOM_AMPLITUDE = 0.3;

// ---------------------------------------------------------------------------
// Deterministic randomness
// ---------------------------------------------------------------------------

/** A 32-bit hash of a string (FNV-1a). */
function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * A small seeded generator (mulberry32): the same seed always gives the same sequence, so a schedule
 * is reproducible in tests and the preview, and re-planning with the same inputs gives the same times.
 */
export function seededRandom(seed: string): () => number {
  let a = hash32(seed) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The seed of one mailbox's plan for one local date. Stable: no clock or counter is part of it. */
export const daySeed = (campaignSeed: string, mailboxId: string, date: string, purpose = 'plan'): string =>
  `${purpose}:${campaignSeed}:${mailboxId}:${date}`;

/**
 * Where a mailbox sits among the campaign's chosen senders, in [0, 1). Mailboxes are offset from
 * each other by this share of a slot, so several mailboxes never line up on the same instants.
 */
export function mailboxPhase(settings: CampaignSettings, mailboxId: string): number {
  const ids = settings.senders.mailboxIds;
  const k = ids.indexOf(mailboxId);
  return ids.length > 1 && k >= 0 ? k / ids.length : 0;
}

// ---------------------------------------------------------------------------
// Gaps and capacity
// ---------------------------------------------------------------------------

/** The original fixed pacing: the window divided by the mailbox's daily limit, at least two minutes. */
export function legacySpacingMinutes(settings: CampaignSettings): number {
  const window = minutesOf(settings.schedule.windowEnd) - minutesOf(settings.schedule.windowStart);
  return Math.max(PACING_LIMITS.floorMinutes, Math.floor(window / Math.max(1, settings.limits.mailboxDaily)));
}

export const pacingOf = (settings: CampaignSettings): SendingPacing | null => settings.pacing ?? null;

/** The pattern used for planning: campaigns saved before patterns existed keep 'legacy'. */
export const patternOf = (settings: CampaignSettings): SendingPattern | 'legacy' =>
  settings.pacing?.pattern ?? 'legacy';

/** The custom range in milliseconds, never below the floor and never inverted. */
export function customRangeMs(p: SendingPacing): { min: number; max: number } {
  const { min, max } = customInterval(p);
  const lo = Math.max(PACING_LIMITS.floorMinutes, min) * MINUTE;
  return { min: lo, max: Math.max(lo, max * MINUTE) };
}

/**
 * The smallest gap allowed between two campaign messages from one mailbox. The worker enforces it
 * against the mailbox's latest reservation in any campaign. Legacy campaigns keep their fixed pace.
 */
export function minGapMs(settings: CampaignSettings): number {
  const p = settings.pacing;
  if (!p) return legacySpacingMinutes(settings) * MINUTE;
  return p.pattern === 'custom' ? customRangeMs(p).min : MIN_GAP_MS;
}

/**
 * How many messages fit in a sending period of `spanMs` under the pattern: for the randomized and
 * fixed patterns each message needs a slot of at least the minimum gap, for a custom interval the
 * minimum interval separates consecutive messages, and the legacy pace steps by its fixed spacing.
 * `gapMs` can only raise the gap (recovery uses it to avoid compressing a backlog).
 */
export function windowCapacity(settings: CampaignSettings, spanMs: number, gapMs = 0): number {
  if (!(spanMs > 0)) return 0;
  const p = settings.pacing;
  if (!p) return Math.ceil(spanMs / Math.max(gapMs, legacySpacingMinutes(settings) * MINUTE));
  const gap = Math.max(gapMs, minGapMs(settings));
  if (p.pattern === 'custom') return Math.floor((spanMs - 1) / gap) + 1;
  return Math.max(1, Math.floor(spanMs / gap));
}

// ---------------------------------------------------------------------------
// One sending period
// ---------------------------------------------------------------------------

export interface DayPlanInput {
  settings: CampaignSettings;
  /** The period: [open, close). For today it starts at the current time. */
  open: number;
  close: number;
  /** Messages wanted in the period. Fewer are returned when they do not fit. */
  count: number;
  seed: string;
  /** The mailbox's offset among the campaign's mailboxes, in [0, 1) (see mailboxPhase). */
  phase?: number;
  /** How many mailboxes share the campaign's schedule; randomized lanes interleave between them. */
  lanes?: number;
  /** Never plan two messages closer than this (only raises the pattern's own gap). */
  gapMs?: number;
}

/**
 * Planned instants for one mailbox in one sending period, in order, all inside [open, close).
 *
 * - Fixed: the period is divided into equal slots and one message starts each slot (exact
 *   arithmetic from the period start, so rounding never accumulates).
 * - Randomized: the same balanced slots, each message moved by a bounded, seeded amount inside its
 *   own slot. Independent random times are never sorted together, so there are no clusters and no
 *   long empty stretches; consecutive messages stay at least the minimum gap apart.
 * - Custom: consecutive gaps are drawn inside the chosen range, steered so the messages cover as
 *   much of the period as the range allows. Equal minimum and maximum give an exact interval.
 * - Legacy: the original fixed pace from the period start.
 */
export function planDay(input: DayPlanInput): number[] {
  const { settings, open, close, seed } = input;
  const span = close - open;
  const n = Math.min(Math.max(0, Math.floor(input.count)), windowCapacity(settings, span, input.gapMs ?? 0));
  if (n <= 0) return [];
  const phase = Math.min(Math.max(input.phase ?? 0, 0), 0.999_999);
  const p = settings.pacing;
  const out: number[] = [];
  if (!p) {
    const step = Math.max(input.gapMs ?? 0, legacySpacingMinutes(settings) * MINUTE);
    for (let k = 0; k < n; k += 1) out.push(open + k * step);
    return out.filter((t) => t < close);
  }
  const gap = Math.max(input.gapMs ?? 0, minGapMs(settings));
  const rand = seededRandom(seed);
  if (p.pattern === 'fixed') {
    const slot = span / n;
    for (let k = 0; k < n; k += 1) out.push(open + Math.floor((k + phase) * slot));
    return out;
  }
  if (p.pattern === 'randomized') {
    const slot = span / n;
    // Each mailbox has its own lane in every slot (the middle for one mailbox), so several mailboxes
    // interleave instead of lining up; the jitter stays inside the lane while lanes are wide enough.
    const lanes = Math.max(1, Math.floor(input.lanes ?? 1));
    const lane = (phase + 0.5 / lanes) % 1;
    // Consecutive messages are at least (1 - 2a) slots apart; keep that at or above the gap.
    const amplitude = Math.max(0, Math.min(RANDOM_AMPLITUDE, Math.max(0.5 / lanes, 0.12), (1 - gap / slot) / 2));
    for (let k = 0; k < n; k += 1) {
      const centre = (k + lane) * slot;
      const t = open + Math.floor(centre + (2 * rand() - 1) * amplitude * slot);
      out.push(Math.min(close - 1, Math.max(open, t)));
    }
    return out;
  }
  // Custom interval.
  const range = customRangeMs(p);
  const lo = Math.max(range.min, gap);
  const hi = Math.max(lo, range.max);
  const varied = hi > lo;
  const target = Math.min(hi, Math.max(lo, span / n));
  const total = Math.min((n - 1) * hi, span - 1, Math.max((n - 1) * lo, target * (n - 1)));
  const room = Math.max(0, span - 1 - total);
  const lead = Math.min(room, target) * (varied ? (phase + rand()) / 2 : phase);
  let at = lead;
  let left = total;
  out.push(open + Math.round(at));
  for (let i = 0; i < n - 1; i += 1) {
    const after = n - 2 - i;
    const min = Math.max(lo, left - after * hi);
    const max = Math.min(hi, left - after * lo);
    const centre = left / (after + 1);
    const r = varied ? 0.5 * Math.min(centre - lo, hi - centre) : 0;
    const a = Math.max(min, centre - r);
    const b = Math.min(max, centre + r);
    const g = a <= b ? a + rand() * (b - a) : min + rand() * Math.max(0, max - min);
    at += g;
    left -= g;
    out.push(open + Math.round(at));
  }
  return out.map((t) => Math.min(close - 1, t));
}

/**
 * A time already taken in a mailbox and how far another message must stay from it. A campaign keeps
 * its own interval from its own messages, and only the shared minimum gap from other campaigns'.
 */
export interface BusyPoint {
  at: number;
  gap: number;
}

/** The gap every campaign message keeps from any other campaign's message in the same mailbox. */
export function sharedGapMs(settings: CampaignSettings): number {
  return settings.pacing ? MIN_GAP_MS : legacySpacingMinutes(settings) * MINUTE;
}

/** The extra gap a campaign keeps after its own previous message from a mailbox: its custom minimum, else none. */
export function campaignGapMs(settings: CampaignSettings): number {
  return settings.pacing?.pattern === 'custom' ? customRangeMs(settings.pacing).min : 0;
}

/** Busy points for one campaign: its own times at its own gap, other campaigns' at the shared gap. */
export function busyPoints(settings: CampaignSettings, own: readonly number[], others: readonly number[]): BusyPoint[] {
  const mine = minGapMs(settings);
  const shared = sharedGapMs(settings);
  return [...own.map((at) => ({ at, gap: mine })), ...others.map((at) => ({ at, gap: shared }))].sort(
    (a, b) => a.at - b.at,
  );
}

/**
 * Keep planned times clear of times already taken in the same mailbox: a time too close to a busy one
 * moves just past it, and consecutive planned times keep `ownGapMs`. Times that no longer fit before
 * `close` are dropped from the returned list, so the caller carries them to another day.
 */
export function avoidBusy(
  times: readonly number[],
  busy: readonly BusyPoint[],
  ownGapMs: number,
  close: number,
): number[] {
  const taken = [...busy].sort((a, b) => a.at - b.at);
  const out: number[] = [];
  let prev = -Infinity;
  for (const planned of times) {
    let t = Math.max(planned, prev + ownGapMs);
    for (let guard = 0; guard <= taken.length; guard += 1) {
      const clash = taken.find((b) => Math.abs(b.at - t) < b.gap);
      if (clash === undefined) break;
      t = clash.at + clash.gap;
    }
    if (t >= close) break;
    out.push(t);
    prev = t;
  }
  return out;
}

/**
 * Place one more message into a period that already holds busy times (the follow-up that just became
 * due, or a message approved again): into the longest free stretch at or after `start`, each busy
 * time kept at its own distance. The middle of a stretch between busy times, or its start when nothing
 * comes before it (so a due follow-up is not kept waiting); the earliest stretch wins a tie. Null when
 * nothing is free, and the caller tries the next sending day.
 */
export function placeInPeriod(input: {
  start: number;
  close: number;
  busy: readonly BusyPoint[];
  seed: string;
  randomized: boolean;
}): number | null {
  const { start, close } = input;
  if (start >= close) return null;
  const zones = input.busy
    .map((b) => ({ lo: b.at - b.gap, hi: b.at + b.gap }))
    .filter((z) => z.hi > start && z.lo < close)
    .sort((a, b) => a.lo - b.lo);
  // Free stretches [lo, hi], with whether a busy time bounds them on the left.
  const free: { lo: number; hi: number; bounded: boolean }[] = [];
  let cursor = start;
  let bounded = false;
  for (const z of zones) {
    if (z.lo > cursor) free.push({ lo: cursor, hi: Math.min(z.lo, close - 1), bounded });
    if (z.hi > cursor) {
      cursor = z.hi;
      bounded = true;
    }
  }
  if (cursor < close) free.push({ lo: cursor, hi: close - 1, bounded });
  const usable = free.filter((f) => f.hi >= f.lo);
  if (usable.length === 0) return null;
  const best = usable.reduce((m, f) => (f.hi - f.lo > m.hi - m.lo ? f : m));
  const half = (best.hi - best.lo) / 2;
  let at = best.bounded ? best.lo + half : best.lo;
  if (input.randomized) {
    const rand = seededRandom(input.seed);
    at += (best.bounded ? 2 * rand() - 1 : rand()) * half * 0.3;
  }
  return Math.floor(Math.min(Math.max(at, best.lo), best.hi));
}
// ---------------------------------------------------------------------------
// Figures for people
// ---------------------------------------------------------------------------

export interface PacingFigures {
  pattern: SendingPattern | 'legacy';
  /** Messages that fit in the period under the pattern. */
  capacity: number;
  /** Messages planned (at most the capacity). */
  planned: number;
  /** Average planned gap between consecutive messages, in milliseconds; null below two messages. */
  averageGapMs: number | null;
  /** The custom range, when that pattern is chosen. */
  rangeMs: { min: number; max: number } | null;
  /** The custom range cannot stretch across the whole period with this volume. */
  shortOfWindow: boolean;
}

/**
 * What the pattern means for `count` messages in one period, computed from the same plan the
 * scheduler uses (the average of the planned gaps), never from a separate formula.
 */
export function pacingFigures(
  settings: CampaignSettings,
  spanMs: number,
  count: number,
  seed = 'figures',
): PacingFigures {
  const times = planDay({ settings, open: 0, close: spanMs, count, seed });
  const p = settings.pacing;
  const range = p?.pattern === 'custom' ? customRangeMs(p) : null;
  const n = times.length;
  // Fixed: exactly the period divided by the messages. Randomized: the same on average, because every
  // message stays inside its own equal slot. Custom and legacy: the planned gaps themselves.
  const averageGapMs =
    n < 2 ? null : p && p.pattern !== 'custom' ? spanMs / n : ((times[n - 1] ?? 0) - (times[0] ?? 0)) / (n - 1);
  return {
    pattern: patternOf(settings),
    capacity: windowCapacity(settings, spanMs),
    planned: n,
    averageGapMs,
    rangeMs: range,
    shortOfWindow: range !== null && n >= 1 && n * range.max < spanMs,
  };
}

/** "13 minutes 30 seconds", "2 hours 5 minutes", "45 seconds". */
export function formatGap(ms: number): string {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const part = (v: number, unit: string) => `${String(v)} ${unit}${v === 1 ? '' : 's'}`;
  const parts: string[] = [];
  if (h > 0) parts.push(part(h, 'hour'));
  if (m > 0) parts.push(part(m, 'minute'));
  if (s > 0 && h === 0) parts.push(part(s, 'second'));
  return parts.length > 0 ? parts.join(' ') : '0 seconds';
}
