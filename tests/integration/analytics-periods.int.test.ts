/**
 * Website analytics on real PostgreSQL: every Results period is backed by the
 * reading (with the period before it), an old, older or short reading is shown
 * as partial with unknown days kept apart from zero, each provider failure is
 * reported with what to do about it while the last numbers stay, and another
 * workspace reaches none of it. The simulated client, or the live client over a
 * stubbed fetch: no request leaves the machine.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { performanceView, websiteSettings, type PerformanceView } from '@coldoutbox/contracts';
import { addDays, todayUtc } from '@coldoutbox/core';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { TEST_KEY_ID, testKeys } from '../support/mail-harness.ts';

const cluster = inject('testCluster');
let database: TestDatabase;
type Who = { browser: TestBrowser; ws: string; userId: string };

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload?: unknown, ws = who.ws) =>
  who.browser.request(method, `/api/v1/workspaces/${ws}${path}`, payload === undefined ? {} : { payload });
const perf = async (who: Who, days: number): Promise<PerformanceView> => {
  const res = await call(who, 'GET', `/results/performance?days=${String(days)}`);
  expect(res.statusCode, res.body).toBe(200);
  return performanceView.parse(res.json());
};

async function signIn(h: ApiHarness, label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

async function addMailbox(who: Who, email: string): Promise<string> {
  const [row] = await admin<{ id: string }>(
    `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated)
     values ($1, 'google', $2, $2, $3, $4, true) returning id`,
    [who.ws, email, email.split('@')[1], who.userId],
  );
  return row?.id ?? '';
}

async function attributionOn(who: Who) {
  const res = await call(who, 'PUT', '/website/attribution', {
    enabled: true,
    site: 'portfolio.example',
    plainText: 'as_written',
  });
  expect(res.statusCode, res.body).toBe(200);
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
});
afterAll(async () => {
  await database.drop();
});

describe('every Results period', () => {
  let h: ApiHarness;
  let owner: Who;
  let other: Who;
  const today = todayUtc();
  const boxes: string[] = [];

  beforeAll(async () => {
    h = await apiHarness(database.url, { env: { WEBSITE_ANALYTICS: 'simulated' } });
    owner = await signIn(h, 'periods-owner');
    other = await signIn(h, 'periods-other');
    boxes.push(await addMailbox(owner, 'one@periods.test'), await addMailbox(owner, 'two@periods.test'));
    await attributionOn(owner);
    const res = await call(owner, 'PUT', '/website/analytics', {
      hostname: 'portfolio.example',
      events: ['resume_download'],
    });
    expect(res.statusCode, res.body).toBe(200);
  });
  afterAll(async () => {
    await h.close();
  });

  const sum = async (from: string, to: string, ref: string) =>
    (
      await admin<{ n: number }>(
        `select coalesce(sum(pageviews), 0)::int as n from coldoutbox.analytics_daily
          where workspace_id = $1 and ref = $2 and day between $3::date and $4::date`,
        [owner.ws, ref, from, to],
      )
    )[0]?.n;

  it('reads two of the longest period and event totals for each period', async () => {
    const [days] = await admin<{ n: number; first: string; last: string }>(
      `select count(*)::int as n, to_char(min(day), 'YYYY-MM-DD') as first, to_char(max(day), 'YYYY-MM-DD') as last
         from coldoutbox.analytics_daily where workspace_id = $1 and ref = ''`,
      [owner.ws],
    );
    expect(days).toEqual({ n: 180, first: addDays(today, -179), last: today });
    const periods = await admin<{ p: number }>(
      'select distinct period_days::int as p from coldoutbox.analytics_events where workspace_id = $1 order by 1',
      [owner.ws],
    );
    expect(periods.map((r) => r.p)).toEqual([7, 14, 30, 90]);
  });

  it.each([7, 14, 30, 90])('covers %i days and the %i days before, with inclusive UTC dates', async (days) => {
    const view = await perf(owner, days);
    const from = addDays(today, -(days - 1));
    expect(view).toMatchObject({ from, to: today });
    expect(view.analytics).toMatchObject({
      state: 'ok',
      coveredDays: days,
      coveredFrom: from,
      coveredTo: today,
      eventsRead: true,
    });
    expect(view.analytics.siteVisits?.pageviews).toBe(await sum(from, today, ''));
    expect(view.analytics.trend).toHaveLength(days);
    expect(view.analytics.trend.every((t) => t.site !== null && t.attributed !== null)).toBe(true);
    const one = view.mailboxes.find((m) => m.key === boxes[0]);
    expect(one?.visits?.pageviews).toBe(await sum(from, today, one?.code ?? ''));
    expect(one?.previousVisits?.pageviews).toBe(await sum(addDays(from, -days), addDays(from, -1), one?.code ?? ''));
    expect(one?.events).not.toBeNull();
    expect(view.mailboxes.every((m) => m.visitsMissing === 0)).toBe(true);
  });

  it('keeps a mailbox added after the reading unknown, not zero, and marks its domain', async () => {
    const added = await addMailbox(owner, 'three@periods.test');
    expect((await call(owner, 'GET', '/website')).statusCode).toBe(200);
    const view = await perf(owner, 30);
    expect(view.mailboxes.find((m) => m.key === added)).toMatchObject({ visits: null, visitsMissing: 1 });
    const domain = view.domains.find((d) => d.key === 'periods.test');
    expect(domain).toMatchObject({ mailboxes: 3, visitsMissing: 1 });
    expect(domain?.visits).not.toBeNull();
    await admin('delete from coldoutbox.mailbox_attribution_codes where mailbox_id = $1', [added]);
    await admin('delete from coldoutbox.mailboxes where id = $1', [added]);
  });

  it('shows a reading made with the earlier 60-day range as partial for 90 days', async () => {
    const oldest = addDays(today, -59);
    await admin('delete from coldoutbox.analytics_daily where workspace_id = $1 and day < $2::date', [
      owner.ws,
      oldest,
    ]);
    await admin('delete from coldoutbox.analytics_events where workspace_id = $1 and period_days = 90', [owner.ws]);
    await admin('update coldoutbox.analytics_connections set synced_from = $2::date where workspace_id = $1', [
      owner.ws,
      oldest,
    ]);

    const long = await perf(owner, 90);
    expect(long.analytics).toMatchObject({ state: 'partial', coveredDays: 60, coveredFrom: oldest, eventsRead: false });
    expect(long.analytics.siteVisits?.pageviews).toBe(await sum(oldest, today, ''));
    expect(long.analytics.trend.slice(0, 30).every((t) => t.site === null && t.attributed === null)).toBe(true);
    expect(long.analytics.trend.slice(30).every((t) => t.site !== null)).toBe(true);
    expect(long.mailboxes.every((m) => m.visits !== null && m.previousVisits === null && m.events === null)).toBe(true);
    expect(long.mailboxes.flatMap((m) => m.notes.map((note) => note.code))).not.toContain('no_recorded_visits');

    const month = await perf(owner, 30);
    expect(month.analytics).toMatchObject({ state: 'ok', coveredDays: 30, eventsRead: true });
    expect(month.mailboxes.every((m) => m.previousVisits !== null)).toBe(true);
  });

  it('marks a reading from an earlier day as partial and one outside the period as not covered', async () => {
    await admin('update coldoutbox.analytics_connections set synced_to = $2::date where workspace_id = $1', [
      owner.ws,
      addDays(today, -1),
    ]);
    const yesterday = await perf(owner, 7);
    expect(yesterday.analytics).toMatchObject({ state: 'partial', coveredDays: 6, coveredTo: addDays(today, -1) });
    expect(yesterday.analytics.trend.at(-1)).toEqual({ day: today, attributed: null, site: null });
    expect(yesterday.mailboxes.every((m) => m.visits !== null && m.previousVisits === null)).toBe(true);

    await admin(
      `update coldoutbox.analytics_connections set synced_from = $2::date, synced_to = $3::date
        where workspace_id = $1`,
      [owner.ws, addDays(today, -90), addDays(today, -30)],
    );
    const stale = await perf(owner, 7);
    expect(stale.analytics).toMatchObject({ state: 'partial', coveredDays: 0, siteVisits: null, trend: [] });
    expect(stale.mailboxes.every((m) => m.visits === null && m.events === null)).toBe(true);
  });

  it('gives another workspace nothing to read or refresh', async () => {
    const theirs = await perf(other, 90);
    expect(theirs.analytics).toMatchObject({ state: 'not_connected', coveredDays: 0, siteVisits: null, trend: [] });
    for (const [method, path] of [
      ['GET', '/results/performance?days=90'],
      ['GET', '/website'],
      ['POST', '/website/analytics/refresh'],
      ['DELETE', '/website/analytics'],
    ] as const) {
      const res = await call(other, method, path, undefined, owner.ws);
      expect([403, 404], `${method} ${path}`).toContain(res.statusCode);
    }
    expect((await call(other, 'POST', '/website/analytics/refresh')).statusCode).toBe(409);
  });

  it('keeps event totals for a short history and leaves codes made after the reading out of the trend', async () => {
    const res = await call(owner, 'PUT', '/website/analytics', {
      hostname: 'portfolio.example',
      events: ['resume_download'],
    });
    expect(res.statusCode, res.body).toBe(200);
    await admin('update coldoutbox.analytics_connections set synced_from = $2::date where workspace_id = $1', [
      owner.ws,
      addDays(today, -9),
    ]);
    expect((await perf(owner, 30)).analytics).toMatchObject({ state: 'partial', coveredDays: 10, eventsRead: true });

    await admin(
      `update coldoutbox.attribution_code_history set first_used_at = now() + interval '1 day' where workspace_id = $1`,
      [owner.ws],
    );
    const view = await perf(owner, 7);
    expect(view.analytics.trend.every((t) => t.site !== null && t.attributed === null)).toBe(true);
  });
});

describe('provider failures and short histories', () => {
  let h: ApiHarness;
  let owner: Who;
  const today = todayUtc();
  const apiKey = `sa_api_key_${randomBytes(12).toString('hex')}`;
  /** What the stubbed provider answers: a failure, or zero-visit histograms for the newest `history` days. */
  let failure: { status: number; body?: unknown; headers?: Record<string, string> } | null = null;
  let history = 180;

  const provider = (url: string) => {
    if (failure)
      return Promise.resolve(
        new Response(JSON.stringify(failure.body ?? { ok: false }), {
          status: failure.status,
          headers: failure.headers ?? {},
        }),
      );
    const q = new URL(url).searchParams;
    const names = q.get('events');
    const histogram = Array.from({ length: history }, (_, i) => addDays(today, -i))
      .filter((day) => day >= (q.get('start') ?? ''))
      .map((date) => ({ date, pageviews: 0, visitors: 0 }));
    return Promise.resolve(
      new Response(
        JSON.stringify(names ? { ok: true, events: [{ name: names, total: 0 }] } : { ok: true, histogram }),
        { status: 200 },
      ),
    );
  };
  const connect = () => call(owner, 'PUT', '/website/analytics', { hostname: 'portfolio.example', apiKey, events: [] });
  const refresh = async () => {
    await admin(
      `update coldoutbox.analytics_connections set last_attempt_at = now() - interval '1 hour' where workspace_id = $1`,
      [owner.ws],
    );
    const res = await call(owner, 'POST', '/website/analytics/refresh');
    expect(res.statusCode, res.body).toBe(200);
    return websiteSettings.parse(res.json()).analytics;
  };

  beforeAll(async () => {
    h = await apiHarness(database.url, {
      env: { WEBSITE_ANALYTICS: 'live', MAILBOX_TOKEN_KEYS: testKeys(), MAILBOX_TOKEN_KEY_ID: TEST_KEY_ID },
    });
    owner = await signIn(h, 'failures-owner');
    await addMailbox(owner, 'one@failures.test');
    await attributionOn(owner);
    vi.stubGlobal('fetch', vi.fn(provider));
  });
  afterEach(() => {
    failure = null;
    history = 180;
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await h.close();
  });

  it.each([
    [401, {}, 'invalid_key', /create a new one/],
    [403, {}, 'forbidden', /account or team that owns the website/],
    [402, {}, 'plan_required', /simpleanalytics\.com\/pricing.*active trial/],
    [423, { ok: false, code: 'BADGE_REQUIRED' }, 'badge_required', /Add the Simple Analytics badge/],
    [404, {}, 'not_found', /exactly as your Simple Analytics dashboard/],
    [429, {}, 'rate_limited', /Try again in about 2 minutes/],
    [500, {}, 'unavailable', /Try again later/],
    [200, { ok: true }, 'invalid_response', /could not read/],
  ])('refuses to connect on %i with what to do, saving nothing', async (status, body, kind, message) => {
    failure = { status, body, headers: status === 429 ? { 'retry-after': '90' } : {} };
    const res = await connect();
    expect(res.statusCode, res.body).toBe(422);
    const { error } = res.json<{ error: { code: string; message: string } }>();
    expect(error.code).toBe(`analytics_${kind}`);
    expect(error.message).toMatch(message);
    expect(res.body).not.toContain(apiKey);
    expect(
      await admin('select 1 from coldoutbox.analytics_connections where workspace_id = $1', [owner.ws]),
    ).toHaveLength(0);
  });

  it('keeps the last numbers when a refresh fails and waits as long as the provider asks', async () => {
    const connected = await connect();
    expect(connected.statusCode, connected.body).toBe(200);
    expect(connected.body).not.toContain(apiKey);
    // Read days without visits are a real zero.
    expect((await perf(owner, 90)).mailboxes[0]?.visits).toEqual({ pageviews: 0, visitors: 0 });

    failure = { status: 429, headers: { 'retry-after': '3600' } };
    const limited = await refresh();
    expect(limited.lastStatus).toBe('rate_limited');
    const wait = Date.parse(limited.nextRefreshAt ?? '') - Date.now();
    expect(wait).toBeGreaterThan(3_500_000);
    expect(wait).toBeLessThanOrEqual(3_600_000);
    const early = await call(owner, 'POST', '/website/analytics/refresh');
    expect(early.statusCode, early.body).toBe(429);

    failure = { status: 423 };
    expect((await refresh()).lastStatus).toBe('badge_required');
    const view = await perf(owner, 90);
    expect(view.analytics).toMatchObject({ state: 'error', lastStatus: 'badge_required', coveredDays: 90 });
    expect(view.mailboxes[0]?.visits).toEqual({ pageviews: 0, visitors: 0 });
  });

  it('counts days the provider did not return as unknown', async () => {
    history = 10;
    expect((await refresh()).syncedFrom).toBe(addDays(today, -9));
    expect((await perf(owner, 7)).analytics).toMatchObject({ state: 'ok', coveredDays: 7 });
    const month = await perf(owner, 30);
    expect(month.analytics).toMatchObject({ state: 'partial', coveredDays: 10 });
    expect(month.analytics.trend.filter((t) => t.site === null)).toHaveLength(20);

    history = 0;
    expect(await refresh()).toMatchObject({ lastStatus: 'ok', syncedFrom: null });
    const none = await perf(owner, 7);
    expect(none.analytics).toMatchObject({ state: 'partial', coveredDays: 0, siteVisits: null });
    expect(none.mailboxes[0]?.visits).toBeNull();
  });
});
