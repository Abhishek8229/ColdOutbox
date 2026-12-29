/**
 * Final revamp, round 2, on real PostgreSQL with synthetic leads and every AI
 * setting at its default (off): creation choices persist; Manual fills
 * missing drafts from a structure without touching hand-written or approved
 * ones; a person without their own draft is never given a shared template;
 * External AI batches match answers by reference (never by order), refuse
 * unknown and duplicate references, write nothing new on a repeated import and
 * replace a retried batch; another workspace is refused all of it; no AI
 * request is ever made.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import {
  campaignDetail,
  draftView,
  externalBatchDetail,
  externalOverview,
  importReport,
  structureList,
  writingPage,
  type CampaignDetail,
} from '@coldoutbox/contracts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
type Who = { browser: TestBrowser; ws: string; userId: string };
let owner: Who;
let other: Who;
let mailboxId = '';

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

async function signIn(label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const ws = (path: string, who = owner) => `/api/v1/workspaces/${who.ws}${path}`;

async function lead(email: string, firstName: string, company: string) {
  const res = await call('POST', ws('/leads'), { email, fields: { firstName, company } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ id: string }>().id;
}

const detail = async (id: string) => campaignDetail.parse((await call('GET', ws(`/campaigns/${id}`))).json());
const draft = async (id: string, leadId: string) =>
  draftView.parse((await call('GET', ws(`/campaigns/${id}/drafts/${leadId}`))).json());

async function campaign(name: string, body: Record<string, unknown>, people: string[], followUps: 0 | 1) {
  const res = await call('POST', ws('/campaigns'), { name, ...body });
  expect(res.statusCode, res.body).toBe(201);
  const c = campaignDetail.parse(res.json());
  const audience = await call('POST', ws(`/campaigns/${c.id}/audience`), {
    expectedRevision: c.revision,
    addLeadIds: people,
  });
  expect(audience.statusCode, audience.body).toBe(200);
  const d = await detail(c.id);
  const next = structuredClone(d.settings);
  next.senders.mailboxIds = [mailboxId];
  next.sequence.followUps = followUps;
  next.sequence.signature = 'Best regards,\n{{sender_name}}';
  if (next.writing)
    next.writing.structure = {
      name: 'Simple',
      category: 'general',
      description: '',
      subject: 'Hello {{first_name}}',
      body: 'Hi {{first_name}},\n\nA short note about {{company}}.',
      signature: '',
      followUps: [{ subject: '', body: 'Following up, {{first_name}}.' }],
      source: { kind: 'blank', id: null },
    };
  const saved = await call('PUT', ws(`/campaigns/${c.id}`), { expectedRevision: d.revision, name, settings: next });
  expect(saved.statusCode, saved.body).toBe(200);
  return campaignDetail.parse(saved.json());
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url);
  owner = await signIn('writing-owner');
  other = await signIn('writing-other');
  const [row] = await admin<{ id: string }>(
    `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated, display_name)
     values ($1, 'google', 'sam@send.test', 'sam@send.test', 'send.test', $2, true, 'Sam Rivera') returning id`,
    [owner.ws, owner.userId],
  );
  mailboxId = row?.id ?? '';
});

afterAll(async () => {
  await h.close();
  await database.drop();
});

describe('creating a campaign', () => {
  it('keeps the dialog’s choices and the earlier default without them', async () => {
    const chosen = await call('POST', ws('/campaigns'), {
      name: 'Chosen',
      approvalMode: 'batch',
      writingMethod: 'manual',
    });
    expect(chosen.statusCode, chosen.body).toBe(201);
    const c = await detail(campaignDetail.parse(chosen.json()).id);
    expect(c.approvalMode).toBe('batch');
    expect(c.settings.writing?.method).toBe('manual');
    const plain = campaignDetail.parse((await call('POST', ws('/campaigns'), { name: 'Plain' })).json());
    expect(plain.approvalMode).toBe('individual');
    expect(plain.settings.writing ?? null).toBeNull();
    // A save without the method never drops it.
    const next = structuredClone(c.settings);
    delete next.writing;
    const saved = await call('PUT', ws(`/campaigns/${c.id}`), {
      expectedRevision: c.revision,
      name: 'Chosen',
      settings: next,
    });
    expect(campaignDetail.parse(saved.json()).settings.writing?.method).toBe('manual');
  });
});

describe('Manual: filling drafts from a structure', () => {
  let c: CampaignDetail;
  const ids: Record<string, string> = {};
  // A fresh campaign and people for every test, so each one runs alone and in any order.
  let run = 0;
  beforeEach(async () => {
    run += 1;
    ids.asha = await lead(`asha${String(run)}@alpha.example`, 'Asha', 'Alpha');
    ids.ben = await lead(`ben${String(run)}@beta.example`, 'Ben', 'Beta');
    c = await campaign('Manual', { writingMethod: 'manual' }, [ids.asha, ids.ben], 0);
  });

  it('never gives a person without a draft the shared template', async () => {
    const d = await draft(c.id, ids.asha ?? '');
    expect(d.steps[0]?.state).toBe('needs_details');
    expect(d.steps[0]?.missing.map((m) => m.field)).toContain('draft');
    expect(d.steps[0]?.structureSource?.subject).toBe('Hello Asha');
  });

  it('fills missing drafts per person and keeps a hand-written one', async () => {
    const before = await draft(c.id, ids.asha ?? '');
    const edit = await call('POST', ws(`/campaigns/${c.id}/drafts/${ids.asha ?? ''}/initial/edit`), {
      fingerprint: before.steps[0]?.fingerprint,
      subject: 'My own subject',
      body: 'Written by hand for Asha.',
    });
    expect(edit.statusCode, edit.body).toBe(200);
    const res = await call('POST', ws(`/campaigns/${c.id}/writing/apply`), {
      scope: 'missing',
      steps: ['initial'],
      expectedRevision: c.revision,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ written: 1, people: 1, keptExisting: 1 });
    expect((await draft(c.id, ids.asha ?? '')).steps[0]?.editSource.body).toBe('Written by hand for Asha.');
    const ben = (await draft(c.id, ids.ben ?? '')).steps[0];
    expect(ben?.subject).toBe('Hello Ben');
    expect(ben?.body).toBe('Hi Ben,\n\nA short note about Beta.\n\nBest regards,\nSam Rivera');
    expect(ben?.origin).toBe('template');
    const again = await call('POST', ws(`/campaigns/${c.id}/writing/apply`), {
      scope: 'all',
      steps: ['initial'],
      replace: true,
      expectedRevision: c.revision,
    });
    // Ben's text is the same again (no new version); Asha's hand edit is replaced only because replace was asked.
    expect(again.json()).toMatchObject({ written: 1, people: 1 });
  });

  it('keeps approved drafts and returns an edited one for approval', async () => {
    const filled = await call('POST', ws(`/campaigns/${c.id}/writing/apply`), {
      scope: 'missing',
      steps: ['initial'],
      expectedRevision: c.revision,
    });
    expect(filled.statusCode, filled.body).toBe(200);
    let ben = (await draft(c.id, ids.ben ?? '')).steps[0];
    // Advisory warnings are acknowledged for this exact version first, as always; nothing is skipped.
    for (const f of ben?.findings.filter((x) => !x.blocking && !x.acknowledged) ?? []) {
      const ack = await call('POST', ws(`/campaigns/${c.id}/acknowledgments`), {
        step: 'initial',
        leadId: ben?.ackTarget.leadId,
        fingerprint: ben?.ackTarget.fingerprint,
        code: f.code,
      });
      expect(ack.statusCode, ack.body).toBe(200);
    }
    ben = (await draft(c.id, ids.ben ?? '')).steps[0];
    const ok = await call('POST', ws(`/campaigns/${c.id}/drafts/${ids.ben ?? ''}/initial/decision`), {
      decision: 'approved',
      fingerprint: ben?.fingerprint,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const res = await call('POST', ws(`/campaigns/${c.id}/writing/apply`), {
      scope: 'all',
      steps: ['initial'],
      replace: true,
      expectedRevision: c.revision,
    });
    expect(res.json()).toMatchObject({ keptApproved: 1 });
    const approved = (await draft(c.id, ids.ben ?? '')).steps[0];
    expect(approved?.state).toBe('approved');
    const edited = await call('POST', ws(`/campaigns/${c.id}/drafts/${ids.ben ?? ''}/initial/edit`), {
      fingerprint: approved?.fingerprint,
      subject: 'Hello Ben',
      body: 'A changed sentence.',
    });
    // The changed version is no longer approved: it returns for review (its warnings are asked again too).
    expect(['awaiting', 'needs_acknowledgment']).toContain(draftView.parse(edited.json()).steps[0]?.state);
  });

  it('shows a new audience member as not started', async () => {
    // Its own campaign, so the test runs alone: the first person gets a draft, the second joins afterwards.
    const first = await lead('gil@eta.example', 'Gil', 'Eta');
    const late = await lead('hana@theta.example', 'Hana', 'Theta');
    const own = await campaign('Manual audience', { writingMethod: 'manual' }, [first], 0);
    const filled = await call('POST', ws(`/campaigns/${own.id}/writing/apply`), {
      scope: 'missing',
      steps: ['initial'],
      expectedRevision: own.revision,
    });
    expect(filled.statusCode, filled.body).toBe(200);
    const d = await detail(own.id);
    const added = await call('POST', ws(`/campaigns/${own.id}/audience`), {
      expectedRevision: d.revision,
      addLeadIds: [late],
    });
    expect(added.statusCode, added.body).toBe(200);
    const page = writingPage.parse((await call('GET', ws(`/campaigns/${own.id}/writing?filter=not_started`))).json());
    expect(page.rows.map((r) => r.leadId)).toEqual([late]);
  });

  it('names an invalid signature placeholder exactly and still blocks approval', async () => {
    // Its own campaign and person, with a draft filled from the structure first, so the signature is the
    // only problem left: the test runs alone, in any order and without the shared campaign's state.
    const person = await lead('dana@delta.example', 'Dana', 'Delta');
    const own = await campaign('Manual signature', { writingMethod: 'manual' }, [person], 0);
    const filled = await call('POST', ws(`/campaigns/${own.id}/writing/apply`), {
      scope: 'missing',
      steps: ['initial'],
      expectedRevision: own.revision,
    });
    expect(filled.statusCode, filled.body).toBe(200);
    expect((await draft(own.id, person)).steps[0]?.origin).toBe('template');
    const d = await detail(own.id);
    const next = structuredClone(d.settings);
    next.sequence.signature = 'Best,\n{{Jordan}}';
    const saved = await call('PUT', ws(`/campaigns/${own.id}`), {
      expectedRevision: d.revision,
      name: d.name,
      settings: next,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const s = (await draft(own.id, person)).steps[0];
    expect(s?.state).toBe('needs_details');
    expect(s?.problems?.[0]).toMatchObject({
      field: 'signature',
      token: '{{Jordan}}',
      fix: 'signature',
      message:
        'Unknown placeholder {{Jordan}} in Signature. Use Jordan as plain text or {{sender_name}} for automatic personalisation.',
    });
    const refused = await call('POST', ws(`/campaigns/${own.id}/drafts/${person}/initial/decision`), {
      decision: 'approved',
      fingerprint: s?.fingerprint,
    });
    expect(refused.statusCode).toBe(409);
  });
});

describe('External AI batches', () => {
  let c: CampaignDetail;
  let run = 0;
  beforeEach(async () => {
    run += 1;
    const ids: string[] = [];
    for (const [e, f, co] of [
      [`dev${String(run)}@one.example`, 'Dev', 'One'],
      [`eli${String(run)}@two.example`, 'Eli', 'Two'],
      [`fay${String(run)}@three.example`, 'Fay', 'Three'],
    ] as const)
      ids.push(await lead(e, f, co));
    c = await campaign('External', { writingMethod: 'external_ai' }, ids, 1);
  });

  const exportBatch = async (size: number) => {
    const res = await call('POST', ws(`/campaigns/${c.id}/external/batches`), {
      batchSize: size,
      include: 'all',
      expectedRevision: c.revision,
    });
    expect(res.statusCode, res.body).toBe(201);
    return externalBatchDetail.parse(res.json());
  };

  const answer = (label: string, refs: string[], text = (r: string) => `Body for ${r}`) =>
    JSON.stringify({
      version: 1,
      batch_id: label,
      drafts: refs.map((ref) => ({
        ref,
        subject: `Subject ${ref}`,
        body: text(ref),
        follow_ups: [{ step: 1, subject: '', body: `Follow-up ${ref}` }],
      })),
    });

  it('exports a batch with references and no addresses, and plans the rest', async () => {
    const b = await exportBatch(2);
    expect(b.recipients).toHaveLength(2);
    expect(b.prompt).toContain(b.recipients[0]?.ref ?? 'x');
    expect(b.prompt).not.toMatch(/@(one|two|three)\.example/);
    const o = externalOverview.parse((await call('GET', ws(`/campaigns/${c.id}/external?batchSize=2`))).json());
    expect(o).toMatchObject({ total: 3, completed: 0, unassigned: 1 });
    expect(o.batches[0]?.status).toBe('exported');
    expect((await detail(c.id)).writingProgress?.text).toBe(
      '3 recipients remaining: 2 across 1 unfinished batch, 1 not exported yet.',
    );
  });

  it('matches a reordered answer by reference and writes nothing new the second time', async () => {
    const b = await exportBatch(2);
    const refs = b.recipients.map((r) => r.ref);
    const raw = '```json\n' + answer(b.batch.label, [...refs].reverse()) + '\n```';
    const check = importReport.parse(
      (await call('POST', ws(`/campaigns/${c.id}/external/batches/${b.batch.id ?? ''}/validate`), { raw })).json(),
    );
    expect(check).toMatchObject({ ok: true, valid: 2, written: 0, imported: false });
    const done = importReport.parse(
      (await call('POST', ws(`/campaigns/${c.id}/external/batches/${b.batch.id ?? ''}/import`), { raw })).json(),
    );
    expect(done).toMatchObject({ imported: true, written: 4 });
    for (const r of b.recipients) {
      const d = await draft(c.id, r.leadId);
      expect(d.steps[0]?.subject).toBe(`Subject ${r.ref}`);
      expect(d.steps[0]?.origin).toBe('external_ai');
      expect(d.steps[0]?.state).not.toBe('approved');
      expect(d.steps[1]?.subject).toBe(`Re: Subject ${r.ref}`);
      expect(d.steps[1]?.body.match(/Best regards/g)).toHaveLength(1);
    }
    const repeat = importReport.parse(
      (await call('POST', ws(`/campaigns/${c.id}/external/batches/${b.batch.id ?? ''}/import`), { raw })).json(),
    );
    expect(repeat).toMatchObject({ valid: 0, unchanged: 2, written: 0 });
  });

  it('reports unknown, duplicate and missing references, and replaces a retried batch', async () => {
    // Two people already have their drafts; the third is in the batch under test.
    const first = await exportBatch(2);
    const written = await call('POST', ws(`/campaigns/${c.id}/external/batches/${first.batch.id ?? ''}/import`), {
      raw: answer(
        first.batch.label,
        first.recipients.map((r) => r.ref),
      ),
    });
    expect(written.statusCode, written.body).toBe(200);
    const b = await exportBatch(5);
    expect(b.recipients).toHaveLength(1);
    const ref = b.recipients[0]?.ref ?? '';
    // Messages and follow-ups is not complete while this person's drafts are missing, and says where they are.
    const d = await detail(c.id);
    expect(d.writingProgress).toMatchObject({ total: 3, completed: 2, remaining: 1, notExported: 0 });
    expect(d.writingProgress?.batches).toEqual([
      { id: b.batch.id, number: b.batch.number, label: b.batch.label, pending: 1 },
    ]);
    expect(d.problems).toContainEqual({
      section: 'messages',
      field: 'drafts',
      message: '1 recipient remaining across 1 unfinished batch.',
    });
    const bad = JSON.stringify({
      version: 1,
      batch_id: b.batch.label,
      drafts: [{ ref: 'ZZZZ-01', subject: 's', body: 'b', follow_ups: [{ step: 1, body: 'f' }] }],
    });
    const r = importReport.parse(
      (await call('POST', ws(`/campaigns/${c.id}/external/batches/${b.batch.id ?? ''}/validate`), { raw: bad })).json(),
    );
    expect(r).toMatchObject({ ok: true, valid: 0, invalid: 1, missing: 1 });
    const dup = answer(b.batch.label, [ref, ref]);
    const d2 = importReport.parse(
      (await call('POST', ws(`/campaigns/${c.id}/external/batches/${b.batch.id ?? ''}/validate`), { raw: dup })).json(),
    );
    expect(d2).toMatchObject({ valid: 0, invalid: 1 });
    const wrong = importReport.parse(
      (
        await call('POST', ws(`/campaigns/${c.id}/external/batches/${b.batch.id ?? ''}/validate`), {
          raw: answer('B1-AAAA', [ref]),
        })
      ).json(),
    );
    expect(wrong.ok).toBe(false);
    const retry = await call('POST', ws(`/campaigns/${c.id}/external/batches`), {
      batchSize: 5,
      include: 'all',
      retryOf: b.batch.id,
      expectedRevision: c.revision,
    });
    expect(retry.statusCode, retry.body).toBe(201);
    const late = importReport.parse(
      (
        await call('POST', ws(`/campaigns/${c.id}/external/batches/${b.batch.id ?? ''}/import`), {
          raw: answer(b.batch.label, [ref]),
        })
      ).json(),
    );
    expect(late.ok).toBe(false);
  });

  it('refuses another workspace everywhere', async () => {
    // Its own campaign and batch, so the test runs alone and never depends on batches made before it.
    const person = await lead('ivo@iota.example', 'Ivo', 'Iota');
    const own = await campaign('External isolation', { writingMethod: 'external_ai' }, [person], 1);
    const made = await call('POST', ws(`/campaigns/${own.id}/external/batches`), {
      batchSize: 5,
      include: 'all',
      expectedRevision: own.revision,
    });
    expect(made.statusCode, made.body).toBe(201);
    const id = externalBatchDetail.parse(made.json()).batch.id;
    const base = `/api/v1/workspaces/${other.ws}/campaigns/${own.id}`;
    expect((await call('GET', `${base}/external/batches/${id}`, undefined, other)).statusCode).toBe(404);
    expect((await call('POST', `${base}/external/batches/${id}/import`, { raw: '{}' }, other)).statusCode).toBe(404);
    expect(
      (
        await call(
          'POST',
          `${base}/writing/apply`,
          { scope: 'missing', steps: ['initial'], expectedRevision: 1 },
          other,
        )
      ).statusCode,
    ).toBe(404);
    // The owner's workspace in the path with the other person's session is refused (not found, as everywhere).
    expect(
      (await call('GET', `/api/v1/workspaces/${owner.ws}/campaigns/${own.id}/external`, undefined, other)).statusCode,
    ).toBe(404);
  });

  it('works with AI off and makes no AI request', async () => {
    const preview = await call('GET', ws(`/campaigns/${c.id}/ai-batch?step=initial`));
    expect(preview.json<{ available: boolean }>().available).toBe(false);
    const builtin = campaignDetail.parse(
      (await call('POST', ws('/campaigns'), { name: 'Builtin', writingMethod: 'builtin_ai' })).json(),
    );
    expect(builtin.settings.ai).toBeTruthy();
    const tasks = await admin<{ n: number }>(
      'select count(*)::int as n from coldoutbox.ai_tasks where campaign_id = any($1::uuid[])',
      [[c.id, builtin.id]],
    );
    expect(tasks[0]?.n).toBe(0);
  });
});

describe('Built-in AI, simulated', () => {
  let sim: ApiHarness;
  it('asks only for missing drafts, keeps hand-written ones and never requests twice', async () => {
    // The local AI simulation: nothing leaves the machine, nothing is charged, and no worker runs here.
    sim = await apiHarness(database.url, { keys: h.keys, env: { AI_DRAFTS: 'simulated' } });
    // The same signed-in person and workspace, on a server with the simulation on.
    const browser = new TestBrowser(sim.app);
    for (const [k, v] of owner.browser.cookies) browser.cookies.set(k, v);
    browser.csrfToken = owner.browser.csrfToken;
    const me: Who = { browser, ws: owner.ws, userId: owner.userId };
    const people = [
      await lead('gus@four.example', 'Gus', 'Four'),
      await lead('hal@five.example', 'Hal', 'Five'),
      await lead('ivy@six.example', 'Ivy', 'Six'),
    ];
    const c = await campaign('Builtin sim', { writingMethod: 'builtin_ai' }, people, 0);
    const first = await draft(c.id, people[0] ?? '');
    await call('POST', ws(`/campaigns/${c.id}/drafts/${people[0] ?? ''}/initial/edit`), {
      fingerprint: first.steps[0]?.fingerprint,
      subject: 'Mine',
      body: 'Written by hand.',
    });
    const url = `/api/v1/workspaces/${me.ws}/campaigns/${c.id}/ai-batch`;
    const preview = (await me.browser.request('GET', `${url}?step=initial`)).json<{
      eligible: number;
      existing: number;
      available: boolean;
      fingerprint: string;
    }>();
    expect(preview).toMatchObject({ eligible: 2, existing: 1, available: true });
    const body = {
      step: 'initial',
      payer: 'simulated',
      expectedCount: 2,
      fingerprint: preview.fingerprint,
      operationKey: 'op_writing_bulk_1',
      confirm: true,
    };
    const started = await me.browser.request('POST', url, { payload: body });
    expect(started.statusCode, started.body).toBe(202);
    expect(started.json<{ created: number }>().created).toBe(2);
    const again = await me.browser.request('POST', url, { payload: { ...body, expectedCount: 0 } });
    expect(again.statusCode).toBe(422);
    const after = (await me.browser.request('GET', `${url}?step=initial`)).json<{ eligible: number }>();
    expect(after.eligible).toBe(0);
    const ids = started.json<{ taskIds: string[] }>().taskIds;
    const progress = await me.browser.request('POST', `/api/v1/workspaces/${me.ws}/campaigns/${c.id}/ai-progress`, {
      payload: { taskIds: ids },
    });
    expect(progress.json()).toMatchObject({ total: 2, pending: 2, completed: 0 });
    expect((await draft(c.id, people[0] ?? '')).steps[0]?.editSource.body).toBe('Written by hand.');
    await sim.close();
  });
});

describe('saved structures', () => {
  it('are kept per workspace and never change a campaign’s copy', async () => {
    const s = {
      name: 'Mine',
      category: 'job',
      description: 'd',
      subject: 'Hi',
      body: 'Body',
      signature: '',
      followUps: [],
    };
    const made = await call('POST', ws('/structures'), s);
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json<{ id: string }>().id;
    const list = structureList.parse((await call('GET', ws('/structures'))).json());
    expect(list.custom.map((x) => x.id)).toContain(id);
    expect(list.presets.length).toBeGreaterThanOrEqual(35);
    expect((await call('PUT', `/api/v1/workspaces/${other.ws}/structures/${id}`, s, other)).statusCode).toBe(404);
    expect((await call('DELETE', ws(`/structures/${id}`))).statusCode).toBe(204);
    expect(structureList.parse((await call('GET', ws('/structures'))).json()).custom).toHaveLength(0);
  });
});
