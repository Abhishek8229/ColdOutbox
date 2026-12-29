import { describe, expect, it } from 'vitest';
import { evaluateDkim, type CheckResult, type CheckStatus, type TxtLookup } from './domain-health.ts';
import { sendingDomainInput, sendingDomainNotes } from './readiness.ts';

const found = (record: string): TxtLookup => ({ kind: 'found', records: [record] });
const valid = found('v=DKIM1; k=rsa; p=MIIB');
const revoked = found('v=DKIM1; p=');
const keyless = found('v=DKIM1; k=rsa');
const malformed = found('v=DKIM1; k=rsa; p=!!!');
const absent: TxtLookup = { kind: 'not_found' };
const empty: TxtLookup = { kind: 'none' };
const timeout: TxtLookup = { kind: 'failed', code: 'ETIMEOUT' };
const servfail: TxtLookup = { kind: 'failed', code: 'ESERVFAIL' };

const dkim = (...lookups: TxtLookup[]) =>
  evaluateDkim(lookups.map((lookup, i) => ({ selector: `s${String(i + 1)}`, lookup })));

describe('DKIM diagnostic for mixed selector answers', () => {
  it.each<[string, TxtLookup[]]>([
    ['revoked, timeout', [revoked, timeout]],
    ['timeout, revoked', [timeout, revoked]],
    ['keyless, SERVFAIL', [keyless, servfail]],
    ['malformed, timeout', [malformed, timeout]],
    ['revoked, keyless, absent, timeout', [revoked, keyless, absent, timeout]],
  ])('%s is inconclusive and keeps what was confirmed', (_, lookups) => {
    const got = dkim(...lookups);
    expect(got.status).toBe('unknown');
    expect(got.unusableKey).toBe(true);
    expect(got.summary).toMatch(/could not be checked \((ETIMEOUT|ESERVFAIL)\)/);
    expect(got.records.length).toBeGreaterThan(0);
  });

  it.each<[string, TxtLookup[]]>([
    ['revoked', [revoked]],
    ['keyless', [keyless, absent]],
    ['malformed', [malformed, empty]],
    ['revoked, keyless', [revoked, keyless]],
  ])('%s with every selector read is incorrect', (_, lookups) => {
    expect(dkim(...lookups).status).toBe('incorrect');
  });

  it.each<[string, TxtLookup[]]>([
    ['with a revoked selector', [revoked, valid]],
    ['with keyless and a timeout', [keyless, timeout, valid]],
    ['with a malformed one and absence', [malformed, valid, absent]],
  ])('a working key is enough %s', (_, lookups) => {
    const got = dkim(...lookups);
    expect(got.status).toBe('ok');
    expect(got.unusableKey).toBeUndefined();
  });

  it.each<[string, TxtLookup[]]>([
    ['absent, timeout', [absent, timeout]],
    ['all failed', [timeout, servfail]],
  ])('%s is unknown with nothing confirmed broken', (_, lookups) => {
    const got = dkim(...lookups);
    expect(got.status).toBe('unknown');
    expect(got.unusableKey).toBeUndefined();
  });
});

describe('real sending with these DKIM answers', () => {
  const result = (check: 'spf' | 'dmarc', status: CheckStatus): CheckResult => ({
    check,
    status,
    summary: '',
    recommendation: null,
    records: [],
  });
  const verdict = (spf: CheckStatus, ...lookups: TxtLookup[]) =>
    sendingDomainNotes(
      [
        sendingDomainInput({
          domain: 'send.test',
          healthCheckedAt: new Date(),
          health: [result('spf', spf), dkim(...lookups), result('dmarc', 'ok')],
        }),
      ],
      new Date(),
    );

  it.each<[CheckStatus, string, TxtLookup[], boolean]>([
    ['missing', 'revoked, timeout', [revoked, timeout], true],
    ['incorrect', 'keyless, timeout', [keyless, timeout], true],
    ['missing', 'malformed, timeout', [malformed, timeout], true],
    ['missing', 'revoked', [revoked], true],
    ['missing', 'absent', [absent], true],
    ['missing', 'valid, revoked, timeout', [valid, revoked, timeout], false],
    ['missing', 'absent, timeout', [absent, timeout], false],
    ['missing', 'all failed', [timeout, servfail], false],
    ['ok', 'revoked, timeout', [revoked, timeout], false],
    ['unknown', 'revoked, timeout', [revoked, timeout], false],
  ])('SPF %s with DKIM %s: refused %s', (spf, _, lookups, refused) => {
    expect(verdict(spf, ...lookups).unauthenticated).toEqual(refused ? ['send.test'] : []);
  });

  it('says why an inconclusive DKIM still counts', () => {
    expect(verdict('missing', revoked, timeout).notes.join('\n')).toContain(
      'DKIM could not be confirmed, and a key that was read is unusable',
    );
  });

  it('treats a domain without stored results as unchecked, not as refused', () => {
    const got = sendingDomainNotes(
      [sendingDomainInput({ domain: 'new.test', healthCheckedAt: null, health: null })],
      new Date(),
    );
    expect(got.unauthenticated).toEqual([]);
    expect(got.notes.join('\n')).toContain('have not been checked yet');
  });
});
