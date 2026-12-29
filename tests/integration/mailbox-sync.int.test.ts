/**
 * Mailbox synchronisation (S03) on real PostgreSQL against the provider
 * double: only work conversations are kept, bodies are fetched for those
 * only and stored sealed as plain text, duplicates and out-of-order events
 * change nothing, positions advance only with saved pages, expired history
 * and invalid folder positions recover, moved messages keep their identity,
 * revoked authorization stops all work, and two workers never sync one
 * mailbox at once.
 */
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createKeyring } from '@coldoutbox/runtime';
import { sealingContext } from '@coldoutbox/core';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import {
  runMailboxSync,
  startMailboxScheduler,
  type MailboxSyncDeps,
} from '../../apps/worker/src/jobs/mailbox-sync.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { importFile, launchWorker } from '../support/leads-harness.ts';
import {
  TEST_KEY_ID,
  connectMailbox,
  leadsCsv,
  mailEnv,
  overview,
  startSimulator,
  syncDeps,
  syncUntilIdle,
  testKeys,
} from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;
let sim: MailSimulator;
let env: Record<string, string>;
let deps: MailboxSyncDeps;
const keys = testKeys();

const LEADS = [
  { email: 'lena@client-one.test', name: 'Lena Lead', company: 'Client One' },
  { email: 'omar@client-two.test', name: 'Omar Lead', company: 'Client Two' },
  { email: 'pia@client-three.test', name: 'Pia Lead', company: 'Client Three' },
];

async function signIn(label: string) {
  const who = syntheticIdentity(label);
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, who);
  return { who, browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

async function workspaceWithLeads(label: string) {
  const owner = await signIn(label);
  await importFile(owner.browser, owner.ws, leadsCsv(LEADS, { contacted: true }), { sourceName: 'Synthetic list' });
  return owner;
}

const q = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

async function messages(mailboxId: string) {
  return q<{
    provider_message_id: string;
    conversation_id: string | null;
    body_state: string;
    folder: string;
    unread: boolean;
    removed_at: Date | null;
    subject: string;
    body_sealed: Buffer | null;
    workspace_id: string;
  }>(
    `select provider_message_id, conversation_id, body_state, folder, unread, removed_at, subject, body_sealed, workspace_id
       from coldoutbox.mail_messages where mailbox_id = $1 order by received_at`,
    [mailboxId],
  );
}

const keyring = createKeyring(keys, TEST_KEY_ID);
const openBody = (workspaceId: string, mailboxId: string, providerId: string, sealed: Buffer | null) =>
  sealed ? keyring.openText(sealed, sealingContext.body(workspaceId, mailboxId, providerId)) : null;

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  env = mailEnv(sim, keys);
  h = await apiHarness(database.url, { env });
  // The worker runs imports only; these tests drive mailbox sync directly, one run at a time.
  worker = await launchWorker(database.url);
  deps = syncDeps(h.db, h.boss, env);
});

afterAll(async () => {
  await worker.stop(5_000);
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('Gmail', () => {
  it('keeps only conversations with leads, reads only their bodies, and stores safe text', async () => {
    const owner = await workspaceWithLeads('gmail-baseline');
    const box = 'gm1@alpha.test';
    sim.addMailbox('google', box);
    const intro = sim.deliver(box, {
      from: { address: box },
      to: [{ address: 'lena@client-one.test', name: 'Lena' }],
      subject: 'Introduction',
      text: 'Hello Lena, a short note.',
    });
    const reply = sim.reply(box, intro, { from: { address: 'lena@client-one.test', name: 'Lena' }, text: 'Thanks!' });
    // A colleague answers in the same thread: part of the work conversation.
    sim.reply(box, reply, {
      from: { address: 'colleague@client-one.test' },
      text: 'Copying in my colleague.',
      toList: [{ address: box }],
    });
    // A lead replies from a new thread with standard reply headers.
    sim.deliver(box, {
      from: { address: 'omar@client-two.test' },
      subject: 'Different subject entirely',
      html: '<p>Hi <b>there</b></p><script>alert(1)</script><img src="https://tracker.example/p.gif" onerror="x()"><a href="https://example.com/x">link text</a>\u202Egnp.exe',
    });
    // Personal and unrelated mail stays in the mailbox.
    const personal = sim.deliver(box, { from: { address: 'friend@gmail.test' }, subject: 'Dinner?', text: 'Private.' });
    const newsletter = sim.deliver(box, {
      from: { address: 'news@shop.test' },
      subject: 'Introduction',
      text: 'A sale.',
    });
    sim.deliver(box, {
      from: { address: box },
      to: [{ address: 'pia@client-three.test' }],
      subject: 'Draft',
      draft: true,
    });
    // Same subject, from a lead's company domain but not a lead: held for review, never matched.
    const maybe = sim.deliver(box, {
      from: { address: 'someone@client-one.test' },
      subject: 'RE: Introduction',
      text: 'Is this related?',
    });

    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    expect(await syncUntilIdle(deps, owner.ws, id)).toEqual(['synced']);

    const rows = await messages(id);
    const kept = rows.filter((r) => r.conversation_id !== null);
    expect(kept).toHaveLength(4);
    expect(rows.map((r) => r.provider_message_id)).not.toContain(personal.id);
    expect(rows.map((r) => r.provider_message_id)).not.toContain(newsletter.id);
    expect(kept.every((r) => r.body_state === 'stored' && r.workspace_id === owner.ws)).toBe(true);
    const held = rows.find((r) => r.provider_message_id === maybe.id);
    expect(held).toMatchObject({ conversation_id: null, body_state: 'not_kept', body_sealed: null });

    // Bodies were downloaded only for kept messages; everything else was read as headers only.
    const full = sim
      .requestsFor(box)
      .filter((r) => r.path.startsWith('/gmail/messages/') && (r.query ?? '').includes('format=full'))
      .map((r) => r.path.split('/').pop());
    expect(full.sort()).toEqual(kept.map((r) => r.provider_message_id).sort());
    // Untrusted HTML became inert text: no markup, script, remote image or bidi override survives.
    const html = kept.find((r) => r.subject === 'Different subject entirely');
    const text = openBody(owner.ws, id, html?.provider_message_id ?? '', html?.body_sealed ?? null) ?? '';
    expect(text).toContain('Hi there');
    expect(text).toContain('link text');
    expect(text).not.toMatch(/<|script|alert|tracker\.example|onerror|\u202E/);

    const conversations = await q<{ n: number }>(
      `select count(*)::int as n from coldoutbox.mail_conversations where mailbox_id = $1`,
      [id],
    );
    expect(conversations[0]?.n).toBe(2);
    const reviews = await q<{ n: number }>(
      `select count(*)::int as n from coldoutbox.mail_match_reviews where mailbox_id = $1 and status = 'open'`,
      [id],
    );
    expect(reviews[0]?.n).toBe(1);
    const view = await overview(owner.browser, owner.ws);
    expect(view.domains[0]?.mailboxes[0]?.sync).toMatchObject({ phase: 'incremental', coverage: 'complete' });
    expect(view.domains[0]?.activity.conversations).toBe(2);
  });

  it('applies new mail, read state and deletions once, whatever order or how often they arrive', async () => {
    const owner = await workspaceWithLeads('gmail-incremental');
    const box = 'gm2@alpha.test';
    sim.addMailbox('google', box);
    const first = sim.deliver(box, { from: { address: 'pia@client-three.test' }, subject: 'Hello', text: 'One' });
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    await syncUntilIdle(deps, owner.ws, id);
    const position = await q<{ cursor: { historyId: string } }>(
      `select cursor from coldoutbox.mailbox_sync_state where mailbox_id = $1`,
      [id],
    );
    const before = position[0]?.cursor.historyId ?? '';

    const second = sim.reply(box, first, { from: { address: box }, text: 'Two' });
    sim.markRead(box, first.id);
    await syncUntilIdle(deps, owner.ws, id);
    let rows = await messages(id);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.provider_message_id === first.id)?.unread).toBe(false);

    // The same history replayed (a lost position, a duplicate notification): no change.
    await q(
      `update coldoutbox.mailbox_sync_state set cursor = jsonb_build_object('historyId', $2::text) where mailbox_id = $1`,
      [id, before],
    );
    await syncUntilIdle(deps, owner.ws, id);
    rows = await messages(id);
    expect(rows).toHaveLength(2);
    const conv = await q<{ message_count: number; unread_count: number }>(
      `select message_count, unread_count from coldoutbox.mail_conversations where mailbox_id = $1`,
      [id],
    );
    expect(conv).toEqual([{ message_count: 2, unread_count: 0 }]);

    // A deletion, then the older "added" event replayed out of order: it stays deleted.
    sim.deleteMessage(box, second.id);
    await syncUntilIdle(deps, owner.ws, id);
    await q(
      `update coldoutbox.mailbox_sync_state set cursor = jsonb_build_object('historyId', $2::text) where mailbox_id = $1`,
      [id, before],
    );
    await syncUntilIdle(deps, owner.ws, id);
    rows = await messages(id);
    expect(rows.find((r) => r.provider_message_id === second.id)?.removed_at).not.toBeNull();
    expect(
      (
        await q<{ message_count: number }>(
          `select message_count from coldoutbox.mail_conversations where mailbox_id = $1`,
          [id],
        )
      )[0]?.message_count,
    ).toBe(1);
  });

  it('rebuilds after expired history, picks up what arrived in the gap, and records it', async () => {
    const owner = await workspaceWithLeads('gmail-expired');
    const box = 'gm3@alpha.test';
    sim.addMailbox('google', box);
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'Before', text: 'a' });
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    await syncUntilIdle(deps, owner.ws, id);
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'In the gap', text: 'b' });
    sim.expireHistory(box);
    const outcomes = await syncUntilIdle(deps, owner.ws, id);
    expect(outcomes).toEqual(['more', 'synced']);
    const rows = await messages(id);
    expect(rows.map((r) => r.subject).sort()).toEqual(['Before', 'In the gap']);
    const state = await q<{ phase: string; history_rebuilds: number; coverage: string }>(
      `select phase, history_rebuilds, coverage from coldoutbox.mailbox_sync_state where mailbox_id = $1`,
      [id],
    );
    expect(state[0]).toEqual({ phase: 'incremental', history_rebuilds: 1, coverage: 'complete' });
    const activity = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`);
    expect(activity.body).toContain('mailbox.history_rebuilt');
  });

  it('keeps the position where it was when a page fails, then resumes without duplicates', async () => {
    const owner = await workspaceWithLeads('gmail-interrupt');
    const box = 'gm4@alpha.test';
    sim.addMailbox('google', box);
    for (let i = 0; i < 130; i += 1) {
      sim.deliver(box, {
        from: { address: i % 2 ? 'omar@client-two.test' : `stranger${String(i)}@else.test` },
        subject: `Note ${String(i)}`,
        text: `n${String(i)}`,
      });
    }
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    // The second page of the listing fails: the first page's messages are saved, its position kept.
    sim.fail('google', /^\/gmail\/messages$/, 503, 1);
    let outcome = await runMailboxSync(deps, owner.ws, id, new AbortController().signal);
    expect(outcome).toBe('retry_later');
    const state = await q<{ last_error: string; consecutive_failures: number }>(
      `select last_error, consecutive_failures from coldoutbox.mailbox_sync_state where mailbox_id = $1`,
      [id],
    );
    expect(state[0]).toEqual({ last_error: 'provider_unavailable', consecutive_failures: 1 });
    // Due again only after the backoff; run it now to finish.
    outcome = await runMailboxSync(deps, owner.ws, id, new AbortController().signal);
    expect(['synced', 'more']).toContain(outcome);
    await syncUntilIdle(deps, owner.ws, id);
    const rows = await messages(id);
    expect(rows).toHaveLength(65);
    expect(new Set(rows.map((r) => r.provider_message_id)).size).toBe(65);
    const after = await q<{ consecutive_failures: number; last_error: string | null }>(
      `select consecutive_failures, last_error from coldoutbox.mailbox_sync_state where mailbox_id = $1`,
      [id],
    );
    expect(after[0]).toEqual({ consecutive_failures: 0, last_error: null });
  });

  it('waits as long as the provider asks when rate limited', async () => {
    const owner = await workspaceWithLeads('gmail-rate');
    const box = 'gm5@alpha.test';
    sim.addMailbox('google', box);
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    sim.fail('google', /^\/gmail\/profile$/, 429, 1, 120);
    expect(await runMailboxSync(deps, owner.ws, id, new AbortController().signal)).toBe('retry_later');
    const due = await q<{ seconds: number; last_error: string }>(
      `select extract(epoch from (sc.next_sync_at - now()))::int as seconds, s.last_error
         from coldoutbox.mailbox_sync_schedule sc join coldoutbox.mailbox_sync_state s using (mailbox_id)
        where mailbox_id = $1`,
      [id],
    );
    expect(due[0]?.last_error).toBe('rate_limited');
    expect(due[0]?.seconds).toBeGreaterThan(100);
    expect(due[0]?.seconds).toBeLessThanOrEqual(120);
  });

  it('stops all work and asks to reconnect when Google revokes the authorization', async () => {
    const owner = await workspaceWithLeads('gmail-revoked');
    const box = 'gm6@alpha.test';
    sim.addMailbox('google', box);
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    await syncUntilIdle(deps, owner.ws, id);
    sim.revoke(box);
    sim.expireAccessTokens();
    expect(await runMailboxSync(deps, owner.ws, id, new AbortController().signal)).toBe('authorization_lost');
    const view = await overview(owner.browser, owner.ws);
    expect(view.domains[0]?.mailboxes[0]).toMatchObject({ status: 'reconnect_required', statusReason: 'revoked' });
    expect(view.needsAttention).toBe(1);
    const left = await q<{ creds: number; scheduled: number }>(
      `select (select count(*)::int from coldoutbox.mailbox_credentials where mailbox_id = $1) as creds,
              (select count(*)::int from coldoutbox.mailbox_sync_schedule where mailbox_id = $1 and next_sync_at is not null) as scheduled`,
      [id],
    );
    expect(left[0]).toEqual({ creds: 0, scheduled: 0 });
    const before = sim.requests.length;
    expect(await runMailboxSync(deps, owner.ws, id, new AbortController().signal)).toBe('busy');
    expect(sim.requests.length).toBe(before);
    const activity = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`);
    expect(activity.body).toContain('mailbox.authorization_lost');
    // Reconnecting brings it back with its history.
    const back = await connectMailbox(
      owner.browser,
      owner.ws,
      sim,
      'google',
      { account: box },
      { reconnectMailboxId: id },
    );
    expect(back.result).toBe('reconnected');
    expect(await syncUntilIdle(deps, owner.ws, id)).toEqual(['synced']);
  });

  it('stops at its next step when the mailbox is disconnected during a sync', async () => {
    const owner = await workspaceWithLeads('gmail-cut');
    const box = 'gm7@alpha.test';
    sim.addMailbox('google', box);
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'Mid sync', text: 'x' });
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    const gate = sim.hold('google', /^\/gmail\/v1\/users\/me\/messages$/);
    const run = runMailboxSync(deps, owner.ws, id, new AbortController().signal);
    await gate.reached;
    const cut = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/${id}/disconnect`);
    expect(cut.statusCode).toBe(200);
    gate.release();
    expect(await run).toBe('stopped');
    expect(await messages(id)).toHaveLength(0);
  });

  it('lets only one worker sync a mailbox at a time', async () => {
    const owner = await workspaceWithLeads('gmail-race');
    const box = 'gm8@alpha.test';
    sim.addMailbox('google', box);
    for (let i = 0; i < 5; i += 1)
      sim.deliver(box, { from: { address: 'pia@client-three.test' }, subject: `R${String(i)}`, text: 'r' });
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    const results = await Promise.all([
      runMailboxSync(deps, owner.ws, id, new AbortController().signal),
      runMailboxSync(deps, owner.ws, id, new AbortController().signal),
      runMailboxSync(deps, owner.ws, id, new AbortController().signal),
    ]);
    expect(results.filter((r) => r === 'busy')).toHaveLength(2);
    expect(await messages(id)).toHaveLength(5);
  });

  it('keeps refreshed tokens, sealed', async () => {
    const owner = await workspaceWithLeads('gmail-refresh');
    const box = 'gm9@alpha.test';
    sim.addMailbox('google', box);
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    const read = () =>
      q<{ sealed: Buffer }>(`select sealed from coldoutbox.mailbox_credentials where mailbox_id = $1`, [id]);
    const before = (await read())[0]?.sealed.toString('hex');
    sim.expireAccessTokens();
    expect(await syncUntilIdle(deps, owner.ws, id)).toEqual(['synced']);
    const after = (await read())[0]?.sealed ?? Buffer.alloc(0);
    expect(after.toString('hex')).not.toBe(before);
    const opened = JSON.parse(keyring.openText(after, sealingContext.credential(owner.ws, id))) as {
      accessToken: string;
    };
    expect(opened.accessToken).toMatch(/^at\./);
    // Sealed values are bound to their row: opening one under another mailbox's context fails.
    expect(() => keyring.openText(after, sealingContext.credential(owner.ws, crypto.randomUUID()))).toThrow();
  });
});

describe('Microsoft Graph', () => {
  it('syncs every folder with immutable IDs and follows moves without duplicates', async () => {
    const owner = await workspaceWithLeads('graph-baseline');
    const box = 'ms1@gamma.test';
    sim.addMailbox('microsoft', box);
    const rules = sim.addFolder(box, 'Clients (rule)', 'inbox');
    const a = sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'In the inbox', text: 'a' });
    sim.deliver(box, {
      from: { address: 'omar@client-two.test' },
      subject: 'Moved by a rule',
      text: 'b',
      folder: rules,
    });
    sim.deliver(box, { from: { address: 'pia@client-three.test' }, subject: 'Junk?', text: 'c', folder: 'junkemail' });
    sim.reply(box, a, { from: { address: box }, text: 'Sent reply' });
    sim.deliver(box, { from: { address: 'friend@private.test' }, subject: 'Personal', text: 'private' });
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'microsoft', { account: box });
    const id = out.mailboxId ?? '';
    await syncUntilIdle(deps, owner.ws, id);
    let rows = await messages(id);
    expect(rows.map((r) => [r.subject, r.folder]).sort()).toEqual([
      ['In the inbox', 'inbox'],
      ['Junk?', 'spam'],
      ['Moved by a rule', 'other'],
      ['Re: In the inbox', 'sent'],
    ]);
    expect(rows.every((r) => r.body_state === 'stored')).toBe(true);
    // Every request asked for immutable IDs: the stored IDs have no folder part.
    expect(rows.every((r) => !r.provider_message_id.includes('~'))).toBe(true);
    // The personal message's body was never requested.
    const personal = [...sim.mailbox(box).messages.values()].find((m) => m.subject === 'Personal');
    expect(sim.requests.some((r) => r.path === `/graph/me/messages/${personal?.id ?? ''}`)).toBe(false);

    // Move inbox -> archive: one message, new folder, nothing removed.
    sim.move(box, a.id, 'archive');
    await syncUntilIdle(deps, owner.ws, id);
    rows = await messages(id);
    expect(rows).toHaveLength(4);
    expect(rows.find((r) => r.provider_message_id === a.id)).toMatchObject({ folder: 'archive', removed_at: null });

    // Deleted for good: kept as removed, not counted.
    sim.deleteMessage(box, a.id);
    await syncUntilIdle(deps, owner.ws, id);
    rows = await messages(id);
    expect(rows.find((r) => r.provider_message_id === a.id)?.removed_at).not.toBeNull();
  });

  it('starts a folder again when its position is no longer valid (410)', async () => {
    const owner = await workspaceWithLeads('graph-reset');
    const box = 'ms2@gamma.test';
    sim.addMailbox('microsoft', box);
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'Before reset', text: 'a' });
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'microsoft', { account: box });
    const id = out.mailboxId ?? '';
    await syncUntilIdle(deps, owner.ws, id);
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'After reset', text: 'b' });
    sim.resetDelta(box, 'inbox');
    await syncUntilIdle(deps, owner.ws, id);
    const rows = await messages(id);
    expect(rows.map((r) => r.subject).sort()).toEqual(['After reset', 'Before reset']);
    const folder = await q<{ resets: number }>(
      `select resets from coldoutbox.mailbox_folders where mailbox_id = $1 and well_known = 'inbox'`,
      [id],
    );
    expect(folder[0]?.resets).toBe(1);
  });

  it('stops all work when Microsoft refuses the refresh token, and stores rotated tokens', async () => {
    const owner = await workspaceWithLeads('graph-revoked');
    const box = 'ms3@gamma.test';
    sim.addMailbox('microsoft', box);
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'microsoft', { account: box });
    const id = out.mailboxId ?? '';
    const read = () =>
      q<{ sealed: Buffer }>(`select sealed from coldoutbox.mailbox_credentials where mailbox_id = $1`, [id]);
    const before = (await read())[0]?.sealed.toString('hex');
    sim.expireAccessTokens();
    await syncUntilIdle(deps, owner.ws, id);
    expect((await read())[0]?.sealed.toString('hex')).not.toBe(before);
    sim.revoke(box);
    sim.expireAccessTokens();
    expect(await runMailboxSync(deps, owner.ws, id, new AbortController().signal)).toBe('authorization_lost');
    expect((await overview(owner.browser, owner.ws)).domains[0]?.mailboxes[0]?.status).toBe('reconnect_required');
  });
});

describe('isolation', () => {
  it('never lets one workspace see another workspace mail, through the API or the database role', async () => {
    const a = await workspaceWithLeads('iso-sync-a');
    const b = await workspaceWithLeads('iso-sync-b');
    const box = 'iso1@alpha.test';
    sim.addMailbox('google', box);
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'Only for A', text: 'secret-a' });
    const out = await connectMailbox(a.browser, a.ws, sim, 'google', { account: box });
    await syncUntilIdle(deps, a.ws, out.mailboxId ?? '');
    const listA = await a.browser.request('GET', `/api/v1/workspaces/${a.ws}/inbox/conversations`);
    const conversationId = listA.json<{ conversations: { id: string }[] }>().conversations[0]?.id ?? '';
    expect(conversationId).not.toBe('');
    // B has a lead with the same address, but the conversation is A's.
    const listB = await b.browser.request('GET', `/api/v1/workspaces/${b.ws}/inbox/conversations`);
    expect(listB.json<{ conversations: unknown[] }>().conversations).toEqual([]);
    expect(
      (await b.browser.request('GET', `/api/v1/workspaces/${b.ws}/inbox/conversations/${conversationId}`)).statusCode,
    ).toBe(404);
    expect(
      (await b.browser.request('GET', `/api/v1/workspaces/${a.ws}/inbox/conversations/${conversationId}`)).statusCode,
    ).toBe(404);
    // The runtime role sees nothing without context.
    const pg = await import('pg');
    const client = new pg.default.Client({ connectionString: database.url });
    await client.connect();
    try {
      for (const table of [
        'mailboxes',
        'mail_messages',
        'mail_conversations',
        'mailbox_credentials',
        'mailbox_sync_schedule',
      ]) {
        const res = await client.query(`select count(*)::int as n from coldoutbox.${table}`);
        expect((res.rows[0] as { n: number }).n, table).toBe(0);
      }
    } finally {
      await client.end();
    }
  });
});

describe('key rotation', () => {
  it('re-seals credentials and bodies under the new key, after which the old key can go', async () => {
    const owner = await workspaceWithLeads('rotation');
    const box = 'rot@alpha.test';
    sim.addMailbox('google', box);
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'Rotate me', text: 'body text' });
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    await syncUntilIdle(deps, owner.ws, id);
    const k2 = `k2:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')}`;
    const run = (args: string[], extra: Record<string, string>) =>
      new Promise<{ code: number | null; output: string }>((resolveRun) => {
        const child = spawn(
          process.execPath,
          ['--conditions=@coldoutbox/source', 'apps/worker/src/cli/rotate-mailbox-keys.ts', ...args],
          {
            env: {
              PATH: process.env.PATH ?? '',
              APP_ENV: 'test',
              LOG_LEVEL: 'silent',
              DATABASE_URL: database.url,
              ...env,
              ...extra,
            },
          },
        );
        let output = '';
        child.stdout.on('data', (d: Buffer) => (output += d.toString()));
        child.stderr.on('data', (d: Buffer) => (output += d.toString()));
        child.on('exit', (code) => {
          resolveRun({ code, output });
        });
      });
    const rotated = await run([], { MAILBOX_TOKEN_KEYS: `${k2},${keys}`, MAILBOX_TOKEN_KEY_ID: 'k2' });
    expect(rotated.code, rotated.output).toBe(0);
    expect(rotated.output).toMatch(/key k1: 0 values/);
    const after = await q<{ k: string }>(
      `select key_id as k from coldoutbox.mailbox_credentials where mailbox_id = $1
       union all select body_key_id from coldoutbox.mail_messages where mailbox_id = $1 and body_key_id is not null`,
      [id],
    );
    expect(after.length).toBeGreaterThan(1);
    expect(after.every((r) => r.k === 'k2')).toBe(true);
    // With only the new key, the API and worker still read everything.
    const onlyNew = syncDeps(h.db, h.boss, { ...env, MAILBOX_TOKEN_KEYS: k2, MAILBOX_TOKEN_KEY_ID: 'k2' });
    expect(await runMailboxSync(onlyNew, owner.ws, id, new AbortController().signal)).toBe('synced');
    const check = await run(['--check'], { MAILBOX_TOKEN_KEYS: k2, MAILBOX_TOKEN_KEY_ID: 'k2' });
    expect(check.output).toMatch(/key k2: \d+ values \(current\)/);
  });
});

describe('review fixes', () => {
  it('keeps nothing but sender, subject and date for a message held for review', async () => {
    const owner = await workspaceWithLeads('held-minimal');
    const box = 'held@alpha.test';
    sim.addMailbox('google', box);
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'Offer', text: 'a' });
    const held = sim.deliver(box, {
      from: { address: 'third@client-one.test' },
      to: [{ address: box }, { address: 'bystander@elsewhere.test' }],
      cc: [{ address: 'another@elsewhere.test' }],
      subject: 'Re: Offer',
      text: 'held text',
      references: ['<something@client-one.test>'],
    });
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    await syncUntilIdle(deps, owner.ws, out.mailboxId ?? '');
    const row = await q<Record<string, unknown>>(
      `select to_addresses, cc_addresses, reference_ids, in_reply_to, internet_message_id, body_state, body_sealed,
              from_address, subject, conversation_id
         from coldoutbox.mail_messages where provider_message_id = $1`,
      [held.id],
    );
    expect(row[0]).toMatchObject({
      to_addresses: [],
      cc_addresses: [],
      reference_ids: [],
      in_reply_to: null,
      internet_message_id: null,
      body_state: 'not_kept',
      body_sealed: null,
      from_address: 'third@client-one.test',
      subject: 'Re: Offer',
      conversation_id: null,
    });
  });

  it('does not let a run holding a revoked token undo a fresh reconnection', async () => {
    const owner = await workspaceWithLeads('stale-lose');
    const box = 'stale@alpha.test';
    sim.addMailbox('google', box);
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    await syncUntilIdle(deps, owner.ws, id);
    sim.expireAccessTokens();
    const gate = sim.hold('google', /^\/gmail\/v1\/users\/me\/history$/);
    const run = runMailboxSync(deps, owner.ws, id, new AbortController().signal);
    await gate.reached;
    // Revoked, then reconnected by the owner while the old run waits.
    sim.revoke(box);
    expect(
      (await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box }, { reconnectMailboxId: id }))
        .result,
    ).toBe('reconnected');
    gate.release();
    expect(await run).toBe('stopped');
    const view = await overview(owner.browser, owner.ws);
    expect(view.domains[0]?.mailboxes[0]?.status).toBe('connected');
    expect(await syncUntilIdle(deps, owner.ws, id)).toEqual(['synced']);
  });

  it('claims a queued mailbox so the scheduler does not queue it again during the run', async () => {
    const owner = await workspaceWithLeads('claim');
    const box = 'claim@alpha.test';
    sim.addMailbox('google', box);
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    const scheduler = startMailboxScheduler(deps, 600);
    await scheduler.stop();
    const due = await q<{ seconds: number }>(
      `select extract(epoch from (next_sync_at - now()))::int as seconds from coldoutbox.mailbox_sync_schedule where mailbox_id = $1`,
      [id],
    );
    expect(due[0]?.seconds).toBeGreaterThan(200);
  });

  it('reports and skips a value it cannot open during key rotation, re-sealing the rest', async () => {
    const owner = await workspaceWithLeads('rotate-damaged');
    const box = 'damaged@alpha.test';
    sim.addMailbox('google', box);
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'One', text: 'one' });
    sim.deliver(box, { from: { address: 'lena@client-one.test' }, subject: 'Two', text: 'two' });
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: box });
    const id = out.mailboxId ?? '';
    await syncUntilIdle(deps, owner.ws, id);
    // Damage one body: flip its last byte.
    await q(
      `update coldoutbox.mail_messages set body_sealed = set_byte(body_sealed, octet_length(body_sealed) - 1, (get_byte(body_sealed, octet_length(body_sealed) - 1) + 1) % 256)
        where id = (select id from coldoutbox.mail_messages where mailbox_id = $1 and subject = 'One')`,
      [id],
    );
    const k3 = `k3:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')}`;
    const result = await new Promise<{ code: number | null; output: string }>((resolveRun) => {
      const child = spawn(
        process.execPath,
        ['--conditions=@coldoutbox/source', 'apps/worker/src/cli/rotate-mailbox-keys.ts'],
        {
          env: {
            PATH: process.env.PATH ?? '',
            APP_ENV: 'test',
            LOG_LEVEL: 'silent',
            DATABASE_URL: database.url,
            ...env,
            MAILBOX_TOKEN_KEYS: `${k3},${keys}`,
            MAILBOX_TOKEN_KEY_ID: 'k3',
          },
        },
      );
      let output = '';
      child.stdout.on('data', (d: Buffer) => (output += d.toString()));
      child.stderr.on('data', (d: Buffer) => (output += d.toString()));
      child.on('exit', (code) => {
        resolveRun({ code, output });
      });
    });
    expect(result.code, result.output).toBe(2);
    expect(result.output).toMatch(/1 values could not be opened/);
    const keysNow = await q<{ subject: string; body_key_id: string }>(
      `select subject, body_key_id from coldoutbox.mail_messages where mailbox_id = $1 order by subject`,
      [id],
    );
    expect(keysNow).toEqual([
      { subject: 'One', body_key_id: 'k1' },
      { subject: 'Two', body_key_id: 'k3' },
    ]);
  });
});
