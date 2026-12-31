import { describe, expect, it } from 'vitest';
import { buildMime } from './mail/mime.ts';
import {
  AnalyticsError,
  SIMPLE_ANALYTICS_ORIGIN,
  createLiveStatsClient,
  createSimulatedStatsClient,
  parseHistogram,
} from './simple-analytics.ts';

function fakeFetch(
  status: number,
  body: unknown,
  seen: { url?: string; headers?: Record<string, string> } = {},
  retryAfter: string | null = '30',
) {
  return (url: string, init: { headers: Record<string, string> }) => {
    seen.url = url;
    seen.headers = init.headers;
    return Promise.resolve({
      status,
      headers: { get: (n: string) => (n === 'retry-after' ? retryAfter : null) },
      json: () => Promise.resolve(body),
    });
  };
}

/** A provider double that answers by filter and records every query it was asked. */
function filtered(answers: { utm_source?: number; referrer?: number }, asked: Record<string, string>[]) {
  return (url: string) => {
    const params = Object.fromEntries(new URL(url).searchParams);
    asked.push(params);
    const n = (params.utm_source ? answers.utm_source : params.referrer ? answers.referrer : 50) ?? 0;
    return Promise.resolve({
      status: 200,
      headers: { get: () => null },
      json: () =>
        Promise.resolve({
          ok: true,
          histogram: [{ date: '2026-01-01', pageviews: n, visitors: n }],
          events: [{ name: 'signup', total: n }],
        }),
    });
  };
}

const q = { hostname: 'example.com', apiKey: 'sa_api_key_aaaaaaaaaaaaaaaa', start: '2026-01-01', end: '2026-01-02' };
const base = { version: '6', start: q.start, end: q.end, timezone: 'UTC', info: 'false' };
const daily = { ...base, fields: 'histogram', interval: 'day', limit: '1000' };
const day = (n: number) => [{ day: '2026-01-01', pageviews: n, visitors: n }];

describe('Simple Analytics client', () => {
  it('asks only the fixed origin, with the key in a header', async () => {
    const seen: { url?: string; headers?: Record<string, string> } = {};
    const client = createLiveStatsClient(
      fakeFetch(200, { ok: true, histogram: [{ date: '2026-01-01', pageviews: 3, visitors: 2 }] }, seen),
    );
    await expect(client.histogram({ ...q, ref: 'd1m1' })).resolves.toEqual([
      { day: '2026-01-01', pageviews: 3, visitors: 2 },
    ]);
    expect(seen.url?.startsWith(`${SIMPLE_ANALYTICS_ORIGIN}/example.com.json?`)).toBe(true);
    expect(seen.url).not.toContain('sa_api_key');
    expect(seen.headers?.['Api-Key']).toBe(q.apiKey);
  });

  it('reads a code with the utm_source filter alone when it finds visits', async () => {
    const asked: Record<string, string>[] = [];
    const client = createLiveStatsClient(filtered({ utm_source: 3, referrer: 3 }, asked));
    await expect(client.histogram({ ...q, ref: 'd1m1' })).resolves.toEqual(day(3));
    await expect(client.events({ ...q, ref: 'd1m1', events: ['signup'] })).resolves.toEqual([
      { name: 'signup', total: 3 },
    ]);
    expect(asked).toEqual([
      { ...daily, utm_source: 'd1m1' },
      { ...base, events: 'signup', utm_source: 'd1m1' },
    ]);
  });

  it('falls back to the referrer filter only when utm_source is empty, without adding', async () => {
    const asked: Record<string, string>[] = [];
    const client = createLiveStatsClient(filtered({ utm_source: 0, referrer: 4 }, asked));
    await expect(client.histogram({ ...q, ref: 'd1m1' })).resolves.toEqual(day(4));
    await expect(client.events({ ...q, ref: 'd1m1', events: ['signup'] })).resolves.toEqual([
      { name: 'signup', total: 4 },
    ]);
    expect(asked).toEqual([
      { ...daily, utm_source: 'd1m1' },
      { ...daily, referrer: 'd1m1' },
      { ...base, events: 'signup', utm_source: 'd1m1' },
      { ...base, events: 'signup', referrer: 'd1m1' },
    ]);
  });

  it('leaves the whole-site series unfiltered, even when it is zero', async () => {
    const asked: Record<string, string>[] = [];
    await createLiveStatsClient(filtered({}, asked)).histogram(q);
    const quiet = createLiveStatsClient(fakeFetch(200, { ok: true, histogram: [] }, {}));
    await expect(quiet.histogram(q)).resolves.toEqual([]);
    expect(asked).toEqual([daily]);
  });

  it('refuses a website name that could point the request elsewhere', async () => {
    const client = createLiveStatsClient(fakeFetch(200, {}));
    await expect(client.histogram({ ...q, hostname: 'evil.example/../x' })).rejects.toBeInstanceOf(AnalyticsError);
    await expect(client.histogram({ ...q, ref: 'bad code' })).rejects.toBeInstanceOf(AnalyticsError);
  });

  const failure = (fetchImpl: Parameters<typeof createLiveStatsClient>[0]) =>
    createLiveStatsClient(fetchImpl)
      .histogram(q)
      .then(
        () => null,
        (e: unknown) => e as AnalyticsError,
      );
  const locked = { ok: false, error: 'Too many failed attempts, please try again later.' };

  it.each<[number, unknown, string, number | null]>([
    [401, {}, 'invalid_key', null],
    [403, {}, 'forbidden', null],
    [402, {}, 'plan_required', null],
    [423, { ok: false, code: 'BADGE_REQUIRED' }, 'badge_required', null],
    [423, null, 'badge_required', null],
    [200, { ok: false, code: 'BADGE_REQUIRED' }, 'badge_required', null],
    [404, {}, 'not_found', null],
    [429, {}, 'rate_limited', 30],
    [401, locked, 'rate_limited', 30],
    [500, {}, 'unavailable', null],
    [503, null, 'unavailable', null],
    [200, { ok: false, error: 'private provider text' }, 'invalid_response', null],
    [200, { ok: true }, 'invalid_response', null],
  ])('classifies HTTP %i %j as %s', async (status, body, kind, retryAfter) => {
    const error = await failure(fakeFetch(status, body));
    expect(error).toMatchObject({ kind, retryAfterSeconds: retryAfter });
    expect(error?.message).toBe(`Simple Analytics request failed: ${kind}`);
  });

  it('waits out the documented lockout when no Retry-After is sent', async () => {
    expect(await failure(fakeFetch(403, locked, {}, null))).toMatchObject({
      kind: 'rate_limited',
      retryAfterSeconds: 900,
    });
    expect(await failure(fakeFetch(429, {}, {}, null))).toMatchObject({ retryAfterSeconds: null });
  });

  it('treats network errors, timeouts and unreadable bodies by what arrived', async () => {
    const answer = (status: number, error: Error) => () =>
      Promise.resolve({ status, headers: { get: () => null }, json: () => Promise.reject(error) });
    const timeout = new DOMException('timed out', 'TimeoutError');
    expect(await failure(() => Promise.reject(new Error(q.apiKey)))).toMatchObject({
      kind: 'unavailable',
      message: 'Simple Analytics request failed: unavailable',
    });
    expect(await failure(() => Promise.reject(timeout))).toMatchObject({ kind: 'unavailable' });
    expect(await failure(answer(200, timeout))).toMatchObject({ kind: 'unavailable' });
    expect(await failure(answer(200, new SyntaxError('html')))).toMatchObject({ kind: 'invalid_response' });
    expect(await failure(answer(403, new SyntaxError('html')))).toMatchObject({ kind: 'forbidden' });
    expect(() => parseHistogram({ histogram: [{ date: 'x', pageviews: -1 }] })).toThrow(AnalyticsError);
  });
  it('tells a real zero apart from missing data in simulation', async () => {
    const sim = createSimulatedStatsClient();
    const quiet = await sim.histogram({ ...q, apiKey: null, ref: 'd1m9' });
    expect(quiet.every((d) => d.pageviews === 0)).toBe(true);
    expect(quiet).toHaveLength(2);
  });
});

describe('outbound MIME', () => {
  const base = {
    from: { address: 'a@example.com', name: null },
    to: 'b@example.org',
    subject: 'Hi',
    body: 'Hello example.com',
    threadId: null,
    inReplyTo: null,
    references: [],
    messageId: '<x@example.com>',
    listUnsubscribe: null,
  };
  it('stays single-part plain text without an HTML part', () => {
    const mime = buildMime(base);
    expect(mime).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(mime).not.toContain('multipart');
  });
  it('adds an HTML alternative only when one is given', () => {
    const mime = buildMime({ ...base, html: '<p>Hello <a href="https://example.com/?ref=d1m1">example.com</a></p>' });
    expect(mime).toMatch(/Content-Type: multipart\/alternative; boundary="=_alt_[0-9a-f]{24}"/);
    expect(mime).toContain('Content-Type: text/html; charset="UTF-8"');
    expect(mime.match(/Content-Type: text\/plain/g)).toHaveLength(1);
  });
});
