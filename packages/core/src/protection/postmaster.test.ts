import { describe, expect, it } from 'vitest';
import {
  formatPostmasterRate,
  highestValue,
  latestValue,
  postmasterDelayed,
  postmasterPeriod,
  postmasterSeries,
  postmasterSyncWindow,
} from './postmaster.ts';

describe('Postmaster Tools series', () => {
  const points = [
    { day: '2026-12-01', metric: 'spam_rate', value: 0 },
    { day: '2026-12-01', metric: 'delivery_error_rate', value: 0.002 },
    { day: '2026-12-03', metric: 'spam_rate', value: 0.0015 },
    { day: '2026-12-04', metric: 'spam_rate', value: 0.004 },
    { day: '2026-12-04', metric: 'delivery_error_rate', value: 0 },
    { day: '2026-11-30', metric: 'spam_rate', value: 0.9 }, // outside the period
  ];

  it('lays values out by day with gaps as null and an explicit zero as zero', () => {
    const s = postmasterSeries(points, '2026-12-01', '2026-12-05');
    expect(s.days).toEqual(['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']);
    expect(s.values.spam_rate).toEqual([0, null, 0.0015, 0.004, null]);
    expect(s.values.delivery_error_rate).toEqual([0.002, null, null, 0, null]);
    expect(s.status).toEqual(['reported', 'missing', 'partial', 'reported', 'missing']);
    expect(s.values.reject_rate__spammy_content).toEqual([null, null, null, null, null]);
  });

  it('finds the newest and highest reported day, and nothing when no day has data', () => {
    const s = postmasterSeries(points, '2026-12-01', '2026-12-05');
    expect(latestValue(s, 'spam_rate')).toEqual({ day: '2026-12-04', value: 0.004 });
    expect(highestValue(s, 'spam_rate')).toEqual({ day: '2026-12-04', value: 0.004 });
    expect(latestValue(s, 'delivery_error_rate')).toEqual({ day: '2026-12-04', value: 0 });
    expect(latestValue(s, 'reject_rate')).toBeNull();
    expect(highestValue(s, 'reject_rate')).toBeNull();
  });

  it('ends a period yesterday in UTC and reads all history first, then the recent days again', () => {
    const now = new Date('2026-12-20T03:00:00Z');
    expect(postmasterPeriod(7, now)).toEqual({ from: '2026-12-13', to: '2026-12-19' });
    expect(postmasterSyncWindow(null, null, now)).toEqual({ from: '2026-08-23', to: '2026-12-20', full: true });
    expect(postmasterSyncWindow('2026-12-18', new Date('2026-12-19T10:00:00Z'), now)).toEqual({
      from: '2026-12-07',
      to: '2026-12-20',
      full: false,
    });
  });

  it('calls data delayed only when Google had data and it is older than usual', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    expect(postmasterDelayed(null, now)).toBe(false);
    expect(postmasterDelayed('2026-12-18', now)).toBe(false);
    expect(postmasterDelayed('2026-12-15', now)).toBe(true);
  });

  it('shows rates as percentages, keeping a reported zero', () => {
    expect(formatPostmasterRate(0)).toBe('0%');
    expect(formatPostmasterRate(0.00004)).toBe('<0.01%');
    expect(formatPostmasterRate(0.0012)).toBe('0.12%');
    expect(formatPostmasterRate(0.034)).toBe('3.4%');
  });
});
