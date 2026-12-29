import { describe, expect, it } from 'vitest';
import { evaluateDkim, evaluateSpf, type DomainDnsEvidence, type TxtLookup } from './domain-health.ts';
import { analyseSpf, type SpfResolver } from './spf.ts';

const timeout: TxtLookup = { kind: 'failed', code: 'ETIMEOUT' };
const servfail: TxtLookup = { kind: 'failed', code: 'ESERVFAIL' };
const absent: TxtLookup = { kind: 'not_found' };
const empty: TxtLookup = { kind: 'none' };
const key: TxtLookup = { kind: 'found', records: ['v=DKIM1; k=rsa; p=MIIB'] };
const revoked: TxtLookup = { kind: 'found', records: ['v=DKIM1; p='] };
const selectors = (...lookups: TxtLookup[]): DomainDnsEvidence['dkim'] =>
  lookups.map((lookup, i) => ({ selector: `selector${String(i + 1)}`, lookup }));

describe('DKIM with a selector that could not be checked', () => {
  it.each([
    ['timeout, not found', selectors(timeout, absent)],
    ['not found, SERVFAIL', selectors(absent, servfail)],
    ['timeout, empty', selectors(timeout, empty)],
    ['all failed', selectors(timeout, servfail)],
  ])('is unknown, not missing (%s)', (_, entries) => {
    expect(evaluateDkim(entries).status).toBe('unknown');
  });

  it('still reports a confirmed key, a revoked key, and a fully checked absence', () => {
    expect(evaluateDkim(selectors(timeout, key)).status).toBe('ok');
    // Inconclusive while a selector is unread; the unusable key is still recorded and still blocks real sending.
    expect(evaluateDkim(selectors(timeout, revoked))).toMatchObject({ status: 'unknown', unusableKey: true });
    expect(evaluateDkim(selectors(absent, revoked)).status).toBe('incorrect');
    expect(evaluateDkim(selectors(absent, empty)).status).toBe('missing');
  });
});

const G = 'include:_spf.google.com';

async function spf(record: string, zone: Record<string, string> = {}) {
  const txt: Record<string, string> = { '_spf.google.com': 'v=spf1 ip4:192.0.2.0/24 ~all', ...zone };
  const dns: SpfResolver = {
    txt: (name) =>
      Promise.resolve(txt[name] === 'timeout' ? timeout : txt[name] ? { kind: 'found', records: [txt[name]] } : absent),
    mx: () => Promise.resolve({ kind: 'not_found' }),
    address: () => Promise.resolve({ kind: 'not_found' }),
  };
  const root: TxtLookup = { kind: 'found', records: [record] };
  const analysis = await analyseSpf('send.test', root, dns, ['google']);
  const result = evaluateSpf(root, ['google'], analysis);
  return {
    status: result.status,
    confidence: result.spf?.confidence,
    authorized: result.spf?.providers[0]?.authorized,
    summary: result.summary,
    analysis,
  };
}

describe('SPF: the first term that matches the provider decides', () => {
  it.each<[string, string, Record<string, string>]>([
    ['fail first', `v=spf1 -${G} ${G} -all`, {}],
    ['softfail first', `v=spf1 ~${G} ${G} -all`, {}],
    ['neutral first', `v=spf1 ?${G} +${G} -all`, {}],
    ['rejecting nested include', `v=spf1 -include:relay.test ${G} -all`, { 'relay.test': `v=spf1 ${G} -all` }],
    [
      'rejecting include twice deep',
      `v=spf1 ~include:a.test ${G} -all`,
      { 'a.test': 'v=spf1 include:b.test -all', 'b.test': `v=spf1 ${G} -all` },
    ],
    ['rejected, then redirected to', `v=spf1 -${G} redirect=relay.test`, { 'relay.test': `v=spf1 ${G} -all` }],
    ['conflict inside a redirect', 'v=spf1 redirect=relay.test', { 'relay.test': `v=spf1 -${G} ${G} -all` }],
    [
      'nested record accepts what it rejects outright',
      `v=spf1 -include:open.test ${G} -all`,
      { 'open.test': 'v=spf1 +all' },
    ],
  ])('%s is not authorized', async (name, record, zone) => {
    const got = await spf(record, zone);
    expect(got.authorized).toBe(false);
    expect(got.status).toBe('incorrect');
    expect(got.confidence).toBe('confirmed');
    if (!name.startsWith('nested record accepts')) expect(got.summary).toContain('rejects Google Workspace');
  });

  // Inside an included record, fail and softfail only mean "the include does not match" (RFC 7208 5.2).
  it.each<[string, string, Record<string, string>]>([
    ['conflict inside an include', 'v=spf1 include:relay.test -all', { 'relay.test': `v=spf1 -${G} ${G} -all` }],
    ['neutral inside an include', 'v=spf1 include:relay.test -all', { 'relay.test': `v=spf1 ?${G} -all` }],
    [
      'rejecting include of a record that fails it',
      `v=spf1 -include:relay.test -all`,
      { 'relay.test': `v=spf1 -${G} -all` },
    ],
    ['include after "all"', `v=spf1 -all ${G}`, {}],
  ])('%s does not authorize', async (_, record, zone) => {
    expect(await spf(record, zone)).toMatchObject({ authorized: false, status: 'incorrect' });
  });

  it.each<[string, string, Record<string, string>]>([
    ['plain include', `v=spf1 ${G} -all`, {}],
    ['authorized first, rejected later', `v=spf1 ${G} -${G} -all`, {}],
    ['nested include', 'v=spf1 include:relay.test -all', { 'relay.test': `v=spf1 ${G} -all` }],
    ['redirect', 'v=spf1 redirect=relay.test', { 'relay.test': `v=spf1 ${G} -all` }],
    [
      'failed inside an include, then included directly',
      `v=spf1 include:relay.test ${G} -all`,
      { 'relay.test': `v=spf1 -${G} ${G} -all` },
    ],
    [
      'rejecting include whose record does not match',
      `v=spf1 -include:other.test ${G} -all`,
      { 'other.test': 'v=spf1 ip4:198.51.100.1 -all' },
    ],
    [
      'rejecting include of a record that only fails it',
      `v=spf1 -include:relay.test ${G} -all`,
      { 'relay.test': `v=spf1 -${G} -all` },
    ],
  ])('%s stays authorized', async (_, record, zone) => {
    expect(await spf(record, zone)).toMatchObject({ authorized: true, status: 'ok' });
  });

  it('stays inconclusive when an earlier record that could let the mail pass was not read', async () => {
    const got = await spf(`v=spf1 include:slow.test -${G} -all`, { 'slow.test': 'timeout' });
    expect(got).toMatchObject({ status: 'unknown', confidence: 'inconclusive' });
    expect(got.analysis.rejected).toEqual([]);
  });

  it('counts the same lookups and measures the term that authorizes', async () => {
    const got = await spf(`v=spf1 include:relay.test ${G} -all`, { 'relay.test': `v=spf1 ?${G} -all` });
    expect(got.analysis.lookups).toBe(3);
    expect(got.analysis.providers).toMatchObject([{ provider: 'google', min: 3, max: 3 }]);
  });
});
