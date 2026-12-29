/**
 * Sending patterns on real PostgreSQL with the mailbox provider double and synthetic leads only:
 * new campaigns default to the randomized pattern and older ones keep their fixed pace, the setting
 * persists and is validated, launch stores spread planned times, the worker enforces only the
 * pattern's minimum gap (not the legacy pace), a rolling limit defers to the exact moment it frees,
 * downtime re-plans the backlog once instead of sending it, uncertain messages are never touched,
 * follow-ups land in a free place after their eligible time, and other workspaces are refused.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { campaignDetail, draftView, scheduleLoad, type CampaignDetail } from '@coldoutbox/contracts';
import { assignSender, normalizeSettings } from '@coldoutbox/core';
import { claimDueIntentToken, placeMessage, recoverMailboxSchedule, withDbContext } from '@coldoutbox/db';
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
const MIN = 60_000;

let database: TestDatabase;
let sim: MailSimulator;
let h: ApiHarness;
let deps: DispatchDeps;
let owner: { browser: TestBrowser; ws: string; userId: string };
let other: { browser: TestBrowser; ws: string; userId: string };
let mailboxId = '';
let campaignId = '';
const SENDER = 'pattern-sender@ours.test';
const leads: string[] = [];

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const base = (id = campaignId) => `/api/v1/workspaces/${owner.ws}/campaigns/${id}`;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });

async function signIn(label: string) {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}
async function detail(id = campaignId): Promise<CampaignDetail> {
  const res = await call('GET', base(id));
  expect(res.statusCode, res.body).toBe(200);
  return campaignDetail.parse(res.json());
}
async function save(mutate: (s: CampaignDetail['settings']) => void, id = campaignId) {
  const d = await detail(id);
  const next = structuredClone(d.settings);
  mutate(next);
  return call('PUT', base(id), { expectedRevision: d.revision, name: d.name, settings: next });
}
async function createCampaign(name: string): Promise<string> {
  const created = await call('POST', `/api/v1/workspaces/${owner.ws}/campaigns`, { name });
  expect(created.statusCode, created.body).toBe(201);
  return campaignDetail.parse(created.json()).id;
}
type IntentDb = {
  id: string;
  lead_id: string;
  step: string;
  status: string;
  reason: string | null;
  due_at: string | null;
  reserved_at: string | null;
};
const intents = (step = 'initial') =>
  admin<IntentDb>(
    `select id, lead_id, step, status, reason, due_at::text as due_at, reserved_at::text as reserved_at
       from coldoutbox.send_intents where campaign_id = $1 and step = $2 order by due_at nulls last, id`,
    [campaignId, step],
  );
const gaps = (t: number[]) => t.slice(1).map((x, i) => x - (t[i] ?? 0));

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  sim.addMailbox('google', SENDER, { displayName: 'Pat Sender' });
  const env = mailEnv(sim, testKeys(), { OUTBOUND_SENDING: 'simulated' });
  h = await apiHarness(database.url, { env });
  owner = await signIn('pattern-owner');
  other = await signIn('pattern-other');
  const start = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
    payload: { provider: 'google', sending: true },
  });
  expect(start.statusCode, start.body).toBe(200);
  sim.nextConsent = { account: SENDER };
  const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
  const back = new URL(consent.headers.get('location') ?? '');
  const connected = await followCallback(owner.browser, `${back.pathname}${back.search}`);
  expect(connected.result).toBe('connected');
  mailboxId = connected.mailboxId ?? '';
  const providers = createMailProviders(settingsFor(env));
  if (!providers) throw new Error('providers off');
  const s = syncDeps(h.db, h.boss, env);
  s.afterSync = (ws, mb) => afterMailboxSync({ db: h.db, logger: silentLogger }, ws, mb);
  deps = {
    db: h.db,
    boss: h.boss,
    providers,
    settings: settingsFor(env),
    logger: silentLogger,
    workerId: randomUUID(),
    publicOrigin: 'http://127.0.0.1:4310',
    sync: s,
  };
  await syncUntilIdle(deps.sync, owner.ws, mailboxId);
  for (let i = 0; i < 8; i += 1) {
    const res = await call('POST', `/api/v1/workspaces/${owner.ws}/leads`, {
      email: `p${String(i)}@co${String(i)}-lead.test`,
      fields: { firstName: `P${String(i)}`, company: `Co ${String(i)}` },
    });
    expect(res.statusCode, res.body).toBe(201);
    leads.push(res.json<{ id: string }>().id);
  }
  campaignId = await createCampaign('Patterns');
}, 120_000);

afterAll(async () => {
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('settings', () => {
  it('starts new campaigns on the randomized pattern, persists a change and refuses invalid intervals', async () => {
    expect((await detail()).settings.pacing).toEqual({ pattern: 'randomized' });
    const fixed = await save((s) => (s.pacing = { pattern: 'fixed' }));
    expect(fixed.statusCode, fixed.body).toBe(200);
    expect((await detail()).settings.pacing).toEqual({ pattern: 'fixed' });
    const custom = await save((s) => (s.pacing = { pattern: 'custom', minMinutes: 10, maxMinutes: 20 }));
    expect(custom.statusCode, custom.body).toBe(200);
    expect((await detail()).settings.pacing).toEqual({ pattern: 'custom', minMinutes: 10, maxMinutes: 20 });
    // Below the two-minute floor, negative or not whole: refused, nothing saved.
    for (const bad of [{ minMinutes: 1 }, { minMinutes: -5 }, { maxMinutes: 2.5 }]) {
      const res = await save((s) => (s.pacing = { pattern: 'custom', minMinutes: 10, maxMinutes: 20, ...bad }));
      expect(res.statusCode).toBe(422);
    }
    // An inverted range saves as a draft but is a problem to fix before approval.
    const inverted = await save((s) => (s.pacing = { pattern: 'custom', minMinutes: 30, maxMinutes: 10 }));
    expect(inverted.statusCode, inverted.body).toBe(200);
    expect((await detail()).problems.some((p) => p.field === 'pacing')).toBe(true);
  });

  it('keeps a campaign saved without a pattern on the original fixed pace', async () => {
    const legacy = await createCampaign('Legacy pace');
    const res = await save((s) => (s.pacing = null), legacy);
    expect(res.statusCode, res.body).toBe(200);
    const d = await detail(legacy);
    expect(d.settings.pacing ?? null).toBeNull();
    expect('pacing' in normalizeSettings(d.settings)).toBe(false);
  });
});

describe('launch and worker', () => {
  beforeAll(async () => {
    const d0 = await detail();
    const audience = await call('POST', `${base()}/audience`, { expectedRevision: d0.revision, addLeadIds: leads });
    expect(audience.statusCode, audience.body).toBe(200);
    const saved = await save((s) => {
      s.senders.mailboxIds = [mailboxId];
      s.pacing = { pattern: 'randomized' };
      s.sequence.followUps = 1;
      s.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note about {{company}}.' };
      s.sequence.followUp1 = { subject: '', body: 'Following up on my note.', delayDays: 1 };
      s.sequence.signature = 'Pat\nReply stop and I will not write again.';
      s.schedule = {
        ...s.schedule,
        timeZone: 'UTC',
        startDate: new Date().toISOString().slice(0, 10),
        endDate: null,
        days: [1, 2, 3, 4, 5, 6, 7],
        windowStart: '00:00',
        windowEnd: '23:59',
        excluded: [],
      };
      s.limits = { mailboxDaily: 200, domainDaily: 600, campaignDaily: 2000, companyDaily: 20 };
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const permission = await call('POST', `${base()}/permissions`, {
      allMissing: true,
      audienceDigest: (await call('GET', `${base()}/checks`)).json<{ permissionTargets: { digest: string } }>()
        .permissionTargets.digest,
      basis: 'assessed',
      reference: 'Synthetic pattern test',
    });
    expect(permission.statusCode, permission.body).toBe(200);
    for (const lead of leads)
      for (const step of ['initial', 'follow_up_1']) {
        const dv = draftView.parse((await call('GET', `${base()}/drafts/${lead}`)).json());
        const st = dv.steps.find((x) => x.step === step);
        const res = await call('POST', `${base()}/drafts/${lead}/${step}/decision`, {
          decision: 'approved',
          fingerprint: st?.fingerprint,
        });
        expect(res.statusCode, res.body).toBe(200);
      }
  }, 120_000);

  it('shows what the preview plans from, and refuses another workspace', async () => {
    const res = await call('GET', `${base()}/schedule-load`);
    expect(res.statusCode, res.body).toBe(200);
    const load = scheduleLoad.parse(res.json());
    expect(load.recipients.mailbox).toHaveLength(8);
    expect(load.mailboxes.map((m) => m.id)).toEqual([mailboxId]);
    expect((await call('GET', `${base()}/schedule-load`, undefined, other)).statusCode).toBe(404);
  });

  it('stores spread, distinct planned times at launch', async () => {
    const before = Date.now();
    const d = await detail();
    const res = await call('POST', `${base()}/launch`, { expectedRevision: d.revision, confirmPeople: 8 });
    expect(res.statusCode, res.body).toBe(200);
    const rows = await intents();
    expect(rows.map((r) => r.status)).toEqual(Array(8).fill('scheduled'));
    const times = rows.map((r) => Date.parse(r.due_at ?? ''));
    expect(times.every((t) => t >= before - 1000)).toBe(true);
    expect(new Set(times).size).toBe(8);
    expect(Math.min(...gaps(times))).toBeGreaterThanOrEqual(2 * MIN - 1);
    // Not all at once: the randomized plan spreads them through what is left of the window.
    expect((times[7] ?? 0) - (times[0] ?? 0)).toBeGreaterThan(10 * MIN);
    expect((await intents('follow_up_1')).every((r) => r.status === 'waiting')).toBe(true);
  });

  it('re-plans an overdue backlog once after downtime instead of sending it, and leaves uncertain ones alone', async () => {
    const rows = await intents();
    const late = rows.slice(0, 6);
    const kept = rows[6];
    // Simulated downtime: six messages are long overdue. One more is uncertain and must never move.
    await admin(`update coldoutbox.send_intents set due_at = now() - interval '3 hours' where id = any($1::uuid[])`, [
      late.map((r) => r.id),
    ]);
    await admin(
      `update coldoutbox.send_schedule set due_at = now() - interval '3 hours' where intent_id = any($1::uuid[])`,
      [late.map((r) => r.id)],
    );
    await admin(
      `set session_replication_role = replica;
       update coldoutbox.send_intents set status = 'unknown', reserved_at = now() - interval '2 days', due_at = now() - interval '3 hours' where id = '${kept?.id ?? ''}';`,
    );
    const sentBefore = sim.sent.length;
    const outcomes = await Promise.all([
      dispatchIntent(deps, owner.ws, late[0]?.id ?? ''),
      dispatchIntent(deps, owner.ws, late[1]?.id ?? ''),
    ]);
    expect(outcomes).toEqual(['rescheduled', 'rescheduled']);
    expect(sim.sent.length).toBe(sentBefore);
    const now = Date.now();
    const after = await intents();
    const moved = after.filter((r) => late.some((l) => l.id === r.id));
    expect(moved.every((r) => r.status === 'scheduled' && Date.parse(r.due_at ?? '') >= now - 60_000)).toBe(true);
    const times = after
      .filter((r) => r.status === 'scheduled')
      .map((r) => Date.parse(r.due_at ?? ''))
      .sort((a, b) => a - b);
    expect(Math.min(...gaps(times))).toBeGreaterThanOrEqual(2 * MIN - 1);
    const uncertain = after.find((r) => r.id === kept?.id);
    expect(uncertain?.status).toBe('unknown');
    // The dispatch schedule agrees with the planned times.
    const armed = await admin<{ intent_id: string; due_at: string }>(
      `select intent_id, due_at::text as due_at from coldoutbox.send_schedule where intent_id = any($1::uuid[])`,
      [moved.map((r) => r.id)],
    );
    for (const a of armed) expect(a.due_at).toBe(moved.find((m) => m.id === a.intent_id)?.due_at);
    // Repeating the re-plan with the same clock changes nothing further.
    const fixedNow = Date.now();
    const settings = normalizeSettings((await detail()).settings);
    const run = () =>
      withDbContext(h.db, { workspaceId: owner.ws }, (tx) =>
        recoverMailboxSchedule(tx, {
          workspaceId: owner.ws,
          campaignId,
          mailboxId,
          settings,
          now: fixedNow,
          campaignAllowance: 2000,
          armed: true,
        }),
      );
    await run();
    expect((await run()).moved).toBe(0);
  });

  it('enforces only the pattern’s two-minute gap, not the legacy pace', async () => {
    const rows = (await intents()).filter((r) => r.status === 'scheduled');
    const [a, b] = rows;
    // They come due now (after the re-plan above they were spread later).
    await admin(`update coldoutbox.send_intents set due_at = now(), reason = null where id = any($1::uuid[])`, [
      [a?.id, b?.id],
    ]);
    expect(await dispatchIntent(deps, owner.ws, a?.id ?? '')).toBe('accepted');
    expect(await dispatchIntent(deps, owner.ws, b?.id ?? '')).toBe('rescheduled');
    const [first] = await admin<{ reserved_at: string }>(
      `select reserved_at::text as reserved_at from coldoutbox.send_intents where id = $1`,
      [a?.id],
    );
    const [second] = await admin<{ due_at: string; reason: string }>(
      `select due_at::text as due_at, reason from coldoutbox.send_intents where id = $1`,
      [b?.id],
    );
    expect(second?.reason).toBe('spacing');
    // The legacy pace for this window would be 7 minutes (1,439 / 200); the pattern's floor is 2.
    expect(Date.parse(second?.due_at ?? '') - Date.parse(first?.reserved_at ?? '')).toBe(2 * MIN);
  });

  it('defers a message held by a rolling limit to the moment the window frees, not a fixed half hour', async () => {
    const saved = await save((s) => (s.limits.mailboxDaily = 1));
    expect(saved.statusCode, saved.body).toBe(200);
    // Clear the spacing gap so only the daily limit applies.
    await admin(
      `set session_replication_role = replica;
       update coldoutbox.send_intents set reserved_at = reserved_at - interval '10 minutes' where reserved_at is not null and status <> 'unknown';`,
    );
    const [held] = (await intents()).filter((r) => r.status === 'scheduled');
    await admin(`update coldoutbox.send_intents set due_at = now(), reason = null where id = $1`, [held?.id]);
    expect(await dispatchIntent(deps, owner.ws, held?.id ?? '')).toBe('rescheduled');
    const [row] = await admin<{ due_at: string; reason: string }>(
      `select due_at::text as due_at, reason from coldoutbox.send_intents where id = $1`,
      [held?.id],
    );
    const [last] = await admin<{ at: string }>(
      `select max(reserved_at)::text as at from coldoutbox.send_intents where campaign_id = $1 and status <> 'unknown'`,
      [campaignId],
    );
    expect(row?.reason).toBe('limit_campaign_mailbox');
    const frees = Date.parse(last?.at ?? '') + 86_400_000;
    const due = Date.parse(row?.due_at ?? '');
    expect(due).toBeGreaterThanOrEqual(frees);
    // The window closes at 23:59, so a time in that last minute moves to the next opening.
    expect(due - frees).toBeLessThan(3 * MIN);
    const restore = await save((s) => (s.limits.mailboxDaily = 200));
    expect(restore.statusCode).toBe(200);
  });

  it('places the follow-up after its eligible time, clear of the mailbox’s other planned messages', async () => {
    await syncUntilIdle(deps.sync, owner.ws, mailboxId);
    const [sent] = await admin<{ lead_id: string; sent_at: string }>(
      `select lead_id, sent_at::text as sent_at from coldoutbox.send_intents where campaign_id = $1 and step = 'initial' and status = 'sent'`,
      [campaignId],
    );
    expect(sent).toBeDefined();
    const [follow] = await admin<{ id: string; status: string; due_at: string }>(
      `select id, status, due_at::text as due_at from coldoutbox.send_intents where campaign_id = $1 and step = 'follow_up_1' and lead_id = $2`,
      [campaignId, sent?.lead_id],
    );
    expect(follow?.status).toBe('scheduled');
    const due = Date.parse(follow?.due_at ?? '');
    expect(due).toBeGreaterThanOrEqual(Date.parse(sent?.sent_at ?? '') + 86_400_000 - 60_000);
    const others = await admin<{ due_at: string }>(
      `select due_at::text as due_at from coldoutbox.send_intents where mailbox_id = $1 and status = 'scheduled' and id <> $2`,
      [mailboxId, follow?.id],
    );
    expect(others.every((o) => Math.abs(Date.parse(o.due_at) - due) >= 2 * MIN)).toBe(true);
  });

  it('tells a second campaign that the mailbox is in use, without counting it as that campaign’s own', async () => {
    const second = await createCampaign('Second on the same mailbox');
    const res = await save((s) => (s.senders.mailboxIds = [mailboxId]), second);
    expect(res.statusCode, res.body).toBe(200);
    const load = scheduleLoad.parse((await call('GET', `${base(second)}/schedule-load`)).json());
    expect(load.shared.mailboxes[0]?.campaigns.map((c) => c.id)).toEqual([campaignId]);
    expect(load.shared.mailboxes[0]?.days.reduce((a, b) => a + b.n, 0)).toBeGreaterThan(0);
    expect(load.own.mailboxes).toEqual([]);
  });
});

describe('reliability: claims, shared mailboxes, long horizons and long recovery', () => {
  const SECOND = 'pattern-second@ours.test';
  let mailbox2 = '';
  let c2 = '';
  const c2leads: string[] = [];
  const intentsOf = (campaign: string) =>
    admin<IntentDb & { mailbox_id: string }>(
      `select id, lead_id, step, status, reason, due_at::text as due_at, reserved_at::text as reserved_at, mailbox_id
         from coldoutbox.send_intents where campaign_id = $1 order by due_at nulls last, id`,
      [campaign],
    );
  const one = async (id: string) =>
    (
      await admin<IntentDb>(
        `select id, lead_id, step, status, reason, due_at::text as due_at, reserved_at::text as reserved_at
           from coldoutbox.send_intents where id = $1`,
        [id],
      )
    )[0];
  const makeDue = (ids: string[], at = 'now()') =>
    admin(`update coldoutbox.send_intents set due_at = ${at}, reason = null where id = any($1::uuid[])`, [ids]);
  const arm = (ids: string[], at = 'now()') =>
    admin(
      `insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
       select id, workspace_id, ${at} from coldoutbox.send_intents where id = any($1::uuid[])
       on conflict (intent_id) do update set due_at = excluded.due_at`,
      [ids],
    );
  const clearSpacing = (minutes: number) =>
    admin(
      `set session_replication_role = replica;
       update coldoutbox.send_intents set reserved_at = reserved_at - interval '${String(minutes)} minutes' where reserved_at is not null;`,
    );
  const claim = (id: string) =>
    withDbContext(h.db, { workspaceId: owner.ws }, (tx) => claimDueIntentToken(tx, owner.ws, id, 120));

  beforeAll(async () => {
    sim.addMailbox('google', SECOND, { displayName: 'Second Sender' });
    const start = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
      payload: { provider: 'google', sending: true },
    });
    sim.nextConsent = { account: SECOND };
    const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
    const back = new URL(consent.headers.get('location') ?? '');
    const connected = await followCallback(owner.browser, `${back.pathname}${back.search}`);
    expect(connected.result).toBe('connected');
    mailbox2 = connected.mailboxId ?? '';
    await syncUntilIdle(deps.sync, owner.ws, mailbox2);
    const created: string[] = [];
    for (let i = 0; i < 16; i += 1) {
      const res = await call('POST', `/api/v1/workspaces/${owner.ws}/leads`, {
        email: `q${String(i)}@qco${String(i)}-lead.test`,
        fields: { firstName: `Q${String(i)}`, company: `Q Co ${String(i)}` },
      });
      expect(res.statusCode, res.body).toBe(201);
      created.push(res.json<{ id: string }>().id);
    }
    c2 = await createCampaign('Custom thirty');
    // Two people on the first mailbox and one on the second, chosen with the same stable assignment the server uses.
    const on = (k: number) => created.filter((id) => assignSender(c2, id, [mailboxId, mailbox2]) === k);
    c2leads.push(...on(0).slice(0, 2), ...on(1).slice(0, 1));
    expect(c2leads).toHaveLength(3);
    const d0 = await detail(c2);
    expect(
      (await call('POST', `${base(c2)}/audience`, { expectedRevision: d0.revision, addLeadIds: c2leads })).statusCode,
    ).toBe(200);
    const saved = await save((s) => {
      s.senders.mailboxIds = [mailboxId, mailbox2];
      s.pacing = { pattern: 'custom', minMinutes: 30, maxMinutes: 40 };
      s.sequence.followUps = 0;
      s.sequence.initial = { subject: 'Hi {{first_name}}', body: 'Hi {{first_name}}, about {{company}}.' };
      s.sequence.signature = 'Q\nReply stop and I will not write again.';
      s.schedule = {
        ...s.schedule,
        timeZone: 'UTC',
        startDate: new Date().toISOString().slice(0, 10),
        endDate: null,
        days: [1, 2, 3, 4, 5, 6, 7],
        windowStart: '00:00',
        windowEnd: '23:59',
        excluded: [],
      };
      s.limits = { mailboxDaily: 200, domainDaily: 600, campaignDaily: 2000, companyDaily: 20 };
    }, c2);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(
      (
        await call('POST', `${base(c2)}/permissions`, {
          allMissing: true,
          audienceDigest: (await call('GET', `${base(c2)}/checks`)).json<{ permissionTargets: { digest: string } }>()
            .permissionTargets.digest,
          basis: 'assessed',
          reference: 'Synthetic',
        })
      ).statusCode,
    ).toBe(200);
    for (const lead of c2leads) {
      const dv = draftView.parse((await call('GET', `${base(c2)}/drafts/${lead}`)).json());
      const st = dv.steps.find((x) => x.step === 'initial');
      const res = await call('POST', `${base(c2)}/drafts/${lead}/initial/decision`, {
        decision: 'approved',
        fingerprint: st?.fingerprint,
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    const d = await detail(c2);
    const launch = await call('POST', `${base(c2)}/launch`, { expectedRevision: d.revision, confirmPeople: 3 });
    expect(launch.statusCode, launch.body).toBe(200);
  }, 120_000);

  it('keeps a custom interval to its own campaign and only the shared gap between campaigns', async () => {
    await clearSpacing(60);
    const mine = (await intentsOf(c2)).filter((r) => r.status === 'scheduled');
    const onFirst = mine.filter((r) => r.mailbox_id === mailboxId);
    const onSecond = mine.filter((r) => r.mailbox_id === mailbox2);
    expect(onFirst.length).toBeGreaterThanOrEqual(2);
    expect(onSecond.length).toBeGreaterThanOrEqual(1);
    const [x1, x2] = onFirst;
    const [y1] = onSecond;
    const z1 = (await intents()).find((r) => r.status === 'scheduled');
    await makeDue([x1?.id ?? '', x2?.id ?? '', y1?.id ?? '', z1?.id ?? '']);
    expect(await dispatchIntent(deps, owner.ws, x1?.id ?? '')).toBe('accepted');
    // Another mailbox on the same domain is not held by the first mailbox's gap.
    expect(await dispatchIntent(deps, owner.ws, y1?.id ?? '')).toBe('accepted');
    // The randomized campaign keeps the shared two minutes after the custom campaign's message, not 30.
    expect(await dispatchIntent(deps, owner.ws, z1?.id ?? '')).toBe('rescheduled');
    const x1row = await one(x1?.id ?? '');
    const z1row = await one(z1?.id ?? '');
    expect(z1row?.reason).toBe('spacing');
    expect(Date.parse(z1row?.due_at ?? '') - Date.parse(x1row?.reserved_at ?? '')).toBe(2 * MIN);
    // Three minutes later it goes out; the custom campaign's own next message keeps its 30 minutes.
    await clearSpacing(3);
    await makeDue([z1?.id ?? '', x2?.id ?? '']);
    expect(await dispatchIntent(deps, owner.ws, z1?.id ?? '')).toBe('accepted');
    expect(await dispatchIntent(deps, owner.ws, x2?.id ?? '')).toBe('rescheduled');
    const x2row = await one(x2?.id ?? '');
    const x1after = await one(x1?.id ?? '');
    expect(x2row?.reason).toBe('spacing');
    expect(Date.parse(x2row?.due_at ?? '') - Date.parse(x1after?.reserved_at ?? '')).toBe(30 * MIN);
  });

  it('coordinates with other campaigns’ planned messages months ahead, not only for 31 days', async () => {
    const [far] = (await intents()).filter((r) => r.status === 'scheduled');
    await admin(`update coldoutbox.send_intents set due_at = now() + interval '120 days' where id = $1`, [far?.id]);
    const farRow = await one(far?.id ?? '');
    const farAt = Date.parse(farRow?.due_at ?? '');
    const res = await call('GET', `${base(c2)}/schedule-load?timeZone=UTC`);
    expect(res.statusCode, res.body).toBe(200);
    const load = scheduleLoad.parse(res.json());
    const date = new Date(farAt).toISOString().slice(0, 10);
    expect(load.shared.mailboxes.find((m) => m.id === mailboxId)?.days.some((d) => d.date === date)).toBe(true);
    // Placing one of the custom campaign's messages that day keeps clear of the other campaign's time there.
    const c2settings = normalizeSettings((await detail(c2)).settings);
    const [own] = (await intentsOf(c2)).filter((r) => r.status === 'scheduled' && r.mailbox_id === mailboxId);
    const placed = await withDbContext(h.db, { workspaceId: owner.ws }, (tx) =>
      placeMessage(tx, {
        workspaceId: owner.ws,
        campaignId: c2,
        intentId: own?.id ?? '',
        mailboxId,
        settings: c2settings,
        notBefore: farAt - MIN,
        campaignAllowance: 2000,
      }),
    );
    expect(placed).not.toBeNull();
    expect(placed?.pending).toBe(false);
    expect(Math.abs((placed?.at ?? 0) - farAt)).toBeGreaterThanOrEqual(2 * MIN);
    expect(placed?.at ?? 0).toBeGreaterThanOrEqual(farAt - MIN);
  });

  it('lets only the current claim decide: a stale claim after a re-plan or an expired lease changes nothing', async () => {
    await clearSpacing(60);
    const [p, q, r] = (await intents()).filter((x) => x.status === 'scheduled');
    // Two workers claim two overdue messages; whichever runs first re-plans the mailbox.
    await makeDue([p?.id ?? '', q?.id ?? ''], "now() - interval '2 hours'");
    await arm([p?.id ?? '', q?.id ?? ''], "now() - interval '2 hours'");
    const tp = await claim(p?.id ?? '');
    const tq = await claim(q?.id ?? '');
    expect(tp).not.toBeNull();
    expect(tq).not.toBeNull();
    const sent = sim.sent.length;
    const outcomes = await Promise.all([
      dispatchIntent(deps, owner.ws, p?.id ?? '', tp ?? ''),
      dispatchIntent(deps, owner.ws, q?.id ?? '', tq ?? ''),
    ]);
    expect([...outcomes].sort()).toEqual(['rescheduled', 'skipped']);
    expect(sim.sent.length).toBe(sent);
    const now = Date.now();
    for (const x of [p, q]) {
      const row = await one(x?.id ?? '');
      expect(row?.status).toBe('scheduled');
      expect(Date.parse(row?.due_at ?? '')).toBeGreaterThan(now - 60_000);
      const [armed] = await admin<{ due_at: string }>(
        `select due_at::text as due_at from coldoutbox.send_schedule where intent_id = $1`,
        [x?.id],
      );
      expect(armed?.due_at).toBe(row?.due_at);
    }
    // A worker that crashed or stalled: its lease expires, another worker claims, and the old claim is refused.
    await makeDue([r?.id ?? '']);
    await arm([r?.id ?? ''], "now() - interval '1 second'");
    const stale = await claim(r?.id ?? '');
    await arm([r?.id ?? ''], "now() - interval '1 second'");
    const fresh = await claim(r?.id ?? '');
    expect(stale).not.toBe(fresh);
    expect(await dispatchIntent(deps, owner.ws, r?.id ?? '', stale ?? '')).toBe('skipped');
    expect(sim.sent.length).toBe(sent);
    expect(await dispatchIntent(deps, owner.ws, r?.id ?? '', fresh ?? '')).toBe('accepted');
    expect(await dispatchIntent(deps, owner.ws, r?.id ?? '', fresh ?? '')).toBe('skipped');
    expect(sim.sent.length).toBe(sent + 1);
  });

  it('recovers a long backlog in durable chunks, continues from the worker, and holds what the end date stops', async () => {
    // Settle what earlier tests left accepted first. Otherwise a later sync (which the worker runs before a
    // follow-up) confirms those messages mid-test and legitimately schedules their follow-ups, and the set
    // of scheduled messages grows depending on which parked message happens to sort first by its ID.
    await syncUntilIdle(deps.sync, owner.ws, mailboxId);
    expect(
      await admin(`select id from coldoutbox.send_intents where mailbox_id = $1 and status = 'accepted'`, [mailboxId]),
    ).toEqual([]);
    // One clock for the whole test, so a run across UTC midnight cannot shift "today" and "tomorrow".
    const t0 = Date.now();
    const today = new Date(t0).toISOString().slice(0, 10);
    const limited = await save((s) => (s.limits.mailboxDaily = 1));
    expect(limited.statusCode, limited.body).toBe(200);
    const settings = normalizeSettings((await detail()).settings);
    const before = (await intentsOf(campaignId)).filter((x) => x.status === 'scheduled');
    expect(before.length).toBeGreaterThanOrEqual(3);
    await makeDue(
      before.map((x) => x.id),
      "now() - interval '2 hours'",
    );
    const run = (now: number, chunkPeriods: number) =>
      withDbContext(h.db, { workspaceId: owner.ws }, (tx) =>
        recoverMailboxSchedule(tx, {
          workspaceId: owner.ws,
          campaignId,
          mailboxId,
          settings,
          now,
          campaignAllowance: 2000,
          armed: true,
          chunkPeriods,
        }),
      );
    // Today already used this campaign's one a day, so the first one-day chunk carries everything onward.
    const first = await run(t0, 1);
    expect(first.moved).toBe(before.length);
    const rows = (await intentsOf(campaignId)).filter((x) => x.status === 'scheduled');
    const parked = rows.filter((x) => x.reason === 'replan_pending');
    // At most today's one; everything else waits, in order, at tomorrow's opening.
    expect(rows.filter((x) => x.reason === 'replanned').length).toBeLessThanOrEqual(1);
    expect(parked).toHaveLength(first.pending);
    expect(parked.length).toBeGreaterThanOrEqual(before.length - 1);
    const tomorrow = Date.parse(`${new Date(t0 + 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`);
    expect(parked.every((x) => Date.parse(x.due_at ?? '') >= tomorrow)).toBe(true);
    // A restart repeating the same run changes nothing.
    expect((await run(t0, 1)).moved).toBe(0);
    // The worker reaching that opening continues the re-plan: one a day, the rest parked further on.
    const at = Date.parse(parked[0]?.due_at ?? '');
    const sent = sim.sent.length;
    const later = { ...deps, now: () => at };
    expect(['rescheduled', 'skipped']).toContain(await dispatchIntent(later, owner.ws, parked[0]?.id ?? ''));
    expect(sim.sent.length).toBe(sent);
    const second = await run(at, 2);
    const after = (await intentsOf(campaignId)).filter((x) => x.status === 'scheduled');
    expect(after.map((x) => x.id).sort()).toEqual(before.map((x) => x.id).sort());
    const days = new Map<string, number>();
    for (const x of after.filter((y) => y.reason === 'replanned')) {
      const d = (x.due_at ?? '').slice(0, 10);
      days.set(d, (days.get(d) ?? 0) + 1);
    }
    expect(Math.max(...days.values())).toBeLessThanOrEqual(1);
    expect(second.ended).toBe(0);
    // The end date arrives first: what is left is held as schedule_ended, nothing is lost or sent.
    const ending = await save((s) => (s.schedule.endDate = today));
    expect(ending.statusCode, ending.body).toBe(200);
    const ended = await withDbContext(h.db, { workspaceId: owner.ws }, async (tx) =>
      recoverMailboxSchedule(tx, {
        workspaceId: owner.ws,
        campaignId,
        mailboxId,
        settings: normalizeSettings((await detail()).settings),
        now: tomorrow + 3_600_000,
        campaignAllowance: 2000,
        armed: true,
      }),
    );
    expect(ended.ended).toBe(before.length);
    const held = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_intents
        where campaign_id = $1 and mailbox_id = $2 and status = 'held' and reason = 'schedule_ended'`,
      [campaignId, mailboxId],
    );
    expect(held[0]?.n).toBeGreaterThanOrEqual(before.length);
    const armed = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_schedule where intent_id = any($1::uuid[])`,
      [before.map((x) => x.id)],
    );
    expect(armed[0]?.n).toBe(0);
    expect(sim.sent.length).toBe(sent);
    expect((await one(before[0]?.id ?? ''))?.status).toBe('held');
  });
});
