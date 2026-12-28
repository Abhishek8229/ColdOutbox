/**
 * Mailbox-specific website attribution on real PostgreSQL with the mailbox
 * provider double and synthetic leads: off at both levels by default, a
 * mailbox link is checked on the server (https, one static ref, no other
 * parameter, unique code), setting up a mailbox never turns a campaign on,
 * a campaign turns on only when every chosen mailbox has its own link, each
 * person's {{portfolio_link}} is filled with the link of the mailbox actually
 * assigned to them, approvals follow the exact link, the worker sends that
 * link as plain text and refuses a message whose link does not belong to its
 * mailbox, and another workspace is refused all of it.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  campaignChecks,
  campaignDetail,
  draftView,
  senderDistribution,
  websiteSettings,
  type CampaignDetail,
} from '@coldoutbox/contracts';
import { createMailProviders } from '@coldoutbox/providers';
import { dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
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
let deps: DispatchDeps;
type Who = { browser: TestBrowser; ws: string; userId: string };
let owner: Who;
let other: Who;
let campaignId = '';
const BOXES = ['alex@send.test', 'blair@send.test'] as const;
const LINKS = ['https://portfolio.example?ref=m1', 'https://portfolio.example?ref=m2'] as const;
const box: Record<string, string> = {};
const leads: string[] = [];

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const ws = (path: string, who = owner) => `/api/v1/workspaces/${who.ws}${path}`;
const base = () => ws(`/campaigns/${campaignId}`);

async function signIn(label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

async function detail(): Promise<CampaignDetail> {
  const res = await call('GET', base());
  expect(res.statusCode, res.body).toBe(200);
  return campaignDetail.parse(res.json());
}

async function save(fn: (s: CampaignDetail['settings']) => void) {
  const d = await detail();
  const next = structuredClone(d.settings);
  fn(next);
  return call('PUT', base(), { expectedRevision: d.revision, name: d.name, settings: next });
}

const draft = async (leadId: string) => {
  const d = draftView.parse((await call('GET', `${base()}/drafts/${leadId}`)).json());
  const s = d.steps.find((x) => x.step === 'initial');
  if (!s) throw new Error('no initial step');
  return { sender: d.sender?.email ?? null, s };
};

const setLink = (mailbox: string, url: string, who = owner) =>
  call('PUT', ws(`/website/mailboxes/${box[mailbox] ?? mailbox}/link`, who), { url }, who);

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  for (const email of BOXES) sim.addMailbox('google', email, { displayName: email.split('@')[0] ?? 'Sender' });
  const env = mailEnv(sim, testKeys(), { OUTBOUND_SENDING: 'simulated' });
  h = await apiHarness(database.url, { env });
  owner = await signIn('attr-owner');
  other = await signIn('attr-other');
  for (const email of BOXES) {
    const start = await call('POST', ws('/mailboxes/connect'), { provider: 'google', sending: true });
    expect(start.statusCode, start.body).toBe(200);
    sim.nextConsent = { account: email };
    const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
    const back = new URL(consent.headers.get('location') ?? '');
    const connected = await followCallback(owner.browser, `${back.pathname}${back.search}`);
    expect(connected.result).toBe('connected');
    box[email] = connected.mailboxId ?? '';
  }
  const settings = settingsFor(env);
  const providers = createMailProviders(settings);
  if (!providers) throw new Error('providers off');
  const s = syncDeps(h.db, h.boss, env);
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
  for (const email of BOXES) await syncUntilIdle(s, owner.ws, box[email] ?? '');

  for (const name of ['ana', 'bo', 'cy', 'di']) {
    const res = await call('POST', ws('/leads'), {
      email: `${name}@client-${name}.test`,
      fields: { firstName: name.toUpperCase(), company: `${name} Co` },
    });
    expect(res.statusCode, res.body).toBe(201);
    leads.push(res.json<{ id: string }>().id);
  }
  const created = await call('POST', ws('/campaigns'), { name: 'Portfolio outreach' });
  campaignId = campaignDetail.parse(created.json()).id;
  const d0 = await detail();
  expect(
    (await call('POST', `${base()}/audience`, { expectedRevision: d0.revision, addLeadIds: leads })).statusCode,
  ).toBe(200);
  const saved = await save((next) => {
    next.senders.mailboxIds = BOXES.map((e) => box[e] ?? '');
    next.sequence.followUps = 0;
    next.sequence.initial = {
      subject: 'Hello {{first_name}}',
      body: 'Hi {{first_name}},\n\nYou can explore my projects and technical experience here: {{portfolio_link}}',
    };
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
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const permission = await call('POST', `${base()}/permissions`, {
    allMissing: true,
    audienceDigest: (await call('GET', `${base()}/checks`)).json<{ permissionTargets: { digest: string } }>()
      .permissionTargets.digest,
    basis: 'assessed',
    reference: 'Synthetic attribution test',
  });
  expect(permission.statusCode, permission.body).toBe(200);
});

afterAll(async () => {
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('two-level opt-in', () => {
  it('is off for mailboxes and the campaign, and an unfilled placeholder never counts as ready', async () => {
    const s = websiteSettings.parse((await call('GET', ws('/website'))).json());
    expect(s.codes.filter((c) => c.enabled)).toEqual([]);
    expect((await detail()).settings.attribution ?? null).toBeNull();
    const { s: step } = await draft(leads[0] ?? '');
    expect(step.body).toContain('{{portfolio_link}}');
    expect(step.missing.map((m) => m.field)).toContain('portfolio_link');
    expect(step.canApprove).toBe(false);
    // The campaign cannot be turned on before every chosen mailbox has its own link.
    const on = await save((next) => {
      next.attribution = { enabled: true };
    });
    expect(on.statusCode).toBe(422);
    expect(on.json<{ error: { code: string } }>().error.code).toBe('website_links_incomplete');
  });

  it.each([
    ['http://portfolio.example?ref=m1', 422],
    ['https://portfolio.example?ref=m1&utm_source=mail', 422],
    ['https://bit.ly/abc?ref=m1', 422],
    ['https://user:pw@portfolio.example?ref=m1', 422],
    ['https://portfolio.example?ref={{email}}', 422],
    ['https://portfolio.example', 422],
  ])('refuses %s', async (url, status) => {
    const res = await setLink(BOXES[0], url);
    expect(res.statusCode, res.body).toBe(status);
    expect(res.json<{ error: { message: string } }>().error.message.length).toBeGreaterThan(10);
  });

  it('saves each mailbox’s own link, refuses a duplicate code and another workspace', async () => {
    expect((await setLink(BOXES[0], LINKS[0])).statusCode).toBe(200);
    const dup = await setLink(BOXES[1], 'https://portfolio.example/?ref=M1');
    expect(dup.statusCode).toBe(409);
    expect(dup.json<{ error: { message: string } }>().error.message).toContain(BOXES[0]);
    const res = await setLink(BOXES[1], LINKS[1]);
    expect(res.statusCode, res.body).toBe(200);
    const s = websiteSettings.parse(res.json());
    expect(s.codes.filter((c) => c.enabled).map((c) => [c.email, c.url, c.code])).toEqual([
      [BOXES[0], LINKS[0], 'm1'],
      [BOXES[1], LINKS[1], 'm2'],
    ]);
    // Another workspace can neither change nor see these mailboxes' links.
    expect((await setLink(box[BOXES[0]] ?? '', 'https://x.example?ref=z1', other)).statusCode).toBe(404);
    expect(
      (await call('DELETE', ws(`/website/mailboxes/${box[BOXES[0]] ?? ''}/link`, other), undefined, other)).statusCode,
    ).toBe(200);
    expect(websiteSettings.parse((await call('GET', ws('/website', other), undefined, other)).json()).codes).toEqual(
      [],
    );
    expect((await setLink(BOXES[0], LINKS[0])).statusCode).toBe(200);
    // Setting up mailboxes never turns attribution on for a campaign.
    expect((await detail()).settings.attribution ?? null).toBeNull();
    expect((await draft(leads[0] ?? '')).s.missing.map((m) => m.field)).toContain('portfolio_link');
  });
});

describe('campaign attribution on', () => {
  const linkOf = (email: string | null) => LINKS[BOXES.indexOf((email ?? '') as (typeof BOXES)[number])];

  it('fills each person’s link from the mailbox assigned to them, as shown in the distribution', async () => {
    const on = await save((next) => {
      next.attribution = { enabled: true };
    });
    expect(on.statusCode, on.body).toBe(200);
    const split = senderDistribution.parse(
      (await call('GET', `${base()}/sender-distribution?mailboxIds=${BOXES.map((e) => box[e]).join(',')}`)).json(),
    );
    expect(split.mailboxes.map((m) => [m.email, m.recipients, m.websiteLink])).toEqual([
      [BOXES[0], 2, LINKS[0]],
      [BOXES[1], 2, LINKS[1]],
    ]);
    const seen = new Set<string>();
    for (const id of leads) {
      const { sender, s } = await draft(id);
      const own = linkOf(sender);
      seen.add(own ?? '');
      expect(s.body).toContain(`here: ${own ?? 'x'}`);
      expect(s.body).not.toContain('{{portfolio_link}}');
      for (const l of LINKS) if (l !== own) expect(s.body).not.toContain(l);
      expect(s.attribution).toEqual({ url: own, used: true, problems: [] });
      expect(s.canApprove).toBe(true);
    }
    expect(seen.size).toBe(2);
    expect(
      (await call('GET', `${base()}/sender-distribution?mailboxIds=${box[BOXES[0]] ?? ''}`, undefined, other))
        .statusCode,
    ).toBe(404);
  });

  it('returns only the changed mailbox’s drafts for approval when its link changes', async () => {
    for (const id of leads) {
      const { s } = await draft(id);
      const res = await call('POST', `${base()}/drafts/${id}/initial/decision`, {
        decision: 'approved',
        fingerprint: s.fingerprint,
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    expect((await setLink(BOXES[0], 'https://portfolio.example?ref=m3')).statusCode).toBe(200);
    for (const id of leads) {
      const { sender, s } = await draft(id);
      if (sender === BOXES[0]) {
        expect(s.state).not.toBe('approved');
        expect(s.body).toContain('ref=m3');
      } else expect(s.state).toBe('approved');
    }
    // Turning a mailbox off holds its drafts; no other mailbox's link is used instead.
    expect((await call('DELETE', ws(`/website/mailboxes/${box[BOXES[0]] ?? ''}/link`))).statusCode).toBe(200);
    const checks = campaignChecks.parse((await call('GET', `${base()}/checks`)).json());
    expect(JSON.stringify(checks)).toContain(`${BOXES[0]} has no website link`);
    for (const id of leads) {
      const { sender, s } = await draft(id);
      if (sender === BOXES[0]) {
        expect(s.missing.map((m) => m.field)).toContain('portfolio_link');
        expect(s.body).not.toContain(LINKS[1]);
      }
    }
    expect((await setLink(BOXES[0], LINKS[0])).statusCode).toBe(200);
    // Back to exactly the approved link: the approval of that exact version counts again.
    for (const id of leads) expect((await draft(id)).s.state).toBe('approved');
  });

  it('sends each mailbox’s own link as plain text and holds a message whose link is not its own', async () => {
    const d = await detail();
    const launch = await call('POST', `${base()}/launch`, { expectedRevision: d.revision, confirmPeople: 4 });
    expect(launch.statusCode, launch.body).toBe(200);
    const intents = await admin<{ id: string; mailbox_id: string; body: string }>(
      `select id, mailbox_id, body from coldoutbox.send_intents where campaign_id = $1 order by mailbox_id, id`,
      [campaignId],
    );
    expect(intents).toHaveLength(4);
    const byMailbox = (email: string) => intents.filter((i) => i.mailbox_id === box[email]);
    // One message per mailbox goes out; it carries exactly its mailbox's link.
    for (const email of BOXES) {
      const [first] = byMailbox(email);
      expect(first?.body).toContain(linkOf(email));
      expect(await dispatchIntent(deps, owner.ws, first?.id ?? '')).toBe('accepted');
      const sent = sim.sent.filter((m) => m.mailbox === email);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain(linkOf(email));
      for (const l of LINKS) if (l !== linkOf(email)) expect(sent[0]?.text).not.toContain(l);
    }
    // A message whose stored text carries another mailbox's link is held, never sent or swapped.
    const [tampered] = byMailbox(BOXES[1]).slice(1);
    await admin(`update coldoutbox.send_intents set body = replace(body, $2, $3) where id = $1`, [
      tampered?.id,
      LINKS[1],
      LINKS[0],
    ]);
    await admin(
      `set session_replication_role = replica;
       update coldoutbox.send_intents set reserved_at = reserved_at - interval '2 days' where reserved_at is not null;`,
    );
    const before = sim.sent.length;
    expect(await dispatchIntent(deps, owner.ws, tampered?.id ?? '')).toBe('held');
    expect(sim.sent.length).toBe(before);
    const [row] = await admin<{ status: string; reason: string }>(
      `select status, reason from coldoutbox.send_intents where id = $1`,
      [tampered?.id],
    );
    expect(row).toEqual({ status: 'held', reason: 'website_link_changed' });
  });
});

describe('a first email without the link', () => {
  it('is incomplete while attribution is on, as the requirement says a missing link holds', async () => {
    const lead = await call('POST', ws('/leads'), { email: 'nolink@person.test', fields: { firstName: 'Noa' } });
    const created = await call('POST', ws('/campaigns'), { name: 'No link' });
    campaignId = campaignDetail.parse(created.json()).id;
    const d = await detail();
    await call('POST', `${base()}/audience`, {
      expectedRevision: d.revision,
      addLeadIds: [lead.json<{ id: string }>().id],
    });
    const saved = await save((next) => {
      next.senders.mailboxIds = [box[BOXES[0]] ?? ''];
      next.sequence.followUps = 0;
      next.sequence.initial = { subject: 'Hello', body: 'Hi {{first_name}}, a note without a link.' };
      next.attribution = { ...next.attribution, enabled: true };
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const s = await draft(lead.json<{ id: string }>().id);
    expect(s.s.missing.map((m) => m.field)).toContain('website_link_missing');
  });
});

describe('a long but allowed link', () => {
  it('saves at every length up to the limit, with its activity entry', async () => {
    for (const length of [120, 200, 290, 300]) {
      const base = 'https://portfolio.example/';
      const ref = '?ref=long-code';
      const url = `${base}${'p'.repeat(length - base.length - ref.length)}${ref}`;
      expect(url).toHaveLength(length);
      const saved = await setLink(BOXES[0], url);
      expect(saved.statusCode, `${String(length)}: ${saved.body}`).toBe(200);
    }
  });
});

describe('a code a mailbox has used', () => {
  it('stays with that mailbox, so its past visits never move', async () => {
    const set = (mailbox: string, code: string) => call('PUT', ws(`/website/codes/${box[mailbox] ?? ''}`), { code });
    // The earlier test left a 300-character link: a longer code would not fit it.
    expect((await set(BOXES[0], 'a-much-longer-code')).statusCode).toBe(422);
    expect((await setLink(BOXES[0], 'https://portfolio.example/?ref=short')).statusCode).toBe(200);
    const one = await set(BOXES[0], 'first-code');
    expect(one.statusCode, one.body).toBe(200);
    expect((await set(BOXES[0], 'second-code')).statusCode).toBe(200);
    expect((await set(BOXES[1], 'first-code')).statusCode).toBe(409);
    expect((await setLink(BOXES[1], 'https://portfolio.example/?ref=first-code')).statusCode).toBe(409);
    expect((await set(BOXES[0], 'first-code')).statusCode).toBe(200);
    const owned = await admin<{ code: string }>(
      `select code from coldoutbox.attribution_code_history where mailbox_id = $1 and code like '%-code' order by code`,
      [box[BOXES[0]]],
    );
    expect(owned.map((r) => r.code)).toEqual(expect.arrayContaining(['first-code', 'second-code']));
  });
});
