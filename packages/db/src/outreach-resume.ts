import { sql } from 'drizzle-orm';
import type { SequenceStep } from '@coldoutbox/core';
import type { Transaction } from './client.ts';

/**
 * Optional outreach resumption after a lead is restored from the Recycle Bin. Only campaign steps that
 * deleting the lead cancelled (reason 'lead_deleted'), that never reached the provider and that nothing
 * replaced yet can be resumed. A resumed step is a new intent linked to the cancelled one; the cancelled
 * one stays as history. Everything else (approval, eligibility, limits, schedule) is decided by the caller
 * with the same checks as launch, and again by the worker before dispatch.
 */

export interface DeletedStep {
  intentId: string;
  campaignId: string;
  step: SequenceStep;
  mailboxId: string;
  senderEmail: string;
  senderDomain: string;
  recipientEmail: string;
  emailHash: string;
  companyKey: string | null;
  fingerprint: string;
  conversationId: string | null;
  providerThreadId: string | null;
  inReplyTo: string | null;
  referenceIds: string[];
  simulated: boolean;
  experimentId: string | null;
  variant: 'a' | 'b' | null;
  cancelledAt: string;
  /** The time it had been planned for when it was cancelled. */
  dueAt: string | null;
}

export interface CampaignContact {
  campaignId: string;
  /** Messages of this campaign that reached the person (accepted by the provider or confirmed sent). */
  sent: number;
  lastContactedAt: string | null;
}

const uuidArray = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;

/** The lead, locked with `lock` so a delete or restore of the same lead waits for a resumption (and back). */
export async function leadForResume(
  tx: Transaction,
  workspaceId: string,
  leadId: string,
  lock = false,
): Promise<{ id: string; deleted: boolean; name: string | null } | null> {
  const rows = await tx.execute<{ id: string; deleted: boolean; name: string | null }>(sql`
    select id, deleted_at is not null as deleted,
           nullif(trim(concat_ws(' ', first_name, last_name)), '') as name
      from coldoutbox.leads where workspace_id = ${workspaceId} and id = ${leadId}
      ${lock ? sql`for update` : sql``}`);
  return rows.rows[0] ?? null;
}

/**
 * Steps deleting this lead cancelled, never handed to the provider and not replaced yet, oldest step first.
 * With `lock`, the rows are locked so concurrent resumptions of the same lead are decided one at a time.
 */
export async function deletedSteps(
  tx: Transaction,
  workspaceId: string,
  leadId: string,
  options: { campaignId?: string; lock?: boolean } = {},
): Promise<DeletedStep[]> {
  const rows = await tx.execute<{
    id: string;
    campaign_id: string;
    step: SequenceStep;
    mailbox_id: string;
    sender_email: string;
    sender_domain: string;
    recipient_email: string;
    email_hash: string;
    company_key: string | null;
    fingerprint: string;
    conversation_id: string | null;
    provider_thread_id: string | null;
    in_reply_to: string | null;
    reference_ids: string[];
    simulated: boolean;
    experiment_id: string | null;
    variant: 'a' | 'b' | null;
    updated_at: string;
    due_at: string | null;
  }>(sql`
    select i.id, i.campaign_id, i.step, i.mailbox_id, i.sender_email, i.sender_domain, i.recipient_email, i.email_hash,
           i.company_key, i.fingerprint, i.conversation_id, i.provider_thread_id, i.in_reply_to, i.reference_ids,
           i.simulated, i.experiment_id, i.variant, i.updated_at::text as updated_at,
           i.due_at::text as due_at
      from coldoutbox.send_intents i
     where i.workspace_id = ${workspaceId} and i.kind = 'campaign' and i.lead_id = ${leadId}
       and i.status = 'cancelled' and i.reason = 'lead_deleted'
       ${options.campaignId ? sql`and i.campaign_id = ${options.campaignId}` : sql``}
       -- Never anything the provider may have seen: no submission, acceptance, confirmation or message ID.
       and i.submitted_at is null and i.accepted_at is null and i.sent_at is null and i.provider_message_id is null
       and not exists (select 1 from coldoutbox.send_intents r
                        where r.workspace_id = i.workspace_id and r.replaces_intent_id = i.id)
     order by i.campaign_id, case i.step when 'initial' then 0 when 'follow_up_1' then 1 else 2 end
     ${options.lock ? sql`for update of i` : sql``}`);
  return rows.rows.map((r) => ({
    intentId: r.id,
    campaignId: r.campaign_id,
    step: r.step,
    mailboxId: r.mailbox_id,
    senderEmail: r.sender_email,
    senderDomain: r.sender_domain,
    recipientEmail: r.recipient_email,
    emailHash: r.email_hash,
    companyKey: r.company_key,
    fingerprint: r.fingerprint,
    conversationId: r.conversation_id,
    providerThreadId: r.provider_thread_id,
    inReplyTo: r.in_reply_to,
    referenceIds: r.reference_ids,
    simulated: r.simulated,
    experimentId: r.experiment_id,
    variant: r.variant,
    cancelledAt: r.updated_at,
    dueAt: r.due_at,
  }));
}

/** Per campaign: how many messages reached this person, and when the last one did. */
export async function campaignContacts(
  tx: Transaction,
  workspaceId: string,
  leadId: string,
  campaignIds: string[],
): Promise<Map<string, CampaignContact>> {
  if (campaignIds.length === 0) return new Map();
  const rows = await tx.execute<{ campaign_id: string; sent: number; last: string | null }>(sql`
    select campaign_id, count(*)::int as sent, max(coalesce(sent_at, accepted_at))::text as last
      from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and kind = 'campaign' and lead_id = ${leadId}
       and campaign_id = any(${uuidArray(campaignIds)}) and status in ('accepted', 'sent')
     group by campaign_id`);
  return new Map(
    rows.rows.map((r) => [r.campaign_id, { campaignId: r.campaign_id, sent: r.sent, lastContactedAt: r.last }]),
  );
}

/** Manual emails from Compose to this person that deleting the lead put on hold. */
export async function heldComposeEmails(tx: Transaction, workspaceId: string, leadId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.send_intents i
      join coldoutbox.leads l on l.workspace_id = i.workspace_id and l.id = ${leadId} and l.email_hash = i.email_hash
     where i.workspace_id = ${workspaceId} and i.kind = 'manual' and i.status = 'held' and i.reason = 'lead_deleted'`);
  return rows.rows[0]?.n ?? 0;
}

/** Did the person answer in this campaign (an inbound message after the first submission)? */
export async function repliedInCampaign(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  leadId: string,
): Promise<boolean> {
  const rows = await tx.execute<{ replied: boolean }>(sql`
    select exists (
      select 1 from coldoutbox.send_intents f
        join coldoutbox.leads l on l.workspace_id = f.workspace_id and l.id = f.lead_id
        join coldoutbox.mail_messages m on m.workspace_id = f.workspace_id
         and m.direction = 'inbound' and m.auto_kind is null and m.removed_at is null
         and m.received_at >= f.submitted_at - interval '1 minute'
         and (m.from_address = l.email_key or (f.conversation_id is not null and m.conversation_id = f.conversation_id))
       where f.workspace_id = ${workspaceId} and f.campaign_id = ${campaignId} and f.lead_id = ${leadId}
         and f.kind = 'campaign' and f.submitted_at is not null) as replied`);
  return rows.rows[0]?.replied === true;
}

export interface Replacement {
  original: DeletedStep;
  leadId: string;
  subject: string;
  body: string;
  fingerprint: string;
  status: 'waiting' | 'scheduled';
  reason: string | null;
  dueAt: Date | null;
}

/**
 * Write the linked replacement of a cancelled step: same campaign, person, step, mailbox and A/B variant,
 * with the currently approved text. One replacement per cancelled intent (a unique index), and never two
 * live intents for one step (another): a repeated or concurrent request writes nothing and returns null.
 */
export async function insertReplacement(tx: Transaction, workspaceId: string, r: Replacement): Promise<string | null> {
  const o = r.original;
  const res = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.send_intents
      (workspace_id, kind, campaign_id, lead_id, step, mailbox_id, sender_email, sender_domain, recipient_email,
       email_hash, company_key, subject, body, fingerprint, conversation_id, provider_thread_id, in_reply_to,
       reference_ids, status, reason, due_at, simulated, experiment_id, variant, replaces_intent_id)
    values (${workspaceId}, 'campaign', ${o.campaignId}, ${r.leadId}, ${o.step}, ${o.mailboxId}, ${o.senderEmail},
       ${o.senderDomain}, ${o.recipientEmail}, ${o.emailHash}, ${o.companyKey}, ${r.subject}, ${r.body},
       ${r.fingerprint}, ${o.conversationId}, ${o.providerThreadId}, ${o.inReplyTo},
       ${sql.param(o.referenceIds)}::text[], ${r.status}, ${r.reason},
       ${r.dueAt ? r.dueAt.toISOString() : null}::timestamptz, ${o.simulated}, ${o.experimentId}::uuid, ${o.variant},
       ${o.intentId})
    on conflict do nothing
    returning id`);
  return res.rows[0]?.id ?? null;
}

/** The replacements already written for these cancelled intents (repeated requests report them). */
export async function replacementsOf(
  tx: Transaction,
  workspaceId: string,
  intentIds: string[],
): Promise<Map<string, { id: string; status: string; dueAt: string | null }>> {
  if (intentIds.length === 0) return new Map();
  const rows = await tx.execute<{ id: string; replaces_intent_id: string; status: string; due_at: string | null }>(sql`
    select id, replaces_intent_id, status, due_at::text as due_at from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and replaces_intent_id = any(${uuidArray(intentIds)})`);
  return new Map(rows.rows.map((r) => [r.replaces_intent_id, { id: r.id, status: r.status, dueAt: r.due_at }]));
}
