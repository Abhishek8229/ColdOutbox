import { describe, expect, it } from 'vitest';
import { addDays, isoWeekday } from './campaigns/calendar.ts';
import {
  calculatePlan,
  nthSendingDay,
  pickTestRecipients,
  rampAllowance,
  rampProblem,
  rampToday,
  sendingDaysBetween,
  sendingDaysInGap,
  type PlanInput,
  type Ramp,
} from './warmup.ts';

const at = (date: string, hour = 12) => Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00Z`);
/** 2026-06-01 is a Monday. */
const ramp: Ramp = {
  startDaily: 3,
  targetDaily: 20,
  durationDays: 30,
  startDate: '2026-06-01',
  sendDays: [1, 2, 3, 4, 5],
  windowStart: 540,
  windowEnd: 1020,
  timeZone: 'UTC',
  state: 'active',
  progressDays: 0,
  runningSince: at('2026-06-01', 8),
};

describe('ramp allowance', () => {
  it('goes from the start to the target over exactly the duration', () => {
    const days = Array.from({ length: 30 }, (_, k) => rampAllowance(ramp, k));
    expect(days[0]).toBe(3);
    expect(days[29]).toBe(20);
    expect(Math.max(...days.slice(0, 29))).toBeLessThan(20);
    expect(rampAllowance(ramp, 500)).toBe(20);
  });

  it('never reaches the target early and never steps down, for any small plan', () => {
    for (let start = 1; start <= 6; start += 1)
      for (let target = start; target <= 25; target += 1)
        for (let duration = 2; duration <= 40; duration += 1) {
          const plan = { startDaily: start, targetDaily: target, durationDays: duration };
          let previous = start;
          for (let k = 0; k < duration; k += 1) {
            const value = rampAllowance(plan, k);
            expect(value).toBeGreaterThanOrEqual(previous);
            if (k < duration - 1 && target > start) expect(value).toBeLessThan(target);
            previous = value;
          }
          expect(previous).toBe(target);
        }
  });

  it('counts sending days like a day-by-day walk', () => {
    const days = [1, 3, 6];
    let count = 0;
    for (let k = 0; k < 40; k += 1) {
      const date = addDays('2026-06-01', k);
      if (days.includes(isoWeekday(date))) {
        count += 1;
        expect(nthSendingDay('2026-06-01', days, count)).toBe(date);
      }
      expect(sendingDaysBetween('2026-06-01', date, days)).toBe(count);
    }
  });

  it('advances on sending days only, and pauses, resumes and holds without jumping', () => {
    expect(rampToday(ramp, at('2026-05-31'))).toMatchObject({ status: 'scheduled', day: 1, allowance: 3 });
    expect(rampToday(ramp, at('2026-06-01'))).toMatchObject({ day: 1, allowance: 3, targetDate: '2026-07-10' });
    expect(rampToday(ramp, at('2026-06-05')).day).toBe(5);
    expect(rampToday(ramp, at('2026-06-07')).day).toBe(5);
    expect(rampToday(ramp, at('2026-06-08')).day).toBe(6);
    const paused: Ramp = { ...ramp, state: 'paused', progressDays: 4, runningSince: null };
    expect(rampToday(paused, at('2026-09-01'))).toMatchObject({ status: 'paused', day: 5, targetDate: null });
    const resumed: Ramp = { ...ramp, progressDays: 4, runningSince: at('2026-06-20') }; // a Saturday
    expect(rampToday(resumed, at('2026-06-20')).day).toBe(5);
    expect(rampToday(resumed, at('2026-06-22')).day).toBe(5);
    expect(rampToday(resumed, at('2026-06-23')).day).toBe(6);
    expect(rampToday(ramp, at('2026-07-20'), at('2026-06-03'))).toMatchObject({ status: 'held', day: 3 });
    expect(rampToday(ramp, at('2026-08-01'))).toMatchObject({ status: 'at_target', day: 30, allowance: 20 });
  });

  it('refuses impossible settings', () => {
    expect(rampProblem(ramp)).toBeNull();
    expect(rampProblem({ ...ramp, targetDaily: 201 })).not.toBeNull();
    expect(rampProblem({ ...ramp, targetDaily: 2 })).not.toBeNull();
    expect(rampProblem({ ...ramp, durationDays: 1 })).not.toBeNull();
    expect(rampProblem({ ...ramp, sendDays: [] })).not.toBeNull();
  });
});

describe('test recipient choice', () => {
  it('picks only recipients whose gap passed, once each, within the room of each mailbox', () => {
    const picks = pickTestRecipients({
      room: [
        { mailboxId: 'a', room: 1 },
        { mailboxId: 'b', room: 2 },
      ],
      recipients: [
        { address: 'recent@x.test', lastTested: '2026-06-09' },
        { address: 'old@x.test', lastTested: '2026-06-01' },
        { address: 'new@x.test', lastTested: null },
        { address: 'two@x.test', lastTested: null },
        { address: 'due@x.test', lastTested: '2026-06-03' },
      ],
      today: '2026-06-10',
      gapDays: 7,
    });
    expect(picks.map((p) => p.address)).toEqual(['new@x.test', 'two@x.test', 'old@x.test']);
    expect(picks.filter((p) => p.mailboxId === 'a')).toHaveLength(1);
    expect(picks.filter((p) => p.mailboxId === 'b')).toHaveLength(2);
  });
});

describe('planning calculator', () => {
  const input: PlanInput = {
    mailboxes: 2,
    domains: 1,
    startDaily: 1,
    targetDaily: 3,
    durationDays: 3,
    startDate: '2026-06-01',
    sendDays: [1, 2, 3, 4, 5, 6, 7],
    outreachRecipients: 5,
    emailsPerRecipient: 2,
    testRecipients: 0,
    testsPerMailbox: 0,
    testGapDays: 7,
    domainDaily: 600,
    workspaceDaily: 2000,
  };

  it('adds up capacity, completion and the mailboxes required', () => {
    const plan = calculatePlan(input);
    expect(plan.days.map((d) => [d.perMailbox, d.capacity, d.totalOutreach])).toEqual([
      [1, 2, 2],
      [2, 4, 6],
      [3, 6, 12],
    ]);
    expect(plan).toMatchObject({
      totalMessages: 10,
      completionDays: 3,
      completionDate: '2026-06-03',
      requiredMailboxes: 2,
      requiredDomains: 1,
      rampCapacity: 12,
      targetAchievable: true,
      fitsDuration: true,
    });
  });

  it('keeps delivery tests apart from outreach and respects shared limits', () => {
    const plan = calculatePlan({ ...input, testsPerMailbox: 1, testRecipients: 14, testGapDays: 7 });
    expect(plan.days.map((d) => [d.tests, d.outreach])).toEqual([
      [2, 0],
      [2, 2],
      [2, 4],
    ]);
    expect(plan.testRecipientsNeeded).toBe(14);
    // 6 outreach by the end of the ramp, then 4 a day.
    expect(plan.completionDays).toBe(4);
    expect(plan.rampTests + plan.rampOutreach).toBe(plan.rampCapacity);
    const capped = calculatePlan({ ...input, domainDaily: 4 });
    expect(capped.dailyCapacityAtTarget).toBe(4);
    expect(capped.targetAchievable).toBe(false);
    expect(capped.completionDays).toBe(3);
    expect(sendingDaysInGap(7, [1, 2, 3, 4, 5])).toBe(5);
    expect(sendingDaysInGap(2, [1, 2, 3, 4, 5])).toBe(2);
  });
});
