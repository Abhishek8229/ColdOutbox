/**
 * S08 on real PostgreSQL with the mailbox double, the simulated hosted
 * writer and the local payment simulator, synthetic data only: the free
 * trial is granted once per Google identity and per network, even for
 * simultaneous requests, and only while the separate trial allowance can fund
 * it; a hosted draft reserves one unit and its maximum cost, uses the unit
 * only with a saved draft, returns it on a failed or empty result and holds
 * it while the outcome is unknown, never asking twice; simultaneous requests
 * never overspend; an exhausted daily budget is said before any call; a
 * personal-key failure never touches operator funds; a confirmed payment adds
 * units once whatever the order or repetition of notices, a failed payment
 * adds none, and refunds and disputes take units back with linked entries;
 * other roles and other workspaces are refused.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  aiTaskView,
  batchPreview,
  campaignDetail,
  creditHistory,
  creditsOverview,
  draftAiPreview,
  orderView,
  type CampaignDetail,
  type CreditsOverview,
} from '@coldoutbox/contracts';
import type { AiTaskJobData, Job } from '@coldoutbox/db';
import { simulatedAi, type AiTextProvider } from '@coldoutbox/providers';
import { HOSTED_OFF, type AiSettings } from '@coldoutbox/runtime';
import { createAiTaskHandler } from '../../apps/worker/src/jobs/ai-task.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { followCallback, mailEnv, startSimulator, testKeys } from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';
import { PaymentSimulator } from '../support/payment-simulator.ts';

const cluster = inject('testCluster');
const SENDER = 'credits@ours.test';
const NETWORK_KEY = randomBytes(32).toString('base64');
const PACKS = JSON.stringify([{ id: 'small', units: 5, amountMinor: 10_000, currency: 'INR', label: 'Test pack' }]);
const HOSTED_ENV = {
  HOSTED_AI: 'simulated',
  HOSTED_AI_MAX_COST_USD: '0.02',
  HOSTED_AI_TOTAL_LIMIT_USD: '1.00',
  HOSTED_AI_DAILY_LIMIT_USD: '1.00',
  TRIAL_GRANTS: 'on',
  // Exactly two trials of ten drafts at the maximum cost.
  TRIAL_ALLOWANCE_USD: '0.40',
  TRIAL_NETWORK_KEY: NETWORK_KEY,
};
const AI: AiSettings = {
  mode: 'off',
  model: null,
  apiBase: 'https://api.wiro.ai',
  keyring: null,
  externalMailboxContent: false,
  research: 'off',
  hosted: {
    ...HOSTED_OFF,
    mode: 'simulated',
    maxCostMicros: 20_000,
    totalLimitMicros: 1_000_000,
    dailyLimitMicros: 1_000_000,
    trial: {
      enabled: true,
      allowanceMicros: 400_000,
      networkKey: Buffer.from(NETWORK_KEY, 'base64'),
      retentionDays: 90,
    },
  },
};

let database: TestDatabase;
let mail: MailSimulator;
let pay: PaymentSimulator;
let h: ApiHarness;
let tight: ApiHarness;
type Who = { browser: TestBrowser; ws: string; userId: string };
let owner: Who;
let second: Who;
let sameNetwork: Who;
let late: Who;
let campaignId = '';
const leads: string[] = [];

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, who: Who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const wsUrl = (who: Who = owner) => `/api/v1/workspaces/${who.ws}`;
const job = <T>(data: T) => ({ id: randomUUID(), data, signal: new AbortController().signal }) as unknown as Job<T>;
const credits = async (who: Who = owner): Promise<CreditsOverview> => {
  const res = await call('GET', `${wsUrl(who)}/credits`, undefined, who);
  expect(res.statusCode, res.body).toBe(200);
  return creditsOverview.parse(res.json());
};
const runTask = (taskId: string, provider?: AiTextProvider, ai: AiSettings = AI, ws = owner.ws) =>
  createAiTaskHandler({
    db: h.db,
    boss: h.boss,
    ai,
    mailKeyring: null,
    logger: silentLogger,
    pollBudgetMs: 50,
    ...(provider ? { providerFor: () => provider } : {}),
  })([job<AiTaskJobData>({ workspaceId: ws, taskId })]);

async function signIn(harness: ApiHarness, label: string, ip: string): Promise<Who> {
  const browser = new TestBrowser(harness.app, { remoteAddress: ip });
  const signed = await browser.signIn(harness.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

async function detail(): Promise<CampaignDetail> {
  const res = await call('GET', `${wsUrl()}/campaigns/${campaignId}`);
  expect(res.statusCode, res.body).toBe(200);
  return campaignDetail.parse(res.json());
}

async function ask(lead: string, payer: string, key: string, who: Who = owner, harness: ApiHarness = h) {
  const url = `${wsUrl(who)}/campaigns/${campaignId}/drafts/${lead}/initial`;
  let browser = who.browser;
  if (harness !== h) {
    // The same signed-in person on another configuration of the same installation.
    browser = new TestBrowser(harness.app);
    for (const [k, v] of who.browser.cookies) browser.cookies.set(k, v);
    browser.csrfToken = who.browser.csrfToken;
  }
  const preview = draftAiPreview.parse((await browser.request('GET', `${url}/ai`)).json());
  return browser.request('POST', `${url}/generate`, {
    payload: { payer, fingerprint: preview.fingerprint, operationKey: key, confirm: true },
  });
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  mail = await startSimulator();
  mail.addMailbox('google', SENDER, { displayName: 'Cora Credits' });
  pay = new PaymentSimulator({
    webhookUrl: 'inject',
    deliver: async (body, headers) =>
      (
        await h.app.inject({
          method: 'POST',
          url: '/api/v1/payments/webhooks/razorpay',
          headers,
          payload: body,
        })
      ).statusCode,
  });
  const payOrigin = await pay.start();
  const env = mailEnv(mail, testKeys(), {
    ...HOSTED_ENV,
    PAYMENTS: 'simulated',
    PAYMENT_SIMULATOR_URL: payOrigin,
    CREDIT_PACKS: PACKS,
  });
  h = await apiHarness(database.url, { env });
  // The same installation with a daily hosted limit below one draft's maximum cost.
  tight = await apiHarness(database.url, {
    keys: h.keys,
    env: mailEnv(mail, testKeys(), { ...HOSTED_ENV, TRIAL_GRANTS: 'off', HOSTED_AI_DAILY_LIMIT_USD: '0.01' }),
  });
  owner = await signIn(h, 'credits-owner', '198.51.100.10');
  second = await signIn(h, 'credits-second', '2001:db8:aa:bb::1');
  sameNetwork = await signIn(h, 'credits-neighbour', '198.51.100.10');
  late = await signIn(h, 'credits-late', '203.0.113.77');

  const start = await call('POST', `${wsUrl()}/mailboxes/connect`, { provider: 'google', sending: true });
  expect(start.statusCode, start.body).toBe(200);
  mail.nextConsent = { account: SENDER };
  const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
  const back = new URL(consent.headers.get('location') ?? '');
  const connected = await followCallback(owner.browser, `${back.pathname}${back.search}`);
  expect(connected.result).toBe('connected');

  for (let i = 0; i < 14; i += 1) {
    const res = await call('POST', `${wsUrl()}/leads`, {
      email: `p${String(i)}@beta.example`,
      fields: { firstName: `P${String(i)}`, company: 'Beta' },
    });
    expect(res.statusCode, res.body).toBe(201);
    leads.push(res.json<{ id: string }>().id);
  }
  const created = await call('POST', `${wsUrl()}/campaigns`, { name: 'S08 test' });
  campaignId = campaignDetail.parse(created.json()).id;
  const d0 = await detail();
  const audience = await call('POST', `${wsUrl()}/campaigns/${campaignId}/audience`, {
    expectedRevision: d0.revision,
    addLeadIds: leads,
  });
  expect(audience.statusCode, audience.body).toBe(200);
  const d = await detail();
  const next = structuredClone(d.settings);
  next.purpose = 'Offer a scheduling review';
  next.senders.mailboxIds = [connected.mailboxId ?? ''];
  next.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note about {{company}}.' };
  next.sequence.signature = 'Cora\nReply stop and I will not write again.';
  next.ai = { allowedFields: ['first_name', 'company'], sampleIds: [], brief: 'I help clinics plan rotas.' };
  const saved = await call('PUT', `${wsUrl()}/campaigns/${campaignId}`, {
    expectedRevision: d.revision,
    name: d.name,
    settings: next,
  });
  expect(saved.statusCode, saved.body).toBe(200);
});

afterAll(async () => {
  await tight.close();
  await h.close();
  await pay.stop();
  await mail.stop();
  await database.drop();
});

describe('free trial (TRY)', () => {
  it('grants once per identity, once per network and only while the allowance funds it', async () => {
    expect((await credits()).trial.state).toBe('available');
    const claimed = await call('POST', `${wsUrl()}/credits/trial`, { confirm: true });
    expect(claimed.statusCode, claimed.body).toBe(200);
    const o = creditsOverview.parse(claimed.json());
    expect(o.trial.state).toBe('claimed');
    expect(o.trial.balance.available).toBe(10);
    // Claiming again, or logging in again, changes nothing.
    expect((await call('POST', `${wsUrl()}/credits/trial`, { confirm: true })).statusCode).toBe(200);
    expect((await credits()).trial.balance.available).toBe(10);

    // Five simultaneous first requests from one new person create one grant.
    const results = await Promise.all(
      Array.from({ length: 5 }, () => call('POST', `${wsUrl(second)}/credits/trial`, { confirm: true }, second)),
    );
    expect(results.map((r) => (r.statusCode === 200 ? 200 : r.body))).toEqual([200, 200, 200, 200, 200]);
    expect((await credits(second)).trial.balance.available).toBe(10);
    const grants = await admin<{ n: number }>('select count(*)::int as n from coldoutbox.trial_grants');
    expect(grants[0]?.n).toBe(2);
    // Only digests are stored, never an address.
    const stored = await admin<{ identity_key: string; network_key: string }>(
      'select identity_key, network_key from coldoutbox.trial_grants',
    );
    for (const g of stored) {
      expect(g.identity_key).toMatch(/^[0-9a-f]{64}$/);
      expect(g.network_key).toMatch(/^[0-9a-f]{64}$/);
    }

    // Another account on the same network is refused, without blocking free use.
    expect((await credits(sameNetwork)).trial.state).toBe('network_used');
    const refused = await call('POST', `${wsUrl(sameNetwork)}/credits/trial`, { confirm: true }, sameNetwork);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe('trial_network_used');
    const manual = await call(
      'POST',
      `${wsUrl(sameNetwork)}/leads`,
      { email: 'free@gamma.example', fields: { firstName: 'Free' } },
      sameNetwork,
    );
    expect(manual.statusCode).toBe(201);

    // The allowance covered exactly two trials: a third is refused and nothing is granted.
    expect((await credits(late)).trial.state).toBe('unfunded');
    expect((await call('POST', `${wsUrl(late)}/credits/trial`, { confirm: true }, late)).statusCode).toBe(409);
    expect((await admin<{ n: number }>('select count(*)::int as n from coldoutbox.trial_grants'))[0]?.n).toBe(2);

    // Another workspace of the same person does not renew the trial.
    const extra = randomUUID();
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'Second', $2)`, [
      extra,
      owner.userId,
    ]);
    await admin(`insert into coldoutbox.memberships (workspace_id, user_id, role) values ($1, $2, 'owner')`, [
      extra,
      owner.userId,
    ]);
    const elsewhere = { ...owner, ws: extra };
    expect((await credits(elsewhere)).trial.state).toBe('claimed_elsewhere');
    const again = creditsOverview.parse(
      (await call('POST', `${wsUrl(elsewhere)}/credits/trial`, { confirm: true })).json(),
    );
    expect(again.trial.balance.available).toBe(0);
  });
});

describe('hosted drafts and units (BUD, KEY)', () => {
  it('uses a unit only with a saved draft and returns it on failure or an empty answer', async () => {
    const ok = await ask(leads[0] ?? '', 'hosted_trial', 'op_s08_ok_0001');
    expect(ok.statusCode, ok.body).toBe(202);
    const task = aiTaskView.parse(ok.json());
    expect(task.units).toBe(1);
    expect((await credits()).trial.balance).toMatchObject({ available: 9, reserved: 1 });
    await runTask(task.id);
    const done = aiTaskView.parse((await call('GET', `${wsUrl()}/ai/tasks/${task.id}`)).json());
    expect(done.status).toBe('succeeded');
    expect(done.costUsd).toBeNull();
    expect((await credits()).trial.balance).toMatchObject({ available: 9, reserved: 0, consumed: 1 });
    await runTask(task.id);
    expect((await credits()).trial.balance.consumed).toBe(1);

    const refusing: AiTextProvider = {
      ...simulatedAi(),
      submit: () => Promise.resolve({ kind: 'refused', code: 'provider_error' }),
    };
    const failed = aiTaskView.parse((await ask(leads[1] ?? '', 'hosted_trial', 'op_s08_fail_01')).json());
    await runTask(failed.id, refusing);
    const empty: AiTextProvider = {
      ...simulatedAi(),
      submit: () => Promise.resolve({ kind: 'completed', text: '', providerTaskId: null, costUsd: '0.01' }),
    };
    const blank = aiTaskView.parse((await ask(leads[2] ?? '', 'hosted_trial', 'op_s08_empty_1')).json());
    await runTask(blank.id, empty);
    expect((await credits()).trial.balance).toMatchObject({ available: 9, reserved: 0, consumed: 1 });
    const history = creditHistory.parse((await call('GET', `${wsUrl()}/credits/history`)).json());
    expect(history.entries.filter((e) => e.kind === 'release').length).toBe(2);
    expect(history.entries.filter((e) => e.kind === 'consume').length).toBe(1);
  });

  it('holds an unknown outcome, never asks twice, and reads a delayed result once', async () => {
    let calls = 0;
    const lost: AiTextProvider = {
      ...simulatedAi(),
      submit: () => {
        calls += 1;
        return Promise.resolve({ kind: 'unknown' });
      },
    };
    const t = aiTaskView.parse((await ask(leads[3] ?? '', 'hosted_trial', 'op_s08_lost_01')).json());
    await runTask(t.id, lost);
    await runTask(t.id, lost);
    expect(calls).toBe(1);
    const held = await credits();
    expect(held.trial.balance).toMatchObject({ available: 8, reserved: 1 });
    expect(held.pending.find((p) => p.id === t.id)?.resolvable).toBe(true);
    const closed = await call('POST', `${wsUrl()}/ai/tasks/${t.id}/resolve`);
    expect(closed.statusCode, closed.body).toBe(200);
    expect((await credits()).trial.balance).toMatchObject({ available: 9, reserved: 0 });

    let polls = 0;
    let answer = '';
    const slow: AiTextProvider = {
      ...simulatedAi(),
      submit: async (request) => {
        const r = await simulatedAi().submit(request);
        answer = r.kind === 'completed' ? r.text : '';
        return { kind: 'submitted', providerTaskId: 'wiro_task_123' };
      },
      poll: () => {
        polls += 1;
        return Promise.resolve(polls < 2 ? { kind: 'running' } : { kind: 'completed', text: answer, costUsd: '0.01' });
      },
    };
    const d = aiTaskView.parse((await ask(leads[4] ?? '', 'hosted_trial', 'op_s08_slow_01')).json());
    await runTask(d.id, slow);
    const [row] = await admin<{ status: string; provider_task_id: string }>(
      'select status, provider_task_id from coldoutbox.ai_tasks where id = $1',
      [d.id],
    );
    expect(row?.provider_task_id).toBe('wiro_task_123');
    if (row?.status !== 'succeeded') await runTask(d.id, slow);
    const finished = aiTaskView.parse((await call('GET', `${wsUrl()}/ai/tasks/${d.id}`)).json());
    expect(finished.status, finished.errorCode ?? '').toBe('succeeded');
    expect((await credits()).trial.balance).toMatchObject({ available: 8, reserved: 0, consumed: 2 });
  });

  it('never overspends with simultaneous requests and says when the trial is used up', async () => {
    const left = (await credits()).trial.balance.available;
    const rest = leads.slice(5, 5 + left + 1);
    const answers = await Promise.all(
      rest.map((lead, i) => ask(lead, 'hosted_trial', `op_s08_race_${String(i).padStart(2, '0')}`)),
    );
    expect(answers.filter((a) => a.statusCode === 202).length).toBe(left);
    expect(answers.filter((a) => a.statusCode === 409).length).toBe(1);
    const after = await credits();
    expect(after.trial.balance.available).toBe(0);
    expect(after.trial.balance.reserved).toBe(left);
    const [neg] = await admin<{ n: number }>(
      'select count(*)::int as n from coldoutbox.credit_balances where available < 0',
    );
    expect(neg?.n).toBe(0);
    const preview = draftAiPreview.parse(
      (await call('GET', `${wsUrl()}/campaigns/${campaignId}/drafts/${leads[0] ?? ''}/initial/ai`)).json(),
    );
    const trial = preview.payers.find((p) => p.payer === 'hosted_trial');
    expect(trial?.available).toBe(false);
    expect(trial?.reason).toMatch(/reserved|used/);
  });

  it('says an exhausted daily budget before any call and requests nothing', async () => {
    const before = await admin<{ n: number }>('select count(*)::int as n from coldoutbox.ai_tasks');
    const res = await ask(leads[0] ?? '', 'hosted_trial', 'op_s08_tight_1', owner, tight);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatch(/limit/i);
    expect((await admin<{ n: number }>('select count(*)::int as n from coldoutbox.ai_tasks'))[0]?.n).toBe(before[0]?.n);
  });

  it('never moves a failed personal key, a removed key or a stopped server onto operator funds', async () => {
    const before = await credits();
    const seen: string[] = [];
    const spy: AiTextProvider = {
      ...simulatedAi(),
      submit: (r) => {
        seen.push('called');
        return simulatedAi().submit(r);
      },
    };
    const [personal] = await admin<{ id: string }>(
      `insert into coldoutbox.ai_tasks (workspace_id, kind, payer, provider, operation_key, campaign_id, lead_id, step, requested_by)
       values ($1, 'draft', 'personal_key', 'wiro', 'op_s08_personal', $2, $3, 'initial', $4) returning id`,
      [owner.ws, campaignId, leads[0], owner.userId],
    );
    const live: AiSettings = { ...AI, mode: 'live', model: 'owner/model' };
    await createAiTaskHandler({
      db: h.db,
      boss: h.boss,
      ai: live,
      mailKeyring: null,
      logger: silentLogger,
      providerFor: (payer) => {
        seen.push(payer);
        return spy;
      },
    })([job<AiTaskJobData>({ workspaceId: owner.ws, taskId: personal?.id ?? '' })]);
    const [p] = await admin<{ status: string; error_code: string }>(
      'select status, error_code from coldoutbox.ai_tasks where id = $1',
      [personal?.id],
    );
    expect(p).toEqual({ status: 'failed', error_code: 'credential_missing' });
    expect(seen).toEqual([]);
    expect(
      (
        await admin(
          'select 1 from coldoutbox.credit_entries e join coldoutbox.ai_tasks t on t.id = e.ai_task_id where t.payer = $1',
          ['personal_key'],
        )
      ).length,
    ).toBe(0);

    // A key removed while the provider was writing: unknown, never another key.
    const [revoked] = await admin<{ id: string }>(
      `insert into coldoutbox.ai_tasks (workspace_id, kind, payer, provider, operation_key, campaign_id, lead_id, step, requested_by, status, provider_task_id)
       values ($1, 'draft', 'personal_key', 'wiro', 'op_s08_revoked', $2, $3, 'initial', $4, 'submitted', 'wiro_task_9') returning id`,
      [owner.ws, campaignId, leads[1], owner.userId],
    );
    await runTask(revoked?.id ?? '', spy, live);
    const [r] = await admin<{ status: string; error_code: string }>(
      'select status, error_code from coldoutbox.ai_tasks where id = $1',
      [revoked?.id],
    );
    expect(r).toEqual({ status: 'unknown', error_code: 'credential_revoked' });

    // The emergency switch stops a queued hosted request and returns its unit.
    const [queued] = await admin<{ id: string }>(
      `select id from coldoutbox.ai_tasks where workspace_id = $1 and payer = 'hosted_trial' and status = 'queued' limit 1`,
      [owner.ws],
    );
    await runTask(queued?.id ?? '', spy, { ...AI, hosted: { ...AI.hosted, emergencyStop: true } });
    expect(seen.filter((s) => s === 'called').length).toBe(0);
    const stopped = await credits();
    expect(stopped.trial.balance.available).toBe(before.trial.balance.available + 1);
    expect(stopped.trial.balance.reserved).toBe(before.trial.balance.reserved - 1);
  });

  it('shows the count and units before a batch and refuses a changed count', async () => {
    const res = await call('GET', `${wsUrl()}/campaigns/${campaignId}/ai-batch?step=initial`);
    expect(res.statusCode, res.body).toBe(200);
    const preview = batchPreview.parse(res.json());
    expect(preview.limit).toBe(25);
    const stale = await call('POST', `${wsUrl()}/campaigns/${campaignId}/ai-batch`, {
      step: 'initial',
      payer: 'purchased',
      expectedCount: preview.eligible + 1,
      fingerprint: preview.fingerprint,
      operationKey: 'op_s08_batch_1',
      confirm: true,
    });
    expect(stale.statusCode).toBe(409);
  });
});

describe('one-time purchases (PAY)', () => {
  const checkout = async (key: string) => {
    const res = await call('POST', `${wsUrl()}/billing/checkout`, {
      packId: 'small',
      operationKey: key,
      confirm: true,
    });
    expect(res.statusCode, res.body).toBe(201);
    return orderView.parse(res.json());
  };
  const linkOf = (url: string | null) => /\/pay\/(plink_[0-9a-f]+)$/.exec(url ?? '')?.[1] ?? '';
  const order = async (id: string) => orderView.parse((await call('GET', `${wsUrl()}/billing/orders/${id}`)).json());

  it('adds units once for a confirmed payment, whatever the notices do, and never from the return page', async () => {
    const o = await checkout('op_s08_buy_0001');
    expect(o.status).toBe('pending');
    expect(o.amountMinor).toBe(10_000);
    // The return page only asks the server to check; before payment nothing is added.
    const early = orderView.parse((await call('POST', `${wsUrl()}/billing/orders/${o.id}/check`)).json());
    expect(early.status).toBe('pending');
    expect((await credits()).purchased.available).toBe(0);

    await pay.pay(linkOf(o.checkoutUrl), 'paid');
    expect((await order(o.id)).status).toBe('paid');
    expect((await credits()).purchased.available).toBe(5);
    for (const n of pay.sent) expect(await pay.repeat(n.eventId)).toBe(200);
    expect((await credits()).purchased.available).toBe(5);
    const paid = await order(o.id);
    expect(paid.receiptNumber).toMatch(/^CO-\d{8}-[0-9A-F]{8}$/);

    // Notices held and delivered last first still add the units once.
    const o2 = await checkout('op_s08_buy_0002');
    pay.holdNotices = true;
    await pay.pay(linkOf(o2.checkoutUrl), 'paid');
    pay.holdNotices = false;
    await pay.releaseHeld('reverse');
    expect((await credits()).purchased.available).toBe(10);
    const purchases = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.credit_entries where kind = 'purchase'`,
    );
    expect(purchases[0]?.n).toBe(2);
  });

  it('adds nothing for a failed or expired payment, or a notice that does not verify', async () => {
    const o = await checkout('op_s08_buy_fail');
    await pay.pay(linkOf(o.checkoutUrl), 'failed');
    const after = await order(o.id);
    expect(after.status).toBe('pending');
    expect(after.lastAttemptFailed).toBe(true);
    await pay.expire(linkOf(o.checkoutUrl));
    expect((await order(o.id)).status).toBe('failed');
    expect((await credits()).purchased.available).toBe(10);

    const forged = await h.app.inject({
      method: 'POST',
      url: '/api/v1/payments/webhooks/razorpay',
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': 'a'.repeat(64),
        'x-razorpay-event-id': 'evt_forged',
      },
      payload: JSON.stringify({ account_id: 'acc_simulated0001', event: 'payment.captured', payload: {} }),
    });
    expect(forged.statusCode).toBe(401);
  });

  it('takes units back for refunds and disputes with linked entries, never below zero', async () => {
    const o = await checkout('op_s08_buy_rfnd');
    const payment = await pay.pay(linkOf(o.checkoutUrl), 'paid');
    expect((await credits()).purchased.available).toBe(15);
    await pay.refund(payment?.id ?? '', 5_000);
    const half = await order(o.id);
    expect(half.refundedUnits).toBe(2);
    expect((await credits()).purchased.available).toBe(13);
    await pay.refund(payment?.id ?? '');
    const full = await order(o.id);
    expect(full.status).toBe('refunded');
    expect(full.refundedUnits + full.unrecoveredUnits).toBe(5);

    const o2 = await checkout('op_s08_buy_disp');
    const p2 = await pay.pay(linkOf(o2.checkoutUrl), 'paid');
    const before = (await credits()).purchased;
    const dispute = await pay.dispute(p2?.id ?? '', 'open');
    expect((await credits()).purchased).toMatchObject({ frozen: 5, available: before.available - 5 });
    await pay.dispute(p2?.id ?? '', 'lost', dispute?.id);
    expect((await credits()).purchased).toMatchObject({ frozen: 0, available: before.available - 5 });
    expect((await order(o2.id)).disputeState).toBe('lost');
    const [neg] = await admin<{ n: number }>(
      'select count(*)::int as n from coldoutbox.credit_balances where available < 0',
    );
    expect(neg?.n).toBe(0);
    // The ledger is append-only for the runtime role.
    await expect(h.pool.query(`update coldoutbox.credit_entries set units = 99`)).rejects.toThrow();
    await expect(h.pool.query(`delete from coldoutbox.payment_events`)).rejects.toThrow();
    // The operator's budget is not readable by the runtime role.
    await expect(h.pool.query(`select * from coldoutbox.ai_budget_totals`)).rejects.toThrow();
  });
});

describe('permissions and workspaces', () => {
  it('refuses other workspaces every S08 read and action', async () => {
    const [order] = await admin<{ id: string }>(
      'select id from coldoutbox.payment_orders where workspace_id = $1 limit 1',
      [owner.ws],
    );
    const [task] = await admin<{ id: string }>('select id from coldoutbox.ai_tasks where workspace_id = $1 limit 1', [
      owner.ws,
    ]);
    for (const [method, url, body] of [
      ['GET', `${wsUrl()}/credits`, undefined],
      ['GET', `${wsUrl()}/credits/history`, undefined],
      ['POST', `${wsUrl()}/credits/trial`, { confirm: true }],
      ['GET', `${wsUrl()}/billing/orders`, undefined],
      ['GET', `${wsUrl()}/billing/orders/${order?.id ?? ''}`, undefined],
      ['POST', `${wsUrl()}/billing/checkout`, { packId: 'small', operationKey: 'op_s08_other_1', confirm: true }],
      ['POST', `${wsUrl()}/ai/tasks/${task?.id ?? ''}/resolve`, undefined],
    ] as const) {
      const res = await call(method, url, body, late);
      expect([403, 404], `${method} ${url}`).toContain(res.statusCode);
    }
    // The other workspace's own view shows none of this workspace's units.
    expect((await credits(late)).purchased.available).toBe(0);
  });
});
