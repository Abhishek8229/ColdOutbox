import { describe, expect, it } from 'vitest';
import { evaluateSpf, type TxtLookup } from './domain-health.ts';
import { analyseSpf, parseSpf, type SpfResolver } from './spf.ts';
import type { MailProvider } from '../mail/sync.ts';

/** A controlled DNS zone. Nothing here sends a query; unlisted names do not exist. */
interface Zone {
  /** TXT records per name; 'timeout' and 'servfail' are lookups that do not finish. */
  txt?: Record<string, string[] | 'timeout' | 'servfail' | 'empty'>;
  /** Names with both an A and an AAAA record. */
  address?: string[];
  /** Names with only an A record, and only an AAAA record. */
  ipv4?: string[];
  ipv6?: string[];
  /** Mail servers per name: their names, or only how many there are. */
  mx?: Record<string, number | string[]>;
  /** Address or MX queries that do not finish, keyed like `asked`. */
  down?: Record<string, 'ETIMEOUT' | 'ESERVFAIL'>;
}

function zoneDns(zone: Zone) {
  const asked: string[] = [];
  const dns: SpfResolver = {
    txt(name) {
      asked.push(`txt:${name}`);
      const r = zone.txt?.[name];
      if (r === undefined) return Promise.resolve({ kind: 'not_found' });
      if (r === 'timeout') return Promise.resolve({ kind: 'failed', code: 'ETIMEOUT' });
      if (r === 'servfail') return Promise.resolve({ kind: 'failed', code: 'ESERVFAIL' });
      return Promise.resolve(r === 'empty' ? { kind: 'none' } : { kind: 'found', records: r });
    },
    address(name, family) {
      const key = `${family === 4 ? 'a' : 'aaaa'}:${name}`;
      asked.push(key);
      const down = zone.down?.[key];
      if (down) return Promise.resolve({ kind: 'failed', code: down });
      const has = (names?: string[]) => names?.includes(name) === true;
      if (has(zone.address) || has(family === 4 ? zone.ipv4 : zone.ipv6)) return Promise.resolve({ kind: 'found' });
      return Promise.resolve({ kind: has(zone.ipv4) || has(zone.ipv6) ? 'no_records' : 'not_found' });
    },
    mx(name) {
      const key = `mx:${name}`;
      asked.push(key);
      const down = zone.down?.[key];
      if (down) return Promise.resolve({ kind: 'failed', code: down });
      const n = zone.mx?.[name];
      if (n === undefined) return Promise.resolve({ kind: 'not_found' });
      const hosts = typeof n === 'number' ? [`mx1.${name}`] : n;
      return Promise.resolve({ kind: 'mx', hosts, count: typeof n === 'number' ? n : n.length });
    },
  };
  return { dns, asked };
}

const GOOGLE = { '_spf.google.com': ['v=spf1 ip4:192.0.2.0/24 ~all'] };
const MICROSOFT = { 'spf.protection.outlook.com': ['v=spf1 ip4:198.51.100.0/24 -all'] };

async function check(record: string | string[], zone: Zone = {}, providers: MailProvider[] = ['google']) {
  const root: TxtLookup = { kind: 'found', records: Array.isArray(record) ? record : [record] };
  const { dns, asked } = zoneDns({ ...zone, txt: { ...GOOGLE, ...MICROSOFT, ...zone.txt } });
  const analysis = await analyseSpf('send.test', root, dns, providers);
  const result = evaluateSpf(root, providers, analysis);
  return { result, analysis, asked };
}

/** `n` includes that each cost exactly one lookup, and their records. */
function services(n: number) {
  const names = Array.from({ length: n }, (_, i) => `s${String(i + 1)}.test`);
  return {
    terms: names.map((s) => `include:${s}`).join(' '),
    txt: Object.fromEntries(names.map((s) => [s, ['v=spf1 ip4:203.0.113.1 -all']])),
  };
}

describe('SPF lookups (RFC 7208)', () => {
  it('confirms a simple record and both providers, with the lookups used', async () => {
    const one = await check('v=spf1 include:_spf.google.com ~all');
    expect(one.result).toMatchObject({ status: 'ok', recommendation: null });
    expect(one.result.spf).toMatchObject({ confidence: 'confirmed', lookups: 1, complete: true, voidLookups: 0 });
    expect(one.result.summary).toContain('1 of the 10 DNS lookups');

    const both = await check('v=spf1 include:_spf.google.com include:spf.protection.outlook.com -all', {}, [
      'google',
      'microsoft',
    ]);
    expect(both.result.status).toBe('ok');
    expect(both.result.spf?.providers).toEqual([
      { provider: 'google', authorized: true, min: 1, max: 1 },
      { provider: 'microsoft', authorized: true, min: 2, max: 2 },
    ]);
  });

  it('counts nested includes and finds a provider authorized through another record', async () => {
    const { result, analysis } = await check('v=spf1 a include:mail.example.test mx -all', {
      txt: {
        'mail.example.test': ['v=spf1 include:deep.example.test ~all'],
        'deep.example.test': ['v=spf1 include:_spf.google.com a:host.example.test -all'],
      },
      address: ['send.test', 'host.example.test'],
      mx: { 'send.test': 1 },
    });
    // a, include, include, include, a:host, mx
    expect(analysis.lookups).toBe(6);
    expect(analysis.providers).toMatchObject([{ provider: 'google', min: 4, max: 4 }]);
    expect(analysis.includes.map((i) => [i.domain, i.depth, i.lookups])).toEqual([
      ['mail.example.test', 1, 4],
      ['deep.example.test', 2, 3],
      ['_spf.google.com', 3, 1],
    ]);
    expect(result.status).toBe('ok');
  });

  it('accepts exactly 10 lookups', async () => {
    const s = services(9);
    const { result, analysis } = await check(`v=spf1 include:_spf.google.com ${s.terms} ~all`, { txt: s.txt });
    expect(analysis.lookups).toBe(10);
    expect(result.status).toBe('ok');
    expect(result.summary).toContain('10 of the 10');
  });

  it('confirms an error when the provider include is only reached after the limit', async () => {
    const s = services(10);
    const { result, analysis } = await check(`v=spf1 ${s.terms} include:_spf.google.com ~all`, { txt: s.txt });
    expect(analysis.lookups).toBe(11);
    expect(result.status).toBe('incorrect');
    expect(result.spf).toMatchObject({ confidence: 'confirmed', providers: [{ min: 11, authorized: true }] });
    expect(result.summary).toContain('Google Workspace mail gets an SPF error');
    expect(result.recommendation).toContain('Move the Google Workspace include');
  });

  it('calls it potential, not broken, when only senders after the provider exceed the limit', async () => {
    const s = services(10);
    const { result } = await check(`v=spf1 include:_spf.google.com ${s.terms} ~all`, { txt: s.txt });
    expect(result.status).toBe('warning');
    expect(result.spf).toMatchObject({ confidence: 'potential', lookups: 11 });
    expect(result.summary).toContain('matched within the limit');
  });

  it('counts the lookups inside included records, which the record alone does not show', async () => {
    const nested = services(9);
    const { result } = await check('v=spf1 include:bundle.test include:_spf.google.com ~all', {
      txt: { ...nested.txt, 'bundle.test': [`v=spf1 ${nested.terms} -all`] },
    });
    // Two terms in the record, eleven for a receiver.
    expect(result.spf?.lookups).toBe(11);
    expect(result.status).toBe('incorrect');
  });

  it('reports a circular include and never counts forever', async () => {
    const before = await check('v=spf1 include:a.test include:_spf.google.com ~all', {
      txt: { 'a.test': ['v=spf1 include:b.test -all'], 'b.test': ['v=spf1 include:a.test -all'] },
    });
    expect(before.analysis.circular).toBe(true);
    expect(before.result.status).toBe('incorrect');
    expect(before.result.summary).toContain('leads back');

    const after = await check('v=spf1 include:_spf.google.com include:self.test ~all', {
      txt: { 'self.test': ['v=spf1 include:self.test -all'] },
    });
    expect(after.result.status).toBe('warning');
    expect(after.result.spf?.circular).toBe(true);
    expect(after.asked.filter((q) => q === 'txt:self.test')).toHaveLength(1);
  });

  it('follows redirect, and ignores it when the record has "all"', async () => {
    const followed = await check('v=spf1 redirect=_spf.example.test', {
      txt: { '_spf.example.test': ['v=spf1 include:_spf.google.com ~all'] },
    });
    expect(followed.result.status).toBe('ok');
    expect(followed.analysis.lookups).toBe(2);
    expect(followed.analysis.includes[0]).toMatchObject({ via: 'redirect', lookups: 2 });

    const elsewhere = await check('v=spf1 redirect=_spf.example.test', {
      txt: { '_spf.example.test': ['v=spf1 -all'] },
    });
    expect(elsewhere.result.status).toBe('incorrect');

    const ignored = await check('v=spf1 include:_spf.google.com -all redirect=gone.test');
    expect(ignored.result.status).toBe('ok');
    expect(ignored.analysis.lookups).toBe(1);
    expect(ignored.asked).not.toContain('txt:gone.test');

    const missing = await check('v=spf1 redirect=gone.test');
    expect(missing.result.status).not.toBe('ok');
    expect(missing.analysis.issues[0]?.code).toBe('missing_record');
  });

  it('stops at "all": later terms are neither counted nor looked up', async () => {
    const s = services(12);
    const early = await check(`v=spf1 include:_spf.google.com -all ${s.terms}`, { txt: s.txt });
    expect(early.result.status).toBe('ok');
    expect(early.analysis.lookups).toBe(1);
    expect(early.asked).toEqual(['txt:_spf.google.com']);

    // An include after "-all" can never match.
    const unreachable = await check('v=spf1 -all include:_spf.google.com');
    expect(unreachable.result.status).toBe('incorrect');
    expect(unreachable.analysis.lookups).toBe(0);

    // An address listed before the include costs no lookup.
    const direct = await check('v=spf1 ip4:203.0.113.9 ip6:2001:db8::1 include:_spf.google.com ~all');
    expect(direct.result.spf?.lookups).toBe(1);
  });

  it('reports missing and malformed records', async () => {
    const { dns } = zoneDns({});
    const none: TxtLookup = { kind: 'found', records: ['google-site-verification=x'] };
    const absent = evaluateSpf(none, ['google'], await analyseSpf('send.test', none, dns, ['google']));
    expect(absent.status).toBe('missing');

    for (const bad of [
      'v=spf1 include: ~all',
      'v=spf1 ipv4:192.0.2.1 -all',
      'v=spf1 ip4:999.0.0.1 -all',
      'v=spf1 include:_spf.google.com -all redirect=a.test redirect=b.test',
      'v=spf1 include:localhost include:_spf.google.com ~all',
    ]) {
      const { result, asked } = await check(bad);
      expect(result.status, bad).toBe('incorrect');
      expect(result.summary, bad).toContain('not valid SPF');
      // Nothing was evaluated, so no lookup usage is claimed.
      expect(result.spf, bad).toBeUndefined();
      // A record with a syntax error is rejected whole: nothing in it is looked up.
      expect(asked, bad).toEqual([]);
    }

    const gone = await check('v=spf1 include:gone.test include:_spf.google.com ~all');
    expect(gone.result.status).toBe('incorrect');
    expect(gone.result.summary).toContain('publishes no SPF record');

    const nestedBad = await check('v=spf1 include:_spf.google.com include:typo.test ~all', {
      txt: { 'typo.test': ['v=spf1 ip4=1.2.3.4 ipp:1 -all'] },
    });
    expect(nestedBad.result.status).toBe('warning');
    expect(nestedBad.result.spf?.confidence).toBe('potential');
  });

  it("confirms the error when the provider's own record is unusable", async () => {
    for (const broken of [['verification=x'], ['v=spf1 -all', 'v=spf1 ~all'], ['v=spf1 nonsense:x -all']]) {
      const { result } = await check('v=spf1 include:_spf.google.com ~all', { txt: { '_spf.google.com': broken } });
      expect(result, broken[0]).toMatchObject({ status: 'incorrect', spf: { confidence: 'confirmed' } });
    }
  });

  it('is inconclusive, never healthy, when a lookup times out or fails', async () => {
    for (const failure of ['timeout', 'servfail'] as const) {
      const after = await check('v=spf1 include:_spf.google.com include:slow.test ~all', {
        txt: { 'slow.test': failure },
      });
      expect(after.result.status).toBe('unknown');
      expect(after.result.spf).toMatchObject({ confidence: 'inconclusive', complete: false });
      expect(after.result.summary).toContain('did not finish');

      const hidden = await check('v=spf1 include:slow.test ~all', { txt: { 'slow.test': failure } });
      expect(hidden.result.status).toBe('unknown');
      expect(hidden.result.summary).toContain('cannot say whether Google Workspace mail is authorized');
    }
    const root: TxtLookup = { kind: 'failed', code: 'ETIMEOUT' };
    const { dns } = zoneDns({});
    expect(evaluateSpf(root, ['google'], await analyseSpf('send.test', root, dns, ['google'])).status).toBe('unknown');
  });

  it('confirms more than 10 lookups even when part of the record could not be read', async () => {
    const s = services(10);
    const { result } = await check(`v=spf1 ${s.terms} include:slow.test include:_spf.google.com ~all`, {
      txt: { ...s.txt, 'slow.test': 'timeout' },
    });
    expect(result.status).toBe('incorrect');
  });

  it('reports more than one SPF record, at the domain or in an include', async () => {
    const top = await check(['v=spf1 include:_spf.google.com ~all', 'v=spf1 -all']);
    expect(top.result.status).toBe('incorrect');
    expect(top.result.summary).toContain('More than one SPF record');
    expect(top.asked).toEqual([]);

    const inner = await check('v=spf1 include:two.test include:_spf.google.com ~all', {
      txt: { 'two.test': ['v=spf1 -all', 'v=spf1 ~all'] },
    });
    expect(inner.result.status).toBe('incorrect');
  });

  it('counts a repeated include every time, although its answer is read once', async () => {
    const terms = Array.from({ length: 11 }, () => 'include:_spf.google.com').join(' ');
    const { analysis, asked, result } = await check(`v=spf1 ${terms} ~all`);
    expect(analysis.lookups).toBe(11);
    expect(asked).toEqual(['txt:_spf.google.com']);
    // The first include already matches Google's mail; other senders exceed the limit.
    expect(result.status).toBe('warning');
  });

  it('applies the void lookup and mail server limits', async () => {
    const voids = await check('v=spf1 a:no1.test a:no2.test a:no3.test include:_spf.google.com ~all');
    expect(voids.analysis.voidLookups).toBe(3);
    expect(voids.result.status).toBe('incorrect');
    expect(voids.result.summary).toContain('find nothing');
    expect((await check('v=spf1 include:_spf.google.com a:no1.test a:no2.test ~all')).result.status).toBe('ok');

    const many = await check('v=spf1 mx include:_spf.google.com ~all', { mx: { 'send.test': 11 } });
    expect(many.result.status).toBe('incorrect');
    expect(many.result.summary).toContain('11 mail servers');
    expect((await check('v=spf1 mx include:_spf.google.com ~all', { mx: { 'send.test': 10 } })).result.status).toBe(
      'ok',
    );
  });

  it('says what depends on the sender instead of guessing', async () => {
    const macro = await check('v=spf1 include:_spf.google.com include:%{ir}.rbl.example.test ~all');
    expect(macro.result.status).toBe('unknown');
    expect(macro.result.summary).toContain('depends on who is sending');

    // A macro in "exists" costs a lookup but hides no further record.
    const exists = await check('v=spf1 include:_spf.google.com exists:%{i}.allow.example.test ~all');
    expect(exists.result).toMatchObject({ status: 'ok', spf: { lookups: 2 } });

    const ptr = await check('v=spf1 include:_spf.google.com ptr -all');
    expect(ptr.result.status).toBe('ok');
    expect(ptr.result.recommendation).toContain('"ptr"');
  });

  it('refuses a "+all" hidden in an included record', async () => {
    const { result } = await check('v=spf1 include:_spf.google.com include:open.test -all', {
      txt: { 'open.test': ['v=spf1 +all'] },
    });
    expect(result.status).toBe('incorrect');
    expect(result.summary).toContain('any server in the world');
  });

  it('bounds the queries and the time one domain can cause', async () => {
    const txt: Record<string, string[]> = {};
    // A tree of 1,000 distinct records.
    for (let i = 0; i < 1_000; i += 1)
      txt[`n${String(i)}.test`] = [
        `v=spf1 ${[1, 2, 3, 4, 5].map((k) => `a:h${String(i * 5 + k)}.test include:n${String(i * 5 + k)}.test`).join(' ')} -all`,
      ];
    const wide = await check('v=spf1 include:n0.test include:_spf.google.com ~all', { txt });
    expect(wide.asked.length).toBeLessThanOrEqual(40);
    expect(wide.analysis.lookups).toBeLessThanOrEqual(30);
    expect(wide.analysis.complete).toBe(false);
    expect(wide.result.status).not.toBe('ok');

    let clock = 0;
    const root: TxtLookup = { kind: 'found', records: ['v=spf1 include:x.test include:y.test ~all'] };
    const { dns, asked } = zoneDns({ txt: { 'x.test': ['v=spf1 -all'], 'y.test': ['v=spf1 -all'] } });
    const slow = await analyseSpf('send.test', root, dns, ['google'], { now: () => (clock += 15_000) });
    expect(asked).toEqual(['txt:x.test']);
    expect(slow.issues.map((i) => i.code)).toContain('budget');
  });

  it('keeps DNS text out of messages except as bounded printable characters', async () => {
    const { result } = await check(`v=spf1 bad\u0007term${'x'.repeat(500)} -all`);
    expect(result.summary).not.toContain('\u0007');
    expect(result.summary.length).toBeLessThan(400);
  });

  it('parses the forms real records use', () => {
    const record = parseSpf(
      'v=spf1 +a a/24 a:Mail.Example.test./24//64 mx//64 ip4:192.0.2.0/24 ip6:2001:db8:0:0:0:0:192.0.2.1 ?ptr:example.test exists:%{i}.x.test unknown=anything exp=why.example.test ~all',
    );
    expect(record.invalid).toBeNull();
    expect(record.directives.map((d) => d.mechanism)).toEqual([
      'a',
      'a',
      'a',
      'mx',
      'ip4',
      'ip6',
      'ptr',
      'exists',
      'all',
    ]);
    expect(record.directives[2]?.target).toBe('mail.example.test');
  });
});

/** `n` mail server names. */
const servers = (n: number, at = 'mail.test') => Array.from({ length: n }, (_, i) => `mx${String(i + 1)}.${at}`);
const MX_RECORD = 'v=spf1 mx include:_spf.google.com ~all';

describe('SPF mail server addresses (RFC 7208 4.6.4 and 5.4)', () => {
  it('reads A and AAAA for every mail server an "mx" term names', async () => {
    const hosts = servers(2);
    const { result, analysis, asked } = await check(MX_RECORD, { mx: { 'send.test': hosts }, address: hosts });
    expect(result.status).toBe('ok');
    expect(result.spf).toMatchObject({ complete: true, voidLookups: 0, voidByFamily: { ipv4: 0, ipv6: 0 } });
    // Only the term itself counts towards the ten.
    expect(analysis.lookups).toBe(2);
    expect(asked.sort()).toEqual(
      ['mx:send.test', ...hosts.flatMap((h) => [`a:${h}`, `aaaa:${h}`]), 'txt:_spf.google.com'].sort(),
    );
  });

  it('counts a mail server without any address, asking a missing name once', async () => {
    const hosts = servers(2);
    const { result, analysis, asked } = await check(MX_RECORD, {
      mx: { 'send.test': hosts },
      address: [hosts[0] ?? ''],
    });
    expect(analysis.voidByFamily).toEqual({ ipv4: 1, ipv6: 1 });
    expect(result.status).toBe('ok');
    expect(asked).toContain('a:mx2.mail.test');
    expect(asked).not.toContain('aaaa:mx2.mail.test');
  });

  it('accepts two empty answers and calls a third one inside "mx" a potential problem', async () => {
    const two = servers(3);
    const at = await check(MX_RECORD, { mx: { 'send.test': two }, address: [two[0] ?? ''] });
    expect(at.result).toMatchObject({ status: 'ok', spf: { voidLookups: 2 } });

    const four = servers(4);
    const over = await check(MX_RECORD, { mx: { 'send.test': four }, address: [four[0] ?? ''] });
    // One term, three empty answers: receivers differ, so it is not reported as certain.
    expect(over.result).toMatchObject({ status: 'warning', spf: { confidence: 'potential', voidLookups: 3 } });
    expect(over.result.summary).toContain('Some receivers can report an SPF error');
    expect(over.result.summary).toContain('mx4.mail.test');
    expect(over.result.summary).not.toContain('when the sending server uses');
  });

  it('confirms the error when more than two terms find nothing at all', async () => {
    const { result, analysis } = await check('v=spf1 mx mx:b.test a:none.test include:_spf.google.com ~all', {
      mx: { 'send.test': ['gone.send.test'], 'b.test': ['gone.b.test'] },
    });
    expect(analysis.voidByFamily).toEqual({ ipv4: 3, ipv6: 3 });
    expect(analysis.issues.map((i) => i.code)).toEqual(['void_limit']);
    expect(result).toMatchObject({ status: 'incorrect', spf: { confidence: 'confirmed' } });
  });

  it('counts IPv4 and IPv6 separately', async () => {
    const hosts = servers(3);
    const zone = { mx: { 'send.test': hosts } };
    for (const [family, other, sender] of [
      ['ipv4', 'ipv6', 'IPv6'],
      ['ipv6', 'ipv4', 'IPv4'],
    ] as const) {
      const { result, analysis } = await check(MX_RECORD, { ...zone, [family]: hosts });
      expect(analysis.voidByFamily, sender).toEqual({ [family]: 0, [other]: 3 });
      expect(result, sender).toMatchObject({ status: 'warning', spf: { confidence: 'potential', voidLookups: 3 } });
      expect(result.summary).toContain(`when the sending server uses ${sender}`);
    }
    // Two empty answers per IP version stay within the limit.
    const mixed = await check(MX_RECORD, {
      mx: { 'send.test': servers(4) },
      ipv4: ['mx1.mail.test', 'mx2.mail.test'],
      ipv6: ['mx3.mail.test', 'mx4.mail.test'],
    });
    expect(mixed.analysis.voidByFamily).toEqual({ ipv4: 2, ipv6: 2 });
    expect(mixed.result.status).toBe('ok');
  });

  it('applies the same IP version rule to "a", and asks only A records for "exists"', async () => {
    const names = ['h1.test', 'h2.test', 'h3.test'];
    const a = await check(`v=spf1 ${names.map((n) => `a:${n}`).join(' ')} include:_spf.google.com ~all`, {
      ipv4: names,
    });
    expect(a.analysis.voidByFamily).toEqual({ ipv4: 0, ipv6: 3 });
    expect(a.result).toMatchObject({ status: 'warning', spf: { confidence: 'potential' } });

    const exists = await check('v=spf1 include:_spf.google.com exists:six.test ~all', { ipv6: ['six.test'] });
    expect(exists.analysis.voidByFamily).toEqual({ ipv4: 1, ipv6: 1 });
    expect(exists.asked).toContain('a:six.test');
    expect(exists.asked).not.toContain('aaaa:six.test');
  });

  it('refuses more than ten mail servers without reading their addresses', async () => {
    const eleven = await check(MX_RECORD, { mx: { 'send.test': servers(11) } });
    expect(eleven.result.status).toBe('incorrect');
    expect(eleven.asked.filter((q) => q.startsWith('a'))).toEqual([]);

    const ten = servers(10);
    const limit = await check(MX_RECORD, { mx: { 'send.test': ten }, address: ten });
    expect(limit.result.status).toBe('ok');
    expect(limit.asked.filter((q) => q.startsWith('a'))).toHaveLength(20);
  });

  it('reads a repeated name once but counts it for every term', async () => {
    const { analysis, asked } = await check('v=spf1 mx mx:b.test include:_spf.google.com ~all', {
      mx: { 'send.test': ['gone.test', 'GONE.test.'], 'b.test': ['gone.test'] },
    });
    expect(analysis.voidByFamily).toEqual({ ipv4: 2, ipv6: 2 });
    expect(asked.filter((q) => q.startsWith('a'))).toEqual(['a:gone.test']);
  });

  it('reads no addresses for terms past the lookup limit', async () => {
    const s = services(10);
    const { asked, analysis } = await check(`v=spf1 ${s.terms} a:late.test mx include:_spf.google.com ~all`, {
      txt: s.txt,
      mx: { 'send.test': servers(2) },
    });
    expect(analysis.lookups).toBe(13);
    expect(asked.filter((q) => q.startsWith('a'))).toEqual([]);
    expect(analysis.voidLookups).toBe(0);
  });

  it('is inconclusive, never healthy or broken, when a mail server lookup does not finish', async () => {
    const hosts = servers(2);
    const zone = { mx: { 'send.test': hosts }, address: hosts };
    for (const [query, code] of [
      ['mx:send.test', 'ETIMEOUT'],
      ['a:mx1.mail.test', 'ETIMEOUT'],
      ['aaaa:mx2.mail.test', 'ESERVFAIL'],
    ] as const) {
      const { result, asked } = await check(MX_RECORD, { ...zone, down: { [query]: code } });
      expect(result, query).toMatchObject({
        status: 'unknown',
        spf: { confidence: 'inconclusive', complete: false, voidLookups: 0 },
      });
      expect(result.summary).toContain('did not finish');
      // A name whose A lookup failed is not asked again.
      if (query === 'a:mx1.mail.test') expect(asked).not.toContain('aaaa:mx1.mail.test');
    }
  });

  it('keeps a confirmed error when another address lookup fails', async () => {
    const { result } = await check('v=spf1 a:no1.test a:no2.test a:no3.test a:slow.test include:_spf.google.com ~all', {
      down: { 'a:slow.test': 'ETIMEOUT' },
    });
    expect(result.status).toBe('incorrect');
  });

  it('follows "mx" terms inside included and redirected records', async () => {
    const zone: Zone = {
      txt: {
        'inner.test': ['v=spf1 include:deeper.test -all'],
        'deeper.test': ['v=spf1 mx -all'],
      },
      mx: { 'deeper.test': servers(3) },
    };
    const before = await check('v=spf1 include:inner.test include:_spf.google.com ~all', zone);
    expect(before.asked).toContain('a:mx1.mail.test');
    expect(before.result).toMatchObject({ status: 'warning', spf: { confidence: 'potential', voidLookups: 3 } });

    const redirected = await check('v=spf1 redirect=r.test', {
      txt: { 'r.test': ['v=spf1 mx include:_spf.google.com ~all'] },
      mx: { 'r.test': ['m.test'] },
      address: ['m.test'],
    });
    expect(redirected.result.status).toBe('ok');
    expect(redirected.asked).toEqual(['txt:r.test', 'mx:r.test', 'a:m.test', 'aaaa:m.test', 'txt:_spf.google.com']);

    // Empty terms spread over nested records add up.
    const nested = await check('v=spf1 a:n1.test include:two.test include:_spf.google.com ~all', {
      txt: { 'two.test': ['v=spf1 a:n2.test a:n3.test -all'] },
    });
    expect(nested.result.status).toBe('incorrect');
  });

  it('never asks more than 40 queries, and says when that left the check incomplete', async () => {
    const one = servers(10, 'one.test');
    const two = servers(10, 'two.test');
    const { result, asked } = await check('v=spf1 mx mx:b.test include:_spf.google.com ~all', {
      mx: { 'send.test': one, 'b.test': two },
      address: [...one, ...two],
    });
    expect(asked).toHaveLength(40);
    expect(result.status).toBe('unknown');
  });

  it('starts no further address queries after the time limit', async () => {
    let clock = 0;
    const { dns, asked } = zoneDns({ mx: { 'send.test': servers(10) }, address: servers(10) });
    const root: TxtLookup = { kind: 'found', records: ['v=spf1 mx -all'] };
    const slow = await analyseSpf('send.test', root, dns, [], { now: () => (clock += 6_000) });
    // The start, the MX query and two address queries fit in 20 seconds.
    expect(asked).toEqual(['mx:send.test', 'a:mx1.mail.test', 'a:mx2.mail.test']);
    expect(slow.complete).toBe(false);
  });
});
