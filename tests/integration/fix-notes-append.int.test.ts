/**
 * An imported note that does not fit after a lead's notes: the preview and the report say so, the
 * existing note stays, and the new one is kept with the source record after the staged file is gone.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { leadDetail } from '@coldoutbox/contracts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import {
  confirm,
  importFile,
  launchWorker,
  preview,
  queryLeads,
  uploadOk,
  waitForImport,
} from '../support/leads-harness.ts';

const NOTE = 'Asked us to write again in March.';
const FULL = 'x'.repeat(9_999);

describe('appending a note to a lead whose notes are almost full', () => {
  const cluster = inject('testCluster');
  let database: TestDatabase;
  let h: ApiHarness;
  let worker: RunningWorker;
  let browser: TestBrowser;
  let ws: string;

  beforeAll(async () => {
    database = await createTestDatabase(cluster);
    h = await apiHarness(database.url);
    worker = await launchWorker(database.url);
    browser = new TestBrowser(h.app);
    ws = (await browser.signIn(h.keys, syntheticIdentity('fix-notes'))).activeWorkspaceId ?? '';
  });

  afterAll(async () => {
    await worker.stop(5_000);
    await h.close();
    await database.drop();
  });

  it('reports the note as not appended and keeps it with the source record', async () => {
    await importFile(browser, ws, `Email,Notes\nada@acme.test,${FULL}`, { name: 'first.csv' });

    const staged = await uploadOk(browser, ws, `Email,Notes\nada@acme.test,"${NOTE}"`, 'second.csv');
    const shown = await preview(browser, ws, staged.id);
    expect(shown.counts?.flags.notes_not_appended).toBe(1);
    expect(shown.counts?.updated).toBe(0);
    expect(shown.skipped).toEqual([{ field: 'notes', label: 'Notes', count: 1 }]);
    expect(shown.problemRows[0]?.message).toContain('Notes not appended');

    expect((await confirm(browser, ws, staged)).statusCode).toBe(202);
    const done = await waitForImport(browser, ws, staged.id);
    expect(done.status).toBe('completed');
    expect(done.summary).toMatchObject({ updated: 0, unchanged: 1 });
    expect(done.summary?.flags.notes_not_appended).toBe(1);

    const csv = await browser.request('GET', `/api/v1/workspaces/${ws}/imports/${staged.id}/problems.csv`);
    expect(csv.body).toContain(NOTE);
    expect(csv.body).toContain('Notes not appended');

    // The staged rows are purged a day after the import; the note must survive that.
    await adminQuery(cluster.adminUrl, database.name, `delete from coldoutbox.import_rows where import_id = $1`, [
      staged.id,
    ]);
    const id = (await queryLeads(browser, ws)).rows.find((l) => l.email === 'ada@acme.test')?.id ?? '';
    const res = await browser.request('GET', `/api/v1/workspaces/${ws}/leads/${id}`);
    const lead = leadDetail.parse(res.json());
    expect(lead.fields.notes).toBe(FULL);
    expect(lead.sources.map((s) => s.retained['Note not appended']).filter(Boolean)).toEqual([NOTE]);
  });
});
