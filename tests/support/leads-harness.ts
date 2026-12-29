/**
 * Helpers for lead and import tests: upload through the real API route,
 * review, confirm and wait for the real worker to finish.
 */
import { expect } from 'vitest';
import { importDetail, importPreview, leadPage, type ImportDetail, type LeadQueryInput } from '@coldoutbox/contracts';
import { loadWorkerConfig } from '../../apps/worker/src/config.ts';
import { startWorker, type RunningWorker } from '../../apps/worker/src/worker.ts';
import type { TestBrowser } from './api-harness.ts';
import { silentLogger } from './db-harness.ts';

export async function launchWorker(
  databaseUrl: string,
  overrides: Record<string, string> = {},
): Promise<RunningWorker> {
  return startWorker(
    loadWorkerConfig({
      APP_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: databaseUrl,
      WORKER_POLL_INTERVAL_SECONDS: '0.5',
      WORKER_HEARTBEAT_SECONDS: '1',
      WORKER_MONITOR_INTERVAL_SECONDS: '2',
      ...overrides,
    }),
    silentLogger,
  );
}

export async function upload(
  browser: TestBrowser,
  workspaceId: string,
  body: string | Buffer,
  name = 'leads.csv',
  query = '',
) {
  return browser.request('POST', `/api/v1/workspaces/${workspaceId}/imports?name=${encodeURIComponent(name)}${query}`, {
    payload: typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
    headers: { 'content-type': 'application/octet-stream' },
  });
}

export async function uploadOk(browser: TestBrowser, workspaceId: string, body: string | Buffer, name = 'leads.csv') {
  const res = await upload(browser, workspaceId, body, name);
  if (res.statusCode !== 201) throw new Error(`upload failed ${String(res.statusCode)} ${res.body}`);
  return importDetail.parse(res.json());
}

export async function preview(browser: TestBrowser, workspaceId: string, importId: string, policy?: object) {
  const res = await browser.request(
    'GET',
    `/api/v1/workspaces/${workspaceId}/imports/${importId}/preview${policy ? `?policy=${encodeURIComponent(JSON.stringify(policy))}` : ''}`,
  );
  if (res.statusCode !== 200) throw new Error(`preview failed ${String(res.statusCode)} ${res.body}`);
  return importPreview.parse(res.json());
}

export async function setMapping(
  browser: TestBrowser,
  workspaceId: string,
  detail: ImportDetail,
  change: (mapping: ImportDetail['mapping']) => ImportDetail['mapping'],
  retainUnmapped = detail.retainUnmapped,
) {
  const res = await browser.request('PUT', `/api/v1/workspaces/${workspaceId}/imports/${detail.id}/mapping`, {
    payload: { mappingVersion: detail.mappingVersion, mapping: change(detail.mapping), retainUnmapped },
  });
  if (res.statusCode !== 200) throw new Error(`mapping failed ${String(res.statusCode)} ${res.body}`);
  return importDetail.parse(res.json());
}

export async function confirm(
  browser: TestBrowser,
  workspaceId: string,
  detail: ImportDetail,
  options: { sourceName?: string; tags?: string[]; policy?: Record<string, 'keep' | 'replace'> } = {},
) {
  return browser.request('POST', `/api/v1/workspaces/${workspaceId}/imports/${detail.id}/confirm`, {
    payload: {
      mappingVersion: detail.mappingVersion,
      sourceName: options.sourceName ?? 'Test supplier',
      tags: options.tags ?? [],
      policy: options.policy ?? {},
    },
  });
}

export async function getImportDetail(browser: TestBrowser, workspaceId: string, importId: string) {
  const res = await browser.request('GET', `/api/v1/workspaces/${workspaceId}/imports/${importId}`);
  if (res.statusCode !== 200) throw new Error(`import read failed ${String(res.statusCode)} ${res.body}`);
  return importDetail.parse(res.json());
}

export async function waitForImport(
  browser: TestBrowser,
  workspaceId: string,
  importId: string,
  until: (d: ImportDetail) => boolean = (d) => d.status === 'completed' || d.status === 'failed',
  timeoutMs = 120_000,
): Promise<ImportDetail> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const detail = await getImportDetail(browser, workspaceId, importId);
    if (until(detail)) return detail;
    if (Date.now() > deadline) throw new Error(`import ${importId} still ${detail.status}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Upload, confirm with the suggested mapping (optionally adjusted) and wait until it finishes. */
export async function importFile(
  browser: TestBrowser,
  workspaceId: string,
  body: string | Buffer,
  options: {
    name?: string;
    sourceName?: string;
    tags?: string[];
    policy?: Record<string, 'keep' | 'replace'>;
    mapping?: (mapping: ImportDetail['mapping'], headers: string[]) => ImportDetail['mapping'];
    retainUnmapped?: boolean;
  } = {},
): Promise<ImportDetail> {
  let detail = await uploadOk(browser, workspaceId, body, options.name);
  if (options.mapping || options.retainUnmapped !== undefined) {
    detail = await setMapping(
      browser,
      workspaceId,
      detail,
      (m) => (options.mapping ? options.mapping(m, detail.headers) : m),
      options.retainUnmapped ?? detail.retainUnmapped,
    );
  }
  const res = await confirm(browser, workspaceId, detail, options);
  expect(res.statusCode, res.body).toBe(202);
  return waitForImport(browser, workspaceId, detail.id);
}

export async function queryLeads(browser: TestBrowser, workspaceId: string, query: LeadQueryInput = {}) {
  const res = await browser.request('POST', `/api/v1/workspaces/${workspaceId}/leads/query`, { payload: query });
  if (res.statusCode !== 200) throw new Error(`lead query failed ${String(res.statusCode)} ${res.body}`);
  return leadPage.parse(res.json());
}

/** Map a column by its heading. */
export function mapColumn(
  headers: string[],
  mapping: ImportDetail['mapping'],
  heading: string,
  target: ImportDetail['mapping'][number],
): ImportDetail['mapping'] {
  const index = headers.indexOf(heading);
  if (index === -1) throw new Error(`no column ${heading}`);
  return mapping.map((m, i) => (i === index ? target : m));
}
