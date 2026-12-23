/**
 * Google Postmaster Tools (S10, 2.06) through the real API, the worker's sync
 * and the local Google double: separate read-only consent bound to the
 * browser, the owner and the workspace; dated statistics where a gap stays a
 * gap and a reported zero stays zero; unverified domains, revoked access,
 * missing permission, rate limits, outages, malformed and partial answers;
 * the refresh cooldown; the authorization sealed and removed on disconnect;
 * other workspaces refused at the API and in the database; quarantine; and
 * restored backups that do not bring a disconnected authorization back.
 * Synthetic accounts and reserved test domains only; no real Google call.
 */
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createdInvitation, errorBody, invitationAccepted, postmasterOverview } from '@coldoutbox/contracts';
import { addDays, utcDay } from '@coldoutbox/core';
import { runPostmasterSync } from '../../apps/worker/src/jobs/postmaster-sync.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { connectMailbox, mailEnv, startSimulator, testKeys, TEST_KEY_ID } from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';
import { PostmasterSimulator, SIM_TRAFFIC_SCOPE } from '../support/postmaster-simulator.ts';
import {
  applyDecisions,
  exportDecisions,
  postmasterSettings,
  withDbContext,
  type PostmasterSettings,
} from '../support/workspace.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let mail: MailSimulator;
let pm: PostmasterSimulator;
let settings: PostmasterSettings;

const error = (res: { json: () => unknown }) => errorBody.parse(res.json()).error;
const admin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const yesterday = () => addDays(utcDay(new Date()), -1);
const ago = (n: number) => addDays(yesterday(), -n);

async function signIn(label: string) {
  const who = syntheticIdentity(label);
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, who);
  return { who, browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}
type Person = Awaited<ReturnType<typeof signIn>>;

async function join(owner: Person, role: 'operator' | 'reviewer', label: string): Promise<Person> {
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

/** Start consent, answer Google's screen in the double, and bring the browser back. */
async function consent(
  person: Person,
  choice: { account: string; deny?: boolean; withoutStatistics?: boolean },
  browser: TestBrowser = person.browser,
) {
  const start = await person.browser.request(
    'POST',
    `/api/v1/workspaces/${person.ws}/deliverability/postmaster/connect`,
  );
  expect(start.statusCode, start.body).toBe(200);
  const url = new URL(start.json<{ authorizationUrl: string }>().authorizationUrl);
  pm.nextConsent = choice;
  const answer = await fetch(url, { redirect: 'manual' });
  expect(answer.status).toBe(302);
  const back = new URL(answer.headers.get('location') ?? '');
  const callback = `${back.pathname}${back.search}`;
  const res = await browser.request('GET', callback);
  expect(res.statusCode, res.body).toBe(303);
  const location = res.headers.location ?? '';
  return { url, callback, location, result: new URL(location, 'http://local').searchParams.get('postmaster') };
}

async function view(person: Person, query = '') {
  const res = await person.browser.request('GET', `/api/v1/workspaces/${person.ws}/deliverability/postmaster${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return postmasterOverview.parse(res.json());
}

const sync = (workspaceId: string) =>
  runPostmasterSync({ db: h.db, settings, logger: silentLogger, gapMs: 0 }, workspaceId, new AbortController().signal);

async function ownerWithDomains(label: string, account: string, domains: string[], granted: string[]) {
  const owner = await signIn(label);
  for (const d of domains) {
    const box = `${label}@${d}`;
    mail.addMailbox('google', box);
    expect((await connectMailbox(owner.browser, owner.ws, mail, 'google', { account: box })).result).toBe('connected');
  }
  pm.addAccount(account, granted);
  return owner;
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  mail = await startSimulator();
  pm = new PostmasterSimulator();
  await pm.start();
  const keys = testKeys();
  const env = {
    ...mailEnv(mail, keys),
    POSTMASTER_TOOLS: 'simulated',
    POSTMASTER_SIMULATOR_URL: pm.url,
  };
  settings = postmasterSettings({
    POSTMASTER_TOOLS: 'simulated',
    POSTMASTER_SIMULATOR_URL: pm.url,
    MAILBOX_TOKEN_KEYS: keys,
    MAILBOX_TOKEN_KEY_ID: TEST_KEY_ID,
  });
  h = await apiHarness(database.url, { env });
});

afterAll(async () => {
  await h.close();
  await pm.stop();
  await mail.stop();
  await database.drop();
});

describe('connecting Postmaster Tools', () => {
  it('asks Google only for read-only statistics, separately, and stores the authorization sealed', async () => {
    const owner = await ownerWithDomains('pmconnect', 'verifier@one.test', ['one.test'], ['one.test']);
    const before = await view(owner);
    expect(before).toMatchObject({ mode: 'simulated', configured: true, connection: null, domains: [] });

    const out = await consent(owner, { account: 'verifier@one.test' });
    expect(out.result).toBe('connected');
    expect(out.location).toBe(`/w/${owner.ws}/deliverability?postmaster=connected#postmaster`);
    // Least permission: no Gmail scope, no domain management, its own grant, offline, PKCE.
    expect(out.url.searchParams.get('scope')).toBe(`openid email ${SIM_TRAFFIC_SCOPE}`);
    expect(out.url.searchParams.get('include_granted_scopes')).toBe('false');
    expect(out.url.searchParams.get('access_type')).toBe('offline');
    expect(out.url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(out.url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:4310/api/v1/postmaster-oauth/callback');

    const after = await view(owner);
    expect(after.connection).toMatchObject({ account: 'verifier@one.test', status: 'connected', simulated: true });
    expect(after.connection?.syncing).toBe(true);
    expect(after.domains.map((d) => [d.domain, d.state])).toEqual([['one.test', 'not_synced']]);

    const rows = await admin<{ sealed: Buffer; granted_scopes: string[]; subject: string }>(
      `select sealed, granted_scopes, account_subject_hash as subject from coldoutbox.postmaster_connections
        where workspace_id = $1`,
      [owner.ws],
    );
    expect(rows[0]?.granted_scopes.join(' ')).not.toMatch(/gmail|postmaster\.domain|auth\/postmaster$/);
    expect(rows[0]?.subject).toMatch(/^[0-9a-f]{64}$/);
    // The refresh token never appears in clear in any Postmaster table.
    const dump = await admin<{ t: string }>(
      `select (select coalesce(string_agg(c::text, ''), '') from coldoutbox.postmaster_connections c)
            || (select coalesce(string_agg(a::text, ''), '') from coldoutbox.postmaster_connect_attempts a) as t`,
    );
    expect(dump[0]?.t).not.toMatch(/rt_[A-Za-z0-9_-]{10}/);
    expect(rows[0]?.sealed.toString('utf8')).not.toContain('refreshToken');

    // The callback works once.
    const replay = await owner.browser.request('GET', out.callback);
    expect(replay.headers.location).toBe('/postmaster-connection?postmaster=replayed');
  });

  it('refuses a callback from another browser, a denied consent and a missing permission', async () => {
    const owner = await ownerWithDomains('pmrefuse', 'refuse@two.test', ['two.test'], ['two.test']);
    const stranger = new TestBrowser(h.app);
    const stolen = await consent(owner, { account: 'refuse@two.test' }, stranger);
    expect(stolen.location).toBe('/postmaster-connection?postmaster=invalid');
    expect((await consent(owner, { account: 'refuse@two.test', deny: true })).result).toBe('denied');
    expect((await consent(owner, { account: 'refuse@two.test', withoutStatistics: true })).result).toBe(
      'missing_permission',
    );
    expect((await view(owner)).connection).toBeNull();
  });

  it('lets only owners connect, and operators view and refresh', async () => {
    const owner = await ownerWithDomains('pmroles', 'roles@three.test', ['three.test'], ['three.test']);
    const operator = await join(owner, 'operator', 'pmroles-op');
    const reviewer = await join(owner, 'reviewer', 'pmroles-rev');
    const opStart = await operator.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/deliverability/postmaster/connect`,
    );
    expect(opStart.statusCode).toBe(403);
    const revView = await reviewer.browser.request('GET', `/api/v1/workspaces/${owner.ws}/deliverability/postmaster`);
    expect(revView.statusCode).toBe(403);
    expect((await consent(owner, { account: 'roles@three.test' })).result).toBe('connected');
    const opView = await view({ ...operator, ws: owner.ws });
    expect([opView.canManage, opView.canRefresh, opView.connection?.status]).toEqual([false, true, 'connected']);
  });
});

describe('reading statistics', () => {
  it('keeps gaps as gaps and reported zeros as zeros, with dates, per verified domain', async () => {
    const owner = await ownerWithDomains('pmdata', 'data@four.test', ['four.test', 'five.test'], ['four.test']);
    pm.setStats('four.test', 'spam_rate', { [ago(5)]: 0, [ago(3)]: 0.0021, [ago(1)]: 0.0004 });
    pm.setStats('four.test', 'delivery_error_rate', { [ago(5)]: 0.012, [ago(1)]: 0 });
    pm.setStats('four.test', 'reject_rate', { [ago(5)]: 0.01 });
    pm.setStats('four.test', 'delivery_error_count', { [ago(5)]: 14 });
    pm.setStats('four.test', 'reject_rate__low_ip_reputation', { [ago(5)]: 0.006, [ago(1)]: 0.001 });
    pm.setStats('four.test', 'spam_rate', { [addDays(utcDay(new Date()), -130)]: 0.9 }); // beyond 120 days
    expect((await consent(owner, { account: 'data@four.test' })).result).toBe('connected');
    // five.test is not verified for this account: Google refuses it, which is not an error of the sync.
    expect(await sync(owner.ws)).toEqual({ kind: 'done', read: 1, error: null });

    const v = await view(owner, '?domain=four.test&days=7');
    expect(v.domains.map((d) => [d.domain, d.state])).toEqual([
      ['five.test', 'access_denied'],
      ['four.test', 'ok'],
    ]);
    const four = v.domains.find((d) => d.domain === 'four.test');
    expect([four?.latestReportDay, four?.delayed, four?.rejectedValues]).toEqual([ago(1), false, 0]);
    const d = v.detail;
    expect(d?.dates).toHaveLength(7);
    expect(d?.to).toBe(yesterday());
    const at = (key: string, day: string) => d?.values[key]?.[d.dates.indexOf(day)];
    expect(at('spam_rate', ago(5))).toBe(0); // reported zero
    expect(at('spam_rate', ago(4))).toBeNull(); // no data: a gap, never zero
    expect(at('spam_rate', ago(3))).toBe(0.0021);
    expect(at('delivery_error_rate', ago(3))).toBeNull();
    expect(at('delivery_error_rate', ago(1))).toBe(0);
    expect(at('delivery_error_count', ago(5))).toBe(14);
    expect(d?.dayStatus[d.dates.indexOf(ago(3))]).toBe('partial');
    expect([d?.daysReported, d?.daysPartial]).toEqual([2, 1]);
    const ip = d?.breakdown.find((b) => b.metric === 'reject_rate__low_ip_reputation');
    expect(ip).toMatchObject({
      latest: { day: ago(1), value: 0.001 },
      highest: { day: ago(5), value: 0.006 },
      daysReported: 2,
    });
    expect(d?.breakdown.find((b) => b.metric === 'reject_rate__spammy_content')).toMatchObject({
      latest: null,
      daysReported: 0,
    });
    // Nothing older than the history Google offers was asked for.
    const stored = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.postmaster_daily_stats where workspace_id = $1 and value = 0.9`,
      [owner.ws],
    );
    expect(stored[0]?.n).toBe(0);

    // The unverified domain: Google refused, so it has no statistics at all, not zero.
    const five = await view(owner, '?domain=five.test&days=30');
    expect(five.detail?.domain).toBe('five.test');
    expect(five.detail?.values.spam_rate?.every((x) => x === null)).toBe(true);

    // A later read follows Google: a revised day changes, a withdrawn day becomes a gap again.
    pm.setStats('four.test', 'spam_rate', { [ago(3)]: 0.0025, [ago(1)]: null });
    expect((await sync(owner.ws)).kind).toBe('done');
    const again = (await view(owner, '?domain=four.test&days=7')).detail;
    expect(again?.values.spam_rate?.[again.dates.indexOf(ago(3))]).toBe(0.0025);
    expect(again?.values.spam_rate?.[again.dates.indexOf(ago(1))]).toBeNull();
  });

  it('says when Google published nothing, and when its newest data is late', async () => {
    const owner = await ownerWithDomains('pmempty', 'empty@six.test', ['six.test'], ['six.test']);
    expect((await consent(owner, { account: 'empty@six.test' })).result).toBe('connected');
    expect(await sync(owner.ws)).toEqual({ kind: 'done', read: 1, error: null });
    const v = await view(owner);
    expect(v.domains[0]).toMatchObject({ state: 'no_data', latestReportDay: null, delayed: false });
    expect(v.detail?.daysReported).toBe(0);

    pm.setStats('six.test', 'spam_rate', { [ago(9)]: 0.001 });
    await admin(
      `update coldoutbox.postmaster_domains set last_success_at = now() - interval '30 days' where workspace_id = $1`,
      [owner.ws],
    );
    await sync(owner.ws);
    const late = await view(owner, '?days=30');
    expect(late.domains[0]).toMatchObject({ state: 'ok', latestReportDay: ago(9), delayed: true });
  });

  it('keeps earlier values through rate limits, outages, malformed and partial answers', async () => {
    const owner = await ownerWithDomains('pmfail', 'fail@seven.test', ['seven.test'], ['seven.test']);
    pm.setStats('seven.test', 'spam_rate', { [ago(2)]: 0.002 });
    pm.setStats('seven.test', 'reject_rate__spammy_content', { [ago(2)]: 0.003 });
    expect((await consent(owner, { account: 'fail@seven.test' })).result).toBe('connected');
    await sync(owner.ws);
    const value = async () => {
      const d = (await view(owner, '?days=7')).detail;
      return {
        spam: d?.values.spam_rate?.[d.dates.indexOf(ago(2))],
        reason: d?.values.reject_rate__spammy_content?.[d.dates.indexOf(ago(2))],
      };
    };
    expect(await value()).toEqual({ spam: 0.002, reason: 0.003 });

    pm.fail({ pattern: /domainStats:query/, status: 503 });
    expect(await sync(owner.ws)).toEqual({ kind: 'done', read: 0, error: 'unavailable' });
    expect((await view(owner)).domains[0]?.state).toBe('unavailable');
    expect(await value()).toEqual({ spam: 0.002, reason: 0.003 });

    pm.fail({ pattern: /domainStats:query/, status: 200, raw: '{"domainStats": "not a list"' });
    expect((await sync(owner.ws)).kind).toBe('done');
    expect((await view(owner)).domains[0]?.state).toBe('unexpected');
    expect(await value()).toEqual({ spam: 0.002, reason: 0.003 });

    // Google refuses only the breakdown: the main numbers are replaced, the breakdown keeps its earlier values.
    pm.setStats('seven.test', 'spam_rate', { [ago(2)]: 0.0024 });
    pm.setStats('seven.test', 'reject_rate__spammy_content', { [ago(2)]: 0.009 });
    pm.fail({ pattern: /domainStats:query/, status: 400, onlyFilter: /error_reason/ });
    expect((await sync(owner.ws)).kind).toBe('done');
    expect((await view(owner)).domains[0]?.state).toBe('partial');
    expect(await value()).toEqual({ spam: 0.0024, reason: 0.003 });

    pm.fail({ pattern: /domainStats:query/, status: 429, retryAfter: 900 });
    expect(await sync(owner.ws)).toEqual({ kind: 'done', read: 0, error: 'rate_limited' });
    const limited = await view(owner);
    expect(limited.domains[0]?.state).toBe('rate_limited');
    expect(Date.parse(limited.connection?.nextRefreshAt ?? '') - Date.now()).toBeGreaterThan(800_000);
    // No read starts before Google's wait is over.
    expect(await sync(owner.ws)).toEqual({ kind: 'skipped', reason: 'waiting' });
    const refused = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/deliverability/postmaster/refresh`,
    );
    expect([refused.statusCode, error(refused).code]).toEqual([429, 'postmaster_refresh_wait']);
    expect(await value()).toEqual({ spam: 0.0024, reason: 0.003 });
  });

  it('limits manual refreshes per workspace', async () => {
    const owner = await ownerWithDomains('pmcool', 'cool@eight.test', ['eight.test'], ['eight.test']);
    expect((await consent(owner, { account: 'cool@eight.test' })).result).toBe('connected');
    await admin(
      `update coldoutbox.postmaster_connections set refresh_requested_at = now() - interval '1 hour' where workspace_id = $1`,
      [owner.ws],
    );
    const url = `/api/v1/workspaces/${owner.ws}/deliverability/postmaster/refresh`;
    const first = await owner.browser.request('POST', url);
    expect(first.statusCode, first.body).toBe(202);
    const second = await owner.browser.request('POST', url);
    expect([second.statusCode, error(second).code]).toEqual([429, 'postmaster_refresh_wait']);
  });
});

describe('losing access', () => {
  it('stops on a revoked grant, keeps earlier data, and asks an owner to reconnect', async () => {
    const owner = await ownerWithDomains('pmrevoke', 'revoke@nine.test', ['nine.test'], ['nine.test']);
    pm.setStats('nine.test', 'spam_rate', { [ago(1)]: 0.001 });
    expect((await consent(owner, { account: 'revoke@nine.test' })).result).toBe('connected');
    await sync(owner.ws);
    pm.revoke('revoke@nine.test');
    expect(await sync(owner.ws)).toEqual({ kind: 'stopped', reason: 'revoked' });
    const v = await view(owner, '?days=7');
    expect(v.connection).toMatchObject({ status: 'needs_reconnect', reason: 'revoked' });
    expect(v.detail?.values.spam_rate?.[v.detail.dates.indexOf(ago(1))]).toBe(0.001);
    const sealed = await admin<{ sealed: Buffer | null }>(
      `select sealed from coldoutbox.postmaster_connections where workspace_id = $1`,
      [owner.ws],
    );
    expect(sealed[0]?.sealed).toBeNull();
    const refresh = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/deliverability/postmaster/refresh`,
    );
    expect([refresh.statusCode, error(refresh).code]).toEqual([409, 'postmaster_needs_reconnect']);
    const activity = await admin<{ action: string }>(
      `select action from coldoutbox.activity_events where workspace_id = $1 and action like 'postmaster.%' order by seq`,
      [owner.ws],
    );
    expect(activity.map((a) => a.action)).toEqual(['postmaster.connected', 'postmaster.access_lost']);

    // Reconnecting the same account keeps the history.
    expect((await consent(owner, { account: 'revoke@nine.test' })).result).toBe('reconnected');
    const kept = (await view(owner, '?days=7')).detail;
    expect(kept?.values.spam_rate?.[kept.dates.indexOf(ago(1))]).toBe(0.001);
  });

  it('stops when the permission is missing, and when the person who connected is no longer an owner', async () => {
    const owner = await ownerWithDomains('pmscope', 'scope@ten.test', ['ten.test'], ['ten.test']);
    expect((await consent(owner, { account: 'scope@ten.test' })).result).toBe('connected');
    // The Google client refreshes the token and tries a 401 or 403 once more, so both answers are refused.
    pm.fail({
      pattern: /domainStats:query/,
      status: 403,
      times: 2,
      body: {
        error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] },
      },
    });
    expect(await sync(owner.ws)).toEqual({ kind: 'stopped', reason: 'permission_missing' });

    const second = await ownerWithDomains('pmleft', 'left@eleven.test', ['eleven.test'], ['eleven.test']);
    expect((await consent(second, { account: 'left@eleven.test' })).result).toBe('connected');
    const operator = await join(second, 'operator', 'pmleft-op');
    await admin(`update coldoutbox.postmaster_connections set connected_by = $2 where workspace_id = $1`, [
      second.ws,
      operator.userId,
    ]);
    expect(await sync(second.ws)).toEqual({ kind: 'stopped', reason: 'connector_removed' });
    expect(pm.queries('left@eleven.test')).toHaveLength(0);
  });
});

describe('boundaries', () => {
  it('keeps each workspace’s authorization, domains and statistics to itself', async () => {
    const a = await ownerWithDomains('pmiso-a', 'iso@twelve.test', ['twelve.test'], ['twelve.test']);
    pm.setStats('twelve.test', 'spam_rate', { [ago(1)]: 0.002 });
    expect((await consent(a, { account: 'iso@twelve.test' })).result).toBe('connected');
    await sync(a.ws);
    const b = await signIn('pmiso-b');
    for (const [method, path] of [
      ['GET', ''],
      ['POST', '/connect'],
      ['POST', '/refresh'],
      ['POST', '/disconnect'],
    ] as const) {
      const res = await b.browser.request(method, `/api/v1/workspaces/${a.ws}/deliverability/postmaster${path}`);
      expect([res.statusCode, error(res).code], `${method} ${path}`).toEqual([404, 'workspace_not_found']);
    }
    expect((await view(b)).connection).toBeNull();
    // In the database, the runtime role with B's context sees none of A's rows.
    const counts = await withDbContext(h.db, { workspaceId: b.ws }, async (tx) => {
      const rows = await tx.execute<{ c: number; d: number; s: number }>(sql`
        select (select count(*)::int from coldoutbox.postmaster_connections) as c,
               (select count(*)::int from coldoutbox.postmaster_domains) as d,
               (select count(*)::int from coldoutbox.postmaster_daily_stats) as s`);
      return rows.rows[0];
    });
    expect(counts).toEqual({ c: 0, d: 0, s: 0 });
    // B's sync touches nothing of A's and never calls Google.
    const calls = pm.queries().length;
    expect(await sync(b.ws)).toEqual({ kind: 'skipped', reason: 'not_connected' });
    expect(pm.queries().length).toBe(calls);
  });

  it('refuses a new connection in a quarantined workspace, but still disconnects', async () => {
    const owner = await ownerWithDomains('pmquar', 'quar@thirteen.test', ['thirteen.test'], ['thirteen.test']);
    expect((await consent(owner, { account: 'quar@thirteen.test' })).result).toBe('connected');
    await admin(
      `insert into coldoutbox.workspace_quarantines (workspace_id, reason, placed_by) values ($1, 'Review', 'operator')`,
      [owner.ws],
    );
    const start = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/deliverability/postmaster/connect`,
    );
    expect([start.statusCode, error(start).code]).toEqual([423, 'workspace_quarantined']);
    const off = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/deliverability/postmaster/disconnect`,
    );
    expect(off.statusCode).toBe(200);
  });

  it('disconnects: revokes at Google, deletes the authorization and the statistics', async () => {
    const owner = await ownerWithDomains('pmoff', 'off@fourteen.test', ['fourteen.test'], ['fourteen.test']);
    pm.setStats('fourteen.test', 'spam_rate', { [ago(1)]: 0.001 });
    expect((await consent(owner, { account: 'off@fourteen.test' })).result).toBe('connected');
    await sync(owner.ws);
    const res = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/deliverability/postmaster/disconnect`,
    );
    expect(res.json()).toEqual({ revocation: 'revoked' });
    expect(pm.isRevoked('off@fourteen.test')).toBe(true);
    const left = await admin<{ n: number }>(
      `select (select count(*) from coldoutbox.postmaster_connections where workspace_id = $1)
            + (select count(*) from coldoutbox.postmaster_domains where workspace_id = $1)
            + (select count(*) from coldoutbox.postmaster_daily_stats where workspace_id = $1) as n`,
      [owner.ws],
    );
    expect(Number(left[0]?.n)).toBe(0);
    expect((await view(owner)).connection).toBeNull();
    const again = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/deliverability/postmaster/disconnect`,
    );
    expect(again.json()).toEqual({ revocation: 'not_attempted' });
  });

  it('does not bring back a disconnected authorization when an older backup is restored', async () => {
    const owner = await ownerWithDomains('pmrestore', 'restore@fifteen.test', ['fifteen.test'], ['fifteen.test']);
    expect((await consent(owner, { account: 'restore@fifteen.test' })).result).toBe('connected');
    const url = new URL(cluster.adminUrl);
    url.pathname = `/${database.name}`;
    const client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    try {
      // Decisions exported after the person disconnected say this workspace has no authorization.
      const decisions = await exportDecisions(client);
      expect(decisions.postmasterConnections).toContainEqual({ workspaceId: owner.ws, connected: true });
      const later = {
        ...decisions,
        postmasterConnections: decisions.postmasterConnections?.filter((c) => c.workspaceId !== owner.ws),
      };
      const report = await applyDecisions(client, later);
      expect(report.postmasterDisconnected).toBe(1);
      // A decisions file from before S10 says nothing about Postmaster Tools and removes nothing.
      const { postmasterConnections: _absent, ...old } = decisions;
      expect((await applyDecisions(client, old)).postmasterDisconnected).toBe(0);
    } finally {
      await client.end();
    }
    expect((await view(owner)).connection).toBeNull();
  });
});
