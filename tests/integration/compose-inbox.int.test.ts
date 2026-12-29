/**
 * Replies to Compose emails in the Inbox, and Manually saved leads, on real PostgreSQL with the mailbox
 * provider double. Recipients are not leads: their conversations are kept only through the sent message's
 * own thread, Message-ID and reply headers, never because an address matches. Synthetic .test addresses.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  composeDraft,
  composePreview,
  composeResult,
  conversationOutbound,
  conversationPage,
  notificationList,
  createdInvitation,
  invitationAccepted,
  manualRecipientList,
  queuedIntent,
  recipientCheck,
} from '@coldoutbox/contracts';
import { createMailProviders } from '@coldoutbox/providers';
import { afterMailboxSync, dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { TestBrowser, adminQuery, apiHarness, attest, type ApiHarness } from '../support/api-harness.ts';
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
const SENDER = 'one@alpha.test';
const TWO = 'two@alpha.test';
let twoId = '';

let database: TestDatabase;
let sim: MailSimulator;
let h: ApiHarness;
let deps: DispatchDeps;
type Who = { browser: TestBrowser; ws: string; userId: string; email: string };
let owner: Who;
let other: Who;
let operator: Who;
let mailboxId = '';

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const api = (path: string, ws = owner.ws) => `/api/v1/workspaces/${ws}${path}`;
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, who: Who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const sync = () => syncUntilIdle(deps.sync, owner.ws, mailboxId);

async function signIn(label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const identity = syntheticIdentity(label);
  const signed = await browser.signIn(h.keys, identity);
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId, email: identity.email };
}

/** Draft, preview, confirm and dispatch one manual email now; returns its intent. */
async function sendManual(to: string, subject = 'Hello from Compose', from = mailboxId) {
  const content = { mailboxId: from, recipient: to, subject, body: 'Hi,\n\nA short note.', signature: 'Sam' };
  const d = composeDraft.parse((await call('POST', api('/compose/drafts'), { content })).json());
  const p = composePreview.parse(
    (await call('POST', api('/compose/preview'), { composeId: null, content, schedule: null })).json(),
  );
  expect(p.ok, JSON.stringify(p.blockers)).toBe(true);
  const res = await call('POST', api('/compose/send'), {
    composeId: d.id,
    expectedRevision: d.revision,
    content,
    schedule: null,
    fingerprint: p.fingerprint,
    confirm: true,
    ...attest(p),
  });
  expect(res.statusCode, res.body).toBe(202);
  const r = composeResult.parse(res.json());
  expect(await dispatchIntent(deps, owner.ws, r.intentId)).toBe('accepted');
  return r;
}
/** Move reservations back a day, so the next email to the same person or from the mailbox is not deferred. */
const aDayLater = () =>
  admin(
    `set session_replication_role = replica;
     update coldoutbox.send_intents set reserved_at = reserved_at - interval '25 hours' where reserved_at is not null;`,
  );
const conversations = async (who: Who = owner) => {
  const res = await call('GET', api('/inbox/conversations', who.ws), undefined, who);
  expect(res.statusCode, res.body).toBe(200);
  return conversationPage.parse(res.json()).conversations;
};
const recipients = async (who: Who = owner, q = '') => {
  const res = await call(
    'GET',
    api(`/compose/recipients${q ? `?q=${encodeURIComponent(q)}` : ''}`, who.ws),
    undefined,
    who,
  );
  expect(res.statusCode, res.body).toBe(200);
  return manualRecipientList.parse(res.json());
};
const leadCount = async () =>
  (await admin<{ n: number }>(`select count(*)::int as n from coldoutbox.leads where workspace_id = $1`, [owner.ws]))[0]
    ?.n ?? 0;

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  sim.addMailbox('google', SENDER, { displayName: 'Sam One' });
  const env = mailEnv(sim, testKeys(), { OUTBOUND_SENDING: 'simulated' });
  h = await apiHarness(database.url, { env });
  owner = await signIn('inbox-owner');
  other = await signIn('inbox-other');
  const start = await call('POST', api('/mailboxes/connect'), { provider: 'google', sending: true });
  expect(start.statusCode, start.body).toBe(200);
  sim.nextConsent = { account: SENDER };
  const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
  const back = new URL(consent.headers.get('location') ?? '');
  const connected = await followCallback(owner.browser, `${back.pathname}${back.search}`);
  expect(connected.result).toBe('connected');
  mailboxId = connected.mailboxId ?? '';
  sim.addMailbox('google', TWO, { displayName: 'Sam Two' });
  const start2 = await call('POST', api('/mailboxes/connect'), { provider: 'google', sending: true });
  sim.nextConsent = { account: TWO };
  const consent2 = await fetch(start2.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
  const back2 = new URL(consent2.headers.get('location') ?? '');
  twoId = (await followCallback(owner.browser, `${back2.pathname}${back2.search}`)).mailboxId ?? '';
  const o = await signIn('inbox-operator');
  const { secret } = createdInvitation.parse(
    (await call('POST', api('/invitations'), { email: o.email, role: 'operator' })).json(),
  );
  const accepted = await o.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
  o.browser.csrfToken = invitationAccepted.parse(accepted.json()).session.csrfToken;
  operator = { ...o, ws: owner.ws };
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
  await sync();
}, 180_000);

afterAll(async () => {
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('replies to Compose emails', () => {
  const nora = 'nora@person.test';
  let conversationId = '';

  it('keeps the sent email and the reply of someone who is not a lead, without creating a lead', async () => {
    const leads = await leadCount();
    // Mail from the same address before ColdOutbox wrote to her is unrelated and never kept.
    sim.deliver(SENDER, {
      from: { address: nora, name: 'Nora Vale' },
      subject: 'Earlier newsletter question',
      text: 'Hi',
    });
    const r = await sendManual(nora);
    // Her reply, as a provider delivers it: same thread, In-Reply-To the sent message.
    const sent = sim.sent.find((m) => m.to === nora);
    sim.deliver(SENDER, {
      from: { address: nora, name: 'Nora Vale' },
      to: [{ address: SENDER }],
      subject: 'Re: Hello from Compose',
      text: 'Thanks, happy to talk.',
      threadId: sent?.threadId,
      inReplyTo: sent?.messageId ?? undefined,
      references: sent?.messageId ? [sent.messageId] : [],
      date: new Date(),
    });
    await sync();
    const conv = (await conversations()).find((c) => c.subject.includes('Hello from Compose'));
    expect(conv).toBeDefined();
    conversationId = conv?.id ?? '';
    expect(conv?.messageCount).toBe(2);
    expect(conv?.leads).toEqual([]);
    expect((await conversations()).some((c) => c.subject.includes('Earlier newsletter'))).toBe(false);
    const intent = await admin<{ status: string; conversation_id: string | null }>(
      `select status, conversation_id from coldoutbox.send_intents where id = $1`,
      [r.intentId],
    );
    expect(intent[0]).toEqual({ status: 'sent', conversation_id: conversationId });
    expect(await leadCount()).toBe(leads);
    // Compose's recipient history sees the reply and links the conversation.
    const check = recipientCheck.parse((await call('POST', api('/compose/recipient'), { recipient: nora })).json());
    expect(check.replied).toMatchObject({ conversationId });
    expect(check.lastContact).toMatchObject({ kind: 'manual', conversationId });
    expect(check.lead).toBeNull();
    // Someone who wrote first needs no recorded basis, even once the permission is past its review date.
    await admin(
      `set session_replication_role = replica;
       update coldoutbox.contact_permissions set review_on = current_date - 1
        where workspace_id = '${owner.ws}'
          and email_hash = encode(sha256(convert_to('${owner.ws}:${nora}', 'UTF8')), 'hex')`,
    );
    const again = composePreview.parse(
      (
        await call('POST', api('/compose/preview'), {
          composeId: null,
          content: { mailboxId, recipient: nora, subject: 'Again', body: 'Hi', signature: '' },
          schedule: null,
        })
      ).json(),
    );
    expect(again.contactBasis).toEqual({ state: 'conversation', required: false });
  });

  it('a reply from ColdOutbox goes out in the same thread, still without a lead', async () => {
    const leads = await leadCount();
    const view = conversationOutbound.parse(
      (await call('GET', api(`/inbox/conversations/${conversationId}/outbound`))).json(),
    );
    expect(view).toMatchObject({ canReply: true, recipient: nora });
    const res = await call('POST', api(`/inbox/conversations/${conversationId}/reply`), {
      operationKey: `reply-${randomUUID()}`,
      body: 'Great, Tuesday works.',
      confirm: true,
    });
    expect(res.statusCode, res.body).toBe(202);
    await aDayLater();
    expect(await dispatchIntent(deps, owner.ws, queuedIntent.parse(res.json()).intentId)).toBe('accepted');
    const thread = sim.sent.filter((m) => m.to === nora);
    expect(thread).toHaveLength(2);
    expect(thread[1]?.threadId).toBe(thread[0]?.threadId);
    await sync();
    const conv = (await conversations()).find((c) => c.id === conversationId);
    expect(conv?.messageCount).toBe(3);
    expect(await leadCount()).toBe(leads);
  });

  it('never keeps unrelated mail from the same address, and never duplicates on repeated syncs', async () => {
    sim.deliver(SENDER, {
      from: { address: nora },
      subject: 'A different topic',
      text: 'New thread, no reply headers.',
    });
    sim.deliver(SENDER, { from: { address: 'stranger@other.test' }, subject: 'Re: Hello from Compose', text: 'Hi' });
    await sync();
    await sync();
    const messages = await admin<{ n: number; c: number }>(
      `select count(*)::int as n, count(distinct conversation_id)::int as c from coldoutbox.mail_messages
        where workspace_id = $1 and conversation_id is not null`,
      [owner.ws],
    );
    expect(messages).toEqual([{ n: 3, c: 1 }]);
    expect(
      await admin(`select count(*)::int as n from coldoutbox.mail_conversations where workspace_id = $1`, [owner.ws]),
    ).toEqual([{ n: 1 }]);
    // A same-subject message from a stranger is not even held for review: there is no lead to match.
    expect((await conversations()).map((c) => c.id)).toEqual([conversationId]);
  });

  it('keeps mailbox privacy: no access, no conversation; another workspace sees nothing', async () => {
    expect(await conversations(operator)).toEqual([]);
    // No access to the mailbox: not even the recipient is listed (see the privacy tests below).
    expect((await recipients(operator)).total).toBe(0);
    expect((await call('GET', api(`/inbox/conversations/${conversationId}`), undefined, operator)).statusCode).toBe(
      404,
    );
    expect((await call('GET', api('/compose/recipients'), undefined, other)).statusCode).toBe(404);
    expect((await recipients(other)).total).toBe(0);
  });
});

describe('manually saved leads', () => {
  it('lists each accepted recipient once, links an existing lead, and never lists drafts or unsent emails', async () => {
    await aDayLater();
    await sendManual('nora@person.test', 'Second note');
    // An existing regular lead is linked, not copied.
    const lead = await call('POST', api('/leads'), {
      email: 'lee@lead-co.test',
      fields: { firstName: 'Lee', lastName: 'Park' },
    });
    expect(lead.statusCode, lead.body).toBe(201);
    await aDayLater();
    await sendManual('lee@lead-co.test');
    // Not accepted: a draft, a scheduled email, a cancelled one and a refused one.
    await call('POST', api('/compose/drafts'), {
      content: { mailboxId, recipient: 'draft@person.test', subject: 'x', body: 'y', signature: '' },
    });
    const later = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const scheduleContent = { mailboxId, recipient: 'later@person.test', subject: 'Later', body: 'Hi', signature: '' };
    const d = composeDraft.parse((await call('POST', api('/compose/drafts'), { content: scheduleContent })).json());
    const schedule = { date: later.slice(0, 10), time: later.slice(11, 16), timeZone: 'UTC' };
    const p = composePreview.parse(
      (await call('POST', api('/compose/preview'), { composeId: null, content: scheduleContent, schedule })).json(),
    );
    expect(
      (
        await call('POST', api('/compose/send'), {
          composeId: d.id,
          expectedRevision: d.revision,
          content: scheduleContent,
          schedule,
          fingerprint: p.fingerprint,
          confirm: true,
          ...attest(p),
        })
      ).statusCode,
    ).toBe(202);
    await aDayLater();
    sim.fail('google', /messages\/send/, 400, 1);
    const refusedContent = { mailboxId, recipient: 'refused@person.test', subject: 'R', body: 'Hi', signature: '' };
    const rd = composeDraft.parse((await call('POST', api('/compose/drafts'), { content: refusedContent })).json());
    const rp = composePreview.parse(
      (
        await call('POST', api('/compose/preview'), { composeId: null, content: refusedContent, schedule: null })
      ).json(),
    );
    const refused = composeResult.parse(
      (
        await call('POST', api('/compose/send'), {
          composeId: rd.id,
          expectedRevision: rd.revision,
          content: refusedContent,
          schedule: null,
          fingerprint: rp.fingerprint,
          confirm: true,
          ...attest(rp),
        })
      ).json(),
    );
    expect(await dispatchIntent(deps, owner.ws, refused.intentId)).toBe('refused');

    const list = await recipients();
    expect(list.recipients.map((r) => r.email).sort()).toEqual(['lee@lead-co.test', 'nora@person.test']);
    expect(list.total).toBe(2);
    const nora = list.recipients.find((r) => r.email === 'nora@person.test');
    expect(nora).toMatchObject({ emails: 2, lastMailbox: SENDER, leadId: null, name: 'Nora Vale' });
    expect(nora?.repliedAt).not.toBeNull();
    expect(nora?.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    const lee = list.recipients.find((r) => r.email === 'lee@lead-co.test');
    expect(lee).toMatchObject({ name: 'Lee Park', repliedAt: null, emails: 1 });
    expect(lee?.leadId).toBe(lead.json<{ id: string }>().id);
    expect(list.can.addLead).toBe(true);
    // Search by name or address.
    expect((await recipients(owner, 'NORA')).recipients.map((r) => r.email)).toEqual(['nora@person.test']);
    expect((await recipients(owner, 'park')).recipients.map((r) => r.email)).toEqual(['lee@lead-co.test']);
    expect((await recipients(owner, 'nobody')).total).toBe(0);
    // Adding to regular Leads is a person's choice; afterwards the row links to the new lead.
    const added = await call('POST', api('/leads'), { email: 'nora@person.test', fields: { firstName: 'Nora' } });
    expect(added.statusCode, added.body).toBe(201);
    expect((await recipients()).recipients.find((r) => r.email === 'nora@person.test')?.leadId).toBe(
      added.json<{ id: string }>().id,
    );
  });
});

const notes = async (who: Who = owner) => {
  const res = await call('GET', api('/notifications?all=1', who.ws), undefined, who);
  expect(res.statusCode, res.body).toBe(200);
  return notificationList.parse(res.json()).notifications.filter((n) => n.kind === 'reply');
};

describe('reply notifications', () => {
  it('notifies a Compose reply once, with sender, mailbox and subject, linked to its conversation', async () => {
    const list = await notes();
    expect(list).toHaveLength(1);
    const n = list[0];
    const conv = (await conversations()).find((c) => c.subject.includes('Hello from Compose'));
    expect(n?.title).toBe('New reply from Nora Vale');
    expect(n?.body).toBe(`Nora Vale <nora@person.test> wrote to ${SENDER}: “Re: Hello from Compose”.`);
    expect(n?.link).toBe(`/w/${owner.ws}/inbox?c=${conv?.id ?? ''}`);
    // Repeated syncs and a rerun of the post-sync work (a retry or restart) never notify twice.
    await sync();
    await afterMailboxSync({ db: h.db, logger: silentLogger }, owner.ws, mailboxId);
    expect(
      await admin(
        `select count(*)::int as n from coldoutbox.notifications where workspace_id = $1 and kind = 'reply'`,
        [owner.ws],
      ),
    ).toEqual([{ n: 1 }]);
  });

  it('never notifies automatic replies, delivery reports or unrelated mail', async () => {
    const sent = sim.sent.find((m) => m.to === 'nora@person.test');
    sim.deliver(SENDER, {
      from: { address: 'nora@person.test', name: 'Nora Vale' },
      to: [{ address: SENDER }],
      subject: 'Automatic reply: Hello from Compose',
      text: 'I am away until Monday.',
      threadId: sent?.threadId,
      inReplyTo: sent?.messageId ?? undefined,
      headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }],
      date: new Date(),
    });
    // nora is a regular lead by now (added above), so her own new threads are kept as before; mail from someone
    // who was only written to unsuccessfully, or never, is unrelated.
    sim.deliver(SENDER, { from: { address: 'refused@person.test' }, subject: 'Unrelated newsletter', text: 'Hi' });
    sim.deliver(SENDER, { from: { address: 'zed@person.test' }, subject: 'Re: Hello from Compose', text: 'Hi' });
    await sync();
    expect(await notes()).toHaveLength(1);
    // The automatic reply is kept in the conversation, labelled as automatic, and is not a reply.
    expect(
      await admin(`select auto_kind from coldoutbox.mail_messages where subject like 'Automatic reply:%'`),
    ).toEqual([{ auto_kind: 'out_of_office' }]);
    expect(
      await admin(`select count(*)::int as n from coldoutbox.mail_messages where subject = 'Unrelated newsletter'`),
    ).toEqual([{ n: 0 }]);
  });

  it('shows notifications only to people who may read the mailbox, and stops at once when access is revoked', async () => {
    expect(await notes(operator)).toEqual([]);
    expect((await notes(other)).length).toBe(0);
    const grant = await call('PUT', api(`/mailboxes/${mailboxId}/access`), { userId: operator.userId });
    expect(grant.statusCode, grant.body).toBe(204);
    const seen = await notes(operator);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body).toContain('nora@person.test');
    expect((await recipients(operator)).recipients.map((r) => r.email)).toContain('nora@person.test');
    const revoke = await call('DELETE', api(`/mailboxes/${mailboxId}/access/${operator.userId}`));
    expect(revoke.statusCode, revoke.body).toBe(204);
    expect(await notes(operator)).toEqual([]);
    expect((await recipients(operator)).total).toBe(0);
  });
});

describe('manually saved leads privacy', () => {
  it('lists, counts, searches and adds only from mailboxes the person may read', async () => {
    // Shared recipient: written to from both mailboxes. tom only from the first.
    await aDayLater();
    await sendManual('sue@person.test', 'From one', mailboxId);
    await aDayLater();
    await sendManual('tom@person.test', 'Only one', mailboxId);
    await aDayLater();
    await sendManual('sue@person.test', 'From two', twoId);
    // Without any mailbox access: nothing, not even a count, and nothing to add.
    expect(await recipients(operator)).toMatchObject({ total: 0, recipients: [] });
    const blind = await call('POST', api('/compose/recipients/lead'), { email: 'sue@person.test' }, operator);
    expect(blind.statusCode).toBe(404);
    // With access to the second mailbox only: sue, from that mailbox's history alone.
    expect((await call('PUT', api(`/mailboxes/${twoId}/access`), { userId: operator.userId })).statusCode).toBe(204);
    const theirs = await recipients(operator);
    expect(theirs.total).toBe(1);
    expect(theirs.recipients).toEqual([
      expect.objectContaining({ email: 'sue@person.test', emails: 1, lastMailbox: TWO, conversationId: null }),
    ]);
    expect((await recipients(operator, 'tom')).total).toBe(0);
    expect((await recipients(operator, 'nora')).total).toBe(0);
    // The owner sees both emails to sue.
    expect((await recipients(owner, 'sue')).recipients[0]).toMatchObject({ emails: 2 });
    // Adding is checked on the server against the same list.
    const hidden = await call('POST', api('/compose/recipients/lead'), { email: 'tom@person.test' }, operator);
    expect(hidden.statusCode).toBe(404);
    const add = await call('POST', api('/compose/recipients/lead'), { email: 'SUE@person.test' }, operator);
    expect(add.statusCode, add.body).toBe(201);
    const again = await call('POST', api('/compose/recipients/lead'), { email: 'sue@person.test' }, operator);
    expect(again.statusCode).toBe(200);
    expect(again.json<{ leadId: string }>().leadId).toBe(add.json<{ leadId: string }>().leadId);
    expect((await recipients(operator)).recipients[0]?.leadId).toBe(add.json<{ leadId: string }>().leadId);
    // Another workspace cannot add or see anyone here.
    expect((await call('POST', api('/compose/recipients/lead'), { email: 'sue@person.test' }, other)).statusCode).toBe(
      404,
    );
  });
});
