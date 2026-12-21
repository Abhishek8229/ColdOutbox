/**
 * Lead quality and safety on real PostgreSQL (S02: 1.19, 1.20, 1.22, 1.24 and
 * the do-not-contact protections): domain checks through the real worker with
 * fixed test answers, reserved names never looked up, the do-not-contact list
 * by hand and from imports, who may change it, and isolation between workspaces.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  activityPage,
  createdInvitation,
  errorBody,
  invitationAccepted,
  leadDetail,
  leadFacets,
} from '@coldoutbox/contracts';
import type { DomainResolver } from '@coldoutbox/providers';
import { createDomainCheckHandler } from '../../apps/worker/src/jobs/domain-checks.ts';
import type { RunningWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { importFile, launchWorker, preview, queryLeads, uploadOk } from '../support/leads-harness.ts';
import type { Job, DomainCheckJobData } from '../support/workspace.ts';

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

async function facets(browser: TestBrowser, ws: string) {
  return leadFacets.parse((await browser.request('GET', `/api/v1/workspaces/${ws}/leads/facets`)).json());
}

async function leadByEmail(browser: TestBrowser, ws: string, email: string) {
  const page = await queryLeads(browser, ws, { search: email, archived: 'include' });
  const row = page.rows.find((r) => r.email === email);
  if (!row) throw new Error(`no lead ${email}`);
  return row;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 200));
  }
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url, { env: { DOMAIN_CHECKS: 'fixture' } });
  worker = await launchWorker(database.url, { DOMAIN_CHECKS: 'fixture' });
});

afterAll(async () => {
  await worker.stop(5_000);
  await h.close();
  await database.drop();
});

describe('domain checks (1.19, 1.20)', () => {
  it('separates a missing domain, a refusal, a fallback route, no route and an unfinished lookup', async () => {
    const owner = await signIn('dora');
    await importFile(
      owner.browser,
      owner.ws,
      [
        'Email',
        'a@acme-mx.test',
        'b@gone-nxdomain.test',
        'c@refuse-nullmx.test',
        'd@fallback-nomx.test',
        'e@dead-nomail.test',
        'f@slow-timeout.test',
      ].join('\n'),
    );
    const f = await waitFor(
      () => facets(owner.browser, owner.ws),
      (x) => x.domains.checkedDomains === 6,
    );
    expect(f.domains.enabled).toBe(true);
    // The timed-out lookup is due again soon; the rest are settled.
    expect(f.attention.domain_problem).toBe(3);
    expect(f.attention.domain_unchecked).toBe(1);
    const problems = await queryLeads(owner.browser, owner.ws, { attention: ['domain_problem'], sort: 'email' });
    expect(problems.rows.map((r) => [r.email, r.checks.domain?.state, r.checks.domain?.route])).toEqual([
      ['b@gone-nxdomain.test', 'not_found', 'none'],
      ['c@refuse-nullmx.test', 'exists', 'null_mx'],
      ['e@dead-nomail.test', 'exists', 'none'],
    ]);
    const fallback = await leadByEmail(owner.browser, owner.ws, 'd@fallback-nomx.test');
    expect(fallback.checks.domain).toMatchObject({ state: 'exists', route: 'implicit' });
    const slow = await leadByEmail(owner.browser, owner.ws, 'f@slow-timeout.test');
    const detail = leadDetail.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/leads/${slow.id}`)).json(),
    );
    expect(detail.domain).toMatchObject({ state: 'unknown', route: 'unknown', failure: 'ETIMEOUT', method: 'fixture' });
    // Every check carries its own date; it is never the import time presented as a verification.
    expect(Date.parse(detail.domain?.checkedAt ?? '')).toBeGreaterThan(Date.parse(detail.createdAt) - 1);
    // Format checks never claim a mailbox exists, and a check never changes supplier evidence.
    expect(detail.checks.format).toBe('valid');
    expect(detail.sources[0]?.supplierClass).toBe('none');
  });

  it('lets an operator ask for checks again and refuses a reviewer', async () => {
    const owner = await signIn('eli');
    const reviewer = await join(owner, 'reviewer', 'elirev');
    await importFile(owner.browser, owner.ws, 'Email\nx@again-timeout.test\n');
    await waitFor(
      () => facets(owner.browser, owner.ws),
      (x) => x.domains.checkedDomains === 1,
    );
    const refused = await reviewer.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/domain-checks`);
    expect([refused.statusCode, error(refused).code]).toEqual([403, 'permission_denied']);
    const res = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/domain-checks`);
    expect(res.statusCode).toBe(202);
  });

  it('never looks up a reserved test name with the real resolver', async () => {
    const owner = await signIn('fynn');
    await importFile(owner.browser, owner.ws, 'Email\nsomeone@company.example\n');
    // Let the running worker (fixture answers) finish first, so only the handler below writes afterwards.
    await waitFor(
      () => facets(owner.browser, owner.ws),
      (x) => x.domains.checkedDomains === 1,
    );
    const calls: string[] = [];
    const resolver: DomainResolver = {
      mode: 'system',
      mx: (domain) => {
        calls.push(domain);
        return Promise.reject(new Error('no lookups allowed'));
      },
      address: (domain) => {
        calls.push(domain);
        return Promise.reject(new Error('no lookups allowed'));
      },
      txt: (name) => {
        calls.push(name);
        return Promise.reject(new Error('no lookups allowed'));
      },
    };
    // Run the real handler directly against a fresh workspace with a resolver that must not be called.
    await adminQuery(cluster.adminUrl, database.name, 'delete from coldoutbox.domain_checks where workspace_id = $1', [
      owner.ws,
    ]);
    const handler = createDomainCheckHandler(h.db, h.boss, resolver, silentLogger);
    const job = {
      id: 'test',
      data: { workspaceId: owner.ws },
      signal: new AbortController().signal,
    } as unknown as Job<DomainCheckJobData>;
    await handler([job]);
    expect(calls).toEqual([]);
    const saved = await adminQuery<{ domain_state: string; method: string }>(
      cluster.adminUrl,
      database.name,
      'select domain_state, method from coldoutbox.domain_checks where workspace_id = $1',
      [owner.ws],
    );
    expect(saved.rows).toEqual([{ domain_state: 'reserved', method: 'none' }]);
  });
});

describe('the do-not-contact list', () => {
  it('stops contact by hand, keeps it through re-imports and lets only an owner withdraw a mistake', async () => {
    const owner = await signIn('gale');
    const operator = await join(owner, 'operator', 'galeop');
    const reviewer = await join(owner, 'reviewer', 'galerev');
    await importFile(owner.browser, owner.ws, 'Email,Not Interested\nkeep@co.test,\nrefused@co.test,yes\n');
    const keep = await leadByEmail(owner.browser, owner.ws, 'keep@co.test');
    const refused = await leadByEmail(owner.browser, owner.ws, 'refused@co.test');
    expect([keep.checks.suppressed, refused.checks.suppressed]).toEqual([false, true]);

    const byReviewer = await reviewer.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/leads/${keep.id}/do-not-contact`,
      { payload: {} },
    );
    expect(error(byReviewer).code).toBe('permission_denied');
    const marked = await operator.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/leads/${keep.id}/do-not-contact`,
      {
        payload: { note: 'Asked by phone' },
      },
    );
    expect(marked.statusCode).toBe(200);
    expect(leadDetail.parse(marked.json())).toMatchObject({ suppressed: true });
    // Marking twice changes nothing and adds no second entry.
    await operator.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/${keep.id}/do-not-contact`, {
      payload: {},
    });

    // A re-import cannot remove the block, and the preview says so.
    const again = await uploadOk(owner.browser, owner.ws, 'Email\nkeep@co.test\nrefused@co.test\n');
    const p = await preview(owner.browser, owner.ws, again.id);
    expect(p.counts?.flags.suppressed).toBe(2);
    expect((await leadByEmail(owner.browser, owner.ws, 'keep@co.test')).checks.suppressed).toBe(true);

    const byOperator = await operator.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/leads/${keep.id}/do-not-contact/withdraw`,
      { payload: { note: 'mistake' } },
    );
    expect(error(byOperator).code).toBe('permission_denied');
    const noReason = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/leads/${keep.id}/do-not-contact/withdraw`,
      { payload: { note: ' ' } },
    );
    expect(noReason.statusCode).toBe(422);
    const imported = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/leads/${refused.id}/do-not-contact/withdraw`,
      { payload: { note: 'try to undo a refusal' } },
    );
    expect([imported.statusCode, error(imported).code]).toEqual([409, 'imported_refusal']);
    const withdrawn = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/leads/${keep.id}/do-not-contact/withdraw`,
      { payload: { note: 'Marked the wrong person' } },
    );
    const after = leadDetail.parse(withdrawn.json());
    expect(after.suppressed).toBe(false);
    expect(after.suppressions).toHaveLength(1);
    expect(after.suppressions[0]).toMatchObject({
      reason: 'manual',
      note: 'Asked by phone',
      withdrawnNote: 'Marked the wrong person',
    });

    // The history names the actions without the address or the notes.
    const history = activityPage.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`)).json(),
    );
    const actions = history.entries.map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['leads.do_not_contact', 'lead.do_not_contact_withdrawn']));
    expect(JSON.stringify(history)).not.toMatch(/keep@co\.test|Asked by phone|wrong person/);

    // The list stores no address, only a per-workspace hash, and nothing is ever deleted.
    const rows = await adminQuery<{ n: number; plain: number }>(
      cluster.adminUrl,
      database.name,
      `select count(*)::int as n, count(*) filter (where email_hash like '%@%')::int as plain
         from coldoutbox.suppressions where workspace_id = $1`,
      [owner.ws],
    );
    expect(rows.rows[0]).toEqual({ n: 2, plain: 0 });
  });

  it('keeps a refusal a file recorded after a manual entry, even when that entry is withdrawn (review finding)', async () => {
    const owner = await signIn('gwen');
    await importFile(owner.browser, owner.ws, 'Email\nlate@co.test\n');
    const lead = await leadByEmail(owner.browser, owner.ws, 'late@co.test');
    await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/leads/${lead.id}/do-not-contact`, {
      payload: {},
    });
    // The file's refusal arrives while the manual entry is active, so it adds no entry of its own.
    await importFile(owner.browser, owner.ws, 'Email,Not Interested\nlate@co.test,yes\n');
    const withdraw = await owner.browser.request(
      'POST',
      `/api/v1/workspaces/${owner.ws}/leads/${lead.id}/do-not-contact/withdraw`,
      { payload: { note: 'Marked by mistake' } },
    );
    expect([withdraw.statusCode, error(withdraw).code]).toEqual([409, 'imported_refusal']);
    expect((await leadByEmail(owner.browser, owner.ws, 'late@co.test')).checks.suppressed).toBe(true);
  });

  it('refuses another workspace’s leads and keeps the list append-only for the runtime role', async () => {
    const a = await signIn('hale');
    const b = await signIn('iris');
    await importFile(a.browser, a.ws, 'Email\nprivate@hale.test\n');
    const lead = await leadByEmail(a.browser, a.ws, 'private@hale.test');
    const cross = await b.browser.request('POST', `/api/v1/workspaces/${b.ws}/leads/${lead.id}/do-not-contact`, {
      payload: {},
    });
    expect([cross.statusCode, error(cross).code]).toEqual([404, 'lead_not_found']);
    const named = await b.browser.request('POST', `/api/v1/workspaces/${a.ws}/leads/${lead.id}/do-not-contact`, {
      payload: {},
    });
    expect(named.statusCode).toBe(404);
    expect((await leadByEmail(a.browser, a.ws, 'private@hale.test')).checks.suppressed).toBe(false);

    // Even with the right workspace context, the runtime role cannot delete an entry or rewrite one.
    await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/leads/${lead.id}/do-not-contact`, { payload: {} });
    const client = await h.pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('coldoutbox.workspace_id', $1, true)`, [a.ws]);
      await client.query('savepoint s');
      await expect(client.query('delete from coldoutbox.suppressions')).rejects.toThrow(/permission denied/);
      await client.query('rollback to savepoint s');
      await expect(client.query(`update coldoutbox.suppressions set reason = 'imported_refusal'`)).rejects.toThrow(
        /Only the withdrawal/,
      );
    } finally {
      await client.query('rollback');
      client.release();
    }
  });
});
