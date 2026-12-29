import { and, eq, sql } from 'drizzle-orm';
import type { Transaction } from './client.ts';
import { companyKeyOfLead } from './companies.ts';
import { listHolds, listRecipientEvents, type HoldRow, type RecipientEventRow } from './protection.ts';
import { ON_HOLD_SQL } from './lead-queries.ts';
import { leads } from './schema.ts';

/**
 * One lead with its evidence, and the counts that drive the leads sidebar.
 */

export type LeadRowFull = typeof leads.$inferSelect;

export interface LeadSourceView {
  id: string;
  sourceName: string | null;
  importId: string | null;
  importFileName: string | null;
  /** The list or campaign the import was started from, by its name at the time. */
  importDestination: string | null;
  rowNumber: number | null;
  originalEmail: string;
  sourceRecordId: string | null;
  supplierLabel: string | null;
  supplierClass: string;
  supplierCheckedOn: string | null;
  originalCreatedAt: string | null;
  originalUpdatedAt: string | null;
  history: Record<string, string>;
  retained: Record<string, string>;
  addedAt: string;
}

export interface SuppressionView {
  id: string;
  reason: string;
  note: string | null;
  createdAt: string;
  createdByName: string | null;
  withdrawnAt: string | null;
  withdrawnByName: string | null;
  withdrawnNote: string | null;
}

export interface LeadDetailData {
  lead: LeadRowFull;
  tags: { id: string; name: string }[];
  sources: LeadSourceView[];
  suppressions: SuppressionView[];
  colleagues: number;
  possibleDuplicates: { id: string; email: string; fullName: string | null; reason: 'linkedin' | 'name_company' }[];
  history: { id: string; occurredAt: string; actor: string; action: string; reason: string }[];
  domain: DomainCheckView | null;
  lists: { id: string; name: string }[];
  /** S04: the lead's company group, its own and its company's holds, and its recipient history from mail. */
  companyGroup: string | null;
  holds: HoldRow[];
  events: RecipientEventRow[];
}

export interface DomainCheckView {
  domainState: string;
  mailRoute: string;
  mxHosts: string[];
  failure: string | null;
  method: string;
  checkedAt: string;
  expiresAt: string;
}

export async function getLeadRow(tx: Transaction, workspaceId: string, leadId: string): Promise<LeadRowFull | null> {
  const [row] = await tx
    .select()
    .from(leads)
    .where(and(eq(leads.workspaceId, workspaceId), eq(leads.id, leadId)));
  return row ?? null;
}

export async function getLeadDetail(
  tx: Transaction,
  workspaceId: string,
  leadId: string,
): Promise<LeadDetailData | null> {
  const lead = await getLeadRow(tx, workspaceId, leadId);
  if (!lead) return null;
  const tags = await tx.execute<{ id: string; name: string }>(sql`
    select t.id, t.name from coldoutbox.lead_tags lt
      join coldoutbox.tags t on t.workspace_id = lt.workspace_id and t.id = lt.tag_id
     where lt.workspace_id = ${workspaceId} and lt.lead_id = ${leadId} order by t.name_key`);
  const sources = await tx.execute<LeadSourceView & Record<string, unknown>>(sql`
    select r.id, s.name as "sourceName", r.import_id as "importId", i.file_name as "importFileName", coalesce(i.options->'destination'->>'listName', i.options->'destination'->>'campaignName') as "importDestination",
           r.row_number as "rowNumber", r.original_email as "originalEmail", r.source_record_id as "sourceRecordId",
           r.supplier_label as "supplierLabel", r.supplier_class as "supplierClass",
           to_char(r.supplier_checked_on, 'YYYY-MM-DD') as "supplierCheckedOn",
           r.original_created_at as "originalCreatedAt", r.original_updated_at as "originalUpdatedAt",
           r.history, r.retained, r.added_at::text as "addedAt"
      from coldoutbox.lead_source_rows r
      left join coldoutbox.sources s on s.workspace_id = r.workspace_id and s.id = r.source_id
      left join coldoutbox.imports i on i.workspace_id = r.workspace_id and i.id = r.import_id
     where r.workspace_id = ${workspaceId} and r.lead_id = ${leadId}
     order by r.added_at, r.row_number nulls last`);
  const suppressions = await tx.execute<SuppressionView & Record<string, unknown>>(sql`
    select s.id, s.reason, s.note, s.created_at::text as "createdAt", cu.display_name as "createdByName",
           s.withdrawn_at::text as "withdrawnAt", wu.display_name as "withdrawnByName", s.withdrawn_note as "withdrawnNote"
      from coldoutbox.suppressions s
      left join coldoutbox.users cu on cu.id = s.created_by
      left join coldoutbox.users wu on wu.id = s.withdrawn_by
     where s.workspace_id = ${workspaceId} and s.email_hash = ${lead.emailHash}
     order by s.created_at`);
  const [colleagues] = (
    await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from coldoutbox.leads
       where workspace_id = ${workspaceId} and company_key = ${lead.companyKey} and id <> ${leadId}`)
  ).rows;
  const duplicates = await tx.execute<{ id: string; email: string; full_name: string | null; reason: string }>(sql`
    select o.id, o.email, o.full_name,
           case when o.linkedin_key = ${lead.linkedinKey} then 'linkedin' else 'name_company' end as reason
      from coldoutbox.leads o
     where o.workspace_id = ${workspaceId} and o.id <> ${leadId}
       and ((${lead.linkedinKey}::text is not null and o.linkedin_key = ${lead.linkedinKey})
         or (${lead.fullName}::text is not null and ${lead.companyKey}::text is not null
             and o.company_key = ${lead.companyKey} and lower(o.full_name) = lower(${lead.fullName})))
     order by o.created_at limit 20`);
  const history = await tx.execute<{
    id: string;
    occurredAt: string;
    actor: string;
    action: string;
    reason: string;
  }>(sql`
    select id, "occurredAt", actor, action, reason from (
      (select seq, id, occurred_at::text as "occurredAt", actor_name as actor, action, reason
         from coldoutbox.activity_events
        where workspace_id = ${workspaceId} and subject_id = ${leadId}
        order by seq desc limit 50)
      union all
      -- Bulk changes and stage removals: one workspace event, linked to each lead it changed.
      (select e.seq, e.id, e.occurred_at::text, e.actor_name, e.action, e.reason
         from coldoutbox.lead_activity la
         join coldoutbox.activity_events e on e.workspace_id = la.workspace_id and e.id = la.event_id
        where la.workspace_id = ${workspaceId} and la.lead_id = ${leadId}
        order by e.seq desc limit 50)
    ) h order by seq desc limit 50`);
  const domain = await tx.execute<DomainCheckView & Record<string, unknown>>(sql`
    select domain_state as "domainState", mail_route as "mailRoute", mx_hosts as "mxHosts", failure, method,
           checked_at::text as "checkedAt", expires_at::text as "expiresAt"
      from coldoutbox.domain_checks where workspace_id = ${workspaceId} and domain = ${lead.emailDomain}`);
  const companyGroup = await companyKeyOfLead(tx, workspaceId, leadId);
  const holds = await listHolds(tx, workspaceId, {
    targets: [
      { scope: 'lead', keys: [lead.emailHash] },
      { scope: 'company', keys: companyGroup ? [companyGroup] : [] },
    ],
    limit: 50,
  });
  const events = await listRecipientEvents(tx, workspaceId, { recipientHashes: [lead.emailHash], limit: 30 });
  return {
    lead,
    companyGroup,
    holds,
    events,
    domain: domain.rows[0] ?? null,
    lists: (
      await tx.execute<{ id: string; name: string }>(sql`
        select g.id, g.name from coldoutbox.list_members m
          join coldoutbox.lead_lists g on g.workspace_id = m.workspace_id and g.id = m.list_id
         where m.workspace_id = ${workspaceId} and m.lead_id = ${leadId} order by g.name_key`)
    ).rows,
    tags: tags.rows,
    sources: sources.rows,
    suppressions: suppressions.rows,
    colleagues: lead.companyKey ? (colleagues?.n ?? 0) : 0,
    possibleDuplicates: duplicates.rows.map((d) => ({
      id: d.id,
      email: d.email,
      fullName: d.full_name,
      reason: d.reason === 'linkedin' ? 'linkedin' : 'name_company',
    })),
    history: history.rows,
  };
}

export interface LeadFacets {
  active: number;
  /** The Archive: archived, not in the Recycle Bin. */
  archived: number;
  /** The Recycle Bin. */
  deleted: number;
  attention: Record<string, number>;
  prior: Record<string, number>;
  supplier: Record<string, number>;
  sources: { id: string; name: string; count: number }[];
  tags: { id: string; name: string; count: number }[];
  imports: { id: string; fileName: string; createdAt: string; status: string; count: number }[];
}

/** Counts for the sidebar. Archived leads are excluded from every count except `archived`. */
export async function leadFacets(tx: Transaction, workspaceId: string): Promise<LeadFacets> {
  const [base] = (
    await tx.execute<Record<string, number>>(sql`
      select count(*) filter (where archived_at is null)::int as active,
             count(*) filter (where archived_at is not null and deleted_at is null)::int as archived,
             count(*) filter (where deleted_at is not null)::int as deleted,
             count(*) filter (where archived_at is null and is_shared)::int as shared,
             count(*) filter (where archived_at is null and is_disposable)::int as disposable,
             count(*) filter (where archived_at is null and company_match = 'mismatch')::int as company_mismatch,
             count(*) filter (where archived_at is null and company_match = 'personal')::int as personal_address,
             count(*) filter (where archived_at is null and prior_state in ('unclear', 'contacted', 'replied', 'interested', 'bounced'))::int as prior_contact,
             count(*) filter (where archived_at is null and full_name is null and first_name is null and last_name is null)::int as no_name,
             count(*) filter (where archived_at is null and company is null and company_domain is null)::int as no_company,
             count(*) filter (where archived_at is null and exists (select 1 from coldoutbox.suppressions s
               where s.workspace_id = l.workspace_id and s.email_hash = l.email_hash and s.withdrawn_at is null))::int as do_not_contact,
             count(*) filter (where archived_at is null and ${ON_HOLD_SQL})::int as on_hold
        from coldoutbox.leads l where l.workspace_id = ${workspaceId}`)
  ).rows;
  const [domains] = (
    await tx.execute<{ problem: number; unchecked: number }>(sql`
      select count(*) filter (where d.domain_state = 'not_found' or d.mail_route in ('null_mx', 'none'))::int as problem,
             count(*) filter (where d.domain is null or d.failure is not null)::int as unchecked
        from coldoutbox.leads l
        left join coldoutbox.domain_checks d on d.workspace_id = l.workspace_id and d.domain = l.email_domain
       where l.workspace_id = ${workspaceId} and l.archived_at is null`)
  ).rows;
  const [dup] = (
    await tx.execute<{ n: number }>(sql`
      with li as (
        select linkedin_key from coldoutbox.leads where workspace_id = ${workspaceId} and linkedin_key is not null
         group by linkedin_key having count(*) > 1),
      nc as (
        select company_key, lower(full_name) as n from coldoutbox.leads
         where workspace_id = ${workspaceId} and full_name is not null and company_key is not null
         group by 1, 2 having count(*) > 1)
      select count(*)::int as n from coldoutbox.leads l
       where l.workspace_id = ${workspaceId} and l.archived_at is null
         and (l.linkedin_key in (select linkedin_key from li)
           or (l.company_key, lower(l.full_name)) in (select company_key, n from nc))`)
  ).rows;
  const supplierRows = await tx.execute<{ supplier_class: string; n: number }>(sql`
    select r.supplier_class, count(distinct r.lead_id)::int as n
      from coldoutbox.lead_source_rows r join coldoutbox.leads l on l.workspace_id = r.workspace_id and l.id = r.lead_id
     where r.workspace_id = ${workspaceId} and l.archived_at is null group by 1`);
  const [unverified] = (
    await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from coldoutbox.leads l
       where l.workspace_id = ${workspaceId} and l.archived_at is null and not exists (
         select 1 from coldoutbox.lead_source_rows r
          where r.workspace_id = l.workspace_id and r.lead_id = l.id and r.supplier_class <> 'none')`)
  ).rows;
  const [invalid] = (
    await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from coldoutbox.leads l
       where l.workspace_id = ${workspaceId} and l.archived_at is null and exists (
         select 1 from coldoutbox.lead_source_rows r
          where r.workspace_id = l.workspace_id and r.lead_id = l.id and r.supplier_class = 'invalid')`)
  ).rows;
  const priorRows = await tx.execute<{ prior_state: string; n: number }>(sql`
    select prior_state, count(*)::int as n from coldoutbox.leads
     where workspace_id = ${workspaceId} and archived_at is null group by 1`);
  const sources = await tx.execute<{ id: string; name: string; count: number }>(sql`
    select s.id, s.name, count(distinct l.id)::int as count
      from coldoutbox.sources s
      left join coldoutbox.lead_source_rows r on r.workspace_id = s.workspace_id and r.source_id = s.id
      left join coldoutbox.leads l on l.workspace_id = r.workspace_id and l.id = r.lead_id and l.archived_at is null
     where s.workspace_id = ${workspaceId}
     group by s.id, s.name order by lower(s.name)`);
  const tagRows = await tx.execute<{ id: string; name: string; count: number }>(sql`
    select t.id, t.name, count(l.id)::int as count
      from coldoutbox.tags t
      left join coldoutbox.lead_tags lt on lt.workspace_id = t.workspace_id and lt.tag_id = t.id
      left join coldoutbox.leads l on l.workspace_id = lt.workspace_id and l.id = lt.lead_id and l.archived_at is null
     where t.workspace_id = ${workspaceId}
     group by t.id, t.name order by t.name_key`);
  const importRowsResult = await tx.execute<{
    id: string;
    fileName: string;
    createdAt: string;
    status: string;
    count: number;
  }>(sql`
    select i.id, i.file_name as "fileName", i.created_at::text as "createdAt", i.status,
           (select count(distinct r.lead_id)::int from coldoutbox.lead_source_rows r
             where r.workspace_id = i.workspace_id and r.import_id = i.id) as count
      from coldoutbox.imports i
     where i.workspace_id = ${workspaceId} and i.status = 'completed'
     order by i.created_at desc limit 25`);
  const attention: Record<string, number> = {
    do_not_contact: base?.do_not_contact ?? 0,
    prior_contact: base?.prior_contact ?? 0,
    shared: base?.shared ?? 0,
    disposable: base?.disposable ?? 0,
    company_mismatch: base?.company_mismatch ?? 0,
    personal_address: base?.personal_address ?? 0,
    possible_duplicate: dup?.n ?? 0,
    supplier_invalid: invalid?.n ?? 0,
    supplier_unverified: unverified?.n ?? 0,
    no_name: base?.no_name ?? 0,
    no_company: base?.no_company ?? 0,
    domain_problem: domains?.problem ?? 0,
    domain_unchecked: domains?.unchecked ?? 0,
    on_hold: base?.on_hold ?? 0,
  };
  return {
    active: base?.active ?? 0,
    archived: base?.archived ?? 0,
    deleted: base?.deleted ?? 0,
    attention,
    prior: Object.fromEntries(priorRows.rows.map((r) => [r.prior_state, r.n])),
    supplier: Object.fromEntries(supplierRows.rows.map((r) => [r.supplier_class, r.n])),
    sources: sources.rows,
    tags: tagRows.rows,
    imports: importRowsResult.rows,
  };
}
