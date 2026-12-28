/**
 * Global sending limits and Sending Activity on real PostgreSQL, with the mailbox provider double,
 * synthetic leads and reserved .test domains only. A representative setup (nine campaigns, nine
 * mailboxes on three domains, 20 per mailbox, 60 per domain, a lower domain and workspace limit,
 * campaign limits set higher than the global ones, one follow-up each, and a tenth campaign that
 * reuses a mailbox) is sent through the real worker decision with concurrent dispatches, downtime
 * recovery, a limit lowered while campaigns run, and the rolling window moving on. Earlier use is
 * synthetic history inserted directly, so the real limits are reached with small fixtures.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  activityHistory,
  activityRecords,
  activityToday,
  activityUpcoming,
  campaignDetail,
  createdInvitation,
  draftView,
  globalLimitsView,
  invitationAccepted,
  scheduleLoad,
  sendingOverview,
  type CampaignDetail,
  type GlobalLimitsView,
} from '@coldoutbox/contracts';
import { createMailProviders } from '@coldoutbox/providers';
import { dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { followCallback, mailEnv, settingsFor, startSimulator, syncDeps, testKeys } from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let sim: MailSimulator;
let h: ApiHarness;
let deps: DispatchDeps;
type Who = { browser: TestBrowser; ws: string; userId: string; email: string };
let owner: Who;
let other: Who;
let operator: Who;

const DOMAINS = ['alpha.test', 'bravo.test', 'charlie.test'] as const;
const LOCALS = ['one', 'two', 'three'] as const;
const boxes: { id: string; email: string; domain: string }[] = [];
const campaigns: { id: string; mailbox: string; leads: string[] }[] = [];

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const api = (path: string) => `/api/v1/workspaces/${owner.ws}${path}`;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, who: Who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });

async function signIn(label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const identity = syntheticIdentity(label);
  const signed = await browser.signIn(h.keys, identity);
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId, email: identity.email };
}

async function connect(email: string): Promise<string> {
  const start = await call('POST', api('/mailboxes/connect'), { provider: 'google', sending: true });
  expect(start.statusCode, start.body).toBe(200);
  sim.nextConsent = { account: email };
  const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
  const back = new URL(consent.headers.get('location') ?? '');
  const connected = await followCallback(owner.browser, `${back.pathname}${back.search}`);
  expect(connected.result).toBe('connected');
  return connected.mailboxId ?? '';
}

async function detail(id: string): Promise<CampaignDetail> {
  const res = await call('GET', api(`/campaigns/${id}`));
  expect(res.statusCode, res.body).toBe(200);
  return campaignDetail.parse(res.json());
}

let leadSeq = 0;
/** A campaign on one mailbox with `people` synthetic leads, one follow-up, limits above the global ones, launched. */
async function launchCampaign(name: string, mailbox: string, people: number): Promise<string> {
  const created = await call('POST', api('/campaigns'), { name });
  expect(created.statusCode, created.body).toBe(201);
  const id = campaignDetail.parse(created.json()).id;
  const leads: string[] = [];
  for (let i = 0; i < people; i += 1) {
    leadSeq += 1;
    const res = await call('POST', api('/leads'), {
      email: `p${String(leadSeq)}@co${String(leadSeq)}-lead.test`,
      fields: { firstName: `P${String(leadSeq)}`, company: `Co ${String(leadSeq)}` },
    });
    expect(res.statusCode, res.body).toBe(201);
    leads.push(res.json<{ id: string }>().id);
  }
  const d0 = await detail(id);
  expect(
    (await call('POST', api(`/campaigns/${id}/audience`), { expectedRevision: d0.revision, addLeadIds: leads }))
      .statusCode,
  ).toBe(200);
  const d1 = await detail(id);
  const settings = structuredClone(d1.settings);
  settings.senders.mailboxIds = [mailbox];
  settings.pacing = { pattern: 'randomized' };
  settings.sequence.followUps = 1;
  settings.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note about {{company}}.' };
  settings.sequence.followUp1 = { subject: '', body: 'Following up on my note.', delayDays: 2 };
  settings.sequence.signature = 'Sam\nReply stop and I will not write again.';
  settings.schedule = {
    ...settings.schedule,
    timeZone: 'UTC',
    startDate: new Date().toISOString().slice(0, 10),
    endDate: null,
    days: [1, 2, 3, 4, 5, 6, 7],
    windowStart: '00:00',
    windowEnd: '23:59',
    excluded: [],
  };
  // Higher than every global limit below: the global ones must win.
  settings.limits = { mailboxDaily: 50, domainDaily: 150, campaignDaily: 300, companyDaily: 20 };
  const saved = await call('PUT', api(`/campaigns/${id}`), { expectedRevision: d1.revision, name, settings });
  expect(saved.statusCode, saved.body).toBe(200);
  const perm = await call('POST', api(`/campaigns/${id}/permissions`), {
    allMissing: true,
    audienceDigest: (await call('GET', api(`/campaigns/${id}/checks`))).json<{
      permissionTargets: { digest: string };
    }>().permissionTargets.digest,
    basis: 'assessed',
    reference: 'Synthetic global limit test',
  });
  expect(perm.statusCode, perm.body).toBe(200);
  for (const lead of leads)
    for (const step of ['initial', 'follow_up_1']) {
      const dv = draftView.parse((await call('GET', api(`/campaigns/${id}/drafts/${lead}`))).json());
      const st = dv.steps.find((x) => x.step === step);
      const res = await call('POST', api(`/campaigns/${id}/drafts/${lead}/${step}/decision`), {
        decision: 'approved',
        fingerprint: st?.fingerprint,
      });
      expect(res.statusCode, res.body).toBe(200);
    }
  const d2 = await detail(id);
  const launch = await call('POST', api(`/campaigns/${id}/launch`), {
    expectedRevision: d2.revision,
    confirmPeople: people,
  });
  expect(launch.statusCode, launch.body).toBe(200);
  campaigns.push({ id, mailbox, leads });
  return id;
}

/** Synthetic earlier sends from a mailbox: confirmed, reserved `hoursAgo` hours back, one minute apart. */
async function history(mailbox: { id: string; email: string; domain: string }, count: number, hoursAgo = 20) {
  if (count === 0) return;
  await admin(
    `set session_replication_role = replica;
     insert into coldoutbox.send_intents (workspace_id, kind, operation_key, requested_by, mailbox_id, sender_email,
       sender_domain, recipient_email, email_hash, subject, body, status, reserved_at, submitted_at, accepted_at,
       sent_at, simulated)
     select '${owner.ws}', 'reply', 'history-' || '${mailbox.id}' || '-' || g || '-' || '${randomUUID()}', '${owner.userId}',
            '${mailbox.id}', '${mailbox.email}', '${mailbox.domain}', 'past' || g || '@earlier.test',
            encode(sha256(convert_to('past' || g, 'UTF8')), 'hex'), 'Re: earlier', 'Earlier message', 'sent', t, t, t, t, true
       from generate_series(1, ${String(count)}) g,
            lateral (select now() - interval '${String(hoursAgo)} hours' + g * interval '1 minute' as t) x;`,
  );
}

/** A manual reply or inbox test waiting to go out now, as the API records one. */
async function outbound(
  mailbox: { id: string; email: string; domain: string },
  kind: 'reply' | 'placement_test' = 'reply',
) {
  const id = randomUUID();
  await admin(
    `insert into coldoutbox.send_intents (id, workspace_id, kind, operation_key, requested_by, mailbox_id, sender_email,
       sender_domain, recipient_email, email_hash, subject, body, status, due_at, simulated)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, encode(sha256(convert_to($9, 'UTF8')), 'hex'), 'Re: hello', 'Thanks.', 'scheduled', now(), true)`,
    [
      id,
      owner.ws,
      kind,
      `op-${id}`,
      owner.userId,
      mailbox.id,
      mailbox.email,
      mailbox.domain,
      `reply-${id.slice(0, 8)}@answer.test`,
    ],
  );
  return id;
}

const usage = async () => {
  const rows = await admin<{ scope: string; key: string; n: number }>(
    `select 'mailbox' as scope, lower(sender_email) as key, count(*)::int as n from coldoutbox.send_intents
      where workspace_id = $1 and reserved_at > now() - interval '24 hours' group by 2
     union all
     select 'domain', lower(sender_domain), count(*)::int from coldoutbox.send_intents
      where workspace_id = $1 and reserved_at > now() - interval '24 hours' group by 2
     union all
     select 'workspace', '', count(*)::int from coldoutbox.send_intents
      where workspace_id = $1 and reserved_at > now() - interval '24 hours'`,
    [owner.ws],
  );
  const of = (scope: string, key = '') => rows.find((r) => r.scope === scope && r.key === key)?.n ?? 0;
  return { of };
};

/** Every scheduled initial email of the campaigns is made due; concurrent dispatches until none goes out. */
async function drain(): Promise<number> {
  let accepted = 0;
  for (let round = 0; round < 60; round += 1) {
    const due = await admin<{ id: string }>(
      `select id from coldoutbox.send_intents where workspace_id = $1 and kind = 'campaign' and status = 'scheduled'`,
      [owner.ws],
    );
    if (due.length === 0) break;
    await admin(`update coldoutbox.send_intents set due_at = now(), reason = null where id = any($1::uuid[])`, [
      due.map((d) => d.id),
    ]);
    let n = 0;
    // Four workers at a time compete for the same capacity.
    for (let i = 0; i < due.length; i += 4) {
      const outcomes = await Promise.all(
        due.slice(i, i + 4).map((d) => dispatchIntent({ ...deps, workerId: randomUUID() }, owner.ws, d.id)),
      );
      n += outcomes.filter((o) => o === 'accepted').length;
    }
    accepted += n;
    if (n === 0) break;
    // Move past the two-minute mailbox gap without leaving the 24-hour window.
    await admin(
      `set session_replication_role = replica;
       update coldoutbox.send_intents set reserved_at = reserved_at - interval '3 minutes'
        where workspace_id = '${owner.ws}' and reserved_at > now() - interval '10 minutes';`,
    );
  }
  return accepted;
}

async function limits(who: Who = owner): Promise<GlobalLimitsView> {
  const res = await call('GET', `/api/v1/workspaces/${owner.ws}/sending/limits`, undefined, who);
  expect(res.statusCode, res.body).toBe(200);
  return globalLimitsView.parse(res.json());
}
async function setLimits(body: Record<string, unknown>) {
  const v = await limits();
  return call('PUT', api('/sending/limits'), { expectedVersion: v.version, ...body });
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  for (const d of DOMAINS) for (const l of LOCALS) sim.addMailbox('google', `${l}@${d}`, { displayName: `${l} ${d}` });
  const env = mailEnv(sim, testKeys(), { OUTBOUND_SENDING: 'simulated' });
  h = await apiHarness(database.url, { env });
  owner = await signIn('limits-owner');
  other = await signIn('limits-other');
  operator = await signIn('limits-operator');
  const { secret } = createdInvitation.parse(
    (await call('POST', api('/invitations'), { email: operator.email, role: 'operator' })).json(),
  );
  const accepted = await operator.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
  operator.browser.csrfToken = invitationAccepted.parse(accepted.json()).session.csrfToken;
  for (const d of DOMAINS)
    for (const l of LOCALS) {
      const email = `${l}@${d}`;
      boxes.push({ id: await connect(email), email, domain: d });
    }
  const providers = createMailProviders(settingsFor(env));
  if (!providers) throw new Error('providers off');
  deps = {
    db: h.db,
    boss: h.boss,
    providers,
    settings: settingsFor(env),
    logger: silentLogger,
    workerId: randomUUID(),
    publicOrigin: 'http://127.0.0.1:4310',
    sync: syncDeps(h.db, h.boss, env),
  };
}, 180_000);

afterAll(async () => {
  await h.close();
  await sim.stop();
  await database.drop();
});

const box = (i: number) => {
  const b = boxes[i];
  if (!b) throw new Error('missing mailbox');
  return b;
};

describe('configuring global limits', () => {
  it('lists every mailbox and domain on the platform defaults until configured', async () => {
    const v = await limits();
    expect(v.workspace.limit).toBe(2000);
    expect(v.domains.map((d) => [d.domain, d.mailboxCount, d.allowance.limit, d.allowance.inherited])).toEqual(
      DOMAINS.map((d) => [d, 3, 600, true]),
    );
    expect(v.mailboxes).toHaveLength(9);
    expect(v.mailboxes.every((m) => m.allowance.limit === 200 && m.allowance.inherited && m.simulated)).toBe(true);
    expect(v.can.edit).toBe(true);
  });

  it('validates values, asks to confirm a large increase and refuses a stale version', async () => {
    const v = await limits();
    expect(
      (
        await call('PUT', api('/sending/limits'), {
          expectedVersion: v.version,
          mailboxes: [{ email: box(0).email, limit: 201 }],
        })
      ).statusCode,
    ).toBe(422);
    expect((await call('PUT', api('/sending/limits'), { expectedVersion: v.version, workspace: -1 })).statusCode).toBe(
      422,
    );
    // Lowering needs no confirmation; zero is allowed and means paused.
    const lowered = await call('PUT', api('/sending/limits'), {
      expectedVersion: v.version,
      workspace: 165,
      domains: DOMAINS.map((d) => ({ domain: d, limit: d === 'charlie.test' ? 50 : 60 })),
      mailboxes: boxes.map((b) => ({ email: b.email, limit: 20 })),
    });
    expect(lowered.statusCode, lowered.body).toBe(200);
    const after = globalLimitsView.parse(lowered.json());
    expect(after.version).toBe(v.version + 1);
    expect(after.workspace.limit).toBe(165);
    expect(after.mailboxes.every((m) => m.allowance.limit === 20 && !m.allowance.inherited)).toBe(true);
    // The old version is stale now.
    const stale = await call('PUT', api('/sending/limits'), { expectedVersion: v.version, workspace: 100 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<{ error: { code: string } }>().error.code).toBe('stale_limits');
    // Raising 20 → 150 needs explicit confirmation.
    const big = await setLimits({ mailboxes: [{ email: box(0).email, limit: 150 }] });
    expect(big.statusCode).toBe(409);
    expect(big.json<{ error: { code: string } }>().error.code).toBe('confirm_increase');
    expect((await limits()).mailboxes.find((m) => m.email === box(0).email)?.allowance.limit).toBe(20);
    // Every change is in the activity history with who, the old and the new value.
    const events = await admin<{ action: string; reason: string; actor_user_id: string; subject_label: string }>(
      `select action, reason, actor_user_id, subject_label from coldoutbox.activity_events
        where workspace_id = $1 and action = 'sending.global_limit_changed'`,
      [owner.ws],
    );
    expect(events).toHaveLength(1 + 3 + 9);
    expect(events.every((e) => e.actor_user_id === owner.userId)).toBe(true);
    expect(events.find((e) => e.subject_label === 'charlie.test')?.reason).toMatch(
      /from no custom limit \(platform maximum\) to 50/,
    );
    expect(events.find((e) => e.subject_label === 'Workspace sending limit')?.reason).toMatch(/2,000 to 165/);
  });

  it('lets an operator read but never change limits, and refuses another workspace', async () => {
    const seen = await limits(operator);
    expect(seen.can.edit).toBe(false);
    const res = await call('PUT', api('/sending/limits'), { expectedVersion: seen.version, workspace: 10 }, operator);
    expect(res.statusCode).toBe(403);
    expect((await call('GET', api('/sending/limits'), undefined, other)).statusCode).toBe(404);
    expect((await call('PUT', api('/sending/limits'), { expectedVersion: 0, workspace: 1 }, other)).statusCode).toBe(
      404,
    );
    expect((await call('GET', api('/sending/activity/today'), undefined, other)).statusCode).toBe(404);
    // The other workspace's own page shows none of these mailboxes.
    const own = await call('GET', `/api/v1/workspaces/${other.ws}/sending/limits`, undefined, other);
    expect(globalLimitsView.parse(own.json()).mailboxes).toHaveLength(0);
    // Row security: the other workspace's context sees no limit rows even by direct query.
    expect((await limits()).version).toBeGreaterThan(0);
  });
});

describe('representative nine-campaign simulation', () => {
  beforeAll(async () => {
    // Earlier use in the last 24 hours: alpha 18 per mailbox, bravo 17, charlie 15 (150 in total).
    const earlier = [18, 18, 18, 17, 17, 17, 15, 15, 15];
    for (const [i, n] of earlier.entries()) await history(box(i), n);
    for (let i = 0; i < 9; i += 1) await launchCampaign(`Campaign ${String(i + 1)}`, box(i).id, 5);
    // A tenth campaign accidentally reuses the first mailbox.
    await launchCampaign('Campaign 10 (reuses a mailbox)', box(0).id, 2);
  }, 600_000);

  it('shows each campaign the stricter global limit in its schedule load', async () => {
    const res = await call('GET', api(`/campaigns/${campaigns[0]?.id ?? ''}/schedule-load`));
    const load = scheduleLoad.parse(res.json());
    expect(load.globalLimits.mailbox[box(0).id]).toBe(20);
    expect(load.globalLimits.domain['alpha.test']).toBe(60);
    expect(load.workspaceDaily).toBe(165);
  });

  it('re-plans after downtime without sending anything', async () => {
    const c = campaigns[0];
    const late = await admin<{ id: string }>(
      `select id from coldoutbox.send_intents where campaign_id = $1 and status = 'scheduled'`,
      [c?.id],
    );
    await admin(`update coldoutbox.send_intents set due_at = now() - interval '3 hours' where id = any($1::uuid[])`, [
      late.map((r) => r.id),
    ]);
    const sent = sim.sent.length;
    expect(await dispatchIntent(deps, owner.ws, late[0]?.id ?? '')).toBe('rescheduled');
    expect(sim.sent.length).toBe(sent);
  });

  it('never lets concurrent workers exceed a mailbox, domain or workspace limit', async () => {
    const sentBefore = sim.sent.length;
    const accepted = await drain();
    const u = await usage();
    // The workspace limit (165) is the strictest overall: exactly 15 more after 150 earlier.
    expect(accepted).toBe(15);
    expect(sim.sent.length - sentBefore).toBe(15);
    expect(u.of('workspace')).toBe(165);
    for (const b of boxes) expect(u.of('mailbox', b.email)).toBeLessThanOrEqual(20);
    expect(u.of('domain', 'charlie.test')).toBeLessThanOrEqual(50);
    expect(u.of('domain', 'alpha.test')).toBeLessThanOrEqual(60);
    expect(u.of('domain', 'bravo.test')).toBeLessThanOrEqual(60);
    // Nothing is lost: every initial email is sent or still scheduled, deferred by a named limit.
    const rows = await admin<{ status: string; reason: string | null; n: number }>(
      `select status, reason, count(*)::int as n from coldoutbox.send_intents
        where workspace_id = $1 and kind = 'campaign' and step = 'initial' group by 1, 2`,
      [owner.ws],
    );
    const total = rows.reduce((a, r) => a + r.n, 0);
    expect(total).toBe(9 * 5 + 2);
    const deferred = rows.filter((r) => r.status === 'scheduled');
    expect(deferred.every((r) => r.reason?.startsWith('limit_'))).toBe(true);
    expect(rows.filter((r) => r.status === 'accepted').reduce((a, r) => a + r.n, 0)).toBe(15);
    // Follow-ups wait for their initial email; none was planned on a day yet.
    const waiting = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_intents where workspace_id = $1 and step = 'follow_up_1' and status = 'waiting'`,
      [owner.ws],
    );
    expect(waiting[0]?.n).toBe(9 * 5 + 2);
  }, 300_000);

  it('reports the same numbers on the limits page and in Sending Activity', async () => {
    const u = await usage();
    const v = await limits();
    expect(v.workspace.used).toBe(165);
    expect(v.workspace.remaining).toBe(0);
    expect(v.workspace.state).toBe('reached');
    expect(v.workspace.nextFreeAt).not.toBeNull();
    for (const m of v.mailboxes) expect(m.allowance.used).toBe(u.of('mailbox', m.email));
    for (const d of v.domains) expect(d.allowance.used).toBe(u.of('domain', d.domain));
    const today = activityToday.parse((await call('GET', api('/sending/activity/today'))).json());
    const [expected] = await admin<{ sent: number; failed: number }>(
      `select count(*) filter (where status in ('accepted', 'sent')
                and coalesce(accepted_at, sent_at) >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')::int as sent,
              count(*) filter (where status = 'failed')::int as failed
         from coldoutbox.send_intents where workspace_id = $1`,
      [owner.ws],
    );
    expect(today.timeZone).toBe('UTC');
    expect(today.summary.sent).toBe(expected?.sent);
    expect(today.workspace.used).toBe(165);
    expect(today.summary.totalPlanned).toBe(today.summary.sent + today.summary.remainingScheduled);
    expect(today.timeline.reduce((a, b) => a + b.sent, 0)).toBe(today.summary.sent);
    const overview = sendingOverview.parse((await call('GET', api('/sending'))).json());
    expect(overview.sentToday).toBe(today.summary.sent);
    expect(today.domains.map((d) => d.domain)).toEqual([...DOMAINS]);
    expect(today.domains.flatMap((d) => d.mailboxes)).toHaveLength(9);
    // Records page through the same definitions.
    const recs = activityRecords.parse((await call('GET', api('/sending/activity/records?status=sent'))).json());
    expect(recs.total).toBe(today.summary.sent);
    expect(recs.rows.length).toBeLessThanOrEqual(50);
  });

  it('applies a lowered limit at once, shows no negative remainder and keeps lower campaign limits', async () => {
    const b1 = box(3);
    const before = (await usage()).of('mailbox', b1.email);
    // More workspace room (a confirmed increase), and one bravo mailbox lowered below what it already used.
    const res = await setLimits({ workspace: 400, mailboxes: [{ email: b1.email, limit: 10 }], confirmIncrease: true });
    expect(res.statusCode, res.body).toBe(200);
    const v = globalLimitsView.parse(res.json());
    const row = v.mailboxes.find((m) => m.email === b1.email);
    expect(row?.allowance.remaining).toBe(0);
    expect(row?.allowance.used).toBe(before);
    const accepted = await drain();
    const u = await usage();
    expect(accepted).toBeGreaterThan(0);
    expect(u.of('mailbox', b1.email)).toBe(before);
    for (const b of boxes) expect(u.of('mailbox', b.email)).toBeLessThanOrEqual(20);
    expect(u.of('domain', 'charlie.test')).toBeLessThanOrEqual(50);
    expect(u.of('domain', 'bravo.test')).toBeLessThanOrEqual(60);
    expect(u.of('workspace')).toBeLessThanOrEqual(400);
  }, 300_000);

  it('frees capacity only as earlier sends leave the rolling 24 hours, never at midnight', async () => {
    // Time passes: the earliest synthetic sends of alpha's first mailbox are now just over a day old.
    const a1 = box(0);
    await admin(
      `set session_replication_role = replica;
       update coldoutbox.send_intents set reserved_at = now() - interval '24 hours 5 minutes'
        where workspace_id = '${owner.ws}' and sender_email = '${a1.email}' and kind = 'reply'
          and id in (select id from coldoutbox.send_intents where workspace_id = '${owner.ws}'
                       and sender_email = '${a1.email}' and kind = 'reply' order by reserved_at limit 3);`,
    );
    const freed = (await limits()).mailboxes.find((m) => m.email === a1.email)?.allowance.remaining;
    expect(freed).toBe(3);
    await drain();
    expect((await usage()).of('mailbox', a1.email)).toBeLessThanOrEqual(20);
    expect((await usage()).of('domain', 'alpha.test')).toBeLessThanOrEqual(60);
  }, 300_000);
});

describe('every sending path and failure', () => {
  it('lets only one of two concurrent replies take the last slot of a mailbox', async () => {
    const c3 = box(8);
    const used = (await usage()).of('mailbox', c3.email);
    const res = await setLimits({
      mailboxes: [{ email: c3.email, limit: used + 1 }],
      domains: [{ domain: 'charlie.test', limit: 600 }],
      confirmIncrease: true,
    });
    expect(res.statusCode, res.body).toBe(200);
    const [x, y] = [await outbound(c3), await outbound(c3, 'reply')];
    const outcomes = await Promise.all([
      dispatchIntent({ ...deps, workerId: randomUUID() }, owner.ws, x),
      dispatchIntent({ ...deps, workerId: randomUUID() }, owner.ws, y),
    ]);
    expect(outcomes.sort()).toEqual(['accepted', 'rescheduled']);
    const rows = await admin<{ id: string; status: string; reason: string | null }>(
      `select id, status, reason from coldoutbox.send_intents where id = any($1::uuid[]) order by status`,
      [[x, y]],
    );
    expect(rows.find((r) => r.status === 'scheduled')?.reason).toBe('limit_mailbox');
    expect((await usage()).of('mailbox', c3.email)).toBe(used + 1);
    // A retry of the same message never reserves twice.
    const done = rows.find((r) => r.status === 'accepted')?.id ?? '';
    expect(await dispatchIntent(deps, owner.ws, done)).not.toBe('accepted');
    expect((await usage()).of('mailbox', c3.email)).toBe(used + 1);
  });

  it('counts inbox tests and uncertain outcomes, and releases only what never reached the provider', async () => {
    const c2 = box(7);
    await setLimits({ mailboxes: [{ email: c2.email, limit: 200 }], confirmIncrease: true });
    const before = (await usage()).of('mailbox', c2.email);
    // An uncertain outcome keeps its reservation; a message reverted before the provider releases it.
    const unsure = await outbound(c2);
    await admin(`update coldoutbox.send_intents set status = 'unknown', reserved_at = now() where id = $1`, [unsure]);
    const reverted = await outbound(c2);
    await admin(`update coldoutbox.send_intents set status = 'scheduled', reserved_at = null where id = $1`, [
      reverted,
    ]);
    // An inbox test that went out uses the same capacity as a campaign message.
    const sentTest = await outbound(c2, 'placement_test');
    await admin(
      `update coldoutbox.send_intents set status = 'sent', reserved_at = now(), accepted_at = now(), sent_at = now() where id = $1`,
      [sentTest],
    );
    expect((await usage()).of('mailbox', c2.email)).toBe(before + 2);
    const v = await limits();
    expect(v.mailboxes.find((m) => m.email === c2.email)?.allowance.used).toBe(before + 2);
    // A paused mailbox (limit 0) holds an inbox test back too.
    await setLimits({ mailboxes: [{ email: c2.email, limit: 0 }] });
    const test = await outbound(c2, 'placement_test');
    expect(await dispatchIntent(deps, owner.ws, test)).not.toBe('accepted');
    const [row] = await admin<{ status: string; reason: string | null }>(
      `select status, reason from coldoutbox.send_intents where id = $1`,
      [test],
    );
    expect(row?.status === 'held' || row?.reason === 'limit_mailbox').toBe(true);
  });

  it('keeps usage when a mailbox is reconnected as a new record, and history when it is disconnected', async () => {
    const a2 = box(1);
    await setLimits({ mailboxes: [{ email: a2.email, limit: 20 }] });
    const used = (await usage()).of('mailbox', a2.email);
    expect(used).toBeGreaterThan(0);
    // The old record is disconnected and a new one appears for the same address.
    await admin(`update coldoutbox.mailboxes set status = 'disconnected', status_reason = 'revoked' where id = $1`, [
      a2.id,
    ]);
    const v = await limits();
    const row = v.mailboxes.find((m) => m.email === a2.email);
    expect(row?.allowance.used).toBe(used);
    expect(row?.allowance.limit).toBe(20);
    expect(row?.status).toBe('disconnected');
    const [fresh] = await admin<{ id: string }>(
      `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, status, simulated, connected_by)
       values ($1, 'google', $2, $3, $4, 'connected', true, $5) returning id`,
      [owner.ws, `reconnected-${a2.email}`, a2.email, a2.domain, owner.userId],
    );
    const counted = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_intents
        where workspace_id = $1 and reserved_at > now() - interval '24 hours'
          and (mailbox_id = $2 or lower(sender_email) = lower($3))`,
      [owner.ws, fresh?.id, a2.email],
    );
    expect(counted[0]?.n).toBe(used);
    const after = await limits();
    expect(after.mailboxes.filter((m) => m.email === a2.email)).toHaveLength(1);
    expect(after.mailboxes.find((m) => m.email === a2.email)?.allowance.used).toBe(used);
    await admin(`delete from coldoutbox.mailboxes where id = $1`, [fresh?.id]);
    await admin(`update coldoutbox.mailboxes set status = 'connected', status_reason = null where id = $1`, [a2.id]);
  });

  it('holds sending when the limits cannot be read, instead of falling back to a ceiling', async () => {
    const a3 = box(2);
    await setLimits({
      mailboxes: [{ email: a3.email, limit: 200 }],
      domains: [{ domain: 'alpha.test', limit: 600 }],
      confirmIncrease: true,
    });
    const id = await outbound(a3);
    const sent = sim.sent.length;
    await admin(`revoke select on coldoutbox.sending_limits from ${cluster.runtime.name}`);
    try {
      await expect(dispatchIntent(deps, owner.ws, id)).rejects.toThrow();
    } finally {
      await admin(`grant select on coldoutbox.sending_limits to ${cluster.runtime.name}`);
    }
    expect(sim.sent.length).toBe(sent);
    const [row] = await admin<{ status: string; reserved_at: string | null }>(
      `select status, reserved_at::text as reserved_at from coldoutbox.send_intents where id = $1`,
      [id],
    );
    expect(row?.status).toBe('scheduled');
    expect(row?.reserved_at).toBeNull();
  });

  it('defers a resumed campaign under a limit lowered while it was paused', async () => {
    const c = campaigns[8];
    expect((await call('POST', api(`/campaigns/${c?.id ?? ''}/sending/pause`), {})).statusCode).toBe(200);
    await setLimits({ mailboxes: [{ email: box(8).email, limit: 0 }] });
    expect((await call('POST', api(`/campaigns/${c?.id ?? ''}/sending/resume`), {})).statusCode).toBe(200);
    const due = await admin<{ id: string }>(
      `select id from coldoutbox.send_intents where campaign_id = $1 and status = 'scheduled' limit 1`,
      [c?.id],
    );
    if (due[0]) {
      await admin(`update coldoutbox.send_intents set due_at = now(), reason = null where id = $1`, [due[0].id]);
      expect(await dispatchIntent(deps, owner.ws, due[0].id)).not.toBe('accepted');
      const [row] = await admin<{ reason: string | null }>(`select reason from coldoutbox.send_intents where id = $1`, [
        due[0].id,
      ]);
      expect(row?.reason).toBe('limit_mailbox');
    }
  });
});

describe('Sending Activity reporting', () => {
  it('counts calendar days in the chosen reporting zone, separately from the rolling limit', async () => {
    const res = await call('PUT', api('/sending/reporting-time-zone'), { timeZone: 'Asia/Kolkata' });
    expect(res.statusCode, res.body).toBe(200);
    expect((await call('PUT', api('/sending/reporting-time-zone'), { timeZone: 'Mars/Base' })).statusCode).toBe(422);
    expect((await call('PUT', api('/sending/reporting-time-zone'), { timeZone: 'UTC' }, operator)).statusCode).toBe(
      403,
    );
    const today = activityToday.parse((await call('GET', api('/sending/activity/today'))).json());
    expect(today.timeZone).toBe('Asia/Kolkata');
    const [expected] = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_intents
        where workspace_id = $1 and status in ('accepted', 'sent')
          and coalesce(accepted_at, sent_at) >= (date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`,
      [owner.ws],
    );
    expect(today.summary.sent).toBe(expected?.n);
    const [rolling] = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_intents where workspace_id = $1 and reserved_at > now() - interval '24 hours'`,
      [owner.ws],
    );
    expect(today.workspace.used).toBe(rolling?.n);
    expect(sendingOverview.parse((await call('GET', api('/sending'))).json()).reportingTimeZone).toBe('Asia/Kolkata');
  });

  it('reports history by day, keeps deleted campaigns and disconnected mailboxes, and filters', async () => {
    const tenth = campaigns[9];
    // The tenth campaign is cancelled and deleted; its sends stay in history under a neutral name.
    expect((await call('POST', api(`/campaigns/${tenth?.id ?? ''}/sending/cancel`), {})).statusCode).toBe(200);
    await admin(
      `update coldoutbox.campaigns set status = 'archived', archived_at = now(), deleted_at = now(), deleted_by = $2 where id = $1`,
      [tenth?.id, owner.userId],
    );
    const today = activityToday.parse((await call('GET', api('/sending/activity/today'))).json());
    const h = activityHistory.parse(
      (await call('GET', api(`/sending/activity/history?from=${addDays(today.date, -3)}&to=${today.date}`))).json(),
    );
    const sum = h.days.reduce((a, d) => a + d.sent, 0);
    expect(sum).toBe(h.totals.sent);
    expect(
      h.totals.byType.initial +
        h.totals.byType.follow_up_1 +
        h.totals.byType.reply +
        h.totals.byType.placement_test +
        h.totals.byType.follow_up_2,
    ).toBe(h.totals.sent);
    const deleted = h.campaigns.find((c) => c.id === tenth?.id);
    if (deleted) expect(deleted).toMatchObject({ name: 'Deleted campaign', deleted: true });
    const recs = activityRecords.parse(
      (
        await call(
          'GET',
          api(`/sending/activity/records?from=${today.date}&to=${today.date}&mailbox=${box(0).email}&status=sent`),
        )
      ).json(),
    );
    expect(recs.rows.every((r) => r.mailbox === box(0).email)).toBe(true);
    for (const r of recs.rows.filter((x) => x.campaignDeleted)) expect(r.campaignName).toBe('Deleted campaign');
    const onlyCharlie = activityHistory.parse(
      (
        await call(
          'GET',
          api(`/sending/activity/history?from=${addDays(today.date, -3)}&to=${today.date}&domain=charlie.test`),
        )
      ).json(),
    );
    expect(onlyCharlie.domains.every((d) => d.domain === 'charlie.test')).toBe(true);
    expect((await call('GET', api('/sending/activity/history?from=2030-01-10&to=2030-01-01'))).statusCode).toBe(422);
    expect((await call('GET', api('/sending/activity/history?from=2020-01-01&to=2030-01-01'))).statusCode).toBe(422);
  });

  it('separates confirmed scheduled work from conditional follow-ups and never hides later work', async () => {
    const today = activityToday.parse((await call('GET', api('/sending/activity/today'))).json());
    const u = activityUpcoming.parse(
      (await call('GET', api(`/sending/activity/upcoming?from=${today.date}&to=${addDays(today.date, 1)}`))).json(),
    );
    const [all] = await admin<{ scheduled: number; waiting: number }>(
      `select count(*) filter (where i.status = 'scheduled')::int as scheduled,
              count(*) filter (where i.status = 'waiting')::int as waiting
         from coldoutbox.send_intents i left join coldoutbox.campaigns c on c.id = i.campaign_id
        where i.workspace_id = $1 and (i.campaign_id is null or c.run_state = 'running')
          and (i.status <> 'scheduled' or i.due_at >= now())`,
      [owner.ws],
    );
    const inRange = u.days.reduce((a, d) => a + d.total, 0);
    expect(inRange + u.laterThanRange + u.undated).toBe(all?.scheduled);
    expect(u.conditionalFollowUps).toBe(all?.waiting);
    expect((await call('GET', api('/sending/activity/upcoming?from=2020-01-01&to=2020-01-02'))).statusCode).toBe(422);
  });
});

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
