import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import {
  DIAGNOSTIC_QUEUE,
  MIGRATIONS_FOLDER,
  MigrationIntegrityError,
  createBoss,
  getMigrationStatus,
  readMigrationJournal,
  runMigrations,
} from '../support/workspace.ts';

const cluster = inject('testCluster');

async function query<T extends pg.QueryResultRow>(url: string, text: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query<T>(text, values);
  } finally {
    await client.end();
  }
}

describe('migrations on a fresh database', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase(cluster, { migrated: false });
  });
  afterAll(() => database.drop());

  it('reports pending migrations before anything is applied', async () => {
    const status = await getMigrationStatus({
      query: (text: string, values?: unknown[]) => query(database.migrationUrl, text, values),
    });
    expect(status).toMatchObject({
      applied: 0,
      pending: readMigrationJournal().length,
      consistent: true,
      latestApplied: null,
    });
  });

  it('installs the schema, the job queue and runtime grants', async () => {
    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report).toMatchObject({
      appliedBefore: 0,
      appliedAfter: readMigrationJournal().length,
      latest: readMigrationJournal().at(-1)?.tag,
    });

    const tables = await query<{ table_name: string }>(
      database.url,
      `select table_name from information_schema.tables where table_schema = 'coldoutbox' order by table_name`,
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual([
      // The operator's hosted AI budget tables (S08) are not listed: the runtime role has no privilege on them.
      'activity_events',
      'ai_credentials',
      'ai_settings',
      'ai_tasks',
      'analytics_connections',
      'analytics_daily',
      'analytics_events',
      'attribution_code_history',
      'campaign_acknowledgments',
      'campaign_decisions',
      'campaign_draft_edits',
      'campaign_enrollments',
      'campaign_external_batches',
      'campaign_plan_drafts',
      'campaign_revisions',
      'campaign_variant_assignments',
      'campaigns',
      'company_research',
      'compose_emails',
      'contact_outcomes',
      'contact_permissions',
      'conversation_handoffs',
      'conversation_leads',
      'credit_balances',
      'credit_entries',
      'diagnostic_runs',
      'domain_checks',
      'email_structures',
      'import_rows',
      'imports',
      'installation_state',
      'invitations',
      'lead_activity',
      'lead_lists',
      'lead_source_rows',
      'lead_stages',
      'lead_tags',
      'leads',
      'list_members',
      'login_attempts',
      'mail_conversations',
      'mail_dismissed',
      'mail_match_reviews',
      'mail_messages',
      'mailbox_access',
      'mailbox_aliases',
      'mailbox_attribution_codes',
      'mailbox_connect_attempts',
      'mailbox_credentials',
      'mailbox_folders',
      'mailbox_ramps',
      'mailbox_sync_schedule',
      'mailbox_sync_state',
      'mailboxes',
      'memberships',
      'notifications',
      'opt_out_tokens',
      'outreach_claims',
      'payment_disputes',
      'payment_events',
      'payment_orders',
      'payment_refunds',
      'placement_test_addresses',
      'placement_tests',
      'postmaster_connect_attempts',
      'postmaster_connections',
      'postmaster_daily_stats',
      'postmaster_domains',
      'protection_holds',
      'recipient_events',
      'reply_labels',
      'research_facts',
      'saved_views',
      'send_attempts',
      'send_intents',
      'send_schedule',
      'sender_domains',
      'sending_limits',
      'service_heartbeats',
      'sessions',
      'sources',
      'suppressions',
      'tags',
      'trial_grants',
      'users',
      'warmup_schedules',
      'website_attribution',
      'workspace_integrations',
      'workspace_quarantines',
      'workspace_sending',
      'workspaces',
      'writing_samples',
    ]);

    const boss = createBoss({ connectionString: database.url, role: 'api', logger: silentLogger, max: 2 });
    await boss.start();
    try {
      const queue = await boss.getQueue(DIAGNOSTIC_QUEUE);
      expect(queue).toMatchObject({ name: DIAGNOSTIC_QUEUE, retryLimit: 2, expireInSeconds: 60, heartbeatSeconds: 10 });
    } finally {
      await boss.stop({ graceful: false });
    }
  });

  it('is a no-op when run again (upgrade path with nothing new)', async () => {
    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedBefore).toBe(report.appliedAfter);
    const count = await query<{ n: string }>(
      database.migrationUrl,
      `select count(*) as n from drizzle.__drizzle_migrations`,
    );
    expect(Number(count.rows[0]?.n)).toBe(readMigrationJournal().length);
  });
});

describe('concurrent migrators', () => {
  it('serialise on the advisory lock and apply each migration once', async () => {
    const database = await createTestDatabase(cluster, { migrated: false });
    try {
      const run = () =>
        runMigrations({ migrationUrl: database.migrationUrl, runtimeRole: cluster.runtime.name, logger: silentLogger });
      const reports = await Promise.all([run(), run(), run()]);
      const expected = readMigrationJournal().length;
      expect(reports.map((r) => r.appliedAfter)).toEqual([expected, expected, expected]);
      expect(reports.filter((r) => r.appliedBefore === 0)).toHaveLength(1);
      const count = await query<{ n: string }>(
        database.migrationUrl,
        `select count(*) as n from drizzle.__drizzle_migrations`,
      );
      expect(Number(count.rows[0]?.n)).toBe(expected);
    } finally {
      await database.drop();
    }
  });
});

describe('migration history integrity', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase(cluster);
  });
  afterAll(() => database.drop());

  it('refuses to run when an applied migration no longer matches its file', async () => {
    await query(
      database.migrationUrl,
      `update drizzle.__drizzle_migrations set hash = 'edited' where id = (select min(id) from drizzle.__drizzle_migrations)`,
    );
    const run = runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    await expect(run).rejects.toBeInstanceOf(MigrationIntegrityError);
    await expect(run).rejects.toThrow(/must never be edited/);
    const status = await getMigrationStatus({
      query: (text: string, values?: unknown[]) => query(database.url, text, values),
    });
    expect(status.consistent).toBe(false);
  });

  it('refuses to run when the database records a migration this release does not know', async () => {
    const original = readMigrationJournal()[0]!;
    await query(database.migrationUrl, `update drizzle.__drizzle_migrations set hash = $1`, [original.hash]);
    await query(
      database.migrationUrl,
      `insert into drizzle.__drizzle_migrations (hash, created_at) values ('future', $1)`,
      [original.createdAt + 1],
    );
    await expect(
      runMigrations({ migrationUrl: database.migrationUrl, runtimeRole: cluster.runtime.name, logger: silentLogger }),
    ).rejects.toThrow(/newer than the code/);
  });
});

describe('runtime role privileges', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase(cluster);
  });
  afterAll(() => database.drop());

  it('can read and write application rows', async () => {
    await query(
      database.url,
      `insert into coldoutbox.diagnostic_runs (request_key, outcome) values ('privilege-check', 'succeed')`,
    );
    const rows = await query<{ n: string }>(database.url, `select count(*) as n from coldoutbox.diagnostic_runs`);
    expect(Number(rows.rows[0]?.n)).toBe(1);
  });

  it.each([
    ['create a table in the application schema', `create table coldoutbox.not_allowed (id int)`],
    ['alter an application table', `alter table coldoutbox.diagnostic_runs add column x int`],
    ['create a schema', `create schema not_allowed`],
    ['change migration history', `delete from drizzle.__drizzle_migrations`],
    ['queue a job queue migration command', `insert into pgboss.bam (name) values ('x')`],
    ['delete job queue migration commands', `delete from pgboss.bam`],
    ['delete the job queue schema version', `delete from pgboss.version`],
    ['change the job queue schema version number', `update pgboss.version set version = version + 1`],
    // Review finding: statistics upkeep goes through one function, not table-wide MAINTAIN.
    ['reindex the lead table', `reindex table coldoutbox.leads`],
  ])('cannot %s', async (_label, statement) => {
    await expect(query(database.url, statement)).rejects.toThrow(/permission denied|must be owner/);
  });

  it('can refresh lead statistics only through the dedicated function', async () => {
    await expect(query(database.url, `select coldoutbox.refresh_lead_statistics()`)).resolves.toBeDefined();
  });

  it('shares the application database with no one through PUBLIC', async () => {
    const result = await query<{ public_access: boolean }>(
      database.migrationUrl,
      `select exists (select 1 from pg_database d, aclexplode(d.datacl) a where d.datname = $1 and a.grantee = 0) as public_access`,
      [database.name],
    );
    expect(result.rows[0]?.public_access).toBe(false);
  });

  it('enforces table constraints', async () => {
    await expect(
      query(
        database.url,
        `insert into coldoutbox.diagnostic_runs (request_key, outcome) values ('constraint-check', 'explode')`,
      ),
    ).rejects.toThrow(/diagnostic_runs_outcome_check/);
    await expect(
      query(
        database.url,
        `insert into coldoutbox.diagnostic_runs (request_key, outcome, hold_ms) values ('constraint-check', 'succeed', 999999)`,
      ),
    ).rejects.toThrow(/diagnostic_runs_hold_ms_check/);
    await expect(
      query(
        database.url,
        `insert into coldoutbox.diagnostic_runs (request_key, outcome, status) values ('constraint-check', 'succeed', 'completed')`,
      ),
    ).rejects.toThrow(/diagnostic_runs_completion_check/);
  });
});

/** A copy of the real migrations folder plus extra files, for failure scenarios. */
function migrationsFolderWith(extra: { tag: string; when: number; sql: string }[]): {
  folder: string;
  cleanup: () => void;
} {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-migrations-'));
  cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
  const journalPath = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: Record<string, unknown>[] };
  for (const item of extra) {
    writeFileSync(join(folder, `${item.tag}.sql`), item.sql);
    journal.entries.push({
      idx: journal.entries.length,
      version: '7',
      when: item.when,
      tag: item.tag,
      breakpoints: true,
    });
  }
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return {
    folder,
    cleanup: () => {
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

/** A copy of the real migrations folder cut back to the release that ended with lastTag. */
function migrationsFolderUpTo(lastTag: string): { folder: string; cleanup: () => void } {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-migrations-'));
  cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
  const journalPath = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
  const keep = journal.entries.findIndex((entry) => entry.tag === lastTag);
  if (keep < 0) throw new Error(`No migration ${lastTag}`);
  for (const entry of journal.entries.slice(keep + 1)) rmSync(join(folder, `${entry.tag}.sql`));
  journal.entries = journal.entries.slice(0, keep + 1);
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return {
    folder,
    cleanup: () => {
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

describe('upgrade from the S00 release', () => {
  it('keeps S00 data and adds the S01 tables with row security', async () => {
    const database = await createTestDatabase(cluster, { migrated: false });
    const s00 = migrationsFolderUpTo('0000_s00_foundation');
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: s00.folder,
      });
      await query(
        database.url,
        `insert into coldoutbox.diagnostic_runs (request_key, outcome) values ('upgrade-check', 'succeed')`,
      );
      await query(
        database.url,
        `insert into coldoutbox.service_heartbeats (instance_id, service, version, started_at, last_seen_at)
         values (gen_random_uuid(), 'worker', 's00', now(), now())`,
      );

      const report = await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
      });
      expect(report).toMatchObject({ appliedBefore: 1, appliedAfter: readMigrationJournal().length });

      const kept = await query<{ n: number }>(
        database.url,
        `select (select count(*) from coldoutbox.diagnostic_runs where request_key = 'upgrade-check')::int
              + (select count(*) from coldoutbox.service_heartbeats where version = 's00')::int as n`,
      );
      expect(kept.rows[0]?.n).toBe(2);
      const secured = await query<{ relname: string }>(
        database.url,
        `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'coldoutbox' and c.relkind = 'r' and c.relrowsecurity and c.relforcerowsecurity
          order by 1`,
      );
      expect(secured.rows.map((r) => r.relname)).toEqual(
        expect.arrayContaining([
          'activity_events',
          'invitations',
          'login_attempts',
          'memberships',
          'sessions',
          'users',
          'workspaces',
        ]),
      );
      expect(
        (await getMigrationStatus({ query: (text: string, values?: unknown[]) => query(database.url, text, values) }))
          .consistent,
      ).toBe(true);
    } finally {
      s00.cleanup();
      await database.drop();
    }
  });
});

describe('failed and invalid migrations', () => {
  const latest = () => readMigrationJournal().at(-1)!.createdAt;

  it('leaves no schema and no history when a pending migration fails', async () => {
    const database = await createTestDatabase(cluster, { migrated: false });
    const { folder, cleanup } = migrationsFolderWith([
      {
        tag: '9001_broken',
        when: latest() + 1,
        sql: 'create table coldoutbox.broken (id int);\n--> statement-breakpoint\nselect * from does_not_exist;',
      },
    ]);
    try {
      await expect(
        runMigrations({
          migrationUrl: database.migrationUrl,
          runtimeRole: cluster.runtime.name,
          logger: silentLogger,
          folder,
        }),
      ).rejects.toThrow(/does_not_exist/);
      const schema = await query<{ present: boolean }>(
        database.migrationUrl,
        `select exists (select 1 from pg_namespace where nspname = 'coldoutbox') as present`,
      );
      expect(schema.rows[0]?.present).toBe(false);
      const history = await query<{ present: boolean }>(
        database.migrationUrl,
        `select coalesce((select count(*) > 0 from drizzle.__drizzle_migrations), false) as present`,
      ).catch(() => ({ rows: [{ present: false }] }));
      expect(history.rows[0]?.present).toBe(false);
    } finally {
      cleanup();
      await database.drop();
    }
  });

  it('refuses a new migration dated earlier than one already applied', async () => {
    const database = await createTestDatabase(cluster);
    const { folder, cleanup } = migrationsFolderWith([
      { tag: '9002_backdated', when: latest() - 1, sql: 'create table coldoutbox.backdated (id int);' },
    ]);
    try {
      await expect(
        runMigrations({
          migrationUrl: database.migrationUrl,
          runtimeRole: cluster.runtime.name,
          logger: silentLogger,
          folder,
        }),
      ).rejects.toThrow(/Not every migration was applied/);
    } finally {
      cleanup();
      await database.drop();
    }
  });

  it('times out instead of waiting forever for a stuck migrator', async () => {
    const database = await createTestDatabase(cluster);
    const holder = new pg.Client({ connectionString: database.migrationUrl });
    await holder.connect();
    try {
      await holder.query(`select pg_advisory_lock(hashtext('coldoutbox:migrate'))`);
      await expect(
        runMigrations({
          migrationUrl: database.migrationUrl,
          runtimeRole: cluster.runtime.name,
          logger: silentLogger,
          lockWaitMs: 500,
        }),
      ).rejects.toThrow(/held the lock/);
    } finally {
      await holder.end();
      await database.drop();
    }
  });
});

describe('queue definitions', () => {
  it('bring an existing queue back in line with the definition on the next migration', async () => {
    const database = await createTestDatabase(cluster);
    const boss = createBoss({ connectionString: database.migrationUrl, role: 'migrate', logger: silentLogger, max: 2 });
    await boss.start();
    try {
      await boss.updateQueue(DIAGNOSTIC_QUEUE, { retryLimit: 9, heartbeatSeconds: 99 });
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
      });
      expect(await boss.getQueue(DIAGNOSTIC_QUEUE)).toMatchObject({ retryLimit: 2, heartbeatSeconds: 10 });
    } finally {
      await boss.stop({ graceful: false });
      await database.drop();
    }
  });
});
