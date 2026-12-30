/**
 * Time-zone arithmetic for campaign schedules (1.40), with the platform's own
 * IANA database (Intl). Schedules are kept as local dates and wall-clock
 * times in one named zone; instants are UTC.
 *
 * Clock changes: a wall time that does not exist (the hour skipped in spring)
 * moves to the first valid minute after the gap; a wall time that happens
 * twice (the hour repeated in autumn) uses its first occurrence.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

export interface WallTime {
  date: string;
  minutes: number;
}

/** The local date and minute of the day of an instant in a zone. */
export function wallTime(tz: string, at: number): WallTime {
  const parts = Object.fromEntries(
    formatter(tz)
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  const hour = Number(parts.hour) % 24;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: hour * 60 + Number(parts.minute) };
}

/** Minutes the zone is ahead of UTC at an instant. */
export function offsetMinutes(tz: string, at: number): number {
  const w = wallTime(tz, at);
  const [y, m, d] = w.date.split('-').map(Number) as [number, number, number];
  const asUtc = Date.UTC(y, m - 1, d, 0, w.minutes);
  return Math.round((asUtc - (at - (at % 60_000))) / 60_000);
}

export const formatOffset = (minutes: number): string => {
  const sign = minutes < 0 ? '-' : '+';
  const a = Math.abs(minutes);
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
};

export interface LocalInstant {
  at: number;
  /** 'gap': the wall time did not exist and moved forward; 'repeated': it happened twice and the first was used. */
  adjusted: 'gap' | 'repeated' | null;
  /** The wall time actually used, in minutes after midnight (of the next date when the gap runs to midnight). */
  minutes: number;
}

function candidates(date: string, minutes: number, tz: string): number[] {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const naive = Date.UTC(y, m - 1, d, 0, minutes);
  const offsets = new Set([
    offsetMinutes(tz, naive - 14 * 3_600_000),
    offsetMinutes(tz, naive),
    offsetMinutes(tz, naive + 14 * 3_600_000),
  ]);
  return [...offsets]
    .map((o) => naive - o * 60_000)
    .filter((t) => {
      const w = wallTime(tz, t);
      return w.date === date && w.minutes === minutes;
    })
    .sort((a, b) => a - b);
}

/** The UTC instant of a local date and wall time in a zone. */
export function localToUtc(date: string, minutes: number, tz: string): LocalInstant {
  const found = candidates(date, minutes, tz);
  if (found[0] !== undefined) return { at: found[0], adjusted: found.length > 1 ? 'repeated' : null, minutes };
  // The gap may run to midnight (Nuuk skips from 23:00 to 00:00), so the search goes on into the next date.
  // An impossible date such as 30 February has no such minute and keeps the plain instant below.
  const real = addDays(date, 0) === date;
  for (let k = 1; real && k <= 24 * 60; k += 1) {
    const total = minutes + k;
    const m = total % (24 * 60);
    const next = candidates(total < 24 * 60 ? date : addDays(date, 1), m, tz);
    if (next[0] !== undefined) return { at: next[0], adjusted: 'gap', minutes: m };
  }
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return { at: Date.UTC(y, m - 1, d, 0, minutes), adjusted: 'gap', minutes };
}

/** YYYY-MM-DD plus n calendar days. */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** ISO weekday of a calendar date: 1 = Monday … 7 = Sunday. */
export function isoWeekday(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day === 0 ? 7 : day;
}

export function daysBetween(a: string, b: string): number {
  const [ya, ma, da] = a.split('-').map(Number) as [number, number, number];
  const [yb, mb, db] = b.split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / 86_400_000);
}

/** Today's date in a zone. */
export const todayIn = (tz: string, now: number): string => wallTime(tz, now).date;
