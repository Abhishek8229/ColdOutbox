/**
 * The read-only unified inbox and lead conversation history (S03: 1.30,
 * 1.51) over HTTP on real PostgreSQL: conversations combined across
 * mailboxes, mailbox, sender, unread and text filters, cursor pages,
 * chronological threads in plain text, per-mailbox message access,
 * possible matches held for review (link and dismiss), and a lead's
 * previous conversations.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  conversationDetail,
  conversationPage,
  createdInvitation,
  errorBody,
  invitationAccepted,
  leadConversations,
  leadPage,
  matchReviewList,
} from '@coldoutbox/contracts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import type { MailboxSyncDeps } from '../../apps/worker/src/jobs/mailbox-sync.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { importFile, launchWorker } from '../support/leads-harness.ts';
import { connectMailbox, leadsCsv, mailEnv, startSimulator, syncDeps, syncUntilIdle } from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;
let sim: MailSimulator;
let deps: MailboxSyncDeps;

interface Member {
  browser: TestBrowser;
  userId: string;
}

let owner: Member & { ws: string };
let operator: Member;
let reviewer: Member;
let google = '';
let microsoft = '';
const GOOGLE_BOX = 'inbox-g@alpha.test';
const MS_BOX = 'inbox-m@gamma.test';

async function signIn(label: string) {
  const who = syntheticIdentity(label);
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, who);
  return { who, browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

async function join(role: 'operator' | 'reviewer', label: string): Promise<Member> {
  const member = await signIn(label);
  const { secret } = createdInvitation.parse(
    (
      await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
        payload: { email: member.who.email, role },
      })
    ).json(),
  );
  const res = await member.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
  member.browser.csrfToken = invitationAccepted.parse(res.json()).session.csrfToken;
  return member;
}

const list = async (browser: TestBrowser, query = '') => {
  const res = await browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/conversations${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return conversationPage.parse(res.json());
};

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  const env = mailEnv(sim);
  h = await apiHarness(database.url, { env });
  worker = await launchWorker(database.url);
  deps = syncDeps(h.db, h.boss, env);
  owner = await signIn('inbox-owner');
  await importFile(
    owner.browser,
    owner.ws,
    leadsCsv(
      [
        { email: 'lena@client-one.test', name: 'Lena Lead', company: 'Client One' },
        { email: 'omar@client-two.test', name: 'Omar Lead', company: 'Client Two' },
      ],
      { contacted: true },
    ),
    { sourceName: 'Synthetic' },
  );
  operator = await join('operator', 'inbox-operator');
  reviewer = await join('reviewer', 'inbox-reviewer');

  sim.addMailbox('google', GOOGLE_BOX);
  sim.addMailbox('microsoft', MS_BOX);
  const intro = sim.deliver(GOOGLE_BOX, {
    from: { address: GOOGLE_BOX },
    to: [{ address: 'lena@client-one.test' }],
    subject: 'Introduction',
    text: 'Hello Lena.',
    unread: false,
  });
  sim.reply(GOOGLE_BOX, intro, {
    from: { address: 'lena@client-one.test', name: 'Lena Lead' },
    text: 'Thanks!\n> Hello Lena.',
  });
  sim.deliver(GOOGLE_BOX, {
    from: { address: 'someone@client-one.test' },
    subject: 'Re: Introduction',
    text: 'Same subject, unknown sender.',
  });
  sim.deliver(GOOGLE_BOX, { from: { address: 'friend@home.test' }, subject: 'Introduction', text: 'Personal.' });
  sim.deliver(MS_BOX, {
    from: { address: 'omar@client-two.test', name: 'Omar Lead' },
    subject: 'Pricing',
    html: '<p>Our <b>budget</b></p><script>steal()</script><img src="https://tracker.example/x.gif">',
  });
  for (let i = 0; i < 24; i += 1) {
    sim.deliver(MS_BOX, {
      from: { address: 'omar@client-two.test' },
      subject: `Note ${String(i).padStart(2, '0')}`,
      text: `n${String(i)}`,
      unread: false,
    });
  }
  google = (await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: GOOGLE_BOX })).mailboxId ?? '';
  microsoft = (await connectMailbox(owner.browser, owner.ws, sim, 'microsoft', { account: MS_BOX })).mailboxId ?? '';
  await syncUntilIdle(deps, owner.ws, google);
  await syncUntilIdle(deps, owner.ws, microsoft);
});

afterAll(async () => {
  await worker.stop(5_000);
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('the unified inbox', () => {
  it('combines conversations from both mailboxes, newest first, and says which mailbox owns each', async () => {
    const page = await list(owner.browser, '?limit=100');
    expect(page.counts).toEqual({ conversations: 26, unread: 2, openReviews: 1 });
    expect(page.hiddenMailboxes).toBe(0);
    expect(page.readableMailboxes.map((m) => m.email).sort()).toEqual([GOOGLE_BOX, MS_BOX]);
    const times = page.conversations.map((c) => c.lastMessageAt);
    expect([...times].sort().reverse()).toEqual(times);
    const intro = page.conversations.find((c) => c.subject === 'Introduction');
    expect(intro).toMatchObject({
      mailbox: { email: GOOGLE_BOX, provider: 'google', status: 'connected' },
      messageCount: 2,
      unreadCount: 1,
      lastDirection: 'inbound',
      lastFrom: { address: 'lena@client-one.test', name: 'Lena Lead' },
      preview: 'Thanks!',
      leads: [{ email: 'lena@client-one.test', name: 'Lena Lead' }],
    });
    // Personal mail and the subject-only message are not conversations.
    expect(page.conversations.some((c) => c.participants.includes('friend@home.test'))).toBe(false);
    expect(page.conversations.some((c) => c.participants.includes('someone@client-one.test'))).toBe(false);
  });

  it('filters by mailbox, sender, unread state and text', async () => {
    expect((await list(owner.browser, `?mailbox=${google}`)).conversations.map((c) => c.subject)).toEqual([
      'Introduction',
    ]);
    const bySender = await list(owner.browser, `?sender=${encodeURIComponent('OMAR@client-two.test')}&limit=100`);
    expect(bySender.conversations).toHaveLength(25);
    expect((await list(owner.browser, '?unread=1')).conversations.map((c) => c.subject).sort()).toEqual([
      'Introduction',
      'Pricing',
    ]);
    expect((await list(owner.browser, '?q=pricing')).conversations.map((c) => c.subject)).toEqual(['Pricing']);
    expect((await list(owner.browser, '?q=lena%20lead')).conversations.map((c) => c.subject)).toEqual(['Introduction']);
    // LIKE wildcards are matched literally.
    expect((await list(owner.browser, '?q=%25')).conversations).toEqual([]);
    expect((await list(owner.browser, '?sender=not-an-address')).conversations).toEqual([]);
    const senders = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/senders`);
    expect(senders.json<{ senders: { address: string }[] }>().senders.map((s) => s.address)).toEqual([
      'omar@client-two.test',
      'lena@client-one.test',
    ]);
  });

  it('pages through every conversation once with a cursor, and refuses a forged cursor', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i += 1) {
      const page: Awaited<ReturnType<typeof list>> = await list(
        owner.browser,
        `?limit=10${cursor ? `&cursor=${cursor}` : ''}`,
      );
      seen.push(...page.conversations.map((c) => c.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(26);
    expect(new Set(seen).size).toBe(26);
    const bad = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/conversations?cursor=bm9wZQ`);
    expect(bad.statusCode).toBe(422);
    expect(errorBody.parse(bad.json()).error.code).toBe('invalid_cursor');
  });

  it('shows a thread oldest first, as plain text with nothing active left in it', async () => {
    const page = await list(owner.browser, '?q=pricing');
    const res = await owner.browser.request(
      'GET',
      `/api/v1/workspaces/${owner.ws}/inbox/conversations/${page.conversations[0]?.id ?? ''}`,
    );
    const detail = conversationDetail.parse(res.json());
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({ bodyState: 'stored', direction: 'inbound', unread: true });
    expect(detail.messages[0]?.body).toBe('Our budget');
    expect(res.body).not.toMatch(/<script|steal|tracker\.example|<img/);

    const intro = (await list(owner.browser, `?mailbox=${google}`)).conversations[0];
    const thread = conversationDetail.parse(
      (
        await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/conversations/${intro?.id ?? ''}`)
      ).json(),
    );
    expect(thread.messages.map((m) => m.direction)).toEqual(['outbound', 'inbound']);
    expect(thread.messages.map((m) => m.body)).toEqual(['Hello Lena.', 'Thanks!\n> Hello Lena.']);
  });

  it('lists the lead conversations on the lead profile', async () => {
    const leads = leadPage.parse(
      (await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/query`, { payload: {} })).json(),
    );
    const omar = leads.rows.find((l) => l.email === 'omar@client-two.test');
    const res = await owner.browser.request(
      'GET',
      `/api/v1/workspaces/${owner.ws}/leads/${omar?.id ?? ''}/conversations`,
    );
    const body = leadConversations.parse(res.json());
    expect(body.noAccess).toBe(false);
    expect(body.conversations).toHaveLength(25);
    expect(body.conversations.every((c) => c.mailbox.email === MS_BOX)).toBe(true);
  });
});

describe('message access', () => {
  it('shows an operator nothing until the person who connected a mailbox gives access, then only that mailbox', async () => {
    let page = await list(operator.browser);
    expect(page.readableMailboxes).toEqual([]);
    expect(page.hiddenMailboxes).toBe(2);
    expect(page.counts).toEqual({ conversations: 0, unread: 0, openReviews: 0 });
    const someId = (await list(owner.browser, `?mailbox=${google}`)).conversations[0]?.id ?? '';
    expect(
      (await operator.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/conversations/${someId}`))
        .statusCode,
    ).toBe(404);
    const leads = leadPage.parse(
      (await operator.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/query`, { payload: {} })).json(),
    );
    const lena = leads.rows.find((l) => l.email === 'lena@client-one.test');
    const none = leadConversations.parse(
      (
        await operator.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/${lena?.id ?? ''}/conversations`)
      ).json(),
    );
    expect(none).toEqual({ conversations: [], noAccess: true });
    expect(
      (await operator.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/reviews`)).json<{
        reviews: unknown[];
      }>().reviews,
    ).toEqual([]);

    const grant = await owner.browser.request('PUT', `/api/v1/workspaces/${owner.ws}/mailboxes/${microsoft}/access`, {
      payload: { userId: operator.userId },
    });
    expect(grant.statusCode).toBe(204);
    page = await list(operator.browser, '?limit=100');
    expect(page.readableMailboxes.map((m) => m.email)).toEqual([MS_BOX]);
    expect(page.hiddenMailboxes).toBe(1);
    expect(page.conversations.every((c) => c.mailbox.email === MS_BOX)).toBe(true);
    expect(
      (await operator.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/conversations/${someId}`))
        .statusCode,
    ).toBe(404);
  });

  it('never lets reviewers read the inbox or lead conversations', async () => {
    for (const path of ['inbox/conversations', 'inbox/senders', 'inbox/reviews']) {
      const res = await reviewer.browser.request('GET', `/api/v1/workspaces/${owner.ws}/${path}`);
      expect(res.statusCode, path).toBe(403);
    }
  });
});

describe('possible matches', () => {
  it('links one to the lead on request, and its text arrives with the next sync', async () => {
    const reviews = matchReviewList.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/reviews`)).json(),
    );
    expect(reviews.reviews).toHaveLength(1);
    const review = reviews.reviews[0];
    expect(review).toMatchObject({
      subject: 'Re: Introduction',
      from: { address: 'someone@client-one.test' },
      candidate: { subject: 'Introduction', leads: [{ email: 'lena@client-one.test' }] },
    });
    const res = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/inbox/reviews/${review?.id ?? ''}`,
      {
        payload: { decision: 'link' },
      },
    );
    expect(res.statusCode).toBe(204);
    const again = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/inbox/reviews/${review?.id ?? ''}`,
      {
        payload: { decision: 'dismiss' },
      },
    );
    expect(again.statusCode).toBe(404);
    await syncUntilIdle(deps, owner.ws, google);
    const linked = (await list(owner.browser, '?q=re%3A%20introduction')).conversations[0];
    expect(linked?.leads.map((l) => l.email)).toEqual(['lena@client-one.test']);
    const detail = conversationDetail.parse(
      (
        await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/conversations/${linked?.id ?? ''}`)
      ).json(),
    );
    expect(detail.messages[0]?.body).toBe('Same subject, unknown sender.');
  });

  it('deletes a dismissed one and keeps it out of later syncs, even a full rebuild', async () => {
    const stray = sim.deliver(GOOGLE_BOX, {
      from: { address: 'other@client-one.test' },
      subject: 'RE: Introduction',
      text: 'Another stranger.',
    });
    await syncUntilIdle(deps, owner.ws, google);
    const reviews = matchReviewList.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/reviews`)).json(),
    );
    const review = reviews.reviews.find((r) => r.from?.address === 'other@client-one.test');
    expect(review).toBeDefined();
    const res = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/inbox/reviews/${review?.id ?? ''}`,
      {
        payload: { decision: 'dismiss' },
      },
    );
    expect(res.statusCode).toBe(204);
    const stored = () =>
      adminQuery<{ n: number }>(
        cluster.adminUrl,
        database.name,
        `select count(*)::int as n from coldoutbox.mail_messages where provider_message_id = $1`,
        [stray.id],
      ).then((r) => r.rows[0]?.n);
    expect(await stored()).toBe(0);
    sim.expireHistory(GOOGLE_BOX);
    sim.deliver(GOOGLE_BOX, { from: { address: 'lena@client-one.test' }, subject: 'Later', text: 'x' });
    await syncUntilIdle(deps, owner.ws, google);
    expect(await stored()).toBe(0);
    const activity = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`);
    expect(activity.body).toContain('conversation.match_dismissed');
    expect(activity.body).toContain('conversation.match_linked');
    expect(activity.body).not.toContain('other@client-one.test');
  });
});

describe('review fixes', () => {
  it('closes a possible match once the message joins a kept conversation, and keeps the inbox consistent', async () => {
    const held = sim.deliver(GOOGLE_BOX, {
      from: { address: 'colleague@client-two.test' },
      subject: 'Re: Pricing',
      text: 'Held first.',
    });
    // The subject matches a conversation of a lead on client-two.test only in the Microsoft mailbox,
    // so make one in this mailbox first.
    sim.deliver(GOOGLE_BOX, { from: { address: 'omar@client-two.test' }, subject: 'Pricing', text: 'Lead mail.' });
    await syncUntilIdle(deps, owner.ws, google);
    const open = () =>
      adminQuery<{ status: string }>(
        cluster.adminUrl,
        database.name,
        `select r.status from coldoutbox.mail_match_reviews r join coldoutbox.mail_messages m on m.id = r.message_id
          where m.provider_message_id = $1`,
        [held.id],
      ).then((r) => r.rows[0]?.status);
    expect(await open()).toBe('open');
    // The lead answers in the held message's own thread; the held message is read afterwards.
    sim.reply(GOOGLE_BOX, held, {
      from: { address: 'omar@client-two.test' },
      text: 'Answering in that thread.',
      toList: [{ address: GOOGLE_BOX }],
    });
    sim.markRead(GOOGLE_BOX, held.id);
    await syncUntilIdle(deps, owner.ws, google);
    expect(await open()).toBe('linked');
    const reviews = matchReviewList.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/reviews`)).json(),
    );
    expect(reviews.reviews.some((r) => r.subject === 'Re: Pricing')).toBe(false);
    // Its recipients and text arrived with it.
    const row = await adminQuery<{ to_addresses: string[]; body_state: string }>(
      cluster.adminUrl,
      database.name,
      `select to_addresses, body_state from coldoutbox.mail_messages where provider_message_id = $1`,
      [held.id],
    );
    expect(row.rows[0]).toEqual({ to_addresses: [GOOGLE_BOX], body_state: 'stored' });
  });

  it('shows the newest messages of a long conversation and says how many older ones are left out', async () => {
    let last = sim.deliver(MS_BOX, { from: { address: 'omar@client-two.test' }, subject: 'Long thread', text: 'm0' });
    for (let i = 1; i < 205; i += 1) {
      last = sim.reply(MS_BOX, last, {
        from: { address: 'omar@client-two.test' },
        text: `m${String(i)}`,
        toList: [{ address: MS_BOX }],
      });
    }
    await syncUntilIdle(deps, owner.ws, microsoft);
    const conversation = (await list(owner.browser, '?q=long%20thread')).conversations[0];
    expect(conversation?.messageCount).toBe(205);
    const detail = conversationDetail.parse(
      (
        await owner.browser.request(
          'GET',
          `/api/v1/workspaces/${owner.ws}/inbox/conversations/${conversation?.id ?? ''}`,
        )
      ).json(),
    );
    expect(detail.messages).toHaveLength(200);
    expect(detail.olderHidden).toBe(5);
    expect(detail.messages.at(-1)?.body).toBe('m204');
    expect(detail.messages[0]?.body).toBe('m5');
  });
});
