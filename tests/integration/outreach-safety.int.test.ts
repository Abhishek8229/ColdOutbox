/**
 * Outreach safety on real PostgreSQL with the mailbox provider double: a recipient's refusal, late events just
 * before submission, company holds, permission and approval. Synthetic .test addresses only.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { createSenderDomainHandler } from '../../apps/worker/src/jobs/sender-domain-health.ts';
import { allWorkspaceIds, purgeStaleImports, withDbContext } from '@coldoutbox/db';
import { createLogger } from '@coldoutbox/runtime';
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
  for (const id of ids) {
    await world.sendInitial(c.id, id);
    // Time has passed: the follow-up's delay is over, so only what a test arranges keeps it back.
    await world.delayPassed((await world.intent(c.id, id, 'follow_up_1')).id);
  }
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

describe('the emergency stop while a campaign is being launched', () => {
  it('stops at once, and the launch then launches nothing', async () => {
    const running = await contacted('Already running', ['sam@running-co.test']);
    const due = await world.intent(running.id, running.ids[0] as string, 'follow_up_1');

    const ids = [
      await world.addLead('new-one@launch-co.test', { firstName: 'One' }),
      await world.addLead('new-two@launch-co.test', { firstName: 'Two' }),
    ];
    const launching = await world.campaign({ name: 'Being launched', leadIds: ids });
    expect((await world.permit(launching.base)).status).toBe(200);
    await world.acknowledgeTemplates(launching.base);
    const approval = await world.approvePlan(launching.base);
    expect(approval.status, JSON.stringify(approval.body)).toBe(200);

    // The launch waits half-way through, after it has started writing.
    const lock = await world.lockTable('outreach_claims');
    const launch = world.launch(launching.base);
    let stopped;
    try {
      await lock.waiting();
      const started = Date.now();
      stopped = await world.ok('POST', '/sending/stop', { note: 'Wrong list' });
      expect(Date.now() - started).toBeLessThan(3000);
      // Another campaign's due follow-up does not leave while the launch is still in progress.
      expect(await world.dispatchNow(due.id)).not.toBe('accepted');
    } finally {
      await lock.release();
    }
    expect(stopped).toMatchObject({ stopped: true });
    const result = await launch;
    expect(result.status, JSON.stringify(result.body)).toBe(409);
    expect(result.body.error.code).toBe('sending_stopped');
    const [planned] = await world.sql<{ n: number }>(
      'select count(*)::int as n from coldoutbox.send_intents where campaign_id = $1',
      [launching.id],
    );
    expect(planned?.n).toBe(0);
    expect(world.submissions('sam@running-co.test')).toBe(1);
    await world.ok('POST', '/sending/resume', { confirm: true });
  });
});
describe('a company hold', () => {
  const first = 'ida@held-co.test';
  const colleague = 'joe@held-co.test';

  it('stops Compose, scheduled mail and inbox replies for people there, including people added later', async () => {
    await contacted('Held company', [first]);
    // A manual email to a colleague who is not a lead is queued before the hold.
    const queued = await world.compose(colleague);
    expect(queued.status).toBe(202);
    world.reply(first, 'Please talk to our team first.');
    await world.sync(ONE);
    await world.ok('POST', '/company/holds', { key: 'held-co.test', note: 'The company asked us to stop' });

    // The queued email is stopped by the worker.
    expect(await world.dispatchNow(String(queued.body.intentId))).toBe('held');
    expect(world.submissions(colleague)).toBe(0);
    // New mail to anyone there, listed or not, is refused.
    await world.addLead('new.person@held-co.test');
    for (const email of [first, colleague, 'new.person@held-co.test', 'unlisted@held-co.test'])
      expect((await world.compose(email)).status).toBe(409);
    const check = await world.ok('POST', '/do-not-contact/check', { email: 'unlisted@held-co.test' });
    expect(check.activeHolds).toBeGreaterThan(0);
    // The conversation cannot be answered either.
    const [conversation] = await world.sql<{ id: string }>(
      `select distinct conversation_id as id from coldoutbox.mail_messages where from_address = $1`,
      [first],
    );
    const outbound = await world.ok('GET', `/inbox/conversations/${String(conversation?.id)}/outbound`);
    expect(outbound.canReply).toBe(false);
    const reply = await world.call('POST', `/inbox/conversations/${String(conversation?.id)}/reply`, {
      body: 'Sorry to trouble you.',
      operationKey: randomUUID(),
      confirm: true,
    });
    expect(reply.status).toBe(409);
    // Another company is unaffected.
    expect((await world.compose('zed@free-co.test')).status).toBe(202);
  });
});

describe('bulk permission evidence', () => {
  const basis = { basis: 'assessed', reference: 'Synthetic list review' };
  const active = async (leadId: string) =>
    (
      await world.sql(
        `select 1 from coldoutbox.contact_permissions p join coldoutbox.leads l
           on l.workspace_id = p.workspace_id and l.email_hash = p.email_hash
         where l.id = $1 and p.withdrawn_at is null`,
        [leadId],
      )
    ).length;

  it('covers only the people reviewed, even when the audience changed to the same size', async () => {
    const [a, b, other] = [
      await world.addLead('a@aud-co.test'),
      await world.addLead('b@aud-co.test'),
      await world.addLead('c@aud-co.test'),
    ];
    const c = await world.campaign({ name: 'Audience', leadIds: [a, b] });
    const reviewed = (await world.ok('GET', `${c.base}/checks`)).permissionTargets;
    expect(reviewed.count).toBe(2);
    // The confirmation shows where they came from.
    expect(reviewed.sources).toEqual([
      expect.objectContaining({ name: expect.any(String), count: 2, oldestAddedOn: expect.any(String) }),
    ]);
    // One person is swapped for another after the review: the count stays 2.
    let d = await world.ok('GET', c.base);
    await world.ok('POST', `${c.base}/audience`, { expectedRevision: d.revision, removeLeadIds: [b] });
    d = await world.ok('GET', c.base);
    await world.ok('POST', `${c.base}/audience`, { expectedRevision: d.revision, addLeadIds: [other] });
    const stale = await world.call('POST', `${c.base}/permissions`, {
      allMissing: true,
      audienceDigest: reviewed.digest,
      ...basis,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('audience_changed');
    const without = await world.call('POST', `${c.base}/permissions`, { allMissing: true, ...basis });
    expect(without.status).toBe(409);
    expect((await active(a)) + (await active(b)) + (await active(other))).toBe(0);
    const fresh = await world.permit(c.base);
    expect(fresh.body).toMatchObject({ recorded: 2 });
  });

  it('never restores a withdrawn permission without a separate decision', async () => {
    const [kept, left] = [await world.addLead('kept@with-co.test'), await world.addLead('left@with-co.test')];
    const c = await world.campaign({ name: 'Withdrawn', leadIds: [kept, left] });
    expect((await world.permit(c.base)).status).toBe(200);
    await world.ok('POST', `${c.base}/drafts/${left}/permission/withdraw`, { note: 'They withdrew by phone' });
    const checks = await world.ok('GET', `${c.base}/checks`);
    expect(checks.permissionTargets).toMatchObject({ count: 0, withdrawn: 1 });
    const bulk = await world.permit(c.base);
    expect(bulk.body).toMatchObject({ recorded: 0, skippedWithdrawn: 1 });
    expect(await active(left)).toBe(0);
    const single = await world.call('POST', `${c.base}/permissions`, { leadIds: [left], ...basis });
    expect(single.status).toBe(409);
    expect(single.body.error.code).toBe('permission_withdrawn');
    const many = await world.call('POST', `${c.base}/permissions`, {
      allMissing: true,
      reinstateWithdrawn: true,
      audienceDigest: checks.permissionTargets.digest,
      ...basis,
    });
    expect(many.status).toBe(422);
    const agreed = await world.ok('POST', `${c.base}/permissions`, {
      leadIds: [left],
      reinstateWithdrawn: true,
      ...basis,
    });
    expect(agreed.recorded).toBe(1);
    expect(await active(left)).toBe(1);
  });
});

describe('a warning on a rejected draft', () => {
  it.each(['individual', 'batch'] as const)('must still be acknowledged before %s approval', async (mode) => {
    const lead = await world.addLead(`${mode}@warn-co.test`, { firstName: 'Wu' });
    const c = await world.campaign({ name: `Warn ${mode}`, leadIds: [lead], approvalMode: mode, followUps: 0 });
    type Step = { fingerprint: string; state: string; findings: { code: string }[] };
    const draft = async () =>
      ((await world.ok('GET', `${c.base}/drafts/${lead}`)) as { steps: Step[] }).steps[0] as Step;
    let step = await draft();
    await world.ok('POST', `${c.base}/drafts/${lead}/initial/edit`, {
      fingerprint: step.fingerprint,
      subject: 'HELLO FROM SAM',
      body: 'Hi,\n\nA short note.',
    });
    step = await draft();
    const approve = () =>
      mode === 'individual'
        ? world.call('POST', `${c.base}/drafts/${lead}/initial/decision`, {
            decision: 'approved',
            fingerprint: step.fingerprint,
          })
        : world.call('POST', `${c.base}/batch-approvals`, {
            items: [{ leadId: lead, step: 'initial', fingerprint: step.fingerprint }],
          });
    expect((await approve()).status).toBe(409);
    await world.ok('POST', `${c.base}/drafts/${lead}/initial/decision`, {
      decision: 'rejected',
      fingerprint: step.fingerprint,
      note: 'Not yet',
    });
    const second = await approve();
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect((await draft()).state).toBe('rejected');
    // Once reviewed, the rejection can be reversed deliberately.
    for (const { code } of (await draft()).findings)
      await world.ok('POST', `${c.base}/acknowledgments`, {
        step: 'initial',
        leadId: lead,
        fingerprint: step.fingerprint,
        code,
      });
    expect((await approve()).status).toBe(200);
  });
});

describe('a message that changes after the campaign plan is approved', () => {
  const states = async (base: string, ids: string[]) =>
    Promise.all(
      ids.map(async (id) => {
        const d = (await world.ok('GET', `${base}/drafts/${id}`)) as { steps: { state: string }[] };
        return d.steps[0]?.state;
      }),
    );

  async function approved(name: string, body: string, prepare?: (base: string) => Promise<void>) {
    const ids = [
      await world.addLead(`x@${name}-co.test`, { firstName: 'Xa', company: 'Xco' }),
      await world.addLead(`y@${name}-co.test`, { firstName: 'Ya', company: 'Yco' }),
    ];
    const c = await world.campaign({
      name,
      leadIds: ids,
      mailboxes: [ONE, 'two@alpha.test'],
      followUps: 0,
      body,
    });
    await prepare?.(c.base);
    expect((await world.permit(c.base)).status).toBe(200);
    await world.acknowledgeTemplates(c.base);
    const approval = await world.approvePlan(c.base);
    expect(approval.status, JSON.stringify(approval.body)).toBe(200);
    return { ...c, ids };
  }

  it('returns only the changed person to review and does not send the unreviewed text', async () => {
    const c = await approved('field', 'Hi {{first_name}}, a note about {{company}}.');
    const lead = await world.ok('GET', `/leads/${c.ids[0]}`);
    await world.ok('PATCH', `/leads/${c.ids[0]}`, { version: lead.version, fields: { company: 'Renamed Co' } });
    expect(await states(c.base, c.ids)).toEqual(['awaiting', 'approved']);
    const plan = await world.ok('GET', `${c.base}/plan`);
    expect(plan.summary.changedSinceApproval).toBe(1);
    expect(plan.approvable).toBe(true);
    // Launch takes only the approved person.
    expect((await world.launch(c.base)).status).toBe(200);
    const bodies = await world.sql<{ body: string }>(
      'select body from coldoutbox.send_intents where campaign_id = $1',
      [c.id],
    );
    expect(bodies.map((b) => b.body).join(' ')).not.toContain('Renamed Co');
    expect(bodies).toHaveLength(1);
    // Reviewing the changed message one by one approves it.
    const d = await world.ok('GET', `${c.base}/drafts/${c.ids[0]}`);
    expect(d.steps[0].canApprove).toBe(true);
    await world.ok('POST', `${c.base}/drafts/${c.ids[0]}/initial/decision`, {
      decision: 'approved',
      fingerprint: d.steps[0].fingerprint,
    });
    expect(await states(c.base, c.ids)).toEqual(['approved', 'approved']);
  });

  it('keeps unaffected drafts approved when one mailbox link changes', async () => {
    const link = (mailbox: string, code: string) =>
      world.ok('PUT', `/website/mailboxes/${world.mailbox(mailbox)}/link`, {
        url: `https://portfolio.example/?ref=${code}`,
      });
    await link(ONE, 'a1');
    await link('two@alpha.test', 'a2');
    const c = await approved('links', 'Hi {{first_name}}, my work: {{portfolio_link}}', async (base) => {
      const d = await world.ok('GET', base);
      await world.ok('PUT', base, {
        expectedRevision: d.revision,
        name: d.name,
        settings: { ...d.settings, attribution: { enabled: true } },
      });
    });
    await link(ONE, 'z9');
    expect((await states(c.base, c.ids)).sort()).toEqual(['approved', 'awaiting']);
    expect((await world.launch(c.base)).status).toBe(200);
    const bodies = await world.sql<{ body: string }>(
      'select body from coldoutbox.send_intents where campaign_id = $1',
      [c.id],
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.body).toContain('ref=a2');
  });
});

describe('a do-not-contact entry and work already queued', () => {
  it('stops scheduled and waiting steps and manual mail at once, for every way of adding it', async () => {
    const emails = ['q1@queued-co.test', 'q2@queued-co.test', 'q3@queued-co.test', 'q4@queued-co.test'];
    const ids: string[] = [];
    for (const email of emails) ids.push(await world.addLead(email, { firstName: 'Quin' }));
    const c = await world.campaign({ name: 'Queued', leadIds: ids });
    await world.run(c.base);
    const manual = await world.compose('q5@queued-co.test');
    expect(manual.status, JSON.stringify(manual.body)).toBe(202);
    const statuses = (email: string) =>
      world.sql<{ kind: string; step: string | null; status: string }>(
        `select kind, step, status from coldoutbox.send_intents where lower(recipient_email) = $1 order by kind, step`,
        [email],
      );
    for (const email of emails) expect((await statuses(email)).map((r) => r.status)).not.toContain('cancelled');

    await world.ok('POST', `/leads/${ids[0] ?? ''}/do-not-contact`, {});
    await world.ok('POST', '/do-not-contact', { email: emails[1], reason: 'manual' });
    await world.ok('POST', '/do-not-contact', { email: emails[2], reason: 'recipient_request' });
    const selection = { kind: 'ids', ids: [ids[3]] };
    const action = { type: 'do_not_contact' };
    const preview = await world.ok('POST', '/leads/bulk/preview', { selection, action });
    await world.ok('POST', '/leads/bulk', {
      selection,
      action,
      expectedMatched: preview.matched,
      selectionKey: preview.selectionKey,
    });
    await world.ok('POST', '/do-not-contact', { email: 'q5@queued-co.test', reason: 'manual' });

    for (const email of emails)
      expect((await statuses(email)).map((r) => r.status)).toEqual(['cancelled', 'cancelled']);
    expect((await statuses('q5@queued-co.test')).map((r) => r.status)).toEqual(['held']);
    expect(
      await world.sql(
        `select count(*)::int as n from coldoutbox.send_schedule s join coldoutbox.send_intents i on i.id = s.intent_id
          where lower(i.recipient_email) like '%@queued-co.test'`,
      ),
    ).toEqual([{ n: 0 }]);
  });
});

describe('real sending without a chosen daily limit', () => {
  it('holds a live message until a limit is chosen for the mailbox or its domain', async () => {
    const lead = await world.addLead('live@limits-co.test', { firstName: 'Lee' });
    const c = await world.campaign({
      name: 'Live limits',
      leadIds: [lead],
      mailboxes: ['one@beta.test'],
      followUps: 0,
    });
    await world.run(c.base);
    const initial = await world.intent(c.id, lead, 'initial');
    // Live rules on the worker, with the same local provider double: nothing real is ever reachable.
    const deps = { ...world.deps, settings: { ...world.deps.settings, outbound: 'live' as const } };
    await world.arrange(
      `update coldoutbox.mailboxes set simulated = false where id = '${world.mailbox('one@beta.test')}';
       update coldoutbox.send_intents set simulated = false, due_at = now() where id = '${initial.id}';
       update coldoutbox.send_schedule set due_at = now() where intent_id = '${initial.id}'`,
    );
    expect(await dispatchIntent(deps, world.owner.ws, initial.id)).toBe('held');
    expect(await world.intent(c.id, lead, 'initial')).toMatchObject({ reason: 'limits_not_set' });
    expect(world.submissions('live@limits-co.test')).toBe(0);

    const limits = await world.ok('GET', '/sending/limits');
    await world.ok('PUT', '/sending/limits', {
      expectedVersion: limits.version,
      mailboxes: [{ email: 'one@beta.test', limit: 20 }],
    });
    await world.arrange(
      `update coldoutbox.send_intents set status = 'scheduled', reason = null, due_at = now() where id = '${initial.id}'`,
    );
    expect(await dispatchIntent(deps, world.owner.ws, initial.id)).toBe('accepted');
    await world.arrange(
      `update coldoutbox.mailboxes set simulated = true where id = '${world.mailbox('one@beta.test')}'`,
    );
  });
});

describe('deliverability readiness', () => {
  it('shows the send permission a connected mailbox really has', async () => {
    const view = await world.ok('GET', '/deliverability');
    const box = (view.mailboxes as { email: string; readiness: { items: { key: string; status: string }[] } }[]).find(
      (m) => m.email === 'one@alpha.test',
    );
    expect(box?.readiness.items.find((i) => i.key === 'send_permission')?.status).toBe('ok');
  });

  it('names sending domains that were never checked where the launch is confirmed', async () => {
    const lead = await world.addLead('dns@notes-co.test', { firstName: 'Dee' });
    const c = await world.campaign({ name: 'DNS notes', leadIds: [lead] });
    expect((await world.permit(c.base)).status).toBe(200);
    await world.acknowledgeTemplates(c.base);
    expect((await world.approvePlan(c.base)).status).toBe(200);
    const view = await world.ok('GET', `${c.base}/sending`);
    expect((view.readiness.notes as string[]).join(' ')).toContain(
      'alpha.test: SPF, DKIM and DMARC have not been checked yet',
    );
  });
});

describe('a temporary provider send limit', () => {
  it('tries the same message again later, without cancelling follow-ups or blaming permission', async () => {
    const lead = await world.addLead('limited@rate-co.test', { firstName: 'Ray' });
    const c = await world.campaign({ name: 'Rate limit', leadIds: [lead], mailboxes: ['two@alpha.test'] });
    await world.run(c.base);
    const initial = await world.intent(c.id, lead, 'initial');
    const userLimit = {
      error: { code: 403, errors: [{ reason: 'userRateLimitExceeded', message: 'Simulated' }] },
    };
    world.sim.fail('google', /messages\/send/, 429, 1, 1);
    expect(await world.dispatchNow(initial.id)).toBe('not_submitted');
    world.sim.fail('google', /messages\/send/, 403, 1, undefined, userLimit);
    expect(await world.dispatchNow(initial.id)).toBe('not_submitted');
    expect(await world.intent(c.id, lead, 'initial')).toMatchObject({ status: 'scheduled' });
    expect((await world.intent(c.id, lead, 'follow_up_1')).status).not.toBe('cancelled');
    expect(
      await world.sql(
        `select count(*)::int as n from coldoutbox.protection_holds where reason = 'provider_restriction'`,
      ),
    ).toEqual([{ n: 0 }]);
    expect(await world.dispatchNow(initial.id)).toBe('accepted');
    expect(world.submissions('limited@rate-co.test')).toBe(1);
  });
});

describe('list freshness', () => {
  it('warns about old addresses, keeping never-checked apart from checked long ago', async () => {
    const ids = [
      await world.addLead('old-unchecked@fresh-co.test', { firstName: 'Ola' }),
      await world.addLead('old-checked@fresh-co.test', { firstName: 'Ole' }),
      await world.addLead('new@fresh-co.test', { firstName: 'Nia' }),
    ];
    await world.arrange(
      `update coldoutbox.lead_source_rows set added_at = now() - interval '200 days' where lead_id in ('${ids[0] ?? ''}', '${ids[1] ?? ''}');
       update coldoutbox.lead_source_rows set supplier_checked_on = current_date - 180 where lead_id = '${ids[1] ?? ''}'`,
    );
    const c = await world.campaign({ name: 'Freshness', leadIds: ids });
    const checks = await world.ok('GET', `${c.base}/checks`);
    const count = (code: string) =>
      (checks.warnings as { code: string; count: number }[]).find((w) => w.code === code)?.count ?? 0;
    expect([count('address_age_unknown'), count('address_check_old')]).toEqual([1, 1]);
  });
});

describe('large selections', () => {
  it('accepts as many IDs as each request allows, without a 413', async () => {
    const lead = await world.addLead('limits@size-co.test', { firstName: 'Ida' });
    const c = await world.campaign({ name: 'Sizes', leadIds: [lead] });
    const d = await world.ok('GET', c.base);
    const many = (n: number) => Array.from({ length: n }, () => randomUUID());
    const review = await world.call('POST', `${c.base}/audience/review`, { leadIds: many(5000) });
    expect(review.status, JSON.stringify(review.body).slice(0, 200)).toBe(200);
    const update = await world.call('POST', `${c.base}/audience`, {
      expectedRevision: d.revision,
      removeLeadIds: many(1000),
    });
    expect(update.status, JSON.stringify(update.body).slice(0, 200)).toBe(200);
  });
});

describe('results for someone written to twice', () => {
  it('counts one person, ties the reply to the later send and never counts a bounce as a request', async () => {
    const lead = await world.addLead('twice@results-co.test', { firstName: 'Tess' });
    const first = await world.campaign({ name: 'First round', leadIds: [lead], followUps: 0 });
    await world.run(first.base);
    await world.sendInitial(first.id, lead);
    // Writing again is a deliberate choice after review; here the earlier conversation is unlinked to allow it.
    await world.sql(`delete from coldoutbox.conversation_leads where lead_id = $1`, [lead]);
    await world.sql(`update coldoutbox.campaign_enrollments set removed_at = now() where campaign_id = $1`, [first.id]);
    const second = await world.campaign({
      name: 'Second round',
      leadIds: [lead],
      followUps: 0,
      mailboxes: ['one@beta.test'],
    });
    await world.run(second.base);
    await world.sendInitial(second.id, lead, 'one@beta.test');
    world.reply('twice@results-co.test', 'Sounds good, tell me more.');
    await world.sync('one@beta.test');
    const all = await world.ok('GET', '/results');
    const a = await world.ok('GET', `/results?campaignId=${first.id}`);
    const b = await world.ok('GET', `/results?campaignId=${second.id}`);
    expect([a.people.replied, b.people.replied]).toEqual([0, 1]);
    expect(all.people.contacted - all.people.uniqueContacted).toBeGreaterThanOrEqual(1);
    await world.sql(
      `insert into coldoutbox.suppressions (workspace_id, email_hash, reason)
       select $1, email_hash, 'delivery_failure' from coldoutbox.leads where id = $2`,
      [world.owner.ws, lead],
    );
    expect((await world.ok('GET', `/results?campaignId=${second.id}`)).people.optedOut).toBe(0);
    // The trend is one request whose daily totals match the mailbox activity.
    const trend = (await world.ok('GET', '/results/trend')).days as Record<string, number>[];
    const activity = (await world.ok('GET', '/results/mailboxes')).mailboxes as Record<string, number>[];
    const sum = (rows: Record<string, number>[], field: string) => rows.reduce((n, r) => n + (r[field] ?? 0), 0);
    for (const field of ['accepted', 'refused', 'humanReplies', 'automaticReplies'])
      expect([field, sum(trend, field)]).toEqual([field, sum(activity, field)]);
    expect(sum(trend, 'accepted')).toBeGreaterThan(0);
  });
});

describe('contact history totals', () => {
  it('counts every email and the next planned one, past fifty rows', async () => {
    const lead = await world.addLead('many@history-co.test', { firstName: 'Max' });
    const c = await world.campaign({ name: 'History', leadIds: [lead], followUps: 0 });
    await world.run(c.base);
    await world.sendInitial(c.id, lead);
    await world.arrange(
      `insert into coldoutbox.send_intents
         (workspace_id, kind, mailbox_id, sender_email, sender_domain, recipient_email, email_hash, subject, body,
          status, submitted_at, sent_at, due_at, simulated, operation_key)
       select workspace_id, 'manual', mailbox_id, sender_email, sender_domain, recipient_email, email_hash, 'Older', 'x',
              case when g <= 60 then 'sent' else 'scheduled' end,
              case when g <= 60 then now() - g * interval '1 day' end,
              case when g <= 60 then now() - g * interval '1 day' end,
              case when g > 60 then now() + g * interval '1 day' end, simulated, 'history-' || g
         from coldoutbox.send_intents, generate_series(1, 62) g where lower(recipient_email) = 'many@history-co.test'`,
    );
    const check = await world.ok('POST', '/compose/recipient', { recipient: 'many@history-co.test' });
    expect(check.contactCount).toBe(61);
    expect(check.planned[0].at).not.toBeNull();
    expect(Date.parse(check.planned[0].at as string)).toBeLessThan(Date.now() + 62 * 86_400_000);
  });
});

describe('import retention', () => {
  it('removes an unfinished upload after a day without waiting for another upload', async () => {
    const [row] = await world.sql<{ id: string }>(
      `insert into coldoutbox.imports (workspace_id, file_name, file_kind, file_bytes, file_sha256, headers, row_count,
         status, mapping, created_by, updated_at)
       values ($1, 'old.csv', 'csv', 10, repeat('a', 64), '["email"]', 1, 'uploaded', '[]', $2,
         now() - interval '2 days')
       returning id`,
      [world.owner.ws, world.owner.userId],
    );
    await world.sql(
      `insert into coldoutbox.import_rows (workspace_id, import_id, row_number, line, values) values ($1, $2, 1, 2, '["a@b.test"]')`,
      [world.owner.ws, row?.id],
    );
    const workspaces = await withDbContext(world.h.db, { scheduler: 'on' }, (tx) => allWorkspaceIds(tx));
    expect(workspaces).toContain(world.owner.ws);
    await withDbContext(world.h.db, { workspaceId: world.owner.ws }, (tx) => purgeStaleImports(tx, world.owner.ws));
    expect(
      await world.sql(
        `select status, (select count(*)::int from coldoutbox.import_rows where import_id = $1) as rows
           from coldoutbox.imports where id = $1`,
        [row?.id],
      ),
    ).toEqual([{ status: 'cancelled', rows: 0 }]);
  });
});

describe('approvals for an older campaign', () => {
  it('opens one outside the twenty most recent', async () => {
    const oldest = await world.ok('POST', '/campaigns', { name: 'Oldest approvals', approvalMode: 'individual' });
    for (let i = 0; i < 20; i += 1)
      await world.ok('POST', '/campaigns', { name: `Later ${String(i)}`, approvalMode: 'individual' });
    const ids = async (path: string) => ((await world.ok('GET', path)).campaigns as { id: string }[]).map((c) => c.id);
    expect(await ids('/approvals')).not.toContain(oldest.id);
    expect(await ids(`/approvals?campaign=${String(oldest.id)}`)).toContain(oldest.id);
  });
});

describe('one draft of a campaign', () => {
  it('still warns about a possible duplicate elsewhere in the audience', async () => {
    const pat = await world.addLead('pat@twin-co.test', {
      firstName: 'Pat',
      fullName: 'Pat Twin',
      company: 'Twin Co',
      companyDomain: 'twin-co.test',
    });
    const again = await world.addLead('p.twin@twin-co.test', {
      firstName: 'Pat',
      fullName: 'Pat Twin',
      company: 'Twin Co',
      companyDomain: 'twin-co.test',
    });
    const solo = await world.addLead('lee@twin-co.test', {
      firstName: 'Lee',
      fullName: 'Lee Solo',
      company: 'Twin Co',
      companyDomain: 'twin-co.test',
    });
    const c = await world.campaign({ name: 'Twins', leadIds: [pat, again, solo] });
    const reasons = async (id: string) => JSON.stringify((await world.ok('GET', `${c.base}/drafts/${id}`)).reasons);
    expect(await reasons(pat)).toContain('possible_duplicate');
    expect(await reasons(again)).toContain('possible_duplicate');
    expect(await reasons(solo)).not.toContain('possible_duplicate');
  });
});

describe('sending domains beyond one check', () => {
  it('reaches every domain over successive checks, oldest result first', async () => {
    await world.sql(
      `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated)
       select $1, 'google', 'a@d' || n || '.rotate.test', 'a@d' || n || '.rotate.test', 'd' || n || '.rotate.test', $2, true
         from generate_series(100, 159) n`,
      [world.owner.ws, world.owner.userId],
    );
    const lookups: string[] = [];
    const missing = { kind: 'failed' as const, code: 'UNKNOWN' };
    const resolver = {
      mode: 'fixture' as const,
      mx: (domain: string) => {
        lookups.push(domain);
        return Promise.resolve(missing);
      },
      address: () => Promise.resolve(missing),
      txt: () => Promise.resolve(missing),
    };
    const run = createSenderDomainHandler(
      world.h.db,
      resolver,
      createLogger({ service: 'test', level: 'error', version: 'x' }),
    );
    const job = [{ id: 'rotation', data: { workspaceId: world.owner.ws }, signal: new AbortController().signal }];
    await run(job as unknown as Parameters<typeof run>[0]);
    expect(lookups).toHaveLength(50);
    await run(job as unknown as Parameters<typeof run>[0]);
    const unchecked = await world.sql(
      `select distinct m.domain from coldoutbox.mailboxes m
         left join coldoutbox.sender_domains d on d.workspace_id = m.workspace_id and d.domain = m.domain
        where m.workspace_id = $1 and m.status <> 'disconnected' and d.health_checked_at is null`,
      [world.owner.ws],
    );
    expect(unchecked).toEqual([]);
  });
});
