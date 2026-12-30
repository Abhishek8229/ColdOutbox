import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { buildApp, type ApiApp } from '../../apps/api/src/app.ts';
import { loadApiConfig } from '../../apps/api/src/config.ts';
import { diagnosticRun, diagnosticRunList, errorBody, readyResponse, systemStatus } from '@coldoutbox/contracts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import {
  createBoss,
  createDatabase,
  createPool,
  readMigrationJournal,
  recordHeartbeat,
  type Database,
  type PgBoss,
} from '../support/workspace.ts';

const cluster = inject('testCluster');

interface Harness {
  app: ApiApp;
  pool: pg.Pool;
  db: Database;
  boss: PgBoss;
  close(): Promise<void>;
}

async function harness(
  url: string,
  options: { appEnv?: string; webDist?: string | null; boss?: PgBoss } = {},
): Promise<Harness> {
  const config = loadApiConfig({ APP_ENV: options.appEnv ?? 'test', LOG_LEVEL: 'silent', DATABASE_URL: url });
  const pool = createPool({ connectionString: url, max: 4, applicationName: 'test', logger: silentLogger });
  const db = createDatabase(pool);
  const boss = options.boss ?? createBoss({ connectionString: url, role: 'api', logger: silentLogger, max: 3 });
  if (!options.boss) await boss.start();
  const app = await buildApp({ config, logger: silentLogger, pool, db, boss, webDist: options.webDist ?? null });
  return {
    app,
    pool,
    db,
    boss,
    async close() {
      await app.close();
      if (!options.boss) await boss.stop({ graceful: false });
      await pool.end();
    },
  };
}

const requestKey = () => `api-${randomUUID()}`;
/** Changes must carry the page's own origin. Injected requests use Host localhost:80. */
const sameOrigin = { origin: 'http://localhost:80' };

let database: TestDatabase;
let h: Harness;

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await harness(database.url);
});

afterAll(async () => {
  await h.close();
  await database.drop();
});

describe('health', () => {
  it('reports liveness', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/health/live' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('reports ready when the database is reachable and migrations are current', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/health/ready' });
    expect(res.statusCode).toBe(200);
    expect(readyResponse.parse(res.json())).toEqual({
      status: 'ready',
      checks: { database: 'ok', migrations: 'current' },
    });
  });

  it('reports not ready while migrations are pending', async () => {
    const empty = await createTestDatabase(cluster, { migrated: false });
    const pool = createPool({ connectionString: empty.url, max: 2, applicationName: 'test', logger: silentLogger });
    const fakeBoss = {} as unknown as PgBoss;
    const config = loadApiConfig({ APP_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: empty.url });
    const app = await buildApp({
      config,
      logger: silentLogger,
      pool,
      db: createDatabase(pool),
      boss: fakeBoss,
      webDist: null,
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/health/ready' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: 'not-ready', checks: { database: 'ok', migrations: 'pending' } });
    } finally {
      await app.close();
      await pool.end();
      await empty.drop();
    }
  });

  it('reports not ready, without details, when the database is unreachable', async () => {
    const unreachable = 'postgres://nobody:nothing@127.0.0.1:1/none';
    const pool = createPool({ connectionString: unreachable, max: 1, applicationName: 'test', logger: silentLogger });
    const config = loadApiConfig({ APP_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: unreachable });
    const app = await buildApp({
      config,
      logger: silentLogger,
      pool,
      db: createDatabase(pool),
      boss: {} as unknown as PgBoss,
      webDist: null,
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/health/ready' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: 'not-ready', checks: { database: 'unavailable', migrations: 'unknown' } });

      const status = systemStatus.parse((await app.inject({ method: 'GET', url: '/api/v1/system/status' })).json());
      expect(status.database).toEqual({ status: 'unavailable', latencyMs: null, serverVersion: null });
      expect(status.worker.status).toBe('unknown');
      expect(status.queue.status).toBe('unknown');
    } finally {
      await app.close();
      await pool.end();
    }
  });
});

describe('development status', () => {
  it('describes the real state of each component', async () => {
    const before = systemStatus.parse((await h.app.inject({ method: 'GET', url: '/api/v1/system/status' })).json());
    expect(before).toMatchObject({
      environment: 'test',
      api: { status: 'ok', nodeVersion: process.versions.node },
      database: { status: 'ok' },
      migrations: {
        status: 'current',
        applied: readMigrationJournal().length,
        expected: readMigrationJournal().length,
      },
      worker: { status: 'never-seen', lastSeenAt: null },
      queue: { name: 'diagnostic-run', status: 'ok' },
    });
    expect(before.database.serverVersion).toMatch(/^18\./);

    await recordHeartbeat(h.db, { instanceId: randomUUID(), service: 'worker', version: 'test-worker' });
    const after = systemStatus.parse((await h.app.inject({ method: 'GET', url: '/api/v1/system/status' })).json());
    expect(after.worker).toMatchObject({ status: 'online', version: 'test-worker' });
  });
});

describe('diagnostic runs', () => {
  it('queues a run (202), returns it again for the same key (200) and lists it', async () => {
    const key = requestKey();
    const first = await h.app.inject({
      method: 'POST',
      url: '/api/v1/diagnostics/runs',
      headers: sameOrigin,
      payload: { requestKey: key },
    });
    expect(first.statusCode).toBe(202);
    const run = diagnosticRun.parse(first.json());
    expect(run).toMatchObject({
      outcome: 'succeed',
      holdMs: 0,
      status: 'queued',
      effectCount: 0,
      job: { state: 'created', retryCount: 0 },
    });

    const again = await h.app.inject({
      method: 'POST',
      url: '/api/v1/diagnostics/runs',
      headers: sameOrigin,
      payload: { requestKey: key },
    });
    expect(again.statusCode).toBe(200);
    expect(diagnosticRun.parse(again.json()).id).toBe(run.id);

    const byId = await h.app.inject({ method: 'GET', url: `/api/v1/diagnostics/runs/${run.id}` });
    expect(diagnosticRun.parse(byId.json()).id).toBe(run.id);

    const list = diagnosticRunList.parse(
      (await h.app.inject({ method: 'GET', url: '/api/v1/diagnostics/runs' })).json(),
    );
    expect(list.runs.map((r) => r.id)).toContain(run.id);
  });

  it('rejects a reused key with different settings (409)', async () => {
    const key = requestKey();
    await h.app.inject({
      method: 'POST',
      url: '/api/v1/diagnostics/runs',
      headers: sameOrigin,
      payload: { requestKey: key },
    });
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/diagnostics/runs',
      headers: sameOrigin,
      payload: { requestKey: key, outcome: 'fail' },
    });
    expect(res.statusCode).toBe(409);
    expect(errorBody.parse(res.json()).error.code).toBe('request_key_conflict');
  });

  it.each([
    ['a missing key', {}],
    ['a short key', { requestKey: 'short' }],
    ['a key with unsafe characters', { requestKey: 'has spaces and ;' }],
    ['an unknown outcome', { requestKey: requestKey(), outcome: 'explode' }],
    ['a hold beyond the limit', { requestKey: requestKey(), holdMs: 30_001 }],
    ['a string hold', { requestKey: requestKey(), holdMs: '100' }],
  ])('rejects %s with 422', async (_label, payload) => {
    const res = await h.app.inject({ method: 'POST', url: '/api/v1/diagnostics/runs', headers: sameOrigin, payload });
    expect(res.statusCode).toBe(422);
    expect(errorBody.parse(res.json()).error.code).toBe('invalid_request');
  });

  it('rejects an oversized body', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/diagnostics/runs',
      headers: sameOrigin,
      payload: { requestKey: requestKey(), pad: 'x'.repeat(20_000) },
    });
    expect(res.statusCode).toBe(413);
  });

  it('returns 404 for an unknown run and 422 for a malformed ID', async () => {
    expect((await h.app.inject({ method: 'GET', url: `/api/v1/diagnostics/runs/${randomUUID()}` })).statusCode).toBe(
      404,
    );
    expect((await h.app.inject({ method: 'GET', url: '/api/v1/diagnostics/runs/not-a-uuid' })).statusCode).toBe(422);
  });
});

describe('errors and headers', () => {
  it('hides internal error details from clients', async () => {
    // The run view no longer calls pg-boss, so the failure is injected at the database layer.
    const config = loadApiConfig({ APP_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: database.url });
    const failingDb = {
      execute: () => Promise.reject(new Error('internal detail postgres://u:SuperSecret1@db/app')),
    } as unknown as Database;
    const app = await buildApp({
      config,
      logger: silentLogger,
      pool: h.pool,
      db: failingDb,
      boss: h.boss,
      webDist: null,
    });
    try {
      const res = await app.inject({ method: 'GET', url: `/api/v1/diagnostics/runs/${randomUUID()}` });
      expect(res.statusCode).toBe(500);
      const body = errorBody.parse(res.json());
      expect(body.error.code).toBe('internal_error');
      expect(res.body).not.toContain('SuperSecret1');
      expect(res.body).not.toContain('internal detail');
      expect(body.error.requestId).toBe(res.headers['x-request-id']);
    } finally {
      await app.close();
    }
  });

  it('sets security headers and never caches API responses', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/v1/health/live',
      headers: { 'x-request-id': 'spoofed' },
    });
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    // Google Identity Services needs the origin as referrer (no-referrer-when-downgrade over http://localhost).
    expect(res.headers['referrer-policy']).toBe('no-referrer-when-downgrade');
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin-allow-popups');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers['x-request-id']).not.toBe('spoofed');
  });

  it('returns JSON 404 for unknown API routes', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/nope', headers: { accept: 'text/html' } });
    expect(res.statusCode).toBe(404);
    expect(errorBody.parse(res.json()).error.code).toBe('not_found');
  });
});

describe('diagnostics exposure', () => {
  it('rejects diagnostics requests whose Host is not loopback (DNS rebinding)', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/v1/system/status',
      headers: { host: 'rebind.example.com:4310' },
    });
    expect(res.statusCode).toBe(403);
    expect(errorBody.parse(res.json()).error.code).toBe('forbidden_host');
    const post = await h.app.inject({
      method: 'POST',
      url: '/api/v1/diagnostics/runs',
      headers: { host: 'rebind.example.com' },
      payload: { requestKey: requestKey() },
    });
    expect(post.statusCode).toBe(403);
    // Health checks are not affected.
    expect(
      (await h.app.inject({ method: 'GET', url: '/api/v1/health/live', headers: { host: 'rebind.example.com' } }))
        .statusCode,
    ).toBe(200);
  });

  it('does not register diagnostics when the API listens beyond loopback', async () => {
    const config = loadApiConfig({
      APP_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: database.url,
      API_HOST: '0.0.0.0',
    });
    const app = await buildApp({ config, logger: silentLogger, pool: h.pool, db: h.db, boss: h.boss, webDist: null });
    try {
      expect((await app.inject({ method: 'GET', url: '/api/v1/system/status' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/api/v1/health/live' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe('production mode', () => {
  it('serves health checks but no development diagnostics', async () => {
    const strongUrl = new URL(database.url);
    const config = loadApiConfig({
      APP_ENV: 'production',
      LOG_LEVEL: 'silent',
      DATABASE_URL: strongUrl.toString(),
      PUBLIC_ORIGIN: 'https://coldoutbox.example.com',
    });
    const app = await buildApp({ config, logger: silentLogger, pool: h.pool, db: h.db, boss: h.boss, webDist: null });
    try {
      expect((await app.inject({ method: 'GET', url: '/api/v1/health/live' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/v1/system/status' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/api/v1/diagnostics/runs' })).statusCode).toBe(404);
      const post = await app.inject({
        method: 'POST',
        url: '/api/v1/diagnostics/runs',
        headers: { origin: 'https://coldoutbox.example.com' },
        payload: { requestKey: requestKey() },
      });
      expect(post.statusCode).toBe(404);
      expect(
        (await app.inject({ method: 'GET', url: '/api/v1/health/live' })).headers['strict-transport-security'],
      ).toContain('max-age=');
    } finally {
      await app.close();
    }
  });
});

describe('web app serving', () => {
  it('serves index.html for app routes and keeps API 404s as JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coldoutbox-web-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>ColdOutbox test shell</title>');
    // Static routes are registered for files present at start-up, so create every file first.
    writeFileSync(join(dir, 'file.txt'), 'abc');
    const local = await harness(database.url, { webDist: dir });
    try {
      const home = await local.app.inject({ method: 'GET', url: '/', headers: { accept: 'text/html' } });
      expect(home.statusCode).toBe(200);
      expect(home.body).toContain('ColdOutbox test shell');

      const deep = await local.app.inject({
        method: 'GET',
        url: '/some/client/route',
        headers: { accept: 'text/html' },
      });
      expect(deep.statusCode).toBe(200);
      expect(deep.headers['cache-control']).toBe('no-cache');
      expect(deep.body).toContain('ColdOutbox test shell');

      // The public policy pages answer clients that do not ask for HTML, such as link checkers.
      for (const url of ['/privacy', '/terms'])
        for (const method of ['GET', 'HEAD'] as const) {
          const policy = await local.app.inject({ method, url, headers: { accept: '*/*' } });
          expect(policy.statusCode).toBe(200);
          expect(policy.headers['content-type']).toContain('text/html');
          expect(policy.headers['cache-control']).toBe('no-cache');
        }

      const api = await local.app.inject({ method: 'GET', url: '/api/v1/unknown', headers: { accept: 'text/html' } });
      expect(api.statusCode).toBe(404);
      expect(api.headers['content-type']).toContain('application/json');

      const asset = await local.app.inject({ method: 'GET', url: '/missing.js' });
      expect(asset.statusCode).toBe(404);

      // Regression: a range error from static serving has no error code and used to crash the handler.
      const range = await local.app.inject({ method: 'GET', url: '/file.txt', headers: { range: 'bytes=999999999-' } });
      expect(range.statusCode).toBe(416);
      expect(errorBody.parse(range.json()).error).toMatchObject({ code: 'request_error' });
    } finally {
      await local.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
