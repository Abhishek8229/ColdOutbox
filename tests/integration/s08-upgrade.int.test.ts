/**
 * Upgrade from a populated S07 database to S08: an existing AI task keeps its
 * payer and uses no units, the new workspace tables arrive with forced row
 * security, the operator's budget tables are closed to the runtime role, the
 * credit ledger and payment notices are append-only, a paid order never
 * becomes unpaid, a trial grant can only lose its network digest, and the
 * runtime role cannot delete history.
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
const LAST_S07 = '0027_s07_ai_results_row_security';

let database: TestDatabase;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-s07-'));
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

describe('upgrade from the S07 release', () => {
  it('keeps S07 data, secures the S08 tables and keeps their history fixed', async () => {
    const s07 = folderUpTo(LAST_S07);
    try {
      await runMigrations({
        migrationUrl: database.migrationUrl,
        runtimeRole: cluster.runtime.name,
        logger: silentLogger,
        folder: s07.folder,
      });
    } finally {
      s07.cleanup();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.s07@example.com', 'Upgrade Owner', now())`,
      [userId, `8${String(Date.now())}`],
    );
    await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, 'S07 workspace', $2)`, [
      workspaceId,
      userId,
    ]);
    const [campaign] = await admin<{ id: string }>(
      `insert into coldoutbox.campaigns (workspace_id, name, settings, created_by)
       values ($1, 'Before S08', '{"purpose":"kept"}'::jsonb, $2) returning id`,
      [workspaceId, userId],
    );
    const [task] = await admin<{ id: string }>(
      `insert into coldoutbox.ai_tasks (workspace_id, kind, payer, provider, operation_key, campaign_id, lead_id, step, requested_by)
       values ($1, 'draft', 'personal_key', 'wiro', 'op_upgrade_s07_1', $2, $3, 'initial', $4) returning id`,
      [workspaceId, campaign?.id, randomUUID(), userId],
    );

    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);

    const [kept] = await admin<{ payer: string; units: number; regenerate: boolean }>(
      `select payer, units, regenerate from coldoutbox.ai_tasks where id = $1`,
      [task?.id],
    );
    expect(kept).toEqual({ payer: 'personal_key', units: 0, regenerate: false });
    // A hosted payer must reserve exactly one unit; other payers none.
    await expect(
      admin(
        `insert into coldoutbox.ai_tasks (workspace_id, kind, payer, provider, operation_key, campaign_id, lead_id, step, requested_by)
         values ($1, 'draft', 'hosted_trial', 'simulated', 'op_upgrade_s08_1', $2, $3, 'initial', $4)`,
        [workspaceId, campaign?.id, randomUUID(), userId],
      ),
    ).rejects.toThrow(/ai_tasks_units_check/);

    const tables = [
      'credit_balances',
      'credit_entries',
      'payment_orders',
      'payment_events',
      'payment_refunds',
      'payment_disputes',
    ];
    const secured = await admin<{ relname: string; forced: boolean }>(
      `select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = any($1)`,
      [tables],
    );
    expect(secured.length).toBe(tables.length);
    expect(secured.every((r) => r.forced)).toBe(true);
    const crossing = await admin<{ relname: string; forced: boolean; policies: string[] }>(
      `select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced,
              array(select p.policyname::text from pg_policies p
                     where p.schemaname = 'coldoutbox' and p.tablename = c.relname order by 1) as policies
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = any($1) order by 1`,
      [['trial_grants', 'ai_budget_totals', 'ai_budget_days', 'ai_budget_reservations']],
    );
    // Forced like every customer table; the budget tables admit only their owner role (the owner-owned
    // functions), and a trial grant is visible to the runtime role only for the person's own row.
    expect(crossing).toEqual([
      { relname: 'ai_budget_days', forced: true, policies: ['ai_budget_days_owner_functions'] },
      { relname: 'ai_budget_reservations', forced: true, policies: ['ai_budget_reservations_owner_functions'] },
      { relname: 'ai_budget_totals', forced: true, policies: ['ai_budget_totals_owner_functions'] },
      {
        relname: 'trial_grants',
        forced: true,
        policies: ['trial_grants_insert', 'trial_grants_owner_functions', 'trial_grants_select'],
      },
    ]);

    // The ledger is append-only.
    await admin(
      `insert into coldoutbox.credit_entries (workspace_id, pool, kind, units, entry_key, available_after, reserved_after, frozen_after)
       values ($1, 'trial', 'grant', 10, 'trial:upgrade', 10, 0, 0)`,
      [workspaceId],
    );
    await expect(admin(`update coldoutbox.credit_entries set units = 11`)).rejects.toThrow(/append-only/);
    await expect(admin(`delete from coldoutbox.credit_entries`)).rejects.toThrow(/append-only/);

    // A paid order keeps what was sold and never becomes unpaid.
    const [order] = await admin<{ id: string }>(
      `insert into coldoutbox.payment_orders (workspace_id, operation_key, pack_id, units, amount_minor, currency, provider,
         environment, created_by, status, receipt_number)
       values ($1, 'op_upgrade_order1', 'small', 5, 10000, 'INR', 'simulated', 'test', $2, 'paid', 'CO-20261219-UPGRADE1')
       returning id`,
      [workspaceId, userId],
    );
    await expect(
      admin(`update coldoutbox.payment_orders set status = 'pending' where id = $1`, [order?.id]),
    ).rejects.toThrow(/never becomes unpaid/);
    await expect(
      admin(`update coldoutbox.payment_orders set amount_minor = 1 where id = $1`, [order?.id]),
    ).rejects.toThrow(/keeps what was sold/);

    // A trial grant can only lose its network digest.
    const [grant] = await admin<{ id: string }>(
      `insert into coldoutbox.trial_grants (identity_key, network_key, network_expires_at, user_id, workspace_id, units, committed_micros)
       values ($1, $2, now() - interval '1 day', $3, $4, 10, 200000) returning id`,
      ['a'.repeat(64), 'b'.repeat(64), userId, workspaceId],
    );
    await expect(admin(`update coldoutbox.trial_grants set units = 20 where id = $1`, [grant?.id])).rejects.toThrow(
      /only lose its network digest/,
    );
    await expect(admin(`delete from coldoutbox.trial_grants where id = $1`, [grant?.id])).rejects.toThrow(/kept/);
    const [pruned] = await admin<{ n: number }>(`select coldoutbox.trial_prune_networks() as n`);
    expect(pruned?.n).toBe(1);

    const privileges = await admin<Record<string, boolean>>(
      `select has_table_privilege($1, 'coldoutbox.credit_entries', 'update') as entries,
              has_table_privilege($1, 'coldoutbox.payment_events', 'delete') as events,
              has_table_privilege($1, 'coldoutbox.payment_orders', 'delete') as orders,
              has_table_privilege($1, 'coldoutbox.trial_grants', 'update') as grants,
              has_table_privilege($1, 'coldoutbox.ai_budget_totals', 'select') as budget,
              has_function_privilege($1, 'coldoutbox.ai_budget_reserve(uuid, uuid, uuid, text, bigint, bigint, bigint, integer)', 'execute') as reserve,
              has_function_privilege($1, 'coldoutbox.ai_budget_resume()', 'execute') as resume`,
      [cluster.runtime.name],
    );
    expect(privileges[0]).toEqual({
      entries: false,
      events: false,
      orders: false,
      grants: false,
      budget: false,
      reserve: true,
      resume: false,
    });
  });
});
