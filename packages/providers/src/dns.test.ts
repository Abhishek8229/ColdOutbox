import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureResolver, systemResolver } from './dns.ts';

/** Stands in for the operating system's DNS, so no query leaves the machine. */
const dns = vi.hoisted(() => ({ resolve4: vi.fn(), resolve6: vi.fn(), resolveMx: vi.fn(), resolveTxt: vi.fn() }));
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    resolve4 = dns.resolve4;
    resolve6 = dns.resolve6;
    resolveMx = dns.resolveMx;
    resolveTxt = dns.resolveTxt;
  },
}));

const error = (code: string) => Object.assign(new Error(code), { code });

describe('system DNS answers', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('asks only the record type requested, and keeps empty, missing and failed apart', async () => {
    const r = systemResolver();
    dns.resolve4.mockResolvedValue(['192.0.2.1']);
    dns.resolve6.mockRejectedValue(error('ENODATA'));
    expect(await r.address('h.test', 4)).toEqual({ kind: 'found' });
    expect(dns.resolve6).not.toHaveBeenCalled();
    dns.resolve4.mockClear();
    expect(await r.address('h.test', 6)).toEqual({ kind: 'no_records' });
    expect(dns.resolve4).not.toHaveBeenCalled();
    for (const [code, expected] of [
      ['ENOTFOUND', { kind: 'not_found' }],
      ['ETIMEOUT', { kind: 'failed', code: 'ETIMEOUT' }],
      ['ESERVFAIL', { kind: 'failed', code: 'ESERVFAIL' }],
    ] as const) {
      dns.resolve6.mockRejectedValue(error(code));
      expect(await r.address('h.test', 6), code).toEqual(expected);
    }
  });

  it('still answers for either address type when none is named', async () => {
    dns.resolve4.mockRejectedValue(error('ENODATA'));
    dns.resolve6.mockResolvedValue(['2001:db8::1']);
    expect(await systemResolver().address('six.test')).toEqual({ kind: 'found' });
  });

  it('lists the addresses only when asked, for SPF', async () => {
    dns.resolve4.mockResolvedValue(['192.0.2.1', '192.0.2.2']);
    expect(await systemResolver().address('h.test', 4, true)).toEqual({
      kind: 'found',
      addresses: ['192.0.2.1', '192.0.2.2'],
    });
  });

  it('lists no addresses rather than only some of them', async () => {
    // A cut list would read as "no other address matches" when SPF compares it with a provider's ranges.
    dns.resolve4.mockResolvedValue(Array.from({ length: 101 }, (_, i) => `192.0.2.${String(i)}`));
    expect(await systemResolver().address('many.test', 4, true)).toEqual({ kind: 'found' });
  });

  it('lists up to ten mail servers in priority order and counts them all', async () => {
    dns.resolveMx.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => ({ priority: 12 - i, exchange: `MX${String(12 - i)}.test` })),
    );
    const answer = await systemResolver().mx('many.test');
    expect(answer).toMatchObject({ kind: 'mx', count: 12 });
    expect(answer.kind === 'mx' ? answer.hosts : []).toEqual(
      Array.from({ length: 10 }, (_, i) => `mx${String(i + 1)}.test`),
    );
  });
});

describe('fixture DNS answers for tests', () => {
  it('answers by name alone, without any network', async () => {
    const r = fixtureResolver();
    expect(r.mode).toBe('fixture');
    expect(await r.mx('a-nxdomain.test')).toEqual({ kind: 'not_found' });
    expect(await r.mx('a-nullmx.test')).toEqual({ kind: 'null_mx' });
    expect(await r.mx('a-timeout.test')).toEqual({ kind: 'failed', code: 'ETIMEOUT' });
    expect(await r.mx('a-nomx.test')).toEqual({ kind: 'no_records' });
    expect(await r.address('a-nomx.test')).toEqual({ kind: 'found' });
    expect(await r.address('a-nomail.test')).toEqual({ kind: 'no_records' });
    expect(await r.mx('ok.test')).toEqual({ kind: 'mx', hosts: ['mx1.ok.test'] });
  });
});
