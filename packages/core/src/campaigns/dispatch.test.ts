import { describe, expect, it } from 'vitest';
import {
  classifySendFailure,
  followUpDueAt,
  gradualDailyLimit,
  headerSafe,
  limitReached,
  safetyVerdict,
  spreadDueTimes,
  withOptOutFooter,
  type LimitCounts,
} from './dispatch.ts';
import { defaultSettings, normalizeSettings } from './settings.ts';

const zero: LimitCounts = {
  workspace: 0,
  mailbox: 0,
  domain: 0,
  campaignMailbox: 0,
  campaignDomain: 0,
  campaign: 0,
  company: 0,
  contact: 0,
};
const policy = {
  workspaceDaily: 100,
  mailboxDaily: 200,
  domainDaily: 600,
  campaign: { mailboxDaily: 30, domainDaily: 90, campaignDaily: 270, companyDaily: 3 },
};

describe('dispatch rules', () => {
  it('applies every limit together, platform ceilings above settings, and one message per person a day', () => {
    expect(limitReached(zero, policy)).toBeNull();
    expect(limitReached({ ...zero, workspace: 100 }, policy)).toBe('workspace');
    expect(limitReached({ ...zero, mailbox: 200 }, policy)).toBe('mailbox');
    expect(limitReached({ ...zero, campaignMailbox: 30 }, policy)).toBe('campaign_mailbox');
    expect(limitReached({ ...zero, company: 3 }, policy)).toBe('company');
    // People at public mail services are never grouped into a company.
    expect(
      limitReached({ ...zero, company: 3 }, { ...policy, campaign: { ...policy.campaign, companyDaily: null } }),
    ).toBeNull();
    expect(limitReached({ ...zero, contact: 1 }, policy)).toBe('contact');
    // Manual replies and tests meet the workspace and platform limits only.
    expect(
      limitReached(
        { ...zero, campaign: 5000, contact: 3 },
        { workspaceDaily: 100, mailboxDaily: 200, domainDaily: 600, campaign: null },
      ),
    ).toBeNull();
  });

  it('keeps gradual sending off by default, inside the campaign limit, and frozen after a warning', () => {
    const base = defaultSettings('UTC');
    const day = 86_400_000;
    expect(gradualDailyLimit(base, 0, null, 10 * day)).toBe(base.limits.campaignDaily);
    const on = normalizeSettings({ ...base, gradual: { startDaily: 5, stepDaily: 2 } });
    expect(gradualDailyLimit(on, 0, null, 0)).toBe(5);
    expect(gradualDailyLimit(on, 0, null, 3 * day)).toBe(11);
    expect(gradualDailyLimit(on, 0, 1 * day, 9 * day)).toBe(7);
    expect(gradualDailyLimit(on, 0, null, 1000 * day)).toBe(on.limits.campaignDaily);
    // Settings saved before gradual sending existed keep their shape (and their approval fingerprint).
    expect('gradual' in normalizeSettings(base)).toBe(false);
  });

  it('retries only failures before submission and treats anything ambiguous as uncertain', () => {
    expect(classifySendFailure('network', 'before_submit')).toBe('not_submitted');
    expect(classifySendFailure('auth_revoked', 'before_submit')).toBe('authorization_lost');
    expect(classifySendFailure('network', 'submit')).toBe('unknown');
    expect(classifySendFailure('unavailable', 'submit')).toBe('unknown');
    expect(classifySendFailure('unexpected', 'submit')).toBe('unknown');
    expect(classifySendFailure('rate_limited', 'submit')).toBe('refused');
    expect(classifySendFailure('invalid_recipient', 'submit')).toBe('refused');
  });

  it('pauses after two permanent failures among the latest twenty and warns on the first', () => {
    const hashes = Array.from({ length: 25 }, (_, i) => `h${String(i)}`);
    expect(safetyVerdict(hashes, new Set()).verdict).toBe('ok');
    expect(safetyVerdict(hashes, new Set(['h3'])).verdict).toBe('warn');
    expect(safetyVerdict(hashes, new Set(['h3', 'h9'])).verdict).toBe('pause');
    // Outside the latest twenty does not count; a small first sample does.
    expect(safetyVerdict(hashes, new Set(['h3', 'h22'])).verdict).toBe('warn');
    expect(safetyVerdict(['a', 'b'], new Set(['a', 'b'])).verdict).toBe('pause');
  });

  it('spreads first sends through sending windows and schedules follow-ups after their delay', () => {
    const s = normalizeSettings({
      ...defaultSettings('UTC'),
      schedule: { ...defaultSettings('UTC').schedule, startDate: '2027-01-04', days: [1, 2, 3, 4, 5] },
      limits: { mailboxDaily: 4, domainDaily: 90, campaignDaily: 270, companyDaily: 3 },
    });
    const now = Date.parse('2027-01-04T08:00:00Z');
    const times = spreadDueTimes(s, now, 6, 4);
    expect(times).toHaveLength(6);
    expect(new Date(times[0] ?? 0).toISOString()).toBe('2027-01-04T09:00:00.000Z');
    expect(new Date(times[4] ?? 0).toISOString()).toBe('2027-01-05T09:00:00.000Z');
    expect(times.every((t, i) => i === 0 || t > (times[i - 1] ?? 0))).toBe(true);
    // Friday plus one day is a Saturday, not a sending day: the follow-up waits for Monday's window.
    const due = followUpDueAt(
      { ...s, sequence: { ...s.sequence, followUp1: { ...s.sequence.followUp1, delayDays: 1 } } },
      'follow_up_1',
      Date.parse('2027-01-08T10:00:00Z'),
    );
    expect(new Date(due ?? 0).toISOString()).toBe('2027-01-11T09:00:00.000Z');
  });

  it('never makes a follow-up due before its full delay, down to the millisecond', () => {
    const due = (tz: string, sent: string, step: 'follow_up_1' | 'follow_up_2' = 'follow_up_1', delayDays = 1) => {
      const base = defaultSettings(tz);
      const s = normalizeSettings({
        ...base,
        schedule: {
          ...base.schedule,
          startDate: '2027-01-01',
          days: [1, 2, 3, 4, 5, 6, 7],
          windowStart: '09:00',
          windowEnd: '17:00',
        },
      });
      const sequence = {
        ...s.sequence,
        followUp1: { ...s.sequence.followUp1, delayDays },
        followUp2: { ...s.sequence.followUp2, delayDays },
      };
      return new Date(followUpDueAt({ ...s, sequence }, step, Date.parse(sent)) ?? 0).toISOString();
    };
    expect(due('UTC', '2027-01-04T10:00:00.000Z')).toBe('2027-01-05T10:00:00.000Z');
    expect(due('UTC', '2027-01-04T10:00:00.001Z')).toBe('2027-01-05T10:00:00.001Z');
    expect(due('UTC', '2027-01-04T10:00:09.700Z')).toBe('2027-01-05T10:00:09.700Z');
    expect(due('UTC', '2027-01-04T10:00:59.999Z', 'follow_up_2', 3)).toBe('2027-01-07T10:00:59.999Z');
    // The last millisecond of the window is still inside it; the close itself waits for the next opening.
    expect(due('UTC', '2027-01-04T16:59:59.999Z')).toBe('2027-01-05T16:59:59.999Z');
    expect(due('UTC', '2027-01-04T17:00:00.000Z')).toBe('2027-01-06T09:00:00.000Z');
    // Sent before the window opens: the follow-up waits for the opening, later than the delay.
    expect(due('UTC', '2027-01-04T08:59:59.999Z')).toBe('2027-01-05T09:00:00.000Z');
    // A zone with a half-hour offset keeps the same seconds.
    expect(due('Asia/Kolkata', '2027-01-04T05:00:30.500Z')).toBe('2027-01-05T05:00:30.500Z');
    // The delay is counted in local calendar days, at the same local time across a clock change (10:00 both days).
    expect(due('Europe/London', '2027-03-27T10:00:30.500Z')).toBe('2027-03-28T09:00:30.500Z');
    expect(due('Europe/London', '2027-10-30T09:00:30.500Z')).toBe('2027-10-31T10:00:30.500Z');
  });

  it('keeps header values on one line and adds the plain stop line', () => {
    expect(headerSafe('Hello\r\nBcc: someone@example.test')).toBe('Hello Bcc: someone@example.test');
    expect(withOptOutFooter('Hi.\n\n')).toBe(
      'Hi.\n\nIf you would rather not hear from me again, reply "stop" and I will not write again.',
    );
  });
});
