import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  ADDITIONAL_NOTES_CELL_MAX,
  LEAD_TEXT_FIELDS,
  NO_PRIOR_OUTREACH,
  PRESERVED_NOTE_KEY_PATTERN,
  additionalNotesCells,
  counted,
  nameKey,
  preservedNotes,
  type LeadTextField,
  type Priority,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { leadWhere, type LeadFilter } from './lead-queries.ts';
import { COLUMN, addManualSuppressions, emailHash, leadColumns, recordFromRow, upsertNames } from './leads.ts';
import { leads } from './schema.ts';

/**
 * The tracker's own records: stages, lists, tags, sources and saved views;
 * editing one lead; adding one by hand; bulk changes and exports. Callers run
 * these in withDbContext() with the workspace set, after checking permission.
 */

const uuidArray = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;

export class Conflict extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Named things
// ---------------------------------------------------------------------------

export interface StageRow {
  id: string;
  name: string;
  kind: string;
  position: number;
  count: number;
}

export async function listStages(tx: Transaction, workspaceId: string): Promise<StageRow[]> {
  const rows = await tx.execute<StageRow & Record<string, unknown>>(sql`
    select s.id, s.name, s.kind, s.position,
           (select count(*)::int from coldoutbox.leads l
             where l.workspace_id = s.workspace_id and l.stage_id = s.id and l.archived_at is null) as count
      from coldoutbox.lead_stages s where s.workspace_id = ${workspaceId}
     order by s.position, s.name_key`);
  return rows.rows;
}

async function assertNameFree(tx: Transaction, table: string, workspaceId: string, name: string, exceptId?: string) {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from ${sql.raw(`coldoutbox.${table}`)}
     where workspace_id = ${workspaceId} and name_key = ${nameKey(name)}
       and (${exceptId ?? null}::uuid is null or id <> ${exceptId ?? null}::uuid)`);
  if (rows.rows.length > 0) throw new Conflict('name_taken', `“${name}” is already used. Choose another name.`);
}

export async function createStage(
  tx: Transaction,
  input: { workspaceId: string; name: string; kind: string },
): Promise<string> {
  await assertNameFree(tx, 'lead_stages', input.workspaceId, input.name);
  const id = randomUUID();
  await tx.execute(sql`
    insert into coldoutbox.lead_stages (id, workspace_id, name, name_key, kind, position)
    values (${id}, ${input.workspaceId}, ${input.name}, ${nameKey(input.name)}, ${input.kind},
            coalesce((select max(position) + 1 from coldoutbox.lead_stages where workspace_id = ${input.workspaceId}), 1))`);
  return id;
}

/** Rename a stage, list, tag or source. Returns the old name, or null when it does not exist here. */
export async function renameNamed(
  tx: Transaction,
  table: 'lead_stages' | 'lead_lists' | 'tags' | 'sources',
  input: { workspaceId: string; id: string; name: string; kind?: string; description?: string | null },
): Promise<string | null> {
  const target = sql.raw(`coldoutbox.${table}`);
  const current = await tx.execute<{ name: string }>(
    sql`select name from ${target} where workspace_id = ${input.workspaceId} and id = ${input.id} for update`,
  );
  const old = current.rows[0]?.name;
  if (old === undefined) return null;
  await assertNameFree(tx, table, input.workspaceId, input.name, input.id);
  await tx.execute(sql`
    update ${target} set name = ${input.name}, name_key = ${nameKey(input.name)}
      ${input.kind && table === 'lead_stages' ? sql`, kind = ${input.kind}` : sql``}
      ${input.description !== undefined && table === 'lead_lists' ? sql`, description = ${input.description}` : sql``}
     where workspace_id = ${input.workspaceId} and id = ${input.id}`);
  return old;
}

/** Remove a stage; its leads move to another stage or to no stage. */
export async function deleteStage(
  tx: Transaction,
  input: { workspaceId: string; id: string; moveTo: string | null },
): Promise<{ name: string; moved: number; movedIds: string[] } | null> {
  // Like edits and bulk changes: wait a few seconds for a running import, then say so instead of hanging.
  await tx.execute(sql`set local lock_timeout = '5s'`);
  const current = await tx.execute<{ name: string }>(sql`
    select name from coldoutbox.lead_stages where workspace_id = ${input.workspaceId} and id = ${input.id} for update`);
  const name = current.rows[0]?.name;
  if (name === undefined) return null;
  if (input.moveTo === input.id) throw new Conflict('same_stage', 'Choose a different stage for its leads.');
  if (input.moveTo) {
    const target = await tx.execute(
      sql`select 1 from coldoutbox.lead_stages where workspace_id = ${input.workspaceId} and id = ${input.moveTo}`,
    );
    if (target.rows.length === 0) throw new Conflict('stage_not_found', 'The stage to move leads to no longer exists.');
  }
  const moved = await tx.execute<{ id: string }>(sql`
    update coldoutbox.leads set stage_id = ${input.moveTo}, updated_at = now(), version = version + 1
     where workspace_id = ${input.workspaceId} and stage_id = ${input.id} returning id`);
  await tx.execute(
    sql`delete from coldoutbox.lead_stages where workspace_id = ${input.workspaceId} and id = ${input.id}`,
  );
  return { name, moved: moved.rows.length, movedIds: moved.rows.map((r) => r.id) };
}

export async function reorderStages(tx: Transaction, workspaceId: string, ids: readonly string[]): Promise<boolean> {
  const existing = await listStages(tx, workspaceId);
  if (existing.length !== ids.length || !existing.every((s) => ids.includes(s.id))) return false;
  await tx.execute(sql`
    update coldoutbox.lead_stages s set position = v.position
      from (select id, ordinality::int as position from unnest(${uuidArray(ids)}) with ordinality as t(id, ordinality)) v
     where s.workspace_id = ${workspaceId} and s.id = v.id`);
  return true;
}

export interface ListRow {
  id: string;
  name: string;
  description: string | null;
  count: number;
}

export async function listLists(tx: Transaction, workspaceId: string): Promise<ListRow[]> {
  const rows = await tx.execute<ListRow & Record<string, unknown>>(sql`
    select g.id, g.name, g.description,
           (select count(*)::int from coldoutbox.list_members m
              join coldoutbox.leads l on l.workspace_id = m.workspace_id and l.id = m.lead_id and l.archived_at is null
             where m.workspace_id = g.workspace_id and m.list_id = g.id) as count
      from coldoutbox.lead_lists g where g.workspace_id = ${workspaceId}
     order by g.name_key`);
  return rows.rows;
}

export async function createList(
  tx: Transaction,
  input: { workspaceId: string; name: string; description: string | null; createdBy: string },
): Promise<string> {
  await assertNameFree(tx, 'lead_lists', input.workspaceId, input.name);
  const id = randomUUID();
  await tx.execute(sql`
    insert into coldoutbox.lead_lists (id, workspace_id, name, name_key, description, created_by)
    values (${id}, ${input.workspaceId}, ${input.name}, ${nameKey(input.name)}, ${input.description}, ${input.createdBy})`);
  return id;
}

export type MembershipResult = { kind: 'changed' | 'unchanged'; listName: string } | { kind: 'not_found' };

/**
 * Put one lead on a list, or take it off. Both the lead and the list must be
 * in this workspace (the composite keys refuse anything else as well).
 * Repeating the same change changes nothing.
 */
export async function setListMembership(
  tx: Transaction,
  input: { workspaceId: string; leadId: string; listId: string; member: boolean; actorUserId: string },
): Promise<MembershipResult> {
  const found = await tx.execute<{ name: string }>(sql`
    select g.name from coldoutbox.lead_lists g
     where g.workspace_id = ${input.workspaceId} and g.id = ${input.listId}
       and exists (select 1 from coldoutbox.leads l where l.workspace_id = g.workspace_id and l.id = ${input.leadId})`);
  const listName = found.rows[0]?.name;
  if (listName === undefined) return { kind: 'not_found' };
  const res = input.member
    ? await tx.execute(sql`
        insert into coldoutbox.list_members (workspace_id, list_id, lead_id, added_by)
        values (${input.workspaceId}, ${input.listId}, ${input.leadId}, ${input.actorUserId})
        on conflict do nothing`)
    : await tx.execute(sql`
        delete from coldoutbox.list_members
         where workspace_id = ${input.workspaceId} and list_id = ${input.listId} and lead_id = ${input.leadId}`);
  return { kind: (res.rowCount ?? 0) > 0 ? 'changed' : 'unchanged', listName };
}

/** Delete a list, a tag or a saved view. Leads stay; only the grouping goes. Returns the name and how many leads it held. */
export async function deleteNamed(
  tx: Transaction,
  table: 'lead_lists' | 'tags' | 'saved_views',
  input: { workspaceId: string; id: string },
): Promise<{ name: string; count: number } | null> {
  const target = sql.raw(`coldoutbox.${table}`);
  const current = await tx.execute<{ name: string }>(
    sql`select name from ${target} where workspace_id = ${input.workspaceId} and id = ${input.id} for update`,
  );
  const name = current.rows[0]?.name;
  if (name === undefined) return null;
  let count = 0;
  if (table !== 'saved_views') {
    const members = sql.raw(table === 'tags' ? 'coldoutbox.lead_tags' : 'coldoutbox.list_members');
    const column = sql.raw(table === 'tags' ? 'tag_id' : 'list_id');
    const res = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from ${members} where workspace_id = ${input.workspaceId} and ${column} = ${input.id}`,
    );
    count = res.rows[0]?.n ?? 0;
  }
  await tx.execute(sql`delete from ${target} where workspace_id = ${input.workspaceId} and id = ${input.id}`);
  return { name, count };
}

export interface ViewRow {
  id: string;
  name: string;
  query: Record<string, unknown>;
  createdAt: string;
}

export async function listViews(tx: Transaction, workspaceId: string): Promise<ViewRow[]> {
  const rows = await tx.execute<ViewRow & Record<string, unknown>>(sql`
    select id, name, query, created_at::text as "createdAt" from coldoutbox.saved_views
     where workspace_id = ${workspaceId} order by name_key`);
  return rows.rows;
}

/** Save a view under a name; the same name replaces that view's filter. */
export async function saveView(
  tx: Transaction,
  input: { workspaceId: string; name: string; query: Record<string, unknown>; createdBy: string },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.saved_views (workspace_id, name, name_key, query, created_by)
    values (${input.workspaceId}, ${input.name}, ${nameKey(input.name)}, ${JSON.stringify(input.query)}::jsonb, ${input.createdBy})
    on conflict (workspace_id, name_key) do update set name = excluded.name, query = excluded.query
    returning id`);
  return rows.rows[0]?.id ?? '';
}

// ---------------------------------------------------------------------------
// One lead
// ---------------------------------------------------------------------------

export interface LeadChanges {
  fields?: Partial<Record<LeadTextField, string | null>>;
  priority?: Priority;
  stageId?: string | null;
  customFields?: Record<string, string>;
  tags?: string[];
}

export type UpdateResult = { kind: 'updated'; changed: string[] } | { kind: 'stale' } | { kind: 'not_found' };

/**
 * Edit one lead from the version the person saw. Checks are recomputed from
 * the new values. The address is the lead's identity and is never edited.
 */
export async function updateLead(
  tx: Transaction,
  input: { workspaceId: string; leadId: string; version: number; changes: LeadChanges },
): Promise<UpdateResult> {
  // An import holds lead locks for a few seconds; wait briefly, then let the person retry.
  await tx.execute(sql`set local lock_timeout = '4s'`);
  const [row] = await tx
    .select()
    .from(leads)
    .where(and(eq(leads.workspaceId, input.workspaceId), eq(leads.id, input.leadId)))
    .for('update');
  if (!row) return { kind: 'not_found' };
  if (row.version !== input.version) return { kind: 'stale' };
  // A lead in the Recycle Bin is read-only until it is restored.
  if (row.deletedAt)
    throw new Conflict('lead_in_recycle_bin', 'This lead is in the Recycle Bin. Restore it to edit it.');
  const record = recordFromRow(row);
  const changed: string[] = [];
  const { changes } = input;
  for (const [field, value] of Object.entries(changes.fields ?? {}) as [LeadTextField, string | null][]) {
    if (!(LEAD_TEXT_FIELDS as readonly string[]).includes(field)) continue;
    if ((record.values[field] ?? null) !== value) {
      record.values[field] = value;
      changed.push(field);
    }
  }
  if (changes.priority !== undefined && changes.priority !== record.priority) {
    record.priority = changes.priority;
    changed.push('priority');
  }
  if (changes.customFields && JSON.stringify(changes.customFields) !== JSON.stringify(record.custom)) {
    record.custom = changes.customFields;
    changed.push('custom fields');
  }
  let stageChanged = false;
  if (changes.stageId !== undefined && changes.stageId !== row.stageId) {
    if (changes.stageId) {
      const stage = await tx.execute(
        sql`select 1 from coldoutbox.lead_stages where workspace_id = ${input.workspaceId} and id = ${changes.stageId}`,
      );
      if (stage.rows.length === 0) throw new Conflict('stage_not_found', 'That stage no longer exists.');
    }
    stageChanged = true;
    changed.push('stage');
  }
  if (changes.tags) {
    const current = await tx.execute<{ name_key: string }>(sql`
      select t.name_key from coldoutbox.lead_tags lt join coldoutbox.tags t on t.workspace_id = lt.workspace_id and t.id = lt.tag_id
       where lt.workspace_id = ${input.workspaceId} and lt.lead_id = ${input.leadId}`);
    const before = new Set(current.rows.map((r) => r.name_key));
    const after = new Set(changes.tags.map(nameKey));
    if (before.size !== after.size || [...after].some((k) => !before.has(k))) {
      await tx.execute(
        sql`delete from coldoutbox.lead_tags where workspace_id = ${input.workspaceId} and lead_id = ${input.leadId}`,
      );
      const ids = await upsertNames(tx, 'tags', input.workspaceId, changes.tags);
      for (const id of new Set(ids.values())) {
        await tx.execute(
          sql`insert into coldoutbox.lead_tags (workspace_id, lead_id, tag_id) values (${input.workspaceId}, ${input.leadId}, ${id})`,
        );
      }
      changed.push('tags');
    }
  }
  if (changed.length === 0) return { kind: 'updated', changed };
  const columns = leadColumns({
    record,
    localPart: row.email.slice(0, row.email.lastIndexOf('@')),
    emailDomain: row.emailDomain,
  });
  const assignments = Object.entries(columns).map(([column, value]) =>
    column === 'custom_fields'
      ? sql`${sql.raw(column)} = ${JSON.stringify(value)}::jsonb`
      : sql`${sql.raw(column)} = ${value}`,
  );
  if (stageChanged) assignments.push(sql`stage_id = ${changes.stageId ?? null}`);
  await tx.execute(sql`
    update coldoutbox.leads set ${sql.join(assignments, sql`, `)}, updated_at = now(), version = version + 1
     where workspace_id = ${input.workspaceId} and id = ${input.leadId}`);
  return { kind: 'updated', changed };
}

/** Add one lead by hand. Its source record says so. A repeat of an existing address is refused. */
export async function createManualLead(
  tx: Transaction,
  input: {
    workspaceId: string;
    email: { email: string; key: string; localPart: string; domain: string; input: string };
    fields: Partial<Record<LeadTextField, string>>;
    priority: Priority;
    tags: string[];
    createdBy: string;
    sourceName: string;
  },
): Promise<{ kind: 'created'; id: string } | { kind: 'exists'; id: string; deleted: boolean }> {
  // The same lock imports take, so a hand-added lead and an import cannot race on one address.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`coldoutbox:leads:${input.workspaceId}`}))`);
  const existing = await tx.execute<{ id: string; deleted: boolean }>(
    sql`select id, deleted_at is not null as deleted from coldoutbox.leads
         where workspace_id = ${input.workspaceId} and email_key = ${input.email.key}`,
  );
  if (existing.rows[0]) return { kind: 'exists', id: existing.rows[0].id, deleted: existing.rows[0].deleted };
  const id = randomUUID();
  const values = Object.fromEntries(LEAD_TEXT_FIELDS.map((f) => [f, input.fields[f] ?? null])) as Record<
    LeadTextField,
    string | null
  >;
  if (!values.fullName && (values.firstName || values.lastName)) {
    values.fullName = [values.firstName, values.lastName].filter(Boolean).join(' ');
  }
  const columns = leadColumns({
    record: { values, priority: input.priority, custom: {}, prior: NO_PRIOR_OUTREACH },
    localPart: input.email.localPart,
    emailDomain: input.email.domain,
  });
  const names = Object.keys(columns);
  await tx.execute(sql`
    insert into coldoutbox.leads (id, workspace_id, email, email_key, email_hash, email_domain, created_via, created_by,
                                  ${sql.raw(names.join(', '))})
    values (${id}, ${input.workspaceId}, ${input.email.email}, ${input.email.key}, ${emailHash(input.workspaceId, input.email.key)},
            ${input.email.domain}, 'manual', ${input.createdBy},
            ${sql.join(
              names.map((n) =>
                n === 'custom_fields' ? sql`${JSON.stringify(columns[n])}::jsonb` : sql`${columns[n]}`,
              ),
              sql`, `,
            )})`);
  const sources = await upsertNames(tx, 'sources', input.workspaceId, [input.sourceName]);
  await tx.execute(sql`
    insert into coldoutbox.lead_source_rows (workspace_id, lead_id, source_id, original_email, added_by)
    values (${input.workspaceId}, ${id}, ${sources.get(nameKey(input.sourceName)) ?? null}, ${input.email.input}, ${input.createdBy})`);
  if (input.tags.length > 0) {
    const tagIds = await upsertNames(tx, 'tags', input.workspaceId, input.tags);
    for (const tagId of new Set(tagIds.values())) {
      await tx.execute(
        sql`insert into coldoutbox.lead_tags (workspace_id, lead_id, tag_id) values (${input.workspaceId}, ${id}, ${tagId}) on conflict do nothing`,
      );
    }
  }
  return { kind: 'created', id };
}

// ---------------------------------------------------------------------------
// Bulk changes (1.33): preview the affected count, then apply only if the
// selection still matches that count.
// ---------------------------------------------------------------------------

export type Selection = { kind: 'ids'; ids: string[] } | { kind: 'filter'; filter: LeadFilter };

export type BulkAction =
  | { type: 'set_stage'; stageId: string | null }
  | { type: 'set_priority'; priority: Priority }
  | { type: 'add_tag'; tag: string }
  | { type: 'remove_tag'; tagId: string }
  | { type: 'add_to_list'; listId: string }
  | { type: 'remove_from_list'; listId: string }
  | { type: 'archive' }
  | { type: 'restore' }
  /** Move to the Recycle Bin. Separate from Archive; see schema.ts (leads.deleted_at). */
  | { type: 'delete' }
  /** Bring back from the Recycle Bin, exactly as it was before (archived again if it was archived then). */
  | { type: 'restore_deleted' }
  | { type: 'do_not_contact' };

export const MAX_BULK = 25_000;

/** The selected leads that exist in this workspace, as a SQL set of IDs. */
/** Whether lead `l` is in the selection. A direct test, so a long list of IDs is not joined row by row. */
function selectedSql(workspaceId: string, selection: Selection) {
  return selection.kind === 'ids'
    ? sql`l.id = any(${uuidArray(selection.ids)})`
    : sql`(${leadWhere(workspaceId, selection.filter)})`;
}

function selectionSql(workspaceId: string, selection: Selection) {
  return sql`select l.id from coldoutbox.leads l where l.workspace_id = ${workspaceId} and ${selectedSql(workspaceId, selection)}`;
}

/** How many leads a change would actually change; the rest already match. */
function changesSql(workspaceId: string, action: BulkAction) {
  switch (action.type) {
    case 'set_stage':
      return sql`l.stage_id is distinct from ${action.stageId}::uuid`;
    case 'set_priority':
      return sql`l.priority <> ${action.priority}`;
    case 'add_tag':
      return sql`not exists (select 1 from coldoutbox.lead_tags t join coldoutbox.tags g on g.workspace_id = t.workspace_id and g.id = t.tag_id
        where t.workspace_id = l.workspace_id and t.lead_id = l.id and g.name_key = ${nameKey(action.tag)})`;
    case 'remove_tag':
      return sql`exists (select 1 from coldoutbox.lead_tags t where t.workspace_id = l.workspace_id and t.lead_id = l.id and t.tag_id = ${action.tagId})`;
    case 'add_to_list':
      return sql`not exists (select 1 from coldoutbox.list_members m where m.workspace_id = l.workspace_id and m.lead_id = l.id and m.list_id = ${action.listId})`;
    case 'remove_from_list':
      return sql`exists (select 1 from coldoutbox.list_members m where m.workspace_id = l.workspace_id and m.lead_id = l.id and m.list_id = ${action.listId})`;
    case 'archive':
      return sql`l.archived_at is null`;
    case 'restore':
      // The Recycle Bin has its own restore; restoring from the archive never touches a deleted lead.
      return sql`l.archived_at is not null and l.deleted_at is null`;
    case 'delete':
      return sql`l.deleted_at is null`;
    case 'restore_deleted':
      return sql`l.deleted_at is not null`;
    case 'do_not_contact':
      return sql`not exists (select 1 from coldoutbox.suppressions s
        where s.workspace_id = l.workspace_id and s.email_hash = l.email_hash and s.withdrawn_at is null)`;
  }
}

/** Names of stages, lists or tags in this workspace, by ID. */
export async function namesById(
  tx: Transaction,
  workspaceId: string,
  table: 'lead_stages' | 'lead_lists' | 'tags',
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.execute<{ id: string; name: string }>(sql`
    select id, name from ${sql.raw(`coldoutbox.${table}`)}
     where workspace_id = ${workspaceId} and id = any(${uuidArray(ids)})`);
  return new Map(rows.rows.map((r) => [r.id, r.name]));
}

/** Link one workspace activity event to each lead it changed, so every lead's own history shows it. */
export async function linkLeadsToActivity(
  tx: Transaction,
  workspaceId: string,
  eventId: string,
  leadIds: readonly string[],
): Promise<void> {
  if (leadIds.length === 0) return;
  await tx.execute(sql`
    insert into coldoutbox.lead_activity (workspace_id, lead_id, event_id)
    select ${workspaceId}, id, ${eventId} from unnest(${uuidArray([...new Set(leadIds)])}) as id
    on conflict do nothing`);
}

export interface BulkPreview {
  matched: number;
  willChange: number;
  unchanged: number;
  /** A digest of exactly which leads matched, so a change cannot apply to a different set of the same size. */
  selectionKey: string;
}

const SELECTION_KEY = sql`encode(sha256(convert_to(coalesce(string_agg(l.id::text, ',' order by l.id), ''), 'UTF8')), 'hex')`;

export async function previewBulk(
  tx: Transaction,
  workspaceId: string,
  selection: Selection,
  action: BulkAction,
): Promise<BulkPreview> {
  await assertActionTargets(tx, workspaceId, action);
  const [row] = (
    await tx.execute<{ matched: number; change: number; key: string }>(sql`
      select count(*)::int as matched, count(*) filter (where ${changesSql(workspaceId, action)})::int as change,
             ${SELECTION_KEY} as key
        from coldoutbox.leads l where l.workspace_id = ${workspaceId} and ${selectedSql(workspaceId, selection)}`)
  ).rows;
  const matched = row?.matched ?? 0;
  const willChange = row?.change ?? 0;
  return { matched, willChange, unchanged: matched - willChange, selectionKey: row?.key ?? '' };
}

async function assertActionTargets(tx: Transaction, workspaceId: string, action: BulkAction): Promise<void> {
  const check = async (table: string, id: string, message: string) => {
    const res = await tx.execute(
      sql`select 1 from ${sql.raw(`coldoutbox.${table}`)} where workspace_id = ${workspaceId} and id = ${id}`,
    );
    if (res.rows.length === 0) throw new Conflict('target_not_found', message);
  };
  if (action.type === 'set_stage' && action.stageId)
    await check('lead_stages', action.stageId, 'That stage no longer exists.');
  if (action.type === 'remove_tag') await check('tags', action.tagId, 'That tag no longer exists.');
  if (action.type === 'add_to_list' || action.type === 'remove_from_list')
    await check('lead_lists', action.listId, 'That list no longer exists.');
}

/**
 * Apply a bulk change in one transaction. The selection is evaluated again
 * under lock; if it is no longer exactly the set of leads that was previewed
 * (same count and the same digest of IDs), nothing changes and the person
 * reviews again. A filter whose members changed but kept its size is caught.
 */
export async function applyBulk(
  tx: Transaction,
  input: {
    workspaceId: string;
    selection: Selection;
    action: BulkAction;
    expectedMatched: number;
    selectionKey: string;
    actorUserId: string;
  },
): Promise<BulkPreview & { changedIds: string[]; stopped?: StoppedSending }> {
  const { workspaceId, action } = input;
  await tx.execute(sql`set local lock_timeout = '5s'`);
  // Count before locking, so an oversized selection is refused without locking every row in it.
  if ((await countSelection(tx, workspaceId, input.selection)) > MAX_BULK)
    throw new Conflict('too_many', `Change at most ${MAX_BULK.toLocaleString('en')} leads at once.`);
  const ids = (
    await tx.execute<{ id: string }>(sql`${selectionSql(workspaceId, input.selection)} order by l.id for update`)
  ).rows.map((r) => r.id);
  const changed = () =>
    new Conflict(
      'selection_changed',
      ids.length === input.expectedMatched
        ? 'Different leads match the selection now. Review it again.'
        : `The selection now has ${counted(ids.length, 'lead')}, not ${input.expectedMatched.toLocaleString('en')}. Review it again.`,
    );
  if (ids.length !== input.expectedMatched || ids.length > MAX_BULK) throw changed();
  const preview = await previewBulk(tx, workspaceId, { kind: 'ids', ids }, action);
  if (preview.selectionKey !== input.selectionKey) throw changed();
  const set = uuidArray(ids);
  const touch = sql`updated_at = now(), version = version + 1`;
  // Each statement returns the leads it really changed; those, and only those, get the change in their history.
  let changedRows: { id: string }[] = [];
  let stopped: StoppedSending | null = null;
  const run = async (query: ReturnType<typeof sql>) => {
    changedRows = (await tx.execute<{ id: string }>(query)).rows;
  };
  switch (action.type) {
    case 'set_stage':
      await run(sql`update coldoutbox.leads set stage_id = ${action.stageId}::uuid, ${touch}
        where workspace_id = ${workspaceId} and id = any(${set}) and stage_id is distinct from ${action.stageId}::uuid
        returning id`);
      break;
    case 'set_priority':
      await run(sql`update coldoutbox.leads set priority = ${action.priority}, ${touch}
        where workspace_id = ${workspaceId} and id = any(${set}) and priority <> ${action.priority} returning id`);
      break;
    case 'add_tag': {
      const tagIds = await upsertNames(tx, 'tags', workspaceId, [action.tag]);
      const tagId = tagIds.get(nameKey(action.tag));
      // Tags are part of what the editor saves, so a tag change raises the version: an editor
      // open from before is refused as stale instead of silently undoing this change.
      await run(sql`with added as (
          insert into coldoutbox.lead_tags (workspace_id, lead_id, tag_id)
          select ${workspaceId}, id, ${tagId} from unnest(${set}) as id on conflict do nothing returning lead_id)
        update coldoutbox.leads set ${touch}
         where workspace_id = ${workspaceId} and id in (select lead_id from added) returning id`);
      break;
    }
    case 'remove_tag':
      await run(sql`with removed as (
          delete from coldoutbox.lead_tags
           where workspace_id = ${workspaceId} and tag_id = ${action.tagId} and lead_id = any(${set}) returning lead_id)
        update coldoutbox.leads set ${touch}
         where workspace_id = ${workspaceId} and id in (select lead_id from removed) returning id`);
      break;
    case 'add_to_list':
      await run(sql`insert into coldoutbox.list_members (workspace_id, list_id, lead_id, added_by)
        select ${workspaceId}, ${action.listId}, id, ${input.actorUserId} from unnest(${set}) as id
        on conflict do nothing returning lead_id as id`);
      break;
    case 'remove_from_list':
      await run(
        sql`delete from coldoutbox.list_members where workspace_id = ${workspaceId} and list_id = ${action.listId} and lead_id = any(${set}) returning lead_id as id`,
      );
      break;
    case 'archive':
      await run(sql`update coldoutbox.leads set archived_at = now(), archived_by = ${input.actorUserId}, ${touch}
        where workspace_id = ${workspaceId} and id = any(${set}) and archived_at is null returning id`);
      break;
    case 'restore':
      // Restoring never lifts a do-not-contact entry: that list is separate from leads.
      await run(sql`update coldoutbox.leads set archived_at = null, archived_by = null, ${touch}
        where workspace_id = ${workspaceId} and id = any(${set}) and archived_at is not null and deleted_at is null
        returning id`);
      break;
    case 'delete': {
      // A deleted lead is archived too, so every existing rule for archived leads (lists, counts,
      // campaigns, eligibility, the dispatcher) keeps it out. Its open campaign steps are cancelled
      // and its pending manual emails held in the same transaction; nothing already handed to the
      // provider can be called back. Suppressions, history, conversations and memberships stay.
      await run(sql`update coldoutbox.leads
           set archived_before_delete = archived_at is not null,
               archived_at = coalesce(archived_at, now()), archived_by = coalesce(archived_by, ${input.actorUserId}),
               deleted_at = now(), deleted_by = ${input.actorUserId}, ${touch}
         where workspace_id = ${workspaceId} and id = any(${set}) and deleted_at is null returning id`);
      const deleted = changedRows.map((r) => r.id);
      if (deleted.length > 0) stopped = await stopSendingTo(tx, workspaceId, deleted);
      break;
    }
    case 'restore_deleted':
      // Back exactly as it was: archived again if it was archived before it was deleted. Nothing that
      // was cancelled or held restarts; sending again always needs a person's own action.
      await run(sql`update coldoutbox.leads
           set deleted_at = null, deleted_by = null,
               archived_at = case when archived_before_delete then archived_at else null end,
               archived_by = case when archived_before_delete then archived_by else null end,
               archived_before_delete = false, ${touch}
         where workspace_id = ${workspaceId} and id = any(${set}) and deleted_at is not null returning id`);
      break;
    case 'do_not_contact': {
      const hashes = await tx.execute<{ email_hash: string }>(
        sql`select email_hash from coldoutbox.leads where workspace_id = ${workspaceId} and id = any(${set})`,
      );
      const added = await addManualSuppressions(tx, {
        workspaceId,
        emailHashes: hashes.rows.map((r) => r.email_hash),
        note: null,
        createdBy: input.actorUserId,
      });
      const fresh = new Set(added);
      changedRows = (
        await tx.execute<{ id: string; email_hash: string }>(
          sql`select id, email_hash from coldoutbox.leads where workspace_id = ${workspaceId} and id = any(${set})`,
        )
      ).rows.filter((r) => fresh.has(r.email_hash));
      break;
    }
  }
  const changedIds = [...new Set(changedRows.map((r) => r.id))];
  // The count reported is what really changed, which can only be the previewed count or fewer.
  return {
    ...preview,
    willChange: changedIds.length,
    unchanged: preview.matched - changedIds.length,
    changedIds,
    ...(stopped ? { stopped } : {}),
  };
}

// ---------------------------------------------------------------------------
// Deleting leads: what it affects, and stopping their unsent messages
// ---------------------------------------------------------------------------

export interface DeletionImpact {
  /** Draft or running campaigns the selected leads are in. */
  campaigns: number;
  runningCampaigns: number;
  /** Campaign messages not handed to the provider yet (waiting, scheduled or on hold): cancelled. */
  campaignMessages: number;
  /** Confirmed manual emails to these addresses that have not gone out yet: put on hold. */
  manualMessages: number;
  /** Being handed to the provider right now: these cannot be called back. */
  inFlight: number;
}

export interface StoppedSending {
  cancelled: number;
  held: number;
  inFlight: number;
}

const OPEN_STATUSES = sql`('waiting', 'scheduled', 'held')`;

/** What deleting these leads would change in sending, for the confirmation dialog. Read-only. */
export async function deletionImpact(
  tx: Transaction,
  workspaceId: string,
  selection: Selection,
): Promise<DeletionImpact> {
  const ids = sql`select l.id from coldoutbox.leads l where l.workspace_id = ${workspaceId} and l.deleted_at is null
    and ${selectedSql(workspaceId, selection)}`;
  const [row] = (
    await tx.execute<{
      campaigns: number;
      running: number;
      campaign_messages: number;
      manual: number;
      in_flight: number;
    }>(sql`
      with chosen as (${ids}),
           hashes as (select l.email_hash from coldoutbox.leads l where l.workspace_id = ${workspaceId} and l.id in (select id from chosen))
      select
        (select count(distinct e.campaign_id)::int from coldoutbox.campaign_enrollments e
           join coldoutbox.campaigns c on c.workspace_id = e.workspace_id and c.id = e.campaign_id
          where e.workspace_id = ${workspaceId} and e.removed_at is null and c.status = 'draft'
            and e.lead_id in (select id from chosen)) as campaigns,
        (select count(distinct e.campaign_id)::int from coldoutbox.campaign_enrollments e
           join coldoutbox.campaigns c on c.workspace_id = e.workspace_id and c.id = e.campaign_id
          where e.workspace_id = ${workspaceId} and e.removed_at is null and c.status = 'draft' and c.run_state = 'running'
            and e.lead_id in (select id from chosen)) as running,
        (select count(*)::int from coldoutbox.send_intents i
          where i.workspace_id = ${workspaceId} and i.kind = 'campaign' and i.status in ${OPEN_STATUSES}
            and i.lead_id in (select id from chosen)) as campaign_messages,
        (select count(*)::int from coldoutbox.send_intents i
          where i.workspace_id = ${workspaceId} and i.kind = 'manual' and i.status in ('waiting', 'scheduled')
            and i.email_hash in (select email_hash from hashes)) as manual,
        (select count(*)::int from coldoutbox.send_intents i
          where i.workspace_id = ${workspaceId} and i.kind in ('campaign', 'manual') and i.status = 'submitting'
            and i.email_hash in (select email_hash from hashes)) as in_flight`)
  ).rows;
  return {
    campaigns: row?.campaigns ?? 0,
    runningCampaigns: row?.running ?? 0,
    campaignMessages: row?.campaign_messages ?? 0,
    manualMessages: row?.manual ?? 0,
    inFlight: row?.in_flight ?? 0,
  };
}

/**
 * Stop what has not been sent to deleted leads, in the deleting transaction. Each intent row is
 * updated only while it is still open, so a worker holding it (deciding or handing it over) is
 * waited for, and one already handed over is left alone and reported as in flight.
 */
async function stopSendingTo(tx: Transaction, workspaceId: string, leadIds: string[]): Promise<StoppedSending> {
  const set = uuidArray(leadIds);
  const cancelled = await tx.execute<{ id: string; campaign_id: string; lead_id: string }>(sql`
    update coldoutbox.send_intents set status = 'cancelled', reserved_at = null, updated_at = now(),
           -- A step held by a backup restore may have gone out: keeping that reason keeps resumption from offering it.
           reason = case when reason = 'restored_from_backup' then reason else 'lead_deleted' end
     where workspace_id = ${workspaceId} and kind = 'campaign' and status in ${OPEN_STATUSES} and lead_id = any(${set})
     returning id, campaign_id, lead_id`);
  const held = await tx.execute<{ id: string }>(sql`
    update coldoutbox.send_intents set status = 'held', reason = 'lead_deleted', updated_at = now()
     where workspace_id = ${workspaceId} and kind = 'manual' and status in ('waiting', 'scheduled')
       and email_hash in (select email_hash from coldoutbox.leads where workspace_id = ${workspaceId} and id = any(${set}))
     returning id`);
  const stoppedIds = [...cancelled.rows.map((r) => r.id), ...held.rows.map((r) => r.id)];
  if (stoppedIds.length > 0)
    await tx.execute(sql`
      delete from coldoutbox.send_schedule where workspace_id = ${workspaceId} and intent_id = any(${uuidArray(stoppedIds)})`);
  // A cancelled sequence releases its outreach claim, as when the dispatcher cancels one, unless a
  // message of it is still in flight or awaiting confirmation (that claim ends when its outcome is known).
  if (cancelled.rows.length > 0)
    await tx.execute(sql`
      update coldoutbox.outreach_claims c set released_at = now(), release_reason = 'lead_deleted'
       where c.workspace_id = ${workspaceId} and c.released_at is null and c.lead_id = any(${set})
         and not exists (select 1 from coldoutbox.send_intents i
           where i.workspace_id = c.workspace_id and i.campaign_id = c.campaign_id and i.lead_id = c.lead_id
             and i.status in ('waiting', 'scheduled', 'held', 'submitting', 'accepted', 'unknown'))`);
  const inFlight = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and kind in ('campaign', 'manual') and status = 'submitting'
       and email_hash in (select email_hash from coldoutbox.leads where workspace_id = ${workspaceId} and id = any(${set}))`);
  return { cancelled: cancelled.rows.length, held: held.rows.length, inFlight: inFlight.rows[0]?.n ?? 0 };
}

// ---------------------------------------------------------------------------
// Export (1.36)
// ---------------------------------------------------------------------------

export interface ExportRow {
  email: string;
  values: Record<LeadTextField, string | null>;
  priority: number;
  custom: Record<string, string>;
  stage: string | null;
  tags: string[];
  lists: string[];
  sources: string[];
  supplier: string | null;
  supplierCheckedOn: string | null;
  suppressed: boolean;
  priorState: string;
  priorEmailsSent: number | null;
  priorInitialOn: string | null;
  priorFollowUp1On: string | null;
  priorFollowUp2On: string | null;
  companyMatch: string;
  shared: boolean;
  disposable: boolean;
  domainState: string | null;
  mailRoute: string | null;
  domainCheckedAt: string | null;
  archived: boolean;
  createdAt: string;
  /** Preserved note text from the lead's source records, oldest first. */
  noteSources: { retained: Record<string, string> }[];
}

/** One aggregated JSON array per lead: the preserved-note values of its source rows, oldest first. */
const preservedNoteRows = sql`
  select jsonb_agg(jsonb_build_object('retained', p.notes) order by r.added_at, r.row_number, r.id)
    from coldoutbox.lead_source_rows r
   cross join lateral (select jsonb_object_agg(kv.key, kv.value) as notes from jsonb_each_text(r.retained) kv
                        where kv.key ~ ${PRESERVED_NOTE_KEY_PATTERN}) p
   where r.workspace_id = l.workspace_id and r.lead_id = l.id and p.notes is not null`;

/**
 * How many export columns the preserved notes of a selection need: at least one. Only leads with enough text to
 * possibly need a second cell are read; the rest always fit the first.
 */
export async function exportNoteColumns(tx: Transaction, workspaceId: string, selection: Selection): Promise<number> {
  const rows = await tx.execute<{ notes: string | null; sources: { retained: Record<string, string> }[] }>(sql`
    select l.notes, n.sources from coldoutbox.leads l
     cross join lateral (select (${preservedNoteRows}) as sources) n
     where l.workspace_id = ${workspaceId} and ${selectedSql(workspaceId, selection)}
       and octet_length(n.sources::text) > ${Math.floor(ADDITIONAL_NOTES_CELL_MAX / 2)}`);
  let columns = 1;
  for (const row of rows.rows) {
    const texts = preservedNotes(row.notes, row.sources).map((n) => n.text);
    columns = Math.max(columns, additionalNotesCells(texts).length);
  }
  return columns;
}

/** Custom field labels used by the leads in a selection, for the export's header. */
export async function exportCustomLabels(
  tx: Transaction,
  workspaceId: string,
  selection: Selection,
): Promise<string[]> {
  const rows = await tx.execute<{ label: string }>(sql`
    select distinct jsonb_object_keys(l.custom_fields) as label from coldoutbox.leads l
     where l.workspace_id = ${workspaceId} and ${selectedSql(workspaceId, selection)}
     order by 1`);
  return rows.rows.map((r) => r.label);
}

/** Where the next export page starts: after this lead, in (created_at, id) order. */
export interface ExportCursor {
  createdAt: string;
  id: string;
}

/**
 * One page of the selection, in creation order, with the facts an export carries.
 * Pages are read by key (created_at, id), not by offset, so each costs the same.
 */
export async function exportRows(
  tx: Transaction,
  workspaceId: string,
  selection: Selection,
  page: { after: ExportCursor | null; limit: number } = { after: null, limit: 1_000_000 },
): Promise<(ExportRow & { cursor: ExportCursor })[]> {
  const after = page.after
    ? sql`and (l.created_at, l.id) > (${page.after.createdAt}::timestamptz, ${page.after.id}::uuid)`
    : sql``;
  const cols = sql.raw(LEAD_TEXT_FIELDS.map((f) => `l.${COLUMN[f]} as "${f}"`).join(', '));
  const rows = await tx.execute(sql`
    select l.email, ${cols}, l.priority, l.custom_fields, st.name as stage,
           coalesce((select array_agg(t.name order by t.name_key) from coldoutbox.lead_tags lt
             join coldoutbox.tags t on t.workspace_id = lt.workspace_id and t.id = lt.tag_id
            where lt.workspace_id = l.workspace_id and lt.lead_id = l.id), '{}') as tags,
           coalesce((select array_agg(g.name order by g.name_key) from coldoutbox.list_members m
             join coldoutbox.lead_lists g on g.workspace_id = m.workspace_id and g.id = m.list_id
            where m.workspace_id = l.workspace_id and m.lead_id = l.id), '{}') as lists,
           coalesce((select array_agg(distinct s.name) from coldoutbox.lead_source_rows r
             join coldoutbox.sources s on s.workspace_id = r.workspace_id and s.id = r.source_id
            where r.workspace_id = l.workspace_id and r.lead_id = l.id), '{}') as sources,
           (select r.supplier_label from coldoutbox.lead_source_rows r
             where r.workspace_id = l.workspace_id and r.lead_id = l.id and r.supplier_class <> 'none'
             order by r.added_at desc limit 1) as supplier,
           (select to_char(r.supplier_checked_on, 'YYYY-MM-DD') from coldoutbox.lead_source_rows r
             where r.workspace_id = l.workspace_id and r.lead_id = l.id and r.supplier_checked_on is not null
             order by r.added_at desc limit 1) as supplier_checked_on,
           exists (select 1 from coldoutbox.suppressions s
             where s.workspace_id = l.workspace_id and s.email_hash = l.email_hash and s.withdrawn_at is null) as suppressed,
           l.prior_state, l.prior_emails_sent,
           to_char(l.prior_initial_on, 'YYYY-MM-DD') as prior_initial_on,
           to_char(l.prior_follow_up_1_on, 'YYYY-MM-DD') as prior_follow_up_1_on,
           to_char(l.prior_follow_up_2_on, 'YYYY-MM-DD') as prior_follow_up_2_on,
           l.company_match, l.is_shared, l.is_disposable, d.domain_state, d.mail_route,
           d.checked_at::text as domain_checked_at, l.archived_at is not null as archived, l.created_at::text as created_at,
           l.id as lead_id, coalesce((${preservedNoteRows}), '[]') as note_sources
      from coldoutbox.leads l
      left join coldoutbox.lead_stages st on st.workspace_id = l.workspace_id and st.id = l.stage_id
      left join coldoutbox.domain_checks d on d.workspace_id = l.workspace_id and d.domain = l.email_domain
     where l.workspace_id = ${workspaceId} and ${selectedSql(workspaceId, selection)} ${after}
     order by l.created_at, l.id
     limit ${page.limit}`);
  return rows.rows.map((r) => ({
    email: r.email as string,
    values: Object.fromEntries(LEAD_TEXT_FIELDS.map((f) => [f, (r[f] as string | null) ?? null])) as Record<
      LeadTextField,
      string | null
    >,
    priority: r.priority as number,
    custom: r.custom_fields as Record<string, string>,
    stage: r.stage as string | null,
    tags: r.tags as string[],
    lists: r.lists as string[],
    sources: r.sources as string[],
    supplier: r.supplier as string | null,
    supplierCheckedOn: r.supplier_checked_on as string | null,
    suppressed: r.suppressed as boolean,
    priorState: r.prior_state as string,
    priorEmailsSent: r.prior_emails_sent as number | null,
    priorInitialOn: r.prior_initial_on as string | null,
    priorFollowUp1On: r.prior_follow_up_1_on as string | null,
    priorFollowUp2On: r.prior_follow_up_2_on as string | null,
    companyMatch: r.company_match as string,
    shared: r.is_shared as boolean,
    disposable: r.is_disposable as boolean,
    domainState: r.domain_state as string | null,
    mailRoute: r.mail_route as string | null,
    domainCheckedAt: r.domain_checked_at as string | null,
    archived: r.archived as boolean,
    createdAt: r.created_at as string,
    noteSources: r.note_sources as ExportRow['noteSources'],
    cursor: { createdAt: r.created_at as string, id: r.lead_id as string },
  }));
}

/** Lead IDs a selection covers, for a guard on size. */
export async function countSelection(tx: Transaction, workspaceId: string, selection: Selection): Promise<number> {
  const [row] = (
    await tx.execute<{ n: number }>(sql`select count(*)::int as n from (${selectionSql(workspaceId, selection)}) s`)
  ).rows;
  return row?.n ?? 0;
}
