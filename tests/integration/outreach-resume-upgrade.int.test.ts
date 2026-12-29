/**
 * Upgrade to optional outreach resumption (0045) from a populated database at 0044: existing intents
 * keep exactly their state with no replacement link, the original one-intent-per-step rule still
 * applies to them, a cancelled step can get one linked replacement, and never two live intents exist
 * for one step.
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
const BEFORE = '0044_lead_deletion_and_batch_snapshots';
let database: TestDatabase;

const admin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-0044-'));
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

describe('upgrade to outreach resumption', () => {
  it('keeps every intent as it was, keeps one original per step and allows one linked replacement', async () => {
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
       values ($1, 'https://accounts.google.com', $2, 'upgrade.resume@example.com', 'Upgrade Owner', now())`,
      [userId, `8${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'Resume upgrade', $2)`, [
      ws,
      userId,
    ]);
    const [mailbox] = await admin<{ id: string }>(
      `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated, display_name)
       values ($1, 'google', 'sam@send.test', 'sam@send.test', 'send.test', $2, true, 'Sam') returning id`,
      [ws, userId],
    );
    const hash = 'b'.repeat(64);
    const [lead] = await admin<{ id: string }>(
      `insert into coldoutbox.leads (workspace_id, email, email_key, email_hash, email_domain, created_via)
       values ($1, 'ana@old.test', 'ana@old.test', $2, 'old.test', 'import') returning id`,
      [ws, hash],
    );
    const [campaign] = await admin<{ id: string }>(
      `insert into coldoutbox.campaigns (workspace_id, name, settings, created_by) values ($1, 'Upgrade', '{}'::jsonb, $2)
       returning id`,
      [ws, userId],
    );
    const intent = (step: string, status: string, reason: string | null, replaces: string | null = null) =>
      admin<{ id: string }>(
        `insert into coldoutbox.send_intents (workspace_id, kind, campaign_id, lead_id, step, mailbox_id, sender_email,
           sender_domain, recipient_email, email_hash, subject, body, fingerprint, status, reason, simulated
           ${replaces ? ', replaces_intent_id' : ''})
         values ($1, 'campaign', $2, $3, $4, $5, 'sam@send.test', 'send.test', 'ana@old.test', $6, 'Hi', 'Hello',
           $7, $8, $9, true ${replaces ? ', $10' : ''}) returning id`,
        [
          ws,
          campaign?.id,
          lead?.id,
          step,
          mailbox?.id,
          hash,
          'f'.repeat(64),
          status,
          reason,
          ...(replaces ? [replaces] : []),
        ],
      ).then((r) => r[0]?.id ?? '');
    const sent = await intent('initial', 'sent', null);
    const cancelled = await intent('follow_up_1', 'cancelled', 'lead_deleted');

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);
    expect(
      await admin(`select step, status, reason, replaces_intent_id from coldoutbox.send_intents order by step`),
    ).toEqual([
      { step: 'follow_up_1', status: 'cancelled', reason: 'lead_deleted', replaces_intent_id: null },
      { step: 'initial', status: 'sent', reason: null, replaces_intent_id: null },
    ]);
    // Still one original per step.
    await expect(intent('initial', 'cancelled', 'test')).rejects.toThrow(/send_intents_step_unique/);
    // A cancelled step gets one linked replacement, and only one.
    const replacement = await intent('follow_up_1', 'waiting', null, cancelled);
    expect(replacement).not.toBe('');
    await expect(intent('follow_up_1', 'cancelled', null, cancelled)).rejects.toThrow(/send_intents_replaces_unique/);
    // Never two live intents for one step, whatever they replace.
    await expect(intent('initial', 'scheduled', null, cancelled)).rejects.toThrow(
      /send_intents_replaces_unique|send_intents_step_live_unique/,
    );
    await expect(intent('initial', 'scheduled', null, sent)).rejects.toThrow(/send_intents_step_live_unique/);
    // A replacement must belong to the same workspace.
    await expect(
      admin(`update coldoutbox.send_intents set replaces_intent_id = $1 where id = $2`, [randomUUID(), replacement]),
    ).rejects.toThrow(/send_intents_replaces_fk/);
  });
});
