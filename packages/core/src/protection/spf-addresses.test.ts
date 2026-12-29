import { describe, expect, it } from 'vitest';
import { evaluateSpf, type TxtLookup } from './domain-health.ts';
import { analyseSpf, type SpfResolver } from './spf.ts';
import type { MailProvider } from '../mail/sync.ts';

/**
 * Address terms (ip4, ip6, a, mx, exists) ahead of a provider's include (RFC 7208 4.6.2 and 5).
 * A controlled DNS zone with documentation addresses; nothing here sends a query.
 */
interface Zone {
  /** TXT records per name; 'timeout' is a lookup that does not finish. */
  txt?: Record<string, string>;
  /** A and AAAA answers per name. A list without addresses of one family has no record of that type. */
  hosts?: Record<string, string[] | 'timeout' | 'found'>;
  mx?: Record<string, string[]>;
}

const G = 'include:_spf.google.com';
const M = 'include:spf.protection.outlook.com';
const PROVIDERS: Record<string, string> = {
  // Like the real records, the ranges are one include further down.
  '_spf.google.com': 'v=spf1 include:_netblocks.google.test include:_netblocks6.google.test ~all',
  '_netblocks.google.test': 'v=spf1 ip4:192.0.2.0/24 ip4:198.51.100.0/25 ~all',
  '_netblocks6.google.test': 'v=spf1 ip6:2001:db8:1::/48 ~all',
  'spf.protection.outlook.com': 'v=spf1 ip4:203.0.113.0/24 ip6:2001:db8:2::/48 -all',
};
/** Every Google range of the zone above. */
const ALL_GOOGLE = '-ip4:192.0.2.0/24 -ip4:198.51.100.0/25 -ip6:2001:db8:1::/48';

async function spf(record: string, zone: Zone = {}, providers: MailProvider[] = ['google']) {
  const txt: Record<string, string> = { ...PROVIDERS, ...zone.txt };
  const asked: string[] = [];
  const dns: SpfResolver = {
    txt: (name) => {
      asked.push(`txt:${name}`);
      const r = txt[name];
      if (r === 'timeout') return Promise.resolve({ kind: 'failed', code: 'ETIMEOUT' });
      return Promise.resolve(r ? { kind: 'found', records: [r] } : { kind: 'not_found' });
    },
    address: (name, family, list) => {
      // The addresses are only given to a caller that asks for them, like the real resolver.
      expect(list).toBe(true);
      asked.push(`${family === 4 ? 'a' : 'aaaa'}:${name}`);
      const known = zone.hosts?.[name];
      if (known === undefined) return Promise.resolve({ kind: 'not_found' });
      if (known === 'timeout') return Promise.resolve({ kind: 'failed', code: 'ETIMEOUT' });
      // A resolver that cannot say which addresses there are.
      if (known === 'found') return Promise.resolve({ kind: 'found' });
      const addresses = known.filter((a) => a.includes(':') === (family === 6));
      return Promise.resolve(addresses.length > 0 ? { kind: 'found', addresses } : { kind: 'no_records' });
    },
    mx: (name) => {
      asked.push(`mx:${name}`);
      const hosts = zone.mx?.[name];
      return Promise.resolve(hosts ? { kind: 'mx', hosts, count: hosts.length } : { kind: 'not_found' });
    },
  };
  const root: TxtLookup = { kind: 'found', records: [record] };
  const analysis = await analyseSpf('send.test', root, dns, providers);
  const result = evaluateSpf(root, providers, analysis);
  return { result, analysis, asked, google: result.spf?.providers.find((p) => p.provider === 'google') };
}

type Case = [string, string, Zone];

describe('SPF: address terms ahead of the include are evaluated first', () => {
  it.each<Case>([
    ['every range listed', `v=spf1 ${ALL_GOOGLE} ${G} -all`, {}],
    ['wider ranges', `v=spf1 -ip4:192.0.0.0/8 ~ip4:198.51.0.0/16 ?ip6:2001:db8::/32 ${G} -all`, {}],
    ['everything', `v=spf1 -ip4:0.0.0.0/0 -ip6:::/0 ${G} -all`, {}],
    ['"exists" that matches', `v=spf1 -exists:yes.test ${G} -all`, { hosts: { 'yes.test': ['203.0.113.200'] } }],
    ['"a" over the ranges', `v=spf1 -a:wide.test/0//0 ${G} -all`, { hosts: { 'wide.test': ['192.0.2.1', '::1'] } }],
    [
      '"mx" over the ranges',
      `v=spf1 -mx/0//0 ${G} -all`,
      { mx: { 'send.test': ['mx.send.test'] }, hosts: { 'mx.send.test': ['203.0.113.1', '2001:db8:9::1'] } },
    ],
    [
      'ranges listed by a rejecting include',
      `v=spf1 -include:block.test ${G} -all`,
      { txt: { 'block.test': `v=spf1 ${ALL_GOOGLE.replaceAll('-ip', 'ip')} -all` } },
    ],
    ['ranges rejected before a redirect', `v=spf1 ${ALL_GOOGLE} redirect=r.test`, { txt: { 'r.test': `v=spf1 ${G}` } }],
    ['ranges rejected inside a redirect', 'v=spf1 redirect=r.test', { txt: { 'r.test': `v=spf1 ${ALL_GOOGLE} ${G}` } }],
  ])('%s: rejected', async (_, record, zone) => {
    const got = await spf(record, zone);
    expect(got.analysis.rejected).toEqual(['google']);
    expect(got.google).toMatchObject({ authorized: false });
    expect(got.google?.coverage).toBeUndefined();
    expect(got.result).toMatchObject({ status: 'incorrect', spf: { confidence: 'confirmed' } });
    expect(got.result.summary).toContain('rejects Google Workspace');
  });

  it.each<Case>([
    ['one address', `v=spf1 -ip4:192.0.2.7 ${G} -all`, {}],
    ['one of two IPv4 ranges', `v=spf1 ~ip4:192.0.2.0/24 ${G} -all`, {}],
    ['all of IPv4 but not IPv6', `v=spf1 -ip4:0.0.0.0/0 ${G} -all`, {}],
    ['all of IPv6 but not IPv4', `v=spf1 ?ip6:2001:db8:1::/48 ${G} -all`, {}],
    ['"a" inside a range', `v=spf1 -a ${G} -all`, { hosts: { 'send.test': ['192.0.2.9'] } }],
    ['"a" with a prefix', `v=spf1 -a/24 ${G} -all`, { hosts: { 'send.test': ['192.0.2.9'] } }],
    ['"a" with an IPv6 prefix', `v=spf1 -a//48 ${G} -all`, { hosts: { 'send.test': ['2001:db8:1::5'] } }],
    [
      '"mx" inside a range',
      `v=spf1 -mx ${G} -all`,
      { mx: { 'send.test': ['mx.send.test'] }, hosts: { 'mx.send.test': ['198.51.100.3'] } },
    ],
    [
      'inside an include, then the outer "all"',
      'v=spf1 include:r.test -all',
      { txt: { 'r.test': `v=spf1 -ip4:192.0.2.0/24 ${G} -all` } },
    ],
  ])('%s: only partly authorized', async (_, record, zone) => {
    const got = await spf(record, zone);
    expect(got.analysis.providers).toEqual([]);
    expect(got.analysis.rejected).toEqual([]);
    expect(got.google).toMatchObject({ authorized: false, coverage: 'partial' });
    expect(got.result).toMatchObject({ status: 'warning', spf: { confidence: 'potential' } });
    expect(got.result.summary).toContain("some of Google Workspace's sending addresses");
  });

  it.each<Case>([
    ['unrelated ranges', `v=spf1 -ip4:203.0.113.0/24 -ip4:198.51.100.128/25 -ip6:2001:db8:2::/48 ${G} -all`, {}],
    ['passed before rejected', `v=spf1 ip4:192.0.0.0/8 -ip4:192.0.2.0/24 ${G} -all`, {}],
    ['rejected only after the include', `v=spf1 ${G} ${ALL_GOOGLE} -all`, {}],
    ['passing address terms', `v=spf1 a mx exists:yes.test ${G} -all`, { hosts: { 'yes.test': 'found' } }],
    [
      '"a" and "mx" outside the ranges',
      `v=spf1 -a -mx ${G} -all`,
      {
        mx: { 'send.test': ['mx.send.test'] },
        hosts: { 'send.test': ['203.0.113.5', '2001:db8:2::5'], 'mx.send.test': ['203.0.113.6'] },
      },
    ],
    ['"exists" and "a" that find nothing', `v=spf1 -exists:no.test -a:gone.test ${G} -all`, {}],
    [
      'rejecting include of unrelated ranges',
      `v=spf1 -include:block.test ${G} -all`,
      { txt: { 'block.test': 'v=spf1 ip4:203.0.113.0/24 -all' } },
    ],
    [
      'rejected inside an include, then included directly',
      `v=spf1 include:r.test ${G} -all`,
      { txt: { 'r.test': `v=spf1 ${ALL_GOOGLE} -all` } },
    ],
    [
      'ranges passed inside an include',
      `v=spf1 include:r.test -ip4:0.0.0.0/0 -ip6:::/0 ${G} -all`,
      { txt: { 'r.test': `v=spf1 ${ALL_GOOGLE.replaceAll('-ip', 'ip')} -all` } },
    ],
  ])('%s: stays authorized', async (_, record, zone) => {
    const got = await spf(record, zone);
    expect(got.google).toMatchObject({ authorized: true });
    expect(got.result).toMatchObject({ status: 'ok', spf: { confidence: 'confirmed' } });
  });

  it.each<Case>([
    ['"exists" depending on the sender', `v=spf1 -exists:%{i}.block.test ${G} -all`, {}],
    ['"ptr"', `v=spf1 -ptr ${G} -all`, {}],
    ['"a" depending on the sender', `v=spf1 ~a:%{d}.block.test ${G} -all`, {}],
    ['"a" that timed out', `v=spf1 -a:slow.test ${G} -all`, { hosts: { 'slow.test': 'timeout' } }],
    ['"exists" that timed out', `v=spf1 -exists:slow.test ${G} -all`, { hosts: { 'slow.test': 'timeout' } }],
    ['unnamed addresses', `v=spf1 -a ${G} -all`, { hosts: { 'send.test': 'found' } }],
    ['include that timed out', `v=spf1 -include:slow.test ${G} -all`, { txt: { 'slow.test': 'timeout' } }],
    ['unread provider ranges', `v=spf1 -ip4:192.0.2.0/24 ${G} -all`, { txt: { '_netblocks.google.test': 'timeout' } }],
  ])('%s: inconclusive, neither authorized nor rejected', async (_, record, zone) => {
    const got = await spf(record, zone);
    expect(got.analysis.providers).toEqual([]);
    expect(got.analysis.rejected).toEqual([]);
    expect(got.google).toMatchObject({ authorized: false, coverage: 'unknown' });
    expect(got.result).toMatchObject({ status: 'unknown', spf: { confidence: 'inconclusive' } });
  });

  it('judges each provider by its own ranges', async () => {
    const got = await spf(`v=spf1 -ip4:203.0.113.0/24 -ip6:2001:db8:2::/48 ${G} ${M} -all`, {}, [
      'google',
      'microsoft',
    ]);
    expect(got.result.spf?.providers).toMatchObject([
      { provider: 'google', authorized: true },
      { provider: 'microsoft', authorized: false },
    ]);
    expect(got.analysis.rejected).toEqual(['microsoft']);
    expect(got.result.summary).toContain('rejects Microsoft 365');
  });

  it('asks DNS nothing beyond what the terms already need', async () => {
    const { asked, analysis } = await spf(`v=spf1 -a ${G} -all`, { hosts: { 'send.test': ['192.0.2.9'] } });
    expect(asked).toEqual([
      'a:send.test',
      'aaaa:send.test',
      'txt:_spf.google.com',
      'txt:_netblocks.google.test',
      'txt:_netblocks6.google.test',
    ]);
    expect(analysis.lookups).toBe(4);
  });

  it('bounds the address terms it compares', async () => {
    const many = Array.from({ length: 5_000 }, (_, i) => `-ip4:10.${String(i >> 8)}.${String(i & 255)}.1`).join(' ');
    const got = await spf(`v=spf1 ${many} ${G} -all`);
    // Past the bound a term is not compared, so nothing is claimed either way.
    expect(got.result.status).toBe('unknown');
    expect(got.google).toMatchObject({ authorized: false, coverage: 'unknown' });
  });
});
