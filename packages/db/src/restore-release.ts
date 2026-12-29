import { sql } from 'drizzle-orm';
import type { Transaction } from './client.ts';

/**
 * Release of follow-ups a restore from a backup put on hold (reason 'restored_from_backup'). A backup is
 * older than reality, so "unsent" in the restored database proves nothing: a person releases a step only after
 * mailbox sync has caught up with the provider and shows no message that could be it. The API decides; these
 * are the reads it decides from and the one guarded write.
 */

const uuidArray = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;
/**
 * Held by the restore, or a follow-up the backup had scheduled and never handed over: the restore marks that
 * one uncertain because it may have gone out since. Both need the same evidence.
 */
const restoreHeld = sql`kind = 'campaign' and reason = 'restored_from_backup' and submitted_at is null
  and (status = 'held' or (status = 'unknown' and step <> 'initial'))`;

/** The people of a campaign with a step still held by a restore, a page at a time, and how many there are. */
export async function restoreHeldLeads(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  page: { limit: number; offset: number },
): Promise<{ leadIds: string[]; total: number }> {
  const where = sql`workspace_id = ${workspaceId} and campaign_id = ${campaignId} and ${restoreHeld}
    and lead_id is not null`;
  const count = await tx.execute<{ n: number }>(
    sql`select count(distinct lead_id)::int as n from coldoutbox.send_intents where ${where}`,
  );
  const rows = await tx.execute<{ lead_id: string }>(sql`
    select distinct lead_id from coldoutbox.send_intents where ${where}
     order by lead_id limit ${page.limit} offset ${page.offset}`);
  return { leadIds: rows.rows.map((r) => r.lead_id), total: count.rows[0]?.n ?? 0 };
}

/** The people the chosen steps belong to (steps of other campaigns or workspaces are not found). */
export async function leadsOfIntents(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  intentIds: string[],
): Promise<Map<string, string>> {
  const rows = await tx.execute<{ id: string; lead_id: string }>(sql`
    select id, lead_id from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and kind = 'campaign'
       and id = any(${uuidArray(intentIds)}) and lead_id is not null`);
  return new Map(rows.rows.map((r) => [r.id, r.lead_id]));
}

/** Could any recorded submission of this message have reached the provider? Only 'not_submitted' cannot. */
export async function mayHaveBeenSubmitted(tx: Transaction, workspaceId: string, intentId: string): Promise<boolean> {
  const rows = await tx.execute<{ found: boolean }>(sql`
    select exists (select 1 from coldoutbox.send_attempts
      where workspace_id = ${workspaceId} and intent_id = ${intentId}
        and outcome is distinct from 'not_submitted') as found`);
  return rows.rows[0]?.found === true;
}

/**
 * A message in the synced mail that could be this follow-up: sent after the previous step, in that step's
 * conversation or to this person (from any mailbox of the workspace), and not known to be another message
 * ColdOutbox recorded. Messages since deleted from the folder count too: they were sent.
 */
export async function possibleSentCopy(
  tx: Transaction,
  workspaceId: string,
  input: {
    intentId: string;
    mailboxId: string;
    leadId: string;
    recipientEmail: string;
    conversationId: string | null;
    providerThreadId: string | null;
    since: string;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ found: boolean }>(sql`
    select exists (
      select 1 from coldoutbox.mail_messages m
        join coldoutbox.leads l on l.workspace_id = m.workspace_id and l.id = ${input.leadId}
       where m.workspace_id = ${workspaceId} and m.direction = 'outbound'
         and coalesce(m.sent_at, m.received_at) >= ${input.since}::timestamptz - interval '1 minute'
         and ((m.mailbox_id = ${input.mailboxId}
               and (m.conversation_id = ${input.conversationId}::uuid
                    or m.provider_thread_id = ${input.providerThreadId}::text))
           or exists (select 1 from unnest(m.to_addresses || m.cc_addresses) a
                       where lower(a) in (lower(${input.recipientEmail}::text), lower(l.email_key))))
         and not exists (select 1 from coldoutbox.send_intents k
                          where k.workspace_id = m.workspace_id and k.mailbox_id = m.mailbox_id
                            and k.id <> ${input.intentId}
                            and (k.provider_message_id = m.provider_message_id
                                 or k.internet_message_id = m.internet_message_id))
    ) as found`);
  return rows.rows[0]?.found === true;
}

/**
 * Put one reviewed step back: 'scheduled' at a time, or 'waiting' for its previous step. Writes only while the
 * step is still held by the restore and never submitted, so a repeated or concurrent release changes nothing.
 * The worker repeats every check before it goes out.
 */
export async function releaseRestoreHeld(
  tx: Transaction,
  workspaceId: string,
  intentId: string,
  next: { status: 'scheduled' | 'waiting'; dueAt: Date | null; reason: string | null },
): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.send_intents
       set status = ${next.status}, reason = ${next.reason},
           due_at = ${next.dueAt ? next.dueAt.toISOString() : null}::timestamptz, updated_at = now()
     where workspace_id = ${workspaceId} and id = ${intentId} and ${restoreHeld}`);
  return (res.rowCount ?? 0) > 0;
}
