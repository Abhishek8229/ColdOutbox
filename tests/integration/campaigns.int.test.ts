/**
 * S05 campaigns over HTTP on real PostgreSQL with synthetic leads and a
 * simulated mailbox: drafts default to individual approval with nothing
 * chosen implicitly, approvals bind to exact versions and stop counting after
 * any change (also an undone one), follow-ups are approved in order, a mode
 * switch never carries approvals over, batch and plan approval refuse stale
 * requests, new people never inherit approval, blocked people cannot be
 * approved, the pre-launch checks write nothing, the removed simulation route is
 * gone, and another workspace is refused everything.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  campaignChecks,
  recipientPage,
  senderDistribution,
  campaignDetail,
  draftView,
  planView,
  scheduleLoad,
  type CampaignDetail,
  type DraftView,
} from '@coldoutbox/contracts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let owner: { browser: TestBrowser; ws: string; userId: string };
let other: { browser: TestBrowser; ws: string; userId: string };
let mailboxId = '';
let campaignId = '';
const leads: Record<string, string> = {};

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

async function signIn(label: string) {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

const base = () => `/api/v1/workspaces/${owner.ws}/campaigns/${campaignId}`;

async function call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, who = owner) {
  return who.browser.request(method, url, payload === undefined ? {} : { payload });
}

async function detail(): Promise<CampaignDetail> {
  const res = await call('GET', base());
  expect(res.statusCode, res.body).toBe(200);
  return campaignDetail.parse(res.json());
}

async function draft(lead: string): Promise<DraftView> {
  const res = await call('GET', `${base()}/drafts/${leads[lead] ?? ''}`);
  expect(res.statusCode, res.body).toBe(200);
  return draftView.parse(res.json());
}

const stepOf = (d: DraftView, step: string) => {
  const s = d.steps.find((x) => x.step === step);
  if (!s) throw new Error(`no step ${step}`);
  return s;
};

async function save(change: (s: CampaignDetail['settings']) => void) {
  const d = await detail();
  const settings = structuredClone(d.settings);
  change(settings);
  const res = await call('PUT', base(), { expectedRevision: d.revision, name: d.name, settings });
  expect(res.statusCode, res.body).toBe(200);
  return campaignDetail.parse(res.json());
}

async function decide(lead: string, step: string, decision: 'approved' | 'rejected', fingerprint?: string) {
  const fp = fingerprint ?? stepOf(await draft(lead), step).fingerprint;
  return call('POST', `${base()}/drafts/${leads[lead] ?? ''}/${step}/decision`, {
    decision,
    fingerprint: fp,
    ...(decision === 'rejected' ? { note: 'Wrong tone' } : {}),
  });
}

async function setMode(mode: 'individual' | 'batch' | 'campaign') {
  const d = await detail();
  const res = await call('POST', `${base()}/mode`, { expectedRevision: d.revision, mode });
  expect(res.statusCode, res.body).toBe(200);
}

async function addLead(email: string, firstName: string | null) {
  const res = await call('POST', `/api/v1/workspaces/${owner.ws}/leads`, {
    email,
    fields: { ...(firstName ? { firstName } : {}), company: 'Client Co' },
  });
  expect(res.statusCode, res.body).toBe(201);
  leads[email.split('@')[0] ?? email] = res.json<{ id: string }>().id;
}

async function enroll(names: string[]) {
  const d = await detail();
  const res = await call('POST', `${base()}/audience`, {
    expectedRevision: d.revision,
    addLeadIds: names.map((n) => leads[n] ?? ''),
  });
  expect(res.statusCode, res.body).toBe(200);
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url);
  owner = await signIn('campaign-owner');
  other = await signIn('campaign-other');
  const [box] = await admin<{ id: string }>(
    `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated)
     values ($1, 'google', 'sender@ours.test', 'sender@ours.test', 'ours.test', $2, true) returning id`,
    [owner.ws, owner.userId],
  );
  mailboxId = box?.id ?? '';
  await addLead('ana@client.test', 'Ana');
  await addLead('bo@client.test', 'Bo');
  await addLead('cy@other.test', null);
  await addLead('di@other.test', 'Di');
});

afterAll(async () => {
  await h.close();
  await database.drop();
});

describe('campaign drafts', () => {
  it('starts with individual approval, no audience and no sender chosen implicitly', async () => {
    const res = await call('POST', `/api/v1/workspaces/${owner.ws}/campaigns`, { name: 'Platform roles' });
    expect(res.statusCode, res.body).toBe(201);
    const created = campaignDetail.parse(res.json());
    campaignId = created.id;
    expect(created.approvalMode).toBe('individual');
    expect(created.settings.senders.mailboxIds).toEqual([]);
    expect(created.problems.map((p) => p.section)).toEqual(expect.arrayContaining(['audience', 'senders', 'messages']));
    expect(created.mailboxes.map((m) => ({ id: m.id, selected: m.selected }))).toEqual([
      { id: mailboxId, selected: false },
    ]);
    expect(created.sending.available).toBe(false);

    await enroll(['ana', 'bo', 'cy']);
    const saved = await save((s) => {
      s.senders.mailboxIds = [mailboxId];
      s.sequence.followUps = 2;
      s.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note about {{company}}.' };
      s.sequence.followUp1 = { subject: '', body: 'Following up on my note.', delayDays: 3 };
      s.sequence.followUp2 = { subject: '', body: 'One last note.', delayDays: 4 };
      s.sequence.signature = 'Sam\nReply stop and I will not write again.';
      s.schedule.startDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    });
    expect(saved.problems).toEqual([]);
    expect(saved.audienceCount).toBe(3);
    // Every save is an immutable revision; nothing creates send work.
    const revisions = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.campaign_revisions where campaign_id = $1`,
      [campaignId],
    );
    expect(revisions[0]?.n).toBe(saved.revision);
  });

  it('holds people without permission evidence and shows missing details per draft', async () => {
    let checks = campaignChecks.parse((await call('GET', `${base()}/checks`)).json());
    expect(checks.eligibility).toEqual({ eligible: 0, held: 3, blocked: 0 });
    expect(checks.reasons.find((r) => r.code === 'no_permission')?.count).toBe(3);
    // Cy has no first name: the initial email and both follow-ups (which reply under its subject) miss it.
    expect(checks.missing).toContainEqual({ field: 'first_name', label: 'First name', count: 3 });
    expect(checks.missingSamples[0]?.email).toBe('cy@other.test');
    const recorded = await call('POST', `${base()}/permissions`, {
      allMissing: true,
      audienceDigest: (await call('GET', `${base()}/checks`)).json<{ permissionTargets: { digest: string } }>()
        .permissionTargets.digest,
      basis: 'assessed',
      reference: 'Outreach assessment, synthetic test',
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    checks = campaignChecks.parse((await call('GET', `${base()}/checks`)).json());
    expect(checks.eligibility.eligible).toBe(3);
    expect(checks.readiness.realReady).toBe(0);
    // A draft with a missing field cannot be approved.
    expect((await decide('cy', 'initial', 'approved')).statusCode).toBe(409);
  });

  it('approves exact versions in step order and invalidates only what changed', async () => {
    // Follow-up 1 cannot be approved before the initial email, Follow-up 2 not before Follow-up 1.
    const early = await decide('ana', 'follow_up_1', 'approved');
    expect(early.statusCode).toBe(409);
    expect(early.json<{ error: { message: string } }>().error.message).toMatch(/initial email/);
    for (const step of ['initial', 'follow_up_1', 'follow_up_2']) {
      const res = await decide('ana', step, 'approved');
      expect(res.statusCode, res.body).toBe(200);
    }
    expect((await draft('ana')).steps.map((s) => s.state)).toEqual(['approved', 'approved', 'approved']);

    // A request with the old fingerprint after a change is refused.
    const old = stepOf(await draft('bo'), 'initial').fingerprint;
    await save((s) => {
      s.sequence.initial.body = 'Hi {{first_name}}, a short note about {{company}}.';
    });
    expect((await decide('bo', 'initial', 'approved', old)).statusCode).toBe(409);
    let ana = await draft('ana');
    expect(ana.steps.map((s) => s.state)).toEqual(['awaiting', 'approved', 'approved']);
    expect(stepOf(ana, 'initial').previousApproved?.body).toContain('a note about');

    // Undoing the change still needs a fresh review.
    await save((s) => {
      s.sequence.initial.body = 'Hi {{first_name}}, a note about {{company}}.';
    });
    ana = await draft('ana');
    expect(stepOf(ana, 'initial').state).toBe('awaiting');

    // Changing the follow-up choice returns the affected step for approval.
    await save((s) => {
      s.sequence.followUps = 1;
    });
    expect((await draft('ana')).steps.map((s) => s.step)).toEqual(['initial', 'follow_up_1']);
    await save((s) => {
      s.sequence.followUps = 2;
    });
    expect((await draft('ana')).steps.map((s) => s.state)).toEqual(['awaiting', 'approved', 'awaiting']);
  });

  it('never lets an approval override a block', async () => {
    const res = await call('POST', `/api/v1/workspaces/${owner.ws}/leads/${leads.bo ?? ''}/do-not-contact`, {});
    expect(res.statusCode, res.body).toBe(200);
    const bo = await draft('bo');
    expect(bo.status).toBe('blocked');
    expect((await decide('bo', 'initial', 'approved')).statusCode).toBe(409);
  });

  it('starts approvals again when the mode changes, and batch approves only the selected, current versions', async () => {
    // Individual mode refuses a batch.
    const ana = await draft('ana');
    const item = { leadId: leads.ana, step: 'initial', fingerprint: stepOf(ana, 'initial').fingerprint };
    expect((await call('POST', `${base()}/batch-approvals`, { items: [item] })).statusCode).toBe(409);

    await setMode('batch');
    // Follow-up 1 was approved under individual approval; it no longer counts.
    expect((await draft('ana')).steps.map((s) => s.state)).toEqual(['awaiting', 'awaiting', 'awaiting']);

    // One stale item rejects the whole batch.
    const stale = await call('POST', `${base()}/batch-approvals`, {
      items: [item, { leadId: leads.ana, step: 'follow_up_1', fingerprint: 'f'.repeat(64) }],
    });
    expect(stale.statusCode).toBe(409);
    expect((await draft('ana')).steps.every((s) => s.state === 'awaiting')).toBe(true);

    const current = await draft('ana');
    const ok = await call('POST', `${base()}/batch-approvals`, {
      items: current.steps.map((s) => ({ leadId: leads.ana, step: s.step, fingerprint: s.fingerprint })),
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json<{ approved: number }>().approved).toBe(3);
    expect((await draft('ana')).steps.every((s) => s.state === 'approved')).toBe(true);
    const batch = await admin<{ n: number }>(
      `select count(distinct batch_id)::int as n from coldoutbox.campaign_decisions where campaign_id = $1 and batch_id is not null`,
      [campaignId],
    );
    expect(batch[0]?.n).toBe(1);
  });

  it('approves a frozen plan, and a new person never inherits it', async () => {
    await setMode('campaign');
    let plan = planView.parse((await call('GET', `${base()}/plan`)).json());
    // Cy still has a draft with a missing name.
    expect(plan.approvable).toBe(false);
    await save((s) => {
      s.sequence.initial.subject = 'Hello {{first_name|there}}';
      s.sequence.initial.body = 'Hi {{first_name|there}}, a note about {{company}}.';
    });
    plan = planView.parse((await call('GET', `${base()}/plan`)).json());
    expect(plan.blockers).toEqual([]);
    const stale = await call('POST', `${base()}/plan-approval`, {
      fingerprint: plan.fingerprint,
      revision: plan.revision - 1,
    });
    expect(stale.statusCode).toBe(409);
    const approved = await call('POST', `${base()}/plan-approval`, {
      fingerprint: plan.fingerprint,
      revision: plan.revision,
    });
    expect(approved.statusCode, approved.body).toBe(200);
    expect((await draft('ana')).steps.every((s) => s.state === 'approved')).toBe(true);

    await enroll(['di']);
    plan = planView.parse((await call('GET', `${base()}/plan`)).json());
    expect(plan.approved).toBeNull();
    expect(plan.staleApproval).toBe(true);
    expect((await draft('di')).steps.every((s) => s.state !== 'approved')).toBe(true);
    expect((await draft('ana')).steps.every((s) => s.state !== 'approved')).toBe(true);
  });

  it('runs the pre-launch checks and schedule preview without writing anything or creating work', async () => {
    const counts = async () =>
      admin<{ decisions: number; revisions: number; activity: number; jobs: number; campaigns: string }>(
        `select (select count(*)::int from coldoutbox.campaign_decisions) as decisions,
                (select count(*)::int from coldoutbox.campaign_revisions) as revisions,
                (select count(*)::int from coldoutbox.activity_events) as activity,
                (select count(*)::int from pgboss.job) as jobs,
                (select string_agg(change_seq::text || ':' || revision::text, ',') from coldoutbox.campaigns) as campaigns`,
      );
    const before = await counts();
    const checks = campaignChecks.parse((await call('GET', `${base()}/checks`)).json());
    expect(checks.eligibility.blocked).toBe(1);
    expect(checks.readiness.realReady).toBe(0);
    expect(checks.readiness.realReasons.join(' ')).toMatch(/OUTBOUND_SENDING=off/);
    const res = await call('GET', `${base()}/schedule-load`);
    expect(res.statusCode, res.body).toBe(200);
    const load = scheduleLoad.parse(res.json());
    // Only eligible people are planned; held and blocked people are counted apart.
    expect(load.recipients.mailbox).toHaveLength(checks.eligibility.eligible);
    expect(load.notEligible).toBe(checks.eligibility.held + checks.eligibility.blocked);
    expect(await counts()).toEqual(before);
  });

  it('has no simulation route', async () => {
    for (const payload of [{}, { scope: 'eligible' }, { scope: 'approved' }]) {
      const res = await call('POST', `${base()}/simulate`, payload);
      expect(res.statusCode, res.body).toBe(404);
    }
  });

  it('shows people per mailbox by the actual assignment, for the current choice, matching the checks', async () => {
    const [second] = await admin<{ id: string }>(
      `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated)
       values ($1, 'google', 'second@ours.test', 'second@ours.test', 'ours.test', $2, true) returning id`,
      [owner.ws, owner.userId],
    );
    const ids = [mailboxId, second?.id ?? ''];
    await save((s) => {
      s.senders.mailboxIds = ids;
    });
    const checks = campaignChecks.parse((await call('GET', `${base()}/checks`)).json());
    const people = checks.eligibility.eligible + checks.eligibility.held + checks.eligibility.blocked;
    expect(people).toBeGreaterThan(0);
    const split = senderDistribution.parse(
      (await call('GET', `${base()}/sender-distribution?mailboxIds=${ids.join(',')}`)).json(),
    );
    expect(split.total).toBe(people);
    // Exactly what step 6 shows for each mailbox, never an estimated split.
    expect(split.mailboxes.map((m) => [m.id, m.email, m.recipients])).toEqual(
      checks.senders.map((m) => [m.id, m.email, m.recipients]),
    );
    expect(split.mailboxes.reduce((a, m) => a + m.recipients, 0)).toBe(people);
    // Equal: the two mailboxes differ by at most one person, the first chosen taking the remainder.
    expect(split.mailboxes.map((m) => m.recipients)).toEqual([Math.ceil(people / 2), Math.floor(people / 2)]);
    // A person who already has a campaign message (here: from before equal assignment) keeps that mailbox,
    // in the checks, the recipient list and the distribution alike.
    const listed = async () =>
      recipientPage.parse((await call('GET', `${base()}/recipients`)).json()).rows.find((r) => r.leadId === leads.ana);
    const balanced = (await listed())?.sender?.id;
    const other = ids.find((id) => id !== balanced) ?? '';
    const [otherBox] = await admin<{ email: string }>(`select email from coldoutbox.mailboxes where id = $1`, [other]);
    await admin(
      `insert into coldoutbox.send_intents (workspace_id, kind, campaign_id, lead_id, step, mailbox_id, sender_email,
         sender_domain, recipient_email, email_hash, subject, body, fingerprint, status, reason, simulated)
       values ($1, 'campaign', $2, $3, 'initial', $4, $5, 'ours.test', 'ana@client.test', $6, 'Hi', 'Hello', $7,
               'cancelled', 'test', true)`,
      [owner.ws, campaignId, leads.ana, other, otherBox?.email, 'e'.repeat(64), 'f'.repeat(64)],
    );
    expect((await listed())?.sender?.id).toBe(other);
    const kept = senderDistribution.parse(
      (await call('GET', `${base()}/sender-distribution?mailboxIds=${ids.join(',')}`)).json(),
    );
    expect(kept.mailboxes.reduce((a, m) => a + m.recipients, 0)).toBe(people);
    expect(kept.unassigned).toBe(0);
    // Their mailbox is left out of the choice: they are counted as not assigned, never moved.
    const without = senderDistribution.parse(
      (await call('GET', `${base()}/sender-distribution?mailboxIds=${balanced ?? ''}`)).json(),
    );
    expect(without.total).toBe(people);
    expect(without.unassigned).toBe(1);
    expect(without.mailboxes.map((m) => m.recipients)).toEqual([people - 1]);
    await admin(`delete from coldoutbox.send_intents where campaign_id = $1`, [campaignId]);
    // An unsaved single choice: everyone on that mailbox; nothing saved changes.
    const one = senderDistribution.parse(
      (await call('GET', `${base()}/sender-distribution?mailboxIds=${second?.id ?? ''}`)).json(),
    );
    expect(one.mailboxes).toEqual([
      { id: second?.id, email: 'second@ours.test', domain: 'ours.test', recipients: people, websiteLink: null },
    ]);
    expect((await detail()).settings.senders.mailboxIds).toEqual(ids);
    // A mailbox that is not in this workspace is named as removed, and bad input is refused.
    const unknown = senderDistribution.parse(
      (await call('GET', `${base()}/sender-distribution?mailboxIds=${crypto.randomUUID()}`)).json(),
    );
    expect(unknown.mailboxes[0]?.email).toBeNull();
    expect((await call('GET', `${base()}/sender-distribution?mailboxIds=not-a-mailbox`)).statusCode).toBe(422);
    await save((s) => {
      s.senders.mailboxIds = [mailboxId];
    });
  });

  it('refuses every read and change from another workspace', async () => {
    const url = `/api/v1/workspaces/${owner.ws}/campaigns/${campaignId}`;
    for (const [method, path, payload] of [
      ['GET', url, undefined],
      ['GET', `${url}/checks`, undefined],
      ['GET', `${url}/sender-distribution?mailboxIds=${mailboxId}`, undefined],
      ['GET', `${url}/drafts/${leads.ana ?? ''}`, undefined],
      ['GET', `${url}/plan`, undefined],
      ['GET', `${url}/schedule-load`, undefined],
      ['POST', `${url}/plan-approval`, { fingerprint: 'a'.repeat(64), revision: 1 }],
      [
        'POST',
        `${url}/drafts/${leads.ana ?? ''}/initial/decision`,
        { decision: 'approved', fingerprint: 'a'.repeat(64) },
      ],
    ] as const) {
      const res = await call(method, path, payload, other);
      expect(res.statusCode, `${method} ${path}`).toBe(404);
    }
    // Their own workspace shows nothing of it, even when they name the campaign.
    const own = await call('GET', `/api/v1/workspaces/${other.ws}/campaigns`, undefined, other);
    expect(own.json<{ campaigns: unknown[] }>().campaigns).toEqual([]);
    const named = await call('GET', `/api/v1/workspaces/${other.ws}/campaigns/${campaignId}`, undefined, other);
    expect(named.statusCode).toBe(404);
  });
});
