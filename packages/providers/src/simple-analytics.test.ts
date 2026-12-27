import { describe, expect, it } from 'vitest';
import { buildMime } from './mail/mime.ts';
import {
  AnalyticsError,
  SIMPLE_ANALYTICS_ORIGIN,
  createLiveStatsClient,
  createSimulatedStatsClient,
  parseHistogram,
} from './simple-analytics.ts';

function fakeFetch(status: number, body: unknown, seen: { url?: string; headers?: Record<string, string> } = {}) {
  return (url: string, init: { headers: Record<string, string> }) => {
    seen.url = url;
    seen.headers = init.headers;
    return Promise.resolve({
      status,
      headers: { get: (n: string) => (n === 'retry-after' ? '30' : null) },
      json: () => Promise.resolve(body),
    });
  };
}

const q = { hostname: 'example.com', apiKey: 'sa_api_key_aaaaaaaaaaaaaaaa', start: '2026-01-01', end: '2026-01-02' };

describe('Simple Analytics client', () => {
  it('asks only the fixed origin, with the code as a referrer filter and the key in a header', async () => {
    const seen: { url?: string; headers?: Record<string, string> } = {};
    const client = createLiveStatsClient(
      fakeFetch(200, { ok: true, histogram: [{ date: '2026-01-01', pageviews: 3, visitors: 2 }] }, seen),
    );
    await expect(client.histogram({ ...q, ref: 'd1m1' })).resolves.toEqual([
      { day: '2026-01-01', pageviews: 3, visitors: 2 },
    ]);
    expect(seen.url?.startsWith(`${SIMPLE_ANALYTICS_ORIGIN}/example.com.json?`)).toBe(true);
    expect(seen.url).toContain('referrer=d1m1');
    expect(seen.url).not.toContain('sa_api_key');
    expect(seen.headers?.['Api-Key']).toBe(q.apiKey);
  });

  it('refuses a website name that could point the request elsewhere', async () => {
    const client = createLiveStatsClient(fakeFetch(200, {}));
    await expect(client.histogram({ ...q, hostname: 'evil.example/../x' })).rejects.toBeInstanceOf(AnalyticsError);
    await expect(client.histogram({ ...q, ref: 'bad code' })).rejects.toBeInstanceOf(AnalyticsError);
  });

  it('maps provider failures to plain kinds', async () => {
    const kind = async (status: number) =>
      createLiveStatsClient(fakeFetch(status, {}))
        .histogram(q)
        .catch((e: unknown) => (e as AnalyticsError).kind);
    expect(await kind(401)).toBe('invalid_key');
    expect(await kind(404)).toBe('not_found');
    expect(await kind(429)).toBe('rate_limited');
    expect(await kind(503)).toBe('unavailable');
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
