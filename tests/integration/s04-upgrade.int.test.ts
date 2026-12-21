/**
 * Upgrade from a populated S03 database to S04: earlier do-not-contact
 * entries and activity are kept, the new tables arrive with forced row
 * security, the do-not-contact guard still allows only a withdrawal, and the
 * new reasons and hold rules apply.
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
const LAST_S03 = '0019_s03_review_fixes';

let database: TestDatabase;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-s03-'));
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

describe('upgrade from the S03 release', () => {
  it('keeps S03 data, secures the new tables and keeps the do-not-contact guard', async () => {
    const s03 = folderUpTo(LAST_S03);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: s03.folder,
      });
    } finally {
      s03.cleanup();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.s03@example.com', 'Upgrade Owner', now())`,
      [userId, `8${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'S03 workspace', $2)`, [
      workspaceId,
      userId,
    ]);
    await admin(
      `insert into coldoutbox.suppressions (workspace_id, email_hash, reason, note, created_by)
       values ($1, repeat('b', 64), 'manual', 'Before S04', $2)`,
      [workspaceId, userId],
    );

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);

    const kept = await admin<{ reason: string; note: string; event_id: string | null }>(
      `select reason, note, event_id from coldoutbox.suppressions where workspace_id = $1`,
      [workspaceId],
    );
    expect(kept).toEqual([{ reason: 'manual', note: 'Before S04', event_id: null }]);
    const secured = await admin<{ relname: string; forced: boolean }>(
      `select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname in
          ('recipient_events', 'protection_holds', 'sender_domains', 'workspace_integrations')`,
    );
    expect(secured.length).toBe(4);
    expect(secured.every((r) => r.forced)).toBe(true);

    // The guard of 0007, replaced in 0021, still refuses anything but a withdrawal.
    await expect(
      admin(`update coldoutbox.suppressions set note = 'changed' where workspace_id = $1`, [workspaceId]),
    ).rejects.toThrow(/Only the withdrawal/);
    await admin(
      `insert into coldoutbox.suppressions (workspace_id, email_hash, reason) values ($1, repeat('c', 64), 'recipient_request')`,
      [workspaceId],
    );
    // A recipient's own request can never be withdrawn.
    await expect(
      admin(
        `update coldoutbox.suppressions set withdrawn_at = now(), withdrawn_by = $2, withdrawn_note = 'x'
          where workspace_id = $1 and reason = 'recipient_request'`,
        [workspaceId, userId],
      ),
    ).rejects.toThrow(/suppressions_withdrawn_check/);
    // One active hold per target and reason; a released hold cannot change.
    await admin(
      `insert into coldoutbox.protection_holds (workspace_id, scope, target_key, reason, source)
       values ($1, 'mailbox', 'box@ours.test', 'provider_restriction', 'mail')`,
      [workspaceId],
    );
    await expect(
      admin(
        `insert into coldoutbox.protection_holds (workspace_id, scope, target_key, reason, source)
         values ($1, 'mailbox', 'box@ours.test', 'provider_restriction', 'mail')`,
        [workspaceId],
      ),
    ).rejects.toThrow(/protection_holds_active_unique/);
    await admin(
      `update coldoutbox.protection_holds set released_at = now(), released_by = $2, release_note = 'Lifted'
        where workspace_id = $1`,
      [workspaceId, userId],
    );
    await expect(
      admin(`update coldoutbox.protection_holds set release_note = 'Again' where workspace_id = $1`, [workspaceId]),
    ).rejects.toThrow(/released hold cannot change/);
  });
});
