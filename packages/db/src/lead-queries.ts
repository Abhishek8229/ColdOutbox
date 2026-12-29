import { sql, type SQL } from 'drizzle-orm';
import { PRIORITY_LABELS, type Priority } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { COMPANY_GROUP } from './company-group.ts';

/**
 * Lead search, filters, sorting and counts. One filter builder serves the
 * table, the counts, bulk selections and exports, so what a person sees is
 * exactly what an action or export touches.
 */

export const LEAD_SORTS = [
  'created',
  'updated',
  'name',
  'email',
  'company',
  'title',
  'priority',
  'country',
  'domain',
  'stage',
] as const;
export type LeadSort = (typeof LEAD_SORTS)[number];

export const ATTENTION_FILTERS = [
  'do_not_contact',
  'prior_contact',
  'shared',
  'disposable',
  'company_mismatch',
  'personal_address',
  'possible_duplicate',
  'supplier_invalid',
  'supplier_unverified',
  'no_name',
  'no_company',
  'domain_problem',
  'domain_unchecked',
  'on_hold',
] as const;
export type AttentionFilter = (typeof ATTENTION_FILTERS)[number];

export interface LeadFilter {
  search?: string;
  /** exclude: active leads. only: the Archive. include: active and archived. deleted: the Recycle Bin. */
  archived?: 'exclude' | 'only' | 'include' | 'deleted';
  importIds?: string[];
  sourceIds?: string[];
  tagIds?: string[];
  untagged?: boolean;
  priorities?: Priority[];
  /** All of these must hold. */
  attention?: AttentionFilter[];
  /** Any of these supplier classes, on any of the lead's source rows. */
  supplier?: string[];
  prior?: string[];
  companyMatch?: string[];
  title?: string;
  company?: string;
  location?: string;
  countries?: string[];
  industries?: string[];
  categories?: string[];
  stageIds?: string[];
  /** Leads with no stage chosen yet. */
  noStage?: boolean;
  listIds?: string[];
  /** Leads first imported into one of these lists (their original source). */
  originListIds?: string[];
  /** Leads in one of these campaigns now. */
  campaignIds?: string[];
  /** Added by later stages' filters. */
  extra?: SQL[];
}

export interface LeadQuery extends LeadFilter {
  sort?: LeadSort;
  direction?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

const like = (value: string) => `%${value.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
const textArray = (values: readonly string[]): SQL => sql`${sql.param(values)}::text[]`;
const uuidArray = (values: readonly string[]): SQL => sql`${sql.param(values)}::uuid[]`;
const intArray = (values: readonly number[]): SQL => sql`${sql.param(values)}::int[]`;

/** An active hold on the lead or on its company group (an expired out-of-office hold no longer applies). */
export const ON_HOLD_SQL = sql`exists (select 1 from coldoutbox.protection_holds h
    where h.workspace_id = l.workspace_id and h.released_at is null
      and (h.reason <> 'out_of_office' or h.until_on is null or h.until_on >= current_date)
      and ((h.scope = 'lead' and h.target_key = l.email_hash) or (h.scope = 'company' and h.target_key = ${COMPANY_GROUP})))`;

const ATTENTION_SQL: Record<AttentionFilter, SQL> = {
  do_not_contact: sql`exists (select 1 from coldoutbox.suppressions s
    where s.workspace_id = l.workspace_id and s.email_hash = l.email_hash and s.withdrawn_at is null)`,
  prior_contact: sql`l.prior_state in ('unclear', 'contacted', 'replied', 'interested', 'bounced')`,
  shared: sql`l.is_shared`,
  disposable: sql`l.is_disposable`,
  company_mismatch: sql`l.company_match = 'mismatch'`,
  personal_address: sql`l.company_match = 'personal'`,
  possible_duplicate: sql`(
    (l.linkedin_key is not null and exists (select 1 from coldoutbox.leads o
      where o.workspace_id = l.workspace_id and o.linkedin_key = l.linkedin_key and o.id <> l.id))
    or (l.full_name is not null and l.company_key is not null and exists (select 1 from coldoutbox.leads o
      where o.workspace_id = l.workspace_id and o.company_key = l.company_key
        and lower(o.full_name) = lower(l.full_name) and o.id <> l.id)))`,
  supplier_invalid: sql`l.id in (select r.lead_id from coldoutbox.lead_source_rows r
    where r.workspace_id = l.workspace_id and r.supplier_class = 'invalid')`,
  supplier_unverified: sql`l.id not in (select r.lead_id from coldoutbox.lead_source_rows r
    where r.workspace_id = l.workspace_id and r.supplier_class <> 'none')`,
  no_name: sql`l.full_name is null and l.first_name is null and l.last_name is null`,
  no_company: sql`l.company is null and l.company_domain is null`,
  domain_problem: sql`exists (select 1 from coldoutbox.domain_checks d
    where d.workspace_id = l.workspace_id and d.domain = l.email_domain
      and (d.domain_state = 'not_found' or d.mail_route in ('null_mx', 'none')))`,
  domain_unchecked: sql`not exists (select 1 from coldoutbox.domain_checks d
    where d.workspace_id = l.workspace_id and d.domain = l.email_domain and d.failure is null)`,
  // S04: an active hold on the person (delivery, absence, possible stop request) or their company.
  on_hold: ON_HOLD_SQL,
};

/** The WHERE clause for a filter, always limited to one workspace. */
export function leadWhere(workspaceId: string, filter: LeadFilter): SQL {
  const parts: SQL[] = [sql`l.workspace_id = ${workspaceId}`];
  const archived = filter.archived ?? 'exclude';
  if (archived === 'exclude') parts.push(sql`l.archived_at is null`);
  if (archived === 'only') parts.push(sql`l.archived_at is not null and l.deleted_at is null`);
  if (archived === 'include') parts.push(sql`l.deleted_at is null`);
  if (archived === 'deleted') parts.push(sql`l.deleted_at is not null`);
  for (const word of (filter.search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
    parts.push(sql`l.search_text like ${like(word)}`);
  }
  if (filter.importIds?.length) {
    parts.push(sql`l.id in (select r.lead_id from coldoutbox.lead_source_rows r
      where r.workspace_id = ${workspaceId} and r.import_id = any(${uuidArray(filter.importIds)}))`);
  }
  if (filter.sourceIds?.length) {
    parts.push(sql`l.id in (select r.lead_id from coldoutbox.lead_source_rows r
      where r.workspace_id = ${workspaceId} and r.source_id = any(${uuidArray(filter.sourceIds)}))`);
  }
  if (filter.tagIds?.length) {
    parts.push(sql`l.id in (select t.lead_id from coldoutbox.lead_tags t
      where t.workspace_id = ${workspaceId} and t.tag_id = any(${uuidArray(filter.tagIds)}))`);
  }
  if (filter.untagged) {
    parts.push(
      sql`not exists (select 1 from coldoutbox.lead_tags t where t.workspace_id = l.workspace_id and t.lead_id = l.id)`,
    );
  }
  if (filter.priorities?.length) parts.push(sql`l.priority = any(${intArray(filter.priorities)})`);
  for (const a of filter.attention ?? []) parts.push(ATTENTION_SQL[a]);
  if (filter.supplier?.length) {
    parts.push(sql`l.id in (select r.lead_id from coldoutbox.lead_source_rows r
      where r.workspace_id = ${workspaceId} and r.supplier_class = any(${textArray(filter.supplier)}))`);
  }
  if (filter.prior?.length) parts.push(sql`l.prior_state = any(${textArray(filter.prior)})`);
  if (filter.companyMatch?.length) parts.push(sql`l.company_match = any(${textArray(filter.companyMatch)})`);
  if (filter.title?.trim()) parts.push(sql`lower(coalesce(l.title, '')) like ${like(filter.title.trim())}`);
  if (filter.company?.trim()) {
    parts.push(
      sql`lower(coalesce(l.company, '') || ' ' || coalesce(l.company_domain, '')) like ${like(filter.company.trim())}`,
    );
  }
  if (filter.location?.trim()) {
    parts.push(sql`lower(coalesce(l.location, '') || ' ' || coalesce(l.city, '') || ' ' || coalesce(l.region, '') || ' ' || coalesce(l.country, ''))
      like ${like(filter.location.trim())}`);
  }
  if (filter.countries?.length) {
    parts.push(sql`lower(coalesce(l.country, '')) = any(${textArray(filter.countries.map((c) => c.toLowerCase()))})`);
  }
  if (filter.industries?.length) {
    parts.push(sql`lower(coalesce(l.industry, '')) = any(${textArray(filter.industries.map((c) => c.toLowerCase()))})`);
  }
  if (filter.categories?.length) {
    parts.push(sql`lower(coalesce(l.category, '')) = any(${textArray(filter.categories.map((c) => c.toLowerCase()))})`);
  }
  if (filter.stageIds?.length || filter.noStage) {
    const options: SQL[] = [];
    if (filter.stageIds?.length) options.push(sql`l.stage_id = any(${uuidArray(filter.stageIds)})`);
    if (filter.noStage) options.push(sql`l.stage_id is null`);
    parts.push(sql`(${sql.join(options, sql` or `)})`);
  }
  if (filter.listIds?.length) {
    parts.push(sql`l.id in (select m.lead_id from coldoutbox.list_members m
      where m.workspace_id = ${workspaceId} and m.list_id = any(${uuidArray(filter.listIds)}))`);
  }
  if (filter.originListIds?.length) {
    parts.push(sql`l.first_import_id in (select i.id from coldoutbox.imports i
      where i.workspace_id = ${workspaceId} and i.options->'destination'->>'listId' = any(${textArray(filter.originListIds)}))`);
  }
  if (filter.campaignIds?.length) {
    parts.push(sql`l.id in (select e.lead_id from coldoutbox.campaign_enrollments e
      where e.workspace_id = ${workspaceId} and e.removed_at is null and e.campaign_id = any(${uuidArray(filter.campaignIds)}))`);
  }
  for (const extra of filter.extra ?? []) parts.push(extra);
  return sql.join(parts, sql` and `);
}

const ORDER: Record<LeadSort, string> = {
  created: 'l.created_at',
  updated: 'l.updated_at',
  name: 'lower(coalesce(l.full_name, l.first_name, l.email))',
  email: 'l.email_key',
  company: "lower(coalesce(l.company, l.company_domain, ''))",
  title: "lower(coalesce(l.title, ''))",
  priority: 'l.priority',
  stage:
    'coalesce((select s.position from coldoutbox.lead_stages s where s.workspace_id = l.workspace_id and s.id = l.stage_id), 0)',
  country: "lower(coalesce(l.country, ''))",
  domain: 'l.email_domain',
};

/** Newest, latest and highest first by default; names and text A to Z. */
export function defaultDirection(sort: LeadSort): 'asc' | 'desc' {
  return sort === 'created' || sort === 'updated' || sort === 'priority' ? 'desc' : 'asc';
}

export function leadOrder(sort: LeadSort = 'created', direction?: 'asc' | 'desc'): SQL {
  const dir = (direction ?? defaultDirection(sort)) === 'asc' ? 'asc' : 'desc';
  return sql.raw(`${ORDER[sort]} ${dir}, l.id ${dir}`);
}

export interface LeadListRow {
  id: string;
  email: string;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  title: string | null;
  company: string | null;
  company_domain: string | null;
  email_domain: string;
  location: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  industry: string | null;
  category: string | null;
  phone: string | null;
  linkedin_url: string | null;
  priority: number;
  is_shared: boolean;
  is_disposable: boolean;
  company_match: string;
  prior_state: string;
  prior_emails_sent: number | null;
  prior_initial_on: string | null;
  prior_follow_up_1_on: string | null;
  prior_follow_up_2_on: string | null;
  archived_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
  suppressed: boolean;
  on_hold: boolean;
  tags: string[] | null;
  sources: string[] | null;
  supplier: string | null;
  supplier_class: string | null;
  /** When the supplier says it checked; null means unknown (an import date is not a check date, 1.24). */
  supplier_checked_on: string | null;
  domain_state: string | null;
  mail_route: string | null;
  domain_checked_at: string | null;
  stage_id: string | null;
  stage: string | null;
  lists: string[] | null;
  /** How the lead first arrived: the import's destination (list or campaign) or file name. */
  origin_kind: 'list' | 'campaign' | 'file' | 'manual';
  origin_label: string | null;
  origin_import_id: string | null;
  /** Campaigns the lead is in now (not removed), by name. */
  campaigns: string[] | null;
}

/** Columns every list query returns. Later stages add their own (stage, lists, domain checks). */
export const LIST_COLUMNS = sql`
  l.id, l.email, l.full_name, l.first_name, l.last_name, l.title, l.company, l.company_domain, l.email_domain,
  l.location, l.city, l.region, l.country, l.industry, l.category, l.phone, l.linkedin_url, l.priority,
  l.is_shared, l.is_disposable, l.company_match, l.prior_state, l.prior_emails_sent,
  to_char(l.prior_initial_on, 'YYYY-MM-DD') as prior_initial_on,
  to_char(l.prior_follow_up_1_on, 'YYYY-MM-DD') as prior_follow_up_1_on,
  to_char(l.prior_follow_up_2_on, 'YYYY-MM-DD') as prior_follow_up_2_on,
  l.archived_at::text as archived_at, l.deleted_at::text as deleted_at, l.created_at::text as created_at, l.updated_at::text as updated_at, l.version,
  exists (select 1 from coldoutbox.suppressions s
    where s.workspace_id = l.workspace_id and s.email_hash = l.email_hash and s.withdrawn_at is null) as suppressed,
  ${ON_HOLD_SQL} as on_hold,
  (select array_agg(t.name order by t.name_key) from coldoutbox.lead_tags lt
     join coldoutbox.tags t on t.workspace_id = lt.workspace_id and t.id = lt.tag_id
    where lt.workspace_id = l.workspace_id and lt.lead_id = l.id) as tags,
  (select array_agg(distinct s.name) from coldoutbox.lead_source_rows r
     join coldoutbox.sources s on s.workspace_id = r.workspace_id and s.id = r.source_id
    where r.workspace_id = l.workspace_id and r.lead_id = l.id) as sources,
  (select r.supplier_label from coldoutbox.lead_source_rows r
    where r.workspace_id = l.workspace_id and r.lead_id = l.id and r.supplier_class <> 'none'
    order by r.added_at desc limit 1) as supplier,
  (select r.supplier_class from coldoutbox.lead_source_rows r
    where r.workspace_id = l.workspace_id and r.lead_id = l.id and r.supplier_class <> 'none'
    order by r.added_at desc limit 1) as supplier_class,
  (select to_char(r.supplier_checked_on, 'YYYY-MM-DD') from coldoutbox.lead_source_rows r
    where r.workspace_id = l.workspace_id and r.lead_id = l.id and r.supplier_class <> 'none'
    order by r.added_at desc limit 1) as supplier_checked_on,
  d.domain_state, d.mail_route, d.checked_at::text as domain_checked_at,
  l.stage_id, (select s.name from coldoutbox.lead_stages s where s.workspace_id = l.workspace_id and s.id = l.stage_id) as stage,
  (select array_agg(g.name order by g.name_key) from coldoutbox.list_members m
     join coldoutbox.lead_lists g on g.workspace_id = m.workspace_id and g.id = m.list_id
    where m.workspace_id = l.workspace_id and m.lead_id = l.id) as lists,
  case when l.first_import_id is null then 'manual'
       when fi.options->'destination'->>'listName' is not null then 'list'
       when fi.options->'destination'->>'campaignName' is not null then 'campaign'
       else 'file' end as origin_kind,
  coalesce(fi.options->'destination'->>'listName', fi.options->'destination'->>'campaignName', fi.file_name) as origin_label,
  l.first_import_id as origin_import_id,
  (select array_agg(c.name order by c.name) from coldoutbox.campaign_enrollments e
     join coldoutbox.campaigns c on c.workspace_id = e.workspace_id and c.id = e.campaign_id
    where e.workspace_id = l.workspace_id and e.lead_id = l.id and e.removed_at is null and c.deleted_at is null) as campaigns`;

export interface LeadPage {
  rows: LeadListRow[];
  total: number;
  page: number;
  pageSize: number;
}

export async function queryLeads(
  tx: Transaction,
  workspaceId: string,
  query: LeadQuery,
  columns: SQL = LIST_COLUMNS,
): Promise<LeadPage> {
  const pageSize = Math.min(Math.max(query.pageSize ?? 50, 1), 500);
  const where = leadWhere(workspaceId, query);
  const [count] = (
    await tx.execute<{ n: number }>(sql`select count(*)::int as n from coldoutbox.leads l where ${where}`)
  ).rows;
  const total = count?.n ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(query.page ?? 1, 1), lastPage);
  const rows = await tx.execute<LeadListRow & Record<string, unknown>>(sql`
    select ${columns} from coldoutbox.leads l
      left join coldoutbox.domain_checks d on d.workspace_id = l.workspace_id and d.domain = l.email_domain
      left join coldoutbox.imports fi on fi.workspace_id = l.workspace_id and fi.id = l.first_import_id
     where ${where}
     order by ${leadOrder(query.sort, query.direction)}
     limit ${pageSize} offset ${(page - 1) * pageSize}`);
  return { rows: rows.rows, total, page, pageSize };
}

/** IDs matching a filter, in display order, at most `limit` of them. */
export async function leadIdsMatching(
  tx: Transaction,
  workspaceId: string,
  filter: LeadFilter,
  limit: number,
): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    select l.id from coldoutbox.leads l where ${leadWhere(workspaceId, filter)}
     order by ${leadOrder()} limit ${limit}`);
  return rows.rows.map((r) => r.id);
}

export async function countLeads(tx: Transaction, workspaceId: string, filter: LeadFilter): Promise<number> {
  const [row] = (
    await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from coldoutbox.leads l where ${leadWhere(workspaceId, filter)}`,
    )
  ).rows;
  return row?.n ?? 0;
}

export const priorityLabel = (p: number): string => PRIORITY_LABELS[(p in PRIORITY_LABELS ? p : 0) as Priority];
