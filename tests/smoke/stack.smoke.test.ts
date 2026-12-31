import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { BUILT_API, BUILT_WORKER, startStack, type Stack } from '../support/stack.ts';
import { TEST_GOOGLE_CLIENT_ID, generateFakeGoogleKeys, publicKeysJson } from '../support/fake-google.ts';
import { startProcess, waitFor } from '../support/processes.ts';

/**
 * Production-build smoke test: the built API and worker start in isolation,
 * serve the built web app, report readiness and worker heartbeat, run a
 * synthetic job end to end, refuse unsafe configuration and stop cleanly.
 */

const PORT = Number(process.env.COLDOUTBOX_SMOKE_PORT ?? '4392');
let stack: Stack;

const get = (path: string, init?: RequestInit) => fetch(`${stack.baseUrl}${path}`, init);

beforeAll(async () => {
  stack = await startStack({ port: PORT });
}, 120_000);

afterAll(async () => {
  await stack.dispose();
});

describe('built stack', () => {
  it('is live and ready', async () => {
    expect((await get('/api/v1/health/live')).status).toBe(200);
    const ready = await get('/api/v1/health/ready');
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ready', checks: { database: 'ok', migrations: 'current' } });
  });

  it('serves the built web app with its assets and a strict content security policy', async () => {
    const page = await get('/', { headers: { accept: 'text/html' } });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    const html = await page.text();
    expect(html).toContain('<div id="root"></div>');
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!);
    expect(assets.length).toBeGreaterThanOrEqual(2);
    for (const asset of assets) {
      const res = await get(asset);
      expect(res.status, asset).toBe(200);
      expect(res.headers.get('cache-control')).toContain('immutable');
      // Read the whole body. An unread response keeps its connection busy.
      expect((await res.arrayBuffer()).byteLength, asset).toBeGreaterThan(0);
    }
  });

  it('turns sign-in off when no Google client ID is configured', async () => {
    expect(await (await get('/api/v1/auth/config')).json()).toEqual({
      signIn: 'not_configured',
      googleClientId: null,
      operatorContact: null,
    });
    const session = await get('/api/v1/session');
    expect(await session.json()).toEqual({ session: null, signedOutReason: 'signed_out' });
  });

  it('refuses changes from another origin', async () => {
    const res = await get('/api/v1/auth/google/attempts', {
      method: 'POST',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.status).toBe(403);
  });

  it('reports a live worker heartbeat through the API', async () => {
    const status = await waitFor(
      async () => {
        const body = (await (await get('/api/v1/system/status')).json()) as {
          worker: { status: string; version: string | null };
        };
        return body.worker.status === 'online' ? body : undefined;
      },
      20_000,
      'worker to report online',
    );
    expect(status.worker.version).toBe('smoke');
  });

  it('runs a synthetic job from API request to worker completion', async () => {
    const created = await get('/api/v1/diagnostics/runs', {
      method: 'POST',
      // Changes must carry the page's own origin, as a browser sends it.
      headers: { 'content-type': 'application/json', origin: stack.baseUrl },
      body: JSON.stringify({ requestKey: `smoke-${randomUUID()}` }),
    });
    expect(created.status).toBe(202);
    const { id } = (await created.json()) as { id: string };
    const done = await waitFor(
      async () => {
        const run = (await (await get(`/api/v1/diagnostics/runs/${id}`)).json()) as {
          effectCount: number;
          job: { state: string } | null;
        };
        return run.job?.state === 'completed' ? run : undefined;
      },
      20_000,
      'synthetic job to complete',
    );
    expect(done.effectCount).toBe(1);
  });

  it('stops both processes cleanly and records the worker stop', async () => {
    // Regression: a client that never finishes its request used to hold the API's
    // graceful close open until the shutdown budget ran out (exit code 1).
    const stalled = connect({ host: '127.0.0.1', port: PORT });
    await new Promise<void>((resolve, reject) => {
      stalled.once('connect', () => {
        resolve();
      });
      stalled.once('error', reject);
    });
    stalled.write('GET /api/v1/health/live HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    stalled.on('error', () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const started = Date.now();
    const codes = await stack.stop('signal');
    stalled.destroy();
    expect(codes, `api output:\n${stack.api.output()}\nworker output:\n${stack.worker.output()}`).toEqual({
      api: 0,
      worker: 0,
    });
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(stack.api.output()).toContain('closing HTTP connections that did not finish in time');
    expect(stack.worker.output()).toContain('worker stopped');
    expect(stack.api.output()).toContain('shutdown finished');
    await expect(fetch(`${stack.baseUrl}/api/v1/health/live`)).rejects.toThrow();

    const client = new pg.Client({ connectionString: stack.database.url });
    await client.connect();
    try {
      const { rows } = await client.query<{ stopped: boolean }>(
        `select stopped_at is not null as stopped from coldoutbox.service_heartbeats order by last_seen_at desc limit 1`,
      );
      expect(rows[0]?.stopped).toBe(true);
    } finally {
      await client.end();
    }
  });
});

describe('unsafe configuration', () => {
  const run = async (entry: string, env: Record<string, string>) => {
    const started = startProcess({ entry, env });
    return { code: await started.exited, output: started.output() };
  };

  it.each([BUILT_API, BUILT_WORKER])('%s refuses to start without APP_ENV', async (entry) => {
    const { code, output } = await run(entry, { DATABASE_URL: 'postgres://app:Sm0keSecretValue99@127.0.0.1:1/db' });
    expect(code).toBe(2);
    expect(output).toContain('APP_ENV');
    expect(output).not.toContain('Sm0keSecretValue99');
  });

  it.each([BUILT_API, BUILT_WORKER])('%s refuses a placeholder database password in production', async (entry) => {
    const { code, output } = await run(entry, {
      APP_ENV: 'production',
      DATABASE_URL: 'postgres://coldoutbox_app:replace-with-generated-value@127.0.0.1:1/coldoutbox',
    });
    expect(code).toBe(2);
    expect(output).toContain('placeholder');
    expect(output).not.toContain('replace-with-generated-value');
  });

  it('the API refuses test sign-in keys in production, so fake login cannot reach a production build', async () => {
    const { code, output } = await run(BUILT_API, {
      APP_ENV: 'production',
      DATABASE_URL: 'postgres://coldoutbox_app:a-strong-production-password@127.0.0.1:1/coldoutbox',
      PUBLIC_ORIGIN: 'https://coldoutbox.example.com',
      GOOGLE_CLIENT_ID: TEST_GOOGLE_CLIENT_ID,
      AUTH_TEST_IDP_KEYS: publicKeysJson(generateFakeGoogleKeys()),
    });
    expect(code).toBe(2);
    expect(output).toContain('AUTH_TEST_IDP_KEYS');
    expect(output).not.toContain('a-strong-production-password');
  });

  it('the API refuses to start in production without an https PUBLIC_ORIGIN', async () => {
    const { code, output } = await run(BUILT_API, {
      APP_ENV: 'production',
      DATABASE_URL: 'postgres://coldoutbox_app:a-strong-production-password@127.0.0.1:1/coldoutbox',
    });
    expect(code).toBe(2);
    expect(output).toContain('PUBLIC_ORIGIN');
  });
});
