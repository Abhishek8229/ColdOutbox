/**
 * Upgrade to global sending limits (0040, 0041) from a populated database at 0039: each workspace's
 * existing daily limit and its sending history are kept unchanged, every domain and mailbox starts on
 * the platform default (no rows), the new table has forced row security, and its checks refuse a
 * value above the platform ceiling, a negative value and a mixed-case key.
 */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { adminQuery } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { MIGRATIONS_FOLDER, readMigrationJournal, runMigrations } from '../support/workspace.ts';

const cluster = inject('testCluster');
const BEFORE = '0039_campaign_deletion';
let database: TestDatabase;

const admin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-0039-'));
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

describe('upgrade to global sending limits', () => {
  it('keeps existing limits and history and secures the new table', async () => {
    const old = folderUpTo(BEFORE);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: old.folder,
      });
    } finally {
      old.cleanup();
    }
    const userId = randomUUID();
    const a = randomUUID();
    const b = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.limits@example.com', 'Upgrade Owner', now())`,
      [userId, `8${String(Date.now())}`],
    );
    for (const [id, name] of [
      [a, 'Limits workspace A'],
      [b, 'Limits workspace B'],
    ] as const)
      await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, $2, $3)`, [id, name, userId]);
    await admin(`insert into coldoutbox.workspace_sending (workspace_id, daily_limit) values ($1, 1500)`, [a]);
    await admin(
      `insert into coldoutbox.send_intents (workspace_id, kind, operation_key, requested_by, mailbox_id, sender_email,
         sender_domain, recipient_email, email_hash, subject, body, status, reserved_at, accepted_at)
       values ($1, 'reply', 'kept-op', $2, $3, 'kept@old.test', 'old.test', 'them@old.test', $4, 'Re: kept', 'Kept.',
               'accepted', now() - interval '2 hours', now() - interval '2 hours')`,
      [a, userId, randomUUID(), 'b'.repeat(64)],
    );

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);
    expect(
      await admin(
        `select daily_limit, limits_version::int as v, reporting_time_zone from coldoutbox.workspace_sending`,
      ),
    ).toEqual([{ daily_limit: 1500, v: 0, reporting_time_zone: null }]);
    expect(await admin(`select count(*)::int as n from coldoutbox.send_intents where reserved_at is not null`)).toEqual(
      [{ n: 1 }],
    );
    expect(await admin(`select count(*)::int as n from coldoutbox.sending_limits`)).toEqual([{ n: 0 }]);
    const secured = await admin<{ forced: boolean }>(
      `select c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = 'sending_limits'`,
    );
    expect(secured).toEqual([{ forced: true }]);

    // Zero (paused) is now allowed for the workspace; the ceiling still is not exceeded.
    await admin(`update coldoutbox.workspace_sending set daily_limit = 0 where workspace_id = $1`, [a]);
    await expect(
      admin(`update coldoutbox.workspace_sending set daily_limit = 2001 where workspace_id = $1`, [a]),
    ).rejects.toThrow();
    // The table's checks.
    const insert = (key: string, scope: string, n: number) =>
      admin(`insert into coldoutbox.sending_limits (workspace_id, scope, key, daily_limit) values ($1, $2, $3, $4)`, [
        a,
        scope,
        key,
        n,
      ]);
    await insert('one@old.test', 'mailbox', 20);
    await insert('old.test', 'domain', 600);
    await expect(insert('two@old.test', 'mailbox', 201)).rejects.toThrow();
    await expect(insert('x.test', 'domain', -1)).rejects.toThrow();
    await expect(insert('Three@old.test', 'mailbox', 5)).rejects.toThrow();
    await expect(insert('y.test', 'workspace', 5)).rejects.toThrow();
    // Row security: workspace B sees none of A's limits and cannot write one for A.
    expect(await asRuntime(b, `select * from coldoutbox.sending_limits`)).toEqual([]);
    expect(await asRuntime(a, `select key from coldoutbox.sending_limits order by key`)).toEqual([
      { key: 'old.test' },
      { key: 'one@old.test' },
    ]);
    await expect(
      asRuntime(
        b,
        `insert into coldoutbox.sending_limits (workspace_id, scope, key, daily_limit) values ($1, 'domain', 'z.test', 1)`,
        [a],
      ),
    ).rejects.toThrow();
  });
});
