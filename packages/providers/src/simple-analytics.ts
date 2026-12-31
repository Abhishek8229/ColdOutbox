import { createHash } from 'node:crypto';

/**
 * Simple Analytics Stats API (https://docs.simpleanalytics.com/api/stats),
 * read-only, for one workspace's own website. Aggregate counts only: visits
 * per day, optionally filtered by a `ref` code, and totals of named events.
 * No visitor-level data is asked for or stored.
 *
 * Simple Analytics' docs describe `?ref=CODE` both as the UTM source
 * (https://docs.simpleanalytics.com/api/export-data-points) and as a value
 * that replaces the referrer
 * (https://docs.simpleanalytics.com/how-to-use-query-parameters). A code is
 * therefore read with the `utm_source` filter, and with `referrer` only when
 * that finds nothing. The two results are never added together.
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

export type AnalyticsFailure =
  | 'invalid_key'
  | 'forbidden'
  | 'plan_required'
  | 'badge_required'
  | 'not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'invalid_response';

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
  /** Only visits that arrived with this `ref` code. */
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

type RefFilter = 'utm_source' | 'referrer';

function statsUrl(q: StatsQuery, params: Record<string, string>, filter: RefFilter = 'utm_source'): string {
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
    ...(q.ref ? { [filter]: q.ref } : {}),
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

/** How long Simple Analytics rejects a key after repeated failed attempts, at most (/api/authenticate). */
const LOCKOUT_SECONDS = 900;

/**
 * The failure a response stands for, or null for a usable one. The response's
 * text is only matched, never kept. The docs define no answer of its own for a
 * subscription without API access, so only 402 Payment Required is read as that.
 */
function failureOf(status: number, body: unknown, retryAfter: string | null): AnalyticsError | null {
  const reply = body as { ok?: unknown; code?: unknown; error?: unknown } | null;
  const success = status >= 200 && status < 300;
  if (success && reply?.ok !== false) return null;
  const after = Number(retryAfter);
  const wait = Number.isFinite(after) && after > 0 ? after : null;
  if (typeof reply?.error === 'string' && /too many failed attempts/i.test(reply.error))
    return new AnalyticsError('rate_limited', wait ?? LOCKOUT_SECONDS);
  if (status === 429) return new AnalyticsError('rate_limited', wait);
  if (status === 423 || reply?.code === 'BADGE_REQUIRED') return new AnalyticsError('badge_required');
  if (status === 401) return new AnalyticsError('invalid_key');
  if (status === 402) return new AnalyticsError('plan_required');
  if (status === 403) return new AnalyticsError('forbidden');
  if (status === 404) return new AnalyticsError('not_found');
  return new AnalyticsError(success ? 'invalid_response' : 'unavailable');
}

export function createLiveStatsClient(fetchImpl: Fetch = fetch): WebsiteStatsClient {
  const get = async (url: string, apiKey: string | null): Promise<unknown> => {
    let res;
    let body: unknown = null;
    try {
      res = await fetchImpl(url, {
        headers: { accept: 'application/json', ...(apiKey ? { 'Api-Key': apiKey } : {}) },
        signal: AbortSignal.timeout(10_000),
      });
      body = await res.json();
    } catch (error) {
      // No response, or a successful one that broke off. A body that is not JSON is judged by its status.
      const brokeOff = !(error instanceof SyntaxError) && res && res.status >= 200 && res.status < 300;
      if (!res || brokeOff) throw new AnalyticsError('unavailable');
    }
    const failure = failureOf(res.status, body, res.headers.get('retry-after'));
    if (failure) throw failure;
    return body;
  };

  /** One filter's answer for a `ref` code, never a sum of both: `referrer` only when `utm_source` is empty. */
  const read = async <T>(q: StatsQuery, one: (filter: RefFilter) => Promise<T>, empty: (result: T) => boolean) => {
    const first = await one('utm_source');
    if (q.ref === undefined || !empty(first)) return first;
    const second = await one('referrer');
    return empty(second) ? first : second;
  };

  return {
    mode: 'live',
    histogram(q) {
      return read(
        q,
        async (filter) =>
          parseHistogram(
            await get(statsUrl(q, { fields: 'histogram', interval: 'day', limit: '1000' }, filter), q.apiKey),
          ),
        (days) => days.every((d) => d.pageviews === 0 && d.visitors === 0),
      );
    },
    async events(q) {
      const names = q.events.filter((e) => EVENT.test(e)).slice(0, 10);
      if (names.length === 0) return [];
      return read(
        q,
        async (filter) => parseEvents(await get(statsUrl(q, { events: names.join(',') }, filter), q.apiKey)),
        (totals) => totals.every((t) => t.total === 0),
      );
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
