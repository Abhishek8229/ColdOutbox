import { describe, expect, it } from 'vitest';
import { fixtureResolver } from './dns.ts';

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
