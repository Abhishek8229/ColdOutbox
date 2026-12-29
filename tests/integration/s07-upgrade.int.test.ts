/**
 * Upgrade from a populated S06 database to S07: an existing hand edit stays a
 * manual version, an existing send intent keeps working with no variant, the
 * new tables arrive with forced row security, a removed writing sample loses
 * its text, a finished AI task is final, a variant on a planned message must
 * match the person's allocation, and the runtime role cannot delete history.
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
const LAST_S06 = '0025_s06_dispatch_row_security';

let database: TestDatabase;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-s06-'));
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

describe('upgrade from the S06 release', () => {
  it('keeps S06 data, secures the S07 tables and keeps their history fixed', async () => {
    const s06 = folderUpTo(LAST_S06);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: s06.folder,
      });
    } finally {
      s06.cleanup();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.s06@example.com', 'Upgrade Owner', now())`,
      [userId, `9${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'S06 workspace', $2)`, [
      workspaceId,
      userId,
    ]);
    const [campaign] = await admin<{ id: string }>(
      `insert into coldoutbox.campaigns (workspace_id, name, settings, created_by)
       values ($1, 'Before S07', '{"purpose":"kept"}'::jsonb, $2) returning id`,
      [workspaceId, userId],
    );
    await admin(
      `insert into coldoutbox.campaign_draft_edits (workspace_id, campaign_id, lead_id, step, subject, body, seq, created_by)
       values ($1, $2, $3, 'initial', 'Kept', 'Kept body', 2, $4)`,
      [workspaceId, campaign?.id, randomUUID(), userId],
    );
    const hash = 'f'.repeat(64);
    const [intent] = await admin<{ id: string }>(
      `insert into coldoutbox.send_intents
         (workspace_id, kind, operation_key, mailbox_id, sender_email, sender_domain, recipient_email, email_hash,
          subject, body, status)
       values ($1, 'reply', 'op_upgrade_s06_1', $2, 'box@ours.test', 'ours.test', 'lead@lead.test', $3, 'Re: hi', 'Body', 'scheduled')
       returning id`,
      [workspaceId, randomUUID(), hash],
    );

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);

    const [edit] = await admin<{ origin: string; ai_task_id: string | null }>(
      `select origin, ai_task_id from coldoutbox.campaign_draft_edits where campaign_id = $1`,
      [campaign?.id],
    );
    expect(edit).toEqual({ origin: 'manual', ai_task_id: null });
    const [kept] = await admin<{ variant: string | null; experiment_id: string | null }>(
      `select variant, experiment_id from coldoutbox.send_intents where id = $1`,
      [intent?.id],
    );
    expect(kept).toEqual({ variant: null, experiment_id: null });
    // An S06 intent can still move through its states with the new guard in place.
    await admin(`update coldoutbox.send_intents set status = 'cancelled' where id = $1`, [intent?.id]);

    const tables = [
      'campaign_variant_assignments',
      'writing_samples',
      'ai_credentials',
      'ai_settings',
      'ai_tasks',
      'company_research',
      'research_facts',
      'reply_labels',
      'contact_outcomes',
    ];
    const secured = await admin<{ relname: string; forced: boolean }>(
      `select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = any($1)`,
      [tables],
    );
    expect(secured.length).toBe(tables.length);
    expect(secured.every((r) => r.forced)).toBe(true);

    // A removed sample keeps no text and cannot come back.
    const [sample] = await admin<{ id: string }>(
      `insert into coldoutbox.writing_samples (workspace_id, title, body, created_by) values ($1, 'Mine', 'Some text of mine', $2)
       returning id`,
      [workspaceId, userId],
    );
    await expect(
      admin(`update coldoutbox.writing_samples set removed_at = now(), removed_by = $2 where id = $1`, [
        sample?.id,
        userId,
      ]),
    ).rejects.toThrow(/writing_samples_text_check/);
    await admin(
      `update coldoutbox.writing_samples set title = '', body = '', removed_at = now(), removed_by = $2 where id = $1`,
      [sample?.id, userId],
    );
    await expect(
      admin(`update coldoutbox.writing_samples set removed_at = null, removed_by = null where id = $1`, [sample?.id]),
    ).rejects.toThrow(/only be removed, once/);

    // A finished AI task is final, and a task keeps its payer.
    const [task] = await admin<{ id: string }>(
      `insert into coldoutbox.ai_tasks (workspace_id, kind, payer, provider, operation_key, campaign_id, lead_id, step, requested_by)
       values ($1, 'draft', 'simulated', 'simulated', 'op_upgrade_task_1', $2, $3, 'initial', $4) returning id`,
      [workspaceId, campaign?.id, randomUUID(), userId],
    );
    await expect(
      admin(`update coldoutbox.ai_tasks set payer = 'personal_key' where id = $1`, [task?.id]),
    ).rejects.toThrow(/cannot change its payer/);
    await admin(`update coldoutbox.ai_tasks set status = 'failed', error_code = 'provider_error' where id = $1`, [
      task?.id,
    ]);
    await expect(admin(`update coldoutbox.ai_tasks set status = 'queued' where id = $1`, [task?.id])).rejects.toThrow(
      /final/,
    );

    // A campaign intent with a variant needs the person's allocation, with the same variant.
    const leadId = randomUUID();
    const experimentId = randomUUID();
    const insertIntent = (variant: string) =>
      admin(
        `insert into coldoutbox.send_intents
           (workspace_id, kind, campaign_id, lead_id, step, mailbox_id, sender_email, sender_domain, recipient_email,
            email_hash, subject, body, fingerprint, status, experiment_id, variant)
         values ($1, 'campaign', $2, $3, 'initial', $4, 'box@ours.test', 'ours.test', 'lead@lead.test', $5, 'S', 'B', $6,
                 'waiting', $7, $8)`,
        [workspaceId, campaign?.id, leadId, randomUUID(), hash, 'c'.repeat(64), experimentId, variant],
      );
    await expect(insertIntent('a')).rejects.toThrow(/variant allocated/);
    await admin(
      `insert into coldoutbox.campaign_variant_assignments (workspace_id, campaign_id, experiment_id, lead_id, variant)
       values ($1, $2, $3, $4, 'b')`,
      [workspaceId, campaign?.id, experimentId, leadId],
    );
    await expect(insertIntent('a')).rejects.toThrow(/variant allocated/);
    await insertIntent('b');

    const privileges = await admin<Record<string, boolean>>(
      `select has_table_privilege($1, 'coldoutbox.campaign_variant_assignments', 'update') as assignments,
              has_table_privilege($1, 'coldoutbox.reply_labels', 'delete') as labels,
              has_table_privilege($1, 'coldoutbox.ai_tasks', 'delete') as tasks,
              has_table_privilege($1, 'coldoutbox.writing_samples', 'delete') as samples,
              has_table_privilege($1, 'coldoutbox.contact_outcomes', 'delete') as outcomes,
              has_table_privilege($1, 'coldoutbox.ai_credentials', 'delete') as credentials`,
      [cluster.runtime.name],
    );
    expect(privileges[0]).toEqual({
      assignments: false,
      labels: false,
      tasks: false,
      samples: false,
      outcomes: false,
      credentials: true,
    });
  });
});
