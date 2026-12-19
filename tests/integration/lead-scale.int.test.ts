/**
 * S02 acceptance at scale (ARCHITECTURE.md build sequence and "Reproducible
 * performance and recovery rehearsal"): reconcile the 34-column legacy
 * fixture (PRD.md section 6), import 12,000 synthetic rows, read and filter
 * while another workspace imports, and prove no import creates send work.
 * Timings are printed for PROGRESS.md; the assertions are generous ceilings
 * that still catch a real regression.
 */
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { bulkResult, leadFacets, leadSettings, type LeadQueryInput } from '@coldoutbox/contracts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { createLogger } from '../support/workspace.ts';
import { LEGACY_EXPECTED, leadFile, legacyExport } from '../support/lead-fixtures.ts';
import {
  confirm,
  importFile,
  launchWorker,
  mapColumn,
  preview,
  queryLeads,
  uploadOk,
  waitForImport,
} from '../support/leads-harness.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;

async function signIn(label: string) {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '' };
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
};

async function facets(browser: TestBrowser, ws: string) {
  return leadFacets.parse((await browser.request('GET', `/api/v1/workspaces/${ws}/leads/facets`)).json());
}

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

describe('legacy 34-column export', () => {
  it('reconciles every count the PRD names', async () => {
    const owner = await signIn('legacy');
    const { csv } = legacyExport();
    const done = await importFile(owner.browser, owner.ws, csv, {
      name: 'legacy-export.csv',
      sourceName: 'Earlier tracker',
      // Category is a classification here, so it becomes tags; source stays separate.
      mapping: (m, headers) =>
        mapColumn(
          headers,
          mapColumn(headers, mapColumn(headers, m, 'Category', { target: 'tags' }), 'Technical Area', {
            target: 'custom',
            customLabel: 'Technical area',
          }),
          'Hiring Signal',
          { target: 'custom', customLabel: 'Hiring signal (historical)' },
        ),
    });
    const e = LEGACY_EXPECTED;
    expect(done.headers).toHaveLength(34);
    expect(done.summary).toMatchObject({
      rows: e.rows,
      leads: e.distinctAddresses,
      created: e.distinctAddresses,
      repeat: 1,
    });

    const f = await facets(owner.browser, owner.ws);
    expect(f.active + f.archived).toBe(e.distinctAddresses);
    expect(f.archived).toBe(e.archived);
    const bySource = Object.fromEntries(f.sources.map((s) => [s.name, s.count]));
    expect(bySource.GetLeads).toBe(e.getLeads);
    expect(bySource.Instantly).toBe(e.instantly);
    // "Other" rows name three sources; one address appears twice there.
    expect((bySource.Referral ?? 0) + (bySource.Conference ?? 0) + (bySource['Manual research'] ?? 0)).toBe(
      e.other - 1 - e.archived,
    );
    const remote = f.tags.find((t) => t.name === 'Remote-friendly');
    const getLeads = f.sources.find((s) => s.name === 'GetLeads');
    const remoteInGetLeads = await queryLeads(owner.browser, owner.ws, {
      tagIds: [remote?.id ?? ''],
      sourceIds: [getLeads?.id ?? ''],
      pageSize: 25,
    });
    expect(remoteInGetLeads.total).toBe(e.remoteFriendly);
    expect((await queryLeads(owner.browser, owner.ws, { tagIds: [remote?.id ?? ''] })).total).toBe(e.remoteFriendly);

    // Supplier labels are kept exactly as written, one evidence row per file row.
    const labels = await adminQuery<{ label: string | null; n: number }>(
      cluster.adminUrl,
      database.name,
      `select supplier_label as label, count(*)::int as n from coldoutbox.lead_source_rows
        where import_id = $1 group by 1`,
      [done.id],
    );
    const byLabel = Object.fromEntries(labels.rows.map((r) => [r.label ?? 'blank', r.n]));
    expect(byLabel).toEqual({
      VALID: e.verification.VALID,
      good: e.verification.good,
      blank: e.verification.blank,
      Verifying: e.verification.Verifying,
    });

    // MX_VALID notes stay notes; nothing claims a mailbox exists.
    const mx = await adminQuery<{ n: number; verified: number }>(
      cluster.adminUrl,
      database.name,
      `select count(*)::int as n from coldoutbox.leads where workspace_id = $1 and notes like 'MX_VALID%'`,
      [owner.ws],
    );
    expect(mx.rows[0]?.n).toBe(e.mxValidNotes);

    expect(f.attention.company_mismatch).toBe(e.domainDifferences);
    expect(f.prior.contacted).toBe(e.mailedOnly + e.followUp1 + e.followUp2);
    expect(f.prior.not_interested).toBe(e.notInterested);
    expect(f.prior.interested).toBe(e.interested);
    expect(f.attention.do_not_contact).toBe(e.notInterested);

    // Follow-up 1 and Follow-up 2 history stay separate steps.
    const steps = await adminQuery<{ sent: number | null; n: number }>(
      cluster.adminUrl,
      database.name,
      `select prior_emails_sent as sent, count(*)::int as n from coldoutbox.leads
        where workspace_id = $1 and prior_state = 'contacted' group by 1 order by 1`,
      [owner.ws],
    );
    expect(steps.rows).toEqual([
      { sent: 1, n: e.mailedOnly },
      { sent: 2, n: e.followUp1 },
      { sent: 3, n: e.followUp2 },
    ]);

    // No import creates send work: the only jobs are imports.
    const jobs = await adminQuery<{ name: string }>(
      cluster.adminUrl,
      database.name,
      `select distinct name from pgboss.job where name not like '\\_\\_%'`,
    );
    expect(jobs.rows.map((r) => r.name)).toEqual(['lead-import']);
  });
});

describe('12,000 synthetic rows', () => {
  it('imports, searches, filters and sorts within the targets while another workspace imports', async () => {
    const a = await signIn('scale-a');
    const b = await signIn('scale-b');
    const file = leadFile(12_000, 'supplier', { seed: 11 });
    const memory: number[] = [];
    const sampler = setInterval(() => memory.push(process.memoryUsage().rss), 100);

    let t = performance.now();
    const uploaded = await uploadOk(a.browser, a.ws, file.text, 'supplier-12000.csv');
    const uploadMs = performance.now() - t;
    t = performance.now();
    const p = await preview(a.browser, a.ws, uploaded.id);
    const previewMs = performance.now() - t;
    expect(p.counts).toMatchObject({
      rows: 12_000,
      created: file.distinct,
      repeat: file.repeats,
      invalid_email: file.invalid,
      missing_email: file.missing,
    });

    // Workspace B starts its own smaller import, and reads its leads while A's import runs.
    await importFile(b.browser, b.ws, leadFile(2_000, 'campaign', { seed: 3 }).text, { name: 'b.csv' });
    t = performance.now();
    expect((await confirm(a.browser, a.ws, uploaded)).statusCode).toBe(202);
    const readsDuringImport: number[] = [];
    let overlapping = 0;
    const state = { importing: true };
    const importDone = waitForImport(a.browser, a.ws, uploaded.id).finally(() => {
      state.importing = false;
    });
    while (state.importing || readsDuringImport.length < 20) {
      const s = performance.now();
      const during = state.importing;
      await queryLeads(b.browser, b.ws, { search: 'org', sort: 'company', pageSize: 50 });
      readsDuringImport.push(performance.now() - s);
      if (during && state.importing) overlapping += 1;
      if (readsDuringImport.length > 400) break;
    }
    const done = await importDone;
    const importMs = performance.now() - t;
    expect(done.status).toBe('completed');
    expect(done.summary?.created).toBe(file.distinct);

    const queries: LeadQueryInput[] = [
      {},
      { search: 'priya' },
      { search: 'org00123' },
      { sort: 'name', direction: 'asc' },
      { sort: 'company', direction: 'desc', page: 40 },
      { attention: ['shared'] },
      { attention: ['company_mismatch'], sort: 'email' },
      { supplier: ['risky'] },
      { title: 'engineer', location: 'india' },
      { countries: ['germany'], sort: 'title' },
      { attention: ['possible_duplicate'] },
      { pageSize: 200, page: 3 },
    ];
    for (const q of queries) await queryLeads(a.browser, a.ws, q); // warm
    const reads: number[] = [];
    for (let i = 0; i < 120; i += 1) {
      const q = queries[i % queries.length] ?? {};
      const s = performance.now();
      await queryLeads(a.browser, a.ws, q);
      reads.push(performance.now() - s);
    }
    t = performance.now();
    const f = await facets(a.browser, a.ws);
    const facetsMs = performance.now() - t;
    expect(f.active).toBe(file.distinct);

    // A bulk change and an export over every lead (review finding: untested at this size).
    const selection = { kind: 'filter', filter: {} };
    const stageId = leadSettings.parse(
      (await a.browser.request('GET', `/api/v1/workspaces/${a.ws}/lead-settings`)).json(),
    ).stages[0]?.id;
    const action = { type: 'set_stage', stageId };
    t = performance.now();
    const bp = bulkResult.parse(
      (
        await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/leads/bulk/preview`, {
          payload: { selection, action },
        })
      ).json(),
    );
    const applied = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/leads/bulk`, {
      payload: { selection, action, expectedMatched: bp.matched, selectionKey: bp.selectionKey },
    });
    const bulkMs = performance.now() - t;
    expect(applied.statusCode, applied.body).toBe(200);
    expect(bulkResult.parse(applied.json()).willChange).toBe(file.distinct);
    t = performance.now();
    const exported = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/leads/export`, {
      payload: { selection },
    });
    const exportMs = performance.now() - t;
    expect(exported.statusCode).toBe(200);
    expect(exported.body.split('\r\n').filter(Boolean)).toHaveLength(file.distinct + 1);
    clearInterval(sampler);

    const result = {
      uploadMs: Math.round(uploadMs),
      previewMs: Math.round(previewMs),
      importMs: Math.round(importMs),
      importWorkerMs: done.summary?.durationMs,
      readP50Ms: Math.round(percentile(reads, 50)),
      readP95Ms: Math.round(percentile(reads, 95)),
      otherWorkspaceReadP95Ms: Math.round(percentile(readsDuringImport, 95)),
      otherWorkspaceReads: readsDuringImport.length,
      facetsMs: Math.round(facetsMs),
      bulkSetStageMs: Math.round(bulkMs),
      exportMs: Math.round(exportMs),
      overlappingReads: overlapping,
      peakRssMb: Math.round(Math.max(...memory) / 1_048_576),
    };
    console.log(`S02 scale result: ${JSON.stringify(result)}`);
    // Targets: preview within 60 s (ARCHITECTURE.md), 95th percentile reads under 500 ms on the
    // measured host. CI ceilings are wider so a slow shared runner does not fail a healthy build.
    expect(previewMs).toBeLessThan(60_000);
    expect(percentile(reads, 95)).toBeLessThan(1_000);
    expect(percentile(readsDuringImport, 95)).toBeLessThan(1_500);
    // The other workspace really read while this import ran, not only after it.
    expect(overlapping).toBeGreaterThanOrEqual(3);
    expect(facetsMs).toBeLessThan(3_000);
    expect(bulkMs).toBeLessThan(15_000);
    expect(exportMs).toBeLessThan(15_000);
  });
});
