import { createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createGoogleIdTokenVerifier, isPlausibleGoogleClientId } from './google-identity.ts';

/**
 * The verifier runs Google's library with local keys. Every rejection path is
 * covered; the library's error text (which can contain the token) never escapes.
 */

const CLIENT_ID = '123456789012-unittestclient.apps.googleusercontent.com';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'unit-key';
const keys = { [KID]: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const verifier = createGoogleIdTokenVerifier({
  clientId: CLIENT_ID,
  keys: { mode: 'test-keys', load: () => Promise.resolve(keys) },
});

function token(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = Object.fromEntries(
    Object.entries<unknown>({
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      azp: CLIENT_ID,
      sub: '1234567890',
      email: 'person@example.com',
      email_verified: true,
      name: 'Person Example',
      given_name: 'Person',
      nonce: 'n-1',
      iat: now,
      exp: now + 3600,
      ...claims,
    }).filter(([, v]) => v !== undefined),
  );
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const signed = `${part({ alg: 'RS256', kid: KID, typ: 'JWT', ...header })}.${part(payload)}`;
  return `${signed}.${createSign('RSA-SHA256').update(signed).end().sign(privateKey).toString('base64url')}`;
}

describe('Google ID token verification', () => {
  it('accepts a valid token and normalises the issuer', async () => {
    const result = await verifier.verify(token({ iss: 'accounts.google.com' }));
    expect(result).toEqual({
      ok: true,
      identity: {
        issuer: 'https://accounts.google.com',
        subject: '1234567890',
        email: 'person@example.com',
        name: 'Person Example',
        givenName: 'Person',
        nonce: 'n-1',
      },
    });
  });

  it.each([
    ['wrong audience', { aud: '999-other.apps.googleusercontent.com' }, 'invalid'],
    ['wrong issuer', { iss: 'https://accounts.example.com' }, 'invalid'],
    ['expired', { iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 }, 'invalid'],
    ['issued in the future', { iat: Math.floor(Date.now() / 1000) + 3600 }, 'invalid'],
    ['other authorized party', { azp: '999-other.apps.googleusercontent.com' }, 'invalid'],
    ['missing subject', { sub: undefined }, 'invalid'],
    ['missing email', { email: undefined }, 'invalid'],
    ['missing nonce', { nonce: undefined }, 'invalid'],
    ['unverified email', { email_verified: false }, 'email_not_verified'],
    ['email_verified as a string', { email_verified: 'true' }, 'email_not_verified'],
  ])('rejects %s', async (_label, claims, reason) => {
    expect(await verifier.verify(token(claims))).toEqual({ ok: false, reason });
  });

  it('rejects an unknown key, a tampered payload and an unsigned token', async () => {
    expect(await verifier.verify(token({}, { kid: 'other' }))).toEqual({ ok: false, reason: 'invalid' });
    const [h, , s] = token().split('.');
    const tampered = `${h ?? ''}.${Buffer.from(JSON.stringify({ sub: 'attacker' })).toString('base64url')}.${s ?? ''}`;
    expect(await verifier.verify(tampered)).toEqual({ ok: false, reason: 'invalid' });
    const unsigned = `${Buffer.from('{"alg":"none","kid":"unit-key"}').toString('base64url')}.${Buffer.from('{}').toString('base64url')}.e30`;
    expect(await verifier.verify(unsigned)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects malformed and oversized input before parsing', async () => {
    for (const value of ['', 'abc', 'a.b', 'a.b.c.d', `${'a'.repeat(5000)}.b.c`, 'a b.c.d']) {
      expect(await verifier.verify(value)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('reports Google key outages separately from bad tokens', async () => {
    const offline = createGoogleIdTokenVerifier({
      clientId: CLIENT_ID,
      keys: {
        mode: 'google',
        load: () => Promise.reject(new Error('Failed to retrieve verification certificates: offline')),
      },
    });
    expect(await offline.verify(token())).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('records which key source it uses', () => {
    expect(verifier.mode).toBe('test-keys');
    expect(createGoogleIdTokenVerifier({ clientId: CLIENT_ID }).mode).toBe('google');
  });
});

describe('client ID format', () => {
  it.each([
    ['123456789012-abc123def456.apps.googleusercontent.com', true],
    ['123456789012-abc123def456.apps.googleusercontent.com.evil.com', false],
    ['abc.apps.googleusercontent.com', false],
    ['', false],
    ['123456789012-ABC.apps.googleusercontent.com', false],
  ])('%s -> %s', (value, ok) => {
    expect(isPlausibleGoogleClientId(value)).toBe(ok);
  });
});
