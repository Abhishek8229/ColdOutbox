import { describe, expect, it } from 'vitest';
import { addDays, localToUtc, offsetMinutes, wallTime } from './calendar.ts';
import { followUpDueAt, insideWindow, nextSendTime } from './dispatch.ts';
import { defaultSettings, normalizeSettings, type CampaignSettings } from './settings.ts';

/**
 * A follow-up is never eligible before delayDays x 24 elapsed hours, nor before the same local time
 * delayDays calendar days later, whatever the zone's clocks do in between. Past transitions only,
 * apart from the reported Nuuk one.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function settings(tz: string, delayDays = 1, window: [string, string] = ['00:00', '23:59']): CampaignSettings {
  const base = defaultSettings(tz);
  const s = normalizeSettings({
    ...base,
    schedule: {
      ...base.schedule,
      startDate: '2023-01-01',
      days: [1, 2, 3, 4, 5, 6, 7],
      windowStart: window[0],
      windowEnd: window[1],
    },
  });
  return {
    ...s,
    sequence: {
      ...s.sequence,
      followUp1: { ...s.sequence.followUp1, delayDays },
      followUp2: { ...s.sequence.followUp2, delayDays },
    },
  };
}

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
const due = (tz: string, sent: string, delayDays = 1) =>
  iso(followUpDueAt(settings(tz, delayDays), 'follow_up_1', Date.parse(sent)));

/** Every clock change of a zone between two years, as the first hour with the new offset. */
function transitions(tz: string, from: number, to: number): number[] {
  const out: number[] = [];
  let previous = offsetMinutes(tz, Date.UTC(from, 0, 1));
  for (let t = Date.UTC(from, 0, 1); t < Date.UTC(to, 0, 1); t += HOUR) {
    const offset = offsetMinutes(tz, t);
    if (offset !== previous) out.push(t);
    previous = offset;
  }
  return out;
}

describe('follow-up delay across clock changes', () => {
  it('waits the full day when the Nuuk clocks skip the last hour of the day', () => {
    // 27 March 2027, Nuuk: 23:00 does not exist and the next valid minute is 00:00 on the 28th.
    expect(due('America/Nuuk', '2027-03-27T01:00:00.000Z')).toBe('2027-03-28T01:00:00.000Z');
    expect(due('America/Nuuk', '2027-03-27T01:30:45.123Z')).toBe('2027-03-28T01:30:45.123Z');
    expect(due('America/Nuuk', '2027-03-25T01:00:00.001Z', 3)).toBe('2027-03-28T01:00:00.001Z');
    expect(due('America/Nuuk', '2026-03-28T01:00:00.000Z')).toBe('2026-03-29T01:00:00.000Z');
  });

  it('waits the full day across the Nuuk standard-offset change of 2023 and the repeated autumn hour', () => {
    expect(due('America/Nuuk', '2023-03-25T02:00:00.000Z')).toBe('2023-03-26T02:00:00.000Z');
    // 23:00 happens twice on 26 October 2024.
    expect(due('America/Nuuk', '2024-10-26T00:30:00.007Z')).toBe('2024-10-27T00:30:00.007Z');
    expect(due('America/Nuuk', '2024-10-27T01:30:00.007Z')).toBe('2024-10-28T01:30:00.007Z');
  });

  it('waits 24 hours per day over a spring change and keeps the local time over an autumn one', () => {
    expect(due('America/New_York', '2026-03-07T15:00:30.500Z')).toBe('2026-03-08T15:00:30.500Z');
    expect(due('America/New_York', '2026-10-31T15:00:30.500Z')).toBe('2026-11-01T16:00:30.500Z');
    expect(due('Europe/London', '2026-03-28T10:00:30.500Z')).toBe('2026-03-29T10:00:30.500Z');
    expect(due('Europe/London', '2026-10-24T09:00:30.500Z')).toBe('2026-10-25T10:00:30.500Z');
    expect(due('America/New_York', '2026-03-05T15:00:00.000Z', 7)).toBe('2026-03-12T15:00:00.000Z');
    expect(due('America/New_York', '2026-10-29T15:00:00.000Z', 7)).toBe('2026-11-05T16:00:00.000Z');
  });

  it('is exactly 24 hours a day on ordinary days and at midnight', () => {
    expect(due('UTC', '2026-01-05T00:00:00.000Z')).toBe('2026-01-06T00:00:00.000Z');
    expect(due('UTC', '2026-01-05T23:58:59.999Z')).toBe('2026-01-06T23:58:59.999Z');
    // 23:59 is the close: the next opening.
    expect(due('UTC', '2026-01-05T23:59:00.000Z')).toBe('2026-01-07T00:00:00.000Z');
    expect(due('Asia/Kolkata', '2026-03-28T18:30:00.001Z')).toBe('2026-03-29T18:30:00.001Z');
    expect(due('Asia/Kolkata', '2026-03-28T04:30:00.001Z', 5)).toBe('2026-04-02T04:30:00.001Z');
  });

  it('never breaks the elapsed or calendar floor for any send around a clock change', { timeout: 120_000 }, () => {
    const checked: Record<string, number> = {};
    for (const tz of ['America/Nuuk', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'UTC']) {
      const changes = transitions(tz, 2023, 2027);
      // Zones without clock changes are swept over a month boundary instead.
      const around = changes.length > 0 ? changes : [Date.UTC(2026, 2, 29)];
      checked[tz] = changes.length;
      for (const delay of [1, 3]) {
        const s = settings(tz, delay);
        for (const change of around) {
          for (let sent = change - (delay + 1) * DAY - 3 * HOUR; sent < change + DAY; sent += 7 * MINUTE + 1_003) {
            const at = followUpDueAt(s, 'follow_up_1', sent) ?? 0;
            const w = wallTime(tz, sent);
            const d = wallTime(tz, at);
            const target = addDays(w.date, delay);
            const late = d.date > target || (d.date === target && d.minutes >= w.minutes);
            // Only build a message for a failure: assertions in this loop are too slow otherwise.
            if (at - sent < delay * DAY || !late || !insideWindow(s, at))
              expect.fail(`${tz} delay ${String(delay)} sent ${iso(sent)} due ${iso(at)}`);
          }
        }
      }
    }
    expect(checked['America/Nuuk']).toBeGreaterThanOrEqual(7);
    expect(checked['America/New_York']).toBe(8);
    expect(checked['Europe/London']).toBe(8);
    expect(checked['Asia/Kolkata']).toBe(0);
    expect(checked.UTC).toBe(0);
  });
});

describe('skipped wall times', () => {
  it('moves to the first valid minute, past midnight when the gap runs to it', () => {
    const next = Date.parse('2027-03-28T01:00:00.000Z');
    expect(localToUtc('2027-03-27', 23 * 60, 'America/Nuuk')).toEqual({ at: next, adjusted: 'gap', minutes: 0 });
    expect(localToUtc('2027-03-27', 23 * 60 + 59, 'America/Nuuk')).toEqual({ at: next, adjusted: 'gap', minutes: 0 });
  });

  it('never offers an instant outside the sending hours when the whole window is skipped', () => {
    for (const [tz, window, before, expected] of [
      ['America/Nuuk', ['23:00', '23:59'], '2027-03-27T12:00:00.000Z', '2027-03-29T00:00:00.000Z'],
      ['America/New_York', ['02:00', '02:30'], '2026-03-08T05:00:00.000Z', '2026-03-09T06:00:00.000Z'],
    ] as const) {
      const s = settings(tz, 1, [...window]);
      const at = nextSendTime(s, Date.parse(before)) ?? 0;
      expect(iso(at), tz).toBe(expected);
      expect(insideWindow(s, at), tz).toBe(true);
    }
  });
});
