/**
 * Upgrade to lead deletion and frozen batches (0044) from a populated database at 0043: active and
 * archived leads keep exactly their state (nothing lands in the Recycle Bin), existing External AI
 * batches keep a null snapshot (they are rebuilt with the original fields), and the new checks refuse
 * a deleted lead that is not archived and a snapshot that is not an object.
 */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { adminQuery } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { MIGRATIONS_FOLDER, readMigrationJournal, runMigrations } from '../support/workspace.ts';

const cluster = inject('testCluster');
const BEFORE = '0043_compose_emails_row_security';
let database: TestDatabase;

const admin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-0043-'));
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

describe('upgrade to lead deletion and frozen batches', () => {
  it('keeps every lead and batch as it was and adds the new checks', async () => {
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
    const ws = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.delete@example.com', 'Upgrade Owner', now())`,
      [userId, `9${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'Deletion upgrade', $2)`, [
      ws,
      userId,
    ]);
    const lead = async (email: string, archived: boolean) => {
      const [row] = await admin<{ id: string }>(
        `insert into coldoutbox.leads (workspace_id, email, email_key, email_hash, email_domain, created_via,
           custom_fields, archived_at)
         values ($1, $2, $2, $3, 'old.test', 'import', '{"Technical Area":"Data"}'::jsonb, $4) returning id`,
        [ws, email, randomUUID().replaceAll('-', '').padEnd(64, '0'), archived ? new Date().toISOString() : null],
      );
      return row?.id ?? '';
    };
    const active = await lead('active@old.test', false);
    const archived = await lead('archived@old.test', true);
    const [campaign] = await admin<{ id: string }>(
      `insert into coldoutbox.campaigns (workspace_id, name, settings, created_by) values ($1, 'Upgrade', '{}'::jsonb, $2)
       returning id`,
      [ws, userId],
    );
    await admin(
      `insert into coldoutbox.campaign_external_batches (workspace_id, campaign_id, number, code, steps, lead_ids,
         settings_digest, created_by)
       values ($1, $2, 1, '7Q2X', array['initial'], array[$3::uuid], $4, $5)`,
      [ws, campaign?.id, active, 'a'.repeat(64), userId],
    );

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);
    expect(
      await admin(
        `select email, archived_at is not null as archived, deleted_at, archived_before_delete, custom_fields
           from coldoutbox.leads order by email`,
      ),
    ).toEqual([
      {
        email: 'active@old.test',
        archived: false,
        deleted_at: null,
        archived_before_delete: false,
        custom_fields: { 'Technical Area': 'Data' },
      },
      {
        email: 'archived@old.test',
        archived: true,
        deleted_at: null,
        archived_before_delete: false,
        custom_fields: { 'Technical Area': 'Data' },
      },
    ]);
    expect(await admin(`select snapshot from coldoutbox.campaign_external_batches`)).toEqual([{ snapshot: null }]);

    // A deleted lead is always archived too; a snapshot is an object.
    await expect(admin(`update coldoutbox.leads set deleted_at = now() where id = $1`, [active])).rejects.toThrow(
      /leads_deleted_check/,
    );
    await admin(`update coldoutbox.leads set deleted_at = now() where id = $1`, [archived]);
    await expect(admin(`update coldoutbox.campaign_external_batches set snapshot = '[1]'::jsonb`)).rejects.toThrow(
      /campaign_external_batches_shape_check/,
    );
    await admin(`update coldoutbox.campaign_external_batches set snapshot = '{"v":1,"people":[]}'::jsonb`);
  });
});
