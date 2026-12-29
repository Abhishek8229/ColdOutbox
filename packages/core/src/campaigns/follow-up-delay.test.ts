import { describe, expect, it } from 'vitest';
import { addDays, localToUtc, wallTime } from './calendar.ts';
import { followUpDueAt, insideWindow, nextSendTime } from './dispatch.ts';
import { defaultSettings, normalizeSettings, type CampaignSettings } from './settings.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;

function settings(tz: string, over: Partial<CampaignSettings['schedule']> = {}, delayDays = 1): CampaignSettings {
  const base = defaultSettings(tz);
  const s = normalizeSettings({
    ...base,
    schedule: {
      ...base.schedule,
      startDate: '2027-01-01',
      days: [1, 2, 3, 4, 5, 6, 7],
      windowStart: '00:00',
      windowEnd: '23:59',
      ...over,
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
const due = (s: CampaignSettings, sent: string) => iso(followUpDueAt(s, 'follow_up_1', Date.parse(sent)));

describe('follow-up delay', () => {
  it('puts the boundary exactly the delay after the previous send, to the millisecond', () => {
    const s = settings('UTC', {}, 3);
    expect(due(s, '2027-01-04T10:15:42.123Z')).toBe('2027-01-07T10:15:42.123Z');
    expect(due(s, '2027-01-04T10:15:42.122Z')).toBe('2027-01-07T10:15:42.122Z');
    expect(iso(followUpDueAt(s, 'follow_up_2', Date.parse('2027-01-07T10:15:42.123Z')))).toBe(
      '2027-01-10T10:15:42.123Z',
    );
  });

  it('counts calendar days across the spring gap and moves a skipped wall time forward', () => {
    // New York skips 02:00-03:00 on 14 March 2027; London skips 01:00-02:00 on 28 March 2027.
    expect(due(settings('America/New_York'), '2027-03-13T15:00:30.500Z')).toBe('2027-03-14T14:00:30.500Z');
    expect(due(settings('America/New_York'), '2027-03-13T07:30:15.250Z')).toBe('2027-03-14T07:00:15.250Z');
    expect(due(settings('Europe/London'), '2027-03-27T01:30:00.001Z')).toBe('2027-03-28T01:00:00.001Z');
  });

  it('counts calendar days around the repeated autumn hour', () => {
    const ny = settings('America/New_York');
    // Sent the day before: the first 01:30 (EDT) on the repeated day.
    expect(due(ny, '2027-11-06T05:30:00.007Z')).toBe('2027-11-07T05:30:00.007Z');
    // Sent during either occurrence of 01:30: the next day's 01:30, never less than 24 hours later.
    expect(due(ny, '2027-11-07T05:30:00.007Z')).toBe('2027-11-08T06:30:00.007Z');
    expect(due(ny, '2027-11-07T06:30:00.007Z')).toBe('2027-11-08T06:30:00.007Z');
    const london = settings('Europe/London');
    expect(due(london, '2027-10-31T00:30:59.999Z')).toBe('2027-11-01T01:30:59.999Z');
    expect(due(london, '2027-10-31T01:30:59.999Z')).toBe('2027-11-01T01:30:59.999Z');
  });

  it('never lands before the same local time on the target date, for every send around a clock change', () => {
    for (const [tz, date] of [
      ['America/New_York', '2027-03-14'],
      ['America/New_York', '2027-11-07'],
      ['Europe/London', '2027-03-28'],
      ['Europe/London', '2027-10-31'],
    ] as const) {
      const s = settings(tz);
      const from = localToUtc(addDays(date, -2), 0, tz).at;
      for (let sent = from; sent < from + 4 * DAY; sent += 15 * 60_000) {
        const w = wallTime(tz, sent);
        // 23:59 onwards is outside the widest window and waits for the next day.
        if (w.minutes >= 23 * 60 + 59) continue;
        const at = followUpDueAt(s, 'follow_up_1', sent) ?? 0;
        const d = wallTime(tz, at);
        const target = addDays(w.date, 1);
        expect(d.date > target || (d.date === target && d.minutes >= w.minutes), `${tz} ${iso(sent)}`).toBe(true);
        // A calendar day is 23 to 25 hours; only a spring change may shorten it.
        expect(at - sent, `${tz} ${iso(sent)}`).toBeGreaterThanOrEqual(23 * HOUR);
      }
    }
  });

  it('keeps seconds and milliseconds in a half-hour zone', () => {
    const s = settings('Asia/Kolkata', { windowStart: '09:00', windowEnd: '17:00' });
    expect(due(s, '2027-01-04T03:30:00.000Z')).toBe('2027-01-05T03:30:00.000Z');
    expect(due(s, '2027-01-04T11:29:59.999Z')).toBe('2027-01-05T11:29:59.999Z');
    // 17:00 local is the close: wait for the next opening, 09:00 local.
    expect(due(s, '2027-01-04T11:30:00.000Z')).toBe('2027-01-06T03:30:00.000Z');
  });

  it('waits for the next window over weekends and excluded dates, and gives null after the end date', () => {
    const week = settings('UTC', { days: [1, 2, 3, 4, 5], windowStart: '09:00', windowEnd: '17:00' });
    expect(due(week, '2027-01-08T16:59:59.999Z')).toBe('2027-01-11T09:00:00.000Z');
    const excluded = settings('UTC', { excluded: [{ from: '2027-01-05', to: '2027-01-06', label: 'Break' }] });
    expect(due(excluded, '2027-01-04T10:00:00.500Z')).toBe('2027-01-07T00:00:00.000Z');
    const ends = settings('UTC', { endDate: '2027-01-05', windowStart: '09:00', windowEnd: '17:00' });
    expect(due(ends, '2027-01-04T16:59:59.999Z')).toBe('2027-01-05T16:59:59.999Z');
    expect(due(ends, '2027-01-04T17:00:00.000Z')).toBeNull();
    expect(due(ends, '2027-01-05T10:00:00.000Z')).toBeNull();
  });

  it('treats the window opening as inside and the close as outside, to the millisecond', () => {
    const s = settings('Asia/Kolkata', { windowStart: '09:00', windowEnd: '17:00' });
    const open = Date.parse('2027-01-04T03:30:00.000Z');
    const close = Date.parse('2027-01-04T11:30:00.000Z');
    expect(insideWindow(s, open - 1)).toBe(false);
    expect(nextSendTime(s, open - 1)).toBe(open);
    expect(insideWindow(s, open)).toBe(true);
    expect(insideWindow(s, close - 1)).toBe(true);
    expect(nextSendTime(s, close - 1)).toBe(close - 1);
    expect(insideWindow(s, close)).toBe(false);
    expect(nextSendTime(s, close)).toBe(open + DAY);
  });
});
