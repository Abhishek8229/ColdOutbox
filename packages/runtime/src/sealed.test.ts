import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { scrubUrl } from './logger.ts';
import { mailboxConfigProblems, mailboxEnvShape, mailboxSettings } from './mailbox-config.ts';
import { parseEnv } from './config.ts';
import { SealError, createKeyring, generateKeyEntry, keyringProblems } from './sealed.ts';

const key = () => randomBytes(32).toString('base64');

describe('sealed values', () => {
  it('round-trips, binds to associated data and detects tampering', () => {
    const ring = createKeyring(`k1:${key()}`, 'k1');
    const sealed = ring.seal('refresh-token-value', 'ctx:a');
    expect(sealed.toString('latin1')).not.toContain('refresh-token-value');
    expect(ring.openText(sealed, 'ctx:a')).toBe('refresh-token-value');
    expect(() => ring.openText(sealed, 'ctx:b')).toThrow(SealError);
    const flipped = Buffer.from(sealed);
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
    expect(() => ring.openText(flipped, 'ctx:a')).toThrow(/integrity/);
    expect(() => ring.openText(Buffer.from([9, 9, 9]), 'ctx:a')).toThrow(/malformed/);
    // A fresh nonce every time.
    expect(ring.seal('x', 'c').equals(ring.seal('x', 'c'))).toBe(false);
  });

  it('rotates: old values stay readable under the old key, new ones use the current key', () => {
    const k1 = key();
    const old = createKeyring(`k1:${k1}`, 'k1');
    const sealed = old.seal('secret', 'ctx');
    const rotated = createKeyring(`k2:${key()},k1:${k1}`, 'k2');
    expect(rotated.openText(sealed, 'ctx')).toBe('secret');
    expect(rotated.keyIdOf(sealed)).toBe('k1');
    expect(rotated.keyIdOf(rotated.seal('secret', 'ctx'))).toBe('k2');
    const withoutOld = createKeyring(`k2:${key()}`, 'k2');
    expect(() => withoutOld.openText(sealed, 'ctx')).toThrow(/key this server does not have/);
  });

  it('refuses weak or inconsistent key settings without echoing key material', () => {
    const secret = randomBytes(16).toString('base64');
    const problems = keyringProblems(`k1:${secret}`, 'k1');
    expect(problems.join(' ')).toMatch(/32 random bytes/);
    expect(problems.join(' ')).not.toContain(secret);
    expect(keyringProblems(`k1:${key()},k1:${key()}`, 'k1').join(' ')).toMatch(/twice/);
    expect(keyringProblems(`k1:${key()}`, 'k2').join(' ')).toMatch(/must name one/);
    expect(keyringProblems(undefined, undefined)).toHaveLength(1);
    expect(generateKeyEntry('k3')).toMatch(/^k3:[A-Za-z0-9+/]{43}=$/);
  });
});

describe('mailbox settings', () => {
  const keys = `k1:${key()}`;
  it('stay off unless configured', () => {
    const c = parseEnv(mailboxEnvShape, {});
    expect(mailboxConfigProblems(c, 'production')).toEqual([]);
    expect(mailboxSettings(c).mode).toBe('off');
  });

  it('refuse simulated providers in production and need a loopback simulator', () => {
    const c = parseEnv(mailboxEnvShape, {
      MAILBOX_PROVIDERS: 'simulated',
      MAILBOX_SIMULATOR_URL: 'http://127.0.0.1:4399',
      MAILBOX_TOKEN_KEYS: keys,
      MAILBOX_TOKEN_KEY_ID: 'k1',
    });
    expect(mailboxConfigProblems(c, 'development')).toEqual([]);
    expect(mailboxConfigProblems(c, 'production').join(' ')).toMatch(/refused in production/);
    expect(mailboxSettings(c)).toMatchObject({ mode: 'simulated', simulatorUrl: 'http://127.0.0.1:4399' });
  });

  it('enable each live provider only with its own client ID and secret', () => {
    const c = parseEnv(mailboxEnvShape, {
      MAILBOX_PROVIDERS: 'live',
      GOOGLE_MAILBOX_CLIENT_ID: 'id.apps.googleusercontent.com',
      GOOGLE_MAILBOX_CLIENT_SECRET: 'secret-value',
      MAILBOX_TOKEN_KEYS: keys,
      MAILBOX_TOKEN_KEY_ID: 'k1',
    });
    expect(mailboxConfigProblems(c, 'production')).toEqual([]);
    const s = mailboxSettings(c);
    expect(s.google).not.toBeNull();
    expect(s.microsoft).toBeNull();
    const half = { ...c, MICROSOFT_MAILBOX_CLIENT_ID: 'x' };
    expect(mailboxConfigProblems(half, 'production').join(' ')).toMatch(/set together/);
  });
});

describe('log scrubbing of URLs', () => {
  it('removes OAuth codes and state values from logged URLs', () => {
    expect(scrubUrl('/api/v1/mailbox-oauth/google/callback?state=abc&code=4/0Ab-xyz&scope=x')).toBe(
      '/api/v1/mailbox-oauth/google/callback?state=[REDACTED]&code=[REDACTED]&scope=x',
    );
    expect(scrubUrl('/api/v1/workspaces/1/leads?limit=50')).toBe('/api/v1/workspaces/1/leads?limit=50');
  });
});
