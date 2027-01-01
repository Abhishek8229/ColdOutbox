/**
 * S09 capacity rehearsal (ARCHITECTURE.md, "Reproducible performance and
 * recovery rehearsal") on real PostgreSQL with synthetic data only:
 * - the import boundary: 25,000 rows accepted for review, 25,001 refused clearly;
 * - 12,000 generated rows imported into one workspace while a second
 *   workspace imports and reads, with the second workspace's warmed read
 *   times, memory, CPU, queue backlog and database growth recorded;
 * - a campaign over those 12,000 contacts with two follow-ups across nine
 *   synthetic mailboxes, checked and planned as a launch would plan it
 *   (36,000 possible steps) without creating any message, job, reservation or
 *   counter.
 * Measurements are printed as one `S09-REHEARSAL` line for PROGRESS.md. The
 * ceilings are generous; they catch a regression, not a tuning target. The
 * stop, crash, two-worker, trial and payment races are covered by
 * dispatch.int.test.ts and billing.int.test.ts, and restore by
 * s09-operations.int.test.ts.
 */
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { campaignChecks, campaignDetail, scheduleLoad, type CampaignDetail } from '@coldoutbox/contracts';
import { normalizeSettings, planLaunchTimes, sharedByDate } from '@coldoutbox/core';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { leadFile } from '../support/lead-fixtures.ts';
import {
  confirm,
  importFile,
  launchWorker,
  preview,
  queryLeads,
  upload,
  uploadOk,
  waitForImport,
} from '../support/leads-harness.ts';
import { createLogger } from '../support/workspace.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

async function signIn(label: string) {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
};

const dbBytes = async () =>
  Number((await admin<{ n: string }>(`select pg_database_size(current_database())::text as n`))[0]?.n ?? 0);

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url, { logger: createLogger({ service: 'test', level: 'error', version: 'test' }) });
  worker = await launchWorker(database.url);
});

afterAll(async () => {
  await worker.stop(10_000);
  await h.close();
  await database.drop();
});

describe('S09 capacity rehearsal', () => {
  it('stays within bounds for 12,000 contacts, nine mailboxes and 36,000 planned steps', async () => {
    const a = await signIn('rehearsal-a');
    const b = await signIn('rehearsal-b');
    const results: Record<string, unknown> = {};

    // The configured import boundary (IMPORT_MAX_ROWS, default 25,000).
    let t = performance.now();
    const atLimit = await uploadOk(a.browser, a.ws, leadFile(25_000, 'supplier', { seed: 21 }).text, 'limit.csv');
    expect((await preview(a.browser, a.ws, atLimit.id)).counts?.rows).toBe(25_000);
    results.boundary25000Ms = Math.round(performance.now() - t);
    const over = await upload(a.browser, a.ws, leadFile(25_001, 'supplier', { seed: 22 }).text, 'over.csv');
    expect(over.statusCode, over.body).toBe(422);
    expect(over.body).toMatch(/25,000|25000/);
    await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/imports/${atLimit.id}/cancel`, { payload: {} });

    // Workspace B has its own leads and keeps reading while A imports 12,000.
    await importFile(b.browser, b.ws, leadFile(2_000, 'campaign', { seed: 5 }).text, { name: 'b.csv' });
    for (let i = 0; i < 10; i += 1) await queryLeads(b.browser, b.ws, { search: 'org', pageSize: 50 }); // warm
    const file = leadFile(12_000, 'campaign', { seed: 13 });
    const sizeBefore = await dbBytes();
    const memory: number[] = [];
    const queue: number[] = [];
    const sampler = setInterval(() => memory.push(process.memoryUsage().rss), 100);
    const cpuBefore = process.cpuUsage();
    t = performance.now();
    const uploaded = await uploadOk(a.browser, a.ws, file.text, 'contacts-12000.csv');
    const p = await preview(a.browser, a.ws, uploaded.id);
    results.previewMs = Math.round(performance.now() - t);
    expect(p.counts?.created).toBe(file.distinct);
    expect((await confirm(a.browser, a.ws, uploaded)).statusCode).toBe(202);
    const state = { importing: true };
    const done = waitForImport(a.browser, a.ws, uploaded.id).finally(() => {
      state.importing = false;
    });
    const reads: number[] = [];
    let duringImport = 0;
    while (state.importing || reads.length < 100) {
      const s = performance.now();
      const during = state.importing;
      await queryLeads(b.browser, b.ws, { search: 'org', sort: 'company', pageSize: 50 });
      reads.push(performance.now() - s);
      if (during) duringImport += 1;
      if (reads.length % 10 === 0) {
        const [backlog] = await admin<{ n: number }>(
          `select count(*)::int as n from pgboss.job where state in ('created', 'retry', 'active')`,
        );
        queue.push(backlog?.n ?? 0);
      }
      if (reads.length > 1_000) break;
    }
    const imported = await done;
    results.importMs = Math.round(performance.now() - t);
    clearInterval(sampler);
    const cpu = process.cpuUsage(cpuBefore);
    expect(imported.status).toBe('completed');
    expect(imported.summary?.created).toBe(file.distinct);
    results.secondWorkspaceReads = reads.length;
    results.secondWorkspaceReadsDuringImport = duringImport;
    results.secondWorkspaceP95Ms = Math.round(percentile(reads, 95));
    results.secondWorkspaceP50Ms = Math.round(percentile(reads, 50));
    results.peakRssMiB = Math.round(Math.max(...memory) / 1_048_576);
    results.cpuSeconds = Number(((cpu.user + cpu.system) / 1e6).toFixed(1));
    results.maxQueueBacklog = Math.max(0, ...queue);
    results.databaseGrowthMiB = Number((((await dbBytes()) - sizeBefore) / 1_048_576).toFixed(1));
    expect(percentile(reads, 95)).toBeLessThan(2_000);

    // Nine synthetic mailboxes and a campaign with two follow-ups over every imported contact.
    const boxes = await admin<{ id: string }>(
      `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated)
       select $1, 'google', 'sender' || n || '@sending.example.com', 'sender' || n || '@sending.example.com',
              'sending.example.com', $2, true from generate_series(1, 9) n returning id`,
      [a.ws, a.userId],
    );
    expect(boxes).toHaveLength(9);
    const list = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/lists`, { payload: { name: 'Everyone' } });
    expect(list.statusCode, list.body).toBe(201);
    const listId = list.json<{ id: string }>().id;
    const selection = { kind: 'filter', filter: {} };
    const action = { type: 'add_to_list', listId };
    const bp = (
      await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/leads/bulk/preview`, {
        payload: { selection, action },
      })
    ).json<{ matched: number; selectionKey: string }>();
    const added = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/leads/bulk`, {
      payload: { selection, action, expectedMatched: bp.matched, selectionKey: bp.selectionKey },
    });
    expect(added.statusCode, added.body).toBe(200);

    const created = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/campaigns`, {
      payload: { name: 'Rehearsal' },
    });
    expect(created.statusCode, created.body).toBe(201);
    let detail: CampaignDetail = campaignDetail.parse(created.json());
    t = performance.now();
    const enrolled = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/campaigns/${detail.id}/audience`, {
      payload: { expectedRevision: detail.revision, listIds: [listId] },
    });
    results.enroll12000Ms = Math.round(performance.now() - t);
    expect(enrolled.statusCode, enrolled.body).toBe(200);
    detail = campaignDetail.parse(
      (await a.browser.request('GET', `/api/v1/workspaces/${a.ws}/campaigns/${detail.id}`)).json(),
    );
    const settings = structuredClone(detail.settings);
    settings.senders.mailboxIds = boxes.map((x) => x.id);
    settings.sequence.followUps = 2;
    settings.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a short note.' };
    settings.sequence.followUp1 = { subject: '', body: 'Following up on my note.', delayDays: 3 };
    settings.sequence.followUp2 = { subject: '', body: 'One last note.', delayDays: 4 };
    settings.sequence.signature = 'Sam\nReply stop and I will not write again.';
    settings.schedule.startDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const saved = await a.browser.request('PUT', `/api/v1/workspaces/${a.ws}/campaigns/${detail.id}`, {
      payload: { expectedRevision: detail.revision, name: detail.name, settings },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    detail = campaignDetail.parse(saved.json());
    expect(detail.audienceCount).toBe(file.distinct);

    // Synthetic permission evidence for everyone, so the plan covers every possible step.
    t = performance.now();
    const permitted = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/campaigns/${detail.id}/permissions`, {
      payload: {
        allMissing: true,
        audienceDigest: (
          await a.browser.request('GET', `/api/v1/workspaces/${a.ws}/campaigns/${detail.id}/checks`)
        ).json<{ permissionTargets: { digest: string } }>().permissionTargets.digest,
        basis: 'assessed',
        reference: 'Synthetic rehearsal evidence',
      },
    });
    results.permissions12000Ms = Math.round(performance.now() - t);
    expect(permitted.statusCode, permitted.body).toBe(200);

    const counts = async () =>
      admin<{ intents: number; jobs: number; claims: number }>(
        `select (select count(*)::int from coldoutbox.send_intents) as intents,
                (select count(*)::int from pgboss.job where name not in ('domain-checks', 'lead-import')) as jobs,
                (select count(*)::int from coldoutbox.outreach_claims) as claims`,
      );
    const before = await counts();
    t = performance.now();
    const checked = await a.browser.request('GET', `/api/v1/workspaces/${a.ws}/campaigns/${detail.id}/checks`);
    results.checks12000Ms = Math.round(performance.now() - t);
    expect(checked.statusCode, checked.body).toBe(200);
    const checks = campaignChecks.parse(checked.json());
    expect(checks.audience).toBe(file.distinct);
    expect(checks.eligibility.eligible).toBeGreaterThan(11_000);

    // The launch planning input, then the same scheduling function the launch runs.
    t = performance.now();
    const loaded = await a.browser.request('GET', `/api/v1/workspaces/${a.ws}/campaigns/${detail.id}/schedule-load`);
    expect(loaded.statusCode, loaded.body).toBe(200);
    const load = scheduleLoad.parse(loaded.json());
    expect(load.recipients.mailbox).toHaveLength(checks.eligibility.eligible);
    const { forecast } = planLaunchTimes({
      settings: normalizeSettings(detail.settings),
      mailboxes: load.mailboxes,
      recipients: load.recipients.mailbox.map((mailbox, i) => {
        const company = load.recipients.company[i];
        return { mailbox, company: company === null || company === undefined ? null : String(company) };
      }),
      now: Date.now(),
      seed: detail.id,
      shared: sharedByDate(load.shared),
      workspaceDaily: load.workspaceDaily,
      globalLimits: load.globalLimits,
    });
    results.plan36000Ms = Math.round(performance.now() - t);
    expect(forecast.totals.maxPossible).toBe(load.recipients.mailbox.length * 3);
    results.plannedTotalSteps = forecast.totals.total;
    results.plannedSendingDays = forecast.sendingDays;
    results.plannedPeople = checks.audience;
    results.plannedIncluded = load.recipients.mailbox.length;
    results.plannedMaxSteps = forecast.totals.maxPossible;
    expect(await counts()).toEqual(before);
    // No import created send work, in either workspace.
    expect(before[0]?.intents).toBe(0);

    console.log(`S09-REHEARSAL ${JSON.stringify(results)}`);
  }, 600_000);
});
