/**
 * Optional outreach resumption after a restore from the Recycle Bin, on real PostgreSQL with the
 * simulated Gmail provider and synthetic leads. Restoring alone resumes nothing. The review lists only
 * the steps deleting the lead cancelled, with when each could go out or why not; the person chooses
 * steps one by one and each becomes a new intent linked to the cancelled one. Nothing sent is sent
 * again, Follow-up 2 never goes before Follow-up 1, repeated and concurrent requests write once, and
 * opt-outs, bounces, replies, changed approvals, paused or stopped campaigns, the emergency stop, the
 * end date and the limits are all respected. No background worker runs: every dispatch is explicit.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  bulkResult,
  campaignDetail,
  draftView,
  outreachResumeResult,
  outreachResumeView,
  type CampaignDetail,
  type OutreachResumeView,
} from '@coldoutbox/contracts';
import { createMailProviders } from '@coldoutbox/providers';
import { afterMailboxSync, dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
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

const cluster = inject('testCluster');
const DAY = 86_400_000;

let database: TestDatabase;
let sim: MailSimulator;
let h: ApiHarness;
let deps: DispatchDeps;
type Who = { browser: TestBrowser; ws: string; userId: string };
let owner: Who;
let other: Who;
let mailboxId = '';
let campaignId = '';
const SENDER = 'resume-sender@ours.test';
// 'keep' is never deleted: its open work keeps the campaign running (with nothing open, it completes).
const NAMES = ['fresh', 'mid', 'optout', 'replied', 'bounced', 'gate', 'race', 'keep'] as const;
type Name = (typeof NAMES)[number];
const leads = {} as Record<Name, string>;
const address = (n: Name) => `${n}@${n}-co.test`;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const ws = (path: string, who = owner) => `/api/v1/workspaces/${who.ws}${path}`;
const base = () => ws(`/campaigns/${campaignId}`);
const reviewUrl = (n: Name, who = owner) => ws(`/leads/${leads[n]}/outreach-resume`, who);

async function signIn(label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}
const runState = async () =>
  (await admin<{ run_state: string }>(`select run_state from coldoutbox.campaigns where id = $1`, [campaignId]))[0]
    ?.run_state;
const detail = async (): Promise<CampaignDetail> => campaignDetail.parse((await call('GET', base())).json());

async function bulk(names: Name[], type: 'delete' | 'restore_deleted' | 'do_not_contact') {
  const selection = { kind: 'ids', ids: names.map((n) => leads[n]) };
  const p = await call('POST', ws('/leads/bulk/preview'), { selection, action: { type } });
  expect(p.statusCode, p.body).toBe(200);
  const preview = bulkResult.parse(p.json());
  const a = await call('POST', ws('/leads/bulk'), {
    selection,
    action: { type },
    expectedMatched: preview.matched,
    selectionKey: preview.selectionKey,
  });
  expect(a.statusCode, a.body).toBe(200);
}

async function review(n: Name): Promise<OutreachResumeView> {
  const res = await call('GET', reviewUrl(n));
  expect(res.statusCode, res.body).toBe(200);
  return outreachResumeView.parse(res.json());
}
const resume = (n: Name, intentIds: string[]) => call('POST', reviewUrl(n), { intentIds });

type Row = {
  id: string;
  step: string;
  status: string;
  reason: string | null;
  due_at: string | null;
  sent_at: string | null;
  replaces_intent_id: string | null;
};
const rowsOf = (n: Name) =>
  admin<Row>(
    `select id, step, status, reason, due_at::text as due_at, sent_at::text as sent_at, replaces_intent_id
       from coldoutbox.send_intents where lead_id = $1 and kind = 'campaign'
      order by case step when 'initial' then 0 when 'follow_up_1' then 1 else 2 end, created_at`,
    [leads[n]],
  );
const sentTo = (n: Name) => sim.sent.filter((m) => JSON.stringify(m).includes(address(n))).length;
const clearSpacing = () =>
  admin(`set session_replication_role = replica;
    update coldoutbox.send_intents set reserved_at = reserved_at - interval '1 day' where reserved_at is not null;`);
const makeDue = (id: string) =>
  admin(`update coldoutbox.send_intents set due_at = now(), reason = null where id = $1`, [id]);

/** Send a person's initial email now and confirm it from the Sent folder, which schedules Follow-up 1. */
async function sendInitial(n: Name) {
  const [initial] = await rowsOf(n);
  await clearSpacing();
  await makeDue(initial?.id ?? '');
  expect(await dispatchIntent(deps, owner.ws, initial?.id ?? '')).toBe('accepted');
  await syncUntilIdle(deps.sync, owner.ws, mailboxId);
  expect((await rowsOf(n))[0]?.status).toBe('sent');
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  sim.addMailbox('google', SENDER, { displayName: 'Rae Sender' });
  const env = mailEnv(sim, testKeys(), { OUTBOUND_SENDING: 'simulated' });
  h = await apiHarness(database.url, { env });
  owner = await signIn('resume-owner');
  other = await signIn('resume-other');
  const start = await call('POST', ws('/mailboxes/connect'), { provider: 'google', sending: true });
  expect(start.statusCode, start.body).toBe(200);
  sim.nextConsent = { account: SENDER };
  const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
  const back = new URL(consent.headers.get('location') ?? '');
  mailboxId = (await followCallback(owner.browser, `${back.pathname}${back.search}`)).mailboxId ?? '';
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
  for (const n of NAMES) {
    const res = await call('POST', ws('/leads'), {
      email: address(n),
      fields: { firstName: n.toUpperCase(), company: `${n} Co` },
    });
    expect(res.statusCode, res.body).toBe(201);
    leads[n] = res.json<{ id: string }>().id;
  }
  const created = await call('POST', ws('/campaigns'), { name: 'Resume test' });
  campaignId = campaignDetail.parse(created.json()).id;
  const d0 = await detail();
  expect(
    (await call('POST', `${base()}/audience`, { expectedRevision: d0.revision, addLeadIds: Object.values(leads) }))
      .statusCode,
  ).toBe(200);
  const d = await detail();
  const next = structuredClone(d.settings);
  next.senders.mailboxIds = [mailboxId];
  next.pacing = { pattern: 'randomized' };
  next.sequence.followUps = 2;
  next.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note about {{company}}.' };
  next.sequence.followUp1 = { subject: '', body: 'Following up on my note.', delayDays: 1 };
  next.sequence.followUp2 = { subject: '', body: 'One last note from me.', delayDays: 3 };
  next.sequence.signature = 'Rae\nReply stop and I will not write again.';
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
  for (const n of NAMES)
    for (const step of ['initial', 'follow_up_1', 'follow_up_2']) {
      const dv = draftView.parse((await call('GET', `${base()}/drafts/${leads[n]}`)).json());
      const st = dv.steps.find((x) => x.step === step);
      const res = await call('POST', `${base()}/drafts/${leads[n]}/${step}/decision`, {
        decision: 'approved',
        fingerprint: st?.fingerprint,
      });
      expect(res.statusCode, res.body).toBe(200);
    }
  const dl = await detail();
  const launch = await call('POST', `${base()}/launch`, { expectedRevision: dl.revision, confirmPeople: NAMES.length });
  expect(launch.statusCode, launch.body).toBe(200);
  // Mon / Tue / Fri: the initial email went out on Monday, Follow-up 1 was due on Tuesday (deleted then).
  for (const n of ['mid', 'replied', 'bounced'] as const) await sendInitial(n);
  await admin(
    `set session_replication_role = replica;
     update coldoutbox.send_intents set sent_at = sent_at - interval '2 days', accepted_at = accepted_at - interval '2 days',
            reserved_at = reserved_at - interval '2 days', submitted_at = submitted_at - interval '2 days'
      where lead_id = '${leads.mid}' and step = 'initial';`,
  );
  await bulk(['fresh', 'mid', 'optout', 'replied', 'bounced', 'gate', 'race'], 'delete');
}, 180_000);

afterAll(async () => {
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('reviewing what could resume', () => {
  it('restoring alone resumes nothing; a lead still in the Recycle Bin cannot resume', async () => {
    const still = await review('gate');
    expect(still.deleted).toBe(true);
    expect(still.campaigns[0]?.reasons).toContain('The lead is still in the Recycle Bin. Restore it first.');
    expect(still.campaigns[0]?.steps.every((s) => !s.resumable)).toBe(true);
    const refused = await resume('gate', [still.campaigns[0]?.steps[0]?.intentId ?? '']);
    expect(refused.statusCode).toBe(409);
    await bulk(['fresh', 'mid', 'optout', 'replied', 'bounced', 'race'], 'restore_deleted');
    for (const n of ['fresh', 'mid'] as const)
      expect((await rowsOf(n)).filter((r) => r.status !== 'sent').every((r) => r.status === 'cancelled')).toBe(true);
  });

  it('lists only the steps deleting cancelled, with the campaign, mailbox, history and earliest times', async () => {
    const before = Date.now();
    const fresh = await review('fresh');
    expect(fresh.deleted).toBe(false);
    const [c] = fresh.campaigns;
    expect(c).toMatchObject({
      campaignId,
      name: 'Resume test',
      runState: 'running',
      statusText: 'Running',
      mailbox: { id: mailboxId, email: SENDER },
      sent: 0,
      lastContactedAt: null,
      reasons: [],
    });
    expect(c?.steps.map((s) => s.step)).toEqual(['initial', 'follow_up_1', 'follow_up_2']);
    const [initial, f1, f2] = c?.steps ?? [];
    expect(initial).toMatchObject({ resumable: true, needs: null, reasons: [] });
    expect(Date.parse(initial?.earliestAt ?? '')).toBeGreaterThanOrEqual(before - 1000);
    // Follow-ups never get a time of their own before the step they follow.
    expect(f1).toMatchObject({ resumable: true, needs: initial?.intentId, earliestAt: null });
    expect(f2).toMatchObject({ resumable: true, needs: f1?.intentId, earliestAt: null });
    expect(f2?.earliestText).toMatch(/Only together with Follow-up 1: 3 days after it is sent/);

    // The initial email that went out on Monday is not offered again; Follow-up 1 is due from now, not Tuesday.
    const mid = (await review('mid')).campaigns[0];
    expect(mid?.sent).toBe(1);
    const sentAt = Date.parse(mid?.lastContactedAt ?? '');
    expect(sentAt).toBeLessThan(before - DAY);
    expect(mid?.steps.map((s) => s.step)).toEqual(['follow_up_1', 'follow_up_2']);
    const m1 = mid?.steps[0];
    expect(m1).toMatchObject({ resumable: true, needs: null });
    expect(Date.parse(m1?.earliestAt ?? '')).toBeGreaterThanOrEqual(Math.max(before - 1000, sentAt + DAY - 60_000));
    expect(mid?.steps[1]).toMatchObject({ needs: m1?.intentId, earliestAt: null });
  });

  it('refuses another workspace', async () => {
    expect((await call('GET', reviewUrl('fresh'), undefined, other)).statusCode).toBe(404);
    const steps = (await review('fresh')).campaigns[0]?.steps.map((s) => s.intentId) ?? [];
    expect((await call('POST', reviewUrl('fresh'), { intentIds: steps }, other)).statusCode).toBe(404);
    expect((await rowsOf('fresh')).every((r) => r.replaces_intent_id === null)).toBe(true);
  });
});

describe('resuming chosen steps', () => {
  it('resumes only what is chosen, as linked replacements, and never sends the initial email again', async () => {
    const [f1, f2] = (await review('mid')).campaigns[0]?.steps ?? [];
    // Follow-up 2 alone would go before Follow-up 1: refused, nothing written.
    const alone = await resume('mid', [f2?.intentId ?? '']);
    expect(alone.statusCode).toBe(409);
    expect(alone.json<{ error: { message: string } }>().error.message).toMatch(/choose the step before it too/);
    const ok = await resume('mid', [f1?.intentId ?? '']);
    expect(ok.statusCode, ok.body).toBe(200);
    const result = outreachResumeResult.parse(ok.json());
    expect(result.already).toEqual([]);
    expect(result.resumed).toHaveLength(1);
    expect(result.resumed[0]).toMatchObject({ intentId: f1?.intentId, step: 'follow_up_1', status: 'scheduled' });
    const rows = await rowsOf('mid');
    // History kept: the cancelled step stays cancelled, its replacement links to it; Follow-up 2 stays cancelled.
    expect(rows.map((r) => [r.step, r.status, r.reason])).toEqual([
      ['initial', 'sent', null],
      ['follow_up_1', 'cancelled', 'lead_deleted'],
      ['follow_up_1', 'scheduled', null],
      ['follow_up_2', 'cancelled', 'lead_deleted'],
    ]);
    const replacement = rows[2];
    expect(replacement?.replaces_intent_id).toBe(f1?.intentId);
    expect(replacement?.id).toBe(result.resumed[0]?.replacementId);
    const [armed] = await admin<{ due_at: string }>(
      `select due_at::text as due_at from coldoutbox.send_schedule where intent_id = $1`,
      [replacement?.id],
    );
    expect(armed?.due_at).toBe(replacement?.due_at);
    // Recorded in the lead's and the campaign's history.
    const [event] = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.activity_events where action = 'campaign.outreach_resumed' and subject_id = $1`,
      [campaignId],
    );
    expect(event?.n).toBe(1);
    // Asking again changes nothing.
    const again = outreachResumeResult.parse((await resume('mid', [f1?.intentId ?? ''])).json());
    expect(again).toEqual({ resumed: [], already: [f1?.intentId] });
    expect(await rowsOf('mid')).toHaveLength(4);

    // It goes out through the worker's usual checks, in the same thread, and only once.
    const sent = sentTo('mid');
    await clearSpacing();
    await makeDue(replacement?.id ?? '');
    expect(await dispatchIntent(deps, owner.ws, replacement?.id ?? '')).toBe('accepted');
    expect(sentTo('mid')).toBe(sent + 1);
    await syncUntilIdle(deps.sync, owner.ws, mailboxId);
    // Follow-up 2 was not chosen, so it stays cancelled; it can be chosen now, no earlier than 3 days after.
    expect((await rowsOf('mid')).find((r) => r.step === 'follow_up_2')?.status).toBe('cancelled');
    const after = (await review('mid')).campaigns[0];
    const fu1Sent = Date.parse(
      (await rowsOf('mid')).find((r) => r.status === 'sent' && r.step === 'follow_up_1')?.sent_at ?? '',
    );
    expect(after?.steps.map((s) => s.step)).toEqual(['follow_up_2']);
    expect(Date.parse(after?.steps[0]?.earliestAt ?? '')).toBeGreaterThanOrEqual(fu1Sent + 3 * DAY - 60_000);
    expect(after?.sent).toBe(2);
  });

  it('writes once under concurrent requests and keeps follow-ups waiting for the step before', async () => {
    const ids = (await review('fresh')).campaigns[0]?.steps.map((s) => s.intentId) ?? [];
    const [a, b] = await Promise.all([resume('fresh', ids), resume('fresh', ids)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const ra = outreachResumeResult.parse(a.json());
    const rb = outreachResumeResult.parse(b.json());
    expect(ra.resumed.length + rb.resumed.length).toBe(3);
    expect([...ra.already, ...rb.already].sort()).toEqual(
      [...(ra.resumed.length === 0 ? ids : []), ...(rb.resumed.length === 0 ? ids : [])].sort(),
    );
    const rows = await rowsOf('fresh');
    const live = rows.filter((r) => r.replaces_intent_id !== null);
    expect(live.map((r) => [r.step, r.status])).toEqual([
      ['initial', 'scheduled'],
      ['follow_up_1', 'waiting'],
      ['follow_up_2', 'waiting'],
    ]);
    // The database itself never holds two live intents for one step.
    const [dupes] = await admin<{ n: number }>(
      `select count(*)::int as n from (select 1 from coldoutbox.send_intents where kind = 'campaign' and status <> 'cancelled'
         group by campaign_id, lead_id, step having count(*) > 1) x`,
    );
    expect(dupes?.n).toBe(0);
    await expect(
      admin(
        `insert into coldoutbox.send_intents (workspace_id, kind, campaign_id, lead_id, step, mailbox_id, sender_email,
           sender_domain, recipient_email, email_hash, subject, body, fingerprint, status, simulated, replaces_intent_id)
         select workspace_id, kind, campaign_id, lead_id, step, mailbox_id, sender_email, sender_domain, recipient_email,
           email_hash, subject, body, fingerprint, 'waiting', simulated, id from coldoutbox.send_intents where id = $1`,
        [rows.find((r) => r.step === 'initial' && r.status === 'cancelled')?.id],
      ),
    ).rejects.toThrow(/duplicate key/);
  });
});

describe('what never resumes', () => {
  it('refuses an opted-out, bounced or replying person, and a step whose approval changed', async () => {
    await bulk(['optout'], 'do_not_contact');
    sim.bounce(SENDER, address('bounced'));
    sim.leadReplies(SENDER, address('replied'), 'Thanks, not now.');
    await syncUntilIdle(deps.sync, owner.ws, mailboxId);
    const dv = draftView.parse((await call('GET', `${base()}/drafts/${leads.race}`)).json());
    const rejected = await call('POST', `${base()}/drafts/${leads.race}/initial/decision`, {
      decision: 'rejected',
      fingerprint: dv.steps.find((x) => x.step === 'initial')?.fingerprint,
      note: 'Not right for them',
    });
    expect(rejected.statusCode, rejected.body).toBe(200);
    const expectations: [Name, RegExp][] = [
      ['optout', /Do not contact/],
      ['bounced', /Do not contact/],
      ['replied', /replied in this campaign/],
      ['race', /not approved as it stands now/],
    ];
    for (const [n, why] of expectations) {
      const c = (await review(n)).campaigns[0];
      const all = [...(c?.reasons ?? []), ...(c?.steps.flatMap((s) => s.reasons) ?? [])];
      expect(all.join(' ')).toMatch(why);
      const first = c?.steps[0];
      expect(first?.resumable).toBe(false);
      const res = await resume(n, [first?.intentId ?? '']);
      expect(res.statusCode, `${n}: ${res.body}`).toBe(409);
      expect((await rowsOf(n)).some((r) => r.replaces_intent_id !== null)).toBe(false);
    }
  });

  it('never resumes into a paused campaign, during an emergency stop or after the end date', async () => {
    await bulk(['gate'], 'restore_deleted');
    const step = (await review('gate')).campaigns[0]?.steps[0];
    expect(step?.resumable).toBe(true);
    // Paused: refused, and the campaign stays paused.
    expect((await call('POST', `${base()}/sending/pause`, {})).statusCode).toBe(200);
    expect((await review('gate')).campaigns[0]?.reasons.join(' ')).toMatch(/paused/);
    expect((await resume('gate', [step?.intentId ?? ''])).statusCode).toBe(409);
    expect(await runState()).toBe('paused');
    expect((await call('POST', `${base()}/sending/resume`, {})).statusCode).toBe(200);
    // The emergency stop.
    expect((await call('POST', ws('/sending/stop'), {})).statusCode).toBe(200);
    expect((await review('gate')).campaigns[0]?.reasons.join(' ')).toMatch(/emergency stop/);
    expect((await resume('gate', [step?.intentId ?? ''])).statusCode).toBe(409);
    expect((await call('POST', ws('/sending/resume'), { confirm: true })).statusCode).toBe(200);
    // The end date has passed.
    const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);
    await admin(
      `update coldoutbox.campaigns set settings = jsonb_set(jsonb_set(settings, '{schedule,startDate}', to_jsonb($2::text)),
         '{schedule,endDate}', to_jsonb($2::text)) where id = $1`,
      [campaignId, yesterday],
    );
    const ended = (await review('gate')).campaigns[0]?.steps[0];
    expect(ended).toMatchObject({ resumable: false, earliestAt: null });
    expect(ended?.reasons.join(' ')).toMatch(/schedule has ended/);
    expect((await resume('gate', [step?.intentId ?? ''])).statusCode).toBe(409);
    await admin(
      `update coldoutbox.campaigns set settings = jsonb_set(jsonb_set(settings, '{schedule,startDate}', to_jsonb($2::text)),
         '{schedule,endDate}', 'null'::jsonb) where id = $1`,
      [campaignId, new Date().toISOString().slice(0, 10)],
    );
    expect((await rowsOf('gate')).some((r) => r.replaces_intent_id !== null)).toBe(false);
  });

  it('keeps the limits: a resumed email under a reached workspace limit waits and sends nothing', async () => {
    expect((await call('PUT', ws('/sending/limit'), { dailyLimit: 0 })).statusCode).toBe(200);
    const step = (await review('gate')).campaigns[0]?.steps[0];
    const ok = outreachResumeResult.parse((await resume('gate', [step?.intentId ?? ''])).json());
    const id = ok.resumed[0]?.replacementId ?? '';
    const sent = sim.sent.length;
    await clearSpacing();
    await makeDue(id);
    expect(await dispatchIntent(deps, owner.ws, id)).not.toBe('accepted');
    expect(sim.sent.length).toBe(sent);
    expect((await call('PUT', ws('/sending/limit'), { dailyLimit: 200 })).statusCode).toBe(200);
  });

  it('a lead deleted again stops its resumed steps; once restored they can be chosen again, still once', async () => {
    const replacement = (await rowsOf('fresh')).find((r) => r.step === 'initial' && r.replaces_intent_id !== null);
    await bulk(['fresh'], 'delete');
    expect((await rowsOf('fresh')).find((r) => r.id === replacement?.id)).toMatchObject({
      status: 'cancelled',
      reason: 'lead_deleted',
    });
    const sent = sim.sent.length;
    await admin(`update coldoutbox.send_intents set due_at = now() where id = $1`, [replacement?.id]);
    expect(await dispatchIntent(deps, owner.ws, replacement?.id ?? '')).not.toBe('accepted');
    expect(sim.sent.length).toBe(sent);
    await bulk(['fresh'], 'restore_deleted');
    const steps = (await review('fresh')).campaigns[0]?.steps ?? [];
    expect(steps[0]?.intentId).toBe(replacement?.id);
    const ok = outreachResumeResult.parse((await resume('fresh', [steps[0]?.intentId ?? ''])).json());
    expect(ok.resumed).toHaveLength(1);
    const live = (await rowsOf('fresh')).filter((r) => r.step === 'initial' && r.status !== 'cancelled');
    expect(live).toHaveLength(1);
    expect(live[0]?.replaces_intent_id).toBe(replacement?.id);
  });

  it('never restarts a stopped campaign', async () => {
    await bulk(['gate'], 'delete');
    await bulk(['gate'], 'restore_deleted');
    expect((await call('POST', `${base()}/sending/cancel`, {})).statusCode).toBe(200);
    const c = (await review('gate')).campaigns[0];
    expect(c?.runState).toBe('cancelled');
    expect(c?.reasons.join(' ')).toMatch(/stopped/);
    const res = await resume('gate', [c?.steps[0]?.intentId ?? '']);
    expect(res.statusCode).toBe(409);
    expect(await runState()).toBe('cancelled');
  });
});
