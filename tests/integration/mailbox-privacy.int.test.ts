/**
 * Mailbox access is per person. Someone who may not read a mailbox learns nothing about the manual email,
 * replies or interest recorded there, on any screen that draws from them. Synthetic .test data only.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-unsafe-argument */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { OutreachWorld, type Member } from '../support/outreach-world.ts';

const cluster = inject('testCluster');
const ALPHA = 'one@alpha.test';
const BETA = 'one@beta.test';
const PERSON = 'pat@person.test';

const world = new OutreachWorld(cluster, [ALPHA, BETA], { WEBSITE_ANALYTICS: 'simulated' });
let operator: Member;
let viewer: Member;
let reviewer: Member;
let leadId = '';
let composeId = '';

beforeAll(async () => {
  await world.start('privacy');
  operator = await world.invite('operator', 'privacy-operator');
  viewer = await world.invite('viewer', 'privacy-viewer');
  reviewer = await world.invite('reviewer', 'privacy-reviewer');
  // The operator may read beta only.
  await world.ok('PUT', `/mailboxes/${world.mailbox(BETA)}/access`, { userId: operator.userId });

  leadId = await world.addLead(PERSON, { first_name: 'Pat' });
  const sent = await world.compose(PERSON, ALPHA);
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  composeId = sent.body.composeId;
  expect(await world.dispatchNow(sent.body.intentId)).toBe('accepted');
  await world.sync(ALPHA);
  world.reply(PERSON, 'Thanks, tell me more.');
  await world.sync(ALPHA);
  const inbox = await world.ok('GET', '/inbox/conversations');
  const conversation = (inbox.conversations as { id: string }[])[0];
  if (!conversation) throw new Error('no conversation');
  await world.ok('POST', `/inbox/conversations/${conversation.id}/interested`, { confirm: true });
}, 120_000);

afterAll(async () => {
  await world.stop();
});

describe('manual email in a mailbox the person cannot read', () => {
  it('shows only a generic warning in the recipient check and preview', async () => {
    const mine = await world.ok('POST', '/compose/recipient', { recipient: PERSON });
    expect(mine.contactCount).toBe(1);
    expect(mine.replied).not.toBeNull();
    expect(mine.otherContact).toBe(false);

    const theirs = await world.ok('POST', '/compose/recipient', { recipient: PERSON }, operator);
    expect(theirs).toMatchObject({
      otherContact: true,
      contactCount: 0,
      lastContact: null,
      replied: null,
      recent: [],
      planned: [],
    });
    expect(JSON.stringify(theirs)).not.toContain(ALPHA);

    const content = {
      mailboxId: world.mailbox(BETA),
      recipient: PERSON,
      subject: 'Hello again',
      body: 'A short personal note.',
      signature: 'Sam',
    };
    const draft = await world.ok('POST', '/compose/drafts', { content }, operator);
    const preview = await world.ok(
      'POST',
      '/compose/preview',
      { composeId: draft.id, content, schedule: null },
      operator,
    );
    expect(JSON.stringify(preview)).toContain('a mailbox you cannot read');
    expect(JSON.stringify(preview)).not.toContain(ALPHA);
  });

  it('is not listed or readable through Compose', async () => {
    for (const which of ['open', 'recent']) {
      const list = await world.ok('GET', `/compose/emails?which=${which}`, undefined, operator);
      expect(JSON.stringify(list)).not.toContain(PERSON);
    }
    expect((await world.call('GET', `/compose/emails/${composeId}`, undefined, operator)).status).toBe(404);
    expect((await world.call('GET', `/compose/drafts/${composeId}`, undefined, operator)).status).toBe(404);
    const overview = await world.ok('GET', '/compose', undefined, operator);
    expect(JSON.stringify(overview)).not.toContain(PERSON);
  });

  it('is left out of Sending Activity records', async () => {
    const own = await world.ok('GET', '/sending/activity/records');
    expect(JSON.stringify(own)).toContain(PERSON);
    for (const who of [operator, reviewer]) {
      const records = await world.ok('GET', '/sending/activity/records', undefined, who);
      expect(JSON.stringify(records)).not.toContain(PERSON);
      expect(JSON.stringify(records)).not.toContain(ALPHA);
    }
  });

  it('is left out of the contact timeline, handoffs included', async () => {
    const own = await world.ok('GET', `/leads/${leadId}/timeline`);
    const kinds = (body: { events: { kind: string }[] }) => body.events.map((e) => e.kind);
    expect(kinds(own)).toContain('handoff');
    const theirs = await world.ok('GET', `/leads/${leadId}/timeline`, undefined, operator);
    expect(kinds(theirs)).not.toContain('handoff');
  });

  it('keeps an owner without access to a teammate’s mailbox out of that teammate’s email', async () => {
    const teammate = await world.compose('quinn@person.test', BETA, operator);
    expect(teammate.status, JSON.stringify(teammate.body)).toBe(202);
    const id = teammate.body.composeId as string;
    expect((await world.call('GET', `/compose/emails/${id}`)).status).toBe(200);
    await world.arrange(
      `delete from coldoutbox.mailbox_access
        where mailbox_id = '${world.mailbox(BETA)}' and user_id = '${world.owner.userId}'`,
    );
    expect((await world.call('GET', `/compose/emails/${id}`)).status).toBe(404);
    expect((await world.call('GET', `/compose/drafts/${id}`)).status).toBe(404);
    expect(
      (await world.call('POST', `/compose/emails/${id}/cancel`, { expectedRevision: 2, confirm: true })).status,
    ).toBe(404);
    expect(JSON.stringify(await world.ok('GET', '/compose/emails?which=open'))).not.toContain('quinn@person.test');
    // The teammate still manages their own email.
    expect((await world.call('GET', `/compose/emails/${id}`, undefined, operator)).status).toBe(200);
  });
});

describe('unrelated mail involving a saved lead', () => {
  it('stays out until there was outreach, and a copied lead never counts', async () => {
    await world.addLead('friend@family.test', { first_name: 'Frida' });
    world.sim.deliver(ALPHA, {
      from: { address: 'friend@family.test' },
      to: [{ address: ALPHA }],
      subject: 'Weekend plans',
      text: 'Are you free on Saturday?',
    });
    world.sim.deliver(ALPHA, {
      from: { address: 'someone@elsewhere.test' },
      to: [{ address: ALPHA }],
      cc: [{ address: PERSON }],
      subject: 'Unrelated thread',
      text: 'Copying Pat.',
    });
    await world.sync(ALPHA);
    const stored = JSON.stringify(await world.ok('GET', '/inbox/conversations'));
    expect(stored).not.toContain('Weekend plans');
    expect(stored).not.toContain('Unrelated thread');
    expect(
      await world.sql(`select count(*)::int as n from coldoutbox.mail_messages
        where subject in ('Weekend plans', 'Unrelated thread')`),
    ).toEqual([{ n: 0 }]);
  });
});

describe('manual analytics refresh', () => {
  it('needs permission to run checks, before any provider call', async () => {
    await world.ok('PUT', '/website/analytics', { hostname: 'portfolio.example', events: [] });
    const before = await world.sql(`select last_attempt_at from coldoutbox.analytics_connections`);
    const refused = await world.call('POST', '/website/analytics/refresh', undefined, viewer);
    expect(refused.status).toBe(403);
    expect(await world.sql(`select last_attempt_at from coldoutbox.analytics_connections`)).toEqual(before);
    expect((await world.ok('GET', '/website', undefined, viewer)).can.refresh).toBe(false);
    expect((await world.ok('GET', '/website')).can.refresh).toBe(true);
  });
});

describe('access to a mailbox whose connector has left', () => {
  it('lets an owner give access only once the person who connected it is gone', async () => {
    type Box = { id: string; canManageAccess: boolean; canGrantAccess: boolean };
    const boxes = async () =>
      ((await world.ok('GET', '/mailboxes')).domains as { mailboxes: Box[] }[]).flatMap((d) => d.mailboxes);
    const beta = async () => (await boxes()).find((m) => m.id === world.mailbox(BETA));
    // Connected by a current member who is not the person asking: the owner may remove access, not give it.
    await world.sql(`update coldoutbox.mailboxes set connected_by = $1 where id = $2`, [
      operator.userId,
      world.mailbox(BETA),
    ]);
    expect(await beta()).toMatchObject({ canManageAccess: true, canGrantAccess: false });
    await world.sql(`delete from coldoutbox.memberships where workspace_id = $1 and user_id = $2`, [
      world.owner.ws,
      operator.userId,
    ]);
    expect(await beta()).toMatchObject({ canManageAccess: true, canGrantAccess: true });
    const granted = await world.call('PUT', `/mailboxes/${world.mailbox(BETA)}/access`, {
      userId: world.owner.userId,
    });
    expect(granted.status).toBe(204);
  });
});

describe('website attribution by role', () => {
  it('lets only people who manage deliverability change sites, codes and mailbox links', async () => {
    const before = await world.ok('GET', '/website');
    for (const who of [viewer, reviewer]) {
      const site = { enabled: true, site: 'portfolio.example', plainText: 'as_written' };
      expect((await world.call('PUT', '/website/attribution', site, who)).status).toBe(403);
      const link = `/website/mailboxes/${world.mailbox(ALPHA)}/link`;
      expect((await world.call('PUT', link, { url: 'https://portfolio.example/?ref=x1' }, who)).status).toBe(403);
      expect((await world.call('DELETE', link, undefined, who)).status).toBe(403);
      expect((await world.call('PUT', `/website/codes/${world.mailbox(ALPHA)}`, { code: 'x2' }, who)).status).toBe(403);
    }
    expect((await world.ok('GET', '/website')).attribution).toEqual(before.attribution);
  });
});
