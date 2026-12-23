/**
 * Upgrade from a populated S08 database to S09: existing data and sending
 * state are kept, the installation starts without a hold and declares its
 * compatibility floor, the new tables have forced row security, the runtime
 * role can read holds and its own quarantine but never change them, and a
 * quarantine keeps its reason and is never deleted.
 */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { SCHEMA_COMPAT_FLOOR } from '@coldoutbox/db';
import { adminQuery } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { MIGRATIONS_FOLDER, readMigrationJournal, runMigrations } from '../support/workspace.ts';

const cluster = inject('testCluster');
const LAST_S08 = '0030_s08_force_cross_workspace_row_security';

let database: TestDatabase;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-s08-'));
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

beforeAll(async () => {
  database = await createTestDatabase(cluster, { migrated: false });
});

afterAll(async () => {
  await database.drop();
});

describe('upgrade from the S08 release', () => {
  it('keeps S08 data and secures the S09 tables', async () => {
    const s08 = folderUpTo(LAST_S08);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: s08.folder,
      });
    } finally {
      s08.cleanup();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.s08@example.com', 'Upgrade Owner', now())`,
      [userId, `9${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'S08 workspace', $2)`, [
      workspaceId,
      userId,
    ]);
    await admin(`insert into coldoutbox.workspace_sending (workspace_id, stopped_at) values ($1, now())`, [
      workspaceId,
    ]);

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);
    expect(
      await admin(`select count(*)::int as n from coldoutbox.workspace_sending where stopped_at is not null`),
    ).toEqual([{ n: 1 }]);
    expect(await admin(`select hold_kind, schema_compat_floor from coldoutbox.installation_state`)).toEqual([
      { hold_kind: null, schema_compat_floor: SCHEMA_COMPAT_FLOOR },
    ]);

    const secured = await admin<{ relname: string; forced: boolean }>(
      `select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = any($1) order by 1`,
      [['installation_state', 'workspace_quarantines']],
    );
    expect(secured).toEqual([
      { relname: 'installation_state', forced: true },
      { relname: 'workspace_quarantines', forced: true },
    ]);
    const privileges = await admin<Record<string, boolean>>(
      `select has_table_privilege($1, 'coldoutbox.installation_state', 'select') as read_state,
              has_table_privilege($1, 'coldoutbox.installation_state', 'update') as change_state,
              has_table_privilege($1, 'coldoutbox.workspace_quarantines', 'select') as read_quarantine,
              has_table_privilege($1, 'coldoutbox.workspace_quarantines', 'insert') as add_quarantine,
              has_table_privilege($1, 'coldoutbox.workspace_quarantines', 'update') as change_quarantine,
              has_table_privilege($1, 'coldoutbox.workspace_quarantines', 'delete') as delete_quarantine`,
      [cluster.runtime.name],
    );
    expect(privileges[0]).toEqual({
      read_state: true,
      change_state: false,
      read_quarantine: true,
      add_quarantine: false,
      change_quarantine: false,
      delete_quarantine: false,
    });

    // One active quarantine per workspace; its reason stays, it is released once and never deleted.
    const [q] = await admin<{ id: string }>(
      `insert into coldoutbox.workspace_quarantines (workspace_id, reason, placed_by) values ($1, 'Abuse report', 'operator') returning id`,
      [workspaceId],
    );
    await expect(
      admin(
        `insert into coldoutbox.workspace_quarantines (workspace_id, reason, placed_by) values ($1, 'Again', 'operator')`,
        [workspaceId],
      ),
    ).rejects.toThrow(/workspace_quarantines_active_unique/);
    await expect(
      admin(`update coldoutbox.workspace_quarantines set reason = 'Changed' where id = $1`, [q?.id]),
    ).rejects.toThrow(/keeps its reason/);
    await admin(
      `update coldoutbox.workspace_quarantines set released_at = now(), released_by = 'operator', release_note = 'Reviewed' where id = $1`,
      [q?.id],
    );
    await expect(
      admin(`update coldoutbox.workspace_quarantines set release_note = 'Again' where id = $1`, [q?.id]),
    ).rejects.toThrow(/released once/);
    await expect(admin(`delete from coldoutbox.workspace_quarantines where id = $1`, [q?.id])).rejects.toThrow(/kept/);
    await expect(admin(`update coldoutbox.installation_state set id = 2`)).rejects.toThrow(
      /installation_state_single_check/,
    );
  });
});
