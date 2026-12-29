/**
 * A follow-up edited and approved again can be applied at once, while the old version is still on the schedule
 * (M02): the text is replaced in place, the planned time and the delay after the previous email stand, nothing
 * is sent by applying, and the superseded text is never submitted, also when a worker is busy with the message.
 * Real API, dispatch and sync against the local provider double; synthetic .test addresses only.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */
import { claimDueIntentToken, withDbContext } from '@coldoutbox/db';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const OLD = 'Following up on my note.';

const newWorld = () => new OutreachWorld(inject('testCluster'), ['one@alpha.test']);
let world = newWorld();
beforeAll(async () => {
  await world.start('fix-reapply');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const view = async (base: string) => world.ok('GET', `${base}/sending`);

/** Confirm what `shown` displayed, as the dialog does. */
const apply = async (base: string, shown: any, extra?: Record<string, unknown>) => {
  const d = await world.ok('GET', base);
  return world.call('POST', `${base}/launch`, {
    expectedRevision: d.revision,
    confirmPeople: shown.readiness.ready,
    ...(extra ?? { confirmPlan: shown.readiness.planDigest }),
  });
};

async function editAndReapprove(base: string, edit: (sequence: any) => void) {
  const d = await world.ok('GET', base);
  const s = structuredClone(d.settings);
  edit(s.sequence);
  await world.ok('PUT', base, { expectedRevision: d.revision, name: d.name, settings: s });
  await world.acknowledgeTemplates(base);
  const approval = await world.approvePlan(base);
  expect(approval.status, JSON.stringify(approval.body)).toBe(200);
}
const newText = (base: string, body: string) =>
  editAndReapprove(base, (seq) => {
    seq.followUp1.body = body;
  });

/** Everyone launched has the initial email; their Follow-up 1 is on the schedule. */
async function allSent(tag: string, names: string[] = ['ada'], followUps: 1 | 2 = 1) {
  const people: { id: string; email: string }[] = [];
  for (const name of names) {
    const email = `${name}@${name}-${tag}.test`;
    people.push({ email, id: await world.addLead(email, { firstName: name }) });
  }
  const c = await world.campaign({ name: `Reapply ${tag}`, leadIds: people.map((p) => p.id), followUps });
  if (followUps === 2) {
    const d = await world.ok('GET', c.base);
    const s = structuredClone(d.settings);
    s.sequence.followUp2 = { subject: '', body: 'A last short note.', delayDays: 2 };
    await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: s });
  }
  await world.run(c.base);
  for (const p of people) await world.sendInitial(c.id, p.id);
  return { ...c, people };
}

interface Row {
  id: string;
  status: string;
  reason: string | null;
  body: string;
  due: string | null;
  hours: number | null;
}
/** The one row of a person's step, with its delay in hours after the initial email. */
async function row(campaignId: string, leadId: string, step = 'follow_up_1'): Promise<Row> {
  const rows = await world.sql<Row & Record<string, unknown>>(
    `select f.id, f.status, f.reason, f.body, f.due_at::text as due,
            (extract(epoch from f.due_at - i.sent_at) / 3600)::float8 as hours
       from coldoutbox.send_intents f join coldoutbox.send_intents i
         on i.campaign_id = f.campaign_id and i.lead_id = f.lead_id and i.step = 'initial'
      where f.campaign_id = $1 and f.lead_id = $2 and f.step = $3`,
    [campaignId, leadId, step],
  );
  expect(rows, `exactly one ${step}`).toHaveLength(1);
  return rows[0] as Row;
}

/** Arrange time only: everything recorded moves `hours` into the past, so that much time has passed. */
const elapse = (hours: number) =>
  world.arrange(
    ['due_at', 'sent_at', 'submitted_at', 'accepted_at', 'reserved_at']
      .map(
        (col) =>
          `update coldoutbox.send_intents set ${col} = ${col} - interval '${String(hours)} hours' where ${col} is not null;`,
      )
      .join('\n') + `update coldoutbox.send_schedule set due_at = due_at - interval '${String(hours)} hours';`,
  );

/** Due this moment, as the dispatcher finds it (not so late that a sending pattern re-plans it). */
const dueNow = (intentId: string) =>
  world.arrange(`update coldoutbox.send_intents set due_at = now() where id = '${intentId}';
     update coldoutbox.send_schedule set due_at = now() where intent_id = '${intentId}'`);

const claim = (intentId: string) =>
  withDbContext(world.deps.db, { workspaceId: world.owner.ws }, (tx) =>
    claimDueIntentToken(tx, world.owner.ws, intentId, 120),
  );

const texts = (email: string) => world.sentTo(email).map((m) => m.message.text ?? '');
/** The initial email and then exactly one follow-up, with the new text; the old text never went. */
function sentOnce(email: string, body: string) {
  expect(world.submissions(email)).toBe(2);
  expect(texts(email)[1]).toContain(body);
  expect(texts(email).join('\n')).not.toContain(OLD);
}
/** Dispatch the follow-up at its time and confirm it from the Sent folder. */
async function sendFollowUp(intentId: string) {
  expect(await world.dispatchNow(intentId)).toBe('accepted');
  await world.sync(world.senders[0] as string);
}

describe('applying a re-approved follow-up', () => {
  it('works at once when everyone has the first email, keeps the planned time and sends nothing', async () => {
    const c = await allSent('early', ['ada', 'sol']);
    const before = await Promise.all(c.people.map((p) => row(c.id, p.id)));
    await newText(c.base, 'A new follow-up text.');

    const shown = await view(c.base);
    expect(shown.readiness).toMatchObject({
      ready: 0,
      messages: 2,
      refreshMessages: 2,
      replaceMessages: 2,
      refreshPeople: 2,
      blockers: [],
    });
    expect(shown.can.launch).toBe(true);
    // The exact set must be confirmed.
    for (const extra of [{}, { confirmPlan: 'not-what-was-shown' }]) {
      const refused = await apply(c.base, shown, extra);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('launch_changed');
    }
    const applied = await apply(c.base, shown);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body).toMatchObject({ added: 0, refreshed: 2 });
    for (const [i, p] of c.people.entries()) {
      const after = await row(c.id, p.id);
      expect(after).toMatchObject({ status: 'scheduled', due: before[i]?.due });
      expect(after.body).toContain('A new follow-up text.');
      expect(world.submissions(p.email)).toBe(1);
      // Not due: the worker cannot take it.
      expect(await claim(after.id)).toBeNull();
    }
    expect((await view(c.base)).readiness).toMatchObject({ messages: 0, refreshMessages: 0 });
    await elapse(30);
    for (const p of c.people) {
      await sendFollowUp((await row(c.id, p.id)).id);
      sentOnce(p.email, 'A new follow-up text.');
    }
  });

  it('works after the planned time passed, both before and after the worker held the old version', async () => {
    const c = await allSent('late', ['ivy', 'kim']);
    const [ivy, kim] = c.people as [{ id: string; email: string }, { id: string; email: string }];
    await newText(c.base, 'Text approved late.');
    await elapse(30);
    const planned = await row(c.id, ivy.id);
    // The worker met the old version of one of them and held it; the other it has not looked at yet.
    expect(await world.dispatchNow((await row(c.id, kim.id)).id)).toBe('held');

    const shown = await view(c.base);
    expect(shown.readiness).toMatchObject({ messages: 2, refreshMessages: 2, replaceMessages: 1 });
    const applied = await apply(c.base, shown);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.refreshed).toBe(2);
    expect(await row(c.id, ivy.id)).toMatchObject({ status: 'scheduled', due: planned.due });
    for (const p of c.people) {
      expect(world.submissions(p.email), 'applying sends nothing').toBe(1);
      const after = await row(c.id, p.id);
      expect(after.status).toBe('scheduled');
      expect(after.hours).toBeGreaterThanOrEqual(24);
      await sendFollowUp(after.id);
      sentOnce(p.email, 'Text approved late.');
    }
  });

  it('moves a follow-up later, never earlier, when the approved delay changed', async () => {
    const c = await allSent('delay');
    const [p] = c.people as [{ id: string; email: string }];
    await editAndReapprove(c.base, (seq) => {
      seq.followUp1.body = 'Three days later.';
      seq.followUp1.delayDays = 3;
    });
    const applied = await apply(c.base, await view(c.base));
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const longer = await row(c.id, p.id);
    expect(longer.status).toBe('scheduled');
    expect(longer.hours).toBeGreaterThanOrEqual(72);

    await editAndReapprove(c.base, (seq) => {
      seq.followUp1.body = 'Planned time stands.';
      seq.followUp1.delayDays = 1;
    });
    expect((await apply(c.base, await view(c.base))).status).toBe(200);
    expect((await row(c.id, p.id)).due).toBe(longer.due);
    expect(world.submissions(p.email)).toBe(1);
  });

  it('refuses a stale confirmation, applies the latest text once and never duplicates a follow-up', async () => {
    const c = await allSent('repeat', ['eli'], 2);
    const [p] = c.people as [{ id: string; email: string }];
    await newText(c.base, 'Second version.');
    const stale = await view(c.base);
    expect(stale.readiness).toMatchObject({ messages: 1, replaceMessages: 1 });
    await newText(c.base, 'Third version.');
    // Approving the same plan again is refused or changes nothing: the set to confirm stays the same.
    const once = (await view(c.base)).readiness.planDigest;
    await world.approvePlan(c.base);
    expect((await view(c.base)).readiness.planDigest).toBe(once);
    const refused = await apply(c.base, stale);
    expect(refused.status).toBe(409);
    expect((await row(c.id, p.id)).body).toContain(OLD);

    const shown = await view(c.base);
    expect((await apply(c.base, shown)).status).toBe(200);
    expect((await apply(c.base, shown)).status).toBe(409);
    expect((await row(c.id, p.id)).body).toContain('Third version.');
    // Follow-up 2, not edited, still waits for Follow-up 1.
    expect(await row(c.id, p.id, 'follow_up_2')).toMatchObject({ status: 'waiting', due: null });

    await editAndReapprove(c.base, (seq) => {
      seq.followUp2.body = 'A new last note.';
    });
    const second = await view(c.base);
    expect(second.readiness).toMatchObject({ messages: 1, replaceMessages: 1 });
    expect((await apply(c.base, second)).status).toBe(200);
    const waiting = await row(c.id, p.id, 'follow_up_2');
    expect(waiting).toMatchObject({ status: 'waiting', due: null });
    expect(waiting.body).toContain('A new last note.');
    await elapse(30);
    await sendFollowUp((await row(c.id, p.id)).id);
    sentOnce(p.email, 'Third version.');
  });

  it('leaves a person on hold and an opted-out person alone', async () => {
    const c = await allSent('guard', ['noa', 'ben']);
    const [noa, ben] = c.people as [{ id: string; email: string }, { id: string; email: string }];
    await newText(c.base, 'Guarded text.');
    await world.ok('POST', `/leads/${noa.id}/holds`, { note: 'Waiting for a colleague.' });
    await world.ok('POST', '/do-not-contact', { email: ben.email, reason: 'recipient_request' });
    const shown = await view(c.base);
    expect(shown.readiness).toMatchObject({ messages: 0, refreshMessages: 0, replaceMessages: 0 });
    expect((await apply(c.base, shown)).status).toBe(409);
    expect((await row(c.id, noa.id)).body).toContain(OLD);
    expect((await row(c.id, ben.id)).status).toBe('cancelled');
  });
});

describe('applying while a worker is busy with the message', () => {
  // A fresh server: launching and applying are rate limited per minute.
  beforeAll(async () => {
    await world.stop();
    world = newWorld();
    await world.start('fix-reapply-busy');
  }, 180_000);

  it('a claim taken before applying sends only the new text', async () => {
    const c = await allSent('claimed');
    const [p] = c.people as [{ id: string; email: string }];
    await newText(c.base, 'Replaced under the claim.');
    await elapse(30);
    const { id } = await row(c.id, p.id);
    await dueNow(id);
    const token = await claim(id);
    expect(token).not.toBeNull();
    expect((await apply(c.base, await view(c.base))).status).toBe(200);
    expect(await dispatchIntent(world.deps, world.owner.ws, id, token as string)).toBe('accepted');
    await world.sync(world.senders[0] as string);
    sentOnce(p.email, 'Replaced under the claim.');
  });

  it('a claim is void when applying moved the message later', async () => {
    const c = await allSent('moved');
    const [p] = c.people as [{ id: string; email: string }];
    await editAndReapprove(c.base, (seq) => {
      seq.followUp1.body = 'Now after three days.';
      seq.followUp1.delayDays = 3;
    });
    await elapse(30);
    const { id } = await row(c.id, p.id);
    await dueNow(id);
    const token = await claim(id);
    expect((await apply(c.base, await view(c.base))).status).toBe(200);
    expect(await dispatchIntent(world.deps, world.owner.ws, id, token as string)).toBe('skipped');
    expect((await row(c.id, p.id)).hours).toBeGreaterThanOrEqual(72);
    expect(world.submissions(p.email)).toBe(1);
  });

  it('a worker preparing the old text submits nothing once the new text is approved', async () => {
    const c = await allSent('preparing', ['uma', 'vic']);
    const [p, other] = c.people as [{ id: string; email: string }, { id: string; email: string }];
    const { id } = await row(c.id, p.id);

    let reached: () => void = () => undefined;
    let release: () => void = () => undefined;
    const atPrepare = new Promise<void>((resolve) => (reached = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const providers = world.deps.providers;
    const deps: DispatchDeps = {
      ...world.deps,
      providers: {
        ...providers,
        openSender: (...args: Parameters<typeof providers.openSender>) => {
          const sender = providers.openSender(...args);
          return {
            ...sender,
            prepare: async () => {
              reached();
              await gate;
              await sender.prepare();
            },
          };
        },
      },
    };
    await elapse(30);
    await dueNow(id);
    const running = dispatchIntent(deps, world.owner.ws, id);
    await atPrepare;
    expect((await row(c.id, p.id)).status).toBe('submitting');
    await newText(c.base, 'Approved while preparing.');
    // The message is with the worker: it is not part of the set, and applying leaves it alone.
    const busy = await view(c.base);
    expect(busy.readiness).toMatchObject({ messages: 1, replaceMessages: 1 });
    expect((await apply(c.base, busy)).body).toMatchObject({ refreshed: 1 });
    expect(await row(c.id, p.id)).toMatchObject({ status: 'submitting' });
    expect((await row(c.id, other.id)).body).toContain('Approved while preparing.');
    release();
    expect(await running).toBe('held');
    expect(world.submissions(p.email)).toBe(1);

    expect((await apply(c.base, await view(c.base))).status).toBe(200);
    await sendFollowUp(id);
    sentOnce(p.email, 'Approved while preparing.');
  });

  it('waits for a dispatch decision in progress instead of deadlocking with it', async () => {
    const c = await allSent('deciding');
    const [p] = c.people as [{ id: string; email: string }];
    await newText(c.base, 'Approved during the decision.');
    await elapse(30);
    const { id } = await row(c.id, p.id);
    await dueNow(id);
    const token = await claim(id);
    const shown = await view(c.base);

    // The decision stops part-way: it holds the message and has not yet read the campaign.
    const table = await world.lockTable('send_schedule');
    const lockWaits = async (n: number) => {
      for (let i = 0; i < 400; i += 1) {
        const [r] = await world.sql<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if ((r?.n ?? 0) >= n) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('nothing waited for the lock');
    };
    let running: ReturnType<typeof dispatchIntent>;
    let applying: ReturnType<typeof apply>;
    try {
      running = dispatchIntent(world.deps, world.owner.ws, id, token as string);
      await lockWaits(1);
      applying = apply(c.base, shown);
      await lockWaits(2);
    } finally {
      await table.release();
    }
    // The old version is held by the decision; applying then puts the approved one back.
    expect(await running).toBe('held');
    const applied = await applying;
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.refreshed).toBe(1);
    expect(world.submissions(p.email)).toBe(1);
    await sendFollowUp(id);
    sentOnce(p.email, 'Approved during the decision.');
  });
});

describe('the delay after the previous email, to the second', () => {
  // A fresh server: launching and applying are rate limited per minute.
  beforeAll(async () => {
    await world.stop();
    world = newWorld();
    await world.start('fix-reapply-delay');
  }, 180_000);

  const DAY = 86_400_000;

  /** How long after the initial email the follow-up is due, in milliseconds. */
  const delayMs = async (campaignId: string, leadId: string) =>
    Math.round(((await row(campaignId, leadId)).hours ?? 0) * 3_600_000);

  it('is kept in full when scheduled, and by both ways of applying a new approval', async () => {
    const people: { id: string; email: string }[] = [];
    for (const name of ['amy', 'bo', 'cy']) {
      const email = `${name}@${name}-exact.test`;
      people.push({ email, id: await world.addLead(email, { firstName: name }) });
    }
    const c = await world.campaign({ name: 'Exact delay', leadIds: people.map((p) => p.id) });
    // No sending pattern: a follow-up is due exactly when its delay ends, not at a free place after that.
    const d = await world.ok('GET', c.base);
    const settings = structuredClone(d.settings);
    delete settings.pacing;
    // A zone where it is about noon now, so a day later is never in the closed last minute of the window.
    const offset = 12 - new Date().getUTCHours();
    settings.schedule.timeZone = offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${String(Math.abs(offset))}`;
    await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings });
    await world.run(c.base);
    // The latest second of this minute: counting the delay from whole minutes would lose all of it.
    const sentAt = Math.floor(Date.now() / 60_000) * 60_000 + 59_000;
    for (const p of people) {
      const initial = await world.intent(c.id, p.id, 'initial');
      expect(await world.dispatchNow(initial.id)).toBe('accepted');
      // The provider's time of the sent email, which the delay is counted from.
      const [sent] = world.sentTo(p.email);
      if (!sent) throw new Error('nothing sent');
      sent.message.date = new Date(sentAt);
    }
    await world.sync(world.senders[0] as string);
    for (const p of people) expect(await delayMs(c.id, p.id), 'as scheduled').toBe(DAY);

    const [amy, bo, cy] = people as [(typeof people)[0], (typeof people)[0], (typeof people)[0]];
    await newText(c.base, 'Exactly a day later.');
    // Bo's old version is met early by the worker and held. Cy's time is a millisecond short of the delay, as
    // times counted from whole minutes were.
    expect(await world.dispatchNow((await row(c.id, bo.id)).id)).toBe('held');
    const early = (await row(c.id, cy.id)).id;
    await world.arrange(
      `update coldoutbox.send_intents set due_at = due_at - interval '1 millisecond' where id = '${early}';
       update coldoutbox.send_schedule set due_at = due_at - interval '1 millisecond' where intent_id = '${early}'`,
    );
    expect(await delayMs(c.id, cy.id)).toBe(DAY - 1);

    const shown = await view(c.base);
    expect(shown.readiness).toMatchObject({ messages: 3, replaceMessages: 2 });
    expect((await apply(c.base, shown)).status).toBe(200);
    for (const p of [amy, bo, cy]) {
      expect(await row(c.id, p.id)).toMatchObject({ status: 'scheduled' });
      expect(await delayMs(c.id, p.id)).toBe(DAY);
      expect(world.submissions(p.email), 'applying sends nothing').toBe(1);
      expect(await claim((await row(c.id, p.id)).id), 'not due yet').toBeNull();
    }
  });
});
