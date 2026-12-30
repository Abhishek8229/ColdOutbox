/**
 * Planning mode: a campaign is prepared, approved and simulated in a workspace with no connected mailbox, on a
 * server with mail providers and outbound sending off (as in production). Nothing may be sendable. The same
 * database is then served with the local provider double to connect a mailbox and launch explicitly.
 * Synthetic reserved-domain addresses only. The tests run in order and share state.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { dispatchPass } from '../../apps/worker/src/jobs/dispatch.ts';
import { TestBrowser, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { importFile, launchWorker, queryLeads } from '../support/leads-harness.ts';
import { followCallback } from '../support/mail-harness.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const SENDER = 'one@alpha.test';
const OFF = { MAILBOX_PROVIDERS: 'off', OUTBOUND_SENDING: 'off' };

// No mailbox is connected at start: the simulator and the sending-on server exist, but nothing uses them yet.
const world = new OutreachWorld(inject('testCluster'), []);
let off: ApiHarness;
let offBrowser: TestBrowser;
let worker: RunningWorker;

/** Which server the current phase talks to. */
let browser: TestBrowser;

async function call(method: 'GET' | 'POST' | 'PUT', path: string, payload?: unknown, who = browser) {
  const res = await who.request(
    method,
    `/api/v1/workspaces/${world.owner.ws}${path}`,
    payload === undefined ? {} : { payload },
  );
  return { status: res.statusCode, body: res.json() };
}
async function ok(method: 'GET' | 'POST' | 'PUT', path: string, payload?: unknown): Promise<any> {
  const r = await call(method, path, payload);
  if (r.status >= 300) throw new Error(`${method} ${path}: ${String(r.status)} ${JSON.stringify(r.body)}`);
  return r.body;
}

/** Everything that would exist if anything had been queued, reserved or sent. */
async function outbound() {
  const [row] = await world.sql<Record<string, number>>(`select
    (select count(*)::int from coldoutbox.send_intents) as intents,
    (select count(*)::int from coldoutbox.send_attempts) as attempts,
    (select count(*)::int from coldoutbox.send_schedule) as scheduled,
    (select count(*)::int from coldoutbox.outreach_claims) as claims,
    (select count(*)::int from coldoutbox.send_intents where reserved_at is not null) as reserved,
    (select count(*)::int from coldoutbox.campaigns where launched_at is not null) as launched,
    (select count(*)::int from pgboss.job where name ilike '%dispatch%' or name ilike '%send%') as "sendJobs"`);
  return { ...row, submitted: world.sim.sent.length };
}
const NOTHING = {
  intents: 0,
  attempts: 0,
  scheduled: 0,
  claims: 0,
  reserved: 0,
  launched: 0,
  sendJobs: 0,
  submitted: 0,
};

const today = () => new Date().toISOString().slice(0, 10);

interface Campaign {
  id: string;
  base: string;
}

/** Create through the API, add the audience and write the initial email and one follow-up. No sender chosen. */
async function draftCampaign(name: string, approvalMode: 'individual' | 'campaign', leadIds: string[]) {
  const created = await ok('POST', '/campaigns', { name, approvalMode });
  const c: Campaign = { id: String(created.id), base: `/campaigns/${String(created.id)}` };
  let d = await ok('GET', c.base);
  await ok('POST', `${c.base}/audience`, { expectedRevision: d.revision, addLeadIds: leadIds });
  d = await ok('GET', c.base);
  const s = structuredClone(d.settings);
  s.sequence.followUps = 1;
  s.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a short note about your work.' };
  s.sequence.followUp1 = { subject: '', body: 'Following up on my note, {{first_name}}.', delayDays: 1 };
  s.sequence.signature = 'Regards,\n{{sender_name}}';
  s.schedule = {
    ...s.schedule,
    timeZone: 'UTC',
    startDate: today(),
    endDate: null,
    days: [1, 2, 3, 4, 5, 6, 7],
    windowStart: '00:00',
    windowEnd: '23:59',
    excluded: [],
  };
  // A low campaign limit, so an assumed capacity above it must not raise anything.
  s.limits = { mailboxDaily: 2, domainDaily: 600, campaignDaily: 2000, companyDaily: 20 };
  await ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: s });
  return c;
}

async function acknowledge(c: Campaign) {
  const d = await ok('GET', c.base);
  for (const t of d.templates ?? [])
    for (const f of t.findings ?? [])
      if (!f.blocking && !f.acknowledged)
        await ok('POST', `${c.base}/acknowledgments`, {
          step: t.step,
          leadId: null,
          fingerprint: t.fingerprint,
          code: f.code,
        });
}

const draft = (c: Campaign, leadId: string) => ok('GET', `${c.base}/drafts/${leadId}`);

async function approveAll(c: Campaign, leadId: string) {
  for (const step of ['initial', 'follow_up_1']) {
    const view = await draft(c, leadId);
    const s = view.steps.find((x: any) => x.step === step);
    if (s.findings.some((f: any) => !f.blocking && !f.acknowledged))
      for (const f of s.findings.filter((x: any) => !x.blocking && !x.acknowledged))
        await ok('POST', `${c.base}/acknowledgments`, { step, ...s.ackTarget, code: f.code });
    const fresh = (await draft(c, leadId)).steps.find((x: any) => x.step === step);
    await ok('POST', `${c.base}/drafts/${leadId}/${step}/decision`, {
      decision: 'approved',
      fingerprint: fresh.fingerprint,
    });
  }
}

const states = async (c: Campaign, leadId: string) => (await draft(c, leadId)).steps.map((s: any) => s.state);

const simulate = (c: Campaign, planning?: { mailboxes: number; perMailboxDaily: number }, scope = 'approved') =>
  ok('POST', `${c.base}/simulate`, { scope, ...(planning ? { planning } : {}) });

const lead: Record<string, string> = {};
const eligibleA = ['ana', 'ben', 'cho', 'dev'];
const eligibleB = ['eli', 'fay'];
let individual: Campaign;
let planMode: Campaign;

beforeAll(async () => {
  await world.start('planning');
  off = await apiHarness(world.database.url, { env: OFF, keys: world.h.keys });
  offBrowser = new TestBrowser(off.app);
  for (const [name, value] of world.owner.browser.cookies) offBrowser.cookies.set(name, value);
  offBrowser.csrfToken = world.owner.browser.csrfToken;
  browser = offBrowser;
  worker = await launchWorker(world.database.url, OFF);

  // Opted out before the file arrives: the import must not make the address contactable.
  await ok('POST', '/do-not-contact', { email: 'sup@sup.example', reason: 'recipient_request' });
  const names = [...eligibleA, ...eligibleB, 'sup', 'nop', 'gus'];
  const csv = [
    'Email,First name,Company',
    ...names.map((n) => `${n}@${n}.example,${n[0]?.toUpperCase() ?? ''}${n.slice(1)},${n} Co`),
  ].join('\n');
  const done = await importFile(browser, world.owner.ws, csv);
  expect(done.status).toBe('completed');
  const page = await queryLeads(browser, world.owner.ws);
  for (const row of page.rows) lead[row.email.split('@')[0] ?? ''] = row.id;
  expect(Object.keys(lead).sort()).toEqual([...names].sort());
}, 240_000);

afterAll(async () => {
  await worker.stop(5_000);
  await off.close();
  await world.stop();
});

const id = (name: string) => lead[name] ?? '';

describe('planning with mail providers and sending off', () => {
  it('a new campaign needs no sender, and drafts show visible stand-ins', async () => {
    individual = await draftCampaign('Planned one by one', 'individual', [...eligibleA, 'sup', 'nop'].map(id));
    const d = await ok('GET', individual.base);
    expect(d.planning).toBe(true);
    expect(d.mailboxes).toEqual([]);
    expect(d.problems).toEqual([]);
    const list = await ok('GET', '/campaigns');
    expect(list.campaigns?.find((c: any) => c.id === individual.id)?.problems ?? list).toBe(0);
    const view = await draft(individual, id('ana'));
    expect(view.sender).toBeNull();
    const [initial, followUp] = view.steps;
    expect(initial.subject).toBe('Hello Ana');
    expect(initial.body).toBe('Hi Ana, a short note about your work.\n\nRegards,\n[Your name]');
    expect(followUp.subject).toBe('Re: Hello Ana');
    expect(followUp.missing).toEqual([]);
    // The editor starts from the placeholders, so the stand-in is not saved into a person's own text.
    expect(initial.editSource.body).toContain('{{sender_name}}');
    expect(initial.editSource.body).not.toContain('[Your name]');
  });

  it('records permission, approves one by one, and keeps do-not-contact and no-permission people out', async () => {
    const recorded = await ok('POST', `${individual.base}/permissions`, {
      leadIds: eligibleA.map(id),
      basis: 'assessed',
      reference: 'Synthetic test evidence',
    });
    expect(recorded.recorded).toBe(4);
    await acknowledge(individual);

    // One hand edit while planning, approved below with the rest.
    const before = (await draft(individual, id('ben'))).steps[1];
    await ok('POST', `${individual.base}/drafts/${id('ben')}/follow_up_1/edit`, {
      fingerprint: before.fingerprint,
      // The editor prefills the reply subject, as here.
      subject: before.editSource.subject,
      body: 'Ben, a hand written follow-up.\n\nFrom {{sender_name}}',
    });
    for (const name of eligibleA) await approveAll(individual, id(name));
    for (const name of eligibleA) expect(await states(individual, id(name)), name).toEqual(['approved', 'approved']);

    const suppressed = await draft(individual, id('sup'));
    const refused = await call('POST', `${individual.base}/drafts/${id('sup')}/initial/decision`, {
      decision: 'approved',
      fingerprint: suppressed.steps[0].fingerprint,
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error.code).toBe('cannot_approve');

    const checks = await ok('GET', `${individual.base}/checks`);
    expect(checks.eligibility).toEqual({ eligible: 4, held: 1, blocked: 1 });
    expect(checks.reasons.map((r: any) => r.code).sort()).toEqual(['do_not_contact', 'no_permission']);
    expect(checks.approval.fullyApproved).toBeGreaterThanOrEqual(4);
    expect(checks.readiness.simulatedReady).toBe(4);
    expect(checks.readiness.realReady).toBe(0);
  });

  it('approves a whole plan in campaign mode', async () => {
    planMode = await draftCampaign('Planned as a whole', 'campaign', [...eligibleB, 'sup'].map(id));
    await ok('POST', `${planMode.base}/permissions`, {
      leadIds: eligibleB.map(id),
      basis: 'assessed',
      reference: 'Synthetic test evidence',
    });
    await acknowledge(planMode);
    const plan = await ok('GET', `${planMode.base}/plan`);
    expect(plan.blockers).toEqual([]);
    const d = await ok('GET', planMode.base);
    const approved = await ok('POST', `${planMode.base}/plan-approval`, {
      fingerprint: plan.fingerprint,
      revision: d.revision,
    });
    expect(approved.approved).not.toBeNull();
    for (const name of eligibleB) expect(await states(planMode, id(name)), name).toEqual(['approved', 'approved']);
    const checks = await ok('GET', `${planMode.base}/checks`);
    expect(checks.eligibility).toEqual({ eligible: 2, held: 0, blocked: 1 });
    expect(checks.approval.planApproved).toBe(true);
  });

  it('simulates with assumed capacity, never above the campaign limit', async () => {
    const before = await outbound();
    const high = await simulate(individual, { mailboxes: 1, perMailboxDaily: 200 });
    const same = await simulate(individual, { mailboxes: 1, perMailboxDaily: 2 });
    const low = await simulate(individual, { mailboxes: 1, perMailboxDaily: 1 });

    expect(high.planning).toEqual({ mailboxes: 1, perMailboxDaily: 200 });
    expect(high.audience).toMatchObject({ unique: 6, eligible: 4, held: 1, blocked: 1, included: 4 });
    expect(high.forecast.totals).toMatchObject({ initial: 4, followUp1: 4, total: 8 });
    expect(high.forecast.problems).toEqual([]);
    expect(high.forecast.peakDay).toBe(2);
    expect(high.forecast.days).toEqual(same.forecast.days);
    expect(low.forecast.peakDay).toBe(1);
    expect(low.forecast.totals.total).toBe(8);
    expect(low.forecast.lastSendDate > high.forecast.lastSendDate).toBe(true);
    expect(low.forecast.sendingDays).toBeGreaterThan(high.forecast.sendingDays);
    expect(high.forecast.perMailbox.map((m: any) => m.email)).toEqual(['Assumed mailbox 1']);

    const two = await simulate(individual, { mailboxes: 2, perMailboxDaily: 200 });
    expect(two.forecast.perMailbox).toHaveLength(2);
    for (const m of two.forecast.perMailbox) expect(m.peak).toBeLessThanOrEqual(2);

    // No capacity sent: one mailbox at the campaign's own limit.
    const assumedDefault = await simulate(individual);
    expect(assumedDefault.planning).toEqual({ mailboxes: 1, perMailboxDaily: 2 });

    // The person without permission and the opted-out address are in neither scope.
    const eligibleScope = await simulate(individual, undefined, 'eligible');
    expect(eligibleScope.audience.included).toBe(4);
    const planned = await simulate(planMode, { mailboxes: 1, perMailboxDaily: 5 });
    expect(planned.audience.included).toBe(2);

    expect(high.realReadiness.ready).toBe(false);
    expect(high.realReadiness.reasons.join(' ')).toMatch(/OUTBOUND_SENDING=off/);
    expect(high.realReadiness.reasons.join(' ')).toMatch(/No mailbox is connected/);
    expect(await outbound()).toEqual(before);

    for (const planning of [
      { mailboxes: 11, perMailboxDaily: 1 },
      { mailboxes: 1, perMailboxDaily: 201 },
      { mailboxes: 0, perMailboxDaily: 1 },
    ]) {
      const bad = await call('POST', `${individual.base}/simulate`, { scope: 'approved', planning });
      expect([400, 422], JSON.stringify(bad.body)).toContain(bad.status);
    }
  });

  it('cannot launch, with sending off or on, and leaves no send or quota record', async () => {
    for (const c of [individual, planMode]) {
      const d = await ok('GET', c.base);
      for (const confirmPeople of [0, 2, 4]) {
        const res = await call('POST', `${c.base}/launch`, { expectedRevision: d.revision, confirmPeople });
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.error.code).toBe('sending_off');
        // Even on a server with sending on, planning can never launch: there is no mailbox.
        const on = await call(
          'POST',
          `${c.base}/launch`,
          { expectedRevision: d.revision, confirmPeople },
          world.owner.browser,
        );
        expect(on.status, JSON.stringify(on.body)).toBe(409);
        expect(on.body.error.code).toBe('cannot_launch');
        expect(on.body.error.message).toContain('Choose at least one sending mailbox');
      }
      const view = await call('GET', `${c.base}/sending`, undefined, world.owner.browser);
      expect(view.body.readiness.ready).toBe(0);
    }
    expect(await outbound()).toEqual(NOTHING);
  });
});

describe('after a mailbox is connected', () => {
  beforeAll(async () => {
    // The same database, now served with the provider double.
    browser = world.owner.browser;
    world.sim.addMailbox('google', SENDER, { displayName: 'Sam Sender' });
    const start = await ok('POST', '/mailboxes/connect', { provider: 'google', sending: true });
    world.sim.nextConsent = { account: SENDER };
    const consent = await fetch(start.authorizationUrl, { redirect: 'manual' });
    const back = new URL(consent.headers.get('location') ?? '');
    const connected = await followCallback(browser, `${back.pathname}${back.search}`);
    expect(connected.result).toBe('connected');
    world.mailboxIds.set(SENDER, connected.mailboxId ?? '');
    await world.sync(SENDER);
  }, 60_000);

  const choose = async (c: Campaign) => {
    const d = await ok('GET', c.base);
    const s = structuredClone(d.settings);
    s.senders.mailboxIds = [world.mailbox(SENDER)];
    s.limits.mailboxDaily = 200;
    await ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: s });
  };

  it('a connected but unchosen mailbox ends planning: sender required, nothing approvable', async () => {
    for (const c of [individual, planMode]) {
      const d = await ok('GET', c.base);
      expect(d.planning).toBe(false);
      expect(d.problems.map((p: any) => p.field)).toContain('senders');
    }
    const fresh = await draftCampaign('No sender chosen', 'individual', [id('gus')]);
    const d = await ok('GET', fresh.base);
    expect(d.planning).toBe(false);
    expect(d.problems.map((p: any) => p.field)).toContain('senders');
    const view = await draft(fresh, id('gus'));
    expect(view.steps.map((s: any) => s.state)).toEqual(['needs_details', 'needs_details']);
    expect(view.steps[0].body).not.toContain('[Your name]');
    const res = await call('POST', `${fresh.base}/drafts/${id('gus')}/initial/decision`, {
      decision: 'approved',
      fingerprint: view.steps[0].fingerprint,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    const sim = await simulate(fresh, { mailboxes: 3, perMailboxDaily: 100 }, 'eligible');
    expect(sim.planning).toBeNull();
    expect(sim.audience.included).toBe(0);
    const plan = await ok('GET', `${planMode.base}/plan`);
    expect(plan.approvable).toBe(false);
    for (const name of eligibleA) expect(await states(individual, id(name)), name).not.toContain('approved');
    expect(await outbound()).toEqual(NOTHING);
  });

  it('choosing it drops earlier approvals, keeps drafts and launches nothing by itself', async () => {
    await choose(individual);
    await choose(planMode);
    for (const [c, names] of [
      [individual, eligibleA],
      [planMode, eligibleB],
    ] as const) {
      for (const name of names) expect(await states(c, id(name)), name).not.toContain('approved');
      const checks = await ok('GET', `${c.base}/checks`);
      expect(checks.approval.fullyApproved).toBe(0);
      expect(checks.readiness.realReady).toBe(0);
    }
    const plan = await ok('GET', `${planMode.base}/plan`);
    expect(plan.approved).toBeNull();
    expect(plan.staleApproval).toBe(true);

    const ben = await draft(individual, id('ben'));
    expect(ben.steps[1].edited).toBe(true);
    expect(ben.steps[1].editSource.body).toBe('Ben, a hand written follow-up.\n\nFrom {{sender_name}}');
    expect(ben.steps[1].body).toBe('Ben, a hand written follow-up.\n\nFrom Sam Sender');
    expect(ben.steps[0].body).toContain('Regards,\nSam Sender');

    const pass = await dispatchPass(world.deps);
    expect(pass.fetched).toBe(0);
    await world.sync(SENDER);
    expect(await outbound()).toEqual(NOTHING);

    // Without new approvals a launch has nobody.
    const view = await ok('GET', `${individual.base}/sending`);
    expect(view.readiness.ready).toBe(0);
    const d = await ok('GET', individual.base);
    const res = await call('POST', `${individual.base}/launch`, { expectedRevision: d.revision, confirmPeople: 0 });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
  });

  it('after new approval and an explicit launch, simulated sending works', async () => {
    for (const name of eligibleA) await approveAll(individual, id(name));
    expect(await outbound()).toEqual(NOTHING);
    const launched = await world.launch(individual.base);
    expect(launched.status, JSON.stringify(launched.body)).toBe(200);
    expect(launched.body.added).toBe(4);

    const rows = await world.sql<{ lead_id: string; body: string }>(
      `select lead_id, body from coldoutbox.send_intents where campaign_id = $1`,
      [individual.id],
    );
    expect([...new Set(rows.map((r) => r.lead_id))].sort()).toEqual(eligibleA.map(id).sort());
    for (const r of rows) expect(r.body).not.toContain('[Your');

    await world.sendInitial(individual.id, id('ana'), SENDER);
    const [sent] = world.sentTo('ana@ana.example');
    expect(sent?.message.text).toContain('Regards,\nSam Sender');
    expect(sent?.message.text).not.toContain('[Your');
    // The other planned campaign was not launched along with it.
    const other = await world.sql<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_intents where campaign_id = $1`,
      [planMode.id],
    );
    expect(other[0]?.n).toBe(0);
    expect((await ok('GET', individual.base)).planning).toBe(false);
  });
});
