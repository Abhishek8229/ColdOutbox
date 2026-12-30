/**
 * A follow-up that falls due during a confirmed absence (the reply stated a return date) waits for that date and
 * then goes through every dispatch check again, without anyone applying approvals a second time. Undated or mixed
 * holds still wait for a person. Real API, dispatch and mailbox sync on a disposable database with the mail
 * simulator; synthetic .test addresses only.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const ONE = 'one@alpha.test';
const world = new OutreachWorld(inject('testCluster'), [ONE]);

beforeAll(async () => {
  await world.start('absence-recovery');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const isoIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** A launched, approved sequence whose initial email went out and whose follow-up delay has passed. */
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
  return { email, leadId, c, followUp, sent, now: () => world.intent(c.id, leadId, 'follow_up_1') };
}
type Contacted = Awaited<ReturnType<typeof contacted>>;

/** The person's own automatic reply; not synced yet. */
function deliverAbsence(x: Contacted, text: string) {
  world.sim.deliver(ONE, {
    from: { address: x.email },
    to: [x.sent.from],
    subject: 'Automatic reply: your note',
    text,
    headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }],
    inReplyTo: x.sent.messageIdHeader,
    references: [x.sent.messageIdHeader],
    date: new Date(),
  });
}

async function away(x: Contacted, text: string) {
  deliverAbsence(x, text);
  await world.sync(ONE);
}
const until = (date: string) => `I am out of the office until ${date}.`;

/** Arrange time only: the stated return date of this person's absence has passed. */
const returned = (x: Contacted) =>
  world.arrange(
    `update coldoutbox.protection_holds h set until_on = current_date - 1 from coldoutbox.leads l
      where l.workspace_id = h.workspace_id and l.email_hash = h.target_key and l.email_key = '${x.email}'
        and h.reason = 'out_of_office' and h.released_at is null and h.until_on is not null`,
  );

/** The follow-up's state, and whether it is planned no earlier than the day after `date`. */
async function plan(x: Contacted, date: string) {
  const [row] = await world.sql<{ status: string; reason: string | null; after: boolean; armed: boolean }>(
    `select i.status, i.reason, i.due_at >= ($2::date + 1)::timestamptz as after,
            exists (select 1 from coldoutbox.send_schedule s where s.intent_id = i.id and s.due_at = i.due_at) as armed
       from coldoutbox.send_intents i where i.id = $1`,
    [x.followUp.id, date],
  );
  return row;
}
const waiting = { status: 'scheduled', reason: 'waiting_for_return', after: true, armed: true };

async function userHolds(x: Contacted) {
  const overview = await world.ok('GET', '/protection');
  return (overview.holds as { id: string; releasedAt: string | null; lead: { email: string } | null }[]).filter(
    (h) => h.lead?.email === x.email && !h.releasedAt,
  );
}

describe('a confirmed absence with a return date', () => {
  it('keeps the approved follow-up waiting and sends it once after the date, with no new approval', async () => {
    const x = await contacted('jane@dated.test');
    const back = isoIn(7);
    await away(x, until(back));
    await world.dispatchNow(x.followUp.id);
    expect(world.submissions(x.email)).toBe(1);
    await returned(x);
    expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
    await world.sync(ONE);
    expect(await world.dispatchNow(x.followUp.id)).not.toBe('accepted');
    expect(world.submissions(x.email)).toBe(2);
    expect((await x.now()).status).toBe('sent');
  }, 120_000);

  it('plans it after the return date and stays unchanged when looked at again', async () => {
    const x = await contacted('jane@repeat.test');
    const back = isoIn(7);
    await away(x, until(back));
    for (let pass = 0; pass < 3; pass += 1) {
      expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
      expect(await plan(x, back)).toEqual(waiting);
    }
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);

  it('moves with an extended absence', async () => {
    const x = await contacted('jane@extended.test');
    await away(x, until(isoIn(5)));
    expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    const later = isoIn(20);
    await away(x, until(later));
    expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    expect(await plan(x, later)).toEqual(waiting);
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);

  it('waits too when the absence arrives while the follow-up is being prepared', async () => {
    const x = await contacted('jane@late.test');
    const back = isoIn(7);
    const providers = world.deps.providers;
    const outcome = await (async () => {
      await world.sync(ONE);
      await world.arrange(
        `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
         update coldoutbox.send_intents set due_at = now() where id = '${x.followUp.id}'`,
      );
      return dispatchIntent(
        {
          ...world.deps,
          providers: {
            ...providers,
            openSender: (...args: Parameters<typeof providers.openSender>) => {
              const sender = providers.openSender(...args);
              const prepare = sender.prepare.bind(sender);
              sender.prepare = async () => {
                await prepare();
                await away(x, until(back));
              };
              return sender;
            },
          },
        },
        world.owner.ws,
        x.followUp.id,
      );
    })();
    expect(outcome).toBe('rescheduled');
    expect(world.submissions(x.email)).toBe(1);
    // The next decision plans it for after the return date.
    expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    expect(await plan(x, back)).toEqual(waiting);
    await returned(x);
    expect(await world.dispatchNow(x.followUp.id)).toBe('accepted');
  }, 120_000);

  it('goes at the next pass when a person releases the absence early', async () => {
    const x = await contacted('jane@early.test');
    await away(x, until(isoIn(30)));
    expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    const [hold] = await userHolds(x);
    await world.ok('POST', `/holds/${hold?.id ?? ''}/release`, { note: 'Confirmed they are back.' });
    const [row] = await world.sql<{ due: boolean }>(
      `select i.due_at <= now() and s.due_at <= now() as due from coldoutbox.send_intents i
         join coldoutbox.send_schedule s on s.intent_id = i.id where i.id = $1`,
      [x.followUp.id],
    );
    expect(row?.due).toBe(true);
    expect(await dispatchIntent(world.deps, world.owner.ws, x.followUp.id)).toBe('accepted');
  }, 120_000);
});

describe('every check still applies at the return date', () => {
  it('never sends after a reply during the absence', async () => {
    const x = await contacted('jane@replied.test');
    await away(x, until(isoIn(7)));
    expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    world.reply(x.email, 'Thanks, please do not follow up on this one, we are set.');
    await world.sync(ONE);
    await returned(x);
    expect(await world.dispatchNow(x.followUp.id)).not.toBe('accepted');
    expect((await x.now()).status).toBe('cancelled');
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);

  it('never sends after an opt-out during the absence', async () => {
    const x = await contacted('jane@optout.test');
    await away(x, until(isoIn(7)));
    expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    await world.ok('POST', '/do-not-contact', { email: x.email, reason: 'recipient_request' });
    await returned(x);
    expect(await world.dispatchNow(x.followUp.id)).not.toBe('accepted');
    expect((await x.now()).status).toBe('cancelled');
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);

  it('holds a follow-up whose text changed and was not approved again', async () => {
    const x = await contacted('jane@draft.test');
    await away(x, until(isoIn(7)));
    expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    const d = await world.ok('GET', x.c.base);
    const s = structuredClone(d.settings);
    s.sequence.followUp1.body = 'A text nobody approved.';
    await world.ok('PUT', x.c.base, { expectedRevision: d.revision, name: d.name, settings: s });
    await returned(x);
    expect(await world.dispatchNow(x.followUp.id)).toBe('held');
    expect(await x.now()).toMatchObject({ status: 'held', reason: 'approval_changed' });
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);

  it('holds a follow-up whose recipient details changed', async () => {
    const x = await contacted('jane@renamed.test');
    await away(x, until(isoIn(7)));
    expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    const lead = await world.ok('GET', `/leads/${x.leadId}`);
    await world.ok('PATCH', `/leads/${x.leadId}`, { version: lead.version, fields: { firstName: 'Janet' } });
    await returned(x);
    expect(await world.dispatchNow(x.followUp.id)).toBe('held');
    expect(await x.now()).toMatchObject({ status: 'held', reason: 'approval_changed' });
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);

  it('keeps the follow-up delay when the person is back before it has passed', async () => {
    const x = await contacted('jane@delay.test');
    await away(x, until(isoIn(7)));
    await returned(x);
    await world.arrange(
      `update coldoutbox.send_intents set sent_at = now() where campaign_id = '${x.c.id}' and step = 'initial'`,
    );
    expect(await world.dispatchNow(x.followUp.id)).toBe('rescheduled');
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);
});

describe('anything but a confirmed absence waits for a person', () => {
  it('holds an absence without a clear date', async () => {
    const x = await contacted('jane@undated.test');
    await away(x, 'I am out of the office and will reply when I can.');
    expect(await world.dispatchNow(x.followUp.id)).toBe('held');
    expect(await x.now()).toMatchObject({ status: 'held', reason: 'recipient_hold' });
    expect(await world.dispatchNow(x.followUp.id)).not.toBe('accepted');
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);

  it('holds a dated absence that a person also put on hold', async () => {
    const x = await contacted('jane@mixed.test');
    await away(x, until(isoIn(7)));
    await world.ok('POST', `/leads/${x.leadId}/holds`, { note: 'Waiting for a colleague.' });
    expect(await world.dispatchNow(x.followUp.id)).toBe('held');
    await returned(x);
    expect(await world.dispatchNow(x.followUp.id)).not.toBe('accepted');
    expect(world.submissions(x.email)).toBe(1);
  }, 120_000);
});
