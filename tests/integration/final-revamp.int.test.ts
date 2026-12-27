/**
 * Final revamp on real PostgreSQL with synthetic leads: importing straight into
 * a list (one central lead per address, no duplicate memberships, the original
 * source kept), removing from a list keeps the lead, the campaign import review
 * tells never contacted, draft membership and actual sending apart and never
 * adds a blocked person, the workspace website setting no longer rewrites
 * campaign links (mailbox links do: website-attribution.int.test.ts),
 * simulated Simple Analytics keeps unknown apart from zero, and another
 * workspace is refused all of it.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  audienceReview,
  campaignDetail,
  draftView,
  importDetail,
  outreachRow,
  performanceView,
  websiteSettings,
  type CampaignDetail,
} from '@coldoutbox/contracts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { launchWorker, queryLeads, uploadOk, waitForImport } from '../support/leads-harness.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;
type Who = { browser: TestBrowser; ws: string; userId: string };
let owner: Who;
let other: Who;
const boxes: string[] = [];

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

async function signIn(label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const ws = (path: string, who = owner) => `/api/v1/workspaces/${who.ws}${path}`;

async function addLead(email: string, name: string) {
  const res = await call('POST', ws('/leads'), { email, fields: { firstName: name, company: 'Client Co' } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ id: string }>().id;
}

async function importInto(csv: string, destination: { listId?: string; campaignId?: string }) {
  const detail = await uploadOk(owner.browser, owner.ws, csv);
  const res = await call('POST', ws(`/imports/${detail.id}/confirm`), {
    mappingVersion: detail.mappingVersion,
    sourceName: 'Synthetic supplier',
    tags: [],
    policy: {},
    destination,
  });
  expect(res.statusCode, res.body).toBe(202);
  return waitForImport(owner.browser, owner.ws, detail.id);
}

async function campaign(name: string): Promise<CampaignDetail> {
  const res = await call('POST', ws('/campaigns'), { name });
  expect(res.statusCode, res.body).toBe(201);
  return campaignDetail.parse(res.json());
}

async function detail(id: string) {
  return campaignDetail.parse((await call('GET', ws(`/campaigns/${id}`))).json());
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url, { env: { WEBSITE_ANALYTICS: 'simulated' } });
  worker = await launchWorker(database.url);
  owner = await signIn('revamp-owner');
  other = await signIn('revamp-other');
  for (const [email, domain] of [
    ['one@send-a.test', 'send-a.test'],
    ['two@send-b.test', 'send-b.test'],
  ] as const) {
    const [row] = await admin<{ id: string }>(
      `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated)
       values ($1, 'google', $2, $2, $3, $4, true) returning id`,
      [owner.ws, email, domain, owner.userId],
    );
    boxes.push(row?.id ?? '');
  }
});

afterAll(async () => {
  await worker.stop(5_000);
  await h.close();
  await database.drop();
});

describe('importing straight into a list', () => {
  let listId = '';
  it('adds every imported lead to the list once and keeps one lead per address', async () => {
    const created = await call('POST', ws('/lists'), { name: 'Mailbox 1', description: null });
    expect(created.statusCode, created.body).toBe(201);
    listId = created.json<{ id: string }>().id;
    const existing = await addLead('rahul@client.test', 'Rahul');
    await call('PUT', ws(`/leads/${existing}/lists/${listId}`));

    const done = await importInto(
      ['Email,First Name', 'rahul@client.test,Rahul', 'mia@client.test,Mia', 'noor@client.test,Noor'].join('\n'),
      { listId },
    );
    expect(done.status).toBe('completed');
    expect(done.summary?.list).toEqual({ listId, name: 'Mailbox 1', added: 2, alreadyMembers: 1, missing: false });
    expect(done.options?.destination).toMatchObject({ listId, listName: 'Mailbox 1' });

    const members = await queryLeads(owner.browser, owner.ws, { listIds: [listId] });
    expect(members.total).toBe(3);
    const all = await queryLeads(owner.browser, owner.ws, { search: 'rahul@client.test' });
    expect(all.total).toBe(1);
    // The original source stays: Rahul was added by hand, the others came in through the list.
    const origin = await queryLeads(owner.browser, owner.ws, { originListIds: [listId] });
    expect(origin.rows.map((r) => r.email).sort()).toEqual(['mia@client.test', 'noor@client.test']);
    expect(origin.rows[0]?.origin).toMatchObject({ kind: 'list', label: 'Mailbox 1' });
  });

  it('removes from the list without touching the lead', async () => {
    const [mia] = (await queryLeads(owner.browser, owner.ws, { search: 'mia@client.test' })).rows;
    const selection = { kind: 'ids', ids: [mia?.id ?? ''] };
    const action = { type: 'remove_from_list', listId };
    const preview = await call('POST', ws('/leads/bulk/preview'), { selection, action });
    const p = preview.json<{ matched: number; selectionKey: string }>();
    const applied = await call('POST', ws('/leads/bulk'), {
      selection,
      action,
      expectedMatched: p.matched,
      selectionKey: p.selectionKey,
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect((await queryLeads(owner.browser, owner.ws, { listIds: [listId] })).total).toBe(2);
    expect((await queryLeads(owner.browser, owner.ws, { search: 'mia@client.test' })).total).toBe(1);
  });

  it('refuses a list from another workspace as the destination', async () => {
    const detail = await uploadOk(other.browser, other.ws, 'Email\nzed@client.test');
    const res = await call(
      'POST',
      ws(`/imports/${detail.id}/confirm`, other),
      { mappingVersion: detail.mappingVersion, sourceName: 'X', tags: [], policy: {}, destination: { listId } },
      other,
    );
    expect(res.statusCode).toBe(422);
    expect(
      importDetail.parse((await call('GET', ws(`/imports/${detail.id}`, other), undefined, other)).json()).status,
    ).toBe('uploaded');
  });
});

describe('campaign import review', () => {
  let main: CampaignDetail;
  let importId = '';
  it('tells new, draft membership, actual sending, blocked and already-in-audience apart', async () => {
    main = await campaign('February Outreach');
    const second = await campaign('Draft elsewhere');
    const ana = await addLead('ana@review.test', 'Ana');
    const bo = await addLead('bo@review.test', 'Bo');
    const cy = await addLead('cy@review.test', 'Cy');
    const di = await addLead('di@review.test', 'Di');
    expect(
      (await call('POST', ws(`/campaigns/${main.id}/audience`), { expectedRevision: main.revision, addLeadIds: [ana] }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await call('POST', ws(`/campaigns/${second.id}/audience`), {
          expectedRevision: second.revision,
          addLeadIds: [bo],
        })
      ).statusCode,
    ).toBe(200);
    expect((await call('POST', ws(`/leads/${cy}/do-not-contact`), {})).statusCode).toBe(200);
    // Di was emailed by ColdOutbox from another campaign (a recorded hand-over, synthetic).
    const [hash] = await admin<{ email_hash: string }>('select email_hash from coldoutbox.leads where id = $1', [di]);
    await admin(
      `insert into coldoutbox.send_intents (workspace_id, kind, campaign_id, lead_id, step, mailbox_id, sender_email,
         sender_domain, recipient_email, email_hash, subject, body, fingerprint, status, sent_at)
       values ($1, 'campaign', $2, $3, 'initial', $4, 'one@send-a.test', 'send-a.test', 'di@review.test', $5, 'Hi', 'Hi',
         repeat('a', 64), 'sent', now() - interval '3 days')`,
      [owner.ws, second.id, di, boxes[0], hash?.email_hash],
    );

    const done = await importInto(
      [
        'Email,First Name',
        'ana@review.test,Ana',
        'bo@review.test,Bo',
        'cy@review.test,Cy',
        'di@review.test,Di',
        'eve@review.test,Eve',
      ].join('\n'),
      { campaignId: main.id },
    );
    importId = done.id;
    // Importing changes nobody's campaign membership.
    expect((await detail(main.id)).audienceCount).toBe(1);

    const res = await call('POST', ws(`/campaigns/${main.id}/audience/review`), { importId });
    expect(res.statusCode, res.body).toBe(200);
    const review = audienceReview.parse(res.json());
    expect(review.total).toBe(5);
    const by = Object.fromEntries(review.rows.map((r) => [r.email, r]));
    expect(by['ana@review.test']?.category).toBe('in_audience');
    expect(by['bo@review.test']?.category).toBe('draft_campaign');
    expect(by['bo@review.test']?.sentCount).toBe(0);
    expect(by['cy@review.test']?.category).toBe('blocked');
    expect(by['di@review.test']?.category).toBe('contacted');
    expect(by['di@review.test']?.lastContact).toMatchObject({
      mailboxEmail: 'one@send-a.test',
      campaignName: 'Draft elsewhere',
    });
    expect(by['eve@review.test']?.category).toBe('new');
    expect(review.categories.reduce((s, c) => s + c.count, 0)).toBe(review.total);
  });

  it('adds only the chosen categories and never a blocked person', async () => {
    const d = await detail(main.id);
    const res = await call('POST', ws(`/campaigns/${main.id}/audience`), {
      expectedRevision: d.revision,
      addFrom: { source: { importId }, include: ['new', 'contacted', 'blocked', 'in_audience'] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<{ added: number; total: number }>()).toMatchObject({ added: 2, total: 3 });
    const emails = (
      await admin<{ email: string }>(
        `select l.email from coldoutbox.campaign_enrollments e join coldoutbox.leads l on l.id = e.lead_id
          where e.campaign_id = $1 and e.removed_at is null order by l.email`,
        [main.id],
      )
    ).map((r) => r.email);
    expect(emails).toEqual(['ana@review.test', 'di@review.test', 'eve@review.test']);
  });

  it('refuses another workspace', async () => {
    expect(
      (await call('POST', ws(`/campaigns/${main.id}/audience/review`, other), { importId }, other)).statusCode,
    ).toBe(404);
    const theirs = await other.browser.request('POST', `/api/v1/workspaces/${other.ws}/campaigns`, {
      payload: { name: 'Theirs' },
    });
    const theirId = theirs.json<{ id: string }>().id;
    const sneaky = await call('POST', ws(`/campaigns/${theirId}/audience/review`, other), { importId }, other);
    expect(sneaky.statusCode).toBe(404);
    const [ana] = (await queryLeads(owner.browser, owner.ws, { search: 'ana@review.test' })).rows;
    expect((await call('GET', ws(`/leads/${ana?.id ?? ''}/outreach`, other), undefined, other)).statusCode).toBe(404);
    expect(outreachRow.parse((await call('GET', ws(`/leads/${ana?.id ?? ''}/outreach`))).json()).campaigns).toEqual([
      expect.objectContaining({ name: 'February Outreach', sent: 0 }),
    ]);
  });
});

describe('website attribution and analytics', () => {
  it('no longer rewrites website mentions in campaigns; Compose keeps the workspace setting', async () => {
    const c = await campaign('Portfolio links');
    const lead = await addLead('pat@links.test', 'Pat');
    await call('POST', ws(`/campaigns/${c.id}/audience`), { expectedRevision: c.revision, addLeadIds: [lead] });
    const d = await detail(c.id);
    const settings = structuredClone(d.settings);
    settings.senders.mailboxIds = [boxes[0] ?? ''];
    settings.sequence.initial = { subject: 'Hello', body: 'My work: portfolio.example. Reply stop to opt out.' };
    expect(
      (await call('PUT', ws(`/campaigns/${c.id}`), { expectedRevision: d.revision, name: d.name, settings }))
        .statusCode,
    ).toBe(200);
    const step = async () =>
      draftView.parse((await call('GET', ws(`/campaigns/${c.id}/drafts/${lead}`))).json()).steps[0];
    const before = await step();
    expect(before?.attribution ?? null).toBeNull();

    const on = await call('PUT', ws('/website/attribution'), {
      enabled: true,
      site: 'https://portfolio.example/',
      plainText: 'as_written',
    });
    expect(on.statusCode, on.body).toBe(200);
    const s = websiteSettings.parse(on.json());
    expect(s.codes.map((x) => x.code).sort()).toEqual(['d1m1', 'd2m1']);
    // Codes are made, but no mailbox link is on and the campaign text and approval stay exactly as they were.
    expect(s.codes.every((x) => !x.enabled && x.url === null)).toBe(true);
    const after = await step();
    expect(after?.body).toBe(before?.body);
    expect(after?.fingerprint).toBe(before?.fingerprint);
    expect(after?.attribution ?? null).toBeNull();

    // Changing a code changes nothing in the campaign either; a code stays unique.
    await call('PUT', ws(`/website/codes/${boxes[0] ?? ''}`), { code: 'mbx-a' });
    expect((await step())?.fingerprint).toBe(before?.fingerprint);
    expect((await call('PUT', ws(`/website/codes/${boxes[1] ?? ''}`), { code: 'mbx-a' })).statusCode).toBe(409);
    // A mailbox link set up later carries the changed code with it.
    const link = await call('PUT', ws(`/website/mailboxes/${boxes[0] ?? ''}/link`), {
      url: 'https://portfolio.example/?ref=mbx-a',
    });
    expect(link.statusCode, link.body).toBe(200);
    await call('PUT', ws(`/website/codes/${boxes[0] ?? ''}`), { code: 'mbx-b' });
    expect(
      websiteSettings.parse((await call('GET', ws('/website'))).json()).codes.find((x) => x.mailboxId === boxes[0])
        ?.url,
    ).toBe('https://portfolio.example/?ref=mbx-b');

    await call('PUT', ws('/website/attribution'), {
      enabled: false,
      site: 'portfolio.example',
      plainText: 'as_written',
    });
    expect((await step())?.fingerprint).toBe(before?.fingerprint);
    // Another workspace cannot change these settings.
    expect(
      (
        await call(
          'PUT',
          ws('/website/attribution', other),
          { enabled: true, site: 'x.example', plainText: 'as_written' },
          other,
        )
      ).statusCode,
    ).toBe(200);
    expect(websiteSettings.parse((await call('GET', ws('/website'))).json()).attribution?.siteHost).toBe(
      'portfolio.example',
    );
  });

  it('keeps unknown visits apart from zero and isolates the cache', async () => {
    const before = performanceView.parse((await call('GET', ws('/results/performance?days=7'))).json());
    expect(before.analytics.state).toBe('not_connected');
    expect(before.mailboxes.every((m) => m.visits === null)).toBe(true);

    const connected = await call('PUT', ws('/website/analytics'), {
      hostname: 'portfolio.example',
      events: ['resume_download'],
    });
    expect(connected.statusCode, connected.body).toBe(200);
    expect(JSON.stringify(connected.json())).not.toMatch(/sa_api_key/);
    const perfRes = await call('GET', ws('/results/performance?days=7'));
    expect(perfRes.statusCode, perfRes.body).toBe(200);
    const after = performanceView.parse(perfRes.json());
    expect(after.analytics.state).toBe('ok');
    expect(after.mailboxes.every((m) => m.visits !== null)).toBe(true);
    // A manual refresh right after is refused, not repeated.
    expect((await call('POST', ws('/website/analytics/refresh'))).statusCode).toBe(429);

    const theirs = performanceView.parse(
      (await call('GET', ws('/results/performance?days=7', other), undefined, other)).json(),
    );
    expect(theirs.analytics.state).toBe('not_connected');
    expect(
      (
        await admin<{ n: number }>(
          'select count(*)::int as n from coldoutbox.analytics_daily where workspace_id = $1',
          [other.ws],
        )
      )[0]?.n,
    ).toBe(0);

    expect((await call('DELETE', ws('/website/analytics'))).statusCode).toBe(200);
    expect(
      (
        await admin<{ n: number }>(
          'select count(*)::int as n from coldoutbox.analytics_daily where workspace_id = $1',
          [owner.ws],
        )
      )[0]?.n,
    ).toBe(0);
  });
});
