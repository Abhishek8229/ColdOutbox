/**
 * In-process API for integration tests, plus a small "browser" that keeps
 * cookies, sends the same-origin headers a real page sends, and signs in
 * through the full Google flow with the local test issuer.
 */
import pg from 'pg';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { buildApp, type ApiApp } from '../../apps/api/src/app.ts';
import { loadApiConfig } from '../../apps/api/src/config.ts';
import { createBoss, createDatabase, createPool, type Database, type Logger, type PgBoss } from './workspace.ts';
import { silentLogger } from './db-harness.ts';
import {
  TEST_GOOGLE_CLIENT_ID,
  generateFakeGoogleKeys,
  mintIdToken,
  publicKeysJson,
  type FakeGoogleKeys,
  type MintOptions,
  type SyntheticIdentity,
} from './fake-google.ts';

export const TEST_HOST = '127.0.0.1:4310';
export const TEST_ORIGIN = `http://${TEST_HOST}`;

export interface ApiHarness {
  app: ApiApp;
  pool: pg.Pool;
  db: Database;
  boss: PgBoss;
  keys: FakeGoogleKeys;
  close(): Promise<void>;
}

export async function apiHarness(
  url: string,
  options: { env?: Record<string, string>; keys?: FakeGoogleKeys; logger?: Logger } = {},
): Promise<ApiHarness> {
  const keys = options.keys ?? generateFakeGoogleKeys();
  const config = loadApiConfig({
    APP_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: url,
    GOOGLE_CLIENT_ID: TEST_GOOGLE_CLIENT_ID,
    AUTH_TEST_IDP_KEYS: publicKeysJson(keys),
    AUTH_RATE_LIMIT_PER_MINUTE: '1000',
    API_RATE_LIMIT_PER_MINUTE: '10000',
    ...options.env,
  });
  const logger = options.logger ?? silentLogger;
  const pool = createPool({ connectionString: url, max: 6, applicationName: 'test', logger });
  const db = createDatabase(pool);
  const boss = createBoss({ connectionString: url, role: 'api', logger, max: 2 });
  await boss.start();
  const app = await buildApp({ config, logger, pool, db, boss, webDist: null });
  return {
    app,
    pool,
    db,
    boss,
    keys,
    async close() {
      await app.close();
      await boss.stop({ graceful: false });
      await pool.end();
    },
  };
}

export interface SignedIn {
  userId: string;
  csrfToken: string;
  activeWorkspaceId: string | null;
  body: Record<string, unknown>;
}

/** Cookie jar plus same-origin headers, like one browser profile. */
export class TestBrowser {
  readonly cookies = new Map<string, string>();
  csrfToken: string | null = null;
  readonly app: ApiApp;
  readonly origin: string;
  readonly host: string;
  /** The client address the API sees (S08 trial network checks). Defaults to the injector's 127.0.0.1. */
  remoteAddress: string | undefined;

  constructor(app: ApiApp, options: { origin?: string; host?: string; remoteAddress?: string } = {}) {
    this.app = app;
    this.remoteAddress = options.remoteAddress;
    this.origin = options.origin ?? TEST_ORIGIN;
    this.host = options.host ?? TEST_HOST;
  }

  cookieHeader(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  async request(
    method: InjectOptions['method'],
    url: string,
    options: { payload?: unknown; headers?: Record<string, string>; csrf?: boolean } = {},
  ): Promise<LightMyRequestResponse> {
    const unsafe = !['GET', 'HEAD'].includes(String(method).toUpperCase());
    const headers: Record<string, string> = {
      host: this.host,
      ...(this.cookies.size ? { cookie: this.cookieHeader() } : {}),
    };
    if (unsafe) {
      headers.origin = this.origin;
      headers['sec-fetch-site'] = 'same-origin';
      if (options.csrf !== false && this.csrfToken) headers['x-csrf-token'] = this.csrfToken;
    }
    const res = await this.app.inject({
      method,
      url,
      headers: { ...headers, ...options.headers },
      ...(this.remoteAddress ? { remoteAddress: this.remoteAddress } : {}),
      ...(options.payload === undefined ? {} : { payload: options.payload as InjectOptions['payload'] }),
    });
    for (const cookie of res.cookies as { name: string; value: string; maxAge?: number; expires?: Date }[]) {
      const cleared =
        cookie.value === '' || cookie.maxAge === 0 || (cookie.expires && cookie.expires.getTime() <= Date.now());
      if (cleared) this.cookies.delete(cookie.name);
      else this.cookies.set(cookie.name, cookie.value);
    }
    return res;
  }

  async startAttempt(): Promise<string> {
    const res = await this.request('POST', '/api/v1/auth/google/attempts');
    if (res.statusCode !== 201) throw new Error(`attempt failed ${String(res.statusCode)} ${res.body}`);
    return res.json<{ nonce: string }>().nonce;
  }

  async postCredential(credential: string, deferWorkspace = false): Promise<LightMyRequestResponse> {
    const res = await this.request('POST', '/api/v1/auth/google/session', { payload: { credential, deferWorkspace } });
    if (res.statusCode === 200) this.csrfToken = res.json<{ csrfToken: string }>().csrfToken;
    return res;
  }

  /** Full flow: nonce, token minted by the test issuer, verified sign-in. */
  async signIn(
    keys: FakeGoogleKeys,
    who: SyntheticIdentity,
    options: { deferWorkspace?: boolean; mint?: Omit<MintOptions, 'nonce'> } = {},
  ): Promise<SignedIn> {
    const nonce = await this.startAttempt();
    const res = await this.postCredential(mintIdToken(keys, who, { nonce, ...options.mint }), options.deferWorkspace);
    if (res.statusCode !== 200) throw new Error(`sign-in failed ${String(res.statusCode)} ${res.body}`);
    const body = res.json<{ user: { id: string }; csrfToken: string; activeWorkspaceId: string | null }>();
    return { userId: body.user.id, csrfToken: body.csrfToken, activeWorkspaceId: body.activeWorkspaceId, body };
  }
}

/** Superuser connection to a test database, for arranging time and checking raw rows. Bypasses row security. */
export async function adminQuery<T extends pg.QueryResultRow>(
  adminUrl: string,
  database: string,
  text: string,
  values: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await client.query<T>(text, values);
  } finally {
    await client.end();
  }
}

/** Compose asks for a basis before first contact; tests attest a synthetic one when the preview asks. */
export const attest = (preview: { contactBasis?: { required: boolean } | null }) =>
  preview.contactBasis?.required ? { permission: { basis: 'requested', reference: 'Synthetic test evidence' } } : {};
