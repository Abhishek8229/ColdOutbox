/**
 * Compose (manual emails) on real PostgreSQL with the mailbox provider double, synthetic recipients on
 * reserved .test domains and fake clocks for the worker. Covers drafts, the exact preview, Send now and
 * Schedule send through the real worker decision, duplicate confirmations, edits, reschedules and
 * cancellations (also racing the worker), global limits shared with every other message, lowered
 * limits, zero capacity, do-not-contact, uncertain outcomes, crash recovery, Sending Activity and the
 * header counter, and workspace isolation.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  activityToday,
  composeDraft,
  composeOverview,
  composePreview,
  composeResult,
  createdInvitation,
  globalLimitsView,
  invitationAccepted,
  recipientCheck,
  sendingOverview,
  type ComposeDraft,
  type ComposePreview,
  type ComposeResult,
} from '@coldoutbox/contracts';
import { createMailProviders } from '@coldoutbox/providers';
import { dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { TestBrowser, adminQuery, apiHarness, attest, type ApiHarness } from '../support/api-harness.ts';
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
const boxes: { id: string; email: string; domain: string }[] = [];

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const api = (path: string, ws = owner.ws) => `/api/v1/workspaces/${ws}${path}`;
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, who: Who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const box = (i: number) => {
  const b = boxes[i];
  if (!b) throw new Error('missing mailbox');
  return b;
};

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

type Content = { mailboxId: string | null; recipient: string; subject: string; body: string; signature: string };
const content = (recipient: string, over: Partial<Content> = {}): Content => ({
  mailboxId: box(0).id,
  recipient,
  subject: `Hello from Compose`,
  body: 'Hi there,\n\nA short note about the project.',
  signature: 'Sam Rivera\nExample Studio',
  ...over,
});
type Schedule = { date: string; time: string; timeZone: string };
/** A UTC schedule `minutes` from now, to the minute. */
function inMinutes(minutes: number): { schedule: Schedule; at: number } {
  const at = Math.ceil((Date.now() + minutes * 60_000) / 60_000) * 60_000;
  const iso = new Date(at).toISOString();
  return { schedule: { date: iso.slice(0, 10), time: iso.slice(11, 16), timeZone: 'UTC' }, at };
}

async function newDraft(c: Content, who: Who = owner): Promise<ComposeDraft> {
  const res = await call('POST', api('/compose/drafts', who.ws), { content: c }, who);
  expect(res.statusCode, res.body).toBe(201);
  return composeDraft.parse(res.json());
}
async function preview(c: Content, schedule: Schedule | null = null, composeId: string | null = null) {
  const res = await call('POST', api('/compose/preview'), { composeId, content: c, schedule });
  expect(res.statusCode, res.body).toBe(200);
  return composePreview.parse(res.json());
}
async function confirm(d: ComposeDraft, c: Content, p: ComposePreview, schedule: Schedule | null = null) {
  return call('POST', api('/compose/send'), {
    composeId: d.id,
    expectedRevision: d.revision,
    content: c,
    schedule,
    fingerprint: p.fingerprint,
    confirm: true,
    ...attest(p),
  });
}
/** Draft, preview and confirm: the page's whole flow. */
async function compose(c: Content, schedule: Schedule | null = null): Promise<ComposeResult> {
  const d = await newDraft(c);
  const p = await preview(c, schedule);
  expect(p.ok, JSON.stringify(p.blockers)).toBe(true);
  const res = await confirm(d, c, p, schedule);
  expect(res.statusCode, res.body).toBe(202);
  return composeResult.parse(res.json());
}
const intent = async (id: string) =>
  (
    await admin<{
      status: string;
      reason: string | null;
      due_at: string | null;
      subject: string;
      recipient_email: string;
    }>(
      `select status, reason, due_at::text as due_at, subject, recipient_email from coldoutbox.send_intents where id = $1`,
      [id],
    )
  )[0];
const sentTo = (address: string) => sim.sent.filter((m) => m.to.toLowerCase() === address.toLowerCase());
/** Move recent reservations past the shared two-minute mailbox gap, inside the 24-hour window. */
const pastGap = () =>
  admin(
    `set session_replication_role = replica;
     update coldoutbox.send_intents set reserved_at = reserved_at - interval '3 minutes'
      where reserved_at > now() - interval '10 minutes';`,
  );
async function suppress(address: string) {
  await admin(
    `insert into coldoutbox.suppressions (workspace_id, email_hash, reason)
     values ($1::uuid, encode(sha256(convert_to($1::text || ':' || lower($2::text), 'UTF8')), 'hex'), 'manual')`,
    [owner.ws, address],
  );
}
async function setLimit(email: string, limit: number | null) {
  const v = globalLimitsView.parse((await call('GET', api('/sending/limits'))).json());
  const res = await call('PUT', api('/sending/limits'), {
    expectedVersion: v.version,
    mailboxes: [{ email, limit }],
    confirmIncrease: true,
  });
  expect(res.statusCode, res.body).toBe(200);
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  for (const e of ['one@alpha.test', 'two@alpha.test', 'three@bravo.test', 'four@bravo.test'])
    sim.addMailbox('google', e, { displayName: `Sam ${e.split('@')[0] ?? ''}` });
  const env = mailEnv(sim, testKeys(), { OUTBOUND_SENDING: 'simulated' });
  h = await apiHarness(database.url, { env });
  owner = await signIn('compose-owner');
  other = await signIn('compose-other');
  for (const e of ['one@alpha.test', 'two@alpha.test', 'three@bravo.test', 'four@bravo.test'])
    boxes.push({ id: await connect(e), email: e, domain: e.split('@')[1] ?? '' });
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

describe('drafts', () => {
  it('saves, reopens, updates and deletes drafts, refuses a stale save and keeps them private', async () => {
    const d = await newDraft(content('', { subject: 'Half written', body: 'Hi' }));
    expect(d).toMatchObject({ confirmed: false, revision: 1, recipient: '', mailboxEmail: 'one@alpha.test' });
    const saved = await call('PUT', api(`/compose/drafts/${d.id}`), {
      expectedRevision: 1,
      content: content('ana@person.test', { body: 'Hi Ana' }),
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(composeDraft.parse(saved.json())).toMatchObject({ revision: 2, recipient: 'ana@person.test' });
    // A save based on an old revision (another tab) changes nothing.
    const stale = await call('PUT', api(`/compose/drafts/${d.id}`), {
      expectedRevision: 1,
      content: content('x@y.test'),
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<{ error: { code: string } }>().error.code).toBe('stale_draft');
    const reopened = composeDraft.parse((await call('GET', api(`/compose/drafts/${d.id}`))).json());
    expect(reopened).toMatchObject({ body: 'Hi Ana', recipient: 'ana@person.test', revision: 2 });
    const list = await call('GET', api('/compose/drafts'));
    expect(list.json<{ drafts: { id: string }[] }>().drafts.map((x) => x.id)).toContain(d.id);
    // Drafts never use capacity and never appear as scheduled.
    expect(await admin(`select count(*)::int as n from coldoutbox.send_intents where kind = 'manual'`)).toEqual([
      { n: 0 },
    ]);
    // Another person's workspace cannot read, change or delete it.
    expect((await call('GET', api(`/compose/drafts/${d.id}`), undefined, other)).statusCode).toBe(404);
    expect((await call('GET', api(`/compose/drafts/${d.id}`, other.ws), undefined, other)).statusCode).toBe(404);
    expect((await call('DELETE', api(`/compose/drafts/${d.id}`, other.ws), undefined, other)).statusCode).toBe(404);
    expect((await call('DELETE', api(`/compose/drafts/${d.id}`))).statusCode).toBe(204);
    expect((await call('GET', api(`/compose/drafts/${d.id}`))).statusCode).toBe(404);
  });

  it('lists sending mailboxes with status and capacity, grouped by domain', async () => {
    const res = await call('GET', api('/compose'));
    expect(res.statusCode, res.body).toBe(200);
    const o = composeOverview.parse(res.json());
    expect(o.mode).toBe('simulated');
    expect(o.canSend).toBe(true);
    expect(o.mailboxes.map((m) => [m.domain, m.email, m.available, m.simulated])).toEqual([
      ['alpha.test', 'one@alpha.test', true, true],
      ['alpha.test', 'two@alpha.test', true, true],
      ['bravo.test', 'four@bravo.test', true, true],
      ['bravo.test', 'three@bravo.test', true, true],
    ]);
    expect(o.mailboxes[0]?.allowance).toMatchObject({ limit: 200, remaining: 200 });
    expect(o.mailboxes[0]?.displayName).toBe('Sam one');
  });
});

describe('send now', () => {
  it('previews the exact text with the signature once and the opt-out line', async () => {
    const c = content('ana@person.test', { body: 'Hi Ana,\n\nThanks.\n\nSam Rivera\nExample Studio' });
    const p = await preview(c);
    expect(p.ok).toBe(true);
    expect(p.from).toEqual({ address: 'one@alpha.test', name: 'Sam one', simulated: true });
    expect(p.text).toBe(`Hi Ana,\n\nThanks.\n\nSam Rivera\nExample Studio\n\n${p.footer}`);
    expect(p.text.match(/Sam Rivera/g)).toHaveLength(1);
    expect(p.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(p.capacity).toMatchObject({ effective: 200 });
    // Missing fields and a tracking link are blockers, never warnings.
    const bad = await preview(content('not-an-address', { subject: '', body: 'See https://bit.ly/x' }));
    expect(bad.ok).toBe(false);
    expect(bad.blockers.map((b) => b.field)).toEqual(expect.arrayContaining(['recipient', 'subject', 'body']));
    expect(bad.fingerprint).toBeNull();
  });

  it('submits once through the worker, whatever the number of confirmations', async () => {
    const c = content('ana@person.test');
    const d = await newDraft(c);
    const p = await preview(c);
    // A double click: two confirmations at once.
    const [a, b] = await Promise.all([confirm(d, c, p), confirm(d, c, p)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 202]);
    const first = composeResult.parse(a.json());
    const second = composeResult.parse(b.json());
    expect(first.intentId).toBe(second.intentId);
    expect([first.repeated, second.repeated].sort()).toEqual([false, true]);
    // A refresh and retry later: still the same one.
    const again = await confirm(d, c, p);
    expect(again.statusCode).toBe(200);
    expect(composeResult.parse(again.json()).repeated).toBe(true);
    expect(
      await admin(`select count(*)::int as n from coldoutbox.send_intents where operation_key like $1`, [
        `compose:${d.id}%`,
      ]),
    ).toEqual([{ n: 1 }]);
    // Queued is not sent.
    expect(first.status).toBe('scheduled');
    expect(first.statusText).toBe('Queued for the worker');
    expect(sentTo('ana@person.test')).toHaveLength(0);

    const before = sendingOverview.parse((await call('GET', api('/sending'))).json()).sentToday;
    expect(await dispatchIntent(deps, owner.ws, first.intentId)).toBe('accepted');
    expect(await dispatchIntent(deps, owner.ws, first.intentId)).not.toBe('accepted');
    const mail = sentTo('ana@person.test');
    expect(mail).toHaveLength(1);
    expect(mail[0]?.subject).toBe('Hello from Compose');
    expect(mail[0]?.text.replace(/\r\n/g, '\n').trim()).toBe(p.text);
    expect(mail[0]?.headers['list-unsubscribe'] ?? '').toContain('/api/v1/opt-out/');
    // Read back from the mailbox's Sent folder by its Message-ID: confirmed, not merely accepted.
    expect((await intent(first.intentId))?.status).toBe('sent');
    const shown = await call('GET', api(`/compose/emails/${d.id}`));
    expect(shown.json<{ status: string; statusText: string }>()).toMatchObject({
      status: 'sent',
      statusText: 'Sent',
    });
    // The header counter and Sending Activity count it once, as a manual email.
    expect(sendingOverview.parse((await call('GET', api('/sending'))).json()).sentToday).toBe(before + 1);
    const today = activityToday.parse((await call('GET', api('/sending/activity/today'))).json());
    expect(today.summary.byType.manual).toBe(1);
    // The draft is no longer a draft.
    const drafts = await call('GET', api('/compose/drafts'));
    expect(drafts.json<{ drafts: { id: string }[] }>().drafts.map((x) => x.id)).not.toContain(d.id);
  });

  it('refuses a confirmation whose preview no longer matches', async () => {
    const c = content('cat@person.test', { mailboxId: box(1).id });
    const d = await newDraft(c);
    const p = await preview(c);
    const changed = { ...c, subject: 'A different subject' };
    const res = await confirm(d, changed, p);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('preview_changed');
    expect(
      await admin(`select count(*)::int as n from coldoutbox.send_intents where recipient_email = 'cat@person.test'`),
    ).toEqual([{ n: 0 }]);
  });

  it('holds an email whose text was changed behind its confirmation', async () => {
    await pastGap();
    const r = await compose(content('dan@person.test', { mailboxId: box(1).id }));
    await admin(`update coldoutbox.send_intents set body = body || ' (changed)' where id = $1`, [r.intentId]);
    expect(await dispatchIntent(deps, owner.ws, r.intentId)).toBe('held');
    expect(await intent(r.intentId)).toMatchObject({ status: 'held', reason: 'confirmation_changed' });
    expect(sentTo('dan@person.test')).toHaveLength(0);
  });
});

describe('recipient history and restrictions', () => {
  it('warns about earlier contact without blocking, and never lets a warning override do-not-contact', async () => {
    const res = await call('POST', api('/compose/recipient'), { recipient: 'ANA@person.test' });
    const check = recipientCheck.parse(res.json());
    expect(check).toMatchObject({ valid: true, restriction: null, contactCount: 1 });
    expect(check.lastContact).toMatchObject({ kind: 'manual', label: 'Manual email', sender: 'one@alpha.test' });
    const p = await preview(content('ana@person.test', { mailboxId: box(2).id }));
    expect(p.ok).toBe(true);
    expect(p.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['contacted', 'recent_contact']));
    expect(p.warnings.find((w) => w.code === 'contacted')?.text).toMatch(/last contacted .* through one@alpha\.test/);

    await suppress('eve@person.test');
    const blocked = recipientCheck.parse(
      (await call('POST', api('/compose/recipient'), { recipient: 'eve@person.test' })).json(),
    );
    expect(blocked.restriction?.code).toBe('do_not_contact');
    const c = content('eve@person.test', { mailboxId: box(2).id });
    const d = await newDraft(c);
    const bp = await preview(c);
    expect(bp.ok).toBe(false);
    expect(bp.blockers.some((b) => b.field === 'recipient')).toBe(true);
    const sent = await confirm(d, c, { ...bp, fingerprint: 'f'.repeat(64) });
    expect(sent.statusCode).toBe(409);
    expect(sent.json<{ error: { code: string } }>().error.code).toBe('cannot_send');
  });

  it('holds a scheduled email when the person opts out before its time', async () => {
    const { schedule, at } = inMinutes(90);
    const r = await compose(content('fay@person.test', { mailboxId: box(2).id }), schedule);
    await suppress('fay@person.test');
    expect(await dispatchIntent({ ...deps, now: () => at + 5_000 }, owner.ws, r.intentId)).toBe('held');
    expect(await intent(r.intentId)).toMatchObject({ status: 'held', reason: 'do_not_contact' });
    expect(sentTo('fay@person.test')).toHaveLength(0);
  });

  it('applies the one-message-per-person-per-day rule shared with campaigns', async () => {
    await pastGap();
    // ana received a manual email today: another one waits a day, from any mailbox.
    const r = await compose(content('ana@person.test', { mailboxId: box(3).id }));
    expect(await dispatchIntent(deps, owner.ws, r.intentId)).toBe('rescheduled');
    const row = await intent(r.intentId);
    expect(row).toMatchObject({ status: 'scheduled', reason: 'limit_contact' });
    expect(Date.parse(row?.due_at ?? '')).toBeGreaterThan(Date.now() + 20 * 3_600_000);
    expect(sentTo('ana@person.test')).toHaveLength(1);
    expect(
      (
        await call('POST', api(`/compose/emails/${r.composeId}/cancel`), {
          expectedRevision: r.email.revision,
          confirm: true,
        })
      ).statusCode,
    ).toBe(200);
  });
});

describe('first contact', () => {
  const body = (d: ComposeDraft, c: Content, p: ComposePreview, schedule: Schedule, extra: object = {}) =>
    call('POST', api('/compose/send'), {
      composeId: d.id,
      expectedRevision: d.revision,
      content: c,
      schedule,
      fingerprint: p.fingerprint,
      confirm: true,
      ...extra,
    });
  const basis = { permission: { basis: 'referral', reference: 'Introduced by a shared contact' } };

  it('asks for a basis before writing to someone new, and checks it again at sending', async () => {
    const { schedule, at } = inMinutes(120);
    const c = content('new.person@person.test', { mailboxId: box(1).id });
    const d = await newDraft(c);
    const p = await preview(c, schedule);
    expect(p.contactBasis).toEqual({ state: 'missing', required: true });
    const refused = await body(d, c, p, schedule);
    expect(refused.statusCode).toBe(422);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe('contact_basis_required');
    const sent = await body(d, c, p, schedule, basis);
    expect(sent.statusCode, sent.body).toBe(202);
    const r = composeResult.parse(sent.json());
    const hash = `encode(sha256(convert_to($1::text || ':new.person@person.test', 'UTF8')), 'hex')`;
    expect(
      await admin(`select basis from coldoutbox.contact_permissions where workspace_id = $1 and email_hash = ${hash}`, [
        owner.ws,
      ]),
    ).toEqual([{ basis: 'referral' }]);
    // Withdrawn after it was confirmed: the worker holds it.
    await admin(
      `update coldoutbox.contact_permissions set withdrawn_at = now(), withdrawn_by = recorded_by, withdrawn_note = 'Test'
        where workspace_id = $1 and email_hash = ${hash}`,
      [owner.ws],
    );
    expect(await dispatchIntent({ ...deps, now: () => at + 5_000 }, owner.ws, r.intentId)).toBe('held');
    expect(await intent(r.intentId)).toMatchObject({ status: 'held', reason: 'no_permission' });
    expect(sentTo('new.person@person.test')).toHaveLength(0);
    // Writing again needs its own explicit decision.
    const again = await preview(c, schedule);
    expect(again.contactBasis).toEqual({ state: 'withdrawn', required: true });
    const d2 = await newDraft(c);
    const blocked = await body(d2, c, again, schedule, basis);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json<{ error: { code: string } }>().error.code).toBe('permission_withdrawn');
    const reinstated = await body(d2, c, again, schedule, {
      permission: { ...basis.permission, reinstateWithdrawn: true },
    });
    expect(reinstated.statusCode, reinstated.body).toBe(202);
  });

  it('asks again after the review date', async () => {
    const { schedule } = inMinutes(150);
    const c = content('dated@person.test', { mailboxId: box(1).id });
    const d = await newDraft(c);
    const p = await preview(c, schedule);
    expect((await body(d, c, p, schedule, basis)).statusCode).toBe(202);
    await admin(
      `set session_replication_role = replica;
       update coldoutbox.contact_permissions set review_on = current_date - 1
        where reference = 'Introduced by a shared contact' and withdrawn_at is null`,
    );
    expect((await preview(c, schedule)).contactBasis).toEqual({ state: 'expired', required: true });
  });
});

describe('schedule send', () => {
  it('never sends early, survives a worker restart and sends at its time', async () => {
    const { schedule, at } = inMinutes(120);
    const r = await compose(content('gus@person.test', { mailboxId: box(3).id }), schedule);
    expect(r.scheduledFor).toBe(new Date(at).toISOString());
    expect(r.email).toMatchObject({ status: 'scheduled', statusText: 'Scheduled', timeZone: 'UTC', editable: true });
    // Persisted on the server with its own schedule entry: no browser needed.
    const entry = await admin<{ due: string }>(
      `select due_at::text as due from coldoutbox.send_schedule where intent_id = $1`,
      [r.intentId],
    );
    expect(Date.parse(entry[0]?.due ?? '')).toBe(at);
    // Woken early (a resume, a recovery, a direct call): it goes back to its time, nothing is sent.
    expect(await dispatchIntent(deps, owner.ws, r.intentId)).toBe('rescheduled');
    expect(sentTo('gus@person.test')).toHaveLength(0);
    expect(Date.parse((await intent(r.intentId))?.due_at ?? '')).toBe(at);
    // A new worker process after a restart, at the chosen time.
    const restarted = { ...deps, workerId: randomUUID(), now: () => at + 2_000 };
    expect(await dispatchIntent(restarted, owner.ws, r.intentId)).toBe('accepted');
    expect(sentTo('gus@person.test')).toHaveLength(1);
  });

  it('rejects past and invalid times', async () => {
    const past = inMinutes(-30).schedule;
    const p = await preview(content('hal@person.test'), past);
    expect(p.ok).toBe(false);
    expect(p.blockers.map((b) => b.field)).toContain('schedule');
    const zone = await preview(content('hal@person.test'), { ...inMinutes(60).schedule, timeZone: 'Mars/Base' });
    expect(zone.blockers.map((b) => b.text)).toContain('Choose a valid time zone.');
  });

  it('edits, reschedules and cancels before submission, and refuses afterwards', async () => {
    const first = inMinutes(180);
    const r = await compose(content('ida@person.test', { mailboxId: box(3).id }), first.schedule);
    // Edit: the changed email is previewed and confirmed again; the same intent changes.
    const edited = content('ida@person.test', { mailboxId: box(3).id, subject: 'Updated subject' });
    const ep = await preview(edited, first.schedule, r.composeId);
    expect(ep.warnings.map((w) => w.code)).not.toContain('planned');
    const e1 = await call('PUT', api(`/compose/emails/${r.composeId}`), {
      expectedRevision: r.email.revision,
      content: edited,
      schedule: first.schedule,
      fingerprint: ep.fingerprint,
      confirm: true,
      ...attest(ep),
    });
    expect(e1.statusCode, e1.body).toBe(200);
    const after1 = composeResult.parse(e1.json());
    expect(after1.intentId).toBe(r.intentId);
    expect((await intent(r.intentId))?.subject).toBe('Updated subject');
    // A stale edit (an older revision) changes nothing.
    const stale = await call('PUT', api(`/compose/emails/${r.composeId}`), {
      expectedRevision: r.email.revision,
      content: edited,
      schedule: first.schedule,
      fingerprint: ep.fingerprint,
      confirm: true,
      ...attest(ep),
    });
    expect(stale.statusCode).toBe(409);
    // A new recipient replaces the intent (an intent never changes its recipient).
    const moved = content('ivo@person.test', { mailboxId: box(3).id, subject: 'Updated subject' });
    const mp = await preview(moved, first.schedule, r.composeId);
    const e2 = await call('PUT', api(`/compose/emails/${r.composeId}`), {
      expectedRevision: after1.email.revision,
      content: moved,
      schedule: first.schedule,
      fingerprint: mp.fingerprint,
      confirm: true,
      ...attest(mp),
    });
    expect(e2.statusCode, e2.body).toBe(200);
    const after2 = composeResult.parse(e2.json());
    expect(after2.intentId).not.toBe(r.intentId);
    expect(await intent(r.intentId)).toMatchObject({ status: 'cancelled', reason: 'replaced_by_edit' });
    // Reschedule: the same confirmed email at another time.
    const later = inMinutes(240);
    const rs = await call('POST', api(`/compose/emails/${r.composeId}/reschedule`), {
      expectedRevision: after2.email.revision,
      schedule: later.schedule,
      confirm: true,
    });
    expect(rs.statusCode, rs.body).toBe(200);
    const after3 = composeResult.parse(rs.json());
    expect(Date.parse((await intent(after2.intentId))?.due_at ?? '')).toBe(later.at);
    // Cancel: it never goes out, even at its time.
    const cancel = await call('POST', api(`/compose/emails/${r.composeId}/cancel`), {
      expectedRevision: after3.email.revision,
      confirm: true,
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(await intent(after2.intentId)).toMatchObject({ status: 'cancelled', reason: 'cancelled_by_user' });
    expect(await dispatchIntent({ ...deps, now: () => later.at + 1_000 }, owner.ws, after2.intentId)).toBe('skipped');
    expect(sentTo('ivo@person.test')).toHaveLength(0);
    const again = await call('POST', api(`/compose/emails/${r.composeId}/cancel`), {
      expectedRevision: composeResult.parse(cancel.json()).email.revision,
      confirm: true,
    });
    expect(again.statusCode).toBe(409);
    expect(again.json<{ error: { code: string } }>().error.code).toBe('already_submitted');
  });

  it('a cancellation racing the worker: exactly one of them wins, never both', async () => {
    await pastGap();
    const r = await compose(content('jo@person.test', { mailboxId: box(2).id }));
    const [cancel, outcome] = await Promise.all([
      call('POST', api(`/compose/emails/${r.composeId}/cancel`), { expectedRevision: r.email.revision, confirm: true }),
      dispatchIntent(deps, owner.ws, r.intentId),
    ]);
    const row = await intent(r.intentId);
    if (cancel.statusCode === 200) {
      expect(row?.status).toBe('cancelled');
      expect(sentTo('jo@person.test')).toHaveLength(0);
      expect(outcome).not.toBe('accepted');
    } else {
      expect(cancel.statusCode).toBe(409);
      expect(outcome).toBe('accepted');
      expect(sentTo('jo@person.test')).toHaveLength(1);
    }
  });
});

describe('global limits', () => {
  it('shares the mailbox limit with every other message, under concurrency, and shows zero capacity', async () => {
    const b = box(1);
    // Earlier use from the mailbox (synthetic, 20 hours ago): one of a limit of 3 is left.
    const used = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_intents
        where lower(sender_email) = $1 and reserved_at > now() - interval '24 hours'`,
      [b.email],
    );
    await setLimit(b.email, (used[0]?.n ?? 0) + 1);
    await pastGap();
    const one = await compose(content('kim@person.test', { mailboxId: b.id }));
    const two = await compose(content('lee@person.test', { mailboxId: b.id }));
    // Two workers at once for the last unit: exactly one is accepted, the other waits for the window.
    const outcomes = await Promise.all([
      dispatchIntent({ ...deps, workerId: randomUUID() }, owner.ws, one.intentId),
      dispatchIntent({ ...deps, workerId: randomUUID() }, owner.ws, two.intentId),
    ]);
    expect(outcomes.filter((o) => o === 'accepted')).toHaveLength(1);
    const waiting = outcomes[0] === 'accepted' ? two : one;
    expect(await intent(waiting.intentId)).toMatchObject({ status: 'scheduled', reason: 'limit_mailbox' });
    // The manual email took capacity every campaign on this mailbox shares.
    const v = globalLimitsView.parse((await call('GET', api('/sending/limits'))).json());
    expect(v.mailboxes.find((m) => m.email === b.email)?.allowance).toMatchObject({ remaining: 0, state: 'reached' });
    // Zero capacity is shown before confirming, with when it frees.
    const p = await preview(content('max@person.test', { mailboxId: b.id }));
    expect(p.ok).toBe(true);
    expect(p.capacity?.effective).toBe(0);
    expect(p.warnings.map((w) => w.code)).toContain('capacity');
    await setLimit(b.email, null);
  });

  it('defers a scheduled email when a limit is lowered after scheduling', async () => {
    const b = box(0);
    const { schedule, at } = inMinutes(60);
    const r = await compose(content('ned@person.test', { mailboxId: b.id }), schedule);
    await setLimit(b.email, 0);
    expect(await dispatchIntent({ ...deps, now: () => at + 1_000 }, owner.ws, r.intentId)).toBe('rescheduled');
    expect(await intent(r.intentId)).toMatchObject({ status: 'scheduled', reason: 'limit_mailbox' });
    expect(sentTo('ned@person.test')).toHaveLength(0);
    await setLimit(b.email, null);
  });
});

describe('uncertain outcomes and recovery', () => {
  it('holds a lost provider response as uncertain and never resends it', async () => {
    await pastGap();
    const r = await compose(content('oli@person.test', { mailboxId: box(2).id }));
    sim.loseSendResponses = 1;
    expect(await dispatchIntent(deps, owner.ws, r.intentId)).toBe('uncertain');
    expect(await dispatchIntent(deps, owner.ws, r.intentId)).toBe('skipped');
    expect(sentTo('oli@person.test')).toHaveLength(1);
    expect((await intent(r.intentId))?.status).toBe('unknown');
    const shown = await call('GET', api(`/compose/emails/${r.composeId}`));
    expect(shown.json<{ statusText: string; editable: boolean }>()).toMatchObject({
      statusText: 'Outcome uncertain',
      editable: false,
    });
  });

  it('turns a submission interrupted by a crash into uncertain, without sending', async () => {
    const r = await compose(content('pam@person.test', { mailboxId: box(3).id }));
    await admin(
      `update coldoutbox.send_intents set status = 'submitting', submitted_at = now() - interval '10 minutes',
              reserved_at = now() - interval '10 minutes' where id = $1`,
      [r.intentId],
    );
    const before = sim.sent.length;
    expect(await dispatchIntent(deps, owner.ws, r.intentId)).toBe('uncertain');
    expect(sim.sent.length).toBe(before);
    // Editing or cancelling is refused once it may have gone out.
    const cancel = await call('POST', api(`/compose/emails/${r.composeId}/cancel`), {
      expectedRevision: r.email.revision,
      confirm: true,
    });
    expect(cancel.statusCode).toBe(409);
  });
});

describe('workspace isolation', () => {
  it('keeps composed emails inside their workspace', async () => {
    expect((await call('GET', api('/compose/emails?which=recent'), undefined, other)).statusCode).toBe(404);
    const theirs = await call('GET', api('/compose/emails?which=recent', other.ws), undefined, other);
    expect(theirs.statusCode).toBe(200);
    expect(theirs.json<{ emails: unknown[] }>().emails).toEqual([]);
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('coldoutbox.workspace_id', $1, true)`, [other.ws]);
      expect((await client.query(`select * from coldoutbox.compose_emails`)).rows).toEqual([]);
      await expect(
        client.query(`insert into coldoutbox.compose_emails (workspace_id, created_by) values ($1, $2)`, [
          owner.ws,
          owner.userId,
        ]),
      ).rejects.toThrow();
    } finally {
      await client.query('rollback').catch(() => undefined);
      await client.end();
    }
  });
});

describe('recipient detection', () => {
  const rita = 'rita@lead-co.test';
  let leadId = '';
  const check = async (recipient: string, who: Who = owner) => {
    const res = await call('POST', api('/compose/recipient', who.ws), { recipient }, who);
    expect(res.statusCode, res.body).toBe(200);
    return recipientCheck.parse(res.json());
  };
  async function campaignWith(name: string) {
    const created = await call('POST', api('/campaigns'), { name });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json<{ id: string }>().id;
    const detail = await call('GET', api(`/campaigns/${id}`));
    const add = await call('POST', api(`/campaigns/${id}/audience`), {
      expectedRevision: detail.json<{ revision: number }>().revision,
      addLeadIds: [leadId],
    });
    expect(add.statusCode, add.body).toBe(200);
    return id;
  }

  it('finds an existing lead without any outreach, by the normalized address, and creates nothing', async () => {
    const created = await call('POST', api('/leads'), {
      email: rita,
      fields: { firstName: 'Rita', lastName: 'Moss', company: 'Lead Co', title: 'Chief Technology Officer' },
    });
    expect(created.statusCode, created.body).toBe(201);
    leadId = created.json<{ id: string }>().id;
    const leadsBefore = await admin(`select count(*)::int as n from coldoutbox.leads where workspace_id = $1`, [
      owner.ws,
    ]);
    const r = await check('  RITA@Lead-Co.TEST ');
    expect(r).toMatchObject({ valid: true, restriction: null, lastContact: null, contactCount: 0, replied: null });
    expect(r.lead).toMatchObject({ id: leadId, name: 'Rita Moss', company: 'Lead Co', archived: false });
    expect(r.campaigns).toEqual([]);
    expect(r.can).toEqual({ leads: true, campaigns: true, inbox: true });
    // Checking never creates a lead, and an address that is not in the workspace yields nothing.
    const unknown = await check('nobody@unknown-co.test');
    expect(unknown).toMatchObject({ valid: true, lead: null, lastContact: null, campaigns: [], planned: [] });
    const invalid = await check('not an address');
    expect(invalid.valid).toBe(false);
    expect(await admin(`select count(*)::int as n from coldoutbox.leads where workspace_id = $1`, [owner.ws])).toEqual(
      leadsBefore,
    );
    // Information only: it does not block, even before a mailbox is chosen.
    const p = await preview(content(rita, { mailboxId: null }));
    expect(p.blockers.map((b) => b.field)).toEqual(['mailbox']);
    expect(p.warnings).toEqual([expect.objectContaining({ code: 'lead', tone: 'info' })]);
  });

  it('tells draft campaign membership apart from active outreach, for several campaigns', async () => {
    const draft = await campaignWith('Spring draft');
    const active = await campaignWith('Job Outreach January');
    await admin(`update coldoutbox.campaigns set run_state = 'running', launched_at = now() where id = $1`, [active]);
    const r = await check(rita);
    expect(r.campaigns.map((x) => [x.name, x.state]).sort()).toEqual([
      ['Job Outreach January', 'active'],
      ['Spring draft', 'draft'],
    ]);
    expect(r.campaigns.find((x) => x.id === draft)?.stateText).toBe('Draft, not launched');
    const p = await preview(content(rita, { mailboxId: box(0).id }));
    expect(p.ok).toBe(true);
    expect(p.warnings.find((w) => w.code === 'campaign_active')).toMatchObject({ tone: 'warn' });
    expect(p.warnings.find((w) => w.code === 'campaign_active')?.text).toContain('Job Outreach January');
    expect(p.warnings.find((w) => w.code === 'campaign_draft')).toMatchObject({ tone: 'info' });
  });

  it('shows earlier emails, replies and scheduled email together, kept apart from each other', async () => {
    const conv = randomUUID();
    await admin(
      `insert into coldoutbox.mail_conversations (id, workspace_id, mailbox_id, provider_thread_id, subject, subject_key)
       values ($1, $2, $3, $4, 'Hello Rita', 'hello rita')`,
      [conv, owner.ws, box(0).id, `thr-${conv}`],
    );
    await admin(
      `insert into coldoutbox.conversation_leads (workspace_id, conversation_id, lead_id) values ($1, $2, $3)`,
      [owner.ws, conv, leadId],
    );
    await admin(
      `set session_replication_role = replica;
       insert into coldoutbox.send_intents (workspace_id, kind, operation_key, requested_by, mailbox_id, sender_email,
         sender_domain, recipient_email, email_hash, subject, body, status, reserved_at, submitted_at, accepted_at,
         sent_at, conversation_id, simulated)
       values ('${owner.ws}', 'manual', 'op-${randomUUID()}', '${owner.userId}', '${box(0).id}', '${box(0).email}',
         '${box(0).domain}', '${rita}', encode(sha256(convert_to('${owner.ws}:${rita}', 'UTF8')), 'hex'), 'Hello Rita',
         'Hello.', 'sent', now() - interval '5 days', now() - interval '5 days', now() - interval '5 days',
         now() - interval '5 days', '${conv}', true);`,
    );
    const replied = await check(rita);
    expect(replied.lastContact).toMatchObject({ kind: 'manual', sender: box(0).email, conversationId: conv });
    expect(replied.replied).toBeNull();
    await admin(
      `insert into coldoutbox.mail_messages (workspace_id, mailbox_id, conversation_id, provider_message_id,
         provider_thread_id, provider_version, direction, from_address, subject, received_at, folder, body_state)
       values ($1, $2, $3, $4, $5, 1, 'inbound', $6, 'Re: Hello Rita', now() - interval '3 days', 'inbox', 'not_kept')`,
      [owner.ws, box(0).id, conv, `msg-${conv}`, `thr-${conv}`, rita],
    );
    const { schedule } = inMinutes(24 * 60);
    await compose(content(rita, { mailboxId: box(1).id }), schedule);
    const r = await check(rita);
    expect(r.replied).toMatchObject({ conversationId: conv });
    expect(Date.parse(r.replied?.at ?? '')).toBeLessThan(Date.now() - 2 * 86_400_000);
    expect(r.planned[0]).toMatchObject({ kind: 'manual', status: 'scheduled' });
    expect(r.planned[0]?.composeId).toMatch(/^[0-9a-f-]{36}$/);
    const p = await preview(content(rita, { mailboxId: box(2).id }));
    expect(p.ok).toBe(true);
    expect(p.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(['lead', 'campaign_active', 'campaign_draft', 'contacted', 'replied', 'planned']),
    );
    expect(p.warnings.find((w) => w.code === 'contacted')?.text).toMatch(
      /5 days ago .* through two@alpha\.test|5 days ago .* through one@alpha\.test/,
    );
  });

  it('keeps an opt-out mandatory, with its own reason, and isolates other workspaces', async () => {
    const elsewhere = await check(rita, other);
    expect(elsewhere).toMatchObject({ lead: null, lastContact: null, contactCount: 0, campaigns: [], planned: [] });
    await admin(
      `insert into coldoutbox.suppressions (workspace_id, email_hash, reason)
       values ($1::uuid, encode(sha256(convert_to($1::text || ':' || $2::text, 'UTF8')), 'hex'), 'recipient_request')`,
      [owner.ws, rita],
    );
    const r = await check(rita);
    expect(r.restriction).toMatchObject({ code: 'do_not_contact' });
    expect(r.restriction?.text).toContain('opted out');
    const p = await preview(content(rita, { mailboxId: box(2).id }));
    expect(p.ok).toBe(false);
    expect(p.blockers.find((b) => b.field === 'recipient')?.text).toContain('opted out');
  });
});

describe('mailbox access', () => {
  let operator: Who;
  const repo = new URL('../..', import.meta.url);
  // Synthetic fixture: the test never reads a developer's own dev-mailboxes.local.json.
  const FIXTURE = 'tests/fixtures/dev-mailboxes.json';
  const isFixtureMailbox = (email: string) => /@(one|two|three)-dev\.test$/.test(email);
  const devScript = (...args: string[]) =>
    execFileSync(
      process.execPath,
      ['--conditions=@coldoutbox/source', 'scripts/dev-mailboxes.ts', '--workspace', owner.ws, ...args],
      {
        cwd: repo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH ?? '',
          SystemRoot: process.env.SystemRoot ?? '',
          DATABASE_URL: database.url,
          DATABASE_ADMIN_URL: cluster.adminUrl,
          OUTBOUND_SENDING: 'off',
          APP_ENV: 'development',
        },
      },
    );
  const overview = async (who: Who) =>
    composeOverview.parse((await call('GET', api('/compose'), undefined, who)).json());

  it('the development script refuses to run without a configuration file and adds nothing', async () => {
    const before = (await overview(owner)).mailboxes.length;
    expect(() => devScript('--config', 'tests/fixtures/missing-dev-mailboxes.json')).toThrow(/no configuration/);
    expect((await overview(owner)).mailboxes.length).toBe(before);
  });

  it('the development mailboxes get the access a real connection records, and the repair is idempotent', async () => {
    expect(devScript('--config', FIXTURE)).toMatch(
      /9 simulated mailboxes added, 0 already there; access recorded for 9\./,
    );
    const dev = (await overview(owner)).mailboxes.filter((m) => isFixtureMailbox(m.email));
    expect(dev).toHaveLength(9);
    expect(dev.every((m) => m.available && m.simulated)).toBe(true);
    // Rows created before the setup recorded access: the repair adds exactly that, and nothing on a rerun.
    await admin(
      `delete from coldoutbox.mailbox_access a using coldoutbox.mailboxes m
        where m.id = a.mailbox_id and m.workspace_id = $1 and m.provider_account_id like 'simulated:%'`,
      [owner.ws],
    );
    const without = (await overview(owner)).mailboxes.find(
      (m) => isFixtureMailbox(m.email) && m.email.startsWith('contact@'),
    );
    expect(without).toMatchObject({ available: false });
    expect(without?.problem).toContain('You connected this mailbox but have no access record');
    expect(devScript('--config', FIXTURE, '--repair-access')).toMatch(/access recorded for 9 simulated mailboxes/);
    expect(devScript('--config', FIXTURE, '--repair-access')).toMatch(/access recorded for 0 simulated mailboxes/);
    expect((await overview(owner)).mailboxes.every((m) => m.available)).toBe(true);
  });

  it('a member without access to a mailbox still cannot use it, whatever their role', async () => {
    const o = await signIn('compose-operator');
    const { secret } = createdInvitation.parse(
      (await call('POST', api('/invitations'), { email: o.email, role: 'operator' })).json(),
    );
    const accepted = await o.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
    o.browser.csrfToken = invitationAccepted.parse(accepted.json()).session.csrfToken;
    operator = { ...o, ws: owner.ws };
    const view = await overview(operator);
    expect(view.mailboxes.length).toBeGreaterThan(0);
    expect(view.mailboxes.every((m) => !m.available)).toBe(true);
    expect(view.mailboxes[0]?.problem).toContain('The person who connected it can give you access');
    const c = content('sam@person.test', { mailboxId: box(0).id });
    const p = await call('POST', api('/compose/preview'), { composeId: null, content: c, schedule: null }, operator);
    expect(composePreview.parse(p.json()).blockers.map((b) => b.field)).toContain('mailbox');
    // Their recipient check hides conversations of mailboxes they cannot read.
    const r = recipientCheck.parse(
      (await call('POST', api('/compose/recipient'), { recipient: 'rita@lead-co.test' }, operator)).json(),
    );
    expect(r.lastContact?.conversationId ?? null).toBeNull();
    expect(r.replied?.conversationId ?? null).toBeNull();
  });

  it('cleanup removes exactly the configured simulated mailboxes, once', async () => {
    const others = (await overview(owner)).mailboxes.filter((m) => !isFixtureMailbox(m.email)).length;
    expect(devScript('--config', FIXTURE, '--cleanup')).toMatch(/9 simulated mailboxes removed/);
    const after = (await overview(owner)).mailboxes;
    expect(after.filter((m) => isFixtureMailbox(m.email))).toEqual([]);
    expect(after).toHaveLength(others);
    expect(devScript('--config', FIXTURE, '--cleanup')).toMatch(/0 simulated mailboxes removed/);
  });
});
