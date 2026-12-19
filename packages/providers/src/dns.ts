import { Resolver } from 'node:dns/promises';

/**
 * Domain lookups for the address checks (PRD 1.19, 1.20). Two questions only:
 * does the domain exist, and how does it say it receives mail. Never a
 * connection to a mail server and never anything about one mailbox.
 *
 * Results are normalised so callers cannot confuse "the domain does not
 * exist" (NXDOMAIN) with "the lookup did not finish" (timeout, server
 * failure). A null MX record (RFC 7505) is an explicit refusal of mail.
 */

export type MxResult =
  | { kind: 'mx'; hosts: string[] }
  | { kind: 'null_mx' }
  | { kind: 'no_records' }
  | { kind: 'not_found' }
  | { kind: 'failed'; code: string };

export type AddressResult =
  { kind: 'found' } | { kind: 'no_records' } | { kind: 'not_found' } | { kind: 'failed'; code: string };

export interface DomainResolver {
  readonly mode: 'system' | 'fixture';
  mx(domain: string): Promise<MxResult>;
  address(domain: string): Promise<AddressResult>;
}

const NOT_FOUND = new Set(['ENOTFOUND', 'NXDOMAIN']);
const NO_RECORDS = new Set(['ENODATA', 'NODATA']);

function code(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'UNKNOWN';
}

/** The operating system's configured DNS servers, with a short timeout and two tries. */
export function systemResolver(options: { timeoutMs?: number; tries?: number } = {}): DomainResolver {
  const resolver = new Resolver({ timeout: options.timeoutMs ?? 4_000, tries: options.tries ?? 2 });
  return {
    mode: 'system',
    async mx(domain) {
      try {
        const records = await resolver.resolveMx(domain);
        if (records.length === 0) return { kind: 'no_records' };
        if (records.length === 1 && (records[0]?.exchange ?? '') === '') return { kind: 'null_mx' };
        return {
          kind: 'mx',
          hosts: records
            .sort((a, b) => a.priority - b.priority)
            .map((r) => r.exchange.toLowerCase())
            .filter(Boolean)
            .slice(0, 5),
        };
      } catch (error) {
        const c = code(error);
        if (NOT_FOUND.has(c)) return { kind: 'not_found' };
        if (NO_RECORDS.has(c)) return { kind: 'no_records' };
        return { kind: 'failed', code: c };
      }
    },
    async address(domain) {
      let last: AddressResult = { kind: 'no_records' };
      for (const lookup of [() => resolver.resolve4(domain), () => resolver.resolve6(domain)]) {
        try {
          const found = await lookup();
          if (found.length > 0) return { kind: 'found' };
        } catch (error) {
          const c = code(error);
          if (NOT_FOUND.has(c)) return { kind: 'not_found' };
          if (!NO_RECORDS.has(c)) last = { kind: 'failed', code: c };
        }
      }
      return last;
    },
  };
}

/**
 * Deterministic answers for automated tests, decided by the name alone, so no
 * test ever sends a DNS query. Refused outside APP_ENV=test by the worker.
 *
 * - "nxdomain" in the name: the domain does not exist
 * - "nullmx": an explicit null MX
 * - "nomx": no MX, but an address record (implicit mail route)
 * - "nomail": no MX and no address
 * - "timeout": the lookup fails
 * - anything else: one MX host
 */
export function fixtureResolver(): DomainResolver {
  return {
    mode: 'fixture',
    mx(domain) {
      if (domain.includes('nxdomain')) return Promise.resolve({ kind: 'not_found' });
      if (domain.includes('timeout')) return Promise.resolve({ kind: 'failed', code: 'ETIMEOUT' });
      if (domain.includes('nullmx')) return Promise.resolve({ kind: 'null_mx' });
      if (domain.includes('nomx') || domain.includes('nomail')) return Promise.resolve({ kind: 'no_records' });
      return Promise.resolve({ kind: 'mx', hosts: [`mx1.${domain}`] });
    },
    address(domain) {
      if (domain.includes('nxdomain')) return Promise.resolve({ kind: 'not_found' });
      if (domain.includes('nomail')) return Promise.resolve({ kind: 'no_records' });
      return Promise.resolve({ kind: 'found' });
    },
  };
}
