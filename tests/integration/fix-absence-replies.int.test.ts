/**
 * Who is absent: an automatic reply from an assistant or colleague, linked by hand or by its reply headers, holds
 * the person written to only when it is about them, and holds them for review when that is unclear. Real API,
 * dispatch and mailbox sync on a disposable database with the mail simulator.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { OutreachWorld } from '../support/outreach-world.ts';

const ONE = 'one@alpha.test';
const world = new OutreachWorld(inject('testCluster'), [ONE]);

beforeAll(async () => {
  await world.start('absence-replies');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const AUTO = [{ name: 'Auto-Submitted', value: 'auto-replied' }];
const isoIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function contacted(email: string) {
  const leadId = await world.addLead(email, { firstName: 'Jane', lastName: 'Doe', company: `Co ${email}` });
  const c = await world.campaign({ name: `C ${email}`, leadIds: [leadId], mailboxes: [ONE] });
  await world.run(c.base);
  await world.sendInitial(c.id, leadId, ONE);
  const followUp = await world.intent(c.id, leadId, 'follow_up_1');
  expect(followUp.status).toBe('scheduled');
  await world.delayPassed(followUp.id);
  const sent = world.sentTo(email).at(-1)?.message;
  if (!sent) throw new Error('nothing sent');
  return { email, followUp, sent, after: () => world.intent(c.id, leadId, 'follow_up_1') };
}
type Contacted = Awaited<ReturnType<typeof contacted>>;

/** A colleague writes with only the subject in common; a person links the possible match. */
async function linked(x: Contacted, from: string, text: string, auto: boolean) {
  world.sim.deliver(ONE, {
    from: { address: from },
    to: [x.sent.from],
    subject: `Re: ${x.sent.subject}`,
    text,
    date: new Date(),
    ...(auto ? { headers: AUTO } : {}),
  });
  await world.sync(ONE);
  const { reviews } = await world.ok('GET', '/inbox/reviews');
  const review = (reviews as { id: string; from?: { address: string } }[]).find((r) => r.from?.address === from);
  if (!review) throw new Error('not held for review');
  await world.ok('POST', `/inbox/reviews/${review.id}`, { decision: 'link' });
  await world.sync(ONE);
}

/** An automatic reply that names the sent email in its reply headers, from a new thread. */
async function answered(x: Contacted, from: string, text: string, daysAgo = 0) {
  world.sim.deliver(ONE, {
    from: { address: from },
    to: [x.sent.from],
    subject: 'Automatic reply: your note',
    text,
    headers: AUTO,
    inReplyTo: x.sent.messageIdHeader,
    references: [x.sent.messageIdHeader],
    date: new Date(Date.now() - daysAgo * 86_400_000),
  });
  await world.sync(ONE);
}

/** The active recipient holds of an address, by reason and return date. */
const holds = (email: string) =>
  world.sql<{ reason: string; until_on: string | null }>(
    `select h.reason, h.until_on::text from coldoutbox.protection_holds h
       join coldoutbox.leads l on l.workspace_id = h.workspace_id and l.email_hash = h.target_key
      where l.email_key = $1 and h.scope = 'lead' and h.released_at is null`,
    [email],
  );
/** Holds on an address that is not a lead, found through the history it was recorded from. */
const holdsFrom = async (senderDomain: string) =>
  (
    await world.sql<{ n: number }>(
      `select count(*)::int as n from coldoutbox.protection_holds h
         join coldoutbox.recipient_events e on e.id = h.event_id
        where e.recipient_domain = $1 and h.released_at is null`,
      [senderDomain],
    )
  )[0]?.n ?? 0;

/** The hold's return date has passed: the follow-up goes out. */
async function resumes(x: Contacted) {
  await world.arrange(
    `update coldoutbox.protection_holds set until_on = current_date - 1
      where reason = 'out_of_office' and released_at is null and until_on is not null`,
  );
  expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
  expect(world.submissions(x.email)).toBe(2);
}

describe('an absence that is about the person written to', () => {
  it('holds them until the stated date when an assistant says so, then resumes', async () => {
    const x = await contacted('jane@assist.test');
    const back = isoIn(14);
    await linked(x, 'desk@assist.test', `Jane is away until ${back}. I will pass your note on.`, true);
    expect(await holds(x.email)).toEqual([{ reason: 'out_of_office', until_on: back }]);
    // The assistant's own absence was never stated: only Jane is held.
    expect(await holdsFrom('assist.test')).toBe(1);
    // The return date passes before the follow-up is due: it goes out.
    await resumes(x);
  }, 120_000);

  it('holds them when the reply arrives in a new thread that answers the sent email', async () => {
    const x = await contacted('jane@delegate.test');
    const back = isoIn(9);
    await answered(x, 'team@elsewhere.test', `Thank you for your email. Jane Doe is on leave until ${back}.`);
    expect(await holds(x.email)).toEqual([{ reason: 'out_of_office', until_on: back }]);
    expect(await world.dispatchNow(x.followUp.id)).not.toBe('accepted');
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);

  it('keeps the newer date of their own reply over an older report about them', async () => {
    const x = await contacted('jane@newer.test');
    await world.arrange(
      `update coldoutbox.send_intents set submitted_at = now() - interval '30 days'
        where recipient_email = 'jane@newer.test'`,
    );
    const own = isoIn(20);
    await answered(x, x.email, `I am out of the office until ${own}.`);
    await answered(x, 'desk@newer.test', `Jane is away until ${isoIn(3)}.`, 10);
    expect(await holds(x.email)).toEqual([{ reason: 'out_of_office', until_on: own }]);
  }, 120_000);
});

describe('a colleague who is absent', () => {
  it('does not give the person written to the colleague’s dates', async () => {
    const x = await contacted('jane@colleague.test');
    await linked(x, 'bob@colleague.test', `I am out of the office until ${isoIn(14)}.`, true);
    expect(await holds(x.email)).toEqual([]);
    expect(await holdsFrom('colleague.test')).toBe(1);
    expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
  }, 120_000);
});

describe('it is unclear who is absent', () => {
  it('holds the person written to for review, without a date, until a person releases it', async () => {
    const x = await contacted('jane@unclear.test');
    await linked(x, 'office@unclear.test', `Out of office until ${isoIn(14)}.`, true);
    expect(await holds(x.email)).toEqual([{ reason: 'out_of_office', until_on: null }]);
    const list = await world.ok('GET', '/protection');
    const hold = (list.holds as { id: string; lead: { email: string } | null }[]).find(
      (h) => h.lead?.email === x.email,
    );
    expect(hold, 'visible').toBeDefined();
    await world.ok('POST', `/holds/${hold?.id ?? ''}/release`, { note: 'Checked with the office.' });
    expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
  }, 120_000);
});

describe('replies written by a person', () => {
  it('an ordinary reply about an absence stops the follow-up and records no absence', async () => {
    const x = await contacted('jane@human.test');
    await linked(x, 'bob@human.test', 'Jane is away this week, I will show her your note.', false);
    expect(await holds(x.email)).toEqual([]);
    expect(await x.after()).toMatchObject({ status: 'cancelled', reason: 'replied' });
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);

  it('an explicit refusal is recorded even when it mentions an absence', async () => {
    const x = await contacted('jane@refusal.test');
    await linked(x, 'bob@refusal.test', `Please stop emailing ${x.email}. Jane is on leave.`, false);
    expect(await world.suppressionReason(x.email)).toBe('recipient_request');
    expect((await x.after()).status).toBe('cancelled');
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);
});
