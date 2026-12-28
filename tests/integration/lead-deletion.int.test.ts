/**
 * Lead deletion (Recycle Bin) on real PostgreSQL with the simulated Gmail
 * provider and synthetic leads: deleting previews and then stops exactly what
 * has not been handed to the provider (campaign steps cancelled, manual emails
 * held), never claims to stop a message already being submitted, keeps
 * suppressions, conversations and memberships, and restoring restarts nothing.
 * Imports and hand-adding never duplicate or change a deleted lead; Archive and
 * Recycle Bin stay separate; roles and workspaces are enforced on the server.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  bulkResult,
  campaignDetail,
  draftView,
  invitationAccepted,
  createdInvitation,
  leadDetail,
  type CampaignDetail,
} from '@coldoutbox/contracts';
import { createMailProviders } from '@coldoutbox/providers';
import { insertIntents, leadRemovedBeforeSubmit, withDbContext } from '@coldoutbox/db';
import { afterMailboxSync, dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { importFile, launchWorker, queryLeads } from '../support/leads-harness.ts';
import {
  followCallback,
  mailEnv,
  settingsFor,
  startSimulator,
  syncDeps,
  syncUntilIdle,
  testKeys,
} from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let sim: MailSimulator;
let h: ApiHarness;
let worker: RunningWorker;
let deps: DispatchDeps;
type Who = { browser: TestBrowser; ws: string; userId: string; email: string };
let owner: Who;
let other: Who;
let mailboxId = '';
let campaignId = '';
const SENDER = 'sender@ours.test';
const leads: Record<string, string> = {};

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown, who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const ws = (path: string, who = owner) => `/api/v1/workspaces/${who.ws}${path}`;
const base = () => ws(`/campaigns/${campaignId}`);

async function signIn(label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const identity = syntheticIdentity(label);
  const signed = await browser.signIn(h.keys, identity);
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId, email: identity.email };
}

async function detail(): Promise<CampaignDetail> {
  return campaignDetail.parse((await call('GET', base())).json());
}

const intentOf = async (name: string, step: string) => {
  const [row] = await admin<{ id: string; status: string; reason: string | null }>(
    `select id, status, reason from coldoutbox.send_intents where lead_id = $1 and step = $2`,
    [leads[name], step],
  );
  return row ?? { id: '', status: 'missing', reason: null };
};

/** Preview, then apply, a bulk change on exactly these leads. */
async function bulk(ids: string[], type: 'delete' | 'restore_deleted' | 'archive', who = owner) {
  const selection = { kind: 'ids', ids };
  const p = await call('POST', ws('/leads/bulk/preview', who), { selection, action: { type } }, who);
  if (p.statusCode !== 200) return { preview: null, status: p.statusCode, result: null };
  const preview = bulkResult.parse(p.json());
  const a = await call(
    'POST',
    ws('/leads/bulk', who),
    { selection, action: { type }, expectedMatched: preview.matched, selectionKey: preview.selectionKey },
    who,
  );
  return { preview, status: a.statusCode, result: a.statusCode === 200 ? bulkResult.parse(a.json()) : null };
}

const lead = async (id: string, who = owner) =>
  leadDetail.parse((await call('GET', ws(`/leads/${id}`, who), undefined, who)).json());

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  sim.addMailbox('google', SENDER, { displayName: 'Sam Sender' });
  const env = mailEnv(sim, testKeys(), { OUTBOUND_SENDING: 'simulated' });
  h = await apiHarness(database.url, { env });
  worker = await launchWorker(database.url);
  owner = await signIn('delete-owner');
  other = await signIn('delete-other');

  const start = await call('POST', ws('/mailboxes/connect'), { provider: 'google', sending: true });
  expect(start.statusCode, start.body).toBe(200);
  sim.nextConsent = { account: SENDER };
  const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
  const back = new URL(consent.headers.get('location') ?? '');
  const connected = await followCallback(owner.browser, `${back.pathname}${back.search}`);
  mailboxId = connected.mailboxId ?? '';
  const settings = settingsFor(env);
  const providers = createMailProviders(settings);
  if (!providers) throw new Error('providers off');
  const s = syncDeps(h.db, h.boss, env);
  s.afterSync = (w, mb) => afterMailboxSync({ db: h.db, logger: silentLogger }, w, mb);
  deps = {
    db: h.db,
    boss: h.boss,
    providers,
    settings,
    logger: silentLogger,
    workerId: randomUUID(),
    publicOrigin: 'http://127.0.0.1:4310',
    sync: s,
  };
  await syncUntilIdle(deps.sync, owner.ws, mailboxId);

  for (const name of ['keep', 'gone', 'race', 'man']) {
    const res = await call('POST', ws('/leads'), {
      email: `${name}@${name}-co.test`,
      fields: { firstName: name.toUpperCase(), company: `${name} Co` },
    });
    expect(res.statusCode, res.body).toBe(201);
    leads[name] = res.json<{ id: string }>().id;
  }
  // Extra Information and a suppression that must survive deletion and restore.
  const g = await lead(leads.gone ?? '');
  const edit = await call('PATCH', ws(`/leads/${g.id}`), {
    version: g.version,
    customFields: { 'Technical Area': 'Data' },
  });
  expect(edit.statusCode, edit.body).toBe(200);

  const created = await call('POST', ws('/campaigns'), { name: 'Deletion test' });
  campaignId = campaignDetail.parse(created.json()).id;
  const d0 = await detail();
  const audience = await call('POST', `${base()}/audience`, {
    expectedRevision: d0.revision,
    addLeadIds: [leads.keep, leads.gone, leads.race],
  });
  expect(audience.statusCode, audience.body).toBe(200);
  const d = await detail();
  const next = structuredClone(d.settings);
  next.senders.mailboxIds = [mailboxId];
  next.sequence.followUps = 1;
  next.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note about {{company}}.' };
  next.sequence.followUp1 = { subject: '', body: 'Following up on my note.', delayDays: 1 };
  next.sequence.signature = 'Sam\nReply stop and I will not write again.';
  next.schedule = {
    ...next.schedule,
    timeZone: 'UTC',
    startDate: new Date().toISOString().slice(0, 10),
    endDate: null,
    days: [1, 2, 3, 4, 5, 6, 7],
    windowStart: '00:00',
    windowEnd: '23:59',
    excluded: [],
  };
  next.limits = { mailboxDaily: 200, domainDaily: 600, campaignDaily: 2000, companyDaily: 20 };
  expect((await call('PUT', base(), { expectedRevision: d.revision, name: d.name, settings: next })).statusCode).toBe(
    200,
  );
  expect(
    (
      await call('POST', `${base()}/permissions`, {
        allMissing: true,
        audienceDigest: (await call('GET', `${base()}/checks`)).json<{ permissionTargets: { digest: string } }>()
          .permissionTargets.digest,
        basis: 'assessed',
        reference: 'Synthetic',
      })
    ).statusCode,
  ).toBe(200);
  for (const name of ['keep', 'gone', 'race']) {
    for (const step of ['initial', 'follow_up_1']) {
      const dv = draftView.parse((await call('GET', `${base()}/drafts/${leads[name] ?? ''}`)).json());
      const st = dv.steps.find((x) => x.step === step);
      const res = await call('POST', `${base()}/drafts/${leads[name] ?? ''}/${step}/decision`, {
        decision: 'approved',
        fingerprint: st?.fingerprint,
      });
      expect(res.statusCode, res.body).toBe(200);
    }
  }
  const dl = await detail();
  const launch = await call('POST', `${base()}/launch`, { expectedRevision: dl.revision, confirmPeople: 3 });
  expect(launch.statusCode, launch.body).toBe(200);
});

afterAll(async () => {
  await worker.stop(10_000);
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('deleting leads', () => {
  it('previews what deleting stops, cancels unsent campaign steps, holds manual emails and sends nothing', async () => {
    // A confirmed manual email to the same address, not handed over yet.
    const [hash] = await admin<{ email_hash: string }>(`select email_hash from coldoutbox.leads where id = $1`, [
      leads.gone,
    ]);
    const [manualId] = await withDbContext(h.db, { workspaceId: owner.ws }, (tx) =>
      insertIntents(tx, owner.ws, [
        {
          kind: 'manual',
          operationKey: `test-${randomUUID()}`,
          requestedBy: owner.userId,
          mailboxId,
          senderEmail: SENDER,
          senderDomain: 'ours.test',
          recipientEmail: 'gone@gone-co.test',
          emailHash: hash?.email_hash ?? '',
          subject: 'A manual note',
          body: 'Hello by hand.',
          status: 'scheduled',
          dueAt: new Date(Date.now() + 3_600_000),
          simulated: true,
        },
      ]),
    );
    const { preview, result } = await bulk([leads.gone ?? ''], 'delete');
    expect(preview).toMatchObject({
      matched: 1,
      willChange: 1,
      impact: { campaigns: 1, runningCampaigns: 1, campaignMessages: 2, manualMessages: 1, inFlight: 0 },
    });
    expect(result).toMatchObject({ willChange: 1, stopped: { cancelled: 2, held: 1, inFlight: 0 } });
    expect(await intentOf('gone', 'initial')).toMatchObject({ status: 'cancelled', reason: 'lead_deleted' });
    expect(await intentOf('gone', 'follow_up_1')).toMatchObject({ status: 'cancelled', reason: 'lead_deleted' });
    const [manual] = await admin<{ status: string; reason: string }>(
      `select status, reason from coldoutbox.send_intents where id = $1`,
      [manualId],
    );
    expect(manual).toEqual({ status: 'held', reason: 'lead_deleted' });
    const before = sim.sent.length;
    expect(await dispatchIntent(deps, owner.ws, (await intentOf('gone', 'initial')).id)).toBe('skipped');
    expect(sim.sent.length).toBe(before);
  });

  it('keeps the deleted lead out of active leads and the Archive, and lists it in the Recycle Bin', async () => {
    const active = await queryLeads(owner.browser, owner.ws, {});
    expect(active.rows.map((r) => r.id)).not.toContain(leads.gone);
    expect((await queryLeads(owner.browser, owner.ws, { archived: 'only' })).rows.map((r) => r.id)).not.toContain(
      leads.gone,
    );
    const bin = await queryLeads(owner.browser, owner.ws, { archived: 'deleted' });
    expect(bin.rows.map((r) => r.id)).toEqual([leads.gone]);
    expect(bin.rows[0]).toMatchObject({ deleted: true, archived: true });
    const d = await lead(leads.gone ?? '');
    expect(d).toMatchObject({ deleted: true, customFields: { 'Technical Area': 'Data' } });
    // Read-only until restored.
    const edit = await call('PATCH', ws(`/leads/${d.id}`), { version: d.version, fields: { title: 'CEO' } });
    expect(edit.statusCode).toBe(409);
    // Archiving and archive-restore never touch it.
    expect((await bulk([d.id], 'archive')).preview?.willChange).toBe(0);
  });

  it('never duplicates or changes a deleted lead on import or by hand, and still records a refusal', async () => {
    const add = await call('POST', ws('/leads'), { email: 'GONE@gone-co.test', fields: { firstName: 'Again' } });
    expect(add.statusCode).toBe(409);
    expect(add.json<{ error: { code: string } }>().error.code).toBe('lead_in_recycle_bin');
    const done = await importFile(
      owner.browser,
      owner.ws,
      'Email,First Name,Job Title,Not Interested\ngone@gone-co.test,Changed,CEO,yes\nfresh@fresh-co.test,Fresh,CTO,\n',
      { name: 'reimport.csv' },
    );
    expect(done.summary).toMatchObject({ created: 1, updated: 0, unchanged: 1, suppressionsAdded: 1 });
    expect(done.summary?.flags.deleted_lead).toBe(1);
    const [count] = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.leads where workspace_id = $1 and email_key = 'gone@gone-co.test'`,
      [owner.ws],
    );
    expect(count?.n).toBe(1);
    const d = await lead(leads.gone ?? '');
    expect(d.fields.firstName).toBe('GONE');
    expect(d.fields.title).toBeNull();
    expect(d.suppressed).toBe(true);
  });

  it('restores everything as it was, keeps the suppression and restarts nothing', async () => {
    const { result } = await bulk([leads.gone ?? ''], 'restore_deleted');
    expect(result?.willChange).toBe(1);
    const d = await lead(leads.gone ?? '');
    expect(d).toMatchObject({ deleted: false, archived: false, suppressed: true });
    expect(d.customFields).toEqual({ 'Technical Area': 'Data' });
    expect(d.lists).toEqual([]);
    const [membership] = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.campaign_enrollments where lead_id = $1 and removed_at is null`,
      [leads.gone],
    );
    expect(membership?.n).toBe(1);
    expect(await intentOf('gone', 'initial')).toMatchObject({ status: 'cancelled', reason: 'lead_deleted' });
    const [manual] = await admin<{ status: string }>(
      `select status from coldoutbox.send_intents where kind = 'manual' and recipient_email = 'gone@gone-co.test'`,
    );
    expect(manual?.status).toBe('held');
  });

  it('a lead archived before deletion returns to the Archive', async () => {
    await bulk([leads.man ?? ''], 'archive');
    await bulk([leads.man ?? ''], 'delete');
    expect((await lead(leads.man ?? '')).deleted).toBe(true);
    await bulk([leads.man ?? ''], 'restore_deleted');
    expect(await lead(leads.man ?? '')).toMatchObject({ deleted: false, archived: true });
  });

  it('reports a message already being handed to the provider as in flight, never as stopped', async () => {
    const intent = await intentOf('race', 'initial');
    const gate = sim.hold('google', /\/messages\/send$/);
    const sending = dispatchIntent(deps, owner.ws, intent.id);
    await gate.reached;
    const { preview, result } = await bulk([leads.race ?? ''], 'delete');
    expect(preview?.impact?.inFlight).toBe(1);
    expect(result?.stopped).toMatchObject({ inFlight: 1 });
    gate.release();
    expect(await sending).toBe('accepted');
    // Its follow-up was not handed over, so it was stopped.
    expect(await intentOf('race', 'follow_up_1')).toMatchObject({ status: 'cancelled', reason: 'lead_deleted' });
  });

  it('rechecks the lead immediately before submission', async () => {
    const [row] = await admin<{ email_hash: string }>(`select email_hash from coldoutbox.leads where id = $1`, [
      leads.keep,
    ]);
    const created = new Date(Date.now() - 60_000).toISOString();
    const check = (kind: 'campaign' | 'manual', createdAt: string) =>
      withDbContext(h.db, { workspaceId: owner.ws }, (tx) =>
        leadRemovedBeforeSubmit(tx, {
          workspaceId: owner.ws,
          kind,
          leadId: leads.keep ?? null,
          emailHash: row?.email_hash ?? '',
          createdAt,
        }),
      );
    expect(await check('campaign', created)).toBe(false);
    await bulk([leads.keep ?? ''], 'delete');
    expect(await check('campaign', created)).toBe(true);
    expect(await check('manual', created)).toBe(true);
    // A manual email written after the deletion is a person's own new decision.
    expect(await check('manual', new Date(Date.now() + 60_000).toISOString())).toBe(false);
    await bulk([leads.keep ?? ''], 'restore_deleted');
  });
});

describe('permissions and workspaces', () => {
  it('refuses deletion to a reviewer and to another workspace', async () => {
    const reviewer = await signIn('delete-reviewer');
    const inv = await call('POST', ws('/invitations'), { email: reviewer.email, role: 'reviewer' });
    expect(inv.statusCode, inv.body).toBe(201);
    const accepted = await reviewer.browser.request('POST', '/api/v1/invitations/accept', {
      payload: { secret: createdInvitation.parse(inv.json()).secret },
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    reviewer.browser.csrfToken = invitationAccepted.parse(accepted.json()).session.csrfToken;
    const asReviewer = { ...reviewer, ws: owner.ws };
    const preview = await call(
      'POST',
      ws('/leads/bulk/preview'),
      { selection: { kind: 'ids', ids: [leads.keep] }, action: { type: 'delete' } },
      asReviewer,
    );
    expect(preview.statusCode).toBe(403);
    // Another workspace selecting this workspace's lead matches nothing, so nothing can change.
    const foreign = await bulk([leads.keep ?? ''], 'delete', other);
    expect(foreign.preview).toMatchObject({ matched: 0, willChange: 0 });
    expect(
      (
        await call(
          'POST',
          ws('/leads/bulk/preview'),
          { selection: { kind: 'ids', ids: [leads.keep] }, action: { type: 'delete' } },
          other,
        )
      ).statusCode,
    ).toBe(404);
    expect((await lead(leads.keep ?? '')).deleted).toBe(false);
    // Delete never applies to a whole filter, even through the API.
    const byFilter = await call('POST', ws('/leads/bulk/preview'), {
      selection: { kind: 'filter', filter: {} },
      action: { type: 'delete' },
    });
    expect(byFilter.statusCode).toBe(422);
  });
});
