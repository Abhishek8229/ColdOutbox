/**
 * Upgrade from a populated database before warm-up (0054): test addresses and recorded results are kept
 * unchanged, existing addresses carry no consent, nothing is scheduled or ramped, and the new tables have
 * forced row security.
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
const BEFORE = '0054_recipient_basis';

let database: TestDatabase;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-warmup-'));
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

describe('upgrade to warm-up', () => {
  it('keeps earlier test results and starts with nothing scheduled, ramped or consented', async () => {
    const before = folderUpTo(BEFORE);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: before.folder,
      });
    } finally {
      before.cleanup();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.warmup@example.com', 'Upgrade Owner', now())`,
      [userId, `9${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'Before warm-up', $2)`, [
      workspaceId,
      userId,
    ]);
    await admin(
      `insert into coldoutbox.placement_test_addresses (workspace_id, address, added_by) values ($1, $2, $3)`,
      [workspaceId, 'check@placement.test', userId],
    );
    const [intent] = await admin<{ id: string }>(
      `insert into coldoutbox.send_intents
         (workspace_id, kind, operation_key, mailbox_id, sender_email, sender_domain, recipient_email, email_hash,
          subject, body, status)
       values ($1, 'placement_test', 'op_upgrade_warmup_1', $2, 'box@ours.test', 'ours.test', 'check@placement.test',
               $3, 'Test', 'Body', 'sent') returning id`,
      [workspaceId, randomUUID(), 'a'.repeat(64)],
    );
    await admin(
      `insert into coldoutbox.placement_tests
         (workspace_id, intent_id, mailbox_id, sender_domain, address, observed_folder, observed_at, created_by)
       values ($1, $2, $3, 'ours.test', 'check@placement.test', 'other_tab', now(), $4)`,
      [workspaceId, intent?.id, randomUUID(), userId],
    );

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);

    expect(await admin(`select observed_folder, schedule_revision from coldoutbox.placement_tests`)).toEqual([
      { observed_folder: 'other_tab', schedule_revision: null },
    ]);
    expect(await admin(`select address, consent_at, disabled_at from coldoutbox.placement_test_addresses`)).toEqual([
      { address: 'check@placement.test', consent_at: null, disabled_at: null },
    ]);
    expect(
      await admin(`select 1 from coldoutbox.mailbox_ramps union all select 1 from coldoutbox.warmup_schedules`),
    ).toEqual([]);
    await admin(`update coldoutbox.placement_tests set observed_folder = 'promotions'`);
    const secured = await admin<{ forced: boolean }>(
      `select c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname in ('mailbox_ramps', 'warmup_schedules')`,
    );
    expect(secured).toEqual([{ forced: true }, { forced: true }]);
  });
});
