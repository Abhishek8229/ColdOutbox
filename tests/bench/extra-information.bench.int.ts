/**
 * Extra Information and External AI at scale, on a disposable PostgreSQL database with synthetic rows
 * only. Run by hand with `pnpm test:bench` (minutes, not part of CI). Three files of 12,000 rows:
 * 34 columns, 12 standard + 50 Extra Information columns, and a stress file of 12 standard + 100 Extra
 * Information columns mixing filled, empty and long values. For each: import, reimport, lead detail,
 * the field picker's coverage (cold and warm), preparing a 50-person batch, the prompt preview, and
 * moving 5,000 ticked leads to the Recycle Bin and back. Every request records its time, the SQL
 * statements it ran, the rows they returned, its response size and the heap growth. Results go to
 * test-results/bench/extra-information.json and the console. Nothing is sent and no AI is called.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  bulkResult,
  campaignDetail,
  externalBatchDetail,
  shareFieldsView,
  type CampaignDetail,
} from '@coldoutbox/contracts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { random } from '../support/lead-fixtures.ts';
import { confirm, launchWorker, uploadOk, waitForImport } from '../support/leads-harness.ts';

const cluster = inject('testCluster');
const ROWS = Number(process.env.BENCH_ROWS ?? '12000');

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;

// ---------------------------------------------------------------------------
// Measuring: every SQL statement any client of this process runs while a measurement is open.
// ---------------------------------------------------------------------------

interface Statement {
  text: string;
  ms: number;
  rows: number;
}
let open: Statement[] | null = null;
type QueryFn = (this: unknown, ...args: unknown[]) => unknown;
const proto = pg.Client.prototype as unknown as { query: QueryFn };
const originalQuery = proto.query;
function instrument() {
  proto.query = function query(this: unknown, ...args: unknown[]) {
    const result = originalQuery.apply(this, args);
    const sink = open;
    if (!sink || !(result instanceof Promise)) return result;
    const first = args[0] as string | { text?: string };
    const text = typeof first === 'string' ? first : (first.text ?? '');
    const began = performance.now();
    (result as Promise<{ rowCount?: number | null; rows?: unknown[] }>).then(
      (r) => {
        sink.push({ text, ms: performance.now() - began, rows: r.rows?.length ?? r.rowCount ?? 0 });
      },
      () => undefined,
    );
    return result;
  };
}
interface Measure {
  scenario: string;
  operation: string;
  ms: number;
  statements: number;
  rows: number;
  bytes: number;
  heapMb: number;
  slowest: { ms: number; rows: number; sql: string }[];
}
const results: Measure[] = [];

async function measure<T>(
  scenario: string,
  operation: string,
  run: () => Promise<{ value: T; bytes?: number }>,
): Promise<T> {
  global.gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  let peak = heap0;
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  }, 25);
  const sink: Statement[] = [];
  open = sink;
  const began = performance.now();
  try {
    const { value, bytes } = await run();
    const ms = performance.now() - began;
    open = null;
    clearInterval(sampler);
    // Let the last statements' promises settle into the sink.
    await new Promise((r) => setTimeout(r, 5));
    const m: Measure = {
      scenario,
      operation,
      ms: Math.round(ms),
      statements: sink.length,
      rows: sink.reduce((a, s) => a + s.rows, 0),
      bytes: bytes ?? 0,
      heapMb: Math.round(((Math.max(peak, process.memoryUsage().heapUsed) - heap0) / 1_048_576) * 10) / 10,
      slowest: [...sink]
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 3)
        .map((s) => ({ ms: Math.round(s.ms), rows: s.rows, sql: s.text.replace(/\s+/g, ' ').slice(0, 160) })),
    };
    results.push(m);
    console.log(
      `[bench] ${scenario.padEnd(12)} ${operation.padEnd(26)} ${String(m.ms).padStart(7)} ms  ${String(m.statements).padStart(5)} stmts  ${String(m.rows).padStart(7)} rows  ${String(Math.round(m.bytes / 1024)).padStart(6)} KB  heap +${String(m.heapMb)} MB`,
    );
    return value;
  } finally {
    open = null;
    clearInterval(sampler);
  }
}

// ---------------------------------------------------------------------------
// Synthetic files
// ---------------------------------------------------------------------------

const STANDARD = [
  'first_name',
  'last_name',
  'email',
  'email_status',
  'job_title',
  'company_name',
  'company_domain',
  'person_linkedin_url',
  'country',
  'city',
  'industry',
  'company_size',
];
const LONG = 'Builds data platforms for payments teams and writes about reliability. '.repeat(5).trim();

/** `extras` Extra Information columns; `mix` adds empty (about half) and long (two a row) values. */
function file(extras: number, mix: boolean, seed: number) {
  const rand = random(seed);
  const extraHeaders = Array.from({ length: extras }, (_, i) => `Topic ${String(i + 1).padStart(3, '0')}`);
  const headers = [...STANDARD, ...extraHeaders];
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const lines = [headers.join(',')];
  for (let i = 0; i < ROWS; i += 1) {
    const std = [
      `First${String(i)}`,
      `Last${String(i)}`,
      `person${String(i)}@co${String(i % 3000)}.example`,
      'valid',
      i % 2 === 0 ? 'Engineering Manager' : 'Head of Data',
      `Company ${String(i % 3000)}`,
      `co${String(i % 3000)}.example`,
      '',
      'Germany',
      'Berlin',
      'Software',
      '51-200',
    ];
    const longAt = mix ? [Math.floor(rand() * extras), Math.floor(rand() * extras)] : [];
    const ext = extraHeaders.map((_, k) => {
      if (longAt.includes(k)) return LONG;
      if (mix && rand() < 0.5) return '';
      return `v${String(k)}-${String(i % 97)}`;
    });
    lines.push([...std, ...ext].map(cell).join(','));
  }
  return { text: `${lines.join('\r\n')}\r\n`, extraHeaders };
}

// ---------------------------------------------------------------------------

beforeAll(async () => {
  instrument();
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url, { env: { API_RATE_LIMIT_PER_MINUTE: '100000' } });
  worker = await launchWorker(database.url);
});

afterAll(async () => {
  proto.query = originalQuery;
  await worker.stop(10_000);
  await h.close();
  await database.drop();
  mkdirSync('test-results/bench', { recursive: true });
  writeFileSync(
    'test-results/bench/extra-information.json',
    JSON.stringify({ rows: ROWS, at: new Date().toISOString(), results }, null, 2),
  );
});

const SCENARIOS = [
  { name: '34 columns', extras: 22, mix: false },
  { name: '50 extras', extras: 50, mix: false },
  { name: '100 stress', extras: 100, mix: true },
] as const;

describe.each(SCENARIOS)('$name × 12,000 rows', ({ name, extras, mix }) => {
  it('imports, reads, shares and deletes within bounds', async () => {
    const browser = new TestBrowser(h.app);
    const signed = await browser.signIn(h.keys, syntheticIdentity(`bench-${String(extras)}`));
    const ws = signed.activeWorkspaceId ?? '';
    const call = (method: 'GET' | 'POST' | 'PUT', path: string, payload?: unknown) =>
      browser.request(method, `/api/v1/workspaces/${ws}${path}`, payload === undefined ? {} : { payload });
    const admin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
      adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
    const f = file(extras, mix, extras);

    const importOnce = async (label: string) =>
      measure(name, label, async () => {
        const detail = await uploadOk(browser, ws, f.text, `${label}.csv`);
        const res = await confirm(browser, ws, detail, { sourceName: 'Bench supplier' });
        expect(res.statusCode, res.body).toBe(202);
        const done = await waitForImport(browser, ws, detail.id, undefined, 1_500_000);
        expect(done.status).toBe('completed');
        return { value: done, bytes: f.text.length };
      });
    const first = await importOnce('import');
    expect(first.summary?.created).toBe(ROWS);
    const again = await importOnce('reimport (same file)');
    expect(again.summary?.created).toBe(0);

    const ids = (
      await admin<{ id: string }>(`select id from coldoutbox.leads where workspace_id = $1 order by email_key`, [ws])
    ).map((r) => r.id);
    expect(ids).toHaveLength(ROWS);
    const sample = Array.from({ length: 20 }, (_, i) => ids[Math.floor((i * ids.length) / 20)] ?? '');
    await measure(name, 'lead detail ×20', async () => {
      let bytes = 0;
      for (const id of sample) {
        const res = await call('GET', `/leads/${id}`);
        expect(res.statusCode).toBe(200);
        bytes += res.body.length;
      }
      return { value: null, bytes };
    });

    // A campaign with everyone in its audience and every extra field chosen for External AI.
    const [mailbox] = await admin<{ id: string }>(
      `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated, display_name)
       values ($1, 'google', $2, $2, 'send.example', $3, true, 'Bench Sender') returning id`,
      [ws, `bench${String(extras)}@send.example`, signed.userId],
    );
    const created = await call('POST', '/campaigns', { name: `Bench ${name}`, writingMethod: 'external_ai' });
    expect(created.statusCode, created.body).toBe(201);
    let c: CampaignDetail = campaignDetail.parse(created.json());
    await admin(
      `insert into coldoutbox.campaign_enrollments (workspace_id, campaign_id, lead_id, source, added_seq, added_by)
       select workspace_id, $2, id, 'manual', 1, $3 from coldoutbox.leads where workspace_id = $1`,
      [ws, c.id, signed.userId],
    );
    c = campaignDetail.parse((await call('GET', `/campaigns/${c.id}`)).json());
    const next = structuredClone(c.settings);
    next.senders.mailboxIds = [mailbox?.id ?? ''];
    if (next.writing) next.writing.extraFields = f.extraHeaders;
    const saved = await call('PUT', `/campaigns/${c.id}`, {
      expectedRevision: c.revision,
      name: c.name,
      settings: next,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    c = campaignDetail.parse(saved.json());

    for (const label of ['coverage (cold)', 'coverage (warm)']) {
      const view = await measure(name, label, async () => {
        const res = await call('GET', `/campaigns/${c.id}/share-fields?writer=external`);
        expect(res.statusCode, res.body).toBe(200);
        return { value: shareFieldsView.parse(res.json()), bytes: res.body.length };
      });
      expect(view.total).toBe(ROWS);
      expect(view.fields.filter((x) => x.extra)).toHaveLength(extras);
    }

    const batch = await measure(name, 'prepare batch of 50', async () => {
      const res = await call('POST', `/campaigns/${c.id}/external/batches`, {
        batchSize: 50,
        include: 'initial',
        expectedRevision: c.revision,
      });
      expect(res.statusCode, res.body).toBe(201);
      return { value: externalBatchDetail.parse(res.json()), bytes: res.body.length };
    });
    expect(batch.estimate.recipients).toBe(50);
    const reopened = await measure(name, 'prompt preview', async () => {
      const res = await call('GET', `/campaigns/${c.id}/external/batches/${batch.batch.id ?? ''}`);
      expect(res.statusCode).toBe(200);
      return { value: externalBatchDetail.parse(res.json()), bytes: res.body.length };
    });
    expect(reopened.export.sha256).toBe(batch.export.sha256);

    const ticked = ids.slice(0, Math.min(5000, ROWS));
    const bulk = async (type: 'delete' | 'restore_deleted') => {
      const selection = { kind: 'ids', ids: ticked };
      const p = await call('POST', '/leads/bulk/preview', { selection, action: { type } });
      expect(p.statusCode, p.body).toBe(200);
      const pv = bulkResult.parse(p.json());
      const a = await call('POST', '/leads/bulk', {
        selection,
        action: { type },
        expectedMatched: pv.matched,
        selectionKey: pv.selectionKey,
      });
      expect(a.statusCode, a.body).toBe(200);
      return { value: bulkResult.parse(a.json()), bytes: a.body.length };
    };
    expect((await measure(name, 'delete 5,000 ticked', () => bulk('delete'))).willChange).toBe(ticked.length);
    expect((await measure(name, 'restore 5,000', () => bulk('restore_deleted'))).willChange).toBe(ticked.length);
  });
});
