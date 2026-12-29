/**
 * Domain authentication for scheduled outreach: the launch gate (real sending from a domain with neither SPF nor
 * DKIM) is applied again when a scheduled message is about to go, on evidence that is refreshed when it is old.
 * Real API, dispatch, sync and domain health job against the local provider double and a scripted DNS
 * resolver; synthetic .test addresses only, nothing real is reachable.
 */
import { randomUUID } from 'node:crypto';
import { fixtureResolver, type DomainResolver } from '@coldoutbox/providers';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { createSenderDomainHandler } from '../../apps/worker/src/jobs/sender-domain-health.ts';
import { silentLogger } from '../support/db-harness.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const SENDER = 'one@beta.test';
const world = new OutreachWorld(inject('testCluster'), [SENDER]);

/** What DNS answers for the sending domain right now. */
let dns: 'ok' | 'broken' | 'timeout' | 'unfollowable' = 'ok';
const fixed = fixtureResolver();
const resolver: DomainResolver = {
  mode: 'fixture',
  mx: (domain) => fixed.mx(domain),
  address: (domain, family) => fixed.address(domain, family),
  txt: (name) => {
    if (dns === 'timeout') return Promise.resolve({ kind: 'failed', code: 'ETIMEOUT' });
    if (dns === 'broken' && !name.startsWith('_dmarc.')) return Promise.resolve({ kind: 'not_found' });
    // SPF is now published, but one of its includes never answers; there is still no DKIM key.
    if (dns === 'unfollowable') {
      if (name === 'beta.test') return Promise.resolve({ kind: 'found', records: ['v=spf1 include:slow.test ~all'] });
      if (name === 'slow.test') return Promise.resolve({ kind: 'failed', code: 'ETIMEOUT' });
      if (name.includes('._domainkey.')) return Promise.resolve({ kind: 'not_found' });
    }
    return fixed.txt(name);
  },
};

/** The worker's live rules, with the same local provider double. */
let live: DispatchDeps;

beforeAll(async () => {
  await world.start('fix-auth');
  live = { ...world.deps, settings: { ...world.deps.settings, outbound: 'live' }, domainChecks: true };
  const limits = await world.ok('GET', '/sending/limits');
  await world.ok('PUT', '/sending/limits', {
    expectedVersion: limits.version,
    mailboxes: [{ email: SENDER, limit: 100 }],
  });
}, 180_000);

afterAll(async () => {
  await world.stop();
});

/** Run the queued-or-requested domain health check, as the worker does. */
async function checkDomains(): Promise<void> {
  await createSenderDomainHandler(
    world.h.db,
    resolver,
    silentLogger,
  )([{ id: 'test', data: { workspaceId: world.owner.ws }, signal: new AbortController().signal }] as never);
  await world.sql(`delete from pgboss.job where name = 'sender-domain-health'`);
}

const queuedChecks = async () =>
  (
    await world.sql<{ n: number }>(
      `select count(*)::int as n from pgboss.job where name = 'sender-domain-health' and state < 'completed'`,
    )
  )[0]?.n;

beforeEach(async () => {
  dns = 'ok';
  await world.arrange(
    `delete from coldoutbox.sender_domains; delete from pgboss.job where name = 'sender-domain-health'`,
  );
  await checkDomains();
});

/** Launch in the (simulated) API, then let the live worker treat the mailbox and messages as real. */
async function launch(tag: string, people = 1, followUps: 0 | 1 = 0) {
  await world.arrange(`update coldoutbox.mailboxes set simulated = true`);
  const leads: { id: string; email: string }[] = [];
  for (let i = 0; i < people; i += 1) {
    const email = `p${String(i)}@${tag}-${String(i)}.test`;
    leads.push({ id: await world.addLead(email, { firstName: 'Pat' }), email });
  }
  const c = await world.campaign({ name: tag, leadIds: leads.map((l) => l.id), followUps });
  await world.run(c.base);
  await world.arrange(
    `update coldoutbox.mailboxes set simulated = false;
     update coldoutbox.send_intents set simulated = false where campaign_id = '${c.id}'`,
  );
  return { ...c, leads };
}

async function makeDue(intentId: string): Promise<void> {
  await world.arrange(
    `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
     update coldoutbox.send_intents set due_at = now() where id = '${intentId}' and status = 'scheduled';
     update coldoutbox.send_schedule set due_at = now() where intent_id = '${intentId}'`,
  );
}

async function dispatch(intentId: string, deps = live): Promise<string> {
  await makeDue(intentId);
  return dispatchIntent(deps, world.owner.ws, intentId);
}

const age = (column: 'health_checked_at' | 'health_requested_at', interval: string) =>
  world.arrange(`update coldoutbox.sender_domains set ${column} = now() - interval '${interval}'`);

const scheduledAt = async (intentId: string) =>
  (
    await world.sql<{ n: number }>(`select count(*)::int as n from coldoutbox.send_schedule where intent_id = $1`, [
      intentId,
    ])
  )[0]?.n;

describe('domain authentication of scheduled outreach', () => {
  it('keeps a message waiting, with a reason, once SPF and DKIM are gone, through a DNS failure, until fixed', async () => {
    const c = await launch('broken', 1, 1);
    const lead = c.leads[0] as { id: string; email: string };
    const initial = await world.intent(c.id, lead.id, 'initial');

    dns = 'broken';
    await age('health_checked_at', '2 days');
    // Old evidence: a check is asked for before anything goes.
    expect(await dispatch(initial.id)).toBe('rescheduled');
    await checkDomains();
    expect(await dispatch(initial.id)).toBe('rescheduled');
    expect(await world.intent(c.id, lead.id, 'initial')).toMatchObject({
      status: 'scheduled',
      reason: 'domain_unauthenticated',
    });
    expect((await world.intent(c.id, lead.id, 'follow_up_1')).status).toBe('waiting');
    expect(await scheduledAt(initial.id)).toBe(1);
    const shown = await world.ok('GET', `${c.base}/sending/messages`);
    expect(JSON.stringify(shown)).toContain('has neither SPF nor DKIM');

    // A lookup that does not finish proves nothing: the confirmed failure still stands.
    dns = 'timeout';
    await checkDomains();
    expect(await dispatch(initial.id)).toBe('rescheduled');
    expect(world.submissions(lead.email)).toBe(0);

    // Corrected: while waiting, a new check is asked for without anyone doing anything, and the message goes.
    dns = 'ok';
    await age('health_checked_at', '20 minutes');
    await dispatch(initial.id);
    expect(await queuedChecks()).toBe(1);
    await checkDomains();
    expect(await dispatch(initial.id)).toBe('accepted');
    expect(world.submissions(lead.email)).toBe(1);

    // The follow-up meets the same rule.
    await world.sync(SENDER);
    const followUp = await world.intent(c.id, lead.id, 'follow_up_1');
    await world.delayPassed(followUp.id);
    dns = 'broken';
    await checkDomains();
    expect(await dispatch(followUp.id)).toBe('rescheduled');
    expect(await world.intent(c.id, lead.id, 'follow_up_1')).toMatchObject({ reason: 'domain_unauthenticated' });
    expect(world.submissions(lead.email)).toBe(1);
    dns = 'ok';
    await checkDomains();
    expect(await dispatch(followUp.id)).toBe('accepted');
    expect(world.submissions(lead.email)).toBe(2);
  });

  it('drops the earlier failure once a newly published record is read, even if it cannot be followed', async () => {
    const c = await launch('unfollowable');
    const lead = c.leads[0] as { id: string; email: string };
    const initial = await world.intent(c.id, lead.id, 'initial');
    dns = 'broken';
    await checkDomains();
    expect(await dispatch(initial.id)).toBe('rescheduled');
    // Launch would not refuse this reading, so neither does dispatch.
    dns = 'unfollowable';
    await checkDomains();
    expect(await dispatch(initial.id)).toBe('accepted');
  });

  it('does not hold a healthy domain over a temporary DNS failure', async () => {
    const c = await launch('temporary');
    const lead = c.leads[0] as { id: string; email: string };
    dns = 'timeout';
    await checkDomains();
    expect(await dispatch((await world.intent(c.id, lead.id, 'initial')).id)).toBe('accepted');
  });

  it('waits only so long for a check of old or missing evidence, then applies the launch rule', async () => {
    const c = await launch('stale', 2);
    const [a, b] = c.leads as [{ id: string; email: string }, { id: string; email: string }];
    const first = await world.intent(c.id, a.id, 'initial');
    await age('health_checked_at', '2 days');
    expect(await dispatch(first.id)).toBe('rescheduled');
    expect(await world.intent(c.id, a.id, 'initial')).toMatchObject({ reason: 'waiting_for_domain_check' });
    expect(await queuedChecks()).toBe(1);
    // No answer for half an hour: the last result (healthy) applies, as it would at launch.
    await age('health_requested_at', '31 minutes');
    expect(await dispatch(first.id)).toBe('accepted');

    // The same wait with a last result that was a confirmed failure never releases the message.
    dns = 'broken';
    await checkDomains();
    await age('health_checked_at', '2 days');
    await age('health_requested_at', '31 minutes');
    const second = await world.intent(c.id, b.id, 'initial');
    expect(await dispatch(second.id)).toBe('rescheduled');
    expect(await world.intent(c.id, b.id, 'initial')).toMatchObject({ reason: 'domain_unauthenticated' });
    expect(world.submissions(b.email)).toBe(0);
  });

  it('asks for one check when several workers reach old evidence together, and submits nothing', async () => {
    const c = await launch('together', 3);
    const ids = await Promise.all(c.leads.map(async (l) => (await world.intent(c.id, l.id, 'initial')).id));
    await age('health_checked_at', '2 days');
    for (const id of ids) await makeDue(id);
    const outcomes = await Promise.all(
      [...ids, ...ids].map((id) => dispatchIntent({ ...live, workerId: randomUUID() }, world.owner.ws, id)),
    );
    expect(outcomes).not.toContain('accepted');
    expect(await queuedChecks()).toBe(1);
    expect(c.leads.map((l) => world.submissions(l.email))).toEqual([0, 0, 0]);
  });

  it('sees a failure recorded while the message was being prepared', async () => {
    const c = await launch('late');
    const lead = c.leads[0] as { id: string; email: string };
    const initial = await world.intent(c.id, lead.id, 'initial');
    const providers = live.providers;
    const slow: DispatchDeps = {
      ...live,
      providers: Object.assign(Object.create(providers) as typeof providers, {
        openSender: (...args: Parameters<typeof providers.openSender>) => {
          const sender = providers.openSender(...args);
          const prepare = sender.prepare.bind(sender);
          sender.prepare = async () => {
            await prepare();
            dns = 'broken';
            await checkDomains();
          };
          return sender;
        },
      }),
    };
    await dispatch(initial.id, slow);
    expect(world.submissions(lead.email)).toBe(0);
    expect(await dispatch(initial.id)).toBe('rescheduled');
    expect(await world.intent(c.id, lead.id, 'initial')).toMatchObject({ reason: 'domain_unauthenticated' });
  });

  it('leaves simulated sending and a person’s own Compose email as they were', async () => {
    const c = await launch('other');
    const lead = c.leads[0] as { id: string; email: string };
    dns = 'broken';
    await checkDomains();
    // The launch gate covers campaign mail only.
    await world.arrange(`update coldoutbox.mailboxes set simulated = true`);
    const sent = await world.compose('friend@manual.test', SENDER);
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    await world.arrange(
      `update coldoutbox.mailboxes set simulated = false;
       update coldoutbox.send_intents set simulated = false where kind = 'manual'`,
    );
    const [manual] = await world.sql<{ id: string }>(`select id from coldoutbox.send_intents where kind = 'manual'`);
    expect(await dispatch(manual?.id ?? '')).toBe('accepted');

    // And simulated sending has no gate at launch, so none at dispatch.
    await world.arrange(
      `update coldoutbox.mailboxes set simulated = true;
       update coldoutbox.send_intents set simulated = true where status = 'scheduled'`,
    );
    expect(await dispatch((await world.intent(c.id, lead.id, 'initial')).id, world.deps)).toBe('accepted');
  });
});
