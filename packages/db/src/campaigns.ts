import { sql } from 'drizzle-orm';
import type { ApprovalMode, PermissionBasis, SequenceStep, ShareFacts } from '@coldoutbox/core';
import { LIST_FRESHNESS_DAYS, balancedAssignment } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { COMPANY_GROUP } from './company-group.ts';
import { textArray } from './leads.ts';

/**
 * S05 campaign storage: drafts, revisions, enrollments, hand edits, approval
 * decisions, warning acknowledgments and permission evidence. Callers run
 * inside withDbContext() with the workspace set; every query also names the
 * workspace. Nothing here creates send work, reserves capacity or touches a
 * sending counter: none exists before S06.
 */

const uuidArray = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;
const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));

/**
 * Make the rest of this transaction read-only. The database then refuses any
 * write, so a forecast cannot create work, reserve capacity or change a
 * counter even by mistake.
 */
export async function readOnlyFromHere(tx: Transaction): Promise<void> {
  await tx.execute(sql`set local transaction_read_only = on`);
}

export interface CampaignMarks {
  initial?: number;
  follow_up_1?: number;
  follow_up_2?: number;
  plan?: number;
  reset?: number;
}

export interface CampaignRow {
  id: string;
  workspaceId: string;
  name: string;
  status: 'draft' | 'archived';
  approvalMode: ApprovalMode;
  settings: Record<string, unknown>;
  revision: number;
  changeSeq: number;
  marks: CampaignMarks;
  audienceCount: number;
  createdAt: string;
  createdByName: string | null;
  updatedAt: string;
  updatedByName: string | null;
  archivedAt: string | null;
  /** S06 sending state. */
  runState: RunState;
  launchedAt: string | null;
  pausedAt: string | null;
  pauseReason: 'manual' | 'safety' | null;
  safetyEvidence: Record<string, unknown> | null;
  gradualFrozenAt: string | null;
}

export type RunState = 'not_launched' | 'running' | 'paused' | 'cancelled' | 'completed';

type CampaignDbRow = {
  id: string;
  workspace_id: string;
  name: string;
  status: 'draft' | 'archived';
  approval_mode: ApprovalMode;
  settings: Record<string, unknown>;
  revision: number;
  change_seq: string | number;
  marks: CampaignMarks;
  audience_count: number;
  created_at: string;
  created_by_name: string | null;
  updated_at: string;
  updated_by_name: string | null;
  archived_at: string | null;
  run_state: RunState;
  launched_at: string | null;
  paused_at: string | null;
  pause_reason: 'manual' | 'safety' | null;
  safety_evidence: Record<string, unknown> | null;
  gradual_frozen_at: string | null;
};

const toCampaign = (r: CampaignDbRow): CampaignRow => ({
  id: r.id,
  workspaceId: r.workspace_id,
  name: r.name,
  status: r.status,
  approvalMode: r.approval_mode,
  settings: r.settings,
  revision: r.revision,
  changeSeq: num(r.change_seq),
  marks: r.marks,
  audienceCount: r.audience_count,
  createdAt: r.created_at,
  createdByName: r.created_by_name,
  updatedAt: r.updated_at,
  updatedByName: r.updated_by_name,
  archivedAt: r.archived_at,
  runState: r.run_state,
  launchedAt: r.launched_at,
  pausedAt: r.paused_at,
  pauseReason: r.pause_reason,
  safetyEvidence: r.safety_evidence,
  gradualFrozenAt: r.gradual_frozen_at,
});

const CAMPAIGN_COLUMNS = sql`c.id, c.workspace_id, c.name, c.status, c.approval_mode, c.settings, c.revision, c.change_seq,
  c.marks, c.audience_count, c.created_at::text as created_at, cu.display_name as created_by_name,
  c.updated_at::text as updated_at, uu.display_name as updated_by_name, c.archived_at::text as archived_at,
  c.run_state, c.launched_at::text as launched_at, c.paused_at::text as paused_at, c.pause_reason, c.safety_evidence,
  c.gradual_frozen_at::text as gradual_frozen_at`;

export async function getCampaign(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  options: { lock?: boolean } = {},
): Promise<CampaignRow | null> {
  if (options.lock) {
    // Lock first, without joins, so concurrent changes to one campaign queue behind each other.
    const locked = await tx.execute(sql`
      select 1 from coldoutbox.campaigns where workspace_id = ${workspaceId} and id = ${campaignId} and deleted_at is null for update`);
    if (locked.rows.length === 0) return null;
  }
  const rows = await tx.execute<CampaignDbRow>(sql`
    select ${CAMPAIGN_COLUMNS}
      from coldoutbox.campaigns c
      left join coldoutbox.users cu on cu.id = c.created_by
      left join coldoutbox.users uu on uu.id = c.updated_by
     where c.workspace_id = ${workspaceId} and c.id = ${campaignId} and c.deleted_at is null`);
  const row = rows.rows[0];
  return row ? toCampaign(row) : null;
}

export async function listCampaigns(tx: Transaction, workspaceId: string, archived: boolean): Promise<CampaignRow[]> {
  const rows = await tx.execute<CampaignDbRow>(sql`
    select ${CAMPAIGN_COLUMNS}
      from coldoutbox.campaigns c
      left join coldoutbox.users cu on cu.id = c.created_by
      left join coldoutbox.users uu on uu.id = c.updated_by
     where c.workspace_id = ${workspaceId} and c.status = ${archived ? 'archived' : 'draft'} and c.deleted_at is null
     order by c.updated_at desc, c.id
     limit 200`);
  return rows.rows.map(toCampaign);
}

export async function insertCampaign(
  tx: Transaction,
  input: {
    workspaceId: string;
    name: string;
    settings: Record<string, unknown>;
    userId: string;
    /** Final revamp: chosen in the creation dialog. Individual approval unless another is chosen. */
    approvalMode?: ApprovalMode;
  },
): Promise<string> {
  const mode = input.approvalMode ?? 'individual';
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.campaigns (workspace_id, name, settings, created_by, updated_by, approval_mode, marks)
    values (${input.workspaceId}, ${input.name}, ${JSON.stringify(input.settings)}::jsonb, ${input.userId}, ${input.userId}, ${mode},
            '{"initial":1,"follow_up_1":1,"follow_up_2":1,"plan":1,"reset":1}'::jsonb)
    returning id`);
  const id = rows.rows[0]?.id;
  if (!id) throw new Error('campaign was not written');
  await insertRevision(tx, {
    workspaceId: input.workspaceId,
    campaignId: id,
    revision: 1,
    name: input.name,
    mode,
    settings: input.settings,
    audienceCount: 0,
    changeSeq: 1,
    changed: ['details'],
    userId: input.userId,
  });
  return id;
}

async function insertRevision(
  tx: Transaction,
  r: {
    workspaceId: string;
    campaignId: string;
    revision: number;
    name: string;
    mode: ApprovalMode;
    settings: Record<string, unknown>;
    audienceCount: number;
    changeSeq: number;
    changed: string[];
    userId: string;
  },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.campaign_revisions
      (workspace_id, campaign_id, revision, name, approval_mode, settings, audience_count, change_seq, changed, created_by)
    values (${r.workspaceId}, ${r.campaignId}, ${r.revision}, ${r.name}, ${r.mode}, ${JSON.stringify(r.settings)}::jsonb,
            ${r.audienceCount}, ${r.changeSeq}, ${JSON.stringify(r.changed)}::jsonb, ${r.userId})`);
}

/**
 * Save a new revision. `bump` advances the change counter (anything that can
 * alter a message or the plan), and `marks` records that counter value for
 * the steps, plan or mode that changed. The caller holds the campaign lock.
 */
export async function saveRevision(
  tx: Transaction,
  input: {
    campaign: CampaignRow;
    name: string;
    mode: ApprovalMode;
    settings: Record<string, unknown>;
    changed: string[];
    bump: boolean;
    markKeys: (keyof CampaignMarks)[];
    userId: string;
    audienceCount?: number;
  },
): Promise<{ revision: number; changeSeq: number }> {
  const c = input.campaign;
  const changeSeq = input.bump ? c.changeSeq + 1 : c.changeSeq;
  const marks: CampaignMarks = { ...c.marks };
  for (const k of input.markKeys) marks[k] = changeSeq;
  const revision = c.revision + 1;
  const audienceCount = input.audienceCount ?? c.audienceCount;
  await tx.execute(sql`
    update coldoutbox.campaigns
       set name = ${input.name}, approval_mode = ${input.mode}, settings = ${JSON.stringify(input.settings)}::jsonb,
           revision = ${revision}, change_seq = ${changeSeq}, marks = ${JSON.stringify(marks)}::jsonb,
           audience_count = ${audienceCount}, updated_by = ${input.userId}, updated_at = now()
     where workspace_id = ${c.workspaceId} and id = ${c.id}`);
  await insertRevision(tx, {
    workspaceId: c.workspaceId,
    campaignId: c.id,
    revision,
    name: input.name,
    mode: input.mode,
    settings: input.settings,
    audienceCount,
    changeSeq,
    changed: input.changed,
    userId: input.userId,
  });
  return { revision, changeSeq };
}

/** Advance the change counter without a new revision (a hand edit of one draft). Returns the new value. */
export async function bumpChangeSeq(tx: Transaction, campaign: CampaignRow, userId: string): Promise<number> {
  const rows = await tx.execute<{ change_seq: string }>(sql`
    update coldoutbox.campaigns set change_seq = change_seq + 1, updated_by = ${userId}, updated_at = now()
     where workspace_id = ${campaign.workspaceId} and id = ${campaign.id}
     returning change_seq::text`);
  return num(rows.rows[0]?.change_seq);
}

export async function setCampaignStatus(
  tx: Transaction,
  campaign: CampaignRow,
  status: 'draft' | 'archived',
  userId: string,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.campaigns
       set status = ${status}, archived_at = ${status === 'archived' ? sql`now()` : sql`null`},
           change_seq = change_seq + 1, marks = jsonb_set(marks, '{plan}', to_jsonb(change_seq + 1)),
           updated_by = ${userId}, updated_at = now()
     where workspace_id = ${campaign.workspaceId} and id = ${campaign.id}`);
}

/**
 * Delete a campaign for good, as far as people can see. The row stays, archived and marked deleted,
 * so its sent messages, outreach history, replies and suppression records keep their campaign; it is
 * hidden from every list and lookup and can never send again. The caller holds the campaign lock and
 * has already cancelled its open steps. Approvals stop counting, as with archiving.
 */
export async function markCampaignDeleted(tx: Transaction, campaign: CampaignRow, userId: string): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.campaigns
       set status = 'archived', archived_at = coalesce(archived_at, now()), deleted_at = now(), deleted_by = ${userId},
           change_seq = change_seq + 1, marks = jsonb_set(marks, '{plan}', to_jsonb(change_seq + 1)),
           updated_by = ${userId}, updated_at = now()
     where workspace_id = ${campaign.workspaceId} and id = ${campaign.id} and deleted_at is null`);
}

export interface RevisionRow {
  revision: number;
  name: string;
  approvalMode: ApprovalMode;
  audienceCount: number;
  changed: string[];
  createdAt: string;
  createdByName: string | null;
}

export async function listRevisions(tx: Transaction, workspaceId: string, campaignId: string): Promise<RevisionRow[]> {
  const rows = await tx.execute<{
    revision: number;
    name: string;
    approval_mode: ApprovalMode;
    audience_count: number;
    changed: string[];
    created_at: string;
    created_by_name: string | null;
  }>(sql`
    select r.revision, r.name, r.approval_mode, r.audience_count, r.changed, r.created_at::text as created_at,
           u.display_name as created_by_name
      from coldoutbox.campaign_revisions r left join coldoutbox.users u on u.id = r.created_by
     where r.workspace_id = ${workspaceId} and r.campaign_id = ${campaignId}
     order by r.revision desc limit 50`);
  return rows.rows.map((r) => ({
    revision: r.revision,
    name: r.name,
    approvalMode: r.approval_mode,
    audienceCount: r.audience_count,
    changed: r.changed,
    createdAt: r.created_at,
    createdByName: r.created_by_name,
  }));
}

// ---------------------------------------------------------------------------
// Audience
// ---------------------------------------------------------------------------

/** Active (not archived) members of the given lists, once each. */
export async function listMemberIds(tx: Transaction, workspaceId: string, listIds: string[]): Promise<string[]> {
  if (listIds.length === 0) return [];
  const rows = await tx.execute<{ lead_id: string }>(sql`
    select distinct m.lead_id from coldoutbox.list_members m
      join coldoutbox.leads l on l.workspace_id = m.workspace_id and l.id = m.lead_id
     where m.workspace_id = ${workspaceId} and m.list_id = any(${uuidArray(listIds)}) and l.archived_at is null
     limit 25001`);
  return rows.rows.map((r) => r.lead_id);
}

export async function existingListIds(tx: Transaction, workspaceId: string, listIds: string[]): Promise<string[]> {
  if (listIds.length === 0) return [];
  const rows = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.lead_lists where workspace_id = ${workspaceId} and id = any(${uuidArray(listIds)})`);
  return rows.rows.map((r) => r.id);
}

export async function existingLeadIds(tx: Transaction, workspaceId: string, leadIds: string[]): Promise<string[]> {
  if (leadIds.length === 0) return [];
  const rows = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.leads
     where workspace_id = ${workspaceId} and id = any(${uuidArray(leadIds)}) and archived_at is null`);
  return rows.rows.map((r) => r.id);
}

export interface EnrollmentRow {
  leadId: string;
  source: 'list' | 'manual';
}

export async function activeEnrollments(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<EnrollmentRow[]> {
  const rows = await tx.execute<{ lead_id: string; source: 'list' | 'manual' }>(sql`
    select lead_id, source from coldoutbox.campaign_enrollments
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and removed_at is null`);
  return rows.rows.map((r) => ({ leadId: r.lead_id, source: r.source }));
}

/**
 * Add people (or bring back removed ones) at change counter `seq`. A person
 * already in the campaign is never added twice: the primary key is the
 * campaign and lead.
 */
export async function enroll(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    leadIds: string[];
    source: 'list' | 'manual';
    seq: number;
    userId: string;
  },
): Promise<number> {
  let added = 0;
  for (let i = 0; i < input.leadIds.length; i += 2000) {
    const chunk = input.leadIds.slice(i, i + 2000);
    const res = await tx.execute(sql`
      insert into coldoutbox.campaign_enrollments (workspace_id, campaign_id, lead_id, source, added_seq, added_by)
      select ${input.workspaceId}, ${input.campaignId}, x, ${input.source}, ${input.seq}, ${input.userId}
        from unnest(${uuidArray(chunk)}) as x
      on conflict (campaign_id, lead_id) do update
         set removed_at = null, removed_by = null, added_seq = excluded.added_seq, added_by = excluded.added_by,
             added_at = now(), source = excluded.source
       where coldoutbox.campaign_enrollments.removed_at is not null`);
    added += res.rowCount ?? 0;
  }
  return added;
}

export async function unenroll(
  tx: Transaction,
  input: { workspaceId: string; campaignId: string; leadIds: string[]; userId: string },
): Promise<number> {
  if (input.leadIds.length === 0) return 0;
  let removed = 0;
  for (let i = 0; i < input.leadIds.length; i += 2000) {
    const res = await tx.execute(sql`
      update coldoutbox.campaign_enrollments set removed_at = now(), removed_by = ${input.userId}
       where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId}
         and lead_id = any(${uuidArray(input.leadIds.slice(i, i + 2000))}) and removed_at is null`);
    removed += res.rowCount ?? 0;
  }
  return removed;
}

export async function countEnrolled(tx: Transaction, workspaceId: string, campaignId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.campaign_enrollments
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and removed_at is null`);
  return rows.rows[0]?.n ?? 0;
}

/** A fingerprint source of the audience: every active lead ID with the counter value it joined at. */
export async function audienceDigestSource(tx: Transaction, workspaceId: string, campaignId: string): Promise<string> {
  const rows = await tx.execute<{ digest: string | null }>(sql`
    select md5(string_agg(lead_id::text || ':' || added_seq::text, ',' order by lead_id)) as digest
      from coldoutbox.campaign_enrollments
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and removed_at is null`);
  return rows.rows[0]?.digest ?? 'empty';
}

// ---------------------------------------------------------------------------
// Recipients with every fact the checks need, in one query
// ---------------------------------------------------------------------------

/** The facts templates and writers may use about one recipient (see share.ts for what an AI may see). */
export function recipientFactsOf(row: RecipientRow): ShareFacts {
  return {
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    fullName: row.fullName,
    title: row.title,
    company: row.company,
    companyDomain: row.companyDomain,
    website: row.website,
    city: row.city,
    region: row.region,
    country: row.country,
    location: row.location,
    industry: row.industry,
    category: row.category,
    companySize: row.companySize,
    linkedinUrl: row.linkedinUrl,
    custom: row.customFields,
  };
}

export interface RecipientRow {
  leadId: string;
  email: string;
  emailHash: string;
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
  title: string | null;
  company: string | null;
  companyDomain: string | null;
  website: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  location: string | null;
  industry: string | null;
  category: string | null;
  companySize: string | null;
  linkedinUrl: string | null;
  customFields: Record<string, string>;
  linkedinKey: string | null;
  companyKey: string | null;
  companyGroup: string | null;
  addedSeq: number;
  source: 'list' | 'manual';
  archived: boolean;
  suppressed: boolean;
  priorState: string;
  shared: boolean;
  disposable: boolean;
  personal: boolean;
  domainProblem: boolean;
  domainChecked: boolean;
  recipientHold: boolean;
  companyHold: boolean;
  existingConversation: boolean;
  otherCampaign: boolean;
  previousFailure: boolean;
  freshness: 'stale' | 'unknown' | null;
  permission: 'valid' | 'expired' | 'none';
  /** No current evidence, and an earlier entry was withdrawn: only a deliberate single decision records again. */
  permissionWithdrawn: boolean;
}

const ACTIVE_HOLD = sql`h.released_at is null and (h.reason <> 'out_of_office' or h.until_on is null or h.until_on >= current_date)`;

/**
 * The mailbox of each person who already has a message in the campaign (any step, any state): their
 * assignment is fixed for good, so follow-ups, resumed steps and later checks keep that mailbox.
 */
export async function assignedMailboxes(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  leadIds?: string[],
): Promise<Map<string, string>> {
  const only = leadIds ? sql`and i.lead_id = any(${uuidArray(leadIds)})` : sql``;
  const rows = await tx.execute<{ lead_id: string; mailbox_id: string }>(sql`
    select distinct on (i.lead_id) i.lead_id, i.mailbox_id
      from coldoutbox.send_intents i
     where i.workspace_id = ${workspaceId} and i.campaign_id = ${campaignId} and i.kind = 'campaign'
       and i.lead_id is not null ${only}
     order by i.lead_id, (i.step = 'initial') desc, i.id`);
  return new Map(rows.rows.map((r) => [r.lead_id, r.mailbox_id]));
}

/**
 * Who sends to whom: an index into `mailboxIds` for each person in `wanted` (default: the whole audience).
 * People with a campaign message keep its mailbox; the rest get the stable equal assignment over the
 * whole audience (counts differ by at most one), so a subset gets exactly what the full evaluation gives.
 */
export async function senderAssignment(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  mailboxIds: readonly string[],
  options: { wanted?: string[]; audience?: string[] } = {},
): Promise<Map<string, number>> {
  if (options.wanted) {
    // The worker checks one person just before sending: their message already fixes the mailbox.
    const own = await assignedMailboxes(tx, workspaceId, campaignId, options.wanted);
    if (options.wanted.every((id) => own.has(id))) {
      const index = new Map(mailboxIds.map((id, i) => [id, i]));
      return new Map(options.wanted.map((id) => [id, index.get(own.get(id) ?? '') ?? -1]));
    }
  }
  const audience = options.audience ?? (await campaignRecipientIds(tx, workspaceId, campaignId));
  const pinned = await assignedMailboxes(tx, workspaceId, campaignId);
  return balancedAssignment(campaignId, audience, mailboxIds, pinned);
}

/**
 * The lead IDs campaignRecipients returns (same people, order and bound), without the facts: enough to
 * show how they are assigned to sending mailboxes.
 */
export async function campaignRecipientIds(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<string[]> {
  const rows = await tx.execute<{ lead_id: string }>(sql`
    select e.lead_id
      from coldoutbox.campaign_enrollments e
      join coldoutbox.leads l on l.workspace_id = e.workspace_id and l.id = e.lead_id
     where e.workspace_id = ${workspaceId} and e.campaign_id = ${campaignId} and e.removed_at is null
     order by e.added_seq, e.lead_id
     limit 25000`);
  return rows.rows.map((r) => r.lead_id);
}

/**
 * The steps of a campaign confirmed in the Sent folder, and when. `open` says the person still has an unsent,
 * uncancelled step: their sequence is under way.
 */
export async function sentSteps(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<{ leadId: string; step: SequenceStep; sentAt: Date; open: boolean }[]> {
  const rows = await tx.execute<{ lead_id: string; step: SequenceStep; sent_at: string; open: boolean }>(sql`
    select s.lead_id, s.step, s.sent_at::text as sent_at,
           exists (select 1 from coldoutbox.send_intents o
             where o.workspace_id = s.workspace_id and o.campaign_id = s.campaign_id and o.lead_id = s.lead_id
               and o.status in ('waiting', 'scheduled', 'held')) as open
      from coldoutbox.send_intents s
     where s.workspace_id = ${workspaceId} and s.campaign_id = ${campaignId} and s.status = 'sent'
       and s.lead_id is not null and s.step is not null`);
  return rows.rows.map((r) => ({ leadId: r.lead_id, step: r.step, sentAt: new Date(r.sent_at), open: r.open }));
}

/**
 * Every active person in a campaign, in the order they joined, with the facts
 * the pre-launch checks use. Bounded by the audience limit; every fact is an
 * indexed lookup in the same workspace.
 */
export async function campaignRecipients(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  options: { leadIds?: string[] } = {},
): Promise<RecipientRow[]> {
  const only = options.leadIds ? sql`and e.lead_id = any(${uuidArray(options.leadIds)})` : sql``;
  // At 12,000 people the estimated cost of the per-person checks makes PostgreSQL compile the plan first, which
  // took longer than running it (over 700 ms of about 850 ms). Off for the rest of this transaction only.
  await tx.execute(sql`set local jit = off`);
  const rows = await tx.execute<{
    lead_id: string;
    email: string;
    email_hash: string;
    first_name: string | null;
    last_name: string | null;
    full_name: string | null;
    title: string | null;
    company: string | null;
    company_domain: string | null;
    website: string | null;
    city: string | null;
    region: string | null;
    country: string | null;
    location: string | null;
    industry: string | null;
    category: string | null;
    company_size: string | null;
    linkedin_url: string | null;
    custom_fields: Record<string, string>;
    linkedin_key: string | null;
    company_key: string | null;
    company_group: string | null;
    added_seq: string;
    source: 'list' | 'manual';
    archived: boolean;
    suppressed: boolean;
    prior_state: string;
    is_shared: boolean;
    is_disposable: boolean;
    personal: boolean;
    domain_problem: boolean;
    domain_checked: boolean;
    recipient_hold: boolean;
    company_hold: boolean;
    existing_conversation: boolean;
    other_campaign: boolean;
    previous_failure: boolean;
    freshness: 'stale' | 'unknown' | null;
    permission: 'valid' | 'expired' | null;
    had_withdrawn: boolean;
  }>(sql`
    select l.id as lead_id, l.email, l.email_hash, l.first_name, l.last_name, l.full_name, l.title, l.company,
           l.company_domain, l.website, l.city, l.region, l.country, l.location, l.industry, l.category,
           l.company_size, l.linkedin_url, l.custom_fields, l.linkedin_key, l.company_key, ${COMPANY_GROUP} as company_group,
           e.added_seq::text as added_seq, e.source, l.archived_at is not null as archived,
           exists (select 1 from coldoutbox.suppressions s
             where s.workspace_id = l.workspace_id and s.email_hash = l.email_hash and s.withdrawn_at is null) as suppressed,
           l.prior_state, l.is_shared, l.is_disposable, l.company_match = 'personal' as personal,
           exists (select 1 from coldoutbox.domain_checks d
             where d.workspace_id = l.workspace_id and d.domain = l.email_domain
               and (d.domain_state = 'not_found' or d.mail_route in ('null_mx', 'none'))) as domain_problem,
           exists (select 1 from coldoutbox.domain_checks d
             where d.workspace_id = l.workspace_id and d.domain = l.email_domain and d.failure is null) as domain_checked,
           exists (select 1 from coldoutbox.protection_holds h
             where h.workspace_id = l.workspace_id and h.scope = 'lead' and h.target_key = l.email_hash and ${ACTIVE_HOLD}) as recipient_hold,
           exists (select 1 from coldoutbox.protection_holds h
             where h.workspace_id = l.workspace_id and h.scope = 'company' and h.target_key = ${COMPANY_GROUP} and ${ACTIVE_HOLD}) as company_hold,
           exists (select 1 from coldoutbox.conversation_leads cl
             where cl.workspace_id = l.workspace_id and cl.lead_id = l.id) as existing_conversation,
           exists (select 1 from coldoutbox.campaign_enrollments o
             join coldoutbox.campaigns oc on oc.workspace_id = o.workspace_id and oc.id = o.campaign_id
             where o.workspace_id = l.workspace_id and o.lead_id = l.id and o.campaign_id <> e.campaign_id
               and o.removed_at is null and oc.status = 'draft') as other_campaign,
           exists (select 1 from coldoutbox.recipient_events re
             where re.workspace_id = l.workspace_id and re.recipient_hash = l.email_hash
               and re.kind = 'delivery_failure') as previous_failure,
           (select case
              when max(s.supplier_checked_on) < current_date - ${LIST_FRESHNESS_DAYS}::int then 'stale'
              when max(s.supplier_checked_on) is null
                and coalesce(max(s.added_at), l.created_at) < now() - make_interval(days => ${LIST_FRESHNESS_DAYS}::int)
                then 'unknown' end
              from coldoutbox.lead_source_rows s
             where s.workspace_id = l.workspace_id and s.lead_id = l.id) as freshness,
           (select case when p.review_on < current_date then 'expired' else 'valid' end
              from coldoutbox.contact_permissions p
             where p.workspace_id = l.workspace_id and p.email_hash = l.email_hash and p.withdrawn_at is null) as permission,
           exists (select 1 from coldoutbox.contact_permissions p
             where p.workspace_id = l.workspace_id and p.email_hash = l.email_hash and p.withdrawn_at is not null) as had_withdrawn
      from coldoutbox.campaign_enrollments e
      join coldoutbox.leads l on l.workspace_id = e.workspace_id and l.id = e.lead_id
     where e.workspace_id = ${workspaceId} and e.campaign_id = ${campaignId} and e.removed_at is null ${only}
     order by e.added_seq, e.lead_id
     limit 25000`);
  return rows.rows.map((r) => ({
    leadId: r.lead_id,
    email: r.email,
    emailHash: r.email_hash,
    firstName: r.first_name,
    lastName: r.last_name,
    fullName: r.full_name,
    title: r.title,
    company: r.company,
    companyDomain: r.company_domain,
    website: r.website,
    city: r.city,
    region: r.region,
    country: r.country,
    location: r.location,
    industry: r.industry,
    category: r.category,
    companySize: r.company_size,
    linkedinUrl: r.linkedin_url,
    customFields: r.custom_fields,
    linkedinKey: r.linkedin_key,
    companyKey: r.company_key,
    companyGroup: r.company_group,
    addedSeq: num(r.added_seq),
    source: r.source,
    archived: r.archived,
    suppressed: r.suppressed,
    priorState: r.prior_state,
    shared: r.is_shared,
    disposable: r.is_disposable,
    personal: r.personal,
    domainProblem: r.domain_problem,
    domainChecked: r.domain_checked,
    recipientHold: r.recipient_hold,
    companyHold: r.company_hold,
    existingConversation: r.existing_conversation,
    otherCampaign: r.other_campaign,
    previousFailure: r.previous_failure,
    freshness: r.freshness,
    permission: r.permission ?? 'none',
    permissionWithdrawn: r.permission === null && r.had_withdrawn,
  }));
}

export interface SenderMailboxRow {
  id: string;
  email: string;
  domain: string;
  displayName: string | null;
  provider: 'google' | 'microsoft';
  status: string;
  simulated: boolean;
  canSend: boolean;
  coverage: string;
  held: boolean;
  domainHeld: boolean;
}

/** Every mailbox of the workspace with what matters for sending from it. */
export async function senderMailboxes(tx: Transaction, workspaceId: string): Promise<SenderMailboxRow[]> {
  const rows = await tx.execute<{
    id: string;
    email: string;
    domain: string;
    display_name: string | null;
    provider: 'google' | 'microsoft';
    status: string;
    simulated: boolean;
    can_send: boolean;
    coverage: string | null;
    held: boolean;
    domain_held: boolean;
  }>(sql`
    select m.id, m.email, m.domain, m.display_name, m.provider, m.status, m.simulated,
           exists (select 1 from unnest(m.granted_scopes) g where g ilike '%gmail.send' or g ilike '%mail.send') as can_send,
           s.coverage,
           exists (select 1 from coldoutbox.protection_holds h
             where h.workspace_id = m.workspace_id and h.scope = 'mailbox' and h.target_key = m.email and h.released_at is null) as held,
           exists (select 1 from coldoutbox.protection_holds h
             where h.workspace_id = m.workspace_id and h.scope = 'domain' and h.target_key = m.domain and h.released_at is null) as domain_held
      from coldoutbox.mailboxes m
      left join coldoutbox.mailbox_sync_state s on s.mailbox_id = m.id
     where m.workspace_id = ${workspaceId}
     order by m.domain, m.email`);
  return rows.rows.map((r) => ({
    id: r.id,
    email: r.email,
    domain: r.domain,
    displayName: r.display_name,
    provider: r.provider,
    status: r.status,
    simulated: r.simulated,
    canSend: r.can_send,
    coverage: r.coverage ?? 'none',
    held: r.held,
    domainHeld: r.domain_held,
  }));
}

// ---------------------------------------------------------------------------
// Hand edits, decisions and acknowledgments
// ---------------------------------------------------------------------------

export type DraftOrigin = 'manual' | 'pasted' | 'ai' | 'template' | 'external_ai';

export interface EditRow {
  id: string;
  leadId: string;
  step: SequenceStep;
  subject: string;
  body: string;
  reverted: boolean;
  seq: number;
  createdAt: string;
  createdByName: string | null;
  /** S07: written by hand, pasted from another tool, or by the AI writer. Final revamp: filled from a structure, or imported from an external AI. */
  origin: DraftOrigin;
  aiTaskId: string | null;
  /** Stored recipient digests of an externally written draft. Server-side only; never returned. */
  recipientBasis: unknown;
}

/** The latest hand edit per person and step (a reverted one means "back to the template"). */
export async function latestEdits(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  leadIds?: string[],
): Promise<EditRow[]> {
  const only = leadIds ? sql`and e.lead_id = any(${uuidArray(leadIds)})` : sql``;
  const rows = await tx.execute<EditDbRow>(sql`
    select distinct on (e.lead_id, e.step) ${EDIT_COLUMNS}
      from coldoutbox.campaign_draft_edits e left join coldoutbox.users u on u.id = e.created_by
     where e.workspace_id = ${workspaceId} and e.campaign_id = ${campaignId} ${only}
     order by e.lead_id, e.step, e.seq desc, e.created_at desc`);
  return rows.rows.map(toEdit);
}

type EditDbRow = {
  id: string;
  lead_id: string;
  step: SequenceStep;
  subject: string;
  body: string;
  reverted: boolean;
  seq: string;
  created_at: string;
  created_by_name: string | null;
  origin: DraftOrigin;
  ai_task_id: string | null;
  recipient_basis: unknown;
};

const EDIT_COLUMNS = sql`e.id, e.lead_id, e.step, e.subject, e.body, e.reverted, e.seq::text as seq,
  e.created_at::text as created_at, u.display_name as created_by_name, e.origin, e.ai_task_id, e.recipient_basis`;

const toEdit = (r: EditDbRow): EditRow => ({
  id: r.id,
  leadId: r.lead_id,
  step: r.step,
  subject: r.subject,
  body: r.body,
  reverted: r.reverted,
  seq: num(r.seq),
  createdAt: r.created_at,
  createdByName: r.created_by_name,
  origin: r.origin,
  aiTaskId: r.ai_task_id,
  recipientBasis: r.recipient_basis,
});

/** Every saved version of one person's draft for one step, newest first (1.49: nothing is lost). */
export async function draftVersions(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  leadId: string,
  step: SequenceStep,
  limit = 20,
): Promise<EditRow[]> {
  const rows = await tx.execute<EditDbRow>(sql`
    select ${EDIT_COLUMNS}
      from coldoutbox.campaign_draft_edits e left join coldoutbox.users u on u.id = e.created_by
     where e.workspace_id = ${workspaceId} and e.campaign_id = ${campaignId} and e.lead_id = ${leadId} and e.step = ${step}
     order by e.seq desc, e.created_at desc limit ${limit}`);
  return rows.rows.map(toEdit);
}

export async function insertEdit(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    leadId: string;
    step: SequenceStep;
    subject: string;
    body: string;
    reverted: boolean;
    seq: number;
    userId: string;
    origin?: DraftOrigin;
    aiTaskId?: string | null;
  },
): Promise<void> {
  const origin = input.origin ?? 'manual';
  // Editing an externally written draft keeps what it was written from, so an edit cannot quietly drop the
  // review a changed recipient needs. Discarding the draft, or writing it anew from current details, does.
  const basis =
    !input.reverted && (origin === 'manual' || origin === 'pasted')
      ? sql`(select case when p.reverted then null else p.recipient_basis end
               from coldoutbox.campaign_draft_edits p
              where p.workspace_id = ${input.workspaceId} and p.campaign_id = ${input.campaignId}
                and p.lead_id = ${input.leadId} and p.step = ${input.step}
              order by p.seq desc, p.created_at desc limit 1)`
      : sql`null`;
  await tx.execute(sql`
    insert into coldoutbox.campaign_draft_edits
      (workspace_id, campaign_id, lead_id, step, subject, body, reverted, seq, created_by, origin, ai_task_id,
       recipient_basis)
    values (${input.workspaceId}, ${input.campaignId}, ${input.leadId}, ${input.step}, ${input.subject}, ${input.body},
            ${input.reverted}, ${input.seq}, ${input.userId}, ${origin}, ${input.aiTaskId ?? null}, ${basis})`);
}

export interface DecisionRow {
  id: string;
  scope: 'message' | 'plan';
  decision: 'approved' | 'rejected';
  mode: ApprovalMode;
  seq: number;
  revision: number;
  fingerprint: string;
  leadId: string | null;
  step: SequenceStep | null;
  batchId: string | null;
  senderEmail: string | null;
  recipientEmail: string | null;
  subject: string | null;
  body: string | null;
  audienceCount: number | null;
  note: string | null;
  decidedAt: string;
  decidedByName: string | null;
}

type DecisionDbRow = {
  id: string;
  scope: 'message' | 'plan';
  decision: 'approved' | 'rejected';
  mode: ApprovalMode;
  seq: string;
  revision: number;
  fingerprint: string;
  lead_id: string | null;
  step: SequenceStep | null;
  batch_id: string | null;
  sender_email: string | null;
  recipient_email: string | null;
  subject: string | null;
  body: string | null;
  audience_count: number | null;
  note: string | null;
  decided_at: string;
  decided_by_name: string | null;
};

const toDecision = (r: DecisionDbRow): DecisionRow => ({
  id: r.id,
  scope: r.scope,
  decision: r.decision,
  mode: r.mode,
  seq: num(r.seq),
  revision: r.revision,
  fingerprint: r.fingerprint,
  leadId: r.lead_id,
  step: r.step,
  batchId: r.batch_id,
  senderEmail: r.sender_email,
  recipientEmail: r.recipient_email,
  subject: r.subject,
  body: r.body,
  audienceCount: r.audience_count,
  note: r.note,
  decidedAt: r.decided_at,
  decidedByName: r.decided_by_name,
});

const DECISION_COLUMNS = sql`d.id, d.scope, d.decision, d.mode, d.seq::text as seq, d.revision, d.fingerprint, d.lead_id,
  d.step, d.batch_id, d.sender_email, d.recipient_email, d.subject, d.body, d.audience_count, d.note,
  d.decided_at::text as decided_at, u.display_name as decided_by_name`;

/** The latest message decision per person and step (without the copied text, which only the review screen needs). */
export async function latestMessageDecisions(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  leadIds?: string[],
): Promise<DecisionRow[]> {
  const only = leadIds ? sql`and d.lead_id = any(${uuidArray(leadIds)})` : sql``;
  const rows = await tx.execute<DecisionDbRow>(sql`
    select distinct on (d.lead_id, d.step) d.id, d.scope, d.decision, d.mode, d.seq::text as seq, d.revision,
           d.fingerprint, d.lead_id, d.step, d.batch_id, null as sender_email, null as recipient_email,
           null as subject, null as body, null::int as audience_count, d.note, d.decided_at::text as decided_at,
           null as decided_by_name
      from coldoutbox.campaign_decisions d
     where d.workspace_id = ${workspaceId} and d.campaign_id = ${campaignId} and d.scope = 'message' ${only}
     order by d.lead_id, d.step, d.seq desc, d.decided_at desc`);
  return rows.rows.map(toDecision);
}

export async function latestPlanDecision(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<DecisionRow | null> {
  const rows = await tx.execute<DecisionDbRow>(sql`
    select ${DECISION_COLUMNS}
      from coldoutbox.campaign_decisions d left join coldoutbox.users u on u.id = d.decided_by
     where d.workspace_id = ${workspaceId} and d.campaign_id = ${campaignId} and d.scope = 'plan'
     order by d.seq desc, d.decided_at desc limit 1`);
  const r = rows.rows[0];
  return r ? toDecision(r) : null;
}

/** Decision history for a campaign, or one person and step, newest first, with the reviewed text. */
export async function decisionHistory(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  filter: { leadId?: string; step?: SequenceStep; limit?: number } = {},
): Promise<DecisionRow[]> {
  const parts = [sql`d.workspace_id = ${workspaceId}`, sql`d.campaign_id = ${campaignId}`];
  if (filter.leadId) parts.push(sql`d.lead_id = ${filter.leadId}`);
  if (filter.step) parts.push(sql`d.step = ${filter.step}`);
  const rows = await tx.execute<DecisionDbRow>(sql`
    select ${DECISION_COLUMNS}
      from coldoutbox.campaign_decisions d left join coldoutbox.users u on u.id = d.decided_by
     where ${sql.join(parts, sql` and `)}
     order by d.decided_at desc, d.seq desc limit ${filter.limit ?? 50}`);
  return rows.rows.map(toDecision);
}

export interface NewDecision {
  scope: 'message' | 'plan';
  decision: 'approved' | 'rejected';
  mode: ApprovalMode;
  seq: number;
  revision: number;
  fingerprint: string;
  leadId?: string | null;
  step?: SequenceStep | null;
  batchId?: string | null;
  senderEmail?: string | null;
  recipientEmail?: string | null;
  subject?: string | null;
  body?: string | null;
  audienceCount?: number | null;
  note?: string | null;
}

export async function insertDecisions(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  userId: string,
  decisions: NewDecision[],
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < decisions.length; i += 200) {
    const chunk = decisions.slice(i, i + 200);
    const values = chunk.map(
      (d) => sql`(${workspaceId}, ${campaignId}, ${d.scope}, ${d.decision}, ${d.mode}, ${d.seq}, ${d.revision},
        ${d.fingerprint}, ${d.leadId ?? null}, ${d.step ?? null}, ${d.batchId ?? null}, ${d.senderEmail ?? null},
        ${d.recipientEmail ?? null}, ${d.subject ?? null}, ${d.body ?? null}, ${d.audienceCount ?? null},
        ${d.note ?? null}, ${userId})`,
    );
    const inserted = await tx.execute<{ id: string }>(sql`
      insert into coldoutbox.campaign_decisions
        (workspace_id, campaign_id, scope, decision, mode, seq, revision, fingerprint, lead_id, step, batch_id,
         sender_email, recipient_email, subject, body, audience_count, note, decided_by)
      values ${sql.join(values, sql`, `)}
      returning id`);
    ids.push(...inserted.rows.map((r) => r.id));
  }
  return ids;
}

/** Record the version of every planned message that a plan approval covers. */
export async function insertPlanDrafts(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  decisionId: string,
  drafts: { leadId: string; step: SequenceStep; fingerprint: string }[],
): Promise<void> {
  for (let i = 0; i < drafts.length; i += 5000) {
    const rows = JSON.stringify(drafts.slice(i, i + 5000));
    await tx.execute(sql`
      insert into coldoutbox.campaign_plan_drafts (workspace_id, campaign_id, decision_id, lead_id, step, fingerprint)
      select ${workspaceId}, ${campaignId}, ${decisionId}, d."leadId", d.step, d.fingerprint
        from jsonb_to_recordset(${rows}::jsonb) as d("leadId" uuid, step text, fingerprint text)`);
  }
}

/**
 * The approved versions of a plan decision, keyed `lead|step`, for the given people or everyone. Null when the
 * decision recorded none (approved before versions were recorded).
 */
export async function planDraftFingerprints(
  tx: Transaction,
  workspaceId: string,
  decisionId: string,
  leadIds?: string[],
): Promise<Map<string, string> | null> {
  const only = leadIds ? sql`and lead_id = any(${uuidArray(leadIds)})` : sql``;
  const rows = await tx.execute<{ lead_id: string; step: string; fingerprint: string }>(sql`
    select lead_id, step, fingerprint from coldoutbox.campaign_plan_drafts
     where workspace_id = ${workspaceId} and decision_id = ${decisionId} ${only}`);
  if (rows.rows.length === 0) {
    const any = await tx.execute(sql`
      select 1 from coldoutbox.campaign_plan_drafts
       where workspace_id = ${workspaceId} and decision_id = ${decisionId} limit 1`);
    if (any.rows.length === 0) return null;
  }
  return new Map(rows.rows.map((r) => [`${r.lead_id}|${r.step}`, r.fingerprint]));
}

export interface AckRow {
  step: SequenceStep;
  leadId: string | null;
  fingerprint: string;
  code: string;
}

export async function acknowledgments(tx: Transaction, workspaceId: string, campaignId: string): Promise<AckRow[]> {
  const rows = await tx.execute<{ step: SequenceStep; lead_id: string | null; fingerprint: string; code: string }>(sql`
    select step, lead_id, fingerprint, code from coldoutbox.campaign_acknowledgments
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId}
     limit 100000`);
  return rows.rows.map((r) => ({ step: r.step, leadId: r.lead_id, fingerprint: r.fingerprint, code: r.code }));
}

export async function insertAcknowledgment(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    step: SequenceStep;
    leadId: string | null;
    fingerprint: string;
    code: string;
    userId: string;
  },
): Promise<boolean> {
  const res = await tx.execute(sql`
    insert into coldoutbox.campaign_acknowledgments (workspace_id, campaign_id, step, lead_id, fingerprint, code, acknowledged_by)
    values (${input.workspaceId}, ${input.campaignId}, ${input.step}, ${input.leadId}, ${input.fingerprint}, ${input.code}, ${input.userId})
    on conflict (campaign_id, step, coalesce(lead_id::text, ''), fingerprint, code) do nothing`);
  return (res.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Permission evidence
// ---------------------------------------------------------------------------

/**
 * Record evidence for addresses that have none (an existing active entry is
 * kept as it is; withdraw it first to replace it). Returns how many were added.
 */
export async function recordPermissions(
  tx: Transaction,
  input: {
    workspaceId: string;
    emailHashes: string[];
    basis: PermissionBasis;
    reference: string;
    reviewOn: string;
    userId: string;
  },
): Promise<number> {
  let added = 0;
  for (let i = 0; i < input.emailHashes.length; i += 2000) {
    const res = await tx.execute(sql`
      insert into coldoutbox.contact_permissions (workspace_id, email_hash, basis, reference, review_on, recorded_by)
      select ${input.workspaceId}, x, ${input.basis}, ${input.reference}, ${input.reviewOn}::date, ${input.userId}
        from unnest(${textArray(input.emailHashes.slice(i, i + 2000))}) as x
      on conflict (workspace_id, email_hash) where withdrawn_at is null do nothing`);
    added += res.rowCount ?? 0;
  }
  return added;
}

export interface PermissionRow {
  id: string;
  basis: PermissionBasis;
  reference: string;
  reviewOn: string;
  recordedAt: string;
  recordedByName: string | null;
  withdrawnAt: string | null;
  withdrawnByName: string | null;
  withdrawnNote: string | null;
}

export async function permissionsFor(tx: Transaction, workspaceId: string, hash: string): Promise<PermissionRow[]> {
  const rows = await tx.execute<{
    id: string;
    basis: PermissionBasis;
    reference: string;
    review_on: string;
    recorded_at: string;
    recorded_by_name: string | null;
    withdrawn_at: string | null;
    withdrawn_by_name: string | null;
    withdrawn_note: string | null;
  }>(sql`
    select p.id, p.basis, p.reference, to_char(p.review_on, 'YYYY-MM-DD') as review_on, p.recorded_at::text as recorded_at,
           ru.display_name as recorded_by_name, p.withdrawn_at::text as withdrawn_at, wu.display_name as withdrawn_by_name,
           p.withdrawn_note
      from coldoutbox.contact_permissions p
      left join coldoutbox.users ru on ru.id = p.recorded_by
      left join coldoutbox.users wu on wu.id = p.withdrawn_by
     where p.workspace_id = ${workspaceId} and p.email_hash = ${hash}
     order by p.withdrawn_at is not null, p.recorded_at desc limit 10`);
  return rows.rows.map((r) => ({
    id: r.id,
    basis: r.basis,
    reference: r.reference,
    reviewOn: r.review_on,
    recordedAt: r.recorded_at,
    recordedByName: r.recorded_by_name,
    withdrawnAt: r.withdrawn_at,
    withdrawnByName: r.withdrawn_by_name,
    withdrawnNote: r.withdrawn_note,
  }));
}

export async function withdrawPermission(
  tx: Transaction,
  input: { workspaceId: string; hash: string; userId: string; note: string },
): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.contact_permissions
       set withdrawn_at = now(), withdrawn_by = ${input.userId}, withdrawn_note = ${input.note}
     where workspace_id = ${input.workspaceId} and email_hash = ${input.hash} and withdrawn_at is null`);
  return (res.rowCount ?? 0) > 0;
}

/** Lead IDs of the workspace matching a search, for adding people to an audience from the lead tracker. */
export async function searchLeadsForAudience(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  search: string,
  limit: number,
): Promise<
  { id: string; email: string; name: string | null; company: string | null; enrolled: boolean; suppressed: boolean }[]
> {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const like = (w: string) => `%${w.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const parts = [sql`l.workspace_id = ${workspaceId}`, sql`l.archived_at is null`];
  for (const w of words) parts.push(sql`l.search_text like ${like(w)}`);
  const rows = await tx.execute<{
    id: string;
    email: string;
    name: string | null;
    company: string | null;
    enrolled: boolean;
    suppressed: boolean;
  }>(sql`
    select l.id, l.email, coalesce(l.full_name, nullif(concat_ws(' ', l.first_name, l.last_name), '')) as name, l.company,
           exists (select 1 from coldoutbox.campaign_enrollments e
             where e.workspace_id = l.workspace_id and e.campaign_id = ${campaignId} and e.lead_id = l.id and e.removed_at is null) as enrolled,
           exists (select 1 from coldoutbox.suppressions s
             where s.workspace_id = l.workspace_id and s.email_hash = l.email_hash and s.withdrawn_at is null) as suppressed
      from coldoutbox.leads l
     where ${sql.join(parts, sql` and `)}
     order by l.created_at desc, l.id
     limit ${limit}`);
  return rows.rows;
}

export async function countSearch(tx: Transaction, workspaceId: string, search: string): Promise<number> {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const like = (w: string) => `%${w.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const parts = [sql`l.workspace_id = ${workspaceId}`, sql`l.archived_at is null`];
  for (const w of words) parts.push(sql`l.search_text like ${like(w)}`);
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.leads l where ${sql.join(parts, sql` and `)}`);
  return rows.rows[0]?.n ?? 0;
}

export async function searchLeadIds(
  tx: Transaction,
  workspaceId: string,
  search: string,
  limit: number,
): Promise<string[]> {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const like = (w: string) => `%${w.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const parts = [sql`l.workspace_id = ${workspaceId}`, sql`l.archived_at is null`];
  for (const w of words) parts.push(sql`l.search_text like ${like(w)}`);
  const rows = await tx.execute<{ id: string }>(sql`
    select l.id from coldoutbox.leads l where ${sql.join(parts, sql` and `)} order by l.created_at, l.id limit ${limit}`);
  return rows.rows.map((r) => r.id);
}

/** Sign-in addresses of the workspace's members, lowercased. A mailbox with one of them is never chosen automatically. */
export async function memberSignInEmails(tx: Transaction, workspaceId: string): Promise<Set<string>> {
  const rows = await tx.execute<{ email: string }>(sql`
    select lower(u.email) as email from coldoutbox.memberships m join coldoutbox.users u on u.id = m.user_id
     where m.workspace_id = ${workspaceId}`);
  return new Set(rows.rows.map((r) => r.email));
}

/** Lists with their active member counts, for the audience picker. */
export async function listsWithCounts(
  tx: Transaction,
  workspaceId: string,
): Promise<{ id: string; name: string; members: number }[]> {
  const rows = await tx.execute<{ id: string; name: string; members: number }>(sql`
    select ll.id, ll.name,
           (select count(*)::int from coldoutbox.list_members m
              join coldoutbox.leads l on l.workspace_id = m.workspace_id and l.id = m.lead_id
             where m.workspace_id = ll.workspace_id and m.list_id = ll.id and l.archived_at is null) as members
      from coldoutbox.lead_lists ll where ll.workspace_id = ${workspaceId} order by ll.name_key limit 200`);
  return rows.rows;
}

/** People on the selected lists who are not in the campaign yet (they join only when a person updates the audience). */
export async function pendingListMembers(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  listIds: string[],
): Promise<number> {
  if (listIds.length === 0) return 0;
  const rows = await tx.execute<{ n: number }>(sql`
    select count(distinct m.lead_id)::int as n from coldoutbox.list_members m
      join coldoutbox.leads l on l.workspace_id = m.workspace_id and l.id = m.lead_id
     where m.workspace_id = ${workspaceId} and m.list_id = any(${uuidArray(listIds)}) and l.archived_at is null
       and not exists (select 1 from coldoutbox.campaign_enrollments e
         where e.workspace_id = m.workspace_id and e.campaign_id = ${campaignId} and e.lead_id = m.lead_id and e.removed_at is null)`);
  return rows.rows[0]?.n ?? 0;
}

// ---------------------------------------------------------------------------
// S07: A/B variant assignments (2.12)
// ---------------------------------------------------------------------------

/** The variants written down for an experiment, by lead. */
export async function variantAssignments(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  experimentId: string,
): Promise<Map<string, 'a' | 'b'>> {
  const rows = await tx.execute<{ lead_id: string; variant: 'a' | 'b' }>(sql`
    select lead_id, variant from coldoutbox.campaign_variant_assignments
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and experiment_id = ${experimentId}
     limit 25000`);
  return new Map(rows.rows.map((r) => [r.lead_id, r.variant]));
}

/**
 * Write a person's variant once. An existing row is kept as it is (allocated
 * once); the returned variant is the one on record.
 */
export async function assignVariantOnce(
  tx: Transaction,
  input: { workspaceId: string; campaignId: string; experimentId: string; leadId: string; variant: 'a' | 'b' },
): Promise<'a' | 'b'> {
  await tx.execute(sql`
    insert into coldoutbox.campaign_variant_assignments (workspace_id, campaign_id, experiment_id, lead_id, variant)
    values (${input.workspaceId}, ${input.campaignId}, ${input.experimentId}, ${input.leadId}, ${input.variant})
    on conflict (campaign_id, experiment_id, lead_id) do nothing`);
  const rows = await tx.execute<{ variant: 'a' | 'b' }>(sql`
    select variant from coldoutbox.campaign_variant_assignments
     where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId}
       and experiment_id = ${input.experimentId} and lead_id = ${input.leadId}`);
  return rows.rows[0]?.variant ?? input.variant;
}

/** assignVariantOnce for many people: the variant on record per lead. */
export async function assignVariantsOnce(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    experimentId: string;
    people: readonly { leadId: string; variant: 'a' | 'b' }[];
  },
): Promise<Map<string, 'a' | 'b'>> {
  if (input.people.length === 0) return new Map();
  const rows = JSON.stringify(input.people.map((p) => ({ lead_id: p.leadId, variant: p.variant })));
  await tx.execute(sql`
    insert into coldoutbox.campaign_variant_assignments (workspace_id, campaign_id, experiment_id, lead_id, variant)
    select ${input.workspaceId}, ${input.campaignId}, ${input.experimentId}, v.lead_id, v.variant
      from jsonb_to_recordset(${rows}::jsonb) as v(lead_id uuid, variant text)
    on conflict (campaign_id, experiment_id, lead_id) do nothing`);
  const stored = await tx.execute<{ lead_id: string; variant: 'a' | 'b' }>(sql`
    select lead_id, variant from coldoutbox.campaign_variant_assignments
     where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId}
       and experiment_id = ${input.experimentId}
       and lead_id = any(${textArray(input.people.map((p) => p.leadId))}::uuid[])`);
  return new Map(stored.rows.map((r) => [r.lead_id, r.variant]));
}

/** The named source each lead first came from, with the earliest date added, largest groups first. */
export async function leadSourceBreakdown(
  tx: Transaction,
  workspaceId: string,
  leadIds: string[],
): Promise<{ name: string; count: number; oldestAddedOn: string | null }[]> {
  if (leadIds.length === 0) return [];
  const rows = await tx.execute<{ name: string; n: number; oldest: string | null }>(sql`
    with first_row as (
      select distinct on (r.lead_id) r.lead_id, r.source_id, r.import_id, r.added_at
        from coldoutbox.lead_source_rows r
       where r.workspace_id = ${workspaceId} and r.lead_id = any(${textArray(leadIds)}::uuid[])
       order by r.lead_id, r.added_at
    )
    select coalesce(s.name, case when f.lead_id is null then 'No source recorded'
                                 when f.import_id is not null then 'Imported without a source name'
                                 else 'Added by hand' end) as name,
           count(*)::int as n, to_char(min(f.added_at), 'YYYY-MM-DD') as oldest
      from unnest(${textArray(leadIds)}::uuid[]) as t(lead_id)
      left join first_row f on f.lead_id = t.lead_id
      left join coldoutbox.sources s on s.workspace_id = ${workspaceId} and s.id = f.source_id
     group by 1 order by n desc, name limit 20`);
  return rows.rows.map((r) => ({ name: r.name, count: r.n, oldestAddedOn: r.oldest }));
}
