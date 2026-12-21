/**
 * Upgrade from a populated S05 database to S06: an existing campaign keeps its
 * settings and revision and starts as not launched, the sending tables arrive
 * with forced row security, a final send intent never changes, an attempt
 * records its outcome once, only one attempt can be open per intent, and the
 * runtime role cannot delete sending history.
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
const LAST_S05 = '0023_s05_campaigns_row_security';

let database: TestDatabase;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-s05-'));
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

describe('upgrade from the S05 release', () => {
  it('keeps S05 campaigns, secures the sending tables and keeps sending history fixed', async () => {
    const s05 = folderUpTo(LAST_S05);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: s05.folder,
      });
    } finally {
      s05.cleanup();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.s05@example.com', 'Upgrade Owner', now())`,
      [userId, `8${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'S05 workspace', $2)`, [
      workspaceId,
      userId,
    ]);
    const [campaign] = await admin<{ id: string }>(
      `insert into coldoutbox.campaigns (workspace_id, name, settings, created_by, revision)
       values ($1, 'Before S06', '{"purpose":"kept"}'::jsonb, $2, 3) returning id`,
      [workspaceId, userId],
    );

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);

    const [kept] = await admin<{ revision: number; run_state: string; purpose: string }>(
      `select revision, run_state, settings->>'purpose' as purpose from coldoutbox.campaigns where id = $1`,
      [campaign?.id],
    );
    expect(kept).toEqual({ revision: 3, run_state: 'not_launched', purpose: 'kept' });

    const tables = [
      'workspace_sending',
      'send_intents',
      'send_attempts',
      'send_schedule',
      'outreach_claims',
      'notifications',
      'conversation_handoffs',
      'placement_test_addresses',
      'placement_tests',
      'opt_out_tokens',
    ];
    const secured = await admin<{ relname: string; forced: boolean }>(
      `select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = any($1)`,
      [tables],
    );
    expect(secured.length).toBe(tables.length);
    expect(secured.every((r) => r.forced)).toBe(true);

    const hash = 'e'.repeat(64);
    const [intent] = await admin<{ id: string }>(
      `insert into coldoutbox.send_intents
         (workspace_id, kind, operation_key, mailbox_id, sender_email, sender_domain, recipient_email, email_hash,
          subject, body, status)
       values ($1, 'placement_test', 'op_upgrade_test_1', $2, 'box@ours.test', 'ours.test', 'check@placement.test', $3,
               'Test', 'Body', 'scheduled') returning id`,
      [workspaceId, randomUUID(), hash],
    );
    // One open attempt per intent: a second worker cannot open another.
    await admin(
      `insert into coldoutbox.send_attempts (workspace_id, intent_id, attempt_no, stop_version) values ($1, $2, 1, 0)`,
      [workspaceId, intent?.id],
    );
    await expect(
      admin(
        `insert into coldoutbox.send_attempts (workspace_id, intent_id, attempt_no, stop_version) values ($1, $2, 2, 0)`,
        [workspaceId, intent?.id],
      ),
    ).rejects.toThrow(/send_attempts_open_unique/);
    await admin(`update coldoutbox.send_attempts set outcome = 'accepted', finished_at = now() where intent_id = $1`, [
      intent?.id,
    ]);
    await expect(
      admin(`update coldoutbox.send_attempts set outcome = 'unknown' where intent_id = $1`, [intent?.id]),
    ).rejects.toThrow(/records its outcome once/);
    // A sent message is final.
    await admin(`update coldoutbox.send_intents set status = 'sent', sent_at = now() where id = $1`, [intent?.id]);
    await expect(
      admin(`update coldoutbox.send_intents set status = 'scheduled' where id = $1`, [intent?.id]),
    ).rejects.toThrow(/final/);
    // Only one active outreach claim per address across campaigns.
    await admin(
      `insert into coldoutbox.outreach_claims (workspace_id, email_hash, campaign_id, lead_id) values ($1, $2, $3, $4)`,
      [workspaceId, hash, campaign?.id, randomUUID()],
    );
    await expect(
      admin(
        `insert into coldoutbox.outreach_claims (workspace_id, email_hash, campaign_id, lead_id) values ($1, $2, $3, $4)`,
        [workspaceId, hash, campaign?.id, randomUUID()],
      ),
    ).rejects.toThrow(/outreach_claims_active_unique/);

    const privileges = await admin<{ intents: boolean; attempts: boolean; handoffs: boolean; schedule: boolean }>(
      `select has_table_privilege($1, 'coldoutbox.send_intents', 'delete') as intents,
              has_table_privilege($1, 'coldoutbox.send_attempts', 'delete') as attempts,
              has_table_privilege($1, 'coldoutbox.conversation_handoffs', 'update') as handoffs,
              has_table_privilege($1, 'coldoutbox.send_schedule', 'delete') as schedule`,
      [cluster.runtime.name],
    );
    expect(privileges[0]).toEqual({ intents: false, attempts: false, handoffs: false, schedule: true });
  });
});
