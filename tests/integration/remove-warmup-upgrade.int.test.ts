/**
 * Removing warm-up (0057) from a database that used it (0056): queued scheduled tests are cancelled,
 * disabled and personal Gmail test addresses are removed, a Promotions result is kept as another tab,
 * other test records stay, and the warm-up structures are gone.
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
const WITH_WARMUP = '0056_warmup_row_security';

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

const migrate = (folder?: string) =>
  runMigrations({
    migrationUrl: database.migrationUrl,
    runtimeRole: cluster.runtime.name,
    logger: silentLogger,
    ...(folder ? { folder } : {}),
  });

beforeAll(async () => {
  database = await createTestDatabase(cluster, { migrated: false });
});

afterAll(async () => {
  await database.drop();
});

describe('removing warm-up', () => {
  it('cancels queued tests, keeps earlier records and drops the warm-up structures', async () => {
    const before = folderUpTo(WITH_WARMUP);
    try {
      await migrate(before.folder);
    } finally {
      before.cleanup();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'remove.warmup@example.com', 'Upgrade Owner', now())`,
      [userId, `7${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'Used warm-up', $2)`, [
      workspaceId,
      userId,
    ]);
    await admin(
      `insert into coldoutbox.placement_test_addresses (workspace_id, address, added_by, disabled_at)
       values ($1, 'kept@placement.test', $2, null), ($1, 'off@placement.test', $2, now()),
              ($1, 'synthetic.tester@gmail.com', $2, null)`,
      [workspaceId, userId],
    );
    const test = async (key: string, status: string, revision: number | null, folder: string | null) => {
      const [intent] = await admin<{ id: string }>(
        `insert into coldoutbox.send_intents
           (workspace_id, kind, operation_key, mailbox_id, sender_email, sender_domain, recipient_email, email_hash,
            subject, body, status)
         values ($1, 'placement_test', $2, $3, 'box@ours.test', 'ours.test', 'kept@placement.test', $4, 'T', 'B', $5)
         returning id`,
        [workspaceId, key, randomUUID(), 'b'.repeat(64), status],
      );
      await admin(
        `insert into coldoutbox.placement_tests (workspace_id, intent_id, mailbox_id, sender_domain, address,
           schedule_revision, observed_folder, observed_at, created_by)
         values ($1, $2, $3, 'ours.test', 'kept@placement.test', $4, $5::text,
                 case when $5::text is null then null else now() end, $6)`,
        [workspaceId, intent?.id, randomUUID(), revision, folder, userId],
      );
      if (status === 'scheduled')
        await admin(`insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at) values ($1, $2, now())`, [
          intent?.id,
          workspaceId,
        ]);
    };
    await test('warmup_queued', 'scheduled', 1, null);
    await test('manual_queued', 'scheduled', null, null);
    await test('manual_recorded', 'sent', null, 'promotions');

    const report = await migrate();
    expect(report.appliedAfter).toBe(readMigrationJournal().length);

    expect(
      await admin(
        `select i.operation_key as key, i.status, t.observed_folder as folder,
                exists (select 1 from coldoutbox.send_schedule s where s.intent_id = i.id) as queued
           from coldoutbox.send_intents i join coldoutbox.placement_tests t on t.intent_id = i.id order by 1`,
      ),
    ).toEqual([
      { key: 'manual_queued', status: 'scheduled', folder: null, queued: true },
      { key: 'manual_recorded', status: 'sent', folder: 'other_tab', queued: false },
      { key: 'warmup_queued', status: 'cancelled', folder: null, queued: false },
    ]);
    expect(
      await admin(`select address from coldoutbox.placement_test_addresses where removed_at is null order by 1`),
    ).toEqual([{ address: 'kept@placement.test' }]);
    expect(
      await admin(
        `select table_name || '.' || column_name as found from information_schema.columns
          where table_schema = 'coldoutbox' and (table_name in ('mailbox_ramps', 'warmup_schedules')
             or column_name in ('warmup', 'consent_at', 'consent_by', 'disabled_at', 'schedule_revision'))`,
      ),
    ).toEqual([]);
    const forced = await admin<{ forced: boolean }>(
      `select c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox'
          and c.relname in ('send_intents', 'send_schedule', 'placement_tests', 'placement_test_addresses')`,
    );
    expect(forced.map((r) => r.forced)).toEqual([true, true, true, true]);
  });
});
