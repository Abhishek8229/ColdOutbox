/**
 * S06 dispatch on real PostgreSQL with the mailbox provider double and
 * synthetic leads: two workers claiming one message submit it once, the
 * emergency stop parks everything and survives as committed state, a lost
 * provider response is held as uncertain and never resent (and is reconciled
 * from the Sent folder by its Message-ID), a crash during submission becomes
 * uncertain, an edit after launch holds the message for approval, a reply
 * cancels the follow-up, a follow-up stays in the original thread with the
 * original mailbox, and another workspace is refused every read and action.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { campaignDetail, campaignRun, draftView, type CampaignDetail } from '@coldoutbox/contracts';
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

let database: TestDatabase;
let sim: MailSimulator;
let h: ApiHarness;
let env: Record<string, string>;
let deps: DispatchDeps;
let owner: { browser: TestBrowser; ws: string; userId: string };
let other: { browser: TestBrowser; ws: string; userId: string };
let mailboxId = '';
let campaignId = '';
const SENDER = 'sender@ours.test';
const leads: Record<string, string> = {};

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const base = () => `/api/v1/workspaces/${owner.ws}/campaigns/${campaignId}`;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });

async function signIn(label: string) {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

async function detail(): Promise<CampaignDetail> {
  const res = await call('GET', base());
  expect(res.statusCode, res.body).toBe(200);
  return campaignDetail.parse(res.json());
}

async function approveAll(name: string) {
  for (const step of ['initial', 'follow_up_1']) {
    const d = draftView.parse((await call('GET', `${base()}/drafts/${leads[name] ?? ''}`)).json());
    const s = d.steps.find((x) => x.step === step);
    const res = await call('POST', `${base()}/drafts/${leads[name] ?? ''}/${step}/decision`, {
      decision: 'approved',
      fingerprint: s?.fingerprint,
    });
    expect(res.statusCode, res.body).toBe(200);
  }
}

const intentOf = async (name: string, step: string) => {
  const [row] = await admin<{ id: string; status: string; reason: string | null; internet_message_id: string | null }>(
    `select id, status, reason, internet_message_id from coldoutbox.send_intents where lead_id = $1 and step = $2`,
    [leads[name], step],
  );
  if (!row) throw new Error(`no intent for ${name} ${step}`);
  return row;
};

/** Move earlier reservations out of the rolling 24-hour window, as if a day had passed (test clock only). */
const aDayLater = () =>
  admin(
    `set session_replication_role = replica;
     update coldoutbox.send_intents set reserved_at = reserved_at - interval '2 days' where reserved_at is not null;
     update coldoutbox.send_intents set sent_at = sent_at - interval '2 days' where sent_at is not null;`,
  );

const sync = async () => {
  await syncUntilIdle(deps.sync, owner.ws, mailboxId);
};

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  sim.addMailbox('google', SENDER, { displayName: 'Sam Sender' });
  env = mailEnv(sim, testKeys(), { OUTBOUND_SENDING: 'simulated' });
  h = await apiHarness(database.url, { env });
  owner = await signIn('dispatch-owner');
  other = await signIn('dispatch-other');

  // Connect the mailbox with send permission, as an owner choosing Allow sending does.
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

  const settings = settingsFor(env);
  const providers = createMailProviders(settings);
  if (!providers) throw new Error('providers off');
  const s = syncDeps(h.db, h.boss, env);
  s.afterSync = (ws, mb) => afterMailboxSync({ db: h.db, logger: silentLogger }, ws, mb);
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
  await sync();

  for (const [name, company] of [
    ['ana', 'Alpha Co'],
    ['bo', 'Beta Co'],
    ['cy', 'Gamma Co'],
    ['di', 'Delta Co'],
    ['ed', 'Epsilon Co'],
  ] as const) {
    const res = await call('POST', `/api/v1/workspaces/${owner.ws}/leads`, {
      email: `${name}@${company.split(' ')[0]?.toLowerCase() ?? 'x'}-lead.test`,
      fields: { firstName: name.toUpperCase(), company },
    });
    expect(res.statusCode, res.body).toBe(201);
    leads[name] = res.json<{ id: string }>().id;
  }

  const created = await call('POST', `/api/v1/workspaces/${owner.ws}/campaigns`, { name: 'Dispatch test' });
  campaignId = campaignDetail.parse(created.json()).id;
  const d0 = await detail();
  const audience = await call('POST', `${base()}/audience`, {
    expectedRevision: d0.revision,
    addLeadIds: Object.values(leads),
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
  const saved = await call('PUT', base(), { expectedRevision: d.revision, name: d.name, settings: next });
  expect(saved.statusCode, saved.body).toBe(200);
  const permission = await call('POST', `${base()}/permissions`, {
    allMissing: true,
    audienceDigest: (await call('GET', `${base()}/checks`)).json<{ permissionTargets: { digest: string } }>()
      .permissionTargets.digest,
    basis: 'assessed',
    reference: 'Synthetic dispatch test',
  });
  expect(permission.statusCode, permission.body).toBe(200);
  for (const name of Object.keys(leads)) await approveAll(name);
});

afterAll(async () => {
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('launch', () => {
  it('launches only the confirmed number of eligible, approved people, and nothing for another workspace', async () => {
    const run = campaignRun.parse((await call('GET', `${base()}/sending`)).json());
    expect(run.readiness.blockers).toEqual([]);
    expect(run.readiness.ready).toBe(5);
    const d = await detail();
    // A different number than the one on screen refuses the launch.
    const stale = await call('POST', `${base()}/launch`, { expectedRevision: d.revision, confirmPeople: 4 });
    expect(stale.statusCode).toBe(409);
    // Another workspace cannot see or launch it.
    expect((await call('GET', `${base()}/sending`, undefined, other)).statusCode).toBe(404);
    const foreign = await call('POST', `${base()}/launch`, { expectedRevision: d.revision, confirmPeople: 5 }, other);
    expect(foreign.statusCode).toBe(404);
    const res = await call('POST', `${base()}/launch`, { expectedRevision: d.revision, confirmPeople: 5 });
    expect(res.statusCode, res.body).toBe(200);
    const rows = await admin<{ step: string; status: string }>(
      `select step, status from coldoutbox.send_intents where campaign_id = $1`,
      [campaignId],
    );
    expect(rows.filter((r) => r.step === 'initial' && r.status === 'scheduled')).toHaveLength(5);
    expect(rows.filter((r) => r.step === 'follow_up_1' && r.status === 'waiting')).toHaveLength(5);
    const claims = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.outreach_claims where campaign_id = $1 and released_at is null`,
      [campaignId],
    );
    expect(claims[0]?.n).toBe(5);
  });
});

describe('dispatch', () => {
  it('submits a message once when two workers claim it at the same time', async () => {
    const ana = await intentOf('ana', 'initial');
    const outcomes = await Promise.all([
      dispatchIntent(deps, owner.ws, ana.id),
      dispatchIntent(deps, owner.ws, ana.id),
    ]);
    expect(outcomes.filter((o) => o === 'accepted')).toHaveLength(1);
    expect(sim.sent.filter((m) => m.to.startsWith('ana@'))).toHaveLength(1);
    const attempts = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_attempts where intent_id = $1`,
      [ana.id],
    );
    expect(attempts[0]?.n).toBe(1);
    // The plain stop line is added and no tracking header is present.
    const sent = sim.sent.find((m) => m.to.startsWith('ana@'));
    expect(sent?.text).toContain('reply "stop"');
    expect(Object.keys(sent?.headers ?? {}).filter((k) => /track|x-campaign|x-recipient/i.test(k))).toEqual([]);
  });

  it('keeps everything parked while the emergency stop is on, and in another workspace too it changes nothing', async () => {
    await aDayLater();
    const foreignStop = await call('POST', `/api/v1/workspaces/${owner.ws}/sending/stop`, {}, other);
    expect(foreignStop.statusCode).toBe(404);
    const stop = await call('POST', `/api/v1/workspaces/${owner.ws}/sending/stop`, { note: 'Checking a report' });
    expect(stop.statusCode, stop.body).toBe(200);
    const armed = await admin<{ n: number }>(
      // Watchdogs of messages already handed over stay; nothing that could still be sent is armed.
      `select count(*)::int as n from coldoutbox.send_schedule s
         join coldoutbox.send_intents i on i.id = s.intent_id
        where s.workspace_id = $1 and i.status not in ('submitting', 'accepted')`,
      [owner.ws],
    );
    expect(armed[0]?.n).toBe(0);
    const before = sim.sent.length;
    const bo = await intentOf('bo', 'initial');
    expect(await dispatchIntent(deps, owner.ws, bo.id)).toBe('parked');
    expect(sim.sent.length).toBe(before);
    // The stop is committed state, not memory: a fresh read still sees it.
    const [state] = await admin<{ stopped: boolean }>(
      `select stopped_at is not null as stopped from coldoutbox.workspace_sending where workspace_id = $1`,
      [owner.ws],
    );
    expect(state?.stopped).toBe(true);
    const resume = await call('POST', `/api/v1/workspaces/${owner.ws}/sending/resume`, { confirm: true });
    expect(resume.statusCode, resume.body).toBe(200);
    expect(resume.json<{ rearmed: number }>().rearmed).toBeGreaterThan(0);
  });

  it('holds a lost provider response as uncertain, never resends it, and reconciles it from the Sent folder', async () => {
    await aDayLater();
    const bo = await intentOf('bo', 'initial');
    sim.loseSendResponses = 1;
    expect(await dispatchIntent(deps, owner.ws, bo.id)).toBe('uncertain');
    expect(sim.sent.filter((m) => m.to.startsWith('bo@'))).toHaveLength(1);
    expect((await intentOf('bo', 'initial')).status).toBe('unknown');
    await aDayLater();
    expect(await dispatchIntent(deps, owner.ws, bo.id)).toBe('skipped');
    expect(sim.sent.filter((m) => m.to.startsWith('bo@'))).toHaveLength(1);
    expect((await intentOf('bo', 'follow_up_1')).status).toBe('held');
    // The provider did take it: sync finds it by its Message-ID and the outcome is settled.
    await sync();
    expect((await intentOf('bo', 'initial')).status).toBe('sent');
    const notes = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.notifications where workspace_id = $1 and kind = 'send_uncertain'`,
      [owner.ws],
    );
    expect(notes[0]?.n).toBe(1);
  });

  it('turns a submission without a recorded outcome (a crash) into uncertain', async () => {
    const ed = await intentOf('ed', 'initial');
    await admin(
      `update coldoutbox.send_intents set status = 'submitting', submitted_at = now() - interval '10 minutes',
              reserved_at = now() - interval '10 minutes' where id = $1`,
      [ed.id],
    );
    const before = sim.sent.length;
    expect(await dispatchIntent(deps, owner.ws, ed.id)).toBe('uncertain');
    expect(sim.sent.length).toBe(before);
    expect((await intentOf('ed', 'initial')).status).toBe('unknown');
  });

  it('holds a message whose draft changed after approval', async () => {
    await aDayLater();
    const cy = await intentOf('cy', 'initial');
    const d = draftView.parse((await call('GET', `${base()}/drafts/${leads.cy ?? ''}`)).json());
    const s = d.steps.find((x) => x.step === 'initial');
    const edit = await call('POST', `${base()}/drafts/${leads.cy ?? ''}/initial/edit`, {
      fingerprint: s?.fingerprint,
      subject: 'Hello CY',
      body: 'Hi CY, a changed note. Reply stop and I will not write again.',
    });
    expect(edit.statusCode, edit.body).toBe(200);
    const before = sim.sent.length;
    expect(await dispatchIntent(deps, owner.ws, cy.id)).toBe('held');
    expect(sim.sent.length).toBe(before);
    expect((await intentOf('cy', 'initial')).reason).toBe('approval_changed');
  });

  it('confirms a sent step from the Sent folder, then follows up in the same thread from the same mailbox', async () => {
    await sync();
    expect((await intentOf('ana', 'initial')).status).toBe('sent');
    const follow = await intentOf('ana', 'follow_up_1');
    expect(follow.status).toBe('scheduled');
    await aDayLater();
    expect(await dispatchIntent(deps, owner.ws, follow.id)).toBe('accepted');
    const [first, second] = sim.sent.filter((m) => m.to.startsWith('ana@'));
    expect(second?.mailbox).toBe(SENDER);
    expect(second?.threadId).toBe(first?.threadId);
    expect(second?.inReplyTo).toBe(first?.messageId);
    expect(second?.subject).toBe(`Re: ${first?.subject ?? ''}`);
    expect(second?.to).toBe(first?.to);
  });

  it('cancels the follow-up when the person replies before it goes out', async () => {
    await aDayLater();
    const di = await intentOf('di', 'initial');
    expect(await dispatchIntent(deps, owner.ws, di.id)).toBe('accepted');
    await sync();
    expect((await intentOf('di', 'follow_up_1')).status).toBe('scheduled');
    sim.leadReplies(SENDER, 'di@delta-lead.test', 'Thanks, let us talk next week.');
    await sync();
    const follow = await intentOf('di', 'follow_up_1');
    expect(follow.status).toBe('cancelled');
    expect(follow.reason).toBe('replied');
    await aDayLater();
    const before = sim.sent.length;
    expect(await dispatchIntent(deps, owner.ws, follow.id)).toBe('skipped');
    expect(sim.sent.length).toBe(before);
  });

  it('honours a one-click opt-out by POST only, without a login, and blocks the address', async () => {
    const sent = sim.sent.find((m) => m.to.startsWith('ana@'));
    const header = sent?.headers['list-unsubscribe'] ?? '';
    expect(sent?.headers['list-unsubscribe-post']).toBe('List-Unsubscribe=One-Click');
    const path = new URL(header.replace(/[<>]/g, '')).pathname;
    expect(path).toMatch(/^\/api\/v1\/opt-out\/[A-Za-z0-9_-]{20,}$/);
    const blocked = () =>
      admin<{ n: number }>(
        `select count(*)::int as n from coldoutbox.suppressions s join coldoutbox.leads l
            on l.workspace_id = s.workspace_id and l.email_hash = s.email_hash
          where l.id = $1 and s.withdrawn_at is null and s.reason = 'recipient_request'`,
        [leads.ana],
      );
    const stranger = new TestBrowser(h.app);
    const page = await stranger.request('GET', path);
    expect(page.statusCode).toBe(200);
    expect((await blocked())[0]?.n).toBe(0);
    const post = await h.app.inject({
      method: 'POST',
      url: path,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'List-Unsubscribe=One-Click',
    });
    expect(post.statusCode, post.body).toBe(200);
    expect((await blocked())[0]?.n).toBe(1);
  });

  it('sends a placement test through Microsoft Graph only to an authorized test address', async () => {
    sim.addMailbox('microsoft', 'box@ms-ours.test', { displayName: 'MS Box' });
    const start = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
      payload: { provider: 'microsoft', sending: true },
    });
    expect(start.statusCode, start.body).toBe(200);
    sim.nextConsent = { account: 'box@ms-ours.test' };
    const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
    const back = new URL(consent.headers.get('location') ?? '');
    const connected = await followCallback(owner.browser, `${back.pathname}${back.search}`);
    expect(connected.result).toBe('connected');
    const msBox = connected.mailboxId ?? '';
    const tests = `/api/v1/workspaces/${owner.ws}/placement-tests`;
    const payload = (address: string) => ({
      operationKey: `op_${randomUUID().replace(/-/g, '')}`,
      mailboxId: msBox,
      address,
      subject: 'Placement check',
      body: 'A manual placement test.',
      confirm: true,
    });
    // Not authorized yet, and a lead's address can never be a test address.
    expect((await call('POST', tests, payload('check@placement.test'))).statusCode).toBe(422);
    expect((await call('POST', `${tests}/addresses`, { address: 'ana@alpha-lead.test' })).statusCode).toBe(422);
    expect((await call('POST', `${tests}/addresses`, { address: 'check@placement.test' })).statusCode).toBe(200);
    const queued = await call('POST', tests, payload('check@placement.test'));
    expect(queued.statusCode, queued.body).toBe(202);
    const intentId = queued.json<{ intentId: string }>().intentId;
    expect(await dispatchIntent(deps, owner.ws, intentId)).toBe('accepted');
    const sent = sim.sent.at(-1);
    expect(sent).toMatchObject({ provider: 'microsoft', mailbox: 'box@ms-ours.test', to: 'check@placement.test' });
    // A test is never given the campaign opt-out line or token.
    expect(sent?.text).toBe('A manual placement test.');
  });

  it('refuses another workspace every read and action on this workspace’s sending', async () => {
    const bo = await intentOf('bo', 'follow_up_1');
    const urls: ['GET' | 'POST', string, unknown?][] = [
      ['GET', `/api/v1/workspaces/${owner.ws}/sending`],
      ['GET', `${base()}/sending/messages`],
      ['POST', `${base()}/sending/pause`, {}],
      ['POST', `${base()}/sending/cancel`, {}],
      [
        'POST',
        `/api/v1/workspaces/${owner.ws}/sending/intents/${bo.id}/resolve`,
        { outcome: 'not_sent', note: 'x x x' },
      ],
      ['GET', `/api/v1/workspaces/${owner.ws}/notifications`],
    ];
    for (const [method, url, payload] of urls) {
      const res = await call(method, url, payload, other);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    // Their own workspace has no sending history at all.
    const theirs = await call('GET', `/api/v1/workspaces/${other.ws}/sending`, undefined, other);
    expect(theirs.statusCode).toBe(200);
    expect(theirs.json<{ counts: { sent: number } }>().counts.sent).toBe(0);
  });
});
