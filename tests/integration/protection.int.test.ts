/**
 * S04 protection over HTTP on real PostgreSQL with the simulated mailbox
 * provider: a bounce blocks the address once (also when the same report is
 * read again), a delay and an out-of-office reply hold the person, a
 * provider refusal holds the sending mailbox, re-importing and restoring
 * never cancel a block, and another workspace cannot see or release any of it.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  bulkResult,
  companyPage,
  conversationDetail,
  conversationPage,
  deliverabilityOverview,
  leadDetail,
  protectionOverview,
} from '@coldoutbox/contracts';
import type { MailboxSyncDeps } from '../../apps/worker/src/jobs/mailbox-sync.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { importFile, launchWorker, queryLeads } from '../support/leads-harness.ts';
import { connectMailbox, leadsCsv, mailEnv, startSimulator, syncDeps, syncUntilIdle } from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';

const cluster = inject('testCluster');
const BOX = 'sender@ours.test';

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;
let sim: MailSimulator;
let deps: MailboxSyncDeps;
let owner: { browser: TestBrowser; ws: string };
let other: { browser: TestBrowser; ws: string };
let mailboxId = '';
const returnOn = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);

async function signIn(label: string) {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '' };
}

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

async function leadId(email: string): Promise<string> {
  const page = await queryLeads(owner.browser, owner.ws, { search: email, archived: 'include' });
  const id = page.rows.find((r) => r.email === email)?.id;
  if (!id) throw new Error(`no lead ${email}`);
  return id;
}

async function lead(email: string) {
  const res = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/${await leadId(email)}`);
  expect(res.statusCode, res.body).toBe(200);
  return leadDetail.parse(res.json());
}

async function protection(browser = owner.browser, ws = owner.ws) {
  const res = await browser.request('GET', `/api/v1/workspaces/${ws}/protection`);
  expect(res.statusCode, res.body).toBe(200);
  return protectionOverview.parse(res.json());
}

async function bulk(ids: string[], type: 'archive' | 'restore') {
  const selection = { kind: 'ids', ids };
  const p = bulkResult.parse(
    (
      await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk/preview`, {
        payload: { selection, action: { type } },
      })
    ).json(),
  );
  const res = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, {
    payload: { selection, action: { type }, expectedMatched: p.matched, selectionKey: p.selectionKey },
  });
  expect(res.statusCode, res.body).toBe(200);
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  const env = mailEnv(sim, undefined, { BLOCKLIST_MONITOR: 'simulated' });
  h = await apiHarness(database.url, { env });
  worker = await launchWorker(database.url);
  deps = syncDeps(h.db, h.boss, env);
  owner = await signIn('protect-owner');
  other = await signIn('protect-other');
  await importFile(
    owner.browser,
    owner.ws,
    leadsCsv(
      [
        { email: 'ana@client.test', name: 'Ana Lead', company: 'Client' },
        { email: 'bo@client.test', name: 'Bo Lead', company: 'Client' },
        { email: 'cy@client.test', name: 'Cy Lead', company: 'Client' },
      ],
      { contacted: true },
    ),
    { sourceName: 'Synthetic' },
  );
  sim.addMailbox('google', BOX);
  // A permanent failure, named by the report's own header.
  sim.deliver(BOX, {
    from: { address: 'mailer-daemon@googlemail.com', name: 'Mail Delivery Subsystem' },
    subject: 'Delivery Status Notification (Failure)',
    text: "Address not found\nYour message wasn't delivered to ana@client.test because the address couldn't be found.\n550 5.1.1 The email account that you tried to reach does not exist.",
    headers: [{ name: 'X-Failed-Recipients', value: 'ana@client.test' }],
  });
  // A temporary delay.
  sim.deliver(BOX, {
    from: { address: 'postmaster@client.test' },
    subject: 'Delivery delayed: Hello',
    text: 'Delivery to cy@client.test has been delayed. 4.4.1 The server will retry for 46 more hours.',
  });
  // The provider refuses to send more from this mailbox.
  sim.deliver(BOX, {
    from: { address: 'mailer-daemon@googlemail.com' },
    subject: 'Message not delivered',
    text: 'You have reached a limit for sending mail. Your message was not sent. 550 5.4.5 Daily user sending limit exceeded.',
  });
  // An automatic absence reply from a lead, with a return date.
  sim.deliver(BOX, {
    from: { address: 'bo@client.test', name: 'Bo Lead' },
    subject: 'Automatic reply: Hello',
    text: `I am out of the office and will be back on ${returnOn}. I have limited access to email.`,
    headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }],
    date: new Date(),
  });
  mailboxId = (await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: BOX })).mailboxId ?? '';
  await syncUntilIdle(deps, owner.ws, mailboxId);
});

afterAll(async () => {
  await worker.stop(5_000);
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('recipient protection from mail (1.08, 1.09, 1.17, 1.54)', () => {
  it('blocks a permanently failed address and keeps no report text', async () => {
    const ana = await lead('ana@client.test');
    expect(ana.suppressed).toBe(true);
    expect(ana.suppressions.map((s) => s.reason)).toEqual(['delivery_failure']);
    expect(ana.protection.events).toMatchObject([
      { kind: 'delivery_failure', category: 'permanent', reason: 'address_not_found', statusCode: '5.1.1' },
    ]);
    // The report was not a conversation, so nothing of it was stored as mail.
    const stored = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.mail_messages where subject like 'Delivery Status%'`,
    );
    expect(stored[0]?.n).toBe(0);
  });

  it('holds a delayed recipient and an absent one until the stated return date, not as a human reply', async () => {
    const p = await protection();
    const reasons = p.holds.filter((h) => h.applies).map((h) => [h.reason, h.lead?.email]);
    expect(reasons).toEqual(
      expect.arrayContaining([
        ['delivery_delayed', 'cy@client.test'],
        ['out_of_office', 'bo@client.test'],
      ]),
    );
    expect(p.holds.find((h) => h.reason === 'out_of_office')?.untilOn).toBe(returnOn);
    const list = conversationPage.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/conversations`)).json(),
    );
    const conv = list.conversations.find((c) => c.subject === 'Automatic reply: Hello');
    const detail = conversationDetail.parse(
      (
        await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/conversations/${conv?.id ?? ''}`)
      ).json(),
    );
    expect(detail.messages.map((m) => m.autoKind)).toEqual(['out_of_office']);
  });

  it('holds the sending mailbox on a provider restriction and shows it as blocked, never scored', async () => {
    const res = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/deliverability`);
    expect(res.statusCode, res.body).toBe(200);
    const d = deliverabilityOverview.parse(res.json());
    const box = d.mailboxes.find((m) => m.email === BOX);
    expect(box?.holds.map((h) => h.reason)).toEqual(['provider_restriction']);
    expect(box?.readiness.overall).toBe('blocked');
    expect(d.blocklist.mode).toBe('simulated');
    expect(d.failures.map((f) => f.category).sort()).toEqual(['permanent', 'sender_restriction', 'temporary']);
  });

  it('acts on a report once, even when the mailbox history is read again', async () => {
    const before = await admin<{ n: number }>(`select count(*)::int as n from coldoutbox.recipient_events`);
    sim.expireHistory(BOX);
    sim.deliver(BOX, { from: { address: 'friend@home.test' }, subject: 'Unrelated', text: 'Hi' });
    await syncUntilIdle(deps, owner.ws, mailboxId);
    await syncUntilIdle(deps, owner.ws, mailboxId);
    const after = await admin<{ n: number }>(`select count(*)::int as n from coldoutbox.recipient_events`);
    expect(before[0]?.n).toBe(4);
    expect(after[0]?.n).toBe(4);
    const entries = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.suppressions where reason = 'delivery_failure'`,
    );
    expect(entries[0]?.n).toBe(1);
  });
});

describe('blocks survive re-import, archive and restore (1.14, 1.37)', () => {
  it('keeps a blocked address blocked when it is imported again', async () => {
    await importFile(owner.browser, owner.ws, leadsCsv([{ email: 'ANA@client.test', name: 'Ana Again' }]), {
      sourceName: 'Second file',
    });
    expect((await lead('ana@client.test')).suppressed).toBe(true);
  });

  it('restores archived leads with their block and hold intact', async () => {
    const ids = [await leadId('ana@client.test'), await leadId('bo@client.test')];
    await bulk(ids, 'archive');
    const bin = await queryLeads(owner.browser, owner.ws, { archived: 'only' });
    expect(bin.rows.map((r) => [r.email, r.checks.suppressed, r.checks.onHold]).sort()).toEqual([
      ['ana@client.test', true, false],
      ['bo@client.test', false, true],
    ]);
    await bulk(ids, 'restore');
    const ana = await lead('ana@client.test');
    const bo = await lead('bo@client.test');
    expect(ana.archived).toBe(false);
    expect(ana.suppressed).toBe(true);
    expect(bo.protection.holds.filter((h) => h.applies).map((h) => h.reason)).toEqual(['out_of_office']);
  });

  it('never withdraws a recipient’s own stop request', async () => {
    const id = await leadId('cy@client.test');
    const confirm = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/${id}/opt-out`, {
      payload: {},
    });
    expect(confirm.statusCode, confirm.body).toBe(200);
    const withdraw = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/leads/${id}/do-not-contact/withdraw`,
      { payload: { note: 'Trying to undo' } },
    );
    expect(withdraw.statusCode).toBe(409);
    expect(withdraw.json<{ error: { code: string } }>().error.code).toBe('recipient_request');
  });
});

describe('company profiles and isolation (1.31)', () => {
  it('groups the leads of one company with their protection', async () => {
    const res = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/companies`);
    expect(res.statusCode, res.body).toBe(200);
    const client = companyPage.parse(res.json()).rows.find((c) => c.key === 'client.test');
    expect(client).toMatchObject({ contacts: 3, doNotContact: 2 });
    const hold = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/company/holds`, {
      payload: { key: 'client.test', note: 'Talking to their recruiter' },
    });
    expect(hold.statusCode, hold.body).toBe(200);
    expect((await lead('ana@client.test')).protection.holds.some((h) => h.scope === 'company')).toBe(true);
  });

  it('refuses another workspace every read and release', async () => {
    const holdId = (await protection()).holds.find((h) => !h.releasedAt)?.id ?? '';
    for (const path of ['protection', 'companies', 'company?key=client.test', 'deliverability', 'do-not-contact']) {
      const res = await other.browser.request('GET', `/api/v1/workspaces/${owner.ws}/${path}`);
      expect(res.statusCode, path).toBe(404);
    }
    const own = await other.browser.request('GET', `/api/v1/workspaces/${other.ws}/company?key=client.test`);
    expect(own.statusCode).toBe(404);
    const release = await other.browser.request('POST', `/api/v1/workspaces/${other.ws}/holds/${holdId}/release`, {
      payload: { note: 'Not mine to release' },
    });
    expect(release.statusCode).toBe(404);
    expect((await protection(other.browser, other.ws)).holds).toEqual([]);
  });
});
