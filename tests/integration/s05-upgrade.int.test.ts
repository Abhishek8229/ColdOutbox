/**
 * Upgrade from a populated S04 database to S05: earlier activity and
 * do-not-contact entries are kept, the campaign tables arrive with forced row
 * security, the activity history accepts campaign entries, and the guards keep
 * a campaign's change counter moving forward and permission evidence fixed
 * except for its withdrawal.
 */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { adminQuery } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { MIGRATIONS_FOLDER, readMigrationJournal, runMigrations } from '../support/workspace.ts';

const cluster = inject('testCluster');
const LAST_S04 = '0021_s04_protection_row_security';

let database: TestDatabase;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-s04-'));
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

describe('upgrade from the S04 release', () => {
  it('keeps S04 data, secures the campaign tables and keeps their history fixed', async () => {
    const s04 = folderUpTo(LAST_S04);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: s04.folder,
      });
    } finally {
      s04.cleanup();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.s04@example.com', 'Upgrade Owner', now())`,
      [userId, `9${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'S04 workspace', $2)`, [
      workspaceId,
      userId,
    ]);
    await admin(
      `insert into coldoutbox.protection_holds (workspace_id, scope, target_key, reason, source)
       values ($1, 'mailbox', 'box@ours.test', 'provider_restriction', 'mail')`,
      [workspaceId],
    );

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);

    const kept = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.protection_holds where workspace_id = $1 and released_at is null`,
      [workspaceId],
    );
    expect(kept[0]?.n).toBe(1);
    const tables = [
      'campaigns',
      'campaign_revisions',
      'campaign_enrollments',
      'campaign_draft_edits',
      'campaign_decisions',
      'campaign_acknowledgments',
      'contact_permissions',
    ];
    const secured = await admin<{ relname: string; forced: boolean }>(
      `select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = any($1)`,
      [tables],
    );
    expect(secured.length).toBe(tables.length);
    expect(secured.every((r) => r.forced)).toBe(true);

    // The activity history now accepts campaign entries.
    const [campaign] = await admin<{ id: string }>(
      `insert into coldoutbox.campaigns (workspace_id, name, settings, created_by) values ($1, 'Upgrade', '{}'::jsonb, $2)
       returning id`,
      [workspaceId, userId],
    );
    await admin(
      `insert into coldoutbox.activity_events
         (workspace_id, actor_user_id, actor_name, action, reason, subject_type, subject_id, subject_label, correlation_id)
       values ($1, $2, 'Upgrade Owner', 'campaign.created', 'Created.', 'campaign', $3, 'Upgrade', 'upgrade-test')`,
      [workspaceId, userId, campaign?.id],
    );
    // The change counter only moves forward, so an old approval can never count again.
    await admin(`update coldoutbox.campaigns set change_seq = 5 where id = $1`, [campaign?.id]);
    await expect(admin(`update coldoutbox.campaigns set change_seq = 4 where id = $1`, [campaign?.id])).rejects.toThrow(
      /only move forward/,
    );
    // Permission evidence: one active entry per address, changed only by its withdrawal.
    await admin(
      `insert into coldoutbox.contact_permissions (workspace_id, email_hash, basis, reference, review_on, recorded_by)
       values ($1, repeat('d', 64), 'requested', 'Reply of 1 Dec', current_date + 365, $2)`,
      [workspaceId, userId],
    );
    await expect(
      admin(
        `insert into coldoutbox.contact_permissions (workspace_id, email_hash, basis, reference, review_on, recorded_by)
         values ($1, repeat('d', 64), 'referral', 'Second entry', current_date + 365, $2)`,
        [workspaceId, userId],
      ),
    ).rejects.toThrow(/contact_permissions_active_unique/);
    await expect(
      admin(`update coldoutbox.contact_permissions set basis = 'assessed' where workspace_id = $1`, [workspaceId]),
    ).rejects.toThrow(/Only the withdrawal/);
    await admin(
      `update coldoutbox.contact_permissions set withdrawn_at = now(), withdrawn_by = $2, withdrawn_note = 'Asked'
        where workspace_id = $1`,
      [workspaceId, userId],
    );
    // The runtime role cannot rewrite approval history.
    const privileges = await admin<{ can_update: boolean; can_delete: boolean }>(
      `select has_table_privilege($1, 'coldoutbox.campaign_decisions', 'update') as can_update,
              has_table_privilege($1, 'coldoutbox.campaign_decisions', 'delete') as can_delete`,
      [cluster.runtime.name],
    );
    expect(privileges[0]).toEqual({ can_update: false, can_delete: false });
  });
});
