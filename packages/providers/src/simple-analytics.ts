import { createHash } from 'node:crypto';

/**
 * Simple Analytics Stats API (https://docs.simpleanalytics.com/api/stats),
 * read-only, for one workspace's own website. Aggregate counts only: visits
 * per day, optionally filtered by the `ref` value Simple Analytics records as
 * the referrer, and totals of named events. No visitor-level data is asked
 * for or stored.
 *
 * The origin is fixed (https://simpleanalytics.com) and the website is a
 * checked host name, so no request can be pointed anywhere else. The API key
 * travels only in the Api-Key header and is never logged or returned.
 *
 * Simulated mode answers from deterministic synthetic numbers with the same
 * response shape and the same parsing, for development and tests. It makes no
 * network request and needs no key.
 */

export const SIMPLE_ANALYTICS_ORIGIN = 'https://simpleanalytics.com';
const HOSTNAME = /^(?=.{3,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EVENT = /^[A-Za-z0-9_.:-]{1,100}$/;
const REF = /^[a-z0-9][a-z0-9-]{0,31}$/;

export type AnalyticsFailure = 'invalid_key' | 'not_found' | 'rate_limited' | 'unavailable' | 'invalid_response';

export class AnalyticsError extends Error {
  readonly kind: AnalyticsFailure;
  readonly retryAfterSeconds: number | null;
  constructor(kind: AnalyticsFailure, retryAfterSeconds: number | null = null) {
    super(`Simple Analytics request failed: ${kind}`);
    this.name = 'AnalyticsError';
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const isAnalyticsError = (e: unknown): e is AnalyticsError => e instanceof AnalyticsError;

export interface StatsQuery {
  hostname: string;
  apiKey: string | null;
  start: string;
  end: string;
  /** Only visits whose referrer is this code. */
  ref?: string | undefined;
}

export interface DailyCount {
  day: string;
  pageviews: number;
  visitors: number;
}

export interface WebsiteStatsClient {
  readonly mode: 'live' | 'simulated';
  histogram(q: StatsQuery): Promise<DailyCount[]>;
  events(q: StatsQuery & { events: string[] }): Promise<{ name: string; total: number }[]>;
}

export const isAnalyticsHostname = (v: string): boolean => HOSTNAME.test(v);
export const isAnalyticsEventName = (v: string): boolean => EVENT.test(v);

function statsUrl(q: StatsQuery, params: Record<string, string>): string {
  if (!HOSTNAME.test(q.hostname)) throw new AnalyticsError('not_found');
  if (!DATE.test(q.start) || !DATE.test(q.end)) throw new AnalyticsError('invalid_response');
  if (q.ref !== undefined && !REF.test(q.ref)) throw new AnalyticsError('invalid_response');
  const search = new URLSearchParams({
    version: '6',
    start: q.start,
    end: q.end,
    timezone: 'UTC',
    info: 'false',
    ...params,
    ...(q.ref ? { referrer: q.ref } : {}),
  });
  return `${SIMPLE_ANALYTICS_ORIGIN}/${q.hostname}.json?${search.toString()}`;
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

export function parseHistogram(body: unknown): DailyCount[] {
  const list = (body as { histogram?: unknown } | null)?.histogram;
  if (!Array.isArray(list)) throw new AnalyticsError('invalid_response');
  return list.map((item: unknown) => {
    const r = item as { date?: unknown; pageviews?: unknown; visitors?: unknown };
    const day = typeof r.date === 'string' ? r.date.slice(0, 10) : '';
    const pageviews = count(r.pageviews);
    const visitors = count(r.visitors);
    if (!DATE.test(day) || pageviews === null || visitors === null) throw new AnalyticsError('invalid_response');
    return { day, pageviews, visitors };
  });
}

export function parseEvents(body: unknown): { name: string; total: number }[] {
  const list = (body as { events?: unknown } | null)?.events;
  if (!Array.isArray(list)) throw new AnalyticsError('invalid_response');
  return list.flatMap((item: unknown) => {
    const r = item as { name?: unknown; total?: unknown };
    const total = count(r.total);
    return typeof r.name === 'string' && total !== null ? [{ name: r.name.slice(0, 100), total }] : [];
  });
}

type Fetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export function createLiveStatsClient(fetchImpl: Fetch = fetch): WebsiteStatsClient {
  const get = async (url: string, apiKey: string | null): Promise<unknown> => {
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { accept: 'application/json', ...(apiKey ? { 'Api-Key': apiKey } : {}) },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new AnalyticsError('unavailable');
    }
    if (res.status === 401 || res.status === 403) throw new AnalyticsError('invalid_key');
    if (res.status === 404) throw new AnalyticsError('not_found');
    if (res.status === 429) {
      const after = Number(res.headers.get('retry-after'));
      throw new AnalyticsError('rate_limited', Number.isFinite(after) && after > 0 ? after : null);
    }
    if (res.status < 200 || res.status >= 300) throw new AnalyticsError('unavailable');
    const body = await res.json().catch(() => null);
    if ((body as { ok?: unknown } | null)?.ok === false) throw new AnalyticsError('invalid_response');
    return body;
  };
  return {
    mode: 'live',
    async histogram(q) {
      return parseHistogram(await get(statsUrl(q, { fields: 'histogram', interval: 'day' }), q.apiKey));
    },
    async events(q) {
      const names = q.events.filter((e) => EVENT.test(e)).slice(0, 10);
      if (names.length === 0) return [];
      return parseEvents(await get(statsUrl(q, { events: names.join(',') }), q.apiKey));
    },
  };
}

/** Deterministic synthetic numbers in the API's own shape. Codes ending in 9 get no visits, to show that state. */
export function createSimulatedStatsClient(): WebsiteStatsClient {
  const seed = (...parts: string[]) => createHash('sha256').update(parts.join('|')).digest().readUInt32BE(0);
  const days = (start: string, end: string) => {
    const out: string[] = [];
    for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86_400_000)
      out.push(new Date(t).toISOString().slice(0, 10));
    return out;
  };
  return {
    mode: 'simulated',
    histogram(q) {
      statsUrl(q, {});
      const histogram = days(q.start, q.end).map((date) => {
        const s = seed(q.hostname, q.ref ?? '', date);
        const quiet = q.ref?.endsWith('9') ?? false;
        const pageviews = quiet ? 0 : q.ref ? s % 4 : 20 + (s % 30);
        return { date, pageviews, visitors: Math.max(0, pageviews - (s % 2)) };
      });
      return Promise.resolve(parseHistogram({ ok: true, histogram }));
    },
    events(q) {
      statsUrl(q, {});
      const events = q.events.map((name) => ({
        name,
        total: q.ref?.endsWith('9') ? 0 : seed(q.hostname, q.ref ?? '', name, q.start, q.end) % 4,
      }));
      return Promise.resolve(parseEvents({ ok: true, events }));
    },
  };
}
