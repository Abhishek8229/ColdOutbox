/**
 * Upgrade from the last published schema (0034, S10) through 0035–0039 (website attribution, writing
 * methods and External AI batches, campaign deletion) on a populated database, then on to the latest
 * migration. Existing workspaces, mailboxes, leads, campaigns and draft edits are kept exactly; every new
 * table starts empty with forced row security; new columns start on safe defaults; the widened and new
 * checks accept what they should and refuse the rest; foreign keys keep rows inside their workspace; and
 * one workspace can neither read nor write another's new rows.
 */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { adminQuery } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { MIGRATIONS_FOLDER, readMigrationJournal, runMigrations } from '../support/workspace.ts';

const cluster = inject('testCluster');
const PUBLISHED = '0034_s10_postmaster_row_security';
const MIDDLE = '0039_campaign_deletion';
let database: TestDatabase;

const admin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);

function folderUpTo(tag: string) {
  const folder = mkdtempSync(join(tmpdir(), 'coldoutbox-revamp-'));
  cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
  const journalPath = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
  const keep = journal.entries.findIndex((e) => e.tag === tag);
  if (keep === -1) throw new Error(`no migration ${tag}`);
  journal.entries = journal.entries.slice(0, keep + 1);
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return {
    folder,
    count: keep + 1,
    cleanup: () => {
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

async function migrateTo(tag: string) {
  const subset = folderUpTo(tag);
  try {
    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
      folder: subset.folder,
    });
    expect(report.appliedAfter).toBe(subset.count);
  } finally {
    subset.cleanup();
  }
}

async function asRuntime<T extends pg.QueryResultRow>(workspaceId: string, text: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('coldoutbox.workspace_id', $1, true)`, [workspaceId]);
    const res = await client.query<T>(text, values);
    await client.query('commit');
    return res.rows;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

/** Every row of a table as JSON, in a stable order. */
const rowsOf = (table: string) =>
  admin<{ row: Record<string, unknown> }>(
    `select to_jsonb(t) as row from coldoutbox.${table} t order by t.id::text`,
  ).then((rows) => rows.map((r) => r.row));

/** The rows as they were: each one must still have every original column with the same value. */
const kept = (rows: Record<string, unknown>[] | undefined): unknown[] =>
  (rows ?? []).map((row) => expect.objectContaining(row) as unknown);

const KEPT = ['users', 'workspaces', 'mailboxes', 'leads', 'campaigns', 'campaign_draft_edits'] as const;
const NEW_TABLES = [
  'analytics_connections',
  'analytics_daily',
  'analytics_events',
  'mailbox_attribution_codes',
  'website_attribution',
  'email_structures',
  'campaign_external_batches',
] as const;

beforeAll(async () => {
  database = await createTestDatabase(cluster, { migrated: false });
});
afterAll(async () => {
  await database.drop();
});

describe('upgrade from the published schema (0034) through 0039 and on to the latest', () => {
  it('keeps existing data, starts new tables empty and secured, and keeps workspaces apart', async () => {
    await migrateTo(PUBLISHED);

    // A populated 0034 database: two workspaces, with a mailbox, a lead, campaigns and a pasted draft edit.
    const userId = randomUUID();
    const a = randomUUID();
    const b = randomUUID();
    await admin(
      `insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at)
       values ($1, 'https://accounts.google.com', $2, 'upgrade.revamp@example.com', 'Upgrade Owner', now())`,
      [userId, `8${String(Date.now())}`],
    );
    for (const [id, name] of [
      [a, 'Revamp workspace A'],
      [b, 'Revamp workspace B'],
    ] as const)
      await admin(`insert into coldoutbox.workspaces (id, name, created_by) values ($1, $2, $3)`, [id, name, userId]);
    const [mailbox] = await admin<{ id: string }>(
      `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated, display_name)
       values ($1, 'google', 'sam@send.test', 'sam@send.test', 'send.test', $2, true, 'Sam') returning id`,
      [a, userId],
    );
    const [lead] = await admin<{ id: string }>(
      `insert into coldoutbox.leads (workspace_id, email, email_key, email_hash, email_domain, created_via)
       values ($1, 'ana@old.test', 'ana@old.test', $2, 'old.test', 'import') returning id`,
      [a, 'c'.repeat(64)],
    );
    const campaign = async (ws: string, name: string) =>
      (
        await admin<{ id: string }>(
          `insert into coldoutbox.campaigns (workspace_id, name, settings, created_by)
           values ($1, $2, '{"purpose":"kept"}'::jsonb, $3) returning id`,
          [ws, name, userId],
        )
      )[0]?.id ?? '';
    const campaignA = await campaign(a, 'Kept A');
    const campaignB = await campaign(b, 'Kept B');
    await admin(
      `insert into coldoutbox.campaign_draft_edits (workspace_id, campaign_id, lead_id, step, subject, body, seq, origin, created_by)
       values ($1, $2, $3, 'initial', 'Kept subject', 'Kept body', 1, 'pasted', $4)`,
      [a, campaignA, lead?.id, userId],
    );
    const before = Object.fromEntries(await Promise.all(KEPT.map(async (t) => [t, await rowsOf(t)] as const)));
    expect(before.campaigns).toHaveLength(2);

    await migrateTo(MIDDLE);

    // Existing rows: every original column keeps its value.
    for (const table of KEPT) expect(await rowsOf(table)).toEqual(kept(before[table]));
    // Safe defaults: no campaign is deleted, and every new table is empty with forced row security.
    expect(await admin(`select deleted_at, deleted_by from coldoutbox.campaigns`)).toEqual([
      { deleted_at: null, deleted_by: null },
      { deleted_at: null, deleted_by: null },
    ]);
    for (const table of NEW_TABLES)
      expect(await admin(`select count(*)::int as n from coldoutbox.${table}`), table).toEqual([{ n: 0 }]);
    const secured = await admin<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relname = any($1::text[]) and c.relrowsecurity and c.relforcerowsecurity
        order by c.relname`,
      [[...NEW_TABLES]],
    );
    expect(secured.map((r) => r.relname)).toEqual([...NEW_TABLES].sort());

    // New rows take their safe defaults: attribution off and plain text as written; empty structures.
    await admin(`insert into coldoutbox.website_attribution (workspace_id, site_host) values ($1, 'site.test')`, [a]);
    expect(await admin(`select enabled, plain_text from coldoutbox.website_attribution`)).toEqual([
      { enabled: false, plain_text: 'as_written' },
    ]);
    await admin(
      `insert into coldoutbox.mailbox_attribution_codes (workspace_id, mailbox_id, code, domain) values ($1, $2, 'd1m1', 'send.test')`,
      [a, mailbox?.id],
    );
    await expect(
      admin(
        `insert into coldoutbox.mailbox_attribution_codes (workspace_id, mailbox_id, code, domain) values ($1, $2, 'D1M1', 'send.test')`,
        [a, randomUUID()],
      ),
    ).rejects.toThrow(/mailbox_attribution_codes_code_check/);
    const [structure] = await admin<{ id: string; description: string; follow_ups: unknown; removed_at: null }>(
      `insert into coldoutbox.email_structures (workspace_id, name, category) values ($1, 'Kept structure', 'general')
       returning id, description, follow_ups, removed_at`,
      [a],
    );
    expect(structure).toMatchObject({ description: '', follow_ups: [], removed_at: null });

    // Widened draft origin: the new writing methods are accepted, anything else is still refused.
    const edit = (origin: string, seq: number) =>
      admin(
        `insert into coldoutbox.campaign_draft_edits (workspace_id, campaign_id, lead_id, step, subject, body, seq, origin)
         values ($1, $2, $3, 'initial', 'S', 'B', $4, $5)`,
        [a, campaignA, lead?.id, seq, origin],
      );
    await edit('template', 2);
    await edit('external_ai', 3);
    await expect(edit('invented', 4)).rejects.toThrow(/campaign_draft_edits_origin_check/);

    // Campaign deletion: only an archived campaign that is not running, and always with who deleted it.
    const del = (status: string, by: string | null) =>
      admin(
        `update coldoutbox.campaigns
            set status = $2, archived_at = case when $2 = 'archived' then now() end, deleted_at = now(), deleted_by = $3
          where id = $1`,
        [campaignA, status, by],
      );
    await expect(del('draft', userId)).rejects.toThrow(/campaigns_deleted_check/);
    await expect(del('archived', null)).rejects.toThrow(/campaigns_deleted_check/);
    await del('archived', userId);

    // Foreign keys keep rows inside their workspace.
    const batch = (ws: string, campaignId: string, code: string) =>
      admin(
        `insert into coldoutbox.campaign_external_batches (workspace_id, campaign_id, number, code, steps, lead_ids, settings_digest)
         values ($1, $2, 1, $3, array['initial'], array[$4::uuid], $5)`,
        [ws, campaignId, code, lead?.id, 'd'.repeat(64)],
      );
    await expect(batch(a, campaignB, 'AB2C')).rejects.toThrow(/campaign_external_batches_campaign_fk/);
    await batch(a, campaignA, 'AB2C');
    await expect(
      admin(`insert into coldoutbox.email_structures (workspace_id, name, category) values ($1, 'x', 'general')`, [
        randomUUID(),
      ]),
    ).rejects.toThrow(/email_structures_workspace_fk/);
    await expect(
      admin(
        `insert into coldoutbox.analytics_daily (workspace_id, ref, day, pageviews, visitors) values ($1, 'd1m1', current_date, 1, 1)`,
        [a],
      ),
    ).rejects.toThrow(/analytics_daily_connection_fk/);

    // Workspace isolation: B sees none of A's new rows and cannot write one for A.
    for (const table of [
      'website_attribution',
      'mailbox_attribution_codes',
      'email_structures',
      'campaign_external_batches',
    ])
      expect(await asRuntime(b, `select * from coldoutbox.${table}`), table).toEqual([]);
    expect(await asRuntime(a, `select name from coldoutbox.email_structures`)).toEqual([{ name: 'Kept structure' }]);
    await expect(
      asRuntime(
        b,
        `insert into coldoutbox.email_structures (workspace_id, name, category) values ($1, 'y', 'general')`,
        [a],
      ),
    ).rejects.toThrow();
    // Saved structures are removed by marking them, never deleted by the application role.
    await expect(
      asRuntime(a, `delete from coldoutbox.email_structures where id = $1`, [structure?.id]),
    ).rejects.toThrow(/permission denied/);

    // On to the latest migration: what 0035–0039 added stays, and the later columns start on safe defaults.
    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedAfter).toBe(readMigrationJournal().length);
    for (const table of ['users', 'workspaces', 'mailboxes', 'leads'] as const)
      expect(await rowsOf(table)).toEqual(kept(before[table]));
    expect(
      await admin(`select deleted_at, archived_before_delete from coldoutbox.leads where id = $1`, [lead?.id]),
    ).toEqual([{ deleted_at: null, archived_before_delete: false }]);
    expect(await admin(`select code, snapshot from coldoutbox.campaign_external_batches`)).toEqual([
      { code: 'AB2C', snapshot: null },
    ]);
    expect(
      await admin<{ origin: string }>(`select origin from coldoutbox.campaign_draft_edits order by seq`).then((r) =>
        r.map((x) => x.origin),
      ),
    ).toEqual(['pasted', 'template', 'external_ai']);
    // 0054: existing drafts have no recorded recipient details, and only an object may be recorded.
    expect(await admin(`select distinct recipient_basis from coldoutbox.campaign_draft_edits`)).toEqual([
      { recipient_basis: null },
    ]);
    await expect(
      admin(
        `insert into coldoutbox.campaign_draft_edits (workspace_id, campaign_id, lead_id, step, subject, body, seq, recipient_basis)
         values ($1, $2, $3, 'initial', 'S', 'B', 9, '[1]'::jsonb)`,
        [a, campaignA, lead?.id],
      ),
    ).rejects.toThrow(/campaign_draft_edits_basis_check/);
    expect(await admin(`select count(*)::int as n from coldoutbox.campaigns where deleted_at is not null`)).toEqual([
      { n: 1 },
    ]);
    expect(await admin(`select code, domain from coldoutbox.mailbox_attribution_codes`)).toEqual([
      { code: 'd1m1', domain: 'send.test' },
    ]);
    // 0046: an existing code keeps its value and its mailbox's website link starts off, with no link.
    expect(await admin(`select code, url, enabled from coldoutbox.mailbox_attribution_codes`)).toEqual([
      { code: 'd1m1', url: null, enabled: false },
    ]);
    await expect(admin(`update coldoutbox.mailbox_attribution_codes set enabled = true`)).rejects.toThrow(
      /mailbox_attribution_codes_enabled_check/,
    );
    await expect(
      admin(`update coldoutbox.mailbox_attribution_codes set url = 'https://site.test/?ref=other'`),
    ).rejects.toThrow(/mailbox_attribution_codes_url_check/);
    await admin(`update coldoutbox.mailbox_attribution_codes set url = 'https://site.test/?ref=d1m1', enabled = true`);
    expect(await asRuntime(b, `select * from coldoutbox.mailbox_attribution_codes`)).toEqual([]);
  });
});
