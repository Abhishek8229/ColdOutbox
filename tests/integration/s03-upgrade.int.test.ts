/**
 * Upgrade from a populated S02 database to S03: every earlier row is kept,
 * the new tables arrive with forced row security, the activity history
 * accepts mailbox entries, and a lead created before the upgrade gets its
 * conversations from a mailbox connected afterwards.
 */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { leadConversations } from '@coldoutbox/contracts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { connectMailbox, mailEnv, startSimulator, syncDeps, syncUntilIdle } from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';
import { MIGRATIONS_FOLDER, readMigrationJournal, runMigrations } from '../support/workspace.ts';

const cluster = inject('testCluster');
const LAST_S02 = '0015_s02_cleanup_lead_activity_row_security';

let database: TestDatabase;
let sim: MailSimulator;
let h: ApiHarness | null = null;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-s02-'));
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
  sim = await startSimulator();
});

afterAll(async () => {
  await h?.close();
  await sim.stop();
  await database.drop();
});

describe('upgrade from the S02 release', () => {
  it('keeps S02 data, secures the new tables and links old leads to new conversations', async () => {
    const s02 = folderUpTo(LAST_S02);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: s02.folder,
      });
    } finally {
      s02.cleanup();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    const sub = `9${String(Date.now())}`;
    const email = `upgrade.${sub}@example.com`;
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, $3, 'Upgrade Owner', now())`,
      [userId, sub, email],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'S02 workspace', $2)`, [
      workspaceId,
      userId,
    ]);
    await admin(`insert into coldoutbox.memberships (workspace_id, user_id, role) values ($1, $2, 'owner')`, [
      workspaceId,
      userId,
    ]);
    await admin(
      `insert into coldoutbox.activity_events
         (workspace_id, actor_user_id, actor_name, action, reason, subject_type, subject_id, subject_label, correlation_id)
       values ($1, $2, 'Upgrade Owner', 'workspace.created', 'Private workspace created at first sign-in.', 'workspace', $1, 'S02 workspace', 'upgrade')`,
      [workspaceId, userId],
    );
    await admin(
      `insert into coldoutbox.leads (workspace_id, email, email_key, email_hash, email_domain, full_name, created_via, prior_state)
       values ($1, 'old.lead@legacy.test', 'old.lead@legacy.test', repeat('a', 64), 'legacy.test', 'Old Lead', 'manual', 'contacted')`,
      [workspaceId],
    );
    const before = await admin<{ table: string; n: number }>(
      `select 'leads' as table, count(*)::int as n from coldoutbox.leads
       union all select 'activity_events', count(*)::int from coldoutbox.activity_events
       union all select 'memberships', count(*)::int from coldoutbox.memberships`,
    );

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);
    const after = await admin<{ table: string; n: number }>(
      `select 'leads' as table, count(*)::int as n from coldoutbox.leads
       union all select 'activity_events', count(*)::int from coldoutbox.activity_events
       union all select 'memberships', count(*)::int from coldoutbox.memberships`,
    );
    expect(after).toEqual(before);
    // The tables S03 added (migration 0016), named rather than matched by prefix: later stages add their
    // own mail-related tables (0035 adds mailbox_attribution_codes), which have their own upgrade tests.
    const S03_TABLES = [
      'conversation_leads',
      'mail_conversations',
      'mail_dismissed',
      'mail_match_reviews',
      'mail_messages',
      'mailbox_access',
      'mailbox_aliases',
      'mailbox_connect_attempts',
      'mailbox_credentials',
      'mailbox_folders',
      'mailbox_sync_schedule',
      'mailbox_sync_state',
      'mailboxes',
    ];
    const secured = await admin<{ relname: string; forced: boolean }>(
      `select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relkind = 'r' and c.relname = any($1::text[])`,
      [S03_TABLES],
    );
    expect(secured.map((r) => r.relname).sort()).toEqual([...S03_TABLES].sort());
    expect(secured.every((r) => r.forced)).toBe(true);

    // The upgraded installation runs S03 end to end for the existing account, workspace and lead.
    const env = mailEnv(sim);
    h = await apiHarness(database.url, { env });
    const browser = new TestBrowser(h.app);
    const signed = await browser.signIn(h.keys, { sub, email, name: 'Upgrade Owner' });
    expect(signed.activeWorkspaceId).toBe(workspaceId);
    sim.addMailbox('google', 'after@upgrade.test');
    sim.deliver('after@upgrade.test', {
      from: { address: 'old.lead@legacy.test' },
      subject: 'Still interested',
      text: 'Hi',
    });
    const out = await connectMailbox(browser, workspaceId, sim, 'google', { account: 'after@upgrade.test' });
    expect(out.result).toBe('connected');
    await syncUntilIdle(syncDeps(h.db, h.boss, env), workspaceId, out.mailboxId ?? '');
    const lead = await admin<{ id: string }>(`select id from coldoutbox.leads where email = 'old.lead@legacy.test'`);
    const res = await browser.request(
      'GET',
      `/api/v1/workspaces/${workspaceId}/leads/${lead[0]?.id ?? ''}/conversations`,
    );
    expect(res.statusCode, res.body).toBe(200);
    const body = leadConversations.parse(res.json());
    expect(body.conversations.map((c) => c.subject)).toEqual(['Still interested']);
    const history = await browser.request('GET', `/api/v1/workspaces/${workspaceId}/activity`);
    expect(history.body).toContain('mailbox.connected');
    expect(history.body).toContain('workspace.created');
  });
});
