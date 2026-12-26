/**
 * Imports on real PostgreSQL with the real worker (S02: 1.18, 1.21–1.27, 1.33,
 * 1.35): upload, column mapping, preview, confirmation, all-or-nothing
 * writes, repeats, conflicts, the do-not-contact list, problem reports,
 * permissions and isolation between workspaces.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createdInvitation, errorBody, importList, invitationAccepted, leadDetail } from '@coldoutbox/contracts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import {
  confirm,
  getImportDetail,
  importFile,
  launchWorker,
  mapColumn,
  preview,
  queryLeads,
  setMapping,
  upload,
  uploadOk,
  waitForImport,
} from '../support/leads-harness.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let worker: RunningWorker;

const error = (res: { json: () => unknown }) => errorBody.parse(res.json()).error;

async function signIn(label: string) {
  const who = syntheticIdentity(label);
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, who);
  return { who, browser, ws: signed.activeWorkspaceId ?? '' };
}

async function join(
  owner: Awaited<ReturnType<typeof signIn>>,
  role: 'operator' | 'reviewer' | 'viewer',
  label: string,
) {
  const member = await signIn(label);
  const { secret } = createdInvitation.parse(
    (
      await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
        payload: { email: member.who.email, role },
      })
    ).json(),
  );
  const res = await member.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
  member.browser.csrfToken = invitationAccepted.parse(res.json()).session.csrfToken;
  return member;
}

const SMALL = [
  'Email,First Name,Last Name,Job Title,Company,Company Domain,Tags,Email Verification Status,Not Interested,Mailed,Follow Up,Followup Count,Email Sent Date,Archived,Notes,Hiring Signal',
  'ada@acme.example,Ada,Lovelace,Engineer,Acme,acme.example,"remote, backend",VALID,,Yes,Yes,2,2026-10-01,,"Said ""hi"", twice",Hiring (old)',
  'ADA@acme.example,,,Staff Engineer,,,frontend,,,,,,,,,',
  'careers@acme.example,,,,Acme,acme.example,,good,,,,,,,,',
  'grace@other.example,Grace,Hopper,CTO,Navy Labs,navy.example,,,Yes,Yes,,,2026-09-01,,,',
  'temp@mailinator.com,Temp,User,,,,,Verifying,,,,,,,,',
  'not-an-address,=1+2,@SUM(A1),,,,,,,,,,,,,',
  ',Blank,Email,,,,,,,,,,,,,',
  'binned@acme.example,Old,Lead,,Acme,acme.example,,,,,,,,1,,',
  'formula@acme.example,=HYPERLINK("http://x.example"),+cmd,,Acme,acme.example,,,,,,,,,@SUM(A1),',
].join('\n');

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

describe('uploading and reviewing', () => {
  it('stages the file, suggests columns and imports nothing yet', async () => {
    const owner = await signIn('ines');
    const detail = await uploadOk(owner.browser, owner.ws, `\n${SMALL}\n\n`);
    expect(detail).toMatchObject({ status: 'uploaded', fileKind: 'csv', rowCount: 9, blankRows: 2, mappingVersion: 1 });
    expect(detail.mapping.slice(0, 8).map((m) => m.target)).toEqual([
      'email',
      'firstName',
      'lastName',
      'title',
      'company',
      'companyDomain',
      'tags',
      'supplierVerification',
    ]);
    // Unknown headings are kept as Extra Information by default; discarding is a person's own choice.
    expect(detail.mapping.at(-1)).toEqual({ target: 'custom', customLabel: 'Hiring Signal' });
    expect(detail.suggestions.at(-1)?.confidence).toBe('extra');
    expect(detail.sample[0]?.[0]).toBe('ada@acme.example');
    expect((await queryLeads(owner.browser, owner.ws)).total).toBe(0);
  });

  it('previews exactly what the import would do, row by row', async () => {
    const owner = await signIn('jun');
    const detail = await uploadOk(owner.browser, owner.ws, SMALL);
    const p = await preview(owner.browser, owner.ws, detail.id);
    expect(p.counts).toMatchObject({
      rows: 9,
      created: 6,
      repeat: 1,
      invalid_email: 1,
      missing_email: 1,
      leads: 6,
    });
    expect(p.counts?.flags).toMatchObject({
      shared: 1,
      disposable: 1,
      prior_refusal: 1,
      prior_contact: 1,
      company_mismatch: 1,
      archived_in_source: 1,
    });
    const invalid = p.problemRows.find((r) => r.outcome === 'invalid_email');
    expect(invalid).toMatchObject({ rowNumber: 6, line: 7, email: 'not-an-address', message: 'The address has no @.' });
    expect(p.problemRows.find((r) => r.outcome === 'missing_email')?.message).toBe('No email address.');
  });

  it('only changes the mapping from the version a person saw, and needs an email column', async () => {
    const owner = await signIn('kofi');
    const detail = await uploadOk(owner.browser, owner.ws, SMALL);
    const updated = await setMapping(owner.browser, owner.ws, detail, (m) =>
      mapColumn(detail.headers, m, 'Hiring Signal', { target: 'custom', customLabel: 'Hiring signal' }),
    );
    expect(updated.mappingVersion).toBe(2);
    const stale = await owner.browser.request('PUT', `/api/v1/workspaces/${owner.ws}/imports/${detail.id}/mapping`, {
      payload: { mappingVersion: 1, mapping: detail.mapping, retainUnmapped: false },
    });
    expect([stale.statusCode, error(stale).code]).toEqual([409, 'mapping_changed']);
    const noEmail = await setMapping(owner.browser, owner.ws, updated, (m) =>
      mapColumn(detail.headers, m, 'Email', { target: 'ignore' }),
    );
    expect((await preview(owner.browser, owner.ws, noEmail.id)).mappingProblems[0]?.code).toBe('no_email');
    const refused = await confirm(owner.browser, owner.ws, noEmail);
    expect([refused.statusCode, error(refused).code]).toEqual([422, 'mapping_invalid']);
    // An old version cannot be confirmed either.
    const old = await confirm(owner.browser, owner.ws, updated);
    expect(error(old).code).toBe('mapping_changed');
  });

  it.each([
    ['empty', ''],
    ['spaces only', '   '],
    ['invisible characters only', '\u200B\u2060 \t'],
  ])('refuses a lead source that is %s, and keeps the import waiting', async (_label, sourceName) => {
    const owner = await signIn(`src${String(sourceName.length)}${_label.length}`);
    const detail = await uploadOk(owner.browser, owner.ws, SMALL);
    const res = await confirm(owner.browser, owner.ws, detail, { sourceName });
    expect([res.statusCode, error(res).code, error(res).message]).toEqual([
      422,
      'source_required',
      'Source name is required. Please enter where these leads came from before proceeding with the import.',
    ]);
    const after = await getImportDetail(owner.browser, owner.ws, detail.id);
    expect(after.status).toBe('uploaded');
    expect((await queryLeads(owner.browser, owner.ws)).total).toBe(0);
  });

  it('refuses a file that would create more stages than one import may add (review finding)', async () => {
    const owner = await signIn('manystages');
    const rows = [
      'Email,Stage',
      ...Array.from({ length: 25 }, (_, i) => `s${String(i)}@many.example,Stage ${String(i)}`),
    ];
    const detail = await uploadOk(owner.browser, owner.ws, rows.join('\n'), 'stages.csv');
    const p = await preview(owner.browser, owner.ws, detail.id);
    expect(p.mappingProblems[0]?.code).toBe('too_many_new_names');
    expect([p.newStageCount, p.newStages.length]).toEqual([25, 25]);
    const refused = await confirm(owner.browser, owner.ws, detail);
    expect([refused.statusCode, error(refused).code]).toEqual([422, 'too_many_new_names']);
    expect((await getImportDetail(owner.browser, owner.ws, detail.id)).status).toBe('uploaded');
  });
  it('keeps the source written on each row and uses the required source for the rest', async () => {
    const owner = await signIn('srcrows');
    await importFile(owner.browser, owner.ws, 'Email,Source\nown@a.example,Conference 2026\nnone@a.example,\n', {
      sourceName: '  Manual Research  ',
    });
    const rows = (await queryLeads(owner.browser, owner.ws, { sort: 'email' })).rows;
    expect(rows.map((r) => [r.email, r.sources])).toEqual([
      ['none@a.example', ['Manual Research']],
      ['own@a.example', ['Conference 2026']],
    ]);
  });

  it.each([
    ['a binary file', Buffer.from([0, 1, 2, 3, 0, 5]), 'x.csv', 'binary_file'],
    ['an old Excel file', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2]), 'x.xls', 'unsupported_workbook'],
    ['an unclosed quote', 'Email\n"a@b.example\n', 'x.csv', 'unclosed_quote'],
    ['a header only', 'Email,Name\n', 'x.csv', 'no_data_rows'],
    ['a PDF', '%PDF-1.7', 'x.pdf', 'unsupported_type'],
  ])('refuses %s with a plain reason and stores nothing', async (_label, body, name, code) => {
    const owner = await signIn(`bad${code}`);
    const res = await upload(owner.browser, owner.ws, body, name);
    expect([res.statusCode, error(res).code]).toEqual([422, code]);
    const list = importList.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/imports`)).json(),
    );
    expect(list.imports).toEqual([]);
  });
});

describe('running an import', () => {
  it('creates leads with separate supplier evidence, history steps, tags and do-not-contact entries', async () => {
    const owner = await signIn('lena');
    const done = await importFile(owner.browser, owner.ws, SMALL, { sourceName: 'GetLeads', tags: ['batch 1'] });
    expect(done.status).toBe('completed');
    expect(done.summary).toMatchObject({
      created: 6,
      repeat: 1,
      invalid_email: 1,
      missing_email: 1,
      suppressionsAdded: 1,
    });

    const all = await queryLeads(owner.browser, owner.ws, { archived: 'include', sort: 'email', direction: 'asc' });
    expect(all.total).toBe(6);
    const active = await queryLeads(owner.browser, owner.ws);
    expect(active.total).toBe(5);

    const ada = all.rows.find((r) => r.email === 'ada@acme.example');
    expect(ada).toMatchObject({
      name: 'Ada Lovelace',
      title: 'Engineer',
      tags: ['backend', 'batch 1', 'frontend', 'remote'],
      sources: ['GetLeads'],
      supplier: { label: 'VALID', class: 'valid' },
      prior: { state: 'contacted', emailsSent: 3, initialOn: '2026-10-01' },
    });
    const detail = leadDetail.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/${ada?.id ?? ''}`)).json(),
    );
    // The repeat row added a tag and a second source record, without replacing the title.
    expect(detail.sources).toHaveLength(2);
    expect(detail.sources.map((s) => s.originalEmail)).toEqual(['ada@acme.example', 'ADA@acme.example']);
    expect(detail.sources[0]).toMatchObject({
      supplierLabel: 'VALID',
      supplierClass: 'valid',
      supplierCheckedOn: null,
    });
    expect(detail.sources[0]?.history).toMatchObject({ 'history.followUpCount': '2', 'history.mailed': 'Yes' });
    expect(detail.fields.notes).toBe('Said "hi", twice');
    expect(detail.checks).toMatchObject({ format: 'valid', companyMatch: 'match', shared: false });

    const grace = all.rows.find((r) => r.email === 'grace@other.example');
    expect(grace?.checks).toMatchObject({ suppressed: true, companyMatch: 'mismatch' });
    expect(grace?.prior.state).toBe('not_interested');
    expect(all.rows.find((r) => r.email.startsWith('careers'))?.checks.shared).toBe(true);
    expect(all.rows.find((r) => r.email.startsWith('temp'))?.checks.disposable).toBe(true);
    expect(all.rows.find((r) => r.email.startsWith('binned'))?.archived).toBe(true);
    // Formula-looking values are stored as plain text.
    expect(all.rows.find((r) => r.email.startsWith('formula'))?.name).toBe('=HYPERLINK("http://x.example") +cmd');

    const csv = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/imports/${done.id}/problems.csv`);
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.startsWith('\uFEFFRow,Line,Result,What to fix,Email')).toBe(true);
    expect(csv.body).toContain('not-an-address');
    expect(csv.body).toContain("'=1+2");
    expect(csv.body).toContain("'@SUM(A1)");
    expect(csv.body).not.toMatch(/,=1\+2/);
  });

  it('never creates a duplicate when the same file is imported again', async () => {
    const owner = await signIn('milo');
    const first = await importFile(owner.browser, owner.ws, SMALL);
    const again = await uploadOk(owner.browser, owner.ws, SMALL);
    expect(again.sameFile).toMatchObject({ id: first.id, status: 'completed' });
    expect(again.rememberedMapping).toBe(true);
    const p = await preview(owner.browser, owner.ws, again.id);
    expect(p.counts).toMatchObject({ created: 0, unchanged: 6, repeat: 1 });
    const res = await confirm(owner.browser, owner.ws, again);
    expect(res.statusCode).toBe(202);
    const second = await waitForImport(owner.browser, owner.ws, again.id);
    expect(second.summary).toMatchObject({ created: 0, updated: 0, unchanged: 6, suppressionsAdded: 0 });
    expect((await queryLeads(owner.browser, owner.ws, { archived: 'include' })).total).toBe(6);
  });

  it('keeps existing values by default and replaces them only for fields a person chose', async () => {
    const owner = await signIn('nia');
    await importFile(owner.browser, owner.ws, 'Email,Job Title,Company,City\nbo@acme.example,Engineer,Acme,\n');
    const next = 'Email,Job Title,Company,City\nbo@acme.example,Lead Engineer,Acme Group,Pune\n';
    const keep = await uploadOk(owner.browser, owner.ws, next);
    const p = await preview(owner.browser, owner.ws, keep.id);
    expect(p.conflicts.map((c) => [c.label, c.count, c.samples[0]?.existing, c.samples[0]?.incoming])).toEqual([
      ['Company', 1, 'Acme', 'Acme Group'],
      ['Job title', 1, 'Engineer', 'Lead Engineer'],
    ]);
    expect(p.counts?.flags.conflict).toBe(1);
    expect((await confirm(owner.browser, owner.ws, keep, { policy: { title: 'replace' } })).statusCode).toBe(202);
    await waitForImport(owner.browser, owner.ws, keep.id);
    const [lead] = (await queryLeads(owner.browser, owner.ws)).rows;
    expect(lead).toMatchObject({ title: 'Lead Engineer', company: 'Acme', location: 'Pune' });
  });

  it('starts one import however many times it is confirmed, and concurrent imports never duplicate a lead', async () => {
    const owner = await signIn('omar');
    const rows = (from: number) =>
      ['Email', ...Array.from({ length: 300 }, (_, i) => `p${String(from + i)}@overlap.example`)].join('\n');
    const a = await uploadOk(owner.browser, owner.ws, rows(0), 'a.csv');
    const b = await uploadOk(owner.browser, owner.ws, rows(150), 'b.csv');
    const results = await Promise.all([
      confirm(owner.browser, owner.ws, a),
      confirm(owner.browser, owner.ws, a),
      confirm(owner.browser, owner.ws, b),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 202, 202]);
    const [doneA, doneB] = await Promise.all([
      waitForImport(owner.browser, owner.ws, a.id),
      waitForImport(owner.browser, owner.ws, b.id),
    ]);
    expect([doneA.status, doneB.status]).toEqual(['completed', 'completed']);
    expect((doneA.summary?.created ?? 0) + (doneB.summary?.created ?? 0)).toBe(450);
    expect((await queryLeads(owner.browser, owner.ws)).total).toBe(450);
    const jobs = await adminQuery<{ n: number }>(
      cluster.adminUrl,
      database.name,
      `select count(*)::int as n from pgboss.job where name = 'lead-import' and data->>'importId' = $1`,
      [a.id],
    );
    expect(jobs.rows[0]?.n).toBe(1);
  });

  it('changes nothing when an import fails part-way, and can be retried', async () => {
    const owner = await signIn('pia');
    // Fail after the leads were inserted, on the first tag link.
    await adminQuery(
      cluster.adminUrl,
      database.name,
      `create function coldoutbox.test_fail_tags() returns trigger language plpgsql as $$
       begin raise exception 'injected failure'; end $$;
       create trigger test_fail_tags before insert on coldoutbox.lead_tags
       for each statement execute function coldoutbox.test_fail_tags();`,
    );
    try {
      const detail = await uploadOk(owner.browser, owner.ws, 'Email,Tags\nx1@fail.example,t\nx2@fail.example,t\n');
      expect((await confirm(owner.browser, owner.ws, detail)).statusCode).toBe(202);
      const failed = await waitForImport(owner.browser, owner.ws, detail.id, (d) => d.status === 'failed', 90_000);
      expect(failed.failureMessage).toBe('The import failed and changed nothing. Retry it, or upload the file again.');
      expect((await queryLeads(owner.browser, owner.ws, { archived: 'include' })).total).toBe(0);
      const rows = await adminQuery<{ n: number }>(
        cluster.adminUrl,
        database.name,
        `select (select count(*) from coldoutbox.lead_source_rows where import_id = $1)::int as n`,
        [detail.id],
      );
      expect(rows.rows[0]?.n).toBe(0);
    } finally {
      await adminQuery(
        cluster.adminUrl,
        database.name,
        'drop trigger test_fail_tags on coldoutbox.lead_tags; drop function coldoutbox.test_fail_tags();',
      );
    }
    const list = importList.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/imports`)).json(),
    );
    const failedId = list.imports[0]?.id ?? '';
    const retry = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/imports/${failedId}/retry`);
    expect(retry.statusCode).toBe(202);
    const done = await waitForImport(owner.browser, owner.ws, failedId);
    expect(done.status).toBe('completed');
    expect((await queryLeads(owner.browser, owner.ws)).total).toBe(2);
  });

  it('cancels an import that has not started and removes its rows', async () => {
    const owner = await signIn('quin');
    const detail = await uploadOk(owner.browser, owner.ws, SMALL);
    const res = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/imports/${detail.id}/cancel`);
    expect(res.statusCode).toBe(200);
    expect((await getImportDetail(owner.browser, owner.ws, detail.id)).status).toBe('cancelled');
    const rows = await adminQuery<{ n: number }>(
      cluster.adminUrl,
      database.name,
      'select count(*)::int as n from coldoutbox.import_rows where import_id = $1',
      [detail.id],
    );
    expect(rows.rows[0]?.n).toBe(0);
    expect((await confirm(owner.browser, owner.ws, detail)).statusCode).toBe(409);
  });
});

describe('permissions and isolation', () => {
  it('brings an older remembered mapping up to date for stages and lists, but keeps a newer "Leave out"', async () => {
    const owner = await signIn('remember');
    const body = 'Email,Stage,Lists\nr1@remember.example,Shortlisted,Warm\n';
    // An import confirmed before stages and lists existed: those columns were left out, and it
    // has no mapping version in its options.
    const old = await importFile(owner.browser, owner.ws, body, {
      name: 'old.csv',
      mapping: (m) => m.map((x, i) => (i === 0 ? x : { target: 'ignore' })),
    });
    await adminQuery(
      cluster.adminUrl,
      database.name,
      `update coldoutbox.imports set options = options - 'mappingTargets' where id = $1`,
      [old.id],
    );
    const next = await uploadOk(owner.browser, owner.ws, body.replace('r1@', 'r2@'), 'next.csv');
    expect(next.mapping.map((m) => m.target)).toEqual(['email', 'stage', 'lists']);
    await confirm(owner.browser, owner.ws, next);
    await waitForImport(owner.browser, owner.ws, next.id);

    // A person now leaves Stage out on purpose; that choice is remembered as it is.
    const chosen = await uploadOk(owner.browser, owner.ws, body.replace('r1@', 'r3@'), 'chosen.csv');
    const left = await setMapping(owner.browser, owner.ws, chosen, (m) =>
      mapColumn(chosen.headers, m, 'Stage', { target: 'ignore' }),
    );
    await confirm(owner.browser, owner.ws, left);
    await waitForImport(owner.browser, owner.ws, left.id);
    const after = await uploadOk(owner.browser, owner.ws, body.replace('r1@', 'r4@'), 'after.csv');
    expect(after.mapping.map((m) => m.target)).toEqual(['email', 'ignore', 'lists']);
  });

  it('lets owners and operators import, reviewers only look, and viewers neither', async () => {
    const owner = await signIn('rafe');
    const operator = await join(owner, 'operator', 'rafeop');
    const reviewer = await join(owner, 'reviewer', 'raferev');
    const viewer = await join(owner, 'viewer', 'rafeview');
    const done = await importFile(operator.browser, owner.ws, 'Email\nshared@team.example\n');
    expect(done.status).toBe('completed');
    expect((await queryLeads(reviewer.browser, owner.ws)).total).toBe(1);
    const refused = await upload(reviewer.browser, owner.ws, 'Email\nx@team.example\n');
    expect([refused.statusCode, error(refused).code]).toEqual([403, 'permission_denied']);
    const viewerRead = await viewer.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/query`, {
      payload: {},
    });
    expect([viewerRead.statusCode, error(viewerRead).code]).toEqual([403, 'permission_denied']);
    const reviewerCsv = await reviewer.browser.request(
      'GET',
      `/api/v1/workspaces/${owner.ws}/imports/${done.id}/problems.csv`,
    );
    expect(reviewerCsv.statusCode).toBe(403);
  });

  it('hides one workspace’s imports and leads from another, even with guessed IDs', async () => {
    const a = await signIn('sara');
    const b = await signIn('tomas');
    const done = await importFile(a.browser, a.ws, 'Email\nprivate@a.example\n');
    const lead = (await queryLeads(a.browser, a.ws)).rows[0];
    for (const [method, url] of [
      ['GET', `/api/v1/workspaces/${a.ws}/imports/${done.id}`],
      ['GET', `/api/v1/workspaces/${a.ws}/leads/${lead?.id ?? ''}`],
      ['POST', `/api/v1/workspaces/${a.ws}/leads/query`],
    ] as const) {
      const res = await b.browser.request(method, url, method === 'POST' ? { payload: {} } : {});
      expect([res.statusCode, error(res).code]).toEqual([404, 'workspace_not_found']);
    }
    // B's own workspace with A's record IDs: not found, never A's data.
    const viaOwn = await b.browser.request('GET', `/api/v1/workspaces/${b.ws}/imports/${done.id}`);
    expect([viaOwn.statusCode, error(viaOwn).code]).toEqual([404, 'import_not_found']);
    const leadViaOwn = await b.browser.request('GET', `/api/v1/workspaces/${b.ws}/leads/${lead?.id ?? ''}`);
    expect([leadViaOwn.statusCode, error(leadViaOwn).code]).toEqual([404, 'lead_not_found']);
    const confirmOther = await b.browser.request('POST', `/api/v1/workspaces/${b.ws}/imports/${done.id}/retry`);
    expect(confirmOther.statusCode).toBe(404);
    // An upload to A's workspace by B is refused before the body is read.
    const res = await upload(b.browser, a.ws, 'Email\nintruder@b.example\n');
    expect(res.statusCode).toBe(404);
    expect((await queryLeads(a.browser, a.ws)).total).toBe(1);
  });

  it('refuses an upload without a session or CSRF token before reading it', async () => {
    const owner = await signIn('uri');
    const anonymous = new TestBrowser(h.app);
    const res = await upload(anonymous, owner.ws, 'Email\nx@y.example\n');
    expect(res.statusCode).toBe(401);
    const noCsrf = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/imports?name=x.csv`, {
      payload: Buffer.from('Email\nx@y.example\n'),
      headers: { 'content-type': 'application/octet-stream' },
      csrf: false,
    });
    expect(error(noCsrf).code).toBe('csrf_failed');
  });
});
