/**
 * Upgrade from a populated S09 database to S10 (Google Postmaster Tools):
 * existing data, holds and quarantines are kept, the compatibility floor stays
 * where S09 put it (the S10 migrations only add tables, so S09 can still run
 * on the upgraded schema), the four Postmaster tables have forced row
 * security with workspace policies, and their constraints refuse values that
 * would misstate Google's data (a rate above 100%, a negative value, a
 * working connection without its sealed authorization).
 */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { SCHEMA_COMPAT_FLOOR } from '@coldoutbox/db';
import { adminQuery } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { MIGRATIONS_FOLDER, readMigrationJournal, runMigrations } from '../support/workspace.ts';

const cluster = inject('testCluster');
const LAST_S09 = '0032_s09_operations_row_security';
const TABLES = [
  'postmaster_connect_attempts',
  'postmaster_connections',
  'postmaster_daily_stats',
  'postmaster_domains',
];

let database: TestDatabase;

const admin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-s09-'));
  cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
  const journalPath = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
  const keep = journal.entries.findIndex((e) => e.tag === tag);
  if (keep === -1) throw new Error(`no migration ${tag}`);
  journal.entries = journal.entries.slice(0, keep + 1);
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return {
    folder,
    cleanup: () => {
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

/** A query as the runtime role, with one workspace as its row security context. */
async function asRuntime<T extends pg.QueryResultRow>(workspaceId: string, text: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('coldoutbox.workspace_id', $1, true)`, [workspaceId]);
    const res = await client.query<T>(text, values);
    await client.query('commit');
    return res.rows;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  database = await createTestDatabase(cluster, { migrated: false });
});

afterAll(async () => {
  await database.drop();
});

describe('upgrade from the S09 release', () => {
  it('keeps S09 data, declares the compatibility floor and secures the Postmaster tables', async () => {
    const s09 = folderUpTo(LAST_S09);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: s09.folder,
      });
    } finally {
      s09.cleanup();
    }
    const userId = randomUUID();
    const a = randomUUID();
    const b = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.s09@example.com', 'Upgrade Owner', now())`,
      [userId, `9${String(Date.now())}`],
    );
    for (const [id, name] of [
      [a, 'S09 workspace A'],
      [b, 'S09 workspace B'],
    ] as const)
      await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, $2, $3)`, [id, name, userId]);
    await admin(
      `insert into coldoutbox.workspace_quarantines (workspace_id, reason, placed_by) values ($1, 'Kept review', 'operator')`,
      [b],
    );
    await admin(`insert into coldoutbox.sender_domains (workspace_id, domain) values ($1, 'kept.test')`, [a]);

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);
    expect(
      await admin(`select (select count(*)::int from coldoutbox.workspace_quarantines where released_at is null) as q,
                          (select count(*)::int from coldoutbox.sender_domains) as d`),
    ).toEqual([{ q: 1, d: 1 }]);
    expect(await admin(`select schema_compat_floor from coldoutbox.installation_state`)).toEqual([
      { schema_compat_floor: SCHEMA_COMPAT_FLOOR },
    ]);
    // The floor is raised since S10: an S09 release would ignore rules added later, so it now refuses this schema.
    // 58: removing warm-up (0057) dropped structures the release that added them needs.
    expect(SCHEMA_COMPAT_FLOOR).toBe(58);

    const secured = await admin<{ relname: string; forced: boolean }>(
      `select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = any($1) order by 1`,
      [TABLES],
    );
    expect(secured).toEqual(TABLES.map((relname) => ({ relname, forced: true })));
    const truncate = await admin<{ any: boolean }>(
      `select bool_or(has_table_privilege($1, 'coldoutbox.' || t, 'truncate')) as any from unnest($2::text[]) t`,
      [cluster.runtime.name, TABLES],
    );
    expect(truncate[0]?.any).toBe(false);

    // Constraints keep Google's data as Google gave it.
    const sealed = Buffer.from('sealed-test-value');
    await admin(
      `insert into coldoutbox.postmaster_connections (workspace_id, account_email, account_subject_hash, key_id, sealed, connected_by)
       values ($1, 'verifier@kept.test', $2, 'k1', $3, $4)`,
      [a, 'a'.repeat(64), sealed, userId],
    );
    await expect(
      admin(
        `insert into coldoutbox.postmaster_connections (workspace_id, account_email, account_subject_hash, connected_by)
         values ($1, 'nosecret@kept.test', $2, $3)`,
        [b, 'b'.repeat(64), userId],
      ),
    ).rejects.toThrow(/postmaster_connections_secret_check/);
    await admin(
      `insert into coldoutbox.postmaster_domains (workspace_id, domain, state) values ($1, 'kept.test', 'ok')`,
      [a],
    );
    const stat = (metric: string, value: number) =>
      admin(
        `insert into coldoutbox.postmaster_daily_stats (workspace_id, domain, report_on, metric, value)
         values ($1, 'kept.test', '2026-12-01', $2, $3)`,
        [a, metric, value],
      );
    await stat('spam_rate', 0);
    await stat('delivery_error_count', 12);
    await expect(stat('delivery_error_rate', 1.5)).rejects.toThrow(/postmaster_daily_stats_value_check/);
    await expect(stat('reject_rate', -0.1)).rejects.toThrow(/postmaster_daily_stats_value_check/);
    await expect(
      admin(`insert into coldoutbox.postmaster_domains (workspace_id, domain) values ($1, 'kept.test')`, [b]),
    ).rejects.toThrow(/postmaster_domains_connection_fk/);

    // The runtime role sees and changes only the workspace in its context.
    expect(await asRuntime(a, `select count(*)::int as n from coldoutbox.postmaster_daily_stats`)).toEqual([{ n: 2 }]);
    expect(await asRuntime(b, `select count(*)::int as n from coldoutbox.postmaster_daily_stats`)).toEqual([{ n: 0 }]);
    expect(await asRuntime(b, `select count(*)::int as n from coldoutbox.postmaster_connections`)).toEqual([{ n: 0 }]);
    expect(await asRuntime(b, `delete from coldoutbox.postmaster_connections returning workspace_id`)).toEqual([]);
    await expect(
      asRuntime(b, `insert into coldoutbox.postmaster_domains (workspace_id, domain) values ($1, 'other.test')`, [a]),
    ).rejects.toThrow(/row-level security/);

    // Deleting the connection removes its domains and statistics with it.
    await admin(`delete from coldoutbox.postmaster_connections where workspace_id = $1`, [a]);
    expect(
      await admin(`select (select count(*)::int from coldoutbox.postmaster_domains) + (select count(*)::int
                   from coldoutbox.postmaster_daily_stats) as n`),
    ).toEqual([{ n: 0 }]);
  });
});
