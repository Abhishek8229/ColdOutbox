/**
 * Going live on a database that ran with test doubles or with sending off. Records the simulators made are never
 * submitted to or synced with a real provider and never appear as real results, and turning real sending on
 * releases nothing until a person resumes it. Synthetic .test addresses only; the "real" providers here are
 * still the local provider double.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { recordSendingServerMode, SENDING_ACTIVATED_NOTE } from '@coldoutbox/db';
import { loadWorkerConfig } from '../../apps/worker/src/config.ts';
import { dispatchIntent, dispatchPass, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { runMailboxSync } from '../../apps/worker/src/jobs/mailbox-sync.ts';
import { startWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { silentLogger } from '../support/db-harness.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const SENDER = 'one@alpha.test';
const OTHER = 'two@alpha.test';

const world = new OutreachWorld(inject('testCluster'), [SENDER, OTHER]);

let live: ApiHarness;
let liveBrowser: TestBrowser;
let liveEnv: Record<string, string>;
let liveDeps: DispatchDeps;
const ids = { campaign: '', base: '', replier: '', pending: '', scheduledCompose: '', paused: '' };

async function onLive(method: 'GET' | 'POST', path: string, payload?: unknown): Promise<any> {
  const res = await liveBrowser.request(
    method,
    `/api/v1/workspaces/${world.owner.ws}${path}`,
    payload === undefined ? {} : { payload },
  );
  expect(res.statusCode, `${path}: ${res.body}`).toBeLessThan(300);
  return res.json();
}

const tomorrow = () => ({
  date: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10),
  time: '12:00',
  timeZone: 'UTC',
});

async function scheduledCompose(to: string): Promise<string> {
  const content = {
    mailboxId: world.mailbox(OTHER),
    recipient: to,
    subject: 'Later',
    body: 'A short personal note.',
    signature: 'Sam',
  };
  const schedule = tomorrow();
  const draft = await world.ok('POST', '/compose/drafts', { content });
  const preview = await world.ok('POST', '/compose/preview', { composeId: draft.id, content, schedule });
  const sent = await world.ok('POST', '/compose/send', {
    composeId: draft.id,
    expectedRevision: draft.revision,
    content,
    schedule,
    fingerprint: preview.fingerprint,
    confirm: true,
    ...(preview.contactBasis?.required ? { permission: { basis: 'requested', reference: 'Synthetic' } } : {}),
  });
  return String(sent.intentId);
}

beforeAll(async () => {
  await world.start('live-activation');
  const add = (email: string) => world.addLead(email, { firstName: 'Lee', company: `Co ${email}` });
  ids.replier = await add('replier@replier-co.test');
  ids.pending = await add('pending@pending-co.test');
  const campaign = await world.campaign({ name: 'Before going live', leadIds: [ids.replier, ids.pending] });
  ids.campaign = campaign.id;
  ids.base = campaign.base;
  await world.run(campaign.base);
  await world.sendInitial(campaign.id, ids.replier);
  world.reply('replier@replier-co.test', 'Tell me more.');
  await world.sync(SENDER);
  ids.scheduledCompose = await scheduledCompose('later@later-co.test');

  liveEnv = {
    ...world.env,
    MAILBOX_PROVIDERS: 'live',
    MAILBOX_SIMULATOR_URL: '',
    OUTBOUND_SENDING: 'live',
    COMPANY_RESEARCH: 'live',
    AI_DRAFTS: 'off',
    GOOGLE_MAILBOX_CLIENT_ID: '123-abc.apps.googleusercontent.com',
    GOOGLE_MAILBOX_CLIENT_SECRET: 'synthetic-client-secret',
  };
  live = await apiHarness(world.database.url, { env: liveEnv, keys: world.h.keys });
  liveBrowser = new TestBrowser(live.app);
  for (const [name, value] of world.owner.browser.cookies) liveBrowser.cookies.set(name, value);
  liveBrowser.csrfToken = world.owner.browser.csrfToken;
  // Live settings with the local double's adapters: nothing here can reach a real provider.
  liveDeps = { ...world.deps, settings: { ...world.deps.settings, mode: 'live', outbound: 'live' } };
}, 240_000);

afterAll(async () => {
  await live.close();
  await world.stop();
});

describe('records made by the simulator, once the server is live', () => {
  it('are shown on the simulator server and left out of every report on the live one', async () => {
    const sim = await world.ok('GET', '/sending');
    expect(sim.counts.sent).toBeGreaterThan(0);
    expect(sim.sentToday).toBeGreaterThan(0);

    const overview = await onLive('GET', '/sending');
    expect(Object.values(overview.counts).every((n) => n === 0)).toBe(true);
    expect(overview.sentToday).toBe(0);
    // Capacity, not a statistic: it matches what the limits enforce, so it counts every reservation.
    expect(overview.reserved24h).toBeGreaterThan(0);
    expect((await onLive('GET', `${ids.base}/sending/messages`)).total).toBe(0);
    expect((await onLive('GET', '/results')).people).toMatchObject({ inScope: 0, contacted: 0, replied: 0 });
    expect((await onLive('GET', '/results/contacts')).total).toBe(0);
    const perMailbox = await onLive('GET', '/results/mailboxes');
    expect(perMailbox.mailboxes).toEqual([]);
    const today = await onLive('GET', '/sending/activity/today');
    expect(today.summary).toMatchObject({ sent: 0, totalPlanned: 0 });
    expect((await world.ok('GET', '/sending/activity/today')).summary.sent).toBeGreaterThan(0);
    expect((await onLive('GET', '/inbox/conversations')).conversations).toEqual([]);
    expect((await onLive('GET', '/compose/emails?which=open')).emails).toEqual([]);
    const timeline = await onLive('GET', `/leads/${ids.replier}/timeline`);
    expect(timeline.events.filter((e: any) => e.kind === 'send' || e.kind === 'reply')).toEqual([]);
    const mailboxes = await onLive('GET', '/mailboxes');
    for (const m of mailboxes.domains.flatMap((d: any) => d.mailboxes)) {
      expect(m).toMatchObject({ simulated: true, canSend: false, activity: null });
      expect(m.statusText).toContain('test simulator');
    }
  });

  it('keeps claims and do-not-contact history, so no safety rule relaxes', async () => {
    const claims = await world.sql<{ n: number }>(
      `select count(*)::int as n from coldoutbox.outreach_claims where released_at is null`,
    );
    expect(claims[0]?.n).toBeGreaterThan(0);
    await onLive('POST', '/do-not-contact', { email: 'blocked@blocked-co.test', reason: 'recipient_request' });
    expect((await onLive('POST', '/do-not-contact/check', { email: 'blocked@blocked-co.test' })).reason).not.toBeNull();
  });

  it('are never submitted or synced by a live worker', async () => {
    const submitted = world.sim.sent.length;
    const followUp = await world.intent(ids.campaign, ids.pending, 'initial');
    await world.arrange(
      `update coldoutbox.send_intents set due_at = now() where id = '${followUp.id}';
       update coldoutbox.send_schedule set due_at = now() where intent_id = '${followUp.id}'`,
    );
    expect(await dispatchIntent(liveDeps, world.owner.ws, followUp.id)).toBe('held');
    expect(await world.intent(ids.campaign, ids.pending, 'initial')).toMatchObject({
      reason: 'mailbox_mode_mismatch',
    });
    const requests = world.sim.requests.length;
    const sync = { ...world.deps.sync, settings: liveDeps.settings };
    const signal = new AbortController().signal;
    expect(await runMailboxSync(sync, world.owner.ws, world.mailbox(SENDER), signal)).toBe('stopped');
    expect(world.sim.requests.length).toBe(requests);
    expect(world.sim.sent.length).toBe(submitted);
  });
});

describe('turning real sending on releases nothing by itself', () => {
  it('stops workspaces with waiting mail when a worker first starts live, until a person resumes', async () => {
    // What a server that sent for real before being turned off would hold: genuine queued records.
    await world.arrange(
      `update coldoutbox.send_intents set simulated = false, status = 'scheduled', reason = null, due_at = now()
        where id = '${ids.scheduledCompose}';
       update coldoutbox.send_intents set simulated = false where status in ('waiting', 'scheduled', 'held')`,
    );
    const rest = await world.addLead('rest@rest-co.test', { firstName: 'Ray', company: 'Rest Co' });
    const campaign = await world.campaign({ name: 'Paused before', leadIds: [rest] });
    ids.paused = campaign.base;
    await world.run(campaign.base);
    await world.arrange(
      `update coldoutbox.send_intents set simulated = false where status in ('waiting', 'scheduled')`,
    );
    await world.ok('POST', `${campaign.base}/sending/pause`, {});

    // The server runs with sending off; a paused campaign resumed meanwhile does not change the outcome.
    await recordSendingServerMode(world.h.db, 'off');
    await world.ok('POST', `${campaign.base}/sending/resume`, {});

    const worker = await startWorker(
      loadWorkerConfig({
        ...liveEnv,
        APP_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL: world.database.url,
        WORKER_POLL_INTERVAL_SECONDS: '0.5',
        DISPATCH_SECONDS: '1',
      }),
      silentLogger,
    );
    await worker.stop(5_000);

    const [state] = await world.sql<{ note: string | null }>(
      `select stop_note as note from coldoutbox.workspace_sending where stopped_at is not null`,
    );
    expect(state?.note).toBe(SENDING_ACTIVATED_NOTE);

    // Even with genuine mailboxes and everything due, nothing is handed over and nothing is launched.
    await world.arrange(
      `update coldoutbox.mailboxes set simulated = false;
       update coldoutbox.send_intents set due_at = now() where status = 'scheduled';
       insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
         select id, workspace_id, now() from coldoutbox.send_intents where status = 'scheduled'
         on conflict (intent_id) do update set due_at = now();
       insert into coldoutbox.sending_limits (workspace_id, scope, key, daily_limit, updated_by)
         select workspace_id, 'mailbox', lower(email), 50, connected_by from coldoutbox.mailboxes
         on conflict do nothing`,
    );
    const before = world.sim.sent.length;
    await dispatchPass(liveDeps);
    expect(await dispatchIntent(liveDeps, world.owner.ws, ids.scheduledCompose)).toBe('parked');
    expect(world.sim.sent.length).toBe(before);

    // A restart with the same setting does not stop again.
    expect(await recordSendingServerMode(world.h.db, 'live')).toEqual({ stopped: 0 });

    // Only the person's resume releases it.
    await onLive('POST', '/sending/resume', { confirm: true });
    await world.arrange(
      `update coldoutbox.send_schedule set due_at = now() where intent_id = '${ids.scheduledCompose}'`,
    );
    expect(await dispatchIntent(liveDeps, world.owner.ws, ids.scheduledCompose)).toBe('accepted');
    expect(world.sim.sent.length).toBe(before + 1);
  });

  it('applies again after a release that does not record the mode ran, as after a rollback', async () => {
    expect(await recordSendingServerMode(world.h.db, 'live')).toEqual({ stopped: 0 });
    // The mode still reads live, but heartbeats arrived long after anything confirmed it.
    await world.arrange(
      `update coldoutbox.sending_server_mode set changed_at = now() - interval '1 hour';
       insert into coldoutbox.service_heartbeats (instance_id, service, version, started_at, last_seen_at)
         values (gen_random_uuid(), 'worker', 'earlier-release', now(), now())`,
    );
    expect(await recordSendingServerMode(world.h.db, 'live')).toEqual({ stopped: 1 });
    await onLive('POST', '/sending/resume', { confirm: true });
  });

  it('applies again after every time sending was off', async () => {
    await recordSendingServerMode(world.h.db, 'off');
    expect(await recordSendingServerMode(world.h.db, 'live')).toEqual({ stopped: 1 });
  });
});

describe('company research on a live server with AI off', () => {
  it('can be requested, while AI drafting is offered nowhere and refused', async () => {
    const ai = await onLive('GET', '/ai');
    expect(ai).toMatchObject({ mode: 'off', research: 'live' });
    expect(ai.payers.map((p: any) => p.payer)).not.toContain('simulated');
    expect(ai.payers.some((p: any) => p.available)).toBe(false);

    const lead = await world.addLead('ana@research-co.test', { firstName: 'Ana', company: 'Research Co' });
    const campaign = await world.campaign({ name: 'Research', leadIds: [lead] });
    const detail = await world.ok('GET', campaign.base);
    await world.ok('PUT', campaign.base, {
      expectedRevision: detail.revision,
      name: detail.name,
      settings: {
        ...detail.settings,
        research: { enabled: true },
        ai: { allowedFields: ['first_name'], sampleIds: [], brief: '' },
      },
    });
    const view = await onLive('GET', `${campaign.base}/research`);
    expect(view).toMatchObject({ mode: 'live', canRun: true });
    const requested = await onLive('POST', `${campaign.base}/research`, {
      companyKey: view.companies[0].companyKey,
      url: 'https://research-co.invalid/about',
    });
    expect(requested.id).toBeTruthy();

    const path = `${campaign.base}/drafts/${lead}/initial`;
    const draft = await onLive('GET', `${path}/ai`);
    expect(draft.available).toBe(false);
    const call = (method: 'POST' | 'PUT', url: string, payload: unknown) =>
      liveBrowser.request(method, `/api/v1/workspaces/${world.owner.ws}${url}`, { payload: payload as object });
    const generate = await call('POST', `${path}/generate`, {
      payer: 'personal_key',
      fingerprint: 'f'.repeat(64),
      operationKey: 'ai-off-draft-1',
      confirm: true,
    });
    expect(generate.json().error.code, generate.body).toBe('payer_unavailable');
    const key = await call('PUT', '/ai/credential', { provider: 'wiro', apiKey: 'synthetic_key_1234' });
    expect(key.json().error.code, key.body).toBe('ai_not_live');
  });
});
