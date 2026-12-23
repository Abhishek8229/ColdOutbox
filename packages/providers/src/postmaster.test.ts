import { describe, expect, it } from 'vitest';
import { POSTMASTER_METRICS } from '@coldoutbox/core';
import {
  PostmasterProviderError,
  accountFromIdToken,
  classifyPostmasterError,
  mergePoints,
  normalizeDomainStatsPage,
} from './postmaster.ts';

const window = { from: '2026-12-01', to: '2026-12-10' };
const headline = POSTMASTER_METRICS.filter((m) => m.group === 'headline');
const stat = (metric: string, day: number, value: unknown) => ({
  name: `domains/example.com/domainStats/${String(day)}`,
  metric,
  date: { year: 2026, month: 12, day },
  value,
});

describe('Postmaster Tools response normalization', () => {
  it('keeps an explicit zero as zero and leaves days Google did not return as missing', () => {
    const page = normalizeDomainStatsPage(
      {
        domainStats: [
          stat('spam_rate', 1, { doubleValue: 0 }),
          stat('spam_rate', 3, { doubleValue: 0.0021 }),
          stat('delivery_error_count', 3, { intValue: '0' }),
          stat('delivery_error_count', 4, { intValue: '17' }),
        ],
      },
      window,
      headline,
    );
    expect(page.rejected).toBe(0);
    expect(page.points).toEqual([
      { day: '2026-12-01', metric: 'spam_rate', value: 0 },
      { day: '2026-12-03', metric: 'spam_rate', value: 0.0021 },
      { day: '2026-12-03', metric: 'delivery_error_count', value: 0 },
      { day: '2026-12-04', metric: 'delivery_error_count', value: 17 },
    ]);
    // Day 2 is absent: nothing is invented for it.
    expect(page.points.some((p) => p.day === '2026-12-02')).toBe(false);
  });

  it('treats an empty answer as no data, never as zero complaints', () => {
    expect(normalizeDomainStatsPage({}, window, headline)).toEqual({ points: [], rejected: 0, nextPageToken: null });
  });

  it('rejects entries without a usable value instead of reading them as zero', () => {
    const page = normalizeDomainStatsPage(
      {
        domainStats: [
          stat('spam_rate', 2, {}), // no value at all
          stat('spam_rate', 3, { stringValue: '0.1' }),
          stat('spam_rate', 4, { doubleValue: 1.5 }), // a rate above 100%
          stat('spam_rate', 5, { doubleValue: -0.01 }),
          stat('delivery_error_count', 5, { doubleValue: 2.5 }), // a count that is not whole
          stat('unknown_metric', 6, { doubleValue: 0.1 }),
          stat('spam_rate', 40, { doubleValue: 0.1 }), // impossible date
          { metric: 'spam_rate', date: { year: 2026, month: 11, day: 30 }, value: { doubleValue: 0.1 } }, // outside
          null,
          stat('spam_rate', 7, { doubleValue: 0.001 }),
        ],
      },
      window,
      headline,
    );
    expect(page.points).toEqual([{ day: '2026-12-07', metric: 'spam_rate', value: 0.001 }]);
    expect(page.rejected).toBe(9);
  });

  it('refuses a page that is not the documented shape', () => {
    for (const body of [null, 'text', [], { domainStats: {} }, { nextPageToken: 5 }]) {
      expect(() => normalizeDomainStatsPage(body, window, headline)).toThrow(PostmasterProviderError);
    }
  });

  it('drops conflicting duplicates across pages and keeps identical ones once', () => {
    const a = normalizeDomainStatsPage(
      { domainStats: [stat('spam_rate', 1, { doubleValue: 0.001 }), stat('spam_rate', 2, { doubleValue: 0.002 })] },
      window,
      headline,
    );
    const b = normalizeDomainStatsPage(
      { domainStats: [stat('spam_rate', 1, { doubleValue: 0.001 }), stat('spam_rate', 2, { doubleValue: 0.009 })] },
      window,
      headline,
    );
    const merged = mergePoints([a, b]);
    expect(merged.points).toEqual([{ day: '2026-12-01', metric: 'spam_rate', value: 0.001 }]);
    expect(merged.rejected).toBe(2);
  });
});

describe('Postmaster Tools errors', () => {
  const err = (status: number, data?: unknown, headers?: Record<string, string>) => ({
    response: { status, data, headers },
  });
  it('maps Google answers to fixed kinds without carrying Google text', () => {
    expect(classifyPostmasterError(err(400, { error: 'invalid_grant' })).kind).toBe('auth_revoked');
    expect(classifyPostmasterError(err(400, { error: 'invalid_grant' }), 'token').kind).toBe('invalid_grant_code');
    expect(classifyPostmasterError(err(401, { error: { status: 'UNAUTHENTICATED' } })).kind).toBe('auth_revoked');
    expect(
      classifyPostmasterError(
        err(403, { error: { status: 'PERMISSION_DENIED', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } }),
      ).kind,
    ).toBe('permission_missing');
    expect(
      classifyPostmasterError(
        err(403, { error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }),
      ).kind,
    ).toBe('api_disabled');
    expect(classifyPostmasterError(err(403, { error: { status: 'PERMISSION_DENIED' } })).kind).toBe('access_denied');
    expect(classifyPostmasterError(err(404, {})).kind).toBe('access_denied');
    const limited = classifyPostmasterError(err(429, {}, { 'retry-after': '120' }));
    expect([limited.kind, limited.retryAfterSeconds]).toEqual(['rate_limited', 120]);
    expect(classifyPostmasterError(err(503, {})).kind).toBe('unavailable');
    expect(classifyPostmasterError({ code: 'ECONNRESET' }).kind).toBe('unavailable');
    expect(classifyPostmasterError(new Error('boom')).kind).toBe('unexpected');
    const message = classifyPostmasterError(err(403, { error: { message: 'secret detail from Google' } })).message;
    expect(message).not.toContain('secret detail');
  });
});

describe('the connected Google account', () => {
  const token = (claims: Record<string, unknown>) =>
    ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
  const good = {
    iss: 'https://accounts.google.com',
    aud: 'client-1',
    sub: '1234',
    email: 'Owner@Example.com',
    email_verified: true,
    exp: Math.floor(Date.now() / 1000) + 600,
  };
  it('reads the verified account from the token endpoint answer', () => {
    expect(accountFromIdToken(token(good), 'client-1')).toEqual({ subject: '1234', email: 'owner@example.com' });
  });
  it('refuses another audience, issuer, an expired token or an unverified email', () => {
    for (const claims of [
      { ...good, aud: 'other' },
      { ...good, iss: 'https://evil.example' },
      { ...good, exp: 1 },
      { ...good, email_verified: false },
      { ...good, email: undefined },
    ]) {
      expect(() => accountFromIdToken(token(claims), 'client-1')).toThrow(PostmasterProviderError);
    }
    expect(() => accountFromIdToken(undefined, 'client-1')).toThrow(PostmasterProviderError);
  });
});
