/**
 * S09 on real PostgreSQL: a restore of an older snapshot stays inert and
 * keeps newer privacy decisions; the installation holds and a workspace
 * quarantine pause exactly the paths they name; sensitive operations have
 * their own per-workspace limits; quotas hold; and an additive future
 * migration does not stop this release (rollback without a restore).
 *
 * The "older snapshot" is a copy of the database made with CREATE DATABASE
 * ... TEMPLATE, then the source moves on. The pg_dump, age and pg_restore
 * path itself is rehearsed in containers (scripts/selfhost-rehearsal.ts).
 */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  DIAGNOSTIC_QUEUE,
  createBoss,
  createDatabase,
  createPool,
  dueIntents,
  ensureDatabase,
  exportDecisions,
  getMigrationStatus,
  quarantineWorkspace,
  releaseInstallationHold,
  releaseQuarantine,
  setInstallationHold,
  tableCounts,
  withDbContext,
} from '@coldoutbox/db';
import { prepareRestoredDatabase } from '../../apps/worker/src/ops/backup.ts';
import { withDatabase } from '../../apps/worker/src/ops/settings.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { upload } from '../support/leads-harness.ts';
import { newSeedIds, s09SeedSql, type SeedIds } from '../support/s09-seed.ts';
import { MIGRATIONS_FOLDER, readMigrationJournal, runMigrations } from '../support/workspace.ts';

const cluster = inject('testCluster');

const adminOn = <T extends Record<string, unknown>>(db: string, text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, db, text, values).then((r) => r.rows);

async function signIn(h: ApiHarness, label: string, remoteAddress = '203.0.113.10') {
  const browser = new TestBrowser(h.app, { remoteAddress });
  const identity = syntheticIdentity(label);
  const signed = await browser.signIn(h.keys, identity);
  return { browser, identity, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

describe('restore of an older snapshot', () => {
  let source: TestDatabase;
  let restoredName = '';
  let ids: SeedIds;

  beforeAll(async () => {
    source = await createTestDatabase(cluster);
    ids = newSeedIds();
    await adminOn(source.name, s09SeedSql(ids, { leadsA: 300, leadsB: 40 }));
    const boss = createBoss({ connectionString: source.url, role: 'api', logger: silentLogger, max: 1 });
    await boss.start();
    await boss.send(DIAGNOSTIC_QUEUE, { runId: randomUUID() }, { startAfter: 3600 });
    await boss.send(DIAGNOSTIC_QUEUE, { runId: randomUUID() }, { startAfter: 3600 });
    await boss.stop({ graceful: false, close: true });
  });

  afterAll(async () => {
    if (restoredName)
      await adminOn('postgres', `drop database if exists "${restoredName}" with (force)`).catch(() => undefined);
    await source.drop();
  });

  it('keeps old queues inert, holds every uncertain step and keeps newer opt-outs and removed access', async () => {
    const adminSource = withDatabase(cluster.adminUrl, source.name);
    const countsPool = createPool({
      connectionString: adminSource,
      max: 1,
      applicationName: 'test',
      logger: silentLogger,
    });
    const expected = await tableCounts(countsPool);
    await countsPool.end();
    // The snapshot: an exact copy as the database was at this moment.
    restoredName = `${source.name}_restored`;
    await ensureDatabase({
      adminUrl: cluster.adminUrl,
      database: restoredName,
      owner: cluster.owner,
      runtime: cluster.runtime,
      template: source.name,
    });

    // The live database moves on after the snapshot: a stop request, a disconnected mailbox and a removed member.
    const newHash = 'c'.repeat(64);
    await adminOn(
      source.name,
      `insert into coldoutbox.suppressions (workspace_id, email_hash, reason) values ($1, $2, 'recipient_request')`,
      [ids.workspaceA, newHash],
    );
    await adminOn(
      source.name,
      `update coldoutbox.mailboxes set status = 'disconnected', status_reason = 'disconnected_by_user' where id = $1`,
      [ids.mailboxes[0]],
    );
    await adminOn(source.name, `delete from coldoutbox.memberships where workspace_id = $1 and user_id = $2`, [
      ids.workspaceA,
      ids.ownerB,
    ]);
    const decisionsPool = createPool({
      connectionString: adminSource,
      max: 1,
      applicationName: 'test',
      logger: silentLogger,
    });
    const decisions = await exportDecisions(decisionsPool);
    await decisionsPool.end();

    const restoredAdmin = withDatabase(cluster.adminUrl, restoredName);
    const prepared = await prepareRestoredDatabase(silentLogger, {
      adminUrl: restoredAdmin,
      migrationUrl: withDatabase(source.migrationUrl, restoredName),
      runtimeRole: cluster.runtime.name,
      backupId: 'testsnapshot1',
      snapshotAt: new Date().toISOString(),
      expectedCounts: expected,
      decisions: [decisions],
      migrate: true,
    });
    expect(prepared.jobsRemoved).toBe(2);
    expect(prepared.hold).toMatchObject({
      workspacesStopped: 2,
      scheduleRowsRemoved: 4,
      intentsUncertain: 5,
      intentsHeld: 1,
      attemptsClosed: 1,
      aiTasksHeld: 2,
    });
    expect(prepared.decisions[0]).toMatchObject({
      suppressionsAdded: 1,
      mailboxesDisconnected: 1,
      membershipsRemoved: 1,
    });

    const r = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
      adminOn<T>(restoredName, text, values);
    expect(await r(`select hold_kind from coldoutbox.installation_state`)).toEqual([{ hold_kind: 'recovery' }]);
    expect(await r(`select count(*)::int as n from pgboss.job where state in ('created', 'retry', 'active')`)).toEqual([
      { n: 0 },
    ]);
    expect(await r(`select count(*)::int as n from coldoutbox.send_schedule`)).toEqual([{ n: 0 }]);
    expect(
      await r(`select status, reason, count(*)::int as n from coldoutbox.send_intents group by 1, 2 order by 1, 2`),
    ).toEqual([
      { status: 'held', reason: 'restored_from_backup', n: 1 },
      { status: 'sent', reason: null, n: 2 },
      { status: 'unknown', reason: 'restored_from_backup', n: 5 },
    ]);
    expect(await r(`select count(*)::int as n from coldoutbox.workspace_sending where stopped_at is null`)).toEqual([
      { n: 0 },
    ]);
    expect(await r(`select status, error_code, count(*)::int as n from coldoutbox.ai_tasks group by 1, 2`)).toEqual([
      { status: 'unknown', error_code: 'interrupted', n: 2 },
    ]);
    expect(await r(`select count(*)::int as n from coldoutbox.sessions where revoked_at is null`)).toEqual([{ n: 0 }]);
    // Newer decisions survive the older snapshot; money and grants are as they were, never changed.
    expect(
      await r(`select count(*)::int as n from coldoutbox.suppressions where workspace_id = $1 and email_hash = $2`, [
        ids.workspaceA,
        newHash,
      ]),
    ).toEqual([{ n: 1 }]);
    expect(await r(`select status from coldoutbox.mailboxes where id = $1`, [ids.mailboxes[0]])).toEqual([
      { status: 'disconnected' },
    ]);
    expect(
      await r(`select count(*)::int as n from coldoutbox.memberships where workspace_id = $1 and user_id = $2`, [
        ids.workspaceA,
        ids.ownerB,
      ]),
    ).toEqual([{ n: 0 }]);
    expect(await r(`select status, count(*)::int as n from coldoutbox.payment_orders group by 1 order by 1`)).toEqual([
      { status: 'paid', n: 1 },
      { status: 'pending', n: 1 },
    ]);
    expect(await r(`select available, reserved from coldoutbox.credit_balances`)).toEqual([
      { available: 25, reserved: 0 },
    ]);
    expect(await r(`select count(*)::int as n from coldoutbox.trial_grants`)).toEqual([{ n: 1 }]);
    expect(
      await r(`select count(*)::int as n from coldoutbox.notifications where title = 'Restored from a backup'`),
    ).toEqual([{ n: 2 }]);

    // The dispatcher finds nothing due, and the API refuses every outbound and spending change until release.
    const runtimeUrl = withDatabase(source.url, restoredName);
    const runtimePool = createPool({
      connectionString: runtimeUrl,
      max: 1,
      applicationName: 'test',
      logger: silentLogger,
    });
    expect(await withDbContext(createDatabase(runtimePool), { scheduler: 'on' }, (tx) => dueIntents(tx, 25))).toEqual(
      [],
    );
    await runtimePool.end();
    const h = await apiHarness(runtimeUrl, { env: { WEBSITE_ANALYTICS: 'simulated' } });
    try {
      const a = await signIn(h, 'restored');
      const ws = `/api/v1/workspaces/${a.ws}`;
      const resume = await a.browser.request('POST', `${ws}/sending/resume`, { payload: { confirm: true } });
      expect(resume.statusCode, resume.body).toBe(503);
      expect(resume.json<{ error: { code: string } }>().error.code).toBe('installation_recovery');

      const trial = await a.browser.request('POST', `${ws}/credits/trial`, { payload: { confirm: true } });
      expect(trial.statusCode, trial.body).toBe(503);
      // A manual analytics refresh calls a paid provider, so it waits too.
      const refresh = await a.browser.request('POST', `${ws}/website/analytics/refresh`);
      expect(refresh.statusCode, refresh.body).toBe(503);
      // Reading, the emergency stop and imports keep working.
      expect((await a.browser.request('GET', `${ws}/sending`)).statusCode).toBe(200);
      expect((await a.browser.request('POST', `${ws}/sending/stop`, { payload: {} })).statusCode).toBe(200);
      expect((await upload(a.browser, a.ws, 'email\nnew.person@client.example.com\n')).statusCode).toBe(201);

      const owner = createPool({
        connectionString: withDatabase(source.migrationUrl, restoredName),
        max: 1,
        applicationName: 'test',
        logger: silentLogger,
      });
      expect(await withDbContext(createDatabase(owner), {}, (tx) => releaseInstallationHold(tx, 'recovery'))).toBe(
        true,
      );
      await owner.end();
      const resumed = await a.browser.request('POST', `${ws}/sending/resume`, { payload: { confirm: true } });
      expect(resumed.statusCode, resumed.body).toBe(200);
    } finally {
      await h.close();
    }
  });
});

describe('holds, quarantine, limits and quotas', () => {
  let database: TestDatabase;
  let h: ApiHarness;
  let ownerDb: ReturnType<typeof createDatabase>;
  let ownerPool: ReturnType<typeof createPool>;

  beforeAll(async () => {
    database = await createTestDatabase(cluster);
    h = await apiHarness(database.url, {
      env: {
        LIMIT_EXPORTS_PER_HOUR: '2',
        WEBSITE_ANALYTICS: 'simulated',
        WORKSPACE_MAX_LEADS: '3',
        SIGNUP_LIMIT_PER_HOUR: '3',
        OPERATOR_CONTACT: 'abuse@coldoutbox.example.com',
      },
    });
    ownerPool = createPool({
      connectionString: database.migrationUrl,
      max: 2,
      applicationName: 'test',
      logger: silentLogger,
    });
    ownerDb = createDatabase(ownerPool);
  });

  afterAll(async () => {
    await ownerPool.end();
    await h.close();
    await database.drop();
  });

  it('pauses one quarantined workspace without touching another, and keeps reading and the stop working', async () => {
    const a = await signIn(h, 'quarantined', '198.51.100.1');
    const b = await signIn(h, 'neighbour', '198.51.100.2');
    const result = await withDbContext(ownerDb, { workspaceId: a.ws }, (tx) =>
      quarantineWorkspace(tx, {
        workspaceId: a.ws,
        reason: 'Abuse report about bulk messages',
        reference: 'report-1',
        actor: 'test operator',
        correlationId: 'test-quarantine',
      }),
    );
    expect(result.created).toBe(true);
    const ws = `/api/v1/workspaces/${a.ws}`;
    const refused = [
      await upload(a.browser, a.ws, 'email\nq1@client.example.com\n'),
      await a.browser.request('POST', `${ws}/leads`, { payload: { email: 'q2@client.example.com' } }),
      await a.browser.request('POST', `${ws}/leads/export`, { payload: { selection: { kind: 'filter', filter: {} } } }),
      await a.browser.request('POST', `${ws}/invitations`, {
        payload: { email: 'friend@example.com', role: 'viewer' },
      }),
      await a.browser.request('POST', `${ws}/sending/resume`, { payload: { confirm: true } }),
      await a.browser.request('POST', `${ws}/website/analytics/refresh`),
      await a.browser.request('POST', `${ws}/leads/${randomUUID()}/outreach-resume`, {
        payload: { intentIds: [randomUUID()] },
      }),
    ];
    for (const res of refused) {
      expect(res.statusCode, res.body).toBe(423);
      expect(res.json<{ error: { code: string; message: string } }>().error.message).toContain(
        'abuse@coldoutbox.example.com',
      );
    }
    // With sending off, resuming a restored lead's steps is refused before anything is armed.
    const off = await b.browser.request('POST', `/api/v1/workspaces/${b.ws}/leads/${randomUUID()}/outreach-resume`, {
      payload: { intentIds: [randomUUID()] },
    });
    expect(off.json<{ error: { code: string } }>().error.code, off.body).toBe('sending_off');
    expect((await a.browser.request('POST', `${ws}/leads/query`, { payload: {} })).statusCode).toBe(200);
    expect((await a.browser.request('POST', `${ws}/sending/stop`, { payload: {} })).statusCode).toBe(200);
    const sending = await a.browser.request('GET', `${ws}/sending`);
    expect(sending.json<{ stoppedAt: string | null }>().stoppedAt).not.toBeNull();
    const activity = await adminOn<{ action: string }>(
      database.name,
      `select action from coldoutbox.activity_events where workspace_id = $1 and action like 'workspace.quarantine%'`,
      [a.ws],
    );
    expect(activity).toEqual([{ action: 'workspace.quarantined' }]);

    // The neighbour works normally.
    const added = await b.browser.request('POST', `/api/v1/workspaces/${b.ws}/leads`, {
      payload: { email: 'n1@client.example.com' },
    });
    expect(added.statusCode, added.body).toBe(201);

    // The runtime role cannot lift a quarantine itself.
    await expect(
      adminQuery(
        cluster.adminUrl,
        database.name,
        `set role "${cluster.runtime.name}"; update coldoutbox.workspace_quarantines set released_at = now()`,
      ),
    ).rejects.toThrow(/permission denied/);

    expect(
      await withDbContext(ownerDb, { workspaceId: a.ws }, (tx) =>
        releaseQuarantine(tx, {
          workspaceId: a.ws,
          actor: 'test operator',
          note: 'Reviewed, no abuse',
          correlationId: 'test-release',
        }),
      ),
    ).toBe(true);
    const after = await a.browser.request('POST', `${ws}/leads`, { payload: { email: 'q3@client.example.com' } });
    expect(after.statusCode, after.body).toBe(201);
    // Sending stays stopped until someone in the workspace resumes it.
    expect(
      (await a.browser.request('GET', `${ws}/sending`)).json<{ stoppedAt: string | null }>().stoppedAt,
    ).not.toBeNull();
  });

  it('pauses outbound changes during maintenance, keeps per-workspace limits and quotas, and limits new accounts per network', async () => {
    const a = await signIn(h, 'limits-a', '198.51.100.3');
    const b = await signIn(h, 'limits-b', '198.51.100.4');
    expect(await withDbContext(ownerDb, {}, (tx) => setInstallationHold(tx, 'maintenance', 'Upgrade test'))).toBe(true);
    const held = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/sending/resume`, {
      payload: { confirm: true },
    });
    expect(held.statusCode, held.body).toBe(503);
    expect(held.json<{ error: { code: string } }>().error.code).toBe('installation_maintenance');
    // Growth is not an external effect: adding leads still works during maintenance.
    for (const n of [1, 2, 3]) {
      const res = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/leads`, {
        payload: { email: `limit${String(n)}@client.example.com` },
      });
      expect(res.statusCode, res.body).toBe(201);
    }
    expect(await withDbContext(ownerDb, {}, (tx) => releaseInstallationHold(tx, 'maintenance'))).toBe(true);
    const over = await a.browser.request('POST', `/api/v1/workspaces/${a.ws}/leads`, {
      payload: { email: 'limit4@client.example.com' },
    });
    expect(over.statusCode, over.body).toBe(422);
    expect(over.json<{ error: { code: string } }>().error.code).toBe('lead_quota');

    const exportOf = (who: typeof a) =>
      who.browser.request('POST', `/api/v1/workspaces/${who.ws}/leads/export`, {
        payload: { selection: { kind: 'filter', filter: {} } },
      });
    expect((await exportOf(a)).statusCode).toBe(200);
    expect((await exportOf(a)).statusCode).toBe(200);
    const third = await exportOf(a);
    expect(third.statusCode, third.body).toBe(429);
    expect(third.json<{ error: { code: string } }>().error.code).toBe('operation_limited');
    // Another workspace keeps its own allowance.
    expect((await exportOf(b)).statusCode).toBe(200);

    // Three new accounts per network and hour; the fourth is refused, an existing account still signs in.
    const network = '192.0.2.77';
    const first = await signIn(h, 'net-1', network);
    await signIn(h, 'net-2', network);
    await signIn(h, 'net-3', network);
    await expect(signIn(h, 'net-4', network)).rejects.toThrow(/429|signup_limited/);
    const again = new TestBrowser(h.app, { remoteAddress: network });
    expect((await again.signIn(h.keys, first.identity)).userId).toBe(first.userId);
  });
});

describe('rollback compatibility', () => {
  it('lets this release run on a schema with an additive newer migration, and refuses an older migrator', async () => {
    const database = await createTestDatabase(cluster);
    const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-s09-next-'));
    try {
      cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
      const journalPath = join(folder, 'meta', '_journal.json');
      const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
        entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
      };
      const last = journal.entries.at(-1);
      if (!last) throw new Error('no migrations');
      const tag = '9101_next_release_additive';
      journal.entries.push({ idx: last.idx + 1, version: last.version, when: last.when + 1, tag, breakpoints: true });
      writeFileSync(journalPath, JSON.stringify(journal, null, 2));
      writeFileSync(join(folder, `${tag}.sql`), 'create table coldoutbox.next_release_notes (id int);');
      // The next release applies its additive migration and keeps the floor.
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder,
      });
      const runtime = createPool({
        connectionString: withDatabase(cluster.adminUrl, database.name),
        max: 1,
        applicationName: 'test',
        logger: silentLogger,
      });
      const status = await getMigrationStatus(runtime);
      expect(status).toMatchObject({ consistent: true, pending: 0, ahead: 1, expected: readMigrationJournal().length });
      // This release's migrator still refuses a database it does not fully know.
      await expect(
        runMigrations({ migrationUrl: database.migrationUrl, runtimeRole: cluster.runtime.name, logger: silentLogger }),
      ).rejects.toThrow(/newer than the code/);
      // A contract migration raises the floor; then this release must not run.
      await adminQuery(
        cluster.adminUrl,
        database.name,
        `update coldoutbox.installation_state set schema_compat_floor = $1`,
        [readMigrationJournal().length + 1],
      );
      expect((await getMigrationStatus(runtime)).consistent).toBe(false);
      await runtime.end();
    } finally {
      rmSync(folder, { recursive: true, force: true });
      await database.drop();
    }
  });
});
