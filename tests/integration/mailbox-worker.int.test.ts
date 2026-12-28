/**
 * The real worker process loop for mailboxes: connecting queues a first sync,
 * the scheduler keeps mailboxes current, "Sync now" runs one at once, and a
 * revoked authorization found by the worker stops the mailbox. Simulated
 * providers are refused in production.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { conversationPage } from '@coldoutbox/contracts';
import { loadWorkerConfig } from '../../apps/worker/src/config.ts';
import { loadApiConfig } from '../../apps/api/src/config.ts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { importFile, launchWorker } from '../support/leads-harness.ts';
import { connectMailbox, leadsCsv, mailEnv, overview, startSimulator, testKeys } from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;
let sim: MailSimulator;
let env: Record<string, string>;

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met in time: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  env = mailEnv(sim, testKeys(), { MAILBOX_SYNC_MINUTES: '60' });
  h = await apiHarness(database.url, { env });
  worker = await launchWorker(database.url, { ...env, MAILBOX_SCHEDULER_SECONDS: '1' });
});

afterAll(async () => {
  await worker.stop(10_000);
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('the worker', () => {
  it('syncs a new connection, runs Sync now, and stops a revoked mailbox', async () => {
    const who = syntheticIdentity('worker-owner');
    const browser = new TestBrowser(h.app);
    const ws = (await browser.signIn(h.keys, who)).activeWorkspaceId ?? '';
    await importFile(browser, ws, leadsCsv([{ email: 'rae@client.test', name: 'Rae Lead' }], { contacted: true }), {
      sourceName: 'Synthetic',
    });
    sim.addMailbox('microsoft', 'loop@gamma.test');
    sim.deliver('loop@gamma.test', { from: { address: 'rae@client.test' }, subject: 'First', text: 'one' });
    const out = await connectMailbox(browser, ws, sim, 'microsoft', { account: 'loop@gamma.test' });
    const id = out.mailboxId ?? '';
    const list = async () =>
      conversationPage.parse((await browser.request('GET', `/api/v1/workspaces/${ws}/inbox/conversations`)).json());
    await until(list, (p) => p.conversations.length === 1);
    // The run records its success after its last page is saved.
    const synced = await until(
      () => overview(browser, ws),
      (v) => v.domains[0]?.mailboxes[0]?.sync.lastSuccessAt !== null,
    );
    expect(synced.domains[0]?.mailboxes[0]?.sync.syncing).toBe(false);

    // The next scheduled sync is an hour away; Sync now runs one at once.
    sim.deliver('loop@gamma.test', { from: { address: 'rae@client.test' }, subject: 'Second', text: 'two' });
    const now = await browser.request('POST', `/api/v1/workspaces/${ws}/mailboxes/${id}/sync`);
    expect(now.statusCode).toBe(204);
    await until(list, (p) => p.conversations.length === 2);

    sim.revoke('loop@gamma.test');
    sim.expireAccessTokens();
    await browser.request('POST', `/api/v1/workspaces/${ws}/mailboxes/${id}/sync`);
    const lost = await until(
      () => overview(browser, ws),
      (v) => v.domains[0]?.mailboxes[0]?.status === 'reconnect_required',
    );
    expect(lost.domains[0]?.mailboxes[0]?.statusText).toMatch(/Reconnect/);
    const again = await browser.request('POST', `/api/v1/workspaces/${ws}/mailboxes/${id}/sync`);
    expect(again.statusCode).toBe(409);
  });

  it('refuses simulated providers and weak key settings at start-up', () => {
    const base = { DATABASE_URL: database.url, LOG_LEVEL: 'silent' };
    expect(() => loadWorkerConfig({ ...base, APP_ENV: 'production', ...env })).toThrow(
      /simulated providers are refused/,
    );
    expect(() => loadApiConfig({ ...base, APP_ENV: 'test', ...env, MAILBOX_TOKEN_KEYS: 'k1:short' })).toThrow(
      /32 random bytes/,
    );
    expect(() => loadApiConfig({ ...base, APP_ENV: 'test', ...env, MAILBOX_TOKEN_KEY_ID: 'k9' })).toThrow(
      /MAILBOX_TOKEN_KEY_ID/,
    );
    expect(() =>
      loadApiConfig({
        ...base,
        APP_ENV: 'test',
        MAILBOX_PROVIDERS: 'live',
        MAILBOX_TOKEN_KEYS: env.MAILBOX_TOKEN_KEYS ?? '',
        MAILBOX_TOKEN_KEY_ID: 'k1',
      }),
    ).toThrow(/at least one provider/);
    expect(() =>
      loadApiConfig({
        ...base,
        APP_ENV: 'test',
        ...env,
        MAILBOX_SIMULATOR_URL: 'http://simulator.example.com:4399',
      }),
    ).toThrow(/loopback/);
  });
});
