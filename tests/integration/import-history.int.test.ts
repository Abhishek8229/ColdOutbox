/**
 * Import history and details over HTTP for import records written by earlier
 * versions next to current ones (hotfix after the S02 cleanup): a summary stored
 * before a row flag existed must still serialize against today's response schema.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { importDetail, importList } from '@coldoutbox/contracts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { importFile, launchWorker, uploadOk } from '../support/leads-harness.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;

async function signIn(label: string) {
  const who = syntheticIdentity(label);
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, who);
  return { who, browser, ws: signed.activeWorkspaceId ?? '' };
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url);
  worker = await launchWorker(database.url);
});

afterAll(async () => {
  await worker.stop(5_000);
  await h.close();
  await database.drop();
});

describe('import history with records from earlier versions', () => {
  it('serves import history and details for summaries stored before newer row flags existed (hotfix)', async () => {
    const owner = await signIn('legacysummary');
    const legacy = await importFile(owner.browser, owner.ws, 'Email\nold@legacy.example\n', { name: 'legacy.csv' });
    const current = await importFile(owner.browser, owner.ws, 'Email\nnew@legacy.example\n', { name: 'current.csv' });
    const waiting = await uploadOk(owner.browser, owner.ws, 'Email\nwaiting@legacy.example\n', 'waiting.csv');
    // A summary written before the S02 cleanup has no name_too_long flag: remove it, as such a record looks.
    await adminQuery(
      cluster.adminUrl,
      database.name,
      `update coldoutbox.imports set summary = jsonb_set(summary, '{flags}', (summary->'flags') - 'name_too_long')
        where id = $1`,
      [legacy.id],
    );
    const stored = await adminQuery<{ has: boolean }>(
      cluster.adminUrl,
      database.name,
      `select (summary->'flags') ? 'name_too_long' as has from coldoutbox.imports where id = $1`,
      [legacy.id],
    );
    expect(stored.rows[0]?.has).toBe(false);

    // The real HTTP response, serialized against the response schema.
    const list = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/imports`);
    expect(list.statusCode, list.body).toBe(200);
    const items = importList.parse(list.json()).imports;
    const byName = new Map(items.map((i) => [i.fileName, i]));
    expect(byName.get('legacy.csv')?.summary).toMatchObject({ created: 1, flags: { name_too_long: 0, shared: 0 } });
    expect(byName.get('current.csv')?.summary).toMatchObject({ created: 1, flags: { name_too_long: 0 } });
    // A waiting import has no summary yet; null stays null.
    expect(byName.get('waiting.csv')?.summary).toBeNull();

    for (const id of [legacy.id, current.id, waiting.id]) {
      const res = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/imports/${id}`);
      expect(res.statusCode, res.body).toBe(200);
      expect(importDetail.parse(res.json()).id).toBe(id);
    }
    // Reading never rewrites the stored record.
    const after = await adminQuery<{ has: boolean }>(
      cluster.adminUrl,
      database.name,
      `select (summary->'flags') ? 'name_too_long' as has from coldoutbox.imports where id = $1`,
      [legacy.id],
    );
    expect(after.rows[0]?.has).toBe(false);
  });
});
