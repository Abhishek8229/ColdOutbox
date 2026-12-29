/**
 * Recipient safety from mail: follow-ups wait for a complete refresh, replies from another address or in another
 * thread are seen, messages linked by hand meet the signal rules, and absence reports are ordered by their own
 * time. Real API, dispatch and mailbox sync on a disposable database with the mail simulator.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { runMailboxSync } from '../../apps/worker/src/jobs/mailbox-sync.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const ONE = 'one@alpha.test';
const TWO = 'two@alpha.test';
const MS = 'one@ms.outlook.test';
const world = new OutreachWorld(inject('testCluster'), [ONE, TWO, MS]);

beforeAll(async () => {
  await world.start('reply-safety');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

async function contacted(email: string, sender = ONE) {
  const leadId = await world.addLead(email, { firstName: 'Ann', company: `Co ${email}` });
  const c = await world.campaign({ name: `C ${email}`, leadIds: [leadId], mailboxes: [sender] });
  await world.run(c.base);
  await world.sendInitial(c.id, leadId, sender);
  const followUp = await world.intent(c.id, leadId, 'follow_up_1');
  expect(followUp.status).toBe('scheduled');
  await world.delayPassed(followUp.id);
  const sent = world.sentTo(email).at(-1)?.message;
  if (!sent) throw new Error('nothing sent');
  return { leadId, c, followUp, sent, after: () => world.intent(c.id, leadId, 'follow_up_1') };
}
type Contacted = Awaited<ReturnType<typeof contacted>>;

const check = (email: string) => world.ok('POST', '/do-not-contact/check', { email });
const isoIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const staleSync = () =>
  world.arrange(`update coldoutbox.mailbox_sync_state set last_success_at = now() - interval '5 minutes',
    last_attempt_at = now() - interval '5 minutes'`);
const stored = async (providerMessageId: string) =>
  (
    await world.sql<{ id: string; auto_kind: string | null }>(
      `select id, auto_kind from coldoutbox.mail_messages where provider_message_id = $1`,
      [providerMessageId],
    )
  )[0];

/** A reply from another address, in a new provider thread, that names the sent email in its reply headers. */
function elsewhere(x: Contacted, sender: string, from: string, text: string, extra: { subject?: string } = {}) {
  return world.sim.deliver(sender, {
    from: { address: from },
    to: [x.sent.from],
    subject: extra.subject ?? 'A question about your note',
    text,
    inReplyTo: x.sent.messageIdHeader,
    references: [x.sent.messageIdHeader],
    date: new Date(),
  });
}

/** Run a sync without its post-processing, so only dispatch's own checks can act on what it saved. */
async function withoutAfterSync<T>(fn: () => Promise<T>): Promise<T> {
  const original = world.deps.sync;
  const { afterSync: _unused, ...bare } = original;
  world.deps.sync = bare;
  try {
    return await fn();
  } finally {
    world.deps.sync = original;
  }
}

describe('a follow-up waits for a complete mailbox refresh', () => {
  it('waits while a history page is unread, then reads it and cancels', async () => {
    const email = 'stop@pages.test';
    const x = await contacted(email, TWO);
    await world.sync(TWO);
    // Gmail history pages hold 200 entries: the refusal is on the second.
    for (let i = 0; i < 205; i += 1)
      world.sim.deliver(TWO, { from: { address: `noise${String(i)}@elsewhere.test` }, subject: `News ${String(i)}` });
    world.reply(email, 'stop');
    await staleSync();
    const original = world.deps.sync;
    const budget = 1500;
    world.deps.sync = {
      ...original,
      runBudgetMs: budget,
      providers: {
        ...original.providers,
        openGmail: (credential: string) => {
          const session = original.providers.openGmail(credential);
          const slow = Object.create(session) as typeof session;
          slow.history = async (input) => {
            const page = await session.history(input);
            await new Promise((resolve) => setTimeout(resolve, budget + 50));
            return page;
          };
          return slow;
        },
      },
    };
    try {
      expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    } finally {
      world.deps.sync = original;
    }
    expect(await x.after()).toMatchObject({ status: 'scheduled', reason: 'waiting_for_sync' });
    expect(world.submissions(email)).toBe(1);

    await world.sync(TWO);
    expect(await x.after()).toMatchObject({ status: 'cancelled', reason: 'do_not_contact' });
    expect((await check(email)).blocked).toBe(true);
  }, 180_000);

  it('stays scheduled while the refresh fails, without retrying it at once, and sends after it recovers', async () => {
    const email = 'quiet@failing.test';
    const x = await contacted(email, TWO);
    await world.sync(TWO);
    await staleSync();
    // A recent success must not count once a later attempt failed.
    world.sim.fail('google', /history/, 500, 50);
    const requests = () => world.sim.requestsFor(TWO).length;
    try {
      expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
      await world.arrange(`update coldoutbox.mailbox_sync_state set last_success_at = now() - interval '1 minute'`);
      const before = requests();
      expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
      expect(requests(), 'the failing mailbox was not asked again').toBe(before);
    } finally {
      (world.sim as unknown as { faults: unknown[] }).faults = [];
    }
    expect(await x.after()).toMatchObject({ status: 'scheduled', reason: 'waiting_for_sync' });
    const [due] = await world.sql<{ later: boolean }>(
      `select due_at > now() + interval '3 minutes' as later from coldoutbox.send_intents where id = $1`,
      [x.followUp.id],
    );
    expect(due?.later, 'backed off').toBe(true);

    await world.sync(TWO);
    expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
    expect(world.submissions(email)).toBe(2);
  }, 180_000);

  it('waits while another worker is refreshing the mailbox', async () => {
    const email = 'quiet@busy.test';
    const x = await contacted(email, TWO);
    await world.sync(TWO);
    await world.arrange(
      `update coldoutbox.mailbox_sync_state set lease_id = gen_random_uuid(),
         lease_expires_at = now() + interval '2 minutes', last_attempt_at = now()
       where mailbox_id = '${world.mailbox(TWO)}'`,
    );
    try {
      expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
      expect(await x.after()).toMatchObject({ status: 'scheduled', reason: 'waiting_for_sync' });
      expect(world.submissions(email)).toBe(1);
    } finally {
      await world.arrange(
        `update coldoutbox.mailbox_sync_state set lease_id = null, lease_expires_at = null
          where mailbox_id = '${world.mailbox(TWO)}'`,
      );
      await world.sync(TWO);
    }
  }, 120_000);

  it('counts a Microsoft refresh as unfinished until every folder was read', async () => {
    await world.sync(MS);
    await staleSync();
    const run = () =>
      runMailboxSync(
        { ...world.deps.sync, runBudgetMs: 1 },
        world.owner.ws,
        world.mailbox(MS),
        new AbortController().signal,
      );
    const advanced = async () =>
      (
        await world.sql<{ advanced: boolean }>(
          `select last_success_at > now() - interval '1 minute' as advanced from coldoutbox.mailbox_sync_state
            where mailbox_id = $1`,
          [world.mailbox(MS)],
        )
      )[0]?.advanced;
    expect(await run()).toBe('more');
    expect(await advanced()).toBe(false);
    await world.sync(MS);
    expect(await advanced()).toBe(true);
  }, 120_000);
});

describe('a reply from another address in a new thread', () => {
  it('cancels the follow-up after sync', async () => {
    const email = 'pat@alias.test';
    const x = await contacted(email);
    elsewhere(x, ONE, 'pat.home@elsewhere.test', 'Can you tell me more?');
    await world.sync(ONE);
    expect(await x.after()).toMatchObject({ status: 'cancelled', reason: 'replied' });
  }, 120_000);

  it('cancels the follow-up at dispatch, before post-processing ran', async () => {
    const email = 'sam@alias.test';
    const x = await contacted(email);
    elsewhere(x, ONE, 'sam.home@elsewhere.test', 'Can you tell me more?');
    await withoutAfterSync(() => world.sync(ONE));
    expect((await x.after()).status).toBe('scheduled');
    expect(await world.dispatchNow(x.followUp.id)).toBe('cancelled');
    expect(world.submissions(email)).toBe(1);
  }, 120_000);

  it('holds the person written to when the reply is a refusal', async () => {
    const email = 'kim@alias.test';
    const x = await contacted(email);
    elsewhere(x, ONE, 'kim.home@elsewhere.test', 'stop');
    await world.sync(ONE);
    expect((await x.after()).status).toBe('cancelled');
    expect((await check(email)).activeHolds).toBeGreaterThan(0);
  }, 120_000);

  it('holds the person written to when a bounce names a forwarding address', async () => {
    const email = 'lou@alias.test';
    const x = await contacted(email);
    world.sim.deliver(ONE, {
      from: { address: 'mailer-daemon@elsewhere.test' },
      to: [x.sent.from],
      subject: 'Delivery Status Notification (Failure)',
      text: '550 5.1.1 The account does not exist.',
      headers: [{ name: 'X-Failed-Recipients', value: 'lou.forward@elsewhere.test' }],
      inReplyTo: x.sent.messageIdHeader,
      references: [x.sent.messageIdHeader],
      date: new Date(),
    });
    await world.sync(ONE);
    const protection = await check(email);
    expect(protection.activeHolds).toBeGreaterThan(0);
    expect(protection.blocked && protection.reason === 'recipient_request').toBe(false);
    expect(await world.dispatchNow(x.followUp.id)).not.toBe('accepted');
  }, 120_000);

  it('keeps treating an automatic reply as automatic', async () => {
    const email = 'oli@alias.test';
    const x = await contacted(email);
    world.sim.deliver(ONE, {
      from: { address: 'oli.desk@elsewhere.test' },
      to: [x.sent.from],
      subject: 'Automatic reply: Hello Ann',
      text: 'I am away.',
      headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }],
      inReplyTo: x.sent.messageIdHeader,
      references: [x.sent.messageIdHeader],
      date: new Date(),
    });
    await world.sync(ONE);
    expect((await x.after()).status).toBe('scheduled');
    expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
  }, 120_000);

  it('is read from a Microsoft mailbox when it keeps the subject', async () => {
    const email = 'max@alias.test';
    const x = await contacted(email, MS);
    elsewhere(x, MS, 'max.home@elsewhere.test', 'Can you tell me more?', { subject: `Re: ${x.sent.subject}` });
    await world.sync(MS);
    expect(await x.after()).toMatchObject({ status: 'cancelled', reason: 'replied' });
  }, 120_000);
});

/** A same-domain colleague writes with only the subject in common; a person links the possible match. */
async function linked(email: string, from: string, text: string, headers?: { name: string; value: string }[]) {
  const x = await contacted(email);
  const reply = world.sim.deliver(ONE, {
    from: { address: from },
    to: [x.sent.from],
    subject: `Re: ${x.sent.subject}`,
    text,
    date: new Date(),
    ...(headers ? { headers } : {}),
  });
  await world.sync(ONE);
  const { reviews } = await world.ok('GET', '/inbox/reviews');
  const review = (reviews as { id: string; from?: { address: string } }[]).find((r) => r.from?.address === from);
  if (!review) throw new Error('not held for review');
  await world.ok('POST', `/inbox/reviews/${review.id}`, { decision: 'link' });
  await world.sync(ONE);
  return { x, message: await stored(reply.id) };
}

describe('a message linked by hand meets the signal rules', () => {
  it('records a refusal for the person written to', async () => {
    const email = 'lee@linked.test';
    const { x } = await linked(email, 'assistant@linked.test', `Please stop emailing ${email}`);
    expect(await world.suppressionReason(email)).toBe('recipient_request');
    expect((await x.after()).status).toBe('cancelled');
    expect(world.submissions(email)).toBe(1);
  }, 120_000);

  it('labels an automatic reply as automatic and notifies no human reply', async () => {
    const email = 'ola@away.test';
    const { message } = await linked(email, 'desk@away.test', `I am out of the office until ${isoIn(14)}.`, [
      { name: 'Auto-Submitted', value: 'auto-replied' },
    ]);
    expect(message?.auto_kind).toBe('out_of_office');
    const notes = await world.sql(`select 1 from coldoutbox.notifications where dedupe_key = $1`, [
      `reply:${message?.id ?? ''}`,
    ]);
    expect(notes).toHaveLength(0);
  }, 120_000);
});

describe('absence reports are ordered by their own time', () => {
  it.each([
    ['in arrival order', false, 'uma@order.test'],
    ['newest first after a history rebuild', true, 'ned@order.test'],
  ])(
    'keeps the newer return date when read %s',
    async (_name, rebuild, email) => {
      const x = await contacted(email, TWO);
      await world.arrange(
        `update coldoutbox.send_intents set submitted_at = now() - interval '30 days'
          where lead_id = '${x.leadId}' and step = 'initial'`,
      );
      const later = isoIn(20);
      for (const [daysAgo, returnOn] of [
        [20, isoIn(-15)],
        [0, later],
      ] as const)
        world.sim.deliver(TWO, {
          from: { address: email },
          subject: 'Automatic reply: Hello Ann',
          text: `I am out of the office and will be back on ${returnOn}.`,
          headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }],
          date: new Date(Date.now() - daysAgo * 86_400_000),
        });
      if (rebuild) world.sim.expireHistory(TWO);
      await world.sync(TWO);
      const holds = await world.sql<{ until_on: string }>(
        `select h.until_on::text from coldoutbox.protection_holds h
           join coldoutbox.leads l on l.workspace_id = h.workspace_id and l.email_hash = h.target_key
          where l.id = $1 and h.reason = 'out_of_office' and h.released_at is null`,
        [x.leadId],
      );
      expect(holds).toEqual([{ until_on: later }]);
    },
    120_000,
  );
});
