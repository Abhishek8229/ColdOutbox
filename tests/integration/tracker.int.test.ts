/**
 * The lead tracker on real PostgreSQL (S02: 1.28, 1.29, 1.33, 1.34, 1.36):
 * stages, lists, saved views, editing one lead, adding one by hand, bulk
 * changes with a preview count, and spreadsheet-safe exports that re-import
 * without changes. Permissions and workspace isolation for each.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  activityPage,
  bulkResult,
  createdId,
  createdInvitation,
  errorBody,
  invitationAccepted,
  leadDetail,
  leadSettings,
} from '@coldoutbox/contracts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { importFile, launchWorker, preview, queryLeads, uploadOk } from '../support/leads-harness.ts';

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

async function join(owner: Awaited<ReturnType<typeof signIn>>, role: 'operator' | 'reviewer', label: string) {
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

const settings = async (browser: TestBrowser, ws: string) =>
  leadSettings.parse((await browser.request('GET', `/api/v1/workspaces/${ws}/lead-settings`)).json());

const FILE = [
  'Email,First Name,Last Name,Job Title,Company,Company Domain,Tags,Notes',
  'ana@acme.test,Ana,Silva,Engineer,Acme,acme.test,remote,"=HYPERLINK(""http://x.test"")"',
  'ben@acme.test,Ben,Okafor,CTO,Acme,acme.test,,',
  'chen@beta.test,Chen,Wu,Recruiter,Beta,beta.test,remote,"Café, ""quoted"" and 日本"',
  'dana@gamma.test,Dana,Moreau,Founder,Gamma,gamma.test,,+44 20 7946 0000',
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

describe('stages, lists and saved views', () => {
  it('starts each workspace with stages it can rename, reorder and remove', async () => {
    const owner = await signIn('abel');
    const reviewer = await join(owner, 'reviewer', 'abelrev');
    const s = await settings(owner.browser, owner.ws);
    expect(s.stages.map((x) => x.name)).toEqual([
      'Shortlisted',
      'Contacted',
      'Replied',
      'Referred',
      'Interview',
      'Offer',
      'Not a fit',
      'Closed',
    ]);
    const add = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/stages`, {
      payload: { name: 'Coffee chat', kind: 'positive' },
    });
    expect(add.statusCode).toBe(201);
    const id = createdId.parse(add.json()).id;
    const taken = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/stages`, {
      payload: { name: ' coffee CHAT ' },
    });
    expect([taken.statusCode, error(taken).code]).toEqual([409, 'name_taken']);
    const refused = await reviewer.browser.request('POST', `/api/v1/workspaces/${owner.ws}/stages`, {
      payload: { name: 'Mine' },
    });
    expect(refused.statusCode).toBe(403);

    await importFile(owner.browser, owner.ws, FILE);
    const ana = (await queryLeads(owner.browser, owner.ws, { search: 'ana@' })).rows[0];
    const detail = leadDetail.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/${ana?.id ?? ''}`)).json(),
    );
    await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}/leads/${detail.id}`, {
      payload: { version: detail.version, stageId: id },
    });
    const referred = (await settings(owner.browser, owner.ws)).stages.find((x) => x.name === 'Referred');
    const del = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/stages/${id}/delete`, {
      payload: { moveTo: referred?.id ?? null },
    });
    expect(del.statusCode).toBe(204);
    expect((await queryLeads(owner.browser, owner.ws, { stageIds: [referred?.id ?? ''] })).total).toBe(1);

    const ids = (await settings(owner.browser, owner.ws)).stages.map((x) => x.id).reverse();
    expect(
      (await owner.browser.request('PUT', `/api/v1/workspaces/${owner.ws}/stages/order`, { payload: { ids } }))
        .statusCode,
    ).toBe(204);
    expect((await settings(owner.browser, owner.ws)).stages[0]?.name).toBe('Closed');
  });

  it('counts each person once across overlapping lists', async () => {
    const owner = await signIn('bria');
    await importFile(owner.browser, owner.ws, FILE);
    const make = async (name: string) =>
      createdId.parse(
        (await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/lists`, { payload: { name } })).json(),
      ).id;
    const a = await make('Warm');
    const b = await make('Backend');
    const all = (await queryLeads(owner.browser, owner.ws, { sort: 'email' })).rows;
    const add = async (listId: string, ids: string[]) => {
      const res = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, {
        payload: {
          selection: { kind: 'ids', ids },
          action: { type: 'add_to_list', listId },
          expectedMatched: ids.length,
        },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    await add(
      a,
      all.slice(0, 3).map((r) => r.id),
    );
    await add(
      b,
      all.slice(1, 4).map((r) => r.id),
    );
    const lists = (await settings(owner.browser, owner.ws)).lists;
    expect(lists.map((l) => [l.name, l.count])).toEqual([
      ['Backend', 3],
      ['Warm', 3],
    ]);
    // Both lists together hold four distinct people, not six.
    expect((await queryLeads(owner.browser, owner.ws, { listIds: [a, b] })).total).toBe(4);
  });

  it('saves a view under a name and replaces it when saved again', async () => {
    const owner = await signIn('cyra');
    const save = (query: object) =>
      owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/views`, { payload: { name: 'CTOs', query } });
    expect((await save({ title: 'cto' })).statusCode).toBe(201);
    expect((await save({ title: 'cto', attention: ['shared'] })).statusCode).toBe(201);
    const views = (await settings(owner.browser, owner.ws)).views;
    expect(views).toHaveLength(1);
    expect(views[0]?.query).toEqual({ title: 'cto', attention: ['shared'] });
    const del = await owner.browser.request('DELETE', `/api/v1/workspaces/${owner.ws}/views/${views[0]?.id ?? ''}`);
    expect(del.statusCode).toBe(204);
  });
});

describe('editing and adding leads', () => {
  it('edits from the version a person saw, rechecks the company domain and records what changed', async () => {
    const owner = await signIn('dax');
    await importFile(owner.browser, owner.ws, FILE);
    const ben = (await queryLeads(owner.browser, owner.ws, { search: 'ben@' })).rows[0];
    const before = leadDetail.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/${ben?.id ?? ''}`)).json(),
    );
    const res = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}/leads/${before.id}`, {
      payload: {
        version: before.version,
        fields: { title: '  Chief  Technology Officer ', companyDomain: 'https://www.other.test/about', city: '' },
        priority: 3,
        tags: ['decision maker', 'Decision Maker'],
        customFields: { 'Met at': 'Meetup' },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const after = leadDetail.parse(res.json());
    expect(after).toMatchObject({ version: before.version + 1, priority: 3, customFields: { 'Met at': 'Meetup' } });
    expect(after.fields).toMatchObject({ title: 'Chief Technology Officer', companyDomain: 'other.test', city: null });
    expect(after.checks.companyMatch).toBe('mismatch');
    expect(after.tags.map((t) => t.name)).toEqual(['decision maker']);
    expect(after.email).toBe('ben@acme.test');

    const stale = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}/leads/${before.id}`, {
      payload: { version: before.version, fields: { title: 'Overwrite' } },
    });
    expect([stale.statusCode, error(stale).code]).toEqual([409, 'lead_changed']);

    const history = activityPage.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`)).json(),
    );
    const entry = history.entries.find((e) => e.action === 'lead.updated');
    expect(entry?.reason).toBe('Changed: job title, company domain, priority, custom fields, tags.');
    expect(JSON.stringify(history)).not.toMatch(/ben@acme|Chief Technology|Meetup/);
  });

  it('adds a lead by hand, once, with a source record that says so', async () => {
    const owner = await signIn('edda');
    const add = (email: string) =>
      owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads`, {
        payload: { email, fields: { firstName: 'Eve', company: 'Delta' }, tags: ['met in person'] },
      });
    const res = await add(' Eve@Delta.TEST ');
    expect(res.statusCode, res.body).toBe(201);
    const lead = leadDetail.parse(res.json());
    expect(lead).toMatchObject({ email: 'Eve@delta.test', createdVia: 'manual' });
    expect(lead.sources[0]).toMatchObject({ sourceName: 'Added by hand', importId: null });
    const twice = await add('eve@delta.test');
    expect([twice.statusCode, error(twice).code]).toEqual([409, 'lead_exists']);
    const bad = await add('eve at delta');
    expect([bad.statusCode, error(bad).message]).toEqual([422, 'The address contains spaces.']);
  });

  it('refuses edits from reviewers and from other workspaces', async () => {
    const owner = await signIn('fern');
    const reviewer = await join(owner, 'reviewer', 'fernrev');
    const other = await signIn('gus');
    await importFile(owner.browser, owner.ws, FILE);
    const lead = (await queryLeads(owner.browser, owner.ws)).rows[0];
    const payload = { payload: { version: 1, fields: { title: 'x' } } };
    expect(
      (await reviewer.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}/leads/${lead?.id ?? ''}`, payload))
        .statusCode,
    ).toBe(403);
    const cross = await other.browser.request(
      'PATCH',
      `/api/v1/workspaces/${other.ws}/leads/${lead?.id ?? ''}`,
      payload,
    );
    expect([cross.statusCode, error(cross).code]).toEqual([404, 'lead_not_found']);
  });
});

describe('bulk changes (1.33)', () => {
  it('previews the count, applies only that count and refuses when the selection changed', async () => {
    const owner = await signIn('hana');
    await importFile(owner.browser, owner.ws, FILE);
    const filter = { company: 'acme' };
    const body = { selection: { kind: 'filter', filter }, action: { type: 'add_tag', tag: 'acme team' } };
    const p = bulkResult.parse(
      (
        await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk/preview`, { payload: body })
      ).json(),
    );
    expect(p).toEqual({ matched: 2, willChange: 2, unchanged: 0 });
    // Someone adds another Acme lead between the preview and the change.
    await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads`, {
      payload: { email: 'new@acme.test', fields: { company: 'Acme' } },
    });
    const changed = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, {
      payload: { ...body, expectedMatched: 2 },
    });
    expect([changed.statusCode, error(changed).code]).toEqual([409, 'selection_changed']);
    expect((await queryLeads(owner.browser, owner.ws, { search: 'acme team' })).total).toBe(0);
    const ok = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, {
      payload: { ...body, expectedMatched: 3 },
    });
    expect(bulkResult.parse(ok.json())).toEqual({ matched: 3, willChange: 3, unchanged: 0 });
    const tagged = await queryLeads(owner.browser, owner.ws, { company: 'acme' });
    expect(tagged.rows.every((r) => r.tags.includes('acme team'))).toBe(true);
  });

  it('archives and restores without lifting a do-not-contact entry', async () => {
    const owner = await signIn('ivo');
    await importFile(owner.browser, owner.ws, FILE);
    const ids = (await queryLeads(owner.browser, owner.ws)).rows.map((r) => r.id);
    const run = async (action: object, expected: number) => {
      const res = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, {
        payload: { selection: { kind: 'ids', ids }, action, expectedMatched: expected },
      });
      expect(res.statusCode, res.body).toBe(200);
      return bulkResult.parse(res.json());
    };
    expect(await run({ type: 'do_not_contact' }, 4)).toMatchObject({ willChange: 4 });
    expect(await run({ type: 'archive' }, 4)).toMatchObject({ willChange: 4 });
    expect((await queryLeads(owner.browser, owner.ws)).total).toBe(0);
    expect((await queryLeads(owner.browser, owner.ws, { archived: 'only' })).total).toBe(4);
    expect(await run({ type: 'restore' }, 4)).toMatchObject({ willChange: 4 });
    const after = await queryLeads(owner.browser, owner.ws);
    expect(after.total).toBe(4);
    expect(after.rows.every((r) => r.checks.suppressed)).toBe(true);
    // A re-import after archiving changes nothing about the block.
    const again = await uploadOk(owner.browser, owner.ws, FILE);
    expect((await preview(owner.browser, owner.ws, again.id)).counts?.flags.suppressed).toBe(4);
  });

  it('needs the right role, and ignores IDs from another workspace', async () => {
    const owner = await signIn('jody');
    const reviewer = await join(owner, 'reviewer', 'jodyrev');
    const operator = await join(owner, 'operator', 'jodyop');
    const other = await signIn('kim');
    await importFile(owner.browser, owner.ws, FILE);
    const mine = (await queryLeads(owner.browser, owner.ws)).rows.map((r) => r.id);
    const body = { selection: { kind: 'ids', ids: mine }, action: { type: 'archive' }, expectedMatched: 4 };
    expect(
      (await reviewer.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, { payload: body }))
        .statusCode,
    ).toBe(403);
    const dnc = { ...body, action: { type: 'do_not_contact' } };
    expect(
      (await reviewer.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, { payload: dnc }))
        .statusCode,
    ).toBe(403);
    // Another workspace naming these IDs in its own workspace matches nothing.
    const p = bulkResult.parse(
      (
        await other.browser.request('POST', `/api/v1/workspaces/${other.ws}/leads/bulk/preview`, {
          payload: { selection: body.selection, action: body.action },
        })
      ).json(),
    );
    expect(p.matched).toBe(0);
    const cross = await other.browser.request('POST', `/api/v1/workspaces/${other.ws}/leads/bulk`, { payload: body });
    expect(error(cross).code).toBe('selection_changed');
    expect((await queryLeads(owner.browser, owner.ws)).total).toBe(4);
    expect(
      (await operator.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, { payload: body }))
        .statusCode,
    ).toBe(200);
  });
});

describe('export (1.36)', () => {
  it('writes safe spreadsheet values and characters, and re-imports without any change', async () => {
    const owner = await signIn('lou');
    await importFile(owner.browser, owner.ws, FILE, { sourceName: 'Synthetic' });
    const res = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/export`, {
      payload: { selection: { kind: 'filter', filter: {} } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="coldoutbox-leads-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    const csv = res.body;
    expect(csv.startsWith('\uFEFFEmail,First name,Last name,Full name,Job Title,')).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""http://x.test"")"`);
    expect(csv).toContain("'+44 20 7946 0000");
    expect(csv).toContain('"Café, ""quoted"" and 日本"');
    expect(csv.split('\r\n').filter(Boolean)).toHaveLength(5);

    // Round trip: the export is a file ColdOutbox reads back as the same leads.
    const back = await uploadOk(owner.browser, owner.ws, csv, 'export.csv');
    const p = await preview(owner.browser, owner.ws, back.id);
    expect(p.counts).toMatchObject({ rows: 4, created: 0, updated: 0, unchanged: 4, invalid_email: 0 });
    expect(p.conflicts).toEqual([]);

    // A filtered export holds exactly what the filter shows.
    const filtered = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/export`, {
      payload: { selection: { kind: 'filter', filter: { company: 'acme' } } },
    });
    expect(filtered.body.split('\r\n').filter(Boolean)).toHaveLength(3);
    const history = activityPage.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`)).json(),
    );
    expect(history.entries.filter((e) => e.action === 'leads.exported').map((e) => e.reason)).toEqual([
      '2 leads exported to CSV with spreadsheet-safe values.',
      '4 leads exported to CSV with spreadsheet-safe values.',
    ]);
  });

  it('lets only owners and operators export, and only their own workspace', async () => {
    const owner = await signIn('mara');
    const reviewer = await join(owner, 'reviewer', 'mararev');
    const other = await signIn('nils');
    await importFile(owner.browser, owner.ws, FILE);
    const body = { payload: { selection: { kind: 'filter', filter: {} } } };
    expect(
      (await reviewer.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/export`, body)).statusCode,
    ).toBe(403);
    expect((await other.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/export`, body)).statusCode).toBe(
      404,
    );
    const ids = (await queryLeads(owner.browser, owner.ws)).rows.map((r) => r.id);
    const own = await other.browser.request('POST', `/api/v1/workspaces/${other.ws}/leads/export`, {
      payload: { selection: { kind: 'ids', ids } },
    });
    expect(own.body.split('\r\n').filter(Boolean)).toHaveLength(1);
  });
});
