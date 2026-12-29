import { describe, expect, it } from 'vitest';
import { limitReached, scopeLimit, type LimitCounts, type LimitPolicy } from './dispatch.ts';
import { forecastCampaign } from './forecast.ts';
import {
  capacityState,
  effectiveGlobalLimit,
  globalLimitProblem,
  isLargeIncrease,
  limitNotChosenText,
  mailboxesWithoutChosenLimit,
  remainingCapacity,
  reportingDay,
  safeLimit,
} from './global-limits.ts';
import { mailboxAllowance } from './schedule-plan.ts';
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
const campaign = (mailboxDaily: number, domainDaily = 600) => ({
  mailboxDaily,
  domainDaily,
  campaignDaily: 2000,
  companyDaily: null,
});
const policy = (p: Partial<LimitPolicy>): LimitPolicy => ({
  workspaceDaily: 2000,
  mailboxDaily: 200,
  domainDaily: 600,
  campaign: campaign(200),
  ...p,
});

/** How many messages one scope can take before the first limit stops it (counts grow together). */
function capacity(p: LimitPolicy, grow: (c: LimitCounts) => LimitCounts): number {
  let c = zero;
  let n = 0;
  while (limitReached(c, p) === null && n < 5000) {
    c = grow(c);
    n += 1;
  }
  return n;
}
const sameMailbox = (c: LimitCounts): LimitCounts => ({
  ...c,
  workspace: c.workspace + 1,
  mailbox: c.mailbox + 1,
  domain: c.domain + 1,
  campaignMailbox: c.campaignMailbox + 1,
  campaignDomain: c.campaignDomain + 1,
  campaign: c.campaign + 1,
});

describe('global limit priority', () => {
  it('Scenario 1: a global mailbox limit of 20 wins over a campaign limit of 50', () => {
    expect(capacity(policy({ mailboxDaily: 20, campaign: campaign(50) }), sameMailbox)).toBe(20);
    expect(
      limitReached({ ...zero, mailbox: 20, campaignMailbox: 20 }, policy({ mailboxDaily: 20, campaign: campaign(50) })),
    ).toBe('mailbox');
  });

  it('Scenario 2: a lower campaign limit of 10 still applies under a global limit of 20', () => {
    expect(capacity(policy({ mailboxDaily: 20, campaign: campaign(10) }), sameMailbox)).toBe(10);
  });

  it('Scenario 3: two campaigns of 20 share one mailbox with a global limit of 20', () => {
    // Campaign A sent 20 from the mailbox; campaign B has used none of its own limit.
    const counts = { ...zero, workspace: 20, mailbox: 20, domain: 20, campaignMailbox: 0, campaign: 0 };
    expect(limitReached(counts, policy({ mailboxDaily: 20, campaign: campaign(20) }))).toBe('mailbox');
    expect(limitReached({ ...counts, mailbox: 19 }, policy({ mailboxDaily: 20, campaign: campaign(20) }))).toBeNull();
  });

  it('Scenario 4: three mailboxes of 30 on a domain with a global limit of 60 stop at 60 together', () => {
    const p = policy({ mailboxDaily: 30, domainDaily: 60, campaign: campaign(30) });
    // The domain has 60; this mailbox has sent only 15 of its 30.
    expect(limitReached({ ...zero, workspace: 60, mailbox: 15, domain: 60, campaignMailbox: 15 }, p)).toBe('domain');
    expect(limitReached({ ...zero, workspace: 59, mailbox: 15, domain: 59, campaignMailbox: 15 }, p)).toBeNull();
  });

  it('Scenario 5: three domains of 100 under a workspace limit of 180 stop at 180', () => {
    const p = policy({ workspaceDaily: 180, domainDaily: 100 });
    expect(limitReached({ ...zero, workspace: 180, domain: 50, mailbox: 10 }, p)).toBe('workspace');
    expect(limitReached({ ...zero, workspace: 179, domain: 50, mailbox: 10 }, p)).toBeNull();
  });

  it('Scenario 6: only the workspace remainder (5) is available when it is the strictest', () => {
    const p = policy({ workspaceDaily: 180, domainDaily: 60, mailboxDaily: 20 });
    const start = { ...zero, workspace: 175, domain: 30, mailbox: 5 };
    let c = start;
    let n = 0;
    while (limitReached(c, p) === null) {
      c = sameMailbox(c);
      n += 1;
    }
    expect(n).toBe(5);
    expect(limitReached(c, p)).toBe('workspace');
  });

  it('Scenario 7: lowering a limit below what was used leaves zero room, never a negative remainder', () => {
    const p = policy({ mailboxDaily: 20 });
    expect(limitReached({ ...zero, mailbox: 30 }, p)).toBe('mailbox');
    expect(remainingCapacity(20, 30)).toBe(0);
    expect(capacityState(20, 30)).toBe('reached');
  });

  it('replies and tests meet the global limits even without a campaign', () => {
    const p = policy({ mailboxDaily: 3, campaign: null });
    expect(limitReached({ ...zero, mailbox: 3, contact: 5 }, p)).toBe('mailbox');
    expect(limitReached({ ...zero, mailbox: 2, contact: 5 }, p)).toBeNull();
  });

  it('treats zero as paused and an unreadable value as zero, never as the ceiling', () => {
    expect(limitReached(zero, policy({ mailboxDaily: 0 }))).toBe('mailbox');
    expect(limitReached(zero, policy({ domainDaily: Number.NaN }))).toBe('domain');
    expect(limitReached(zero, policy({ workspaceDaily: -1 }))).toBe('workspace');
    expect(limitReached(zero, policy({ mailboxDaily: 2.5 }))).toBe('mailbox');
    expect(safeLimit(undefined, 200)).toBe(0);
    // A global limit can never lift the platform ceiling.
    expect(scopeLimit('mailbox', policy({ mailboxDaily: 900 }))).toBe(200);
    expect(scopeLimit('workspace', policy({ workspaceDaily: 9000 }))).toBe(2000);
  });

  it('uses the platform ceiling only for a limit that was never configured', () => {
    expect(effectiveGlobalLimit('mailbox', null)).toBe(200);
    expect(effectiveGlobalLimit('domain', undefined)).toBe(600);
    expect(effectiveGlobalLimit('mailbox', 20)).toBe(20);
    expect(effectiveGlobalLimit('mailbox', 0)).toBe(0);
    expect(effectiveGlobalLimit('domain', 5000)).toBe(600);
  });

  it('validates typed values against the platform maximums', () => {
    expect(globalLimitProblem('mailbox', 20)).toBeNull();
    expect(globalLimitProblem('mailbox', 0)).toBeNull();
    expect(globalLimitProblem('mailbox', 201)).toMatch(/200/);
    expect(globalLimitProblem('domain', 601)).toMatch(/600/);
    expect(globalLimitProblem('workspace', 2001)).toMatch(/2,000/);
    expect(globalLimitProblem('workspace', -1)).toMatch(/negative/);
    expect(globalLimitProblem('mailbox', 1.5)).toMatch(/whole/);
    expect(globalLimitProblem('mailbox', Number.NaN)).toMatch(/whole/);
  });

  it('asks to confirm large increases only', () => {
    expect(isLargeIncrease(20, 25)).toBe(false);
    expect(isLargeIncrease(20, 60)).toBe(true);
    expect(isLargeIncrease(180, 300)).toBe(true);
    expect(isLargeIncrease(60, 20)).toBe(false);
  });

  it('shows nearly used, reached and paused states', () => {
    expect(capacityState(20, 10)).toBe('normal');
    expect(capacityState(20, 16)).toBe('near');
    expect(capacityState(20, 20)).toBe('reached');
    expect(capacityState(0, 0)).toBe('paused');
  });
});

describe('global limits in planning', () => {
  const settings = normalizeSettings({
    ...defaultSettings('UTC'),
    limits: { mailboxDaily: 40, domainDaily: 120, campaignDaily: 400, companyDaily: 3 },
    schedule: {
      ...defaultSettings('UTC').schedule,
      startDate: '2030-01-07',
      days: [1, 2, 3, 4, 5, 6, 7],
      windowStart: '08:00',
      windowEnd: '20:00',
    },
    gradual: null,
  });
  const boxes = [
    { id: 'm1', email: 'a@one.example', domain: 'one.example' },
    { id: 'm2', email: 'b@one.example', domain: 'one.example' },
  ];

  it('lowers the mailbox share by the global limits and never raises it', () => {
    expect(mailboxAllowance(settings, boxes, 'm1', 400)).toBe(40);
    expect(mailboxAllowance(settings, boxes, 'm1', 400, { mailbox: 20, domain: 600 })).toBe(20);
    expect(mailboxAllowance(settings, boxes, 'm1', 400, { mailbox: 200, domain: 30 })).toBe(15);
    expect(mailboxAllowance(settings, boxes, 'm1', 400, { mailbox: 200, domain: 600 })).toBe(40);
  });

  it('forecasts with the global mailbox limit, reports it, and keeps campaign limits when lower', () => {
    const recipients = Array.from({ length: 80 }, (_, i) => ({ mailbox: i % 2, company: null }));
    const now = Date.parse('2030-01-06T12:00:00Z');
    const plain = forecastCampaign({
      settings: { ...settings, sequence: { ...settings.sequence, followUps: 0 } },
      recipients,
      mailboxes: boxes,
      now,
    });
    const limited = forecastCampaign({
      settings: { ...settings, sequence: { ...settings.sequence, followUps: 0 } },
      recipients,
      mailboxes: boxes,
      now,
      globalLimits: { mailbox: { m1: 20, m2: 20 } },
    });
    expect(plain.peakDay).toBe(80);
    expect(limited.peakDay).toBe(40);
    expect(limited.limiting.some((l) => l.factor === 'global')).toBe(true);
    // A global limit above the campaign's own limit changes nothing.
    const higher = forecastCampaign({
      settings: { ...settings, sequence: { ...settings.sequence, followUps: 0 } },
      recipients,
      mailboxes: boxes,
      now,
      globalLimits: { mailbox: { m1: 150, m2: 150 } },
    });
    expect(higher.peakDay).toBe(80);
  });
});

describe('reporting days', () => {
  it('runs midnight to midnight in the reporting zone, 23 or 25 hours across daylight saving', () => {
    const spring = reportingDay('America/New_York', Date.parse('2030-03-10T12:00:00Z'));
    expect(spring.date).toBe('2030-03-10');
    expect((spring.to - spring.from) / 3_600_000).toBe(23);
    const autumn = reportingDay('Europe/London', Date.parse('2030-10-27T12:00:00Z'));
    expect((autumn.to - autumn.from) / 3_600_000).toBe(25);
    const kolkata = reportingDay('Asia/Kolkata', Date.parse('2030-01-01T20:00:00Z'));
    expect(kolkata.date).toBe('2030-01-02');
    expect(new Date(kolkata.from).toISOString()).toBe('2030-01-01T18:30:00.000Z');
  });
});

describe('limits chosen before real sending', () => {
  it('names each mailbox with neither its own nor a domain limit', () => {
    const boxes = [
      { email: 'A@one.test', domain: 'one.test' },
      { email: 'b@two.test', domain: 'two.test' },
      { email: 'c@three.test', domain: 'Three.test.' },
    ];
    expect(
      mailboxesWithoutChosenLimit(boxes, [
        { scope: 'mailbox', key: 'a@one.test' },
        { scope: 'domain', key: 'three.test' },
      ]),
    ).toEqual(['b@two.test']);
    expect(limitNotChosenText(['b@two.test'])).toContain('b@two.test (or its domain)');
  });
});
