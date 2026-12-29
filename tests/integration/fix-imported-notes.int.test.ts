/**
 * Imported note text that does not fit the Notes field stays usable: it is on the lead (API), in the CSV
 * export without being cut, survives re-importing that export, is stored once, and stays in its workspace.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { leadDetail, type LeadDetail } from '@coldoutbox/contracts';
import { readSpreadsheet } from '../../apps/api/src/imports/read-file.ts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { importFile, launchWorker, queryLeads } from '../support/leads-harness.ts';

const cluster = inject('testCluster');
let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;
type Who = { browser: TestBrowser; ws: string };

async function signIn(label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '' };
}

const load = (who: Who, body: string, name: string) => importFile(who.browser, who.ws, body, { name });

async function leadId(who: Who, email: string): Promise<string> {
  return (await queryLeads(who.browser, who.ws)).rows.find((l) => l.email === email)?.id ?? '';
}

async function detail(who: Who, email: string): Promise<LeadDetail> {
  const res = await who.browser.request('GET', `/api/v1/workspaces/${who.ws}/leads/${await leadId(who, email)}`);
  return leadDetail.parse(res.json());
}

const texts = (lead: LeadDetail) => lead.additionalNotes.map((n) => n.text);

async function exportCsv(who: Who) {
  const res = await who.browser.request('POST', `/api/v1/workspaces/${who.ws}/leads/export`, {
    payload: { selection: { kind: 'filter', filter: {} } },
  });
  expect(res.statusCode, res.body).toBe(200);
  // Read back with the importer's own reader, which refuses a file with a cell over its limit.
  const read = await readSpreadsheet(Buffer.from(res.body, 'utf8'), 'export.csv');
  const header = read.headers;
  const rows = read.rows.map((r) => r.values);
  const cell = (email: string, column: string) =>
    rows.find((r) => r[0] === email)?.[header.indexOf(column)] ?? undefined;
  return { body: res.body, header, cell };
}

const csv = (header: string, ...rows: string[][]) =>
  [header, ...rows.map((r) => r.map((v) => `"${v.replace(/"/g, '""')}"`).join(','))].join('\n');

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

describe('notes that do not fit after existing notes', () => {
  const FULL = 'x'.repeat(9_999);
  const NOTE = '=SUM(1) asked us to write again in March.';

  it('are on the lead and in the export, once, however often they are imported', async () => {
    const a = await signIn('notes-append');
    await load(a, csv('Email,Notes', ['ada@acme.test', FULL]), 'first.csv');
    await load(a, csv('Email,Notes', ['ada@acme.test', NOTE]), 'second.csv');
    await load(a, csv('Email,Notes', ['ada@acme.test', NOTE]), 'second.csv');
    // The same note from a file that differs elsewhere makes another source record, not another copy.
    await load(a, csv('Email,Notes,ID', ['ada@acme.test', NOTE, '7']), 'third.csv');

    const lead = await detail(a, 'ada@acme.test');
    expect(lead.fields.notes).toBe(FULL);
    expect(texts(lead)).toEqual([NOTE]);
    expect(lead.additionalNotes[0]).toMatchObject({ importFileName: 'second.csv', sourceName: 'Test supplier' });

    const out = await exportCsv(a);
    expect(out.cell('ada@acme.test', 'Notes')).toBe(FULL);
    // The export's formula protection applies to preserved notes too.
    expect(out.cell('ada@acme.test', 'Additional imported notes')).toBe(`'${NOTE}`);

    // Another workspace sees neither the lead nor its notes.
    const b = await signIn('notes-other');
    const res = await b.browser.request('GET', `/api/v1/workspaces/${a.ws}/leads/${lead.id}`);
    expect(res.statusCode).not.toBe(200);
    // Naming the other workspace's lead in its own export returns a header and nothing else.
    const theirs = await b.browser.request('POST', `/api/v1/workspaces/${b.ws}/leads/export`, {
      payload: { selection: { kind: 'ids', ids: [lead.id] } },
    });
    expect(theirs.statusCode, theirs.body).toBe(200);
    expect(theirs.body).not.toContain('write again in March');
  });
});

describe('oversized incoming notes and several note columns', () => {
  const LONG = `${'y'.repeat(15_000)} end of long note`;
  const COMMENTS = `${'c'.repeat(7_000)} end of comments`;
  const SECOND = `=${'z'.repeat(12_000)} end of second`;

  it('keeps the whole text, exports it within cell limits and re-imports it without copies', async () => {
    const a = await signIn('notes-long');
    const done = await load(a, csv('Email,Notes,Comments', ['bea@acme.test', LONG, COMMENTS]), 'long.csv');
    expect(done.summary?.flags.truncated).toBe(1);
    await load(a, csv('Email,Notes', ['bea@acme.test', SECOND]), 'second.csv');

    const lead = await detail(a, 'bea@acme.test');
    expect(lead.fields.notes).toBe(LONG.slice(0, 10_000));
    expect(lead.customFields.Comments).toBe(COMMENTS.slice(0, 5_000));
    expect([...texts(lead)].sort()).toEqual([SECOND, COMMENTS, LONG].sort());

    const out = await exportCsv(a);
    const columns = out.header.filter((name) => name.startsWith('Additional imported notes'));
    expect(columns.slice(0, 2)).toEqual(['Additional imported notes', 'Additional imported notes (2)']);
    const cells = columns.map((name) => out.cell('bea@acme.test', name) ?? '');
    // Every cell fits a spreadsheet cell and ColdOutbox's own upload limit.
    for (const cell of cells) expect(cell.length).toBeLessThanOrEqual(20_000);
    for (const text of [LONG, COMMENTS, SECOND]) expect(cells.join('').replaceAll("'=", '=')).toContain(text);

    // Into an empty workspace: everything arrives. Back into the same one: nothing is added twice.
    const b = await signIn('notes-reimport');
    expect((await load(b, out.body, 'export.csv')).status).toBe('completed');
    const copy = await detail(b, 'bea@acme.test');
    expect(copy.fields.notes).toBe(LONG.slice(0, 10_000));
    expect([...texts(copy)].sort()).toEqual([...texts(lead)].sort());
    expect(Object.keys(copy.customFields)).toEqual(['Comments']);

    expect((await load(a, out.body, 'export.csv')).status).toBe('completed');
    expect([...texts(await detail(a, 'bea@acme.test'))].sort()).toEqual([...texts(lead)].sort());
  });

  it('re-imports an export whose row holds many full note cells', async () => {
    const a = await signIn('notes-many');
    for (let i = 0; i < 6; i += 1) {
      const note = `${String(i)}${'m'.repeat(18_000)} end`;
      await load(a, csv('Email,Notes', ['cy@acme.test', note], ['dee@acme.test', 'short']), `${String(i)}.csv`);
    }
    const lead = await detail(a, 'cy@acme.test');
    const out = await exportCsv(a);

    const b = await signIn('notes-many-copy');
    const done = await load(b, out.body, 'export.csv');
    expect(done.summary).toMatchObject({ created: 2, unreadable: 0 });
    const copy = await detail(b, 'cy@acme.test');
    expect([...texts(copy)].sort()).toEqual([...texts(lead)].sort());
  });
});
