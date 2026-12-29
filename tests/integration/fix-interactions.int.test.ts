/**
 * How applying re-approved follow-ups meets the sender-domain gate, the restore hold, opt-outs and the
 * emergency stop. Real API, dispatch, sync, domain health job and recovery hold against the local provider
 * double and a scripted DNS resolver; synthetic .test addresses only.
 */
import pg from 'pg';
import { applyRecoveryHold } from '@coldoutbox/db';
import { fixtureResolver, type DomainResolver } from '@coldoutbox/providers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { createSenderDomainHandler } from '../../apps/worker/src/jobs/sender-domain-health.ts';
import { releaseRecovery } from '../../apps/worker/src/ops/admin.ts';
import { TestBrowser } from '../support/api-harness.ts';
import { silentLogger } from '../support/db-harness.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const SENDER = 'one@beta.test';
const OLD = 'Following up on my note.';
const cluster = inject('testCluster');
const world = new OutreachWorld(cluster, [SENDER]);

let dnsBroken = false;
const fixed = fixtureResolver();
const resolver: DomainResolver = {
  mode: 'fixture',
  mx: (domain) => fixed.mx(domain),
  address: (domain, family) => fixed.address(domain, family),
  txt: (name) => (dnsBroken && !name.startsWith('_dmarc.') ? Promise.resolve({ kind: 'not_found' }) : fixed.txt(name)),
};

beforeAll(async () => {
  await world.start('fix-interactions');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

async function launched(tag: string, names: string[]) {
  const people: { id: string; email: string }[] = [];
  for (const name of names) {
    const email = `${name}@${name}-${tag}.test`;
    people.push({ email, id: await world.addLead(email, { firstName: name }) });
  }
  const c = await world.campaign({ name: tag, leadIds: people.map((p) => p.id) });
  await world.run(c.base);
  return { ...c, people };
}

async function newText(base: string, body: string, delayDays = 1) {
  const d = await world.ok('GET', base);
  const settings = structuredClone(d.settings);
  Object.assign(settings.sequence.followUp1, { body, delayDays });
  await world.ok('PUT', base, { expectedRevision: d.revision, name: d.name, settings });
  await world.acknowledgeTemplates(base);
  const approval = await world.approvePlan(base);
  expect(approval.status, JSON.stringify(approval.body)).toBe(200);
}

/** The "Apply approvals" dialog, confirmed with what it shows. */
async function applyApprovals(base: string) {
  const shown = (await world.ok('GET', `${base}/sending`)).readiness;
  const d = await world.ok('GET', base);
  const body = { expectedRevision: d.revision, confirmPeople: shown.ready, confirmPlan: shown.planDigest };
  return { shown, send: () => world.call('POST', `${base}/launch`, body) };
}

async function row(intentId: string) {
  const [r] = await world.sql<{ status: string; reason: string | null; body: string }>(
    'select status, reason, body from coldoutbox.send_intents where id = $1',
    [intentId],
  );
  return r as { status: string; reason: string | null; body: string };
}

const texts = (email: string) =>
  world
    .sentTo(email)
    .map((m) => m.message.text ?? '')
    .join('\n');

describe('re-approved follow-up and a broken sending domain', () => {
  it('submits nothing while SPF and DKIM are gone, then only the newest text, once', async () => {
    const limits = await world.ok('GET', '/sending/limits');
    await world.ok('PUT', '/sending/limits', {
      expectedVersion: limits.version,
      mailboxes: [{ email: SENDER, limit: 100 }],
    });
    const checkDomains = async () => {
      await createSenderDomainHandler(
        world.h.db,
        resolver,
        silentLogger,
      )([{ id: 'test', data: { workspaceId: world.owner.ws }, signal: new AbortController().signal }] as never);
      await world.sql(`delete from pgboss.job where name = 'sender-domain-health'`);
    };
    await checkDomains();
    const c = await launched('domain', ['dee']);
    const [p] = c.people as [{ id: string; email: string }];
    // The API stays in simulated mode; the worker applies the live rules to the same local double.
    const live: DispatchDeps = { ...world.deps, settings: { ...world.deps.settings, outbound: 'live' } };
    const real = (on: boolean) => world.arrange(`update coldoutbox.mailboxes set simulated = ${String(!on)}`);
    await world.arrange(`update coldoutbox.send_intents set simulated = false where campaign_id = '${c.id}'`);
    await real(true);
    const dispatch = async (id: string) => {
      await world.arrange(
        `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
         update coldoutbox.send_intents set due_at = now() where id = '${id}' and status = 'scheduled';
         update coldoutbox.send_schedule set due_at = now() where intent_id = '${id}'`,
      );
      return dispatchIntent(live, world.owner.ws, id);
    };
    expect(await dispatch((await world.intent(c.id, p.id, 'initial')).id)).toBe('accepted');
    await world.sync(SENDER);
    const first = (await world.intent(c.id, p.id, 'follow_up_1')).id;
    await world.delayPassed(first);

    dnsBroken = true;
    await checkDomains();
    for (const body of ['Second version.', 'Third version.']) {
      await newText(c.base, body);
      await real(false);
      expect((await (await applyApprovals(c.base)).send()).body).toMatchObject({ refreshed: 1 });
      await real(true);
      expect(await dispatch(first)).toBe('rescheduled');
      expect(await row(first)).toMatchObject({ status: 'scheduled', reason: 'domain_unauthenticated' });
      expect(world.submissions(p.email)).toBe(1);
    }

    dnsBroken = false;
    await checkDomains();
    expect(await dispatch(first)).toBe('accepted');
    await world.sync(SENDER);
    await dispatch(first);
    expect(world.submissions(p.email)).toBe(2);
    expect(texts(p.email)).toContain('Third version.');
    expect(texts(p.email)).not.toContain('Second version.');
    expect(texts(p.email)).not.toContain(OLD);
    await real(false);
  });
});

describe('re-approved follow-up and an emergency stop', () => {
  it('does not deadlock with a stop pressed while an apply moves a scheduled message', async () => {
    const c = await launched('stop', ['sam']);
    const [p] = c.people as [{ id: string; email: string }];
    await world.sendInitial(c.id, p.id);
    // A longer delay, so applying moves the message and its schedule entry.
    await newText(c.base, 'Three days later.', 3);
    const apply = await applyApprovals(c.base);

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
    // The apply stops part-way through, at its activity entry.
    const table = await world.lockTable('activity_events');
    let applying: ReturnType<typeof apply.send>;
    let stopping: ReturnType<typeof world.call>;
    try {
      applying = apply.send();
      await lockWaits(1);
      stopping = world.call('POST', '/sending/stop', {});
      await lockWaits(2);
      // Past PostgreSQL's one-second deadlock check of the stop, so a cycle would end the apply, not the stop.
      await new Promise((resolve) => setTimeout(resolve, 1500));
    } finally {
      await table.release();
    }
    const [applied, stopped] = await Promise.all([applying, stopping]);
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    expect(applied.status, JSON.stringify(applied.body)).toBe(409);
    expect(applied.body.error.code).toBe('sending_stopped');
    expect((await row((await world.intent(c.id, p.id, 'follow_up_1')).id)).body).toContain(OLD);
    await world.ok('POST', '/sending/resume', { confirm: true });
  });
});

/** What `ops restore` does to the data, then `ops recovery:release`; the owner signs in again and resumes. */
async function restored() {
  const url = new URL(cluster.adminUrl);
  url.pathname = `/${world.database.name}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    await client.query('begin');
    await applyRecoveryHold(client, { backupId: 'fix-backup', snapshotAt: new Date().toISOString() });
    await client.query('commit');
  } finally {
    await client.end();
  }
  const ops = { DATABASE_MIGRATION_URL: url.toString() } as Parameters<typeof releaseRecovery>[0];
  expect(await releaseRecovery(ops, silentLogger)).toBe(true);
  const [u] = await world.sql<{ subject: string; email: string; display_name: string }>(
    'select subject, email, display_name from coldoutbox.users where id = $1',
    [world.owner.userId],
  );
  if (!u) throw new Error('owner not found');
  const browser = new TestBrowser(world.h.app);
  await browser.signIn(world.h.keys, { sub: u.subject, email: u.email, name: u.display_name, givenName: 'Owner' });
  world.owner = { ...world.owner, browser };
  await world.ok('POST', '/sending/resume', { confirm: true });
}

describe('re-approved follow-up, the restore hold and opt-outs', () => {
  it('never releases a restore hold by applying, and sends nothing to someone who unsubscribes later', async () => {
    const c = await launched('restore', ['ada', 'ben', 'cam']);
    // Accepted but not yet seen in Sent, so the follow-ups still wait when the backup is restored.
    for (const p of c.people)
      expect(await world.dispatchNow((await world.intent(c.id, p.id, 'initial')).id)).toBe('accepted');
    const [ada, ben, cam] = await Promise.all(
      c.people.map(async (p) => ({ ...p, first: (await world.intent(c.id, p.id, 'follow_up_1')).id })),
    );
    if (!ada || !ben || !cam) throw new Error('missing person');
    await restored();
    await world.sync(SENDER);
    await newText(c.base, 'Approved after the restore.');
    const held = await applyApprovals(c.base);
    expect(held.shown).toMatchObject({ messages: 0, refreshMessages: 0, replaceMessages: 0 });
    expect((await held.send()).status).toBe(409);
    for (const p of [ada, ben, cam]) {
      const r = await row(p.first);
      expect(r).toMatchObject({ status: 'held', reason: 'restored_from_backup' });
      expect(r.body).toContain(OLD);
    }

    const release = await world.call('POST', `${c.base}/sending/restore-release`, {
      intentIds: [ada.first, ben.first, cam.first],
      confirm: true,
    });
    expect(release.status, JSON.stringify(release.body)).toBe(200);
    const optOut = (email: string) => world.ok('POST', '/do-not-contact', { email, reason: 'recipient_request' });
    // Released, then unsubscribed.
    await optOut(ada.email);
    // Released with the superseded text: the worker holds it, and applying puts the approved text on it.
    for (const p of [ben, cam]) expect(await world.dispatchNow(p.first)).toBe('held');
    expect((await (await applyApprovals(c.base)).send()).body).toMatchObject({ refreshed: 2 });
    // Reapplied, then unsubscribed.
    await optOut(ben.email);
    for (const p of [ada, ben]) {
      await world.dispatchNow(p.first);
      expect((await row(p.first)).status).toBe('cancelled');
      expect(world.submissions(p.email)).toBe(1);
    }
    await world.delayPassed(cam.first);
    expect(await world.dispatchNow(cam.first)).toBe('accepted');
    expect(world.submissions(cam.email)).toBe(2);
    expect(texts(cam.email)).toContain('Approved after the restore.');
    expect(texts(cam.email)).not.toContain(OLD);
  });
});
