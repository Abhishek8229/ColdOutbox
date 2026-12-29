import { sql } from 'drizzle-orm';
import {
  classifyOutreach,
  type OtherCampaignFact,
  type OutreachCategory,
  type OutreachFacts,
  type OutreachFlag,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';

/**
 * Workspace-wide outreach history for many people at once (final revamp):
 * three bulk queries per 5,000 people, whatever the number. Sending history is
 * matched by the address hash, so it survives a lead being deleted and
 * imported again. Campaign membership (enrollments) and sending (intents
 * handed to a provider) are read separately and never confused.
 */

export interface LastContact {
  at: string;
  campaignId: string | null;
  campaignName: string | null;
  mailboxEmail: string;
  /** accepted, sent or unknown (handed over, outcome unclear). */
  status: string;
}

export interface OutreachHistoryRow {
  leadId: string;
  email: string;
  name: string | null;
  company: string | null;
  category: OutreachCategory;
  flags: OutreachFlag[];
  campaigns: OtherCampaignFact[];
  sentCount: number;
  lastContact: LastContact | null;
  priorLastContactOn: string | null;
}

const CHUNK = 5000;
const uuidArray = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;
const textArray = (values: readonly string[]) => sql`${sql.param(values)}::text[]`;

export async function outreachHistory(
  tx: Transaction,
  workspaceId: string,
  leadIds: readonly string[],
  currentCampaignId: string | null,
): Promise<OutreachHistoryRow[]> {
  const out: OutreachHistoryRow[] = [];
  const ids = [...new Set(leadIds)];
  for (let i = 0; i < ids.length; i += CHUNK)
    out.push(...(await chunk(tx, workspaceId, ids.slice(i, i + CHUNK), currentCampaignId)));
  return out;
}

async function chunk(
  tx: Transaction,
  workspaceId: string,
  ids: string[],
  current: string | null,
): Promise<OutreachHistoryRow[]> {
  if (ids.length === 0) return [];
  const leads = await tx.execute<{
    id: string;
    email: string;
    email_hash: string;
    name: string | null;
    company: string | null;
    prior_state: string;
    prior_last: string | null;
    archived: boolean;
    suppression: OutreachFacts['suppression'];
    conversation: boolean;
    report: boolean;
    in_current: boolean;
  }>(sql`
    select l.id, l.email, l.email_hash,
           coalesce(l.full_name, nullif(trim(concat_ws(' ', l.first_name, l.last_name)), '')) as name,
           l.company, l.prior_state, to_char(l.prior_last_contact_on, 'YYYY-MM-DD') as prior_last,
           l.archived_at is not null as archived,
           (select s.reason from coldoutbox.suppressions s
             where s.workspace_id = l.workspace_id and s.email_hash = l.email_hash and s.withdrawn_at is null
             limit 1) as suppression,
           exists (select 1 from coldoutbox.conversation_leads cl
             where cl.workspace_id = l.workspace_id and cl.lead_id = l.id) as conversation,
           exists (select 1 from coldoutbox.recipient_events re
             where re.workspace_id = l.workspace_id and re.recipient_hash = l.email_hash
               and re.kind = 'delivery_failure') as report,
           ${
             current
               ? sql`exists (select 1 from coldoutbox.campaign_enrollments e
                  where e.workspace_id = l.workspace_id and e.campaign_id = ${current} and e.lead_id = l.id
                    and e.removed_at is null)`
               : sql`false`
           } as in_current
      from coldoutbox.leads l
     where l.workspace_id = ${workspaceId} and l.id = any(${uuidArray(ids)})`);
  const memberships = await tx.execute<{
    lead_id: string;
    id: string;
    name: string;
    status: 'draft' | 'archived';
    run_state: string;
  }>(sql`
    select e.lead_id, c.id, c.name, c.status, c.run_state
      from coldoutbox.campaign_enrollments e
      join coldoutbox.campaigns c on c.workspace_id = e.workspace_id and c.id = e.campaign_id
     where e.workspace_id = ${workspaceId} and e.lead_id = any(${uuidArray(ids)}) and e.removed_at is null
       and c.deleted_at is null
       ${current ? sql`and e.campaign_id <> ${current}` : sql``}`);
  const hashes = leads.rows.map((l) => l.email_hash);
  const sends = await tx.execute<{
    email_hash: string;
    campaign_id: string | null;
    campaign_name: string | null;
    sender_email: string;
    status: string;
    at: string;
  }>(sql`
    select i.email_hash, i.campaign_id, c.name as campaign_name, i.sender_email, i.status,
           coalesce(i.sent_at, i.accepted_at, i.submitted_at, i.updated_at)::text as at
      from coldoutbox.send_intents i
      left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
     where i.workspace_id = ${workspaceId} and i.email_hash = any(${textArray(hashes)})
       and i.kind in ('campaign', 'reply', 'manual') and i.status in ('accepted', 'sent', 'unknown')`);

  const byLead = new Map<string, typeof memberships.rows>();
  for (const m of memberships.rows) byLead.set(m.lead_id, [...(byLead.get(m.lead_id) ?? []), m]);
  const sendsByHash = new Map<string, typeof sends.rows>();
  for (const s of sends.rows) sendsByHash.set(s.email_hash, [...(sendsByHash.get(s.email_hash) ?? []), s]);

  return leads.rows.map((l) => {
    const own = sendsByHash.get(l.email_hash) ?? [];
    const campaigns: OtherCampaignFact[] = (byLead.get(l.id) ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      status: m.status,
      runState: m.run_state,
      sent: own.filter((s) => s.campaign_id === m.id).length,
    }));
    const latest = [...own].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    const decision = classifyOutreach({
      suppression: l.suppression,
      archived: l.archived,
      priorState: l.prior_state,
      existingConversation: l.conversation,
      deliveryReport: l.report,
      inCurrentAudience: l.in_current,
      campaigns,
      sentCount: own.length,
    });
    return {
      leadId: l.id,
      email: l.email,
      name: l.name,
      company: l.company,
      category: decision.category,
      flags: decision.flags,
      campaigns,
      sentCount: own.length,
      lastContact: latest
        ? {
            at: new Date(latest.at).toISOString(),
            campaignId: latest.campaign_id,
            campaignName: latest.campaign_name,
            mailboxEmail: latest.sender_email,
            status: latest.status,
          }
        : null,
      priorLastContactOn: l.prior_last,
    };
  });
}

/** Leads an import created or matched, from the permanent source evidence (staged rows are purged later). */
export async function importLeadIds(tx: Transaction, workspaceId: string, importId: string): Promise<string[]> {
  const rows = await tx.execute<{ lead_id: string }>(sql`
    select distinct r.lead_id from coldoutbox.lead_source_rows r
      join coldoutbox.leads l on l.workspace_id = r.workspace_id and l.id = r.lead_id
     where r.workspace_id = ${workspaceId} and r.import_id = ${importId}
     limit 100001`);
  return rows.rows.map((r) => r.lead_id);
}

/** The given leads that exist in this workspace, archived ones included (they are reported as blocked). */
export async function workspaceLeadIds(
  tx: Transaction,
  workspaceId: string,
  leadIds: readonly string[],
): Promise<string[]> {
  if (leadIds.length === 0) return [];
  const rows = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.leads where workspace_id = ${workspaceId} and id = any(${uuidArray(leadIds)})`);
  return rows.rows.map((r) => r.id);
}
