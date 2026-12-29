import { cleanListNames, type BlocklistError, type MonitorResult } from '@coldoutbox/core';

/**
 * HetrixTools blacklist monitor results (S04, 2.05), read-only.
 *
 * Reads the monitors a workspace already created in its own HetrixTools
 * account with the v3 API: GET /v3/blacklist-monitors filtered to one exact
 * domain target, authorised with the account's API key as a bearer token
 * (docs.hetrixtools.com/api/v3/). ColdOutbox never creates, edits or deletes
 * monitors and never runs the credit-based on-demand checks. The free plan
 * covers 32 monitors checked once a day; HetrixTools limits API calls per
 * minute, so one refresh reads at most MAX_DOMAINS domains, one after the
 * other.
 *
 * Errors leave the adapter only as a fixed kind; HetrixTools's response text
 * and the key never do.
 */

export const HETRIXTOOLS_API = 'https://api.hetrixtools.com/v3';
export const MAX_DOMAINS = 25;

export class BlocklistProviderError extends Error {
  readonly kind: BlocklistError;
  constructor(kind: BlocklistError) {
    super(`HetrixTools request failed: ${kind}`);
    this.name = 'BlocklistProviderError';
    this.kind = kind;
  }
}

export interface BlocklistMonitor {
  readonly mode: 'live' | 'simulated';
  /** The monitor for this exact domain in the account, or null when there is none. */
  monitorFor(apiKey: string, domain: string, signal?: AbortSignal): Promise<MonitorResult | null>;
}

interface V3Monitor {
  id?: string;
  type?: string;
  target?: string;
  status?: string;
  listed?: { rbl?: string }[] | null;
  last_check?: number | null;
}

function classify(status: number): BlocklistError {
  if (status === 401 || status === 403) return 'auth_failed';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'unexpected';
}

/** The real API. The key is sent only to api.hetrixtools.com over HTTPS. */
export function hetrixToolsMonitor(options: { baseUrl?: string; timeoutMs?: number } = {}): BlocklistMonitor {
  const base = options.baseUrl ?? HETRIXTOOLS_API;
  return {
    mode: 'live',
    async monitorFor(apiKey, domain, signal) {
      const url = new URL(`${base}/blacklist-monitors`);
      url.searchParams.set('type', 'domain');
      url.searchParams.set('target', domain);
      url.searchParams.set('exact_target', 'true');
      url.searchParams.set('per_page', '5');
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
          redirect: 'error',
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 15_000)])
            : AbortSignal.timeout(options.timeoutMs ?? 15_000),
        });
      } catch {
        throw new BlocklistProviderError('unavailable');
      }
      if (!res.ok) throw new BlocklistProviderError(classify(res.status));
      const body = (await res.json().catch(() => null)) as { monitors?: V3Monitor[] } | null;
      if (!body || !Array.isArray(body.monitors)) throw new BlocklistProviderError('unexpected');
      const monitor = body.monitors.find((m) => (m.target ?? '').toLowerCase() === domain);
      if (!monitor) return null;
      return {
        target: domain,
        listed: cleanListNames((monitor.listed ?? []).map((l) => l.rbl ?? '')),
        lastCheckAt:
          typeof monitor.last_check === 'number' && monitor.last_check > 0 ? new Date(monitor.last_check * 1000) : null,
        active: (monitor.status ?? 'active') === 'active',
      };
    },
  };
}

/**
 * Fixed answers for local demonstration and tests, decided by the domain name
 * alone; no network call. Marked "simulated" wherever it is shown, and refused
 * in production.
 *
 * - "listed" in the name: on two blocklists
 * - "unmonitored": no monitor in the account
 * - "stale": last checked five days ago
 * - "hxerror": HetrixTools answers with a server error
 * - anything else: not listed, checked six hours ago
 */
export function simulatedBlocklistMonitor(now: () => Date = () => new Date()): BlocklistMonitor {
  return {
    mode: 'simulated',
    monitorFor(_apiKey, domain) {
      if (domain.includes('hxerror')) return Promise.reject(new BlocklistProviderError('unavailable'));
      if (domain.includes('unmonitored')) return Promise.resolve(null);
      const hours = domain.includes('stale') ? 120 : 6;
      return Promise.resolve({
        target: domain,
        listed: domain.includes('listed') ? ['Spamhaus DBL (simulated)', 'SURBL multi (simulated)'] : [],
        lastCheckAt: new Date(now().getTime() - hours * 3_600_000),
        active: true,
      });
    },
  };
}
