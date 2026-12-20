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
  leadFacets,
  leadSettings,
} from '@coldoutbox/contracts';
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

/** Preview a bulk change, then apply exactly what was previewed (count and selection key). */
async function bulk(browser: TestBrowser, ws: string, selection: object, action: object) {
  const p = bulkResult.parse(
    (
      await browser.request('POST', `/api/v1/workspaces/${ws}/leads/bulk/preview`, { payload: { selection, action } })
    ).json(),
  );
  return browser.request('POST', `/api/v1/workspaces/${ws}/leads/bulk`, {
    payload: { selection, action, expectedMatched: p.matched, selectionKey: p.selectionKey },
  });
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
    const ana = (await queryLeads(owner.browser, owner.ws, { search: 'ana@acme.test' })).rows[0];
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
      const res = await bulk(owner.browser, owner.ws, { kind: 'ids', ids }, { type: 'add_to_list', listId });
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

  it('records kind changes, moves archived leads off a removed stage and keeps separators out of tag names (review findings)', async () => {
    const owner = await signIn('cleo');
    const reviewer = await join(owner, 'reviewer', 'cleorev');
    await importFile(owner.browser, owner.ws, FILE);
    const s = await settings(owner.browser, owner.ws);
    const stage = s.stages.find((x) => x.name === 'Offer');
    const ids = (await queryLeads(owner.browser, owner.ws)).rows.map((r) => r.id);
    expect(
      (await bulk(owner.browser, owner.ws, { kind: 'ids', ids }, { type: 'set_stage', stageId: stage?.id })).statusCode,
    ).toBe(200);
    expect(
      (await bulk(owner.browser, owner.ws, { kind: 'ids', ids: ids.slice(0, 1) }, { type: 'archive' })).statusCode,
    ).toBe(200);

    const kind = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}/stages/${stage?.id ?? ''}`, {
      payload: { name: 'Offer', kind: 'closed' },
    });
    expect(kind.statusCode).toBe(204);
    const history = activityPage.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`)).json(),
    );
    expect(history.entries.find((e) => e.action === 'stage.changed')?.reason).toBe('"Offer" now counts as "Finished".');

    // Removing the stage with "no stage" moves every lead, archived ones too.
    const del = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/stages/${stage?.id ?? ''}/delete`, {
      payload: { moveTo: null },
    });
    expect(del.statusCode).toBe(204);
    expect((await settings(owner.browser, owner.ws)).stages.some((x) => x.id === stage?.id)).toBe(false);
    expect((await queryLeads(owner.browser, owner.ws, { archived: 'include', noStage: true })).total).toBe(4);
    const same = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/stages/${s.stages[0]?.id ?? ''}/delete`,
      {
        payload: { moveTo: s.stages[0]?.id },
      },
    );
    expect([same.statusCode, error(same).code]).toEqual([409, 'same_stage']);
    const partial = await owner.browser.request('PUT', `/api/v1/workspaces/${owner.ws}/stages/order`, {
      payload: { ids: [s.stages[0]?.id] },
    });
    expect(partial.statusCode).toBe(409);

    const tag = (await queryLeads(owner.browser, owner.ws)).rows.find((r) => r.tags.length > 0);
    const facets = leadFacets.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/facets`)).json(),
    );
    const remote = facets.tags.find((t) => t.name === tag?.tags[0]);
    const comma = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}/tags/${remote?.id ?? ''}`, {
      payload: { name: 'Sales, EMEA' },
    });
    expect([comma.statusCode, error(comma).code]).toEqual([422, 'tag_separator']);

    // Reviewers can look at settings but change none of them.
    expect((await reviewer.browser.request('GET', `/api/v1/workspaces/${owner.ws}/lead-settings`)).statusCode).toBe(
      200,
    );
    for (const [method, path, payload] of [
      ['POST', 'lists', { name: 'Mine' }],
      ['PATCH', `tags/${remote?.id ?? ''}`, { name: 'x' }],
      ['POST', 'views', { name: 'Mine', query: {} }],
      ['PUT', 'stages/order', { ids: [] }],
      ['POST', `stages/${s.stages[0]?.id ?? ''}/delete`, { moveTo: null }],
    ] as const) {
      const res = await reviewer.browser.request(method, `/api/v1/workspaces/${owner.ws}/${path}`, { payload });
      expect(res.statusCode, `${method} ${path}`).toBe(403);
    }
  });
});

describe('editing and adding leads', () => {
  it('puts one lead on a list and takes it off, with history, only within its workspace', async () => {
    const owner = await signIn('lina');
    const reviewer = await join(owner, 'reviewer', 'linarev');
    const other = await signIn('marco');
    await importFile(owner.browser, owner.ws, FILE);
    const lead = (await queryLeads(owner.browser, owner.ws, { search: 'ana@acme.test' })).rows[0];
    const listId = createdId.parse(
      (
        await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/lists`, {
          payload: { name: 'Warm intros' },
        })
      ).json(),
    ).id;
    const path = `/api/v1/workspaces/${owner.ws}/leads/${lead?.id ?? ''}/lists/${listId}`;
    const added = await owner.browser.request('PUT', path);
    expect(added.statusCode, added.body).toBe(200);
    expect(leadDetail.parse(added.json()).lists.map((l) => l.name)).toEqual(['Warm intros']);
    // Adding again changes nothing and writes no second history entry.
    expect((await owner.browser.request('PUT', path)).statusCode).toBe(200);
    expect((await queryLeads(owner.browser, owner.ws, { listIds: [listId] })).total).toBe(1);

    expect((await reviewer.browser.request('PUT', path)).statusCode).toBe(403);
    expect((await other.browser.request('PUT', path)).statusCode).toBe(404);
    // Another workspace's list cannot be used with this lead, even from the right workspace path.
    const foreignList = createdId.parse(
      (
        await other.browser.request('POST', `/api/v1/workspaces/${other.ws}/lists`, { payload: { name: 'Theirs' } })
      ).json(),
    ).id;
    const crossed = await owner.browser.request(
      'PUT',
      `/api/v1/workspaces/${owner.ws}/leads/${lead?.id ?? ''}/lists/${foreignList}`,
    );
    expect(crossed.statusCode).toBe(404);

    const removed = await owner.browser.request('DELETE', path);
    expect(leadDetail.parse(removed.json()).lists).toEqual([]);
    const history = leadDetail.parse(removed.json()).history.map((h) => h.reason);
    expect(history.filter((r) => r === 'Added to the list "Warm intros".')).toHaveLength(1);
    expect(history).toContain('Removed from the list "Warm intros".');
  });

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
    expect(p).toMatchObject({ matched: 2, willChange: 2, unchanged: 0 });
    expect(p.selectionKey).toMatch(/^[0-9a-f]{64}$/);
    // Someone adds another Acme lead between the preview and the change.
    await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads`, {
      payload: { email: 'new@acme.test', fields: { company: 'Acme' } },
    });
    const changed = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, {
      payload: { ...body, expectedMatched: 2, selectionKey: p.selectionKey },
    });
    expect([changed.statusCode, error(changed).code]).toEqual([409, 'selection_changed']);
    expect((await queryLeads(owner.browser, owner.ws, { search: 'acme team' })).total).toBe(0);
    const ok = await bulk(owner.browser, owner.ws, body.selection, body.action);
    expect(bulkResult.parse(ok.json())).toMatchObject({ matched: 3, willChange: 3, unchanged: 0 });
    const tagged = await queryLeads(owner.browser, owner.ws, { company: 'acme' });
    expect(tagged.rows.every((r) => r.tags.includes('acme team'))).toBe(true);
  });

  it('refuses a filter change when different leads match, even at the same count (review finding)', async () => {
    const owner = await signIn('hari');
    await importFile(owner.browser, owner.ws, FILE);
    const s = await settings(owner.browser, owner.ws);
    const stage = s.stages[0]?.id ?? '';
    const [a, b] = (await queryLeads(owner.browser, owner.ws, { sort: 'email' })).rows;
    expect(
      (await bulk(owner.browser, owner.ws, { kind: 'ids', ids: [a?.id] }, { type: 'set_stage', stageId: stage }))
        .statusCode,
    ).toBe(200);
    const selection = { kind: 'filter', filter: { stageIds: [stage] } };
    const action = { type: 'archive' };
    const p = bulkResult.parse(
      (
        await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk/preview`, {
          payload: { selection, action },
        })
      ).json(),
    );
    expect(p.matched).toBe(1);
    // A moves out of the stage and B moves in: still one lead, but not the one reviewed.
    expect(
      (await bulk(owner.browser, owner.ws, { kind: 'ids', ids: [a?.id] }, { type: 'set_stage', stageId: null }))
        .statusCode,
    ).toBe(200);
    expect(
      (await bulk(owner.browser, owner.ws, { kind: 'ids', ids: [b?.id] }, { type: 'set_stage', stageId: stage }))
        .statusCode,
    ).toBe(200);
    const res = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk`, {
      payload: { selection, action, expectedMatched: 1, selectionKey: p.selectionKey },
    });
    expect([res.statusCode, error(res).code]).toEqual([409, 'selection_changed']);
    expect((await queryLeads(owner.browser, owner.ws, { archived: 'only' })).total).toBe(0);
  });

  it('raises the version on tag changes, so an editor open from before is refused (review finding)', async () => {
    const owner = await signIn('hedy');
    await importFile(owner.browser, owner.ws, FILE);
    const lead = (await queryLeads(owner.browser, owner.ws, { search: 'ben@' })).rows[0];
    const before = leadDetail.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/${lead?.id ?? ''}`)).json(),
    );
    expect(
      (await bulk(owner.browser, owner.ws, { kind: 'ids', ids: [before.id] }, { type: 'add_tag', tag: 'urgent' }))
        .statusCode,
    ).toBe(200);
    const stale = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}/leads/${before.id}`, {
      payload: { version: before.version, fields: { title: 'Edited' }, tags: [] },
    });
    expect([stale.statusCode, error(stale).code]).toEqual([409, 'lead_changed']);
    expect((await queryLeads(owner.browser, owner.ws, { search: 'ben@' })).rows[0]?.tags).toEqual(['urgent']);
  });

  it('shows a bulk change in the history of each lead it changed, and only those (cleanup)', async () => {
    const owner = await signIn('hist');
    const other = await signIn('hist2');
    await importFile(owner.browser, owner.ws, FILE);
    const s = await settings(owner.browser, owner.ws);
    const offer = s.stages.find((x) => x.name === 'Offer')?.id ?? '';
    const rows = (await queryLeads(owner.browser, owner.ws, { sort: 'email' })).rows;
    const ids = rows.map((r) => r.id);
    const first = ids[0] ?? '';
    // One lead already has the stage, so the bulk change does not change it.
    await bulk(owner.browser, owner.ws, { kind: 'ids', ids: [first] }, { type: 'set_stage', stageId: offer });
    const res = await bulk(owner.browser, owner.ws, { kind: 'ids', ids }, { type: 'set_stage', stageId: offer });
    expect(bulkResult.parse(res.json())).toMatchObject({ matched: 4, willChange: 3, unchanged: 1 });
    const reason = 'Stage set to "Offer" for 3 of 4 selected leads, after a preview of the same leads.';
    const historyOf = async (b: TestBrowser, ws: string, id: string) =>
      leadDetail
        .parse((await b.request('GET', `/api/v1/workspaces/${ws}/leads/${id}`)).json())
        .history.map((h) => h.reason);
    for (const id of ids.slice(1)) expect(await historyOf(owner.browser, owner.ws, id)).toContain(reason);
    expect(await historyOf(owner.browser, owner.ws, first)).not.toContain(reason);
    // The text is written once, in the workspace history; each lead holds only a link to it.
    const links = await adminQuery<{ n: number }>(
      cluster.adminUrl,
      database.name,
      `select count(*)::int as n from coldoutbox.lead_activity la
         join coldoutbox.activity_events e on e.workspace_id = la.workspace_id and e.id = la.event_id
        where la.workspace_id = $1 and e.reason = $2`,
      [owner.ws, reason],
    );
    expect(links.rows[0]?.n).toBe(3);
    const events = activityPage
      .parse((await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`)).json())
      .entries.filter((e) => e.reason === reason);
    expect(events).toHaveLength(1);

    // Do not contact and a stage removal are linked to the leads they reached, too.
    await bulk(owner.browser, owner.ws, { kind: 'ids', ids: [first] }, { type: 'do_not_contact' });
    expect(await historyOf(owner.browser, owner.ws, first)).toContain('1 address added to the do-not-contact list.');
    await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/stages/${offer}/delete`, {
      payload: { moveTo: null },
    });
    for (const id of ids)
      expect(await historyOf(owner.browser, owner.ws, id)).toContain('"Offer" removed. 4 leads moved to "no stage".');

    // Another workspace sees none of it, and the runtime role cannot rewrite or remove the links.
    expect((await other.browser.request('GET', `/api/v1/workspaces/${other.ws}/leads/${first}`)).statusCode).toBe(404);
    const client = await h.pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('coldoutbox.workspace_id', $1, true)`, [owner.ws]);
      await client.query('savepoint s');
      await expect(client.query('update coldoutbox.lead_activity set lead_id = lead_id')).rejects.toThrow(
        /permission denied/,
      );
      await client.query('rollback to savepoint s');
      await expect(client.query('delete from coldoutbox.lead_activity')).rejects.toThrow(/permission denied/);
      // From another workspace's context the links are invisible, and none can be added for these leads.
      await client.query('rollback to savepoint s');
      await client.query(`select set_config('coldoutbox.workspace_id', $1, true)`, [other.ws]);
      expect((await client.query('select count(*)::int as n from coldoutbox.lead_activity')).rows[0]).toEqual({ n: 0 });
      await client.query('savepoint t');
      await expect(
        client.query(
          'insert into coldoutbox.lead_activity (workspace_id, lead_id, event_id) values ($1, $2, gen_random_uuid())',
          [owner.ws, first],
        ),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('archives and restores without lifting a do-not-contact entry', async () => {
    const owner = await signIn('ivo');
    await importFile(owner.browser, owner.ws, FILE);
    const ids = (await queryLeads(owner.browser, owner.ws)).rows.map((r) => r.id);
    const run = async (action: object, expected: number) => {
      const res = await bulk(owner.browser, owner.ws, { kind: 'ids', ids }, action);
      expect(res.statusCode, res.body).toBe(200);
      const result = bulkResult.parse(res.json());
      expect(result.matched).toBe(expected);
      return result;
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
    const selection = { kind: 'ids', ids: mine };
    const { selectionKey } = bulkResult.parse(
      (
        await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/bulk/preview`, {
          payload: { selection, action: { type: 'archive' } },
        })
      ).json(),
    );
    const body = { selection, action: { type: 'archive' }, expectedMatched: 4, selectionKey };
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

  it('carries stages and every list membership through an export, without duplicates or overwrites', async () => {
    const owner = await signIn('stagelist');
    const other = await signIn('stagelist2');
    await importFile(owner.browser, owner.ws, FILE);
    const s = await settings(owner.browser, owner.ws);
    const interview = s.stages.find((x) => x.name === 'Interview')?.id ?? '';
    const make = async (b: TestBrowser, ws: string, name: string) =>
      createdId.parse((await b.request('POST', `/api/v1/workspaces/${ws}/lists`, { payload: { name } })).json()).id;
    const warm = await make(owner.browser, owner.ws, 'Warm intros');
    const emea = await make(owner.browser, owner.ws, 'Sales, EMEA');
    const rows = (await queryLeads(owner.browser, owner.ws, { sort: 'email' })).rows;
    const [ana, ben] = rows;
    // A comma may be part of a list name; the export separators cannot.
    const bad = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/lists`, {
      payload: { name: 'A; B' },
    });
    expect([bad.statusCode, error(bad).code]).toEqual([422, 'list_separator']);
    for (const [ids, action] of [
      [[ana?.id, ben?.id], { type: 'set_stage', stageId: interview }],
      [[ana?.id, ben?.id], { type: 'add_to_list', listId: warm }],
      [[ana?.id], { type: 'add_to_list', listId: emea }],
    ] as const) {
      expect((await bulk(owner.browser, owner.ws, { kind: 'ids', ids }, action)).statusCode).toBe(200);
    }
    const exportAll = async () =>
      (
        await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/export`, {
          payload: { selection: { kind: 'filter', filter: {} } },
        })
      ).body;
    const csv = await exportAll();
    expect(csv).toContain('Interview,');
    expect(csv).toContain('"Sales, EMEA; Warm intros"');

    // Back into the same workspace: nothing changes, nothing is created twice.
    const same = await uploadOk(owner.browser, owner.ws, csv, 'same.csv');
    expect(same.mapping.map((m) => m.target)).toEqual(expect.arrayContaining(['stage', 'lists']));
    const p = await preview(owner.browser, owner.ws, same.id);
    expect(p.counts).toMatchObject({ created: 0, updated: 0, unchanged: 4 });
    expect([p.newStages, p.newLists, p.conflicts]).toEqual([[], [], []]);

    // Into another workspace: the same stages and lists, matched by name, created once there.
    await importFile(other.browser, other.ws, csv, { name: 'from-owner.csv' });
    await importFile(other.browser, other.ws, csv, { name: 'again.csv' });
    const theirs = await settings(other.browser, other.ws);
    expect(theirs.stages.filter((x) => x.name === 'Interview')).toHaveLength(1);
    expect(theirs.lists.map((l) => [l.name, l.count])).toEqual([
      ['Sales, EMEA', 1],
      ['Warm intros', 2],
    ]);
    // The full address: a partial search such as "ana@" also matches dana@, in no fixed order.
    const anaThere = (await queryLeads(other.browser, other.ws, { search: 'ana@acme.test' })).rows[0];
    expect(anaThere).toMatchObject({ stage: { name: 'Interview' }, lists: ['Sales, EMEA', 'Warm intros'] });
    // The owner's IDs never travel: the other workspace's stage and lists are its own.
    expect(theirs.stages.find((x) => x.name === 'Interview')?.id).not.toBe(interview);
    expect(theirs.lists.map((l) => l.id)).not.toContain(warm);

    // A different stage in the file is a conflict: kept unless a person chooses the file's.
    const shortlisted = s.stages.find((x) => x.name === 'Shortlisted')?.id ?? '';
    await bulk(owner.browser, owner.ws, { kind: 'ids', ids: [ana?.id] }, { type: 'set_stage', stageId: shortlisted });
    const again = await uploadOk(owner.browser, owner.ws, csv, 'stage-conflict.csv');
    const conflict = await preview(owner.browser, owner.ws, again.id);
    expect(conflict.conflicts.find((c) => c.field === 'stage')).toMatchObject({ count: 1, label: 'Stage' });
    expect(conflict.counts).toMatchObject({ updated: 0 });
    const replace = await preview(owner.browser, owner.ws, again.id, { stage: 'replace' });
    expect(replace.counts).toMatchObject({ updated: 1 });
    // Imports only add lists: an older file puts back a membership removed since, and the preview says so.
    await bulk(owner.browser, owner.ws, { kind: 'ids', ids: [ben?.id] }, { type: 'remove_from_list', listId: warm });
    expect((await preview(owner.browser, owner.ws, again.id)).counts).toMatchObject({ updated: 1 });
    // Importing it puts Ben back on the list and raises his version, so an editor opened before is refused.
    const benBefore = leadDetail.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/${ben?.id ?? ''}`)).json(),
    );
    await confirm(owner.browser, owner.ws, again);
    await waitForImport(owner.browser, owner.ws, again.id);
    const benAfter = leadDetail.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/${ben?.id ?? ''}`)).json(),
    );
    expect(benAfter.lists.map((l) => l.name)).toContain('Warm intros');
    expect(benAfter.version).toBeGreaterThan(benBefore.version);
  });

  it('carries refusals, earlier outreach and archiving to another workspace (review finding)', async () => {
    const owner = await signIn('luz');
    const other = await signIn('mags');
    await importFile(
      owner.browser,
      owner.ws,
      [
        'Email,Company,Not Interested,Mailed,Follow Up,Follow Up Date,Archived',
        'no@acme.test,Acme,yes,,,,',
        'fu@acme.test,Acme,,yes,yes,2026-01-10,',
        'old@acme.test,Acme,,,,,yes',
      ].join('\n'),
    );
    const csv = (
      await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/export`, {
        payload: { selection: { kind: 'filter', filter: { archived: 'include' } } },
      })
    ).body;
    expect(csv).toContain('Not interested');
    await importFile(other.browser, other.ws, csv, { name: 'from-owner.csv' });
    const rows = (await queryLeads(other.browser, other.ws, { archived: 'include', sort: 'email' })).rows;
    const by = (email: string) => rows.find((r) => r.email === email);
    expect(by('no@acme.test')).toMatchObject({ checks: { suppressed: true }, prior: { state: 'not_interested' } });
    expect(by('fu@acme.test')?.prior).toMatchObject({ emailsSent: 2, followUp1On: '2026-01-10' });
    expect(by('old@acme.test')?.archived).toBe(true);
    // And a second round trip in the owner's workspace still changes nothing.
    const back = await uploadOk(owner.browser, owner.ws, csv, 'again.csv');
    expect((await preview(owner.browser, owner.ws, back.id)).counts).toMatchObject({ created: 0, updated: 0 });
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
