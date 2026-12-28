import { createHash, randomUUID } from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import {
  LEAD_TEXT_FIELDS,
  NO_PRIOR_OUTREACH,
  assessQuality,
  nameKey,
  type ExistingLead,
  type ImportPlan,
  type LeadRecord,
  type LeadTextField,
  type PlanLookup,
  type PlannedLead,
  type PriorOutreach,
  type Priority,
  type StagedRow,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { leads } from './schema.ts';
import { stopPendingOutreachFor } from './sending.ts';

/**
 * Lead storage. Every function runs inside withDbContext() with the
 * workspace set, so row security limits it to that workspace even if a
 * caller passed the wrong ID; each query also names the workspace.
 */

/** One-way hash used to match the do-not-contact list without storing addresses there. */
export function emailHash(workspaceId: string, key: string): string {
  return createHash('sha256').update(`${workspaceId}:${key}`).digest('hex');
}

/** A single parameter holding a text array, however long. */
export const textArray = (values: readonly string[]): SQL => sql`${sql.param(values)}::text[]`;
const uuidArray = (values: readonly string[]): SQL => sql`${sql.param(values)}::uuid[]`;

export const COLUMN: Record<LeadTextField, string> = {
  firstName: 'first_name',
  lastName: 'last_name',
  fullName: 'full_name',
  title: 'title',
  company: 'company',
  companyDomain: 'company_domain',
  website: 'website',
  linkedinUrl: 'linkedin_url',
  phone: 'phone',
  location: 'location',
  city: 'city',
  region: 'region',
  country: 'country',
  industry: 'industry',
  companySize: 'company_size',
  category: 'category',
  notes: 'notes',
};

type LeadRow = typeof leads.$inferSelect;

export function priorFromRow(
  row: Pick<
    LeadRow,
    'priorState' | 'priorEmailsSent' | 'priorInitialOn' | 'priorFollowUp1On' | 'priorFollowUp2On' | 'priorLastContactOn'
  >,
): PriorOutreach {
  return {
    ...NO_PRIOR_OUTREACH,
    state: row.priorState,
    emailsSent: row.priorEmailsSent,
    initialOn: row.priorInitialOn,
    followUp1On: row.priorFollowUp1On,
    followUp2On: row.priorFollowUp2On,
    lastContactOn: row.priorLastContactOn,
  };
}

export function recordFromRow(row: LeadRow): LeadRecord {
  const values = Object.fromEntries(LEAD_TEXT_FIELDS.map((f) => [f, row[f]])) as Record<LeadTextField, string | null>;
  return { values, priority: row.priority as Priority, custom: row.customFields, prior: priorFromRow(row) };
}

/** Everything the import planner needs to know about the workspace, with matched leads locked until commit. */
export async function lookupForImport(
  tx: Transaction,
  workspaceId: string,
  keys: readonly string[],
  linkedinKeys: readonly string[],
  options: { lock: boolean } = { lock: true },
): Promise<PlanLookup> {
  const existing = new Map<string, ExistingLead>();
  const matching = tx
    .select()
    .from(leads)
    .where(and(eq(leads.workspaceId, workspaceId), sql`${leads.emailKey} = any(${textArray(keys)})`))
    .orderBy(leads.id);
  // The worker locks matched leads (in ID order, so two writers cannot deadlock); the preview only reads.
  const rows = keys.length === 0 ? [] : options.lock ? await matching.for('update') : await matching;
  const tagRows =
    rows.length === 0
      ? { rows: [] as { lead_id: string; name_key: string }[] }
      : await tx.execute<{ lead_id: string; name_key: string }>(sql`
          select lt.lead_id, t.name_key from coldoutbox.lead_tags lt
            join coldoutbox.tags t on t.workspace_id = lt.workspace_id and t.id = lt.tag_id
           where lt.workspace_id = ${workspaceId} and lt.lead_id = any(${uuidArray(rows.map((r) => r.id))})`);
  const tagsByLead = new Map<string, Set<string>>();
  for (const t of tagRows.rows) {
    const set = tagsByLead.get(t.lead_id) ?? new Set<string>();
    set.add(t.name_key);
    tagsByLead.set(t.lead_id, set);
  }
  // The workspace's stages and lists by name key, and the matched leads' lists.
  const stageRows = await tx.execute<{ id: string; name: string; name_key: string }>(sql`
    select id, name, name_key from coldoutbox.lead_stages where workspace_id = ${workspaceId}`);
  const listRows = await tx.execute<{ name: string; name_key: string }>(sql`
    select name, name_key from coldoutbox.lead_lists where workspace_id = ${workspaceId}`);
  const stageById = new Map(stageRows.rows.map((s) => [s.id, { key: s.name_key, name: s.name }]));
  const memberRows =
    rows.length === 0
      ? { rows: [] as { lead_id: string; name_key: string }[] }
      : await tx.execute<{ lead_id: string; name_key: string }>(sql`
          select m.lead_id, g.name_key from coldoutbox.list_members m
            join coldoutbox.lead_lists g on g.workspace_id = m.workspace_id and g.id = m.list_id
           where m.workspace_id = ${workspaceId} and m.lead_id = any(${uuidArray(rows.map((r) => r.id))})`);
  const listsByLead = new Map<string, Set<string>>();
  for (const m of memberRows.rows) {
    const set = listsByLead.get(m.lead_id) ?? new Set<string>();
    set.add(m.name_key);
    listsByLead.set(m.lead_id, set);
  }
  for (const row of rows) {
    existing.set(row.emailKey, {
      id: row.id,
      key: row.emailKey,
      record: recordFromRow(row),
      archived: row.archivedAt !== null,
      deleted: row.deletedAt !== null,
      tagKeys: tagsByLead.get(row.id) ?? new Set(),
      stage: row.stageId ? (stageById.get(row.stageId) ?? null) : null,
      listKeys: listsByLead.get(row.id) ?? new Set(),
    });
  }

  const hashes = new Map(keys.map((k) => [emailHash(workspaceId, k), k]));
  const suppressedRows = await tx.execute<{ email_hash: string }>(sql`
    select email_hash from coldoutbox.suppressions
     where workspace_id = ${workspaceId} and withdrawn_at is null and email_hash = any(${textArray([...hashes.keys()])})`);
  const suppressed = new Set(suppressedRows.rows.map((r) => hashes.get(r.email_hash) ?? ''));

  const linkedin = new Map<string, string>();
  if (linkedinKeys.length > 0) {
    const li = await tx.execute<{ linkedin_key: string; email_key: string }>(sql`
      select linkedin_key, email_key from coldoutbox.leads
       where workspace_id = ${workspaceId} and linkedin_key = any(${textArray(linkedinKeys)})
       order by created_at`);
    for (const r of li.rows) if (!linkedin.has(r.linkedin_key)) linkedin.set(r.linkedin_key, r.email_key);
  }
  return {
    existing,
    suppressed,
    linkedin,
    stages: new Map(stageRows.rows.map((s) => [s.name_key, s.name])),
    lists: new Map(listRows.rows.map((l) => [l.name_key, l.name])),
  };
}

/** Column values for a lead computed from its record: fields, priority, custom fields, checks and history. */
export function leadColumns(input: {
  record: LeadRecord;
  localPart: string;
  emailDomain: string;
}): Record<string, unknown> {
  const { record } = input;
  const quality = assessQuality({
    localPart: input.localPart,
    emailDomain: input.emailDomain,
    companyDomain: record.values.companyDomain,
    website: record.values.website,
  });
  const values: Record<string, unknown> = {};
  for (const field of LEAD_TEXT_FIELDS) values[COLUMN[field]] = record.values[field];
  return {
    ...values,
    priority: record.priority,
    custom_fields: record.custom,
    is_shared: quality.shared,
    is_disposable: quality.disposable,
    disposable_list: quality.disposableList,
    company_match: quality.companyMatch,
    company_key: quality.companyKey,
    prior_state: record.prior.state,
    prior_emails_sent: record.prior.emailsSent,
    prior_initial_on: record.prior.initialOn,
    prior_follow_up_1_on: record.prior.followUp1On,
    prior_follow_up_2_on: record.prior.followUp2On,
    prior_last_contact_on: record.prior.lastContactOn,
  };
}

const UPDATABLE = [
  ...LEAD_TEXT_FIELDS.map((f) => [COLUMN[f], 'text'] as const),
  ['priority', 'smallint'],
  ['custom_fields', 'jsonb'],
  ['is_shared', 'boolean'],
  ['is_disposable', 'boolean'],
  ['disposable_list', 'text'],
  ['company_match', 'text'],
  ['company_key', 'text'],
  ['prior_state', 'text'],
  ['prior_emails_sent', 'smallint'],
  ['prior_initial_on', 'date'],
  ['prior_follow_up_1_on', 'date'],
  ['prior_follow_up_2_on', 'date'],
  ['prior_last_contact_on', 'date'],
] as const;

const recordsetColumns = sql.raw(
  ['id uuid', 'linkedin_key text', ...UPDATABLE.map(([c, t]) => `${c} ${t}`)].join(', '),
);
const setClause = sql.raw(
  [...UPDATABLE.map(([c]) => `${c} = v.${c}`), 'linkedin_key = coalesce(l.linkedin_key, v.linkedin_key)'].join(', '),
);

/** Write many lead updates in one statement per chunk. Each changed lead's version goes up by one. */
export async function updateLeadsBulk(
  tx: Transaction,
  workspaceId: string,
  rows: { id: string; linkedinKey: string | null; columns: Record<string, unknown> }[],
): Promise<void> {
  for (let i = 0; i < rows.length; i += 1_000) {
    const chunk = rows.slice(i, i + 1_000).map((r) => ({ id: r.id, linkedin_key: r.linkedinKey, ...r.columns }));
    await tx.execute(sql`
      update coldoutbox.leads l set ${setClause}, updated_at = now(), version = l.version + 1
        from jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) as v(${recordsetColumns})
       where l.workspace_id = ${workspaceId} and l.id = v.id`);
  }
}

/** Find or create named rows (sources or tags) by name key. Returns name key → ID. */
/** Stage IDs by name key, creating the stages that do not exist yet at the end of the order. */
async function ensureStages(
  tx: Transaction,
  workspaceId: string,
  names: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (names.size === 0) return result;
  const payload = JSON.stringify([...names].map(([key, name], i) => ({ key, name, n: i + 1 })));
  await tx.execute(sql`
    insert into coldoutbox.lead_stages (workspace_id, name, name_key, kind, position)
    select ${workspaceId}, v.name, v.key, 'open',
           coalesce((select max(position) from coldoutbox.lead_stages where workspace_id = ${workspaceId}), 0) + v.n
      from jsonb_to_recordset(${payload}::jsonb) as v(key text, name text, n int)
    on conflict (workspace_id, name_key) do nothing`);
  const rows = await tx.execute<{ id: string; name_key: string }>(sql`
    select id, name_key from coldoutbox.lead_stages
     where workspace_id = ${workspaceId} and name_key = any(${textArray([...names.keys()])})`);
  for (const r of rows.rows) result.set(r.name_key, r.id);
  return result;
}

/** List IDs by name key, creating the lists that do not exist yet. */
async function ensureLists(
  tx: Transaction,
  workspaceId: string,
  names: ReadonlyMap<string, string>,
  createdBy: string | null,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (names.size === 0) return result;
  const payload = JSON.stringify([...names].map(([key, name]) => ({ key, name })));
  await tx.execute(sql`
    insert into coldoutbox.lead_lists (workspace_id, name, name_key, created_by)
    select ${workspaceId}, v.name, v.key, ${createdBy} from jsonb_to_recordset(${payload}::jsonb) as v(key text, name text)
    on conflict (workspace_id, name_key) do nothing`);
  const rows = await tx.execute<{ id: string; name_key: string }>(sql`
    select id, name_key from coldoutbox.lead_lists
     where workspace_id = ${workspaceId} and name_key = any(${textArray([...names.keys()])})`);
  for (const r of rows.rows) result.set(r.name_key, r.id);
  return result;
}

export async function upsertNames(
  tx: Transaction,
  table: 'sources' | 'tags',
  workspaceId: string,
  names: readonly string[],
): Promise<Map<string, string>> {
  const byKey = new Map<string, string>();
  for (const name of names)
    if (!byKey.has(nameKey(name))) byKey.set(nameKey(name), name.trim().slice(0, table === 'tags' ? 50 : 80));
  const result = new Map<string, string>();
  if (byKey.size === 0) return result;
  const payload = JSON.stringify([...byKey].map(([key, name]) => ({ key, name })));
  const target = sql.raw(`coldoutbox.${table}`);
  await tx.execute(sql`
    insert into ${target} (workspace_id, name, name_key)
    select ${workspaceId}, v.name, v.key from jsonb_to_recordset(${payload}::jsonb) as v(key text, name text)
    on conflict (workspace_id, name_key) do nothing`);
  const rows = await tx.execute<{ id: string; name_key: string }>(sql`
    select id, name_key from ${target} where workspace_id = ${workspaceId} and name_key = any(${textArray([...byKey.keys()])})`);
  for (const r of rows.rows) result.set(r.name_key, r.id);
  return result;
}

export interface WriteImportInput {
  workspaceId: string;
  importId: string;
  actorUserId: string | null;
  plan: ImportPlan;
  staged: readonly StagedRow[];
  defaultSourceName: string;
  extraTags: readonly string[];
  /** The list the import was started from: every imported lead becomes a member, once. */
  destinationListId?: string | null;
  /** Called after each chunk of writes with rows done so far. */
  onProgress?: (done: number) => Promise<void>;
}

export interface WriteImportResult {
  created: number;
  updated: number;
  sourceRows: number;
  tagLinks: number;
  suppressionsAdded: number;
  /** Destination list: new memberships, and leads that were members already. Null without a list, or when it is gone. */
  list: { added: number; alreadyMembers: number } | null;
}

const INSERT_CHUNK = 400;

/**
 * Apply an import plan inside the caller's transaction. The caller holds the
 * workspace's lead-writing lock and has locked every matched lead, so the plan
 * is still true while it is written.
 */
export async function writeImport(tx: Transaction, input: WriteImportInput): Promise<WriteImportResult> {
  const { workspaceId, importId, plan } = input;
  const idByKey = new Map<string, string>();
  const created: PlannedLead[] = [];
  const changed: PlannedLead[] = [];
  // Leads in the Recycle Bin are matched (so no duplicate is created) but never written to.
  const deletedKeys = new Set<string>();
  for (const lead of plan.leads.values()) {
    if (lead.existingId) {
      idByKey.set(lead.key, lead.existingId);
      if (lead.deleted) deletedKeys.add(lead.key);
      else if (lead.changed) changed.push(lead);
    } else {
      idByKey.set(lead.key, randomUUID());
      created.push(lead);
    }
  }

  for (let i = 0; i < created.length; i += INSERT_CHUNK) {
    const chunk = created.slice(i, i + INSERT_CHUNK).map((lead) => ({
      id: idByKey.get(lead.key),
      workspace_id: workspaceId,
      email: lead.email,
      email_key: lead.key,
      email_hash: emailHash(workspaceId, lead.key),
      email_domain: lead.domain,
      linkedin_key: lead.linkedinKey,
      archived_at: lead.archived ? new Date().toISOString() : null,
      created_via: 'import',
      first_import_id: importId,
      created_by: input.actorUserId,
      ...leadColumns({ record: lead.record, localPart: lead.localPart, emailDomain: lead.domain }),
    }));
    const columns = Object.keys(chunk[0] ?? {});
    const list = sql.raw(columns.join(', '));
    const typed = sql.raw(columns.map((c) => `${c} ${columnType(c)}`).join(', '));
    await tx.execute(sql`
      insert into coldoutbox.leads (${list})
      select ${list} from jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) as v(${typed})`);
    await input.onProgress?.(Math.min(i + INSERT_CHUNK, created.length));
  }

  await updateLeadsBulk(
    tx,
    workspaceId,
    changed.map((lead) => ({
      id: lead.existingId ?? '',
      linkedinKey: lead.linkedinKey,
      columns: leadColumns({ record: lead.record, localPart: lead.localPart, emailDomain: lead.domain }),
    })),
  );

  // Sources: the row's own source column, else the source chosen for the whole file.
  const sourceNames = new Set<string>([input.defaultSourceName]);
  for (const row of plan.rows) if (row.candidate?.sourceName) sourceNames.add(row.candidate.sourceName);
  const sourceIds = await upsertNames(tx, 'sources', workspaceId, [...sourceNames]);

  const sourceRows = plan.rows
    .filter((r) => r.key !== null && r.candidate?.email.ok && !deletedKeys.has(r.key))
    .map((r) => {
      const c = r.candidate;
      if (!c?.email.ok || !r.key) throw new Error('unreachable');
      return {
        workspace_id: workspaceId,
        lead_id: idByKey.get(r.key),
        source_id: sourceIds.get(nameKey(c.sourceName ?? input.defaultSourceName)) ?? null,
        import_id: importId,
        row_number: r.rowNumber,
        original_email: c.email.input.slice(0, 320),
        source_record_id: c.evidence.sourceRecordId,
        supplier_label: c.evidence.supplierLabel,
        supplier_class: c.evidence.supplierClass,
        supplier_checked_on: c.evidence.supplierCheckedOn,
        original_created_at: c.evidence.originalCreatedAt,
        original_updated_at: c.evidence.originalUpdatedAt,
        // A priority the importer could not read is kept as written, next to the rest of the row's evidence.
        history: c.priorityRaw ? { ...c.history, 'priority.original': c.priorityRaw } : c.history,
        retained: c.retained,
        added_by: input.actorUserId,
      };
    });
  // Reimporting the same file must not pile up identical evidence: a source row is written only when the
  // lead has no row with exactly the same source, address, supplier evidence, history and kept columns.
  let sourceRowsWritten = 0;
  for (let i = 0; i < sourceRows.length; i += 1_000) {
    const res = await tx.execute(sql`
      insert into coldoutbox.lead_source_rows
        (workspace_id, lead_id, source_id, import_id, row_number, original_email, source_record_id, supplier_label,
         supplier_class, supplier_checked_on, original_created_at, original_updated_at, history, retained, added_by)
      select v.workspace_id, v.lead_id, v.source_id, v.import_id, v.row_number, v.original_email, v.source_record_id,
             v.supplier_label, v.supplier_class, v.supplier_checked_on, v.original_created_at, v.original_updated_at,
             v.history, v.retained, v.added_by
        from jsonb_to_recordset(${JSON.stringify(sourceRows.slice(i, i + 1_000))}::jsonb) as v(
          workspace_id uuid, lead_id uuid, source_id uuid, import_id uuid, row_number integer, original_email text,
          source_record_id text, supplier_label text, supplier_class text, supplier_checked_on date,
          original_created_at text, original_updated_at text, history jsonb, retained jsonb, added_by uuid)
       where not exists (
         select 1 from coldoutbox.lead_source_rows r
          where r.workspace_id = v.workspace_id and r.lead_id = v.lead_id
            and r.source_id is not distinct from v.source_id and r.original_email = v.original_email
            and r.source_record_id is not distinct from v.source_record_id
            and r.supplier_label is not distinct from v.supplier_label
            and r.supplier_checked_on is not distinct from v.supplier_checked_on
            and r.original_created_at is not distinct from v.original_created_at
            and r.original_updated_at is not distinct from v.original_updated_at
            and r.history = v.history and r.retained = v.retained)`);
    sourceRowsWritten += res.rowCount ?? 0;
  }

  // Tags from the file plus the tags chosen for the whole import.
  const tagNames = new Set<string>(input.extraTags);
  for (const lead of plan.leads.values()) for (const t of lead.tags) tagNames.add(t);
  const tagIds = await upsertNames(tx, 'tags', workspaceId, [...tagNames]);
  const links: { lead_id: string; tag_id: string }[] = [];
  for (const lead of plan.leads.values()) {
    const leadId = idByKey.get(lead.key);
    if (!leadId || lead.deleted) continue;
    for (const t of new Set([...lead.tags, ...input.extraTags].map(nameKey))) {
      const tagId = tagIds.get(t);
      if (tagId) links.push({ lead_id: leadId, tag_id: tagId });
    }
  }
  let tagLinks = 0;
  const existingIds = new Set([...plan.leads.values()].flatMap((l) => (l.existingId ? [l.existingId] : [])));
  const retagged = new Set<string>();
  for (let i = 0; i < links.length; i += 2_000) {
    const res = await tx.execute<{ lead_id: string }>(sql`
      insert into coldoutbox.lead_tags (workspace_id, lead_id, tag_id)
      select ${workspaceId}, v.lead_id, v.tag_id
        from jsonb_to_recordset(${JSON.stringify(links.slice(i, i + 2_000))}::jsonb) as v(lead_id uuid, tag_id uuid)
      on conflict do nothing returning lead_id`);
    tagLinks += res.rows.length;
    for (const r of res.rows) if (existingIds.has(r.lead_id)) retagged.add(r.lead_id);
  }
  // A new tag on an existing lead changes what an open editor would save, so it raises the
  // version: a stale edit is refused instead of silently dropping the tag.
  if (retagged.size > 0) {
    await tx.execute(sql`update coldoutbox.leads set version = version + 1
      where workspace_id = ${workspaceId} and id = any(${sql.param([...retagged])}::uuid[])`);
  }

  // Stages and lists named in the file. Names are matched by name key, so "shortlisted" is the
  // existing "Shortlisted"; a name the workspace does not have is created once. Only names reach
  // this point, never IDs, so nothing can point into another workspace.
  const stageNames = new Map<string, string>();
  const listNames = new Map<string, string>();
  for (const lead of plan.leads.values()) {
    if (lead.stage) stageNames.set(nameKey(lead.stage), lead.stage);
    for (const [k, name] of lead.lists) listNames.set(k, name);
  }
  const stageIds = await ensureStages(tx, workspaceId, stageNames);
  const listIds = await ensureLists(tx, workspaceId, listNames, input.actorUserId);
  const stageSets = [...plan.leads.values()].flatMap((lead) => {
    const leadId = idByKey.get(lead.key);
    const stageId = lead.stage ? stageIds.get(nameKey(lead.stage)) : undefined;
    return leadId && stageId ? [{ lead_id: leadId, stage_id: stageId }] : [];
  });
  const touched = new Set<string>();
  for (let i = 0; i < stageSets.length; i += 2_000) {
    const res = await tx.execute<{ id: string }>(sql`
      update coldoutbox.leads l set stage_id = v.stage_id
        from jsonb_to_recordset(${JSON.stringify(stageSets.slice(i, i + 2_000))}::jsonb) as v(lead_id uuid, stage_id uuid)
       where l.workspace_id = ${workspaceId} and l.id = v.lead_id and l.stage_id is distinct from v.stage_id
      returning l.id`);
    for (const r of res.rows) touched.add(r.id);
  }
  const memberships = [...plan.leads.values()].flatMap((lead) => {
    const leadId = idByKey.get(lead.key);
    if (!leadId) return [];
    return [...lead.lists.keys()].flatMap((k) => {
      const listId = listIds.get(k);
      return listId ? [{ lead_id: leadId, list_id: listId }] : [];
    });
  });
  for (let i = 0; i < memberships.length; i += 2_000) {
    const res = await tx.execute<{ lead_id: string }>(sql`
      insert into coldoutbox.list_members (workspace_id, list_id, lead_id, added_by)
      select ${workspaceId}, v.list_id, v.lead_id, ${input.actorUserId}
        from jsonb_to_recordset(${JSON.stringify(memberships.slice(i, i + 2_000))}::jsonb) as v(lead_id uuid, list_id uuid)
      on conflict do nothing returning lead_id`);
    for (const r of res.rows) touched.add(r.lead_id);
  }
  // The destination list: every lead this import created or matched, in one statement per chunk.
  // Existing members stay; nobody is added twice (the primary key is list and lead).
  let list: WriteImportResult['list'] = null;
  if (input.destinationListId) {
    const found = await tx.execute(sql`
      select 1 from coldoutbox.lead_lists where workspace_id = ${workspaceId} and id = ${input.destinationListId}`);
    if (found.rows.length > 0) {
      const leadIds = [...new Set([...idByKey].filter(([k]) => !deletedKeys.has(k)).map(([, id]) => id))];
      let added = 0;
      for (let i = 0; i < leadIds.length; i += 2_000) {
        const res = await tx.execute<{ lead_id: string }>(sql`
          insert into coldoutbox.list_members (workspace_id, list_id, lead_id, added_by)
          select ${workspaceId}, ${input.destinationListId}, id, ${input.actorUserId}
            from unnest(${sql.param(leadIds.slice(i, i + 2_000))}::uuid[]) as id
          on conflict do nothing returning lead_id`);
        added += res.rows.length;
        for (const r of res.rows) touched.add(r.lead_id);
      }
      list = { added, alreadyMembers: leadIds.length - added };
    }
  }
  // Like a tag, a stage or list change on an existing lead refuses an editor opened before it.
  const retouched = [...touched].filter((id) => existingIds.has(id) && !retagged.has(id));
  if (retouched.length > 0) {
    await tx.execute(sql`update coldoutbox.leads set version = version + 1
      where workspace_id = ${workspaceId} and id = any(${sql.param(retouched)}::uuid[])`);
  }

  // A refusal recorded in the file goes on the do-not-contact list and stays there.
  const refusals = [...plan.leads.values()].filter((l) => l.refusal).map((l) => emailHash(workspaceId, l.key));
  let suppressionsAdded = 0;
  if (refusals.length > 0) {
    const res = await tx.execute(sql`
      insert into coldoutbox.suppressions (workspace_id, email_hash, reason, import_id, created_by)
      select ${workspaceId}, h, 'imported_refusal', ${importId}, ${input.actorUserId}
        from unnest(${textArray(refusals)}) as h
      on conflict (workspace_id, email_hash) where withdrawn_at is null do nothing`);
    suppressionsAdded = res.rowCount ?? 0;
    await stopPendingOutreachFor(tx, workspaceId, refusals);
  }

  // Every row records what happened to it.
  const outcomes = plan.rows.map((r) => ({
    row_number: r.rowNumber,
    outcome: r.outcome,
    flags: r.flags,
    problem: r.problem,
    lead_id: r.key ? (idByKey.get(r.key) ?? null) : null,
  }));
  // The planner can believe a new import has almost no staged rows (its statistics predate this
  // import) and then rescan them once per outcome, which grows with the square of the file size.
  // A hash join is always right here, so nested loops are off for these statements only.
  await tx.execute(sql`set local enable_nestloop = off`);
  for (let i = 0; i < outcomes.length; i += 2_000) {
    await tx.execute(sql`
      update coldoutbox.import_rows r
         set outcome = v.outcome, flags = v.flags, problem = v.problem, lead_id = v.lead_id
        from jsonb_to_recordset(${JSON.stringify(outcomes.slice(i, i + 2_000))}::jsonb)
             as v(row_number integer, outcome text, flags jsonb, problem text, lead_id uuid)
       where r.workspace_id = ${workspaceId} and r.import_id = ${importId} and r.row_number = v.row_number`);
  }
  await tx.execute(sql`set local enable_nestloop = on`);

  return {
    created: created.length,
    updated: changed.length,
    sourceRows: sourceRowsWritten,
    tagLinks,
    suppressionsAdded,
    list,
  };
}

function columnType(column: string): string {
  if (column === 'id' || column === 'workspace_id' || column === 'first_import_id' || column === 'created_by')
    return 'uuid';
  if (column === 'archived_at') return 'timestamptz';
  const known = UPDATABLE.find(([c]) => c === column);
  return known ? known[1] : 'text';
}

/** Serialise lead writes per workspace: imports and hand-added leads take this lock first. */
export async function lockLeadWrites(tx: Transaction, workspaceId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`coldoutbox:leads:${workspaceId}`}))`);
}

/**
 * Refresh planner statistics after a large import, so the first searches do
 * not plan against empty statistics. Statistics cover the whole table;
 * PostgreSQL hides them from roles that row security applies to. The runtime
 * role runs it through an owner-owned function that does only this ANALYZE
 * (migration 0013), so it needs no table-wide MAINTAIN privilege.
 */
export async function refreshLeadStatistics(db: { execute: Transaction['execute'] }): Promise<void> {
  await db.execute(sql`select coldoutbox.refresh_lead_statistics()`);
}

/** Refresh planner statistics on the sending tables after a large launch (see refreshLeadStatistics). */
export async function refreshSendStatistics(db: { execute: Transaction['execute'] }): Promise<void> {
  await db.execute(sql`select coldoutbox.refresh_send_statistics()`);
}

/** Put addresses on the do-not-contact list by hand. Returns the hashes that were not already there. */
export async function addManualSuppressions(
  tx: Transaction,
  input: { workspaceId: string; emailHashes: readonly string[]; note: string | null; createdBy: string },
): Promise<string[]> {
  if (input.emailHashes.length === 0) return [];
  const res = await tx.execute<{ email_hash: string }>(sql`
    insert into coldoutbox.suppressions (workspace_id, email_hash, reason, note, created_by)
    select ${input.workspaceId}, h, 'manual', ${input.note}, ${input.createdBy}
      from unnest(${textArray(input.emailHashes)}) as h
    on conflict (workspace_id, email_hash) where withdrawn_at is null do nothing returning email_hash`);
  const added = res.rows.map((r) => r.email_hash);
  // Queued and waiting work for these addresses stops in the same transaction.
  await stopPendingOutreachFor(tx, input.workspaceId, added);
  return added;
}

export type WithdrawResult = 'withdrawn' | 'not_suppressed' | 'imported_refusal' | 'recipient_request';

/**
 * Withdraw a mistaken entry made by hand or from a delivery report, with a
 * reason. A refusal recorded in an imported file and a recipient's own request
 * to stop stay for good.
 */
export async function withdrawManualSuppression(
  tx: Transaction,
  input: { workspaceId: string; emailHash: string; withdrawnBy: string; note: string },
): Promise<WithdrawResult> {
  const active = await tx.execute<{ id: string; reason: string }>(sql`
    select id, reason from coldoutbox.suppressions
     where workspace_id = ${input.workspaceId} and email_hash = ${input.emailHash} and withdrawn_at is null
       for update`);
  const row = active.rows[0];
  if (!row) return 'not_suppressed';
  if (row.reason === 'recipient_request') return 'recipient_request';
  if (row.reason !== 'manual' && row.reason !== 'delivery_failure') return 'imported_refusal';
  // A file may have recorded a refusal while this manual entry already existed, in which case the import
  // added no entry of its own. The lead's history keeps the refusal, so it blocks the withdrawal too.
  const refused = await tx.execute(sql`
    select 1 from coldoutbox.leads
     where workspace_id = ${input.workspaceId} and email_hash = ${input.emailHash} and prior_state = 'not_interested'
     limit 1`);
  if (refused.rows.length > 0) return 'imported_refusal';
  await tx.execute(sql`
    update coldoutbox.suppressions
       set withdrawn_at = now(), withdrawn_by = ${input.withdrawnBy}, withdrawn_note = ${input.note}
     where id = ${row.id}`);
  return 'withdrawn';
}
