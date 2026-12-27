/**
 * Upgrade to Compose (0042, 0043) from a populated database at 0041: existing send intents and their
 * reservations stay unchanged, 'manual' becomes a valid message kind, the new table has forced row
 * security, and a confirmed email can never return to a draft.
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
const BEFORE = '0041_global_sending_limits_row_security';
let database: TestDatabase;

const admin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-0041-'));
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

describe('upgrade to Compose', () => {
  it('keeps existing sending history and secures the new table', async () => {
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
       values ($1, 'https://accounts.google.com', $2, 'upgrade.compose@example.com', 'Upgrade Owner', now())`,
      [userId, `9${String(Date.now())}`],
    );
    for (const [id, name] of [
      [a, 'Compose workspace A'],
      [b, 'Compose workspace B'],
    ] as const)
      await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, $2, $3)`, [id, name, userId]);
    const insertIntent = (kind: string, key: string) =>
      admin(
        `insert into coldoutbox.send_intents (workspace_id, kind, operation_key, requested_by, mailbox_id, sender_email,
           sender_domain, recipient_email, email_hash, subject, body, status, reserved_at, accepted_at)
         values ($1, $2, $3, $4, $5, 'kept@old.test', 'old.test', 'them@old.test', $6, 'Kept', 'Kept.',
                 'accepted', now() - interval '2 hours', now() - interval '2 hours') returning id`,
        [a, kind, key, userId, randomUUID(), 'c'.repeat(64)],
      );
    await insertIntent('reply', 'kept-reply');
    // Before the upgrade a manual email is not a valid kind.
    await expect(insertIntent('manual', 'too-early')).rejects.toThrow();

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);
    expect(await admin(`select kind, status from coldoutbox.send_intents`)).toEqual([
      { kind: 'reply', status: 'accepted' },
    ]);
    expect(await admin(`select count(*)::int as n from coldoutbox.compose_emails`)).toEqual([{ n: 0 }]);
    const secured = await admin<{ forced: boolean }>(
      `select c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = 'compose_emails'`,
    );
    expect(secured).toEqual([{ forced: true }]);

    // After it: a manual intent and its composed email, linked once.
    const [manual] = await insertIntent('manual', 'compose:upgrade');
    const [row] = await admin<{ id: string }>(
      `insert into coldoutbox.compose_emails (workspace_id, created_by, recipient, subject, body, intent_id, confirmed_at)
       values ($1, $2, 'them@old.test', 'Kept', 'Kept.', $3, now()) returning id`,
      [a, userId, manual?.id],
    );
    // One composed email per intent, and it never becomes a draft again.
    await expect(
      admin(
        `insert into coldoutbox.compose_emails (workspace_id, created_by, intent_id, confirmed_at) values ($1, $2, $3, now())`,
        [a, userId, manual?.id],
      ),
    ).rejects.toThrow();
    await expect(
      admin(`update coldoutbox.compose_emails set intent_id = null, confirmed_at = null where id = $1`, [row?.id]),
    ).rejects.toThrow();
    // Row security: workspace B sees none of A's composed emails and cannot write one for A.
    expect(await asRuntime(b, `select * from coldoutbox.compose_emails`)).toEqual([]);
    expect(await asRuntime(a, `select subject from coldoutbox.compose_emails`)).toEqual([{ subject: 'Kept' }]);
    await expect(
      asRuntime(b, `insert into coldoutbox.compose_emails (workspace_id, created_by) values ($1, $2)`, [a, userId]),
    ).rejects.toThrow();
  });
});
