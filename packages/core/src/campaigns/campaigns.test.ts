import { describe, expect, it } from 'vitest';
import {
  assignSender,
  balancedAssignment,
  checkMessage,
  decideEligibility,
  decisionApplies,
  defaultSettings,
  draftApprovalState,
  forecastCampaign,
  localToUtc,
  normalizeSettings,
  renderDraft,
  templateIssues,
  wallTime,
  type CampaignSettings,
  type RecipientFacts,
} from '../index.ts';

const facts = (over: Partial<RecipientFacts> = {}): RecipientFacts => ({
  email: 'ana@client.test',
  firstName: 'Ana',
  lastName: null,
  fullName: null,
  title: null,
  company: 'Client',
  companyDomain: null,
  website: null,
  city: null,
  region: null,
  country: null,
  location: null,
  industry: null,
  category: null,
  custom: {},
  ...over,
});

function settings(over: (s: CampaignSettings) => void = () => undefined): CampaignSettings {
  const s = defaultSettings('UTC');
  s.senders.mailboxIds = ['00000000-0000-4000-8000-000000000001'];
  s.sequence.followUps = 2;
  s.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name|there}}, about {{company}}.' };
  s.sequence.followUp1 = { subject: '', body: 'Following up.', delayDays: 3 };
  s.sequence.followUp2 = { subject: '', body: 'Last note.', delayDays: 4 };
  s.sequence.signature = 'Sam\nReply stop and I will not write again.';
  s.schedule.startDate = '2027-03-01';
  over(s);
  return normalizeSettings(s);
}

describe('manual drafts', () => {
  it('renders the exact message with fallbacks, the signature and a same-thread subject for follow-ups', () => {
    const s = settings();
    const initial = renderDraft(s, 'initial', facts({ firstName: null }), { email: 'sam@ours.test', name: 'Sam' });
    // A missing value stays visible as its placeholder and is reported; the draft cannot be approved.
    expect(initial.subject).toBe('Hello {{first_name}}');
    expect(initial.missing).toEqual(['first_name']);
    const ok = renderDraft(s, 'initial', facts(), { email: 'sam@ours.test', name: 'Sam' });
    expect(ok).toMatchObject({ subject: 'Hello Ana', missing: [] });
    expect(ok.body).toBe('Hi Ana, about Client.\n\nSam\nReply stop and I will not write again.');
    const fu = renderDraft(s, 'follow_up_1', facts(), { email: 'sam@ours.test', name: 'Sam' });
    expect(fu.subject).toBe('Re: Hello Ana');
    expect(renderDraft(s, 'initial', facts(), null).missing).toContain('sender');
  });

  it('flags placeholders that cannot render, including merge tags pasted from other tools', () => {
    const codes = templateIssues({
      subject: 'Hi {{frist_name}}',
      body: 'Dear *|FNAME|*, {{ company',
      signature: '',
    }).map((i) => i.code);
    expect(codes).toEqual(expect.arrayContaining(['unknown_placeholder', 'broken_placeholder', 'foreign_placeholder']));
  });

  it('blocks tracking and hidden markers, and only warns on style', () => {
    const blocked = checkMessage('Hi', 'See https://example.com/a?utm_source=x and https://bit.ly/abc \u200b');
    expect(blocked.filter((f) => f.blocking).map((f) => f.code)).toEqual(
      expect.arrayContaining(['tracking_parameter', 'shortened_link', 'hidden_characters']),
    );
    const style = checkMessage('QUICK QUESTION', 'Act now!!! Reply stop to opt out.');
    expect(style.every((f) => !f.blocking)).toBe(true);
    expect(style.map((f) => f.code)).toEqual(
      expect.arrayContaining(['subject_all_caps', 'repeated_punctuation', 'spam_phrases']),
    );
    expect(checkMessage('Hi', 'A plain note.').map((f) => f.code)).toContain('no_opt_out');
  });
});

describe('approval decisions', () => {
  const draft = {
    step: 'initial' as const,
    fingerprint: 'a'.repeat(64),
    changedSeq: 5,
    edited: false,
    complete: true,
    blocked: false,
    openWarnings: 0,
  };
  const ctx = { mode: 'individual' as const, resetSeq: 1, planApproved: false };

  it('counts a decision only for the same version, made after the last change and in the same mode', () => {
    const d = { decision: 'approved' as const, fingerprint: draft.fingerprint, seq: 5, mode: 'individual' as const };
    expect(draftApprovalState(draft, d, ctx)).toBe('approved');
    // A change that was undone still needs a fresh review.
    expect(decisionApplies(d, { ...draft, changedSeq: 6 }, ctx)).toBe(false);
    expect(decisionApplies({ ...d, fingerprint: 'b'.repeat(64) }, draft, ctx)).toBe(false);
    // Switching the mode never carries an approval over.
    expect(draftApprovalState(draft, d, { ...ctx, mode: 'batch', resetSeq: 6 })).toBe('awaiting');
  });

  it('lets a plan approval cover template drafts only, and never incomplete ones', () => {
    const plan = { mode: 'campaign' as const, resetSeq: 1, planApproved: true };
    expect(draftApprovalState(draft, null, plan)).toBe('approved');
    expect(draftApprovalState({ ...draft, edited: true }, null, plan)).toBe('awaiting');
    expect(draftApprovalState({ ...draft, complete: false }, null, plan)).toBe('needs_details');
    expect(draftApprovalState({ ...draft, blocked: true }, null, plan)).toBe('not_allowed');
    expect(draftApprovalState({ ...draft, openWarnings: 1 }, null, plan)).toBe('needs_acknowledgment');
  });
});

describe('eligibility', () => {
  const base = {
    archived: false,
    suppressed: false,
    priorState: 'none',
    domainProblem: false,
    domainChecked: true,
    disposable: false,
    shared: false,
    personal: false,
    recipientHold: false,
    companyHold: false,
    existingConversation: false,
    otherCampaign: false,
    possibleDuplicate: false,
    previousFailure: false,
    permission: 'valid' as const,
  };
  const sender = { connected: true, held: false, domainHeld: false };

  it('never treats an imported address as permission and keeps blocks above holds', () => {
    expect(decideEligibility(base, sender).status).toBe('eligible');
    expect(decideEligibility({ ...base, permission: 'none' }, sender)).toMatchObject({
      status: 'held',
      reasons: ['no_permission'],
    });
    expect(decideEligibility({ ...base, suppressed: true, recipientHold: true }, sender)).toMatchObject({
      status: 'blocked',
      reasons: ['do_not_contact', 'recipient_hold'],
    });
    expect(decideEligibility(base, { ...sender, held: true }).reasons).toEqual(['sender_hold']);
    expect(decideEligibility(base, null).reasons).toEqual(['no_sender']);
  });
});

describe('sender assignment', () => {
  it('keeps people with their mailbox when another mailbox is removed', () => {
    const boxes = ['m1', 'm2', 'm3'];
    const leads = Array.from({ length: 300 }, (_, i) => `lead-${String(i)}`);
    const before = leads.map((l) => boxes[assignSender('c1', l, boxes)]);
    const after = leads.map((l) => ['m1', 'm3'][assignSender('c1', l, ['m1', 'm3'])]);
    leads.forEach((_, i) => {
      if (before[i] !== 'm2') expect(after[i]).toBe(before[i]);
    });
    const counts = boxes.map((b) => before.filter((x) => x === b).length);
    expect(Math.min(...counts)).toBeGreaterThan(60);
  });
});

describe('equal sender assignment', () => {
  const people = (count: number, from = 0) => Array.from({ length: count }, (_, i) => `lead-${String(i + from)}`);
  const countsOf = (a: Map<string, number>, k: number) =>
    Array.from({ length: k }, (_, i) => [...a.values()].filter((x) => x === i).length);

  it('splits evenly, the first chosen mailboxes taking the remainder', () => {
    expect(countsOf(balancedAssignment('c1', people(70), ['m1', 'm2']), 2)).toEqual([35, 35]);
    expect(countsOf(balancedAssignment('c1', people(71), ['m1', 'm2']), 2)).toEqual([36, 35]);
    expect(countsOf(balancedAssignment('c1', people(100), ['m1', 'm2', 'm3']), 3)).toEqual([34, 33, 33]);
    const nine = Array.from({ length: 9 }, (_, i) => `m${String(i)}`);
    expect(countsOf(balancedAssignment('c1', people(900), nine), 9)).toEqual(Array(9).fill(100));
    expect([...balancedAssignment('c1', people(3), []).values()]).toEqual([-1, -1, -1]);
  });

  it('is deterministic and does not depend on the order people are listed in', () => {
    const a = balancedAssignment('c1', people(200), ['m1', 'm2', 'm3']);
    const b = balancedAssignment('c1', [...people(200)].reverse(), ['m1', 'm2', 'm3']);
    expect([...b].sort()).toEqual([...a].sort());
  });

  it('moves only a few people when the audience or the selection changes', () => {
    const before = balancedAssignment('c1', people(300), ['m1', 'm2', 'm3']);
    const grown = balancedAssignment('c1', people(301), ['m1', 'm2', 'm3']);
    const moved = people(300).filter((id) => grown.get(id) !== before.get(id)).length;
    expect(moved).toBeLessThanOrEqual(15);
    // Removing m2: its people are shared out, and most of the others stay where they were.
    const names = ['m1', 'm2', 'm3'];
    const after = balancedAssignment('c1', people(300), ['m1', 'm3']);
    const kept = people(300).filter((id) => names[before.get(id) ?? -1] !== 'm2');
    const stayed = kept.filter((id) => ['m1', 'm3'][after.get(id) ?? -1] === names[before.get(id) ?? -1]).length;
    expect(stayed / kept.length).toBeGreaterThan(0.8);
    expect(countsOf(after, 2)).toEqual([150, 150]);
  });

  it('never moves a person who already has a message, and balances the rest around them', () => {
    const pinned = new Map(people(40).map((id) => [id, 'm1']));
    pinned.set('lead-40', 'gone');
    const a = balancedAssignment('c1', people(101), ['m1', 'm2'], pinned);
    for (const id of people(40)) expect(a.get(id)).toBe(0);
    expect(a.get('lead-40')).toBe(-1);
    // 100 people on two mailboxes: 50 each, 40 of m1's fixed in advance.
    expect(countsOf(a, 2)).toEqual([50, 50]);
    // Kept people beyond an equal share stay put; the others go where there is room.
    const over = balancedAssignment('c1', people(60), ['m1', 'm2'], new Map(people(40).map((id) => [id, 'm1'])));
    expect(countsOf(over, 2)).toEqual([40, 20]);
  });
});

describe('calendar', () => {
  it('moves a skipped time forward and uses the first of a repeated hour', () => {
    const gap = localToUtc('2027-03-14', 2 * 60 + 30, 'America/New_York');
    expect(gap.adjusted).toBe('gap');
    expect(wallTime('America/New_York', gap.at)).toEqual({ date: '2027-03-14', minutes: 3 * 60 });
    const repeated = localToUtc('2027-11-07', 60 + 30, 'America/New_York');
    expect(repeated.adjusted).toBe('repeated');
    expect(new Date(repeated.at).toISOString()).toBe('2027-11-07T05:30:00.000Z');
  });
});

describe('forecast', () => {
  const mailboxes = Array.from({ length: 9 }, (_, i) => ({
    id: `m${String(i)}`,
    email: `box${String(i)}@d${String(i % 3)}.test`,
    domain: `d${String(i % 3)}.test`,
  }));
  const now = Date.parse('2027-02-01T08:00:00Z');

  it('plans the 12,000-person, nine-mailbox workload within every limit and in step order', () => {
    const s = settings((x) => {
      x.schedule.days = [1, 2, 3, 4, 5];
      x.limits = { mailboxDaily: 30, domainDaily: 90, campaignDaily: 270, companyDaily: 3 };
    });
    const recipients = Array.from({ length: 12_000 }, (_, i) => ({ mailbox: i % 9, company: `co${String(i % 4000)}` }));
    const started = Date.now();
    const f = forecastCampaign({ settings: s, recipients, mailboxes, now, horizonDays: 1500 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(f.totals).toMatchObject({ initial: 12_000, followUp1: 12_000, followUp2: 12_000, maxPossible: 36_000 });
    expect(f.unfinished.messages).toBe(0);
    expect(f.peakDay).toBeLessThanOrEqual(270);
    expect(Math.max(...f.perMailbox.map((m) => m.peak))).toBeLessThanOrEqual(30);
    expect(Math.max(...f.perDomain.map((d) => d.peak))).toBeLessThanOrEqual(90);
    // Follow-up 1 cannot appear before the initial email plus its delay; Follow-up 2 not before Follow-up 1.
    const firstFu1 = f.days.find((d) => d.followUp1 > 0)?.date ?? '';
    const firstFu2 = f.days.find((d) => d.followUp2 > 0)?.date ?? '';
    expect(firstFu1 >= '2027-03-04').toBe(true);
    expect(firstFu2 > firstFu1).toBe(true);
    expect(f.days.every((d) => d.date >= '2027-03-01')).toBe(true);
  });

  it('reports who does not fit before the end date instead of raising a limit', () => {
    const s = settings((x) => {
      x.schedule.endDate = '2027-03-05';
      x.limits.mailboxDaily = 2;
    });
    const recipients = Array.from({ length: 100 }, (_, i) => ({ mailbox: i % 9, company: null }));
    const f = forecastCampaign({ settings: s, recipients, mailboxes, now });
    expect(f.unfinished.messages).toBeGreaterThan(0);
    expect(f.limiting.map((l) => l.factor)).toEqual(expect.arrayContaining(['mailbox', 'end_date']));
    expect(Math.max(...f.perMailbox.map((m) => m.peak))).toBeLessThanOrEqual(2);
    expect(f.unfittedRecipients.length).toBeGreaterThan(0);
  });

  it('notices clock changes in the schedule time zone', () => {
    const s = settings((x) => {
      x.schedule.timeZone = 'Europe/London';
      x.schedule.days = [1, 2, 3, 4, 5, 6, 7];
      x.schedule.startDate = '2027-03-20';
    });
    const f = forecastCampaign({
      settings: s,
      recipients: Array.from({ length: 2000 }, (_, i) => ({ mailbox: i % 9, company: null })),
      mailboxes,
      now,
    });
    expect(f.clockChanges).toContainEqual({ date: '2027-03-28', from: 'UTC+00:00', to: 'UTC+01:00' });
  });
});

describe('first-message subjects', () => {
  it('warns about a reply or forward prefix only on a new conversation', () => {
    const codes = (subject: string, first: boolean) =>
      checkMessage(subject, 'A plain note.', { first }).map((f) => f.code);
    expect(codes('Re: your application', true)).toContain('reply_style_subject');
    expect(codes('FWD: portfolio', true)).toContain('reply_style_subject');
    expect(codes('Regarding the role', true)).not.toContain('reply_style_subject');
    expect(codes('Re: your application', false)).not.toContain('reply_style_subject');
  });
});
