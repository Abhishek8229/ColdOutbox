/**
 * Outreach safety on real PostgreSQL with the mailbox provider double: a recipient's refusal, late events just
 * before submission, company holds, permission and approval. Synthetic .test addresses only.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'));
const ONE = 'one@alpha.test';

beforeAll(async () => {
  await world.start('safety');
}, 180_000);

afterAll(async () => {
  await world.stop();
});

/** Launch a two-step campaign for these people from the first mailbox and send their first email. */
async function contacted(name: string, emails: string[]) {
  const ids = [];
  for (const email of emails) ids.push(await world.addLead(email, { firstName: 'Ann', company: `Co ${email}` }));
  const c = await world.campaign({ name, leadIds: ids });
  await world.run(c.base);
  for (const id of ids) await world.sendInitial(c.id, id);
  return { ...c, ids };
}

describe('a recipient who asks to stop', () => {
  it('is on the do-not-contact list for good after replying "stop", and nothing more is sent', async () => {
    const stopper = 'ann@stop-co.test';
    const c = await contacted('Stop reply', [stopper]);
    world.reply(stopper, 'stop');
    await world.sync(ONE);

    expect(await world.suppressionReason(stopper)).toBe('recipient_request');
    const followUp = await world.intent(c.id, c.ids[0] as string, 'follow_up_1');
    expect(followUp.status).toBe('cancelled');

    // Compose from another mailbox, a later campaign, deleting and adding the person again: all refused.
    const manual = await world.compose(stopper);
    expect(manual.status).toBe(409);
    const later = await world.campaign({ name: 'Later campaign', leadIds: c.ids });
    const checks = await world.ok('GET', `${later.base}/checks`);
    expect(checks.eligibility.blocked).toBe(1);
    const selection = { kind: 'ids', ids: c.ids };
    const preview = await world.ok('POST', '/leads/bulk/preview', { selection, action: { type: 'delete' } });
    await world.ok('POST', '/leads/bulk', {
      selection,
      action: { type: 'delete' },
      expectedMatched: preview.matched,
      selectionKey: preview.selectionKey,
    });
    expect(await world.suppressionReason(stopper)).toBe('recipient_request');
    expect((await world.compose(stopper)).status).toBe(409);
    expect(world.submissions(stopper)).toBe(1);
  });

  it('counts for someone written to from Compose who is not a lead, and replaces a removable entry', async () => {
    const person = 'pat@compose-co.test';
    const sent = await world.compose(person, ONE);
    expect(sent.status).toBe(202);
    expect(await world.dispatchNow(String(sent.body.intentId))).toBe('accepted');
    await world.sync(ONE);
    // Someone had already added the address by hand: the person's own request must outlive that entry.
    await world.ok('POST', '/do-not-contact', { email: person, reason: 'manual', note: 'Added by hand' });
    world.reply(person, 'Please unsubscribe me.');
    await world.sync(ONE);
    expect(await world.suppressionReason(person)).toBe('recipient_request');
    expect((await world.compose(person)).status).toBe(409);
  });

  it('holds another address that answered, without blocking it for good', async () => {
    const written = 'lee@alias-co.test';
    const answersFrom = 'lee.personal@alias-home.test';
    await contacted('Alias', [written]);
    world.reply(written, 'Stop.', { as: answersFrom });
    await world.sync(ONE);
    expect(await world.suppressionReason(answersFrom)).toBe('recipient_request');
    const check = await world.ok('POST', '/do-not-contact/check', { email: written });
    expect(check).toMatchObject({ blocked: false, activeHolds: 1 });
    expect((await world.compose(written)).status).toBe(409);
  });

  it('leaves an ordinary reply able to hear from them again', async () => {
    const person = 'kim@ordinary-co.test';
    await contacted('Ordinary', [person]);
    world.reply(person, 'Thanks, noted.');
    await world.sync(ONE);
    const check = await world.ok('POST', '/do-not-contact/check', { email: person });
    expect(check).toMatchObject({ blocked: false, activeHolds: 0 });
  });
});

/** Run `event` while the provider session is being prepared: after the first checks, before submission. */
async function dispatchWithLateEvent(intentId: string, event: () => Promise<void>): Promise<string> {
  await world.arrange(
    `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
     update coldoutbox.send_intents set due_at = now() where id = '${intentId}';
     update coldoutbox.send_schedule set due_at = now() where intent_id = '${intentId}'`,
  );
  const providers = world.deps.providers;
  const late = {
    ...providers,
    openSender: (...args: Parameters<typeof providers.openSender>) => {
      const sender = providers.openSender(...args);
      return Object.assign(Object.create(sender) as typeof sender, {
        prepare: async () => {
          await sender.prepare();
          await event();
        },
      });
    },
  };
  return dispatchIntent({ ...world.deps, providers: late }, world.owner.ws, intentId);
}

describe('an event that arrives while a follow-up is being prepared', () => {
  async function dueFollowUp(email: string) {
    const c = await contacted(`Late ${email}`, [email]);
    const followUp = await world.intent(c.id, c.ids[0] as string, 'follow_up_1');
    return { c, followUp, after: () => world.intent(c.id, c.ids[0] as string, 'follow_up_1') };
  }
  const unsubscribeByLink = async (email: string) => {
    const header = world.sentTo(email)[0]?.message.headers?.find((h) => h.name.toLowerCase() === 'list-unsubscribe');
    const path = new URL((header?.value ?? '').replace(/[<>]/g, '')).pathname;
    const res = await world.h.app.inject({
      method: 'POST',
      url: path,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'List-Unsubscribe=One-Click',
    });
    expect(res.statusCode).toBe(200);
  };

  it.each([
    ['an ordinary reply', 'reply@late-co.test', 'Thanks, we will look.', 'replied'],
    ['a request to stop', 'stop@late-co.test', 'stop', 'do_not_contact'],
  ])('submits nothing after %s', async (_label, email, text, reason) => {
    const { followUp, after } = await dueFollowUp(email);
    await dispatchWithLateEvent(followUp.id, async () => {
      world.reply(email, text);
      await world.sync(ONE);
    });
    expect(world.submissions(email)).toBe(1);
    expect(await after()).toMatchObject({ status: 'cancelled', reason });
  });

  it('submits nothing after a one-click opt-out', async () => {
    const email = 'click@late-co.test';
    const { followUp, after } = await dueFollowUp(email);
    await dispatchWithLateEvent(followUp.id, () => unsubscribeByLink(email));
    expect(world.submissions(email)).toBe(1);
    expect(await after()).toMatchObject({ status: 'cancelled', reason: 'do_not_contact' });
  });

  it('submits nothing when a hold is placed on the person', async () => {
    const email = 'hold@late-co.test';
    const { c, followUp, after } = await dueFollowUp(email);
    await dispatchWithLateEvent(followUp.id, async () => {
      await world.ok('POST', `/leads/${String(c.ids[0])}/holds`, { note: 'Asked by phone to wait' });
    });
    expect(world.submissions(email)).toBe(1);
    expect((await after()).status).toBe('held');
  });

  it('submits nothing when the campaign is paused, and keeps the message scheduled', async () => {
    const email = 'pause@late-co.test';
    const { c, followUp, after } = await dueFollowUp(email);
    await dispatchWithLateEvent(followUp.id, async () => {
      await world.ok('POST', `${c.base}/sending/pause`, {});
    });
    expect(world.submissions(email)).toBe(1);
    expect((await after()).status).toBe('scheduled');
  });

  it('still submits when nothing changed', async () => {
    const email = 'quiet@late-co.test';
    const { followUp } = await dueFollowUp(email);
    expect(await dispatchWithLateEvent(followUp.id, async () => {})).toBe('accepted');
    expect(world.submissions(email)).toBe(2);
  });
});
