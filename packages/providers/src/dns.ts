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
  /** `count` is the number of records found, when `hosts` lists only the first ten. */
  | { kind: 'mx'; hosts: string[]; count?: number }
  | { kind: 'null_mx' }
  | { kind: 'no_records' }
  | { kind: 'not_found' }
  | { kind: 'failed'; code: string };

export type AddressResult =
  /** `addresses` is filled only when asked for and at most 100, so SPF can compare them with a provider's ranges. */
  | { kind: 'found'; addresses?: string[] }
  | { kind: 'no_records' }
  | { kind: 'not_found' }
  | { kind: 'failed'; code: string };

export type TxtResult =
  { kind: 'found'; records: string[] } | { kind: 'none' } | { kind: 'not_found' } | { kind: 'failed'; code: string };

export interface DomainResolver {
  readonly mode: 'system' | 'fixture';
  mx(domain: string): Promise<MxResult>;
  /** A and AAAA together, or with `family` only one of them (SPF counts each). */
  address(domain: string, family?: 4 | 6, list?: boolean): Promise<AddressResult>;
  /** TXT records at a name (S04: SPF at the domain, DMARC at _dmarc, DKIM at <selector>._domainkey). */
  txt(name: string): Promise<TxtResult>;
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
          count: records.length,
          hosts: records
            .sort((a, b) => a.priority - b.priority)
            .map((r) => r.exchange.toLowerCase())
            .filter(Boolean)
            .slice(0, 10),
        };
      } catch (error) {
        const c = code(error);
        if (NOT_FOUND.has(c)) return { kind: 'not_found' };
        if (NO_RECORDS.has(c)) return { kind: 'no_records' };
        return { kind: 'failed', code: c };
      }
    },
    async address(domain, family, list) {
      let last: AddressResult = { kind: 'no_records' };
      const a = () => resolver.resolve4(domain);
      const aaaa = () => resolver.resolve6(domain);
      for (const lookup of family === 4 ? [a] : family === 6 ? [aaaa] : [a, aaaa]) {
        try {
          const found = await lookup();
          // A cut list would read as "no other address matches", so a longer one is not listed at all.
          if (found.length > 0) return { kind: 'found', ...(list && found.length <= 100 ? { addresses: found } : {}) };
        } catch (error) {
          const c = code(error);
          if (NOT_FOUND.has(c)) return { kind: 'not_found' };
          if (!NO_RECORDS.has(c)) last = { kind: 'failed', code: c };
        }
      }
      return last;
    },
    async txt(name) {
      try {
        const records = await resolver.resolveTxt(name);
        // A TXT record arrives in 255-byte chunks; joined, as receivers read it.
        const joined = records.map((chunks) => chunks.join('')).slice(0, 100);
        return joined.length === 0 ? { kind: 'none' } : { kind: 'found', records: joined };
      } catch (error) {
        const c = code(error);
        if (NOT_FOUND.has(c)) return { kind: 'not_found' };
        if (NO_RECORDS.has(c)) return { kind: 'none' };
        return { kind: 'failed', code: c };
      }
    },
  };
}

/**
 * Deterministic answers for automated tests, decided by the name alone, so no
 * test ever sends a DNS query. The worker refuses it outside APP_ENV=test,
 * except for a local demonstration with simulated mailboxes in development.
 *
 * - "nxdomain" in the name: the domain does not exist
 * - "nullmx": an explicit null MX
 * - "nomx": no MX, but an address record (implicit mail route)
 * - "nomail": no MX and no address
 * - "timeout": the lookup fails
 * - anything else: one MX host
 *
 * TXT (S04), for sender domains:
 * - "spfdeep": SPF with Google's include followed by ten more, one lookup over the limit
 * - "nospf", "nodmarc", "nodkim": that record is absent
 * - "badspf": two SPF records; "p-none": DMARC in monitoring mode
 * - anything else: SPF for Google and Microsoft with ~all, DMARC p=quarantine, a DKIM key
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
    txt(name) {
      const found = (records: string[]): Promise<TxtResult> => Promise.resolve({ kind: 'found', records });
      if (name.includes('nxdomain')) return Promise.resolve({ kind: 'not_found' });
      if (name.includes('timeout')) return Promise.resolve({ kind: 'failed', code: 'ETIMEOUT' });
      if (name.startsWith('_dmarc.')) {
        if (name.includes('nodmarc')) return Promise.resolve({ kind: 'none' });
        return found([
          name.includes('p-none') ? 'v=DMARC1; p=none' : 'v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com',
        ]);
      }
      if (name.includes('._domainkey.')) {
        if (name.includes('nodkim')) return Promise.resolve({ kind: 'not_found' });
        return found(['v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAfixture']);
      }
      if (name === '_spf.google.com') return found(['v=spf1 ip4:192.0.2.0/24 ip6:2001:db8::/32 ~all']);
      if (name === 'spf.protection.outlook.com') return found(['v=spf1 ip4:198.51.100.0/24 -all']);
      if (name.includes('spfdeep')) {
        if (/^s\d+\./.test(name)) return found(['v=spf1 ip4:203.0.113.0/24 -all']);
        const more = Array.from({ length: 10 }, (_, i) => `include:s${String(i + 1)}.${name}`).join(' ');
        return found([`v=spf1 include:_spf.google.com ${more} ~all`]);
      }
      if (name.includes('nospf')) return found(['google-site-verification=fixture']);
      if (name.includes('badspf')) return found(['v=spf1 include:_spf.google.com ~all', 'v=spf1 -all']);
      return found(['v=spf1 include:_spf.google.com include:spf.protection.outlook.com ~all']);
    },
  };
}
