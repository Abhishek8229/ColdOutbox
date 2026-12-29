import { describe, expect, it } from 'vitest';
import { replanBacklog } from './schedule-plan.ts';
import { defaultSettings, normalizeSettings } from './settings.ts';

const MIN = 60_000;
const NOW = Date.parse('2027-01-04T09:00:00Z'); // a Monday
const RETRY_AT = Date.parse('2027-01-04T12:00:00Z');

describe('re-planning a pending retry', () => {
  it('never moves an initial email before its retry time', () => {
    const s = defaultSettings('UTC');
    s.schedule = {
      ...s.schedule,
      startDate: '2027-01-04',
      days: [1, 2, 3, 4, 5],
      windowStart: '08:30',
      windowEnd: '13:00',
    };
    s.senders.mailboxIds = ['11111111-1111-4111-8111-111111111111'];
    s.pacing = { pattern: 'fixed' };
    const r = replanBacklog({
      settings: normalizeSettings(s),
      seed: 'c',
      mailboxId: 'm',
      now: NOW,
      items: [
        { id: 'overdue', dueAt: NOW - 30 * MIN, followUp: false },
        { id: 'limited', dueAt: RETRY_AT, followUp: false, retrying: true },
      ],
      usedToday: 0,
      allowance: 20,
    });
    expect(r.changes.find((c) => c.id === 'limited')?.dueAt ?? RETRY_AT).toBeGreaterThanOrEqual(RETRY_AT);
    expect(r.changes.find((c) => c.id === 'overdue')?.dueAt).toBeGreaterThanOrEqual(NOW);
  });
});
