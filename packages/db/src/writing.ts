import { sql } from 'drizzle-orm';
import type { EmailStructure, RecipientBasis, SequenceStep, StructureCategory } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import type { DraftOrigin } from './campaigns.ts';

/**
 * Final revamp, round 2: saved email structures, External AI batches and
 * many-at-once draft versions. Callers run inside withDbContext() with the
 * workspace set; every query also names the workspace.
 */

const uuidArray = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;

export interface StructureRow extends EmailStructure {
  id: string;
  updatedAt: string;
  updatedByName: string | null;
}

type StructureDbRow = {
  id: string;
  name: string;
  category: StructureCategory;
  description: string;
  subject: string;
  body: string;
  signature: string;
  follow_ups: { subject: string; body: string }[];
  updated_at: string;
  updated_by_name: string | null;
};

const toStructure = (r: StructureDbRow): StructureRow => ({
  id: r.id,
  name: r.name,
  category: r.category,
  description: r.description,
  subject: r.subject,
  body: r.body,
  signature: r.signature,
  followUps: Array.isArray(r.follow_ups) ? r.follow_ups : [],
  updatedAt: r.updated_at,
  updatedByName: r.updated_by_name,
});

const STRUCTURE_COLUMNS = sql`s.id, s.name, s.category, s.description, s.subject, s.body, s.signature, s.follow_ups,
  s.updated_at::text as updated_at, u.display_name as updated_by_name`;

export async function listStructures(tx: Transaction, workspaceId: string): Promise<StructureRow[]> {
  const rows = await tx.execute<StructureDbRow>(sql`
    select ${STRUCTURE_COLUMNS}
      from coldoutbox.email_structures s left join coldoutbox.users u on u.id = s.updated_by
     where s.workspace_id = ${workspaceId} and s.removed_at is null
     order by s.updated_at desc, s.id limit 200`);
  return rows.rows.map(toStructure);
}

export async function getStructure(tx: Transaction, workspaceId: string, id: string): Promise<StructureRow | null> {
  const rows = await tx.execute<StructureDbRow>(sql`
    select ${STRUCTURE_COLUMNS}
      from coldoutbox.email_structures s left join coldoutbox.users u on u.id = s.updated_by
     where s.workspace_id = ${workspaceId} and s.id = ${id} and s.removed_at is null`);
  const r = rows.rows[0];
  return r ? toStructure(r) : null;
}

export async function countStructures(tx: Transaction, workspaceId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.email_structures where workspace_id = ${workspaceId} and removed_at is null`);
  return rows.rows[0]?.n ?? 0;
}

export async function insertStructure(
  tx: Transaction,
  workspaceId: string,
  s: EmailStructure,
  userId: string,
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.email_structures
      (workspace_id, name, category, description, subject, body, signature, follow_ups, created_by, updated_by)
    values (${workspaceId}, ${s.name}, ${s.category}, ${s.description}, ${s.subject}, ${s.body}, ${s.signature},
            ${JSON.stringify(s.followUps)}::jsonb, ${userId}, ${userId})
    returning id`);
  const id = rows.rows[0]?.id;
  if (!id) throw new Error('structure was not written');
  return id;
}

export async function updateStructure(
  tx: Transaction,
  workspaceId: string,
  id: string,
  s: EmailStructure,
  userId: string,
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update coldoutbox.email_structures
       set name = ${s.name}, category = ${s.category}, description = ${s.description}, subject = ${s.subject},
           body = ${s.body}, signature = ${s.signature}, follow_ups = ${JSON.stringify(s.followUps)}::jsonb,
           updated_by = ${userId}, updated_at = now()
     where workspace_id = ${workspaceId} and id = ${id} and removed_at is null
     returning id`);
  return rows.rows.length > 0;
}

export async function removeStructure(tx: Transaction, workspaceId: string, id: string, userId: string) {
  const rows = await tx.execute<{ id: string }>(sql`
    update coldoutbox.email_structures set removed_at = now(), removed_by = ${userId}
     where workspace_id = ${workspaceId} and id = ${id} and removed_at is null
     returning id`);
  return rows.rows.length > 0;
}

// ---------------------------------------------------------------------------
// Many draft versions at once (applying a structure, importing an answer)
// ---------------------------------------------------------------------------

export interface NewEdit {
  leadId: string;
  step: SequenceStep;
  subject: string;
  body: string;
  /** External AI imports only: what the answer was written from (recipient-basis.ts). */
  recipientBasis?: RecipientBasis | null;
}

/** Insert new current versions in one statement. All share one change counter value. */
export async function insertEdits(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    seq: number;
    userId: string;
    origin: DraftOrigin;
    edits: NewEdit[];
  },
): Promise<number> {
  if (input.edits.length === 0) return 0;
  const leads = input.edits.map((e) => e.leadId);
  const steps = input.edits.map((e) => e.step);
  const subjects = input.edits.map((e) => e.subject.slice(0, 200));
  const bodies = input.edits.map((e) => e.body.slice(0, 12_000));
  const bases = input.edits.map((e) => (e.recipientBasis ? JSON.stringify(e.recipientBasis) : null));
  const rows = await tx.execute<{ n: number }>(sql`
    with inserted as (
      insert into coldoutbox.campaign_draft_edits
        (workspace_id, campaign_id, lead_id, step, subject, body, reverted, seq, created_by, origin, recipient_basis)
      select ${input.workspaceId}, ${input.campaignId}, x.lead_id, x.step, x.subject, x.body, false, ${input.seq},
             ${input.userId}, ${input.origin}, x.basis::jsonb
        from unnest(${uuidArray(leads)}, ${sql.param(steps)}::text[], ${sql.param(subjects)}::text[],
                    ${sql.param(bodies)}::text[], ${sql.param(bases)}::text[]) as x(lead_id, step, subject, body, basis)
      returning 1)
    select count(*)::int as n from inserted`);
  return rows.rows[0]?.n ?? 0;
}

// ---------------------------------------------------------------------------
// External AI batches
// ---------------------------------------------------------------------------

export interface ExternalBatchRow {
  id: string;
  number: number;
  code: string;
  steps: SequenceStep[];
  leadIds: string[];
  settingsDigest: string;
  /** Frozen shared data (see schema.ts); null for batches prepared before snapshots. */
  snapshot: Record<string, unknown> | null;
  lastImport: Record<string, unknown> | null;
  importedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  createdByName: string | null;
}

type BatchDbRow = {
  id: string;
  number: number;
  code: string;
  steps: SequenceStep[];
  lead_ids: string[];
  settings_digest: string;
  snapshot: Record<string, unknown> | null;
  last_import: Record<string, unknown> | null;
  imported_at: string | null;
  closed_at: string | null;
  created_at: string;
  created_by_name: string | null;
};

const toBatch = (r: BatchDbRow): ExternalBatchRow => ({
  id: r.id,
  number: r.number,
  code: r.code,
  steps: r.steps,
  leadIds: r.lead_ids,
  settingsDigest: r.settings_digest,
  snapshot: r.snapshot,
  lastImport: r.last_import,
  importedAt: r.imported_at,
  closedAt: r.closed_at,
  createdAt: r.created_at,
  createdByName: r.created_by_name,
});

const BATCH_COLUMNS = sql`b.id, b.number, b.code, b.steps, b.lead_ids::text[] as lead_ids, b.settings_digest, b.snapshot, b.last_import,
  b.imported_at::text as imported_at, b.closed_at::text as closed_at, b.created_at::text as created_at,
  u.display_name as created_by_name`;

export async function listExternalBatches(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<ExternalBatchRow[]> {
  const rows = await tx.execute<BatchDbRow>(sql`
    select ${BATCH_COLUMNS}
      from coldoutbox.campaign_external_batches b left join coldoutbox.users u on u.id = b.created_by
     where b.workspace_id = ${workspaceId} and b.campaign_id = ${campaignId}
     order by b.number`);
  return rows.rows.map(toBatch);
}

export async function getExternalBatch(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  batchId: string,
): Promise<ExternalBatchRow | null> {
  const rows = await tx.execute<BatchDbRow>(sql`
    select ${BATCH_COLUMNS}
      from coldoutbox.campaign_external_batches b left join coldoutbox.users u on u.id = b.created_by
     where b.workspace_id = ${workspaceId} and b.campaign_id = ${campaignId} and b.id = ${batchId}`);
  const r = rows.rows[0];
  return r ? toBatch(r) : null;
}

export async function insertExternalBatch(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    code: string;
    steps: SequenceStep[];
    leadIds: string[];
    settingsDigest: string;
    snapshot: Record<string, unknown> | null;
    userId: string;
  },
): Promise<string | null> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.campaign_external_batches
      (workspace_id, campaign_id, number, code, steps, lead_ids, settings_digest, snapshot, created_by)
    select ${input.workspaceId}, ${input.campaignId},
           coalesce((select max(number) from coldoutbox.campaign_external_batches
                      where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId}), 0) + 1,
           ${input.code}, ${sql.param(input.steps)}::text[], ${uuidArray(input.leadIds)}, ${input.settingsDigest},
           ${input.snapshot ? JSON.stringify(input.snapshot) : null}::jsonb, ${input.userId}
    on conflict do nothing
    returning id`);
  return rows.rows[0]?.id ?? null;
}

export async function recordBatchImport(
  tx: Transaction,
  workspaceId: string,
  batchId: string,
  summary: Record<string, unknown>,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.campaign_external_batches set last_import = ${JSON.stringify(summary)}::jsonb, imported_at = now()
     where workspace_id = ${workspaceId} and id = ${batchId}`);
}

export async function closeExternalBatch(tx: Transaction, workspaceId: string, batchId: string): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.campaign_external_batches set closed_at = now()
     where workspace_id = ${workspaceId} and id = ${batchId} and closed_at is null`);
}

// ---------------------------------------------------------------------------
// Built-in AI progress
// ---------------------------------------------------------------------------

/** Status counts of the given AI draft requests in one campaign. Unknown or foreign IDs count as nothing. */
export async function draftTaskCounts(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  taskIds: string[],
): Promise<Record<string, number>> {
  if (taskIds.length === 0) return {};
  const rows = await tx.execute<{ status: string; n: number }>(sql`
    select status, count(*)::int as n from coldoutbox.ai_tasks
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and kind = 'draft'
       and id = any(${uuidArray(taskIds)})
     group by status`);
  return Object.fromEntries(rows.rows.map((r) => [r.status, r.n]));
}

/** The latest AI request per person and step in one campaign, for "failed" and "being written". */
export async function latestCampaignDraftTasks(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<Map<string, string>> {
  const rows = await tx.execute<{ lead_id: string; step: string; status: string }>(sql`
    select distinct on (lead_id, step) lead_id, step, status from coldoutbox.ai_tasks
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and kind = 'draft'
     order by lead_id, step, created_at desc`);
  return new Map(rows.rows.map((r) => [`${r.lead_id}|${r.step}`, r.status]));
}
