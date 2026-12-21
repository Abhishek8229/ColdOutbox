import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './client.ts';
import { COMPANY_GROUP } from './company-group.ts';
import { listHolds, listRecipientEvents, type HoldRow, type RecipientEventRow } from './protection.ts';
import { textArray } from './leads.ts';

/**
 * Company profiles (1.31): leads grouped by company, with their earlier
 * outreach, the conversations the person may read and the holds that apply.
 * Grouped by COMPANY_GROUP (company-group.ts).
 */
export { COMPANY_GROUP };

const like = (value: string) => `%${value.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
const uuidArray = (values: readonly string[]): SQL => sql`${sql.param(values)}::uuid[]`;

const SUPPRESSED = sql`exists (select 1 from coldoutbox.suppressions s
  where s.workspace_id = l.workspace_id and s.email_hash = l.email_hash and s.withdrawn_at is null)`;
const HELD = sql`exists (select 1 from coldoutbox.protection_holds h
  where h.workspace_id = l.workspace_id and h.scope = 'lead' and h.target_key = l.email_hash and h.released_at is null
    and (h.reason <> 'out_of_office' or h.until_on is null or h.until_on >= current_date))`;

export interface CompanySummaryRow {
  key: string;
  name: string | null;
  domain: string | null;
  contacts: number;
  archived: number;
  contactedBefore: number;
  doNotContact: number;
  heldContacts: number;
  companyHolds: number;
  lastContactOn: string | null;
  conversations: number;
}

export interface CompanyQuery {
  search?: string;
  held?: boolean;
  page: number;
  pageSize: number;
}

export async function listCompanies(
  tx: Transaction,
  workspaceId: string,
  readable: string[],
  q: CompanyQuery,
): Promise<{ rows: CompanySummaryRow[]; total: number }> {
  const search = (q.search ?? '').trim();
  const having: SQL[] = [];
  if (search) {
    having.push(sql`(g.key like ${like(search)} or bool_or(lower(coalesce(g.company, '')) like ${like(search)}))`);
  }
  if (q.held) having.push(sql`(max(g.company_holds) > 0 or count(*) filter (where g.held) > 0)`);
  const havingSql = having.length > 0 ? sql`having ${sql.join(having, sql` and `)}` : sql``;
  const grouped = sql`
    with g as (
      select ${COMPANY_GROUP} as key, l.company, l.company_domain, l.archived_at, l.prior_state, l.prior_last_contact_on,
             ${SUPPRESSED} as suppressed, ${HELD} as held,
             (select count(*)::int from coldoutbox.protection_holds h
               where h.workspace_id = l.workspace_id and h.scope = 'company' and h.target_key = ${COMPANY_GROUP}
                 and h.released_at is null) as company_holds
        from coldoutbox.leads l where l.workspace_id = ${workspaceId})
    select g.key,
           mode() within group (order by g.company) filter (where g.company is not null) as name,
           max(g.company_domain) as company_domain,
           count(*) filter (where g.archived_at is null)::int as contacts,
           count(*) filter (where g.archived_at is not null)::int as archived,
           count(*) filter (where g.prior_state <> 'none')::int as contacted_before,
           count(*) filter (where g.suppressed)::int as do_not_contact,
           count(*) filter (where g.held)::int as held_contacts,
           max(g.company_holds)::int as company_holds,
           to_char(max(g.prior_last_contact_on), 'YYYY-MM-DD') as last_contact_on
      from g where g.key is not null
     group by g.key ${havingSql}`;
  const [count] = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from (${grouped}) c`)).rows;
  const rows = await tx.execute<{
    key: string;
    name: string | null;
    company_domain: string | null;
    contacts: number;
    archived: number;
    contacted_before: number;
    do_not_contact: number;
    held_contacts: number;
    company_holds: number;
    last_contact_on: string | null;
  }>(sql`select * from (${grouped}) c
     order by (c.company_holds > 0 or c.held_contacts > 0) desc, c.contacts desc, c.key
     limit ${q.pageSize} offset ${(q.page - 1) * q.pageSize}`);
  const keys = rows.rows.map((r) => r.key);
  const conversations = new Map<string, number>();
  if (keys.length > 0 && readable.length > 0) {
    const conv = await tx.execute<{ key: string; n: number }>(sql`
      select ${COMPANY_GROUP} as key, count(distinct cl.conversation_id)::int as n
        from coldoutbox.leads l
        join coldoutbox.conversation_leads cl on cl.workspace_id = l.workspace_id and cl.lead_id = l.id
        join coldoutbox.mail_conversations c on c.workspace_id = cl.workspace_id and c.id = cl.conversation_id
       where l.workspace_id = ${workspaceId} and c.mailbox_id = any(${uuidArray(readable)}) and c.message_count > 0
         and ${COMPANY_GROUP} = any(${textArray(keys)})
       group by 1`);
    for (const r of conv.rows) conversations.set(r.key, r.n);
  }
  return {
    total: count?.n ?? 0,
    rows: rows.rows.map((r) => ({
      key: r.key,
      name: r.name,
      domain: r.key.startsWith('name:') ? r.company_domain : r.key,
      contacts: r.contacts,
      archived: r.archived,
      contactedBefore: r.contacted_before,
      doNotContact: r.do_not_contact,
      heldContacts: r.held_contacts,
      companyHolds: r.company_holds,
      lastContactOn: r.last_contact_on,
      conversations: conversations.get(r.key) ?? 0,
    })),
  };
}

export interface CompanyContactRow {
  id: string;
  email: string;
  emailHash: string;
  name: string | null;
  title: string | null;
  stage: string | null;
  priorState: string;
  priorLastContactOn: string | null;
  suppressed: boolean;
  held: boolean;
  archived: boolean;
  conversations: number;
  lastMessageAt: string | null;
}

export interface CompanyConversationRow {
  id: string;
  subject: string;
  mailboxEmail: string;
  lastMessageAt: string | null;
  messageCount: number;
  leadNames: string[];
}

export interface CompanyDetailRow {
  key: string;
  name: string | null;
  domain: string | null;
  contacts: CompanyContactRow[];
  conversations: CompanyConversationRow[];
  holds: HoldRow[];
  events: RecipientEventRow[];
}

export async function getCompany(
  tx: Transaction,
  workspaceId: string,
  key: string,
  readable: string[],
): Promise<CompanyDetailRow | null> {
  const readableSql = readable.length > 0 ? sql`c.mailbox_id = any(${uuidArray(readable)})` : sql`false`;
  const contacts = await tx.execute<{
    id: string;
    email: string;
    email_hash: string;
    name: string | null;
    title: string | null;
    company: string | null;
    company_domain: string | null;
    stage: string | null;
    prior_state: string;
    prior_last_contact_on: string | null;
    suppressed: boolean;
    held: boolean;
    archived: boolean;
    conversations: number;
    last_message_at: string | null;
  }>(sql`
    select l.id, l.email, l.email_hash,
           coalesce(l.full_name, nullif(concat_ws(' ', l.first_name, l.last_name), '')) as name,
           l.title, l.company, l.company_domain, st.name as stage, l.prior_state,
           to_char(l.prior_last_contact_on, 'YYYY-MM-DD') as prior_last_contact_on,
           ${SUPPRESSED} as suppressed, ${HELD} as held, l.archived_at is not null as archived,
           (select count(distinct c.id)::int from coldoutbox.conversation_leads cl
              join coldoutbox.mail_conversations c on c.workspace_id = cl.workspace_id and c.id = cl.conversation_id
             where cl.workspace_id = l.workspace_id and cl.lead_id = l.id and c.message_count > 0 and ${readableSql}) as conversations,
           (select max(c.last_message_at)::text from coldoutbox.conversation_leads cl
              join coldoutbox.mail_conversations c on c.workspace_id = cl.workspace_id and c.id = cl.conversation_id
             where cl.workspace_id = l.workspace_id and cl.lead_id = l.id and ${readableSql}) as last_message_at
      from coldoutbox.leads l
      left join coldoutbox.lead_stages st on st.workspace_id = l.workspace_id and st.id = l.stage_id
     where l.workspace_id = ${workspaceId} and ${COMPANY_GROUP} = ${key}
     order by l.archived_at is not null, coalesce(l.full_name, l.email)
     limit 500`);
  if (contacts.rows.length === 0) return null;
  const ids = contacts.rows.map((c) => c.id);
  const hashes = contacts.rows.map((c) => c.email_hash);
  const conversations =
    readable.length === 0
      ? { rows: [] }
      : await tx.execute<{
          id: string;
          subject: string;
          mailbox_email: string;
          last_message_at: string | null;
          message_count: number;
          lead_names: string[] | null;
        }>(sql`
          select c.id, c.subject, m.email as mailbox_email, c.last_message_at::text as last_message_at, c.message_count,
                 array_agg(distinct coalesce(l.full_name, l.email)) as lead_names
            from coldoutbox.conversation_leads cl
            join coldoutbox.mail_conversations c on c.workspace_id = cl.workspace_id and c.id = cl.conversation_id
            join coldoutbox.mailboxes m on m.workspace_id = c.workspace_id and m.id = c.mailbox_id
            join coldoutbox.leads l on l.workspace_id = cl.workspace_id and l.id = cl.lead_id
           where cl.workspace_id = ${workspaceId} and cl.lead_id = any(${uuidArray(ids)}) and ${readableSql}
             and c.message_count > 0
           group by c.id, c.subject, m.email, c.last_message_at, c.message_count
           order by c.last_message_at desc nulls last
           limit 50`);
  const holds = await listHolds(tx, workspaceId, {
    targets: [
      { scope: 'company', keys: [key] },
      { scope: 'lead', keys: hashes },
    ],
    limit: 100,
  });
  const events = await listRecipientEvents(tx, workspaceId, { recipientHashes: hashes, limit: 50 });
  const names = contacts.rows.map((c) => c.company).filter((n): n is string => !!n);
  const first = contacts.rows[0];
  return {
    key,
    name: names[0] ?? null,
    domain: key.startsWith('name:') ? (first?.company_domain ?? null) : key,
    contacts: contacts.rows.map((c) => ({
      id: c.id,
      email: c.email,
      emailHash: c.email_hash,
      name: c.name,
      title: c.title,
      stage: c.stage,
      priorState: c.prior_state,
      priorLastContactOn: c.prior_last_contact_on,
      suppressed: c.suppressed,
      held: c.held,
      archived: c.archived,
      conversations: c.conversations,
      lastMessageAt: c.last_message_at,
    })),
    conversations: conversations.rows.map((c) => ({
      id: c.id,
      subject: c.subject,
      mailboxEmail: c.mailbox_email,
      lastMessageAt: c.last_message_at,
      messageCount: c.message_count,
      leadNames: c.lead_names ?? [],
    })),
    holds,
    events,
  };
}

/** The company group key of one lead, computed the same way as the list. */
export async function companyKeyOfLead(tx: Transaction, workspaceId: string, leadId: string): Promise<string | null> {
  const [row] = (
    await tx.execute<{ key: string | null }>(sql`
      select ${COMPANY_GROUP} as key from coldoutbox.leads l where l.workspace_id = ${workspaceId} and l.id = ${leadId}`)
  ).rows;
  return row?.key ?? null;
}

/** Whether a company group has any lead in this workspace. */
export async function companyExists(tx: Transaction, workspaceId: string, key: string): Promise<boolean> {
  const rows = await tx.execute(sql`
    select 1 from coldoutbox.leads l where l.workspace_id = ${workspaceId} and ${COMPANY_GROUP} = ${key} limit 1`);
  return rows.rows.length > 0;
}
