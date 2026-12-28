/**
 * Helpers for mailbox tests: the provider double, the settings that point the
 * API and worker at it, and a consent flow driven the way a browser drives it
 * (start, provider redirect, callback with the browser's cookies).
 */
import { randomBytes } from 'node:crypto';
import { expect } from 'vitest';
import { mailboxOverview, type MailboxConnectResult } from '@coldoutbox/contracts';
import { createMailProviders } from '@coldoutbox/providers';
import { mailboxSettings, mailboxEnvShape, parseEnv, type MailboxSettings } from '@coldoutbox/runtime';
import { runMailboxSync, type MailboxSyncDeps } from '../../apps/worker/src/jobs/mailbox-sync.ts';
import type { TestBrowser } from './api-harness.ts';
import { silentLogger } from './db-harness.ts';
import { MailSimulator, type ConsentChoice, type SimProvider } from './mail-simulator.ts';
import type { Database, PgBoss } from './workspace.ts';

export const TEST_KEY_ID = 'k1';
export const testKeys = () => `${TEST_KEY_ID}:${randomBytes(32).toString('base64')}`;

export function mailEnv(
  sim: MailSimulator,
  keys = testKeys(),
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    MAILBOX_PROVIDERS: 'simulated',
    MAILBOX_SIMULATOR_URL: sim.url,
    MAILBOX_TOKEN_KEYS: keys,
    MAILBOX_TOKEN_KEY_ID: TEST_KEY_ID,
    ...extra,
  };
}

export function settingsFor(env: Record<string, string>): MailboxSettings {
  return mailboxSettings(parseEnv(mailboxEnvShape, env));
}

export async function startSimulator(): Promise<MailSimulator> {
  const sim = new MailSimulator();
  await sim.start();
  return sim;
}

export interface ConnectOutcome {
  result: MailboxConnectResult;
  mailboxId: string | null;
  location: string;
  /** The provider's callback URL (path and query), for replay tests. */
  callback: string;
}

/** Start consent in ColdOutbox, answer the provider's screen, and return the browser to the callback. */
export async function connectMailbox(
  browser: TestBrowser,
  workspaceId: string,
  sim: MailSimulator,
  provider: SimProvider,
  choice: ConsentChoice,
  options: { reconnectMailboxId?: string } = {},
): Promise<ConnectOutcome> {
  const start = await browser.request('POST', `/api/v1/workspaces/${workspaceId}/mailboxes/connect`, {
    payload: { provider, ...(options.reconnectMailboxId ? { reconnectMailboxId: options.reconnectMailboxId } : {}) },
  });
  expect(start.statusCode, start.body).toBe(200);
  const { authorizationUrl } = start.json<{ authorizationUrl: string }>();
  expect(authorizationUrl.startsWith(sim.url)).toBe(true);
  sim.nextConsent = choice;
  const consent = await fetch(authorizationUrl, { redirect: 'manual' });
  expect(consent.status).toBe(302);
  const back = new URL(consent.headers.get('location') ?? '');
  const callback = `${back.pathname}${back.search}`;
  return followCallback(browser, callback);
}

export async function followCallback(browser: TestBrowser, callback: string): Promise<ConnectOutcome> {
  const res = await browser.request('GET', callback);
  expect(res.statusCode, res.body).toBe(303);
  const location = res.headers.location ?? '';
  const target = new URL(location, 'http://local');
  return {
    result: (target.searchParams.get('connect') ?? 'missing') as MailboxConnectResult,
    mailboxId: target.searchParams.get('mailbox'),
    location,
    callback,
  };
}

export async function overview(browser: TestBrowser, workspaceId: string) {
  const res = await browser.request('GET', `/api/v1/workspaces/${workspaceId}/mailboxes`);
  expect(res.statusCode, res.body).toBe(200);
  return mailboxOverview.parse(res.json());
}

export function syncDeps(
  db: Database,
  boss: PgBoss,
  env: Record<string, string>,
  runBudgetMs?: number,
): MailboxSyncDeps {
  const settings = settingsFor(env);
  const providers = createMailProviders(settings);
  if (!providers) throw new Error('mail providers are off');
  return { db, boss, providers, settings, logger: silentLogger, ...(runBudgetMs ? { runBudgetMs } : {}) };
}

/** Sync until the mailbox reports nothing more to do (bounded). */
export async function syncUntilIdle(deps: MailboxSyncDeps, workspaceId: string, mailboxId: string, max = 20) {
  const outcomes: string[] = [];
  for (let i = 0; i < max; i += 1) {
    const outcome = await runMailboxSync(deps, workspaceId, mailboxId, new AbortController().signal);
    outcomes.push(outcome);
    if (outcome !== 'more') return outcomes;
  }
  throw new Error(`mailbox still had work after ${String(max)} runs: ${outcomes.join(', ')}`);
}

/** A CSV of leads at the given addresses, for the import route. */
export function leadsCsv(
  rows: { email: string; name?: string; company?: string }[],
  options: { contacted?: boolean } = {},
): string {
  // Mail sync keeps a lead's messages only after outreach to them; a 'Contacted' status records that history.
  const header = options.contacted ? 'Email,Name,Company,Status' : 'Email,Name,Company';
  const status = options.contacted ? ',Contacted' : '';
  return [header, ...rows.map((r) => `${r.email},${r.name ?? ''},${r.company ?? ''}${status}`)].join('\n');
}
