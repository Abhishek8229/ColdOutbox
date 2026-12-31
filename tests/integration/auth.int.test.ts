/**
 * Google sign-in, sessions and private workspaces (PUB, 1.59), on real
 * PostgreSQL with row security. Tokens come from a local test issuer and are
 * verified by Google's library; no network call leaves the machine.
 */
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { buildApp } from '../../apps/api/src/app.ts';
import { loadApiConfig } from '../../apps/api/src/config.ts';
import { authConfig, errorBody, session as sessionSchema, sessionStatus } from '@coldoutbox/contracts';
import { createGoogleIdTokenVerifier } from '@coldoutbox/providers';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import {
  TEST_GOOGLE_CLIENT_ID,
  generateFakeGoogleKeys,
  mintIdToken,
  publicKeysJson,
  syntheticIdentity,
} from '../support/fake-google.ts';
import { createLogger } from '../support/workspace.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
const logLines: string[] = [];

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values);

const code = (res: { json: () => unknown }) => errorBody.parse(res.json()).error.code;
const loginCookies = (browser: TestBrowser) =>
  [...browser.cookies.keys()].filter((name) => name.startsWith('co_login_'));

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  const logger = createLogger({
    service: 'test',
    level: 'info',
    version: 'test',
    destination: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logLines.push(chunk.toString('utf8'));
        callback();
      },
    }),
  });
  h = await apiHarness(database.url, { logger });
});

afterAll(async () => {
  await h.close();
  await database.drop();
});

describe('sign-in configuration', () => {
  it('gives the browser only the public client ID', async () => {
    const res = await new TestBrowser(h.app).request('GET', '/api/v1/auth/config');
    expect(authConfig.parse(res.json())).toEqual({
      signIn: 'available',
      googleClientId: TEST_GOOGLE_CLIENT_ID,
      operatorContact: null,
    });
  });

  it('publishes the operator contact to signed-out visitors when one is set', async () => {
    const config = loadApiConfig({
      APP_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: database.url,
      OPERATOR_CONTACT: 'support@coldoutbox.example.com',
    });
    const app = await buildApp({ config, logger: silentLogger, pool: h.pool, db: h.db, boss: h.boss, webDist: null });
    try {
      const res = await new TestBrowser(app).request('GET', '/api/v1/auth/config');
      expect(authConfig.parse(res.json()).operatorContact).toBe('support@coldoutbox.example.com');
    } finally {
      await app.close();
    }
  });

  it.each([
    ['missing', undefined, 'not_configured'],
    ['malformed', 'not-a-client-id', 'misconfigured'],
  ])('turns sign-in off safely when the client ID is %s', async (_label, value, state) => {
    const config = loadApiConfig({
      APP_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: database.url,
      ...(value ? { GOOGLE_CLIENT_ID: value } : {}),
    });
    const app = await buildApp({ config, logger: silentLogger, pool: h.pool, db: h.db, boss: h.boss, webDist: null });
    try {
      const browser = new TestBrowser(app);
      expect(authConfig.parse((await browser.request('GET', '/api/v1/auth/config')).json())).toEqual({
        signIn: state,
        googleClientId: null,
        operatorContact: null,
      });
      const attempt = await browser.request('POST', '/api/v1/auth/google/attempts');
      expect(attempt.statusCode).toBe(503);
      expect(code(attempt)).toBe('sign_in_unavailable');
    } finally {
      await app.close();
    }
  });
});

describe('first sign-in and returning users', () => {
  it('creates the account and one private workspace with the user as owner', async () => {
    const who = syntheticIdentity('ada');
    const browser = new TestBrowser(h.app);
    const nonce = await browser.startAttempt();
    expect(loginCookies(browser)).toHaveLength(1);

    const res = await browser.postCredential(mintIdToken(h.keys, who, { nonce }));
    expect(res.statusCode).toBe(200);
    const body = sessionSchema.parse(res.json());
    expect(body.user).toMatchObject({ email: who.email, displayName: 'Ada Example' });
    expect(body.workspaces).toEqual([{ id: body.activeWorkspaceId, name: "Ada's workspace", role: 'owner' }]);
    expect(body.provisioned).toBe(true);

    // The sign-in cookie is spent and the session cookie is host-only, HttpOnly and SameSite=Strict.
    expect(loginCookies(browser)).toHaveLength(0);
    const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    const sessionCookie = setCookie.find((c) => c.startsWith('co_session='));
    expect(sessionCookie).toMatch(/HttpOnly/);
    expect(sessionCookie).toMatch(/SameSite=Strict/);
    expect(sessionCookie).toMatch(/Path=\//);
    expect(sessionCookie).not.toMatch(/Domain=/i);

    // Stored by issuer and subject. The cookie value is stored only as a hash.
    const rows = await admin<{ issuer: string; subject: string }>(
      'select issuer, subject from coldoutbox.users where id = $1',
      [body.user.id],
    );
    expect(rows.rows).toEqual([{ issuer: 'https://accounts.google.com', subject: who.sub }]);
    const token = browser.cookies.get('co_session') ?? '';
    const stored = await admin('select 1 from coldoutbox.sessions where token_hash = $1', [token]);
    expect(stored.rowCount).toBe(0);
  });

  it('resumes the same account and workspace on the next sign-in, even with a new email', async () => {
    const who = syntheticIdentity('grace');
    const first = await new TestBrowser(h.app).signIn(h.keys, who);
    const again = await new TestBrowser(h.app).signIn(h.keys, { ...who, email: `renamed.${who.email}` });
    expect(again.userId).toBe(first.userId);
    expect(again.activeWorkspaceId).toBe(first.activeWorkspaceId);
    const count = await admin<{ n: number }>(
      'select count(*)::int as n from coldoutbox.memberships where user_id = $1',
      [first.userId],
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it('never matches accounts by email: another subject with the same email is a different user', async () => {
    const who = syntheticIdentity('hedy');
    const first = await new TestBrowser(h.app).signIn(h.keys, who);
    const other = await new TestBrowser(h.app).signIn(h.keys, { ...who, sub: `${who.sub}9` });
    expect(other.userId).not.toBe(first.userId);
    expect(other.activeWorkspaceId).not.toBe(first.activeWorkspaceId);
  });

  it('creates exactly one account and workspace when the same person signs in five times at once', async () => {
    const who = syntheticIdentity('linus');
    const browsers = Array.from({ length: 5 }, () => new TestBrowser(h.app));
    const nonces = await Promise.all(browsers.map((b) => b.startAttempt()));
    const results = await Promise.all(
      browsers.map((b, i) => b.postCredential(mintIdToken(h.keys, who, { nonce: nonces[i] ?? '' }))),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    const users = await admin<{ id: string }>('select id from coldoutbox.users where subject = $1', [who.sub]);
    expect(users.rowCount).toBe(1);
    const workspaces = await admin<{ n: number }>(
      'select count(*)::int as n from coldoutbox.workspaces where created_by = $1',
      [users.rows[0]?.id],
    );
    expect(workspaces.rows[0]?.n).toBe(1);
  });

  it('waits for an explicit choice when sign-in starts from an invitation link', async () => {
    const browser = new TestBrowser(h.app);
    const signed = await browser.signIn(h.keys, syntheticIdentity('katherine'), { deferWorkspace: true });
    expect(signed.body).toMatchObject({ provisioned: false, workspaces: [], activeWorkspaceId: null });

    const created = await browser.request('POST', '/api/v1/workspaces');
    expect(created.statusCode).toBe(201);
    const again = await browser.request('POST', '/api/v1/workspaces');
    expect(again.statusCode).toBe(409);
    expect(code(again)).toBe('already_member');
    const session = sessionStatus.parse((await browser.request('GET', '/api/v1/session')).json()).session;
    expect(session).toMatchObject({ provisioned: true, workspaces: [{ role: 'owner' }] });
  });
});

describe('rejected sign-ins', () => {
  const other = generateFakeGoogleKeys();

  it.each([
    ['another audience', { clientId: '999999999999-someoneelse.apps.googleusercontent.com' }],
    ['another issuer', { claims: { iss: 'https://evil.example.com' } }],
    ['an expired token', { issuedAt: -7200, expiresIn: 600 }],
    ['an authorized party that is not this app', { claims: { azp: '999999999999-other.apps.googleusercontent.com' } }],
    ['no subject', { claims: { sub: undefined } }],
    ['no nonce', { claims: { nonce: undefined } }],
    ['an unknown key', { header: { kid: 'unknown-key' } }],
  ])('refuses %s', async (_label, mint) => {
    const browser = new TestBrowser(h.app);
    const nonce = await browser.startAttempt();
    const res = await browser.postCredential(mintIdToken(h.keys, syntheticIdentity('mallory'), { nonce, ...mint }));
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe('login_rejected');
    expect(browser.cookies.has('co_session')).toBe(false);
  });

  it('refuses a token signed with a key Google did not publish', async () => {
    const browser = new TestBrowser(h.app);
    const nonce = await browser.startAttempt();
    const forged = mintIdToken({ ...other, kid: h.keys.kid }, syntheticIdentity('mallory'), { nonce });
    const res = await browser.postCredential(forged);
    expect(code(res)).toBe('login_rejected');
  });

  it('refuses an unverified email', async () => {
    const browser = new TestBrowser(h.app);
    const nonce = await browser.startAttempt();
    const res = await browser.postCredential(
      mintIdToken(h.keys, syntheticIdentity('mallory'), { nonce, claims: { email_verified: false } }),
    );
    expect(res.statusCode).toBe(403);
    expect(code(res)).toBe('email_not_verified');
  });

  it.each(['not.a.jwt!', 'x'.repeat(5000), 'eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.'])(
    'refuses a malformed credential',
    async (credential) => {
      const browser = new TestBrowser(h.app);
      await browser.startAttempt();
      const res = await browser.postCredential(credential);
      expect([401, 422]).toContain(res.statusCode);
    },
  );

  it('refuses a replayed credential, with the same or a fresh attempt', async () => {
    const browser = new TestBrowser(h.app);
    const nonce = await browser.startAttempt();
    const credential = mintIdToken(h.keys, syntheticIdentity('replay'), { nonce });
    expect((await browser.postCredential(credential)).statusCode).toBe(200);

    // Same attempt: its cookie was cleared and the attempt is spent.
    const sameAttempt = await browser.postCredential(credential);
    expect(code(sameAttempt)).toBe('login_expired');

    // A fresh attempt has a different nonce, so the old token does not match it.
    await browser.startAttempt();
    const fresh = await browser.postCredential(credential);
    expect(code(fresh)).toBe('login_rejected');
  });

  it('refuses a token issued for another browser (login forgery)', async () => {
    const victim = new TestBrowser(h.app);
    const attacker = new TestBrowser(h.app);
    const attackerNonce = await attacker.startAttempt();
    const attackerToken = mintIdToken(h.keys, syntheticIdentity('attacker'), { nonce: attackerNonce });

    // The victim's browser has its own attempt; the attacker's token carries the attacker's nonce.
    await victim.startAttempt();
    expect(code(await victim.postCredential(attackerToken))).toBe('login_rejected');

    // Without any attempt cookie the token is refused before it is even checked.
    const bare = new TestBrowser(h.app);
    expect(code(await bare.postCredential(attackerToken))).toBe('login_expired');
  });

  it('lets two sign-in tabs in one browser each finish, in either order, once', async () => {
    const who = syntheticIdentity('tabs');
    const browser = new TestBrowser(h.app);
    const first = await browser.startAttempt();
    const second = await browser.startAttempt();
    expect(loginCookies(browser)).toHaveLength(2);
    // The tab that prepared first is used last, and the other way round.
    expect((await browser.postCredential(mintIdToken(h.keys, who, { nonce: second }))).statusCode).toBe(200);
    expect(loginCookies(browser)).toHaveLength(1);
    expect((await browser.postCredential(mintIdToken(h.keys, who, { nonce: first }))).statusCode).toBe(200);
    expect(loginCookies(browser)).toHaveLength(0);
    // Each attempt worked once.
    await browser.startAttempt();
    expect(code(await browser.postCredential(mintIdToken(h.keys, who, { nonce: first })))).toBe('login_rejected');
  });

  it('refuses an attempt that expired', async () => {
    const browser = new TestBrowser(h.app);
    const nonce = await browser.startAttempt();
    await admin(
      `update coldoutbox.login_attempts set expires_at = now() - interval '1 second' where consumed_at is null`,
    );
    const res = await browser.postCredential(mintIdToken(h.keys, syntheticIdentity('late'), { nonce }));
    expect(code(res)).toBe('login_expired');
  });

  it('refuses sign-in requests from another origin or a cross-site context', async () => {
    const browser = new TestBrowser(h.app, { origin: 'https://evil.example.com' });
    const res = await browser.request('POST', '/api/v1/auth/google/attempts');
    expect(res.statusCode).toBe(403);
    expect(code(res)).toBe('origin_rejected');
    const crossSite = await new TestBrowser(h.app).request('POST', '/api/v1/auth/google/attempts', {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(code(crossSite)).toBe('origin_rejected');
    const noOrigin = await h.app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/attempts',
      headers: { host: '127.0.0.1:4310' },
    });
    expect(noOrigin.statusCode).toBe(403);
  });
});

describe('sessions', () => {
  it('answers who is signed in, with 200 and no session when nobody is', async () => {
    const res = await new TestBrowser(h.app).request('GET', '/api/v1/session');
    expect(res.statusCode).toBe(200);
    expect(sessionStatus.parse(res.json())).toEqual({ session: null, signedOutReason: 'signed_out' });
    // Protected routes answer 401.
    const protectedRoute = await new TestBrowser(h.app).request(
      'GET',
      `/api/v1/workspaces/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`,
    );
    expect(protectedRoute.statusCode).toBe(401);
    expect(code(protectedRoute)).toBe('signed_out');
  });

  it('survives a page refresh and ends at logout, after which the old cookie is useless', async () => {
    const browser = new TestBrowser(h.app);
    await browser.signIn(h.keys, syntheticIdentity('refresh'));
    const token = browser.cookies.get('co_session') ?? '';
    expect((await browser.request('GET', '/api/v1/session')).statusCode).toBe(200);

    expect((await browser.request('POST', '/api/v1/session/logout', { csrf: false })).statusCode).toBe(403);
    expect((await browser.request('POST', '/api/v1/session/logout')).statusCode).toBe(204);
    expect(browser.cookies.has('co_session')).toBe(false);

    const stale = new TestBrowser(h.app);
    stale.cookies.set('co_session', token);
    expect(sessionStatus.parse((await stale.request('GET', '/api/v1/session')).json()).signedOutReason).toBe(
      'signed_out',
    );
  });

  it('requires the CSRF token on every change', async () => {
    const browser = new TestBrowser(h.app);
    const signed = await browser.signIn(h.keys, syntheticIdentity('csrf'));
    const res = await browser.request('PUT', '/api/v1/session/active-workspace', {
      payload: { workspaceId: signed.activeWorkspaceId },
      csrf: false,
    });
    expect(res.statusCode).toBe(403);
    expect(code(res)).toBe('csrf_failed');
    const wrong = await browser.request('PUT', '/api/v1/session/active-workspace', {
      payload: { workspaceId: signed.activeWorkspaceId },
      headers: { 'x-csrf-token': 'x'.repeat(43) },
    });
    expect(code(wrong)).toBe('csrf_failed');
    const ok = await browser.request('PUT', '/api/v1/session/active-workspace', {
      payload: { workspaceId: signed.activeWorkspaceId },
    });
    expect(ok.statusCode).toBe(204);
  });

  it('replaces the previous session when the same browser signs in again', async () => {
    const browser = new TestBrowser(h.app);
    await browser.signIn(h.keys, syntheticIdentity('rotate'));
    const first = browser.cookies.get('co_session') ?? '';
    await browser.signIn(h.keys, syntheticIdentity('other'));
    expect(browser.cookies.get('co_session')).not.toBe(first);
    const old = new TestBrowser(h.app);
    old.cookies.set('co_session', first);
    expect(sessionStatus.parse((await old.request('GET', '/api/v1/session')).json()).session).toBeNull();
  });

  it.each([
    ['idle', 'idle_expires_at'],
    ['absolute', 'absolute_expires_at'],
  ])('ends a session at its %s deadline', async (_label, column) => {
    const browser = new TestBrowser(h.app);
    const signed = await browser.signIn(h.keys, syntheticIdentity('expiry'));
    await admin(
      `update coldoutbox.sessions set idle_expires_at = now() - interval '1 second', absolute_expires_at = greatest(absolute_expires_at, now())
        where user_id = $1`,
      [signed.userId],
    );
    if (column === 'absolute_expires_at') {
      await admin(
        `update coldoutbox.sessions set absolute_expires_at = now() - interval '1 second', idle_expires_at = now() - interval '1 second' where user_id = $1`,
        [signed.userId],
      );
    }
    const protectedRoute = await browser.request('GET', `/api/v1/workspaces/${signed.activeWorkspaceId ?? ''}`);
    expect(protectedRoute.statusCode).toBe(401);
    expect(code(protectedRoute)).toBe('session_expired');
    expect(browser.cookies.has('co_session')).toBe(false);
    const row = await admin<{ revoked_reason: string }>(
      'select revoked_reason from coldoutbox.sessions where user_id = $1',
      [signed.userId],
    );
    expect(row.rows[0]?.revoked_reason).toBe('expired');
  });

  it('keeps the cookie when a request still carried a session that was just renewed', async () => {
    const browser = new TestBrowser(h.app);
    await browser.signIn(h.keys, syntheticIdentity('renewed'));
    const old = browser.cookies.get('co_session') ?? '';
    await browser.signIn(h.keys, syntheticIdentity('renewed2'));
    const late = await h.app.inject({
      method: 'GET',
      url: `/api/v1/workspaces/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`,
      headers: { host: '127.0.0.1:4310', cookie: `co_session=${old}` },
    });
    expect([late.statusCode, code(late)]).toEqual([401, 'session_replaced']);
    // No Set-Cookie: clearing here would delete the browser's new session cookie.
    expect(late.headers['set-cookie']).toBeUndefined();
    const status = await h.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: '127.0.0.1:4310', cookie: `co_session=${old}` },
    });
    expect(sessionStatus.parse(status.json()).signedOutReason).toBe('session_replaced');
    expect(status.headers['set-cookie']).toBeUndefined();
  });

  it('never rate-limits health checks', async () => {
    const limited = await apiHarness(database.url, { keys: h.keys, env: { API_RATE_LIMIT_PER_MINUTE: '2' } });
    try {
      const browser = new TestBrowser(limited.app);
      const health = [];
      for (let i = 0; i < 5; i += 1) health.push((await browser.request('GET', '/api/v1/health/live')).statusCode);
      expect(health).toEqual([200, 200, 200, 200, 200]);
      const api = [];
      for (let i = 0; i < 3; i += 1) api.push((await browser.request('GET', '/api/v1/auth/config')).statusCode);
      expect(api).toEqual([200, 200, 429]);
    } finally {
      await limited.close();
    }
  });

  it('limits each client separately behind a trusted proxy, and ignores forwarded addresses otherwise', async () => {
    for (const trusted of [true, false]) {
      const limited = await apiHarness(database.url, {
        keys: h.keys,
        env: { AUTH_RATE_LIMIT_PER_MINUTE: '1', ...(trusted ? { TRUST_PROXY: '127.0.0.1' } : {}) },
      });
      try {
        const from = (address: string) =>
          new TestBrowser(limited.app).request('POST', '/api/v1/auth/google/attempts', {
            headers: { 'x-forwarded-for': address },
          });
        const codes = [(await from('203.0.113.1')).statusCode, (await from('203.0.113.2')).statusCode];
        // Trusted: two clients, one attempt each. Untrusted: one shared address, so the second is limited.
        expect(codes, String(trusted)).toEqual(trusted ? [201, 201] : [201, 429]);
      } finally {
        await limited.close();
      }
    }
    expect(() => loadApiConfig({ APP_ENV: 'test', DATABASE_URL: database.url, TRUST_PROXY: 'not an address' })).toThrow(
      /TRUST_PROXY/,
    );
  });

  it('rate-limits sign-in requests per address', async () => {
    const limited = await apiHarness(database.url, { keys: h.keys, env: { AUTH_RATE_LIMIT_PER_MINUTE: '3' } });
    try {
      const browser = new TestBrowser(limited.app);
      const codes: number[] = [];
      for (let i = 0; i < 4; i += 1)
        codes.push((await browser.request('POST', '/api/v1/auth/google/attempts')).statusCode);
      expect(codes).toEqual([201, 201, 201, 429]);
      const res = await browser.request('POST', '/api/v1/auth/google/attempts');
      expect(code(res)).toBe('rate_limited');
    } finally {
      await limited.close();
    }
  });
});

describe('production', () => {
  const production = {
    APP_ENV: 'production',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://app:a-strong-production-password@127.0.0.1:5432/app',
    PUBLIC_ORIGIN: 'https://coldoutbox.example.com',
    GOOGLE_CLIENT_ID: TEST_GOOGLE_CLIENT_ID,
  };

  it('refuses test sign-in keys outside APP_ENV=test', () => {
    const keys = publicKeysJson(h.keys);
    expect(() => loadApiConfig({ ...production, AUTH_TEST_IDP_KEYS: keys })).toThrow(/AUTH_TEST_IDP_KEYS/);
    expect(() =>
      loadApiConfig({ APP_ENV: 'development', DATABASE_URL: database.url, AUTH_TEST_IDP_KEYS: keys }),
    ).toThrow(/AUTH_TEST_IDP_KEYS/);
  });

  it('requires an https PUBLIC_ORIGIN', () => {
    const { PUBLIC_ORIGIN: _omit, ...withoutOrigin } = production;
    expect(() => loadApiConfig(withoutOrigin)).toThrow(/PUBLIC_ORIGIN/);
    expect(() => loadApiConfig({ ...production, PUBLIC_ORIGIN: 'http://coldoutbox.example.com' })).toThrow(/https/);
  });

  it('will not build with a test identity verifier', async () => {
    const config = loadApiConfig(production);
    const identity = createGoogleIdTokenVerifier({
      clientId: TEST_GOOGLE_CLIENT_ID,
      keys: { mode: 'test-keys', load: () => Promise.resolve({}) },
    });
    await expect(
      buildApp({ config, logger: silentLogger, pool: h.pool, db: h.db, boss: h.boss, webDist: null, identity }),
    ).rejects.toThrow(/production/);
  });

  it('rejects a token signed by keys Google did not publish, and uses __Host- Secure cookies bound to PUBLIC_ORIGIN', async () => {
    const config = loadApiConfig(production);
    // Google's verifier with a stand-in for Google's key endpoint: keys that are not the test issuer's.
    const googleLike = createGoogleIdTokenVerifier({
      clientId: TEST_GOOGLE_CLIENT_ID,
      keys: {
        mode: 'google',
        load: () => Promise.resolve(JSON.parse(publicKeysJson(generateFakeGoogleKeys())) as Record<string, string>),
      },
    });
    const app = await buildApp({
      config,
      logger: silentLogger,
      pool: h.pool,
      db: h.db,
      boss: h.boss,
      webDist: null,
      identity: googleLike,
    });
    try {
      const local = new TestBrowser(app);
      expect((await local.request('POST', '/api/v1/auth/google/attempts')).statusCode).toBe(403);

      const browser = new TestBrowser(app, {
        origin: 'https://coldoutbox.example.com',
        host: 'coldoutbox.example.com',
      });
      const attempt = await browser.request('POST', '/api/v1/auth/google/attempts');
      expect(attempt.statusCode).toBe(201);
      const loginCookie = ([] as string[]).concat(attempt.headers['set-cookie'] ?? []).join('\n');
      expect(loginCookie).toMatch(/^__Host-co_login_[0-9a-f]{12}=.*Secure/m);
      const { nonce } = attempt.json<{ nonce: string }>();
      const res = await browser.postCredential(mintIdToken(h.keys, syntheticIdentity('prod'), { nonce }));
      expect(res.statusCode).toBe(401);
      expect(code(res)).toBe('login_rejected');
      expect(res.headers['content-security-policy']).toContain('https://accounts.google.com/gsi/client');
      expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
      expect(res.headers['cross-origin-opener-policy']).toBe('same-origin-allow-popups');
    } finally {
      await app.close();
    }
  });
});

describe('privacy of logs', () => {
  it('keeps the values of a failed database statement out of error logs', async () => {
    const lines: string[] = [];
    const logger = createLogger({
      service: 'test',
      level: 'info',
      version: 'test',
      destination: new Writable({
        write(chunk: Buffer, _encoding, callback) {
          lines.push(chunk.toString('utf8'));
          callback();
        },
      }),
    });
    const config = loadApiConfig({ APP_ENV: 'test', LOG_LEVEL: 'info', DATABASE_URL: database.url });
    // The shape of a Drizzle query error: every parameter is in the message and in `params`.
    const failure = Object.assign(
      new Error(
        'Failed query: select * from coldoutbox.users where email = $1\nparams: leaked.person@example.com,Leaked Name',
      ),
      {
        params: ['leaked.person@example.com', 'Leaked Name'],
        cause: Object.assign(new Error('boom'), {
          detail: 'Key (email)=(leaked.person@example.com) exists.',
          code: '23505',
        }),
      },
    );
    const failingDb = { execute: () => Promise.reject(failure) } as unknown as typeof h.db;
    const app = await buildApp({ config, logger, pool: h.pool, db: failingDb, boss: h.boss, webDist: null });
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/diagnostics/runs/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`,
      });
      expect(res.statusCode).toBe(500);
      const logs = lines.join('');
      expect(logs).toContain('request failed');
      expect(logs).not.toContain('leaked.person@example.com');
      expect(logs).not.toContain('Leaked Name');
    } finally {
      await app.close();
    }
  });

  it('never logs credentials, nonces, cookies or email addresses', async () => {
    const who = syntheticIdentity('private');
    const browser = new TestBrowser(h.app);
    const nonce = await browser.startAttempt();
    const credential = mintIdToken(h.keys, who, { nonce });
    await browser.postCredential(credential);
    const token = browser.cookies.get('co_session') ?? 'missing';
    await browser.request('GET', '/api/v1/session');
    await browser.request('POST', '/api/v1/session/logout');
    // A rejected token, whose library error message would contain the token.
    await browser.startAttempt();
    await browser.postCredential(credential);

    const logs = logLines.join('');
    expect(logs).toContain('signed in');
    for (const secret of [credential, credential.split('.')[1] ?? '', nonce, token, who.email, who.sub]) {
      expect(logs).not.toContain(secret);
    }
  });
});
