/**
 * The send path as one piece: a follow-up's refresh rule holds again just before submission, never starves a
 * healthy mailbox, and a reply a person links by hand cancels follow-ups. Real API, dispatch and mailbox sync on
 * a disposable database with the mail simulator.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { runMailboxSync } from '../../apps/worker/src/jobs/mailbox-sync.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const ONE = 'one@alpha.test';
const TWO = 'two@alpha.test';
const MS = 'one@ms.outlook.test';
const world = new OutreachWorld(inject('testCluster'), [ONE, TWO, MS]);

beforeAll(async () => {
  await world.start('combined-send');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

async function contacted(email: string, sender = ONE, firstName = 'Ann') {
  const leadId = await world.addLead(email, { firstName, company: `Co ${email}` });
  const c = await world.campaign({ name: `C ${email}`, leadIds: [leadId], mailboxes: [sender] });
  await world.run(c.base);
  await world.sendInitial(c.id, leadId, sender);
  const followUp = await world.intent(c.id, leadId, 'follow_up_1');
  expect(followUp.status).toBe('scheduled');
  await world.delayPassed(followUp.id);
  const sent = world.sentTo(email).at(-1)?.message;
  if (!sent) throw new Error('nothing sent');
  return { followUp, sent, after: () => world.intent(c.id, leadId, 'follow_up_1') };
}

const refresh = (sender: string, runBudgetMs?: number) =>
  runMailboxSync(
    { ...world.deps.sync, ...(runBudgetMs === undefined ? {} : { runBudgetMs }) },
    world.owner.ws,
    world.mailbox(sender),
    new AbortController().signal,
  );

/** Dispatch with something happening while the provider prepares the send, between the decision and submission. */
async function whilePreparing(intentId: string, meanwhile: () => Promise<unknown>): Promise<string> {
  const original = world.deps.providers;
  world.deps.providers = {
    ...original,
    openSender: (provider, credential) => {
      const sender = original.openSender(provider, credential);
      const prepare = sender.prepare.bind(sender);
      sender.prepare = async () => {
        await prepare();
        await meanwhile();
      };
      return sender;
    },
  };
  try {
    return await world.dispatchNow(intentId);
  } finally {
    world.deps.providers = original;
  }
}

const reservation = async (intentId: string) =>
  (
    await world.sql<{ free: boolean; later: boolean; armed: boolean }>(
      `select i.reserved_at is null as free, i.due_at > now() + interval '1 minute' as later,
              exists (select 1 from coldoutbox.send_schedule s where s.intent_id = i.id) as armed
         from coldoutbox.send_intents i where i.id = $1`,
      [intentId],
    )
  )[0];

describe('the refresh rule holds again just before a follow-up is submitted', () => {
  it('waits when a refresh fails during preparation, and sends once a later one succeeds', async () => {
    const email = 'quiet@fails-late.test';
    const x = await contacted(email, TWO);
    await world.sync(TWO);
    try {
      const outcome = await whilePreparing(x.followUp.id, async () => {
        world.sim.fail('google', /history/, 500, 50);
        expect(await refresh(TWO)).toBe('retry_later');
      });
      expect(outcome).toBe('rescheduled');
    } finally {
      (world.sim as unknown as { faults: unknown[] }).faults = [];
    }
    expect((await x.after()).status).toBe('scheduled');
    expect(await reservation(x.followUp.id)).toEqual({ free: true, later: true, armed: true });
    expect(world.submissions(email)).toBe(1);

    await world.sync(TWO);
    expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
    expect(world.submissions(email)).toBe(2);
  }, 180_000);

  it('waits when a refresh turns partial during preparation', async () => {
    const email = 'quiet@partial-late.test';
    const x = await contacted(email, TWO);
    await world.sync(TWO);
    const outcome = await whilePreparing(x.followUp.id, async () => {
      world.sim.deliver(TWO, { from: { address: 'noise@elsewhere.test' }, subject: 'News' });
      world.sim.expireHistory(TWO);
      expect(await refresh(TWO)).toBe('more');
    });
    expect(outcome).toBe('rescheduled');
    expect((await x.after()).status).toBe('scheduled');
    expect(world.submissions(email)).toBe(1);
    await world.sync(TWO);
    expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
  }, 180_000);

  it('is not stopped by a refresh that completes during preparation', async () => {
    const email = 'quiet@complete-late.test';
    const x = await contacted(email, TWO);
    await world.sync(TWO);
    expect(await whilePreparing(x.followUp.id, () => world.sync(TWO))).toBe('accepted');
    expect(world.submissions(email)).toBe(2);
  }, 120_000);

  it('sends from a Microsoft mailbox whose refresh takes several runs', async () => {
    const email = 'quiet@many-runs.test';
    const x = await contacted(email, MS);
    await world.arrange(`update coldoutbox.mailbox_sync_state set last_success_at = now() - interval '5 minutes',
      last_attempt_at = now() - interval '5 minutes' where mailbox_id = '${world.mailbox(MS)}'`);
    const original = world.deps.sync;
    world.deps.sync = { ...original, runBudgetMs: 1 };
    try {
      expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    } finally {
      world.deps.sync = original;
    }
    // The continuation jobs finish the folders; the retry then goes.
    await world.sync(MS);
    expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
  }, 180_000);
});

/** Someone else at the domain writes with only the subject in common; a person links the possible match. */
async function linked(email: string, headers?: { name: string; value: string }[]) {
  // A subject of its own, so the possible match is this person's conversation.
  const x = await contacted(email, ONE, email.slice(0, email.indexOf('@')));
  const from = `home.${email}`;
  const reply = (threadId?: string, extra?: { name: string; value: string }[]) =>
    world.sim.deliver(ONE, {
      from: { address: from },
      to: [x.sent.from],
      subject: `Re: ${x.sent.subject}`,
      text: 'Can you tell me more?',
      date: new Date(),
      ...(threadId ? { threadId } : {}),
      ...(extra ? { headers: extra } : {}),
    });
  const first = reply(undefined, headers);
  await world.sync(ONE);
  // Unconfirmed, it is not counted as this person's reply.
  expect((await x.after()).status).toBe('scheduled');
  const { reviews } = await world.ok('GET', '/inbox/reviews');
  const review = (reviews as { id: string; from?: { address: string } }[]).find((r) => r.from?.address === from);
  if (!review) throw new Error('not held for review');
  await world.ok('POST', `/inbox/reviews/${review.id}`, { decision: 'link' });
  return { x, email, again: () => reply(first.threadId) };
}

describe('a reply linked to a lead by hand', () => {
  it('cancels the follow-up after sync', async () => {
    const { x, email } = await linked('amy@amy.test');
    await world.sync(ONE);
    expect(await x.after()).toMatchObject({ status: 'cancelled', reason: 'replied' });
    expect(world.submissions(email)).toBe(1);
  }, 120_000);

  it('cancels the follow-up at dispatch, before post-processing ran', async () => {
    const { x, email } = await linked('ben@ben.test');
    const original = world.deps.sync;
    const { afterSync: _unused, ...bare } = original;
    world.deps.sync = bare;
    try {
      // The linked text is still unread: dispatch refreshes first, then sees the reply itself.
      await world.arrange(
        `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
         update coldoutbox.send_intents set due_at = now() where id = '${x.followUp.id}'`,
      );
      expect(await dispatchIntent(world.deps, world.owner.ws, x.followUp.id)).toBe('cancelled');
    } finally {
      world.deps.sync = original;
    }
    expect(world.submissions(email)).toBe(1);
  }, 120_000);

  it('leaves an automatic reply automatic, and counts a later human answer in that thread', async () => {
    const auto = [{ name: 'Auto-Submitted', value: 'auto-replied' }];
    const quiet = await linked('cat@cat.test', auto);
    await world.sync(ONE);
    expect((await quiet.x.after()).status).toBe('scheduled');
    quiet.again();
    await world.sync(ONE);
    expect(await quiet.x.after()).toMatchObject({ status: 'cancelled', reason: 'replied' });

    const sends = await linked('dee@dee.test', auto);
    await world.sync(ONE);
    expect(await world.dispatchNow(sends.x.followUp.id)).toBe('accepted');
  }, 180_000);
});
