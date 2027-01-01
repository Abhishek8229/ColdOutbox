import { sql, type SQL } from 'drizzle-orm';
import { SAFETY_RULE, type IntentStatus, type SendKind, type SequenceStep } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { genuine, genuineMailbox } from './context.ts';
import { recordPermanentRefusals } from './refusals.ts';

/**
 * S06 sending storage: the workspace stop and limit, send intents and their
 * attempts, the dispatch schedule, outreach claims, notifications, interested
 * handoffs, placement tests and opt-out tokens. Callers run inside
 * withDbContext() with the workspace set (the dispatcher's due list uses the
 * scheduler context); every query also names the workspace.
 *
 * Nothing here talks to a provider. The worker commits "submitting" before
 * its provider call and records the outcome afterwards, never holding a
 * transaction open across the network.
 */

const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));
const uuidArray = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;
const textArray = (values: readonly string[]) => sql`${sql.param(values)}::text[]`;
const iso = (v: string | null): string | null => (v === null ? null : new Date(v).toISOString());

// ---------------------------------------------------------------------------
// Workspace stop and limit
// ---------------------------------------------------------------------------

export interface SendingStateRow {
  stoppedAt: string | null;
  stoppedByName: string | null;
  stopNote: string | null;
  stopVersion: number;
  resumedAt: string | null;
  resumedByName: string | null;
  dailyLimit: number;
}

async function ensureSendingRow(tx: Transaction, workspaceId: string): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.workspace_sending (workspace_id) values (${workspaceId}) on conflict (workspace_id) do nothing`);
}

/**
 * The workspace's stop and limit. `lock` takes a share lock (dispatch) or an update lock (stop, resume); only a
 * short transaction may take one, or the emergency stop would have to wait for it. A read without a lock writes
 * nothing, so it can never make another request wait.
 */
export async function getSendingState(
  tx: Transaction,
  workspaceId: string,
  lock: 'none' | 'share' | 'update' = 'none',
): Promise<SendingStateRow> {
  if (lock !== 'none') {
    await ensureSendingRow(tx, workspaceId);
    await tx.execute(sql`
      select 1 from coldoutbox.workspace_sending where workspace_id = ${workspaceId}
      ${lock === 'share' ? sql`for share` : sql`for update`}`);
  }
  const rows = await tx.execute<{
    stopped_at: string | null;
    stopped_by_name: string | null;
    stop_note: string | null;
    stop_version: string;
    resumed_at: string | null;
    resumed_by_name: string | null;
    daily_limit: number;
  }>(sql`
    select s.stopped_at::text as stopped_at, su.display_name as stopped_by_name, s.stop_note,
           s.stop_version::text as stop_version, s.resumed_at::text as resumed_at,
           ru.display_name as resumed_by_name, s.daily_limit
      from coldoutbox.workspace_sending s
      left join coldoutbox.users su on su.id = s.stopped_by
      left join coldoutbox.users ru on ru.id = s.resumed_by
     where s.workspace_id = ${workspaceId}`);
  const r = rows.rows[0];
  return {
    stoppedAt: iso(r?.stopped_at ?? null),
    stoppedByName: r?.stopped_by_name ?? null,
    stopNote: r?.stop_note ?? null,
    stopVersion: num(r?.stop_version),
    resumedAt: iso(r?.resumed_at ?? null),
    resumedByName: r?.resumed_by_name ?? null,
    dailyLimit: r?.daily_limit ?? 2000,
  };
}

/**
 * The emergency stop (1.07): committed at once. Every armed intent of the
 * workspace is parked (its schedule row removed) in the same transaction, so
 * no dispatcher can pick one up after this commit. Returns the number of
 * messages already handed to a provider, which may still arrive.
 */
export async function stopWorkspaceSending(
  tx: Transaction,
  input: { workspaceId: string; userId: string | null; note: string | null },
): Promise<{ changed: boolean; inFlight: number; parked: number }> {
  const state = await getSendingState(tx, input.workspaceId, 'update');
  let changed = false;
  if (!state.stoppedAt) {
    await tx.execute(sql`
      update coldoutbox.workspace_sending
         set stopped_at = now(), stopped_by = ${input.userId}, stop_note = ${input.note},
             stop_version = stop_version + 1, updated_at = now()
       where workspace_id = ${input.workspaceId}`);
    changed = true;
  }
  // A message being handed over, or accepted and not yet confirmed, keeps its watchdog: a stop must never leave
  // a lost send looking as if it were still on its way.
  const parked = await tx.execute(sql`
    delete from coldoutbox.send_schedule s where s.workspace_id = ${input.workspaceId}
      and not exists (select 1 from coldoutbox.send_intents i
        where i.workspace_id = s.workspace_id and i.id = s.intent_id and i.status in ('submitting', 'accepted'))`);
  return { changed, inFlight: await countInFlight(tx, input.workspaceId), parked: parked.rowCount ?? 0 };
}

/** Resume after a stop. Re-arms scheduled intents of running campaigns, replies and tests; every check repeats at dispatch. */
export async function resumeWorkspaceSending(
  tx: Transaction,
  input: { workspaceId: string; userId: string },
): Promise<{ changed: boolean; rearmed: number }> {
  const state = await getSendingState(tx, input.workspaceId, 'update');
  if (!state.stoppedAt) return { changed: false, rearmed: 0 };
  await tx.execute(sql`
    update coldoutbox.workspace_sending
       set stopped_at = null, stopped_by = null, stop_note = null, stop_version = stop_version + 1,
           resumed_at = now(), resumed_by = ${input.userId}, updated_at = now()
     where workspace_id = ${input.workspaceId}`);
  const rearmed = await rearmScheduled(tx, input.workspaceId, null);
  return { changed: true, rearmed };
}

export async function setWorkspaceDailyLimit(tx: Transaction, workspaceId: string, limit: number): Promise<void> {
  await ensureSendingRow(tx, workspaceId);
  await tx.execute(sql`
    update coldoutbox.workspace_sending set daily_limit = ${limit}, updated_at = now() where workspace_id = ${workspaceId}`);
}

/**
 * Serialize capacity reservations of one workspace: every reservation counts
 * against workspace, mailbox, domain, campaign, company and contact limits
 * together, so two workers can never both take the last unit.
 */
export async function lockReservations(tx: Transaction, workspaceId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`send:${workspaceId}`}, 0))`);
}

export async function countInFlight(tx: Transaction, workspaceId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.send_intents where workspace_id = ${workspaceId} and status = 'submitting'`);
  return rows.rows[0]?.n ?? 0;
}

// ---------------------------------------------------------------------------
// Intents
// ---------------------------------------------------------------------------

export interface IntentRow {
  id: string;
  workspaceId: string;
  kind: SendKind;
  campaignId: string | null;
  leadId: string | null;
  step: SequenceStep | null;
  operationKey: string | null;
  requestedBy: string | null;
  mailboxId: string;
  senderEmail: string;
  senderDomain: string;
  recipientEmail: string;
  emailHash: string;
  companyKey: string | null;
  subject: string;
  body: string;
  fingerprint: string | null;
  conversationId: string | null;
  providerThreadId: string | null;
  inReplyTo: string | null;
  referenceIds: string[];
  replyToProviderMessageId: string | null;
  status: IntentStatus;
  reason: string | null;
  dueAt: string | null;
  reservedAt: string | null;
  attempts: number;
  preSubmitFailures: number;
  submittedAt: string | null;
  acceptedAt: string | null;
  sentAt: string | null;
  providerMessageId: string | null;
  internetMessageId: string | null;
  simulated: boolean;
  createdAt: string;
  updatedAt: string;
}

type IntentDbRow = {
  id: string;
  workspace_id: string;
  kind: SendKind;
  campaign_id: string | null;
  lead_id: string | null;
  step: SequenceStep | null;
  operation_key: string | null;
  requested_by: string | null;
  mailbox_id: string;
  sender_email: string;
  sender_domain: string;
  recipient_email: string;
  email_hash: string;
  company_key: string | null;
  subject: string;
  body: string;
  fingerprint: string | null;
  conversation_id: string | null;
  provider_thread_id: string | null;
  in_reply_to: string | null;
  reference_ids: string[];
  reply_to_provider_message_id: string | null;
  status: IntentStatus;
  reason: string | null;
  due_at: string | null;
  reserved_at: string | null;
  attempts: number;
  pre_submit_failures: number;
  submitted_at: string | null;
  accepted_at: string | null;
  sent_at: string | null;
  provider_message_id: string | null;
  internet_message_id: string | null;
  simulated: boolean;
  created_at: string;
  updated_at: string;
};

const INTENT_COLUMNS = sql`id, workspace_id, kind, campaign_id, lead_id, step, operation_key, requested_by, mailbox_id,
  sender_email, sender_domain, recipient_email, email_hash, company_key, subject, body, fingerprint, conversation_id,
  provider_thread_id, in_reply_to, reference_ids, reply_to_provider_message_id, status, reason, due_at::text as due_at,
  reserved_at::text as reserved_at, attempts, pre_submit_failures, submitted_at::text as submitted_at,
  accepted_at::text as accepted_at, sent_at::text as sent_at, provider_message_id, internet_message_id, simulated,
  created_at::text as created_at, updated_at::text as updated_at`;

const toIntent = (r: IntentDbRow): IntentRow => ({
  id: r.id,
  workspaceId: r.workspace_id,
  kind: r.kind,
  campaignId: r.campaign_id,
  leadId: r.lead_id,
  step: r.step,
  operationKey: r.operation_key,
  requestedBy: r.requested_by,
  mailboxId: r.mailbox_id,
  senderEmail: r.sender_email,
  senderDomain: r.sender_domain,
  recipientEmail: r.recipient_email,
  emailHash: r.email_hash,
  companyKey: r.company_key,
  subject: r.subject,
  body: r.body,
  fingerprint: r.fingerprint,
  conversationId: r.conversation_id,
  providerThreadId: r.provider_thread_id,
  inReplyTo: r.in_reply_to,
  referenceIds: r.reference_ids,
  replyToProviderMessageId: r.reply_to_provider_message_id,
  status: r.status,
  reason: r.reason,
  dueAt: iso(r.due_at),
  reservedAt: iso(r.reserved_at),
  attempts: r.attempts,
  preSubmitFailures: r.pre_submit_failures,
  submittedAt: iso(r.submitted_at),
  acceptedAt: iso(r.accepted_at),
  sentAt: iso(r.sent_at),
  providerMessageId: r.provider_message_id,
  internetMessageId: r.internet_message_id,
  simulated: r.simulated,
  createdAt: iso(r.created_at) ?? '',
  updatedAt: iso(r.updated_at) ?? '',
});

export async function getIntent(
  tx: Transaction,
  workspaceId: string,
  intentId: string,
  options: { lock?: boolean } = {},
): Promise<IntentRow | null> {
  const rows = await tx.execute<IntentDbRow>(sql`
    select ${INTENT_COLUMNS} from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and id = ${intentId} ${options.lock ? sql`for update` : sql``}`);
  const r = rows.rows[0];
  return r ? toIntent(r) : null;
}

export async function intentByOperation(
  tx: Transaction,
  workspaceId: string,
  operationKey: string,
): Promise<IntentRow | null> {
  const rows = await tx.execute<IntentDbRow>(sql`
    select ${INTENT_COLUMNS} from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and operation_key = ${operationKey}`);
  const r = rows.rows[0];
  return r ? toIntent(r) : null;
}

/**
 * All current intents of one person in a campaign, in step order. A step resumed after a restore from the
 * Recycle Bin has a linked replacement; the cancelled intent it replaced is history and left out, so each
 * step appears once, as it stands now.
 */
export async function leadIntents(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  leadId: string,
): Promise<IntentRow[]> {
  const rows = await tx.execute<IntentDbRow>(sql`
    select ${INTENT_COLUMNS} from coldoutbox.send_intents i
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and lead_id = ${leadId} and kind = 'campaign'
       and not exists (select 1 from coldoutbox.send_intents r
                        where r.workspace_id = i.workspace_id and r.replaces_intent_id = i.id)
     order by case step when 'initial' then 0 when 'follow_up_1' then 1 else 2 end`);
  return rows.rows.map(toIntent);
}

export interface NewIntent {
  kind: SendKind;
  campaignId?: string | null;
  leadId?: string | null;
  step?: SequenceStep | null;
  operationKey?: string | null;
  requestedBy?: string | null;
  mailboxId: string;
  senderEmail: string;
  senderDomain: string;
  recipientEmail: string;
  emailHash: string;
  companyKey?: string | null;
  subject: string;
  body: string;
  fingerprint?: string | null;
  conversationId?: string | null;
  providerThreadId?: string | null;
  inReplyTo?: string | null;
  referenceIds?: string[];
  replyToProviderMessageId?: string | null;
  status: 'waiting' | 'scheduled' | 'held';
  reason?: string | null;
  dueAt?: Date | null;
  simulated: boolean;
  /** S07: the person's A/B experiment and variant; both or neither. */
  experimentId?: string | null;
  variant?: 'a' | 'b' | null;
}

/**
 * Write intents. A campaign step that already has an intent is left as it is
 * (one logical step per enrollment); a repeated operation key returns nothing
 * new. Returns the IDs written.
 */
export async function insertIntents(tx: Transaction, workspaceId: string, items: NewIntent[]): Promise<string[]> {
  return (await insertIntentRows(tx, workspaceId, items)).map((r) => r.id);
}

/** insertIntents, returning which person each new intent is for. */
export async function insertIntentRows(
  tx: Transaction,
  workspaceId: string,
  items: NewIntent[],
): Promise<{ id: string; leadId: string | null; step: SequenceStep | null; status: IntentStatus }[]> {
  const out: { id: string; leadId: string | null; step: SequenceStep | null; status: IntentStatus }[] = [];
  for (let i = 0; i < items.length; i += 200) {
    const chunk = items.slice(i, i + 200);
    const values = chunk.map(
      (n) => sql`(${workspaceId}, ${n.kind}, ${n.campaignId ?? null}, ${n.leadId ?? null}, ${n.step ?? null},
        ${n.operationKey ?? null}, ${n.requestedBy ?? null}, ${n.mailboxId}, ${n.senderEmail}, ${n.senderDomain},
        ${n.recipientEmail}, ${n.emailHash}, ${n.companyKey ?? null}, ${n.subject}, ${n.body}, ${n.fingerprint ?? null},
        ${n.conversationId ?? null}, ${n.providerThreadId ?? null}, ${n.inReplyTo ?? null},
        ${textArray(n.referenceIds ?? [])}, ${n.replyToProviderMessageId ?? null}, ${n.status}, ${n.reason ?? null},
        ${n.dueAt ? n.dueAt.toISOString() : null}::timestamptz, ${n.simulated}, ${n.experimentId ?? null}::uuid,
        ${n.variant ?? null})`,
    );
    const res = await tx.execute<{
      id: string;
      lead_id: string | null;
      step: SequenceStep | null;
      status: IntentStatus;
    }>(sql`
      insert into coldoutbox.send_intents
        (workspace_id, kind, campaign_id, lead_id, step, operation_key, requested_by, mailbox_id, sender_email,
         sender_domain, recipient_email, email_hash, company_key, subject, body, fingerprint, conversation_id,
         provider_thread_id, in_reply_to, reference_ids, reply_to_provider_message_id, status, reason, due_at, simulated,
         experiment_id, variant)
      values ${sql.join(values, sql`, `)}
      on conflict do nothing
      returning id, lead_id, step, status`);
    out.push(...res.rows.map((r) => ({ id: r.id, leadId: r.lead_id, step: r.step, status: r.status })));
  }
  return out;
}

/** armIntent for many intents at once. */
export async function armIntents(
  tx: Transaction,
  workspaceId: string,
  items: readonly { id: string; at: Date }[],
): Promise<void> {
  for (let i = 0; i < items.length; i += 1000) {
    const chunk = items.slice(i, i + 1000);
    await tx.execute(sql`
      insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
      select v.id, ${workspaceId}, v.due_at
        from jsonb_to_recordset(${JSON.stringify(chunk.map((c) => ({ id: c.id, due_at: c.at.toISOString() })))}::jsonb)
             as v(id uuid, due_at timestamptz)
      on conflict (intent_id) do update set due_at = excluded.due_at`);
  }
}

/** Put an intent on the dispatch schedule (or move its due time). */
export async function armIntent(tx: Transaction, workspaceId: string, intentId: string, dueAt: Date): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
    values (${intentId}, ${workspaceId}, ${dueAt.toISOString()}::timestamptz)
    on conflict (intent_id) do update set due_at = excluded.due_at`);
}

export async function parkIntent(tx: Transaction, workspaceId: string, intentId: string): Promise<void> {
  await tx.execute(sql`
    delete from coldoutbox.send_schedule where workspace_id = ${workspaceId} and intent_id = ${intentId}`);
}

/**
 * Re-arm every scheduled intent of the workspace (or one campaign) that can
 * run: its campaign running, or a reply or test. Overdue ones become due now;
 * limits and spacing then pace them, so no backlog leaves in a burst.
 * Also puts back a missing watchdog of a submitting or accepted message.
 */
export async function rearmScheduled(tx: Transaction, workspaceId: string, campaignId: string | null): Promise<number> {
  const only = campaignId ? sql`and i.campaign_id = ${campaignId}` : sql``;
  const res = await tx.execute(sql`
    insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
    select i.id, i.workspace_id, greatest(coalesce(i.due_at, now()), now())
      from coldoutbox.send_intents i
      left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
     where i.workspace_id = ${workspaceId} and i.status = 'scheduled' ${only}
       and (i.kind <> 'campaign' or c.run_state = 'running')
    on conflict (intent_id) do nothing`);
  await tx.execute(sql`
    insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
    select i.id, i.workspace_id, now() from coldoutbox.send_intents i
     where i.workspace_id = ${workspaceId} ${only}
       and (i.status = 'submitting' or (i.status = 'accepted' and i.kind <> 'placement_test'))
    on conflict (intent_id) do nothing`);
  return res.rowCount ?? 0;
}

/** Due intents across workspaces: IDs and times only (scheduler context). */
export async function dueIntents(
  tx: Transaction,
  limit: number,
): Promise<{ intentId: string; workspaceId: string; dueAt: Date }[]> {
  const rows = await tx.execute<{ intent_id: string; workspace_id: string; due_at: string }>(sql`
    select intent_id, workspace_id, due_at::text as due_at from coldoutbox.send_schedule
     where due_at <= now() order by due_at limit ${limit}`);
  return rows.rows.map((r) => ({ intentId: r.intent_id, workspaceId: r.workspace_id, dueAt: new Date(r.due_at) }));
}

/**
 * Claim a due intent for one dispatch run: its due time moves out by the
 * lease, atomically, so only one worker gets it. The run sets the real next
 * time (or removes the row) when it finishes.
 */
export async function claimDueIntent(
  tx: Transaction,
  workspaceId: string,
  intentId: string,
  leaseSeconds: number,
): Promise<boolean> {
  return (await claimDueIntentToken(tx, workspaceId, intentId, leaseSeconds)) !== null;
}

/**
 * The same claim, returning its token: the lease's exact due time as stored. Whoever moves the
 * intent's schedule afterwards (a re-plan, a resume, another worker after the lease expired) changes
 * that value, so a worker still holding the old token can tell its claim is stale.
 */
export async function claimDueIntentToken(
  tx: Transaction,
  workspaceId: string,
  intentId: string,
  leaseSeconds: number,
): Promise<string | null> {
  const res = await tx.execute<{ due_at: string }>(sql`
    update coldoutbox.send_schedule set due_at = now() + make_interval(secs => ${leaseSeconds})
     where workspace_id = ${workspaceId} and intent_id = ${intentId} and due_at <= now()
     returning due_at::text as due_at`);
  return res.rows[0]?.due_at ?? null;
}

/**
 * Is the claim with this token still the intent's current schedule entry? Locks the entry until the
 * transaction ends, so nothing can move it between this check and the decision being committed.
 */
export async function claimStillHeld(
  tx: Transaction,
  workspaceId: string,
  intentId: string,
  token: string,
): Promise<boolean> {
  const res = await tx.execute<{ due_at: string }>(sql`
    select due_at::text as due_at from coldoutbox.send_schedule
     where workspace_id = ${workspaceId} and intent_id = ${intentId} for update`);
  return res.rows[0]?.due_at === token;
}

/** Change an open intent's state. Final intents are refused by the database guard. */
export async function setIntentState(
  tx: Transaction,
  workspaceId: string,
  intentId: string,
  patch: {
    status: IntentStatus;
    reason?: string | null;
    dueAt?: Date | null;
    releaseReservation?: boolean;
    preSubmitFailures?: number;
  },
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.send_intents
       set status = ${patch.status}, reason = ${patch.reason ?? null},
           due_at = ${patch.dueAt === undefined ? sql`due_at` : patch.dueAt ? sql`${patch.dueAt.toISOString()}::timestamptz` : sql`null`},
           reserved_at = ${patch.releaseReservation ? sql`null` : sql`reserved_at`},
           pre_submit_failures = ${patch.preSubmitFailures === undefined ? sql`pre_submit_failures` : patch.preSubmitFailures},
           updated_at = now()
     where workspace_id = ${workspaceId} and id = ${intentId}`);
  if (patch.status !== 'scheduled') await parkIntent(tx, workspaceId, intentId);
}

/** Reschedule a scheduled intent to a later time and arm it. */
export async function rescheduleIntent(
  tx: Transaction,
  workspaceId: string,
  intentId: string,
  dueAt: Date,
  reason: string | null = null,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.send_intents set status = 'scheduled', reason = ${reason}, due_at = ${dueAt.toISOString()}::timestamptz,
           updated_at = now()
     where workspace_id = ${workspaceId} and id = ${intentId}`);
  await armIntent(tx, workspaceId, intentId, dueAt);
}

/**
 * The final decision is committed: the intent is in flight from here on
 * ("Submitting"), its capacity is reserved, and an attempt is open. The
 * unique open-attempt index makes a second concurrent claim fail.
 */
export async function markSubmitting(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    attemptNo: number;
    stopVersion: number;
    workerId: string | null;
    /** A watchdog: if no outcome is recorded by then (a crash, a lost response), the intent becomes uncertain. */
    watchdogSeconds: number;
  },
): Promise<string> {
  await tx.execute(sql`
    update coldoutbox.send_intents
       set status = 'submitting', reason = null, reserved_at = now(), submitted_at = now(), attempts = ${input.attemptNo},
           updated_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} and status = 'scheduled'`);
  const res = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.send_attempts (workspace_id, intent_id, attempt_no, stop_version, worker_id)
    values (${input.workspaceId}, ${input.intentId}, ${input.attemptNo}, ${input.stopVersion}, ${input.workerId})
    returning id`);
  await armIntent(tx, input.workspaceId, input.intentId, new Date(Date.now() + input.watchdogSeconds * 1000));
  const id = res.rows[0]?.id;
  if (!id) throw new Error('send attempt was not written');
  return id;
}

async function closeAttempt(
  tx: Transaction,
  workspaceId: string,
  attemptId: string,
  outcome: 'accepted' | 'refused' | 'not_submitted' | 'unknown',
  errorKind: string | null,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.send_attempts set outcome = ${outcome}, error_kind = ${errorKind}, finished_at = now()
     where workspace_id = ${workspaceId} and id = ${attemptId} and outcome is null`);
}

/**
 * Nothing was handed to the provider (a stop arrived between the decision
 * and the call, or the token could not be obtained): back to the schedule,
 * reservation released. Only an intent still "submitting" can go back.
 *
 * Whether it is armed follows the stop and campaign state as they are now, not as they were when the caller
 * looked: a stop or pause that was already resumed skipped this intent, so nothing else would arm it again.
 */
export async function revertSubmitting(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    attemptId: string;
    errorKind: string | null;
    next: { status: 'scheduled'; dueAt: Date | null } | { status: 'held'; reason: string };
    preSubmitFailures?: number;
  },
): Promise<boolean> {
  // Locked before the intent changes: a stop, resume, pause or cancel either committed already and is read here,
  // or waits and then sees the reverted intent.
  let stopped = false;
  let campaign: { id: string; leadId: string; runState: string | null } | null = null;
  if (input.next.status === 'scheduled') {
    stopped = (await getSendingState(tx, input.workspaceId, 'share')).stoppedAt !== null;
    const intent = await getIntent(tx, input.workspaceId, input.intentId);
    if (intent?.kind === 'campaign' && intent.campaignId && intent.leadId)
      campaign = {
        id: intent.campaignId,
        leadId: intent.leadId,
        runState: await lockCampaignForDispatch(tx, input.workspaceId, intent.campaignId),
      };
  }
  const res = await tx.execute(sql`
    update coldoutbox.send_intents
       set status = ${input.next.status}, reason = ${input.next.status === 'held' ? input.next.reason : null},
           reserved_at = null, submitted_at = null,
           due_at = ${input.next.status === 'scheduled' && input.next.dueAt ? sql`${input.next.dueAt.toISOString()}::timestamptz` : sql`due_at`},
           pre_submit_failures = ${input.preSubmitFailures ?? sql`pre_submit_failures`}, updated_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} and status = 'submitting'`);
  if ((res.rowCount ?? 0) === 0) return false;
  await closeAttempt(tx, input.workspaceId, input.attemptId, 'not_submitted', input.errorKind);
  if (campaign?.runState === 'cancelled') {
    // Cancelling skipped the in-flight step; it ends with the rest of the sequence.
    const scope = { workspaceId: input.workspaceId, campaignId: campaign.id, leadId: campaign.leadId };
    await cancelOpenSteps(tx, { ...scope, reason: 'campaign_cancelled' });
    await releaseClaims(tx, { ...scope, reason: 'campaign_cancelled' });
  } else if (input.next.status !== 'scheduled' || stopped || (campaign && campaign.runState !== 'running'))
    await parkIntent(tx, input.workspaceId, input.intentId);
  else if (input.next.dueAt) await armIntent(tx, input.workspaceId, input.intentId, input.next.dueAt);
  else
    await tx.execute(sql`
      insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
      select id, workspace_id, greatest(coalesce(due_at, now()), now()) from coldoutbox.send_intents
       where workspace_id = ${input.workspaceId} and id = ${input.intentId}
      on conflict (intent_id) do update set due_at = excluded.due_at`);
  return true;
}

/** The provider accepted the message. Not yet proof of delivery or of the Sent folder. */
export async function recordAccepted(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    attemptId: string;
    providerMessageId: string | null;
    providerThreadId: string | null;
    internetMessageId: string | null;
  },
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.send_intents
       set status = 'accepted', accepted_at = now(), provider_message_id = ${input.providerMessageId},
           provider_thread_id = coalesce(${input.providerThreadId}, provider_thread_id),
           internet_message_id = coalesce(${input.internetMessageId}, internet_message_id), updated_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} and status = 'submitting'`);
  await closeAttempt(tx, input.workspaceId, input.attemptId, 'accepted', null);
}

/** A definite refusal (nothing sent) or an uncertain outcome (held, reservation kept, never retried). */
export async function recordNotAccepted(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    attemptId: string;
    outcome: 'refused' | 'unknown';
    errorKind: string;
  },
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.send_intents
       set status = ${input.outcome === 'refused' ? 'failed' : 'unknown'}, reason = ${input.errorKind.slice(0, 60)},
           updated_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} and status = 'submitting'`);
  await closeAttempt(tx, input.workspaceId, input.attemptId, input.outcome, input.errorKind.slice(0, 40));
  await parkIntent(tx, input.workspaceId, input.intentId);
}

/** Confirmed in the mailbox's Sent folder, with the conversation it belongs to. */
export async function markIntentSent(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    conversationId: string | null;
    providerThreadId: string | null;
    providerMessageId?: string | null;
    internetMessageId: string | null;
    sentAt: Date;
  },
): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.send_intents
       set status = 'sent', sent_at = ${input.sentAt.toISOString()}::timestamptz,
           conversation_id = coalesce(${input.conversationId}, conversation_id),
           provider_thread_id = coalesce(${input.providerThreadId}, provider_thread_id),
           provider_message_id = coalesce(${input.providerMessageId ?? null}, provider_message_id),
           internet_message_id = coalesce(${input.internetMessageId}, internet_message_id), reason = null, updated_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} and status in ('accepted', 'unknown')`);
  if ((res.rowCount ?? 0) > 0) await parkIntent(tx, input.workspaceId, input.intentId);
  return (res.rowCount ?? 0) > 0;
}

/**
 * A crash or lost response after "submitting" was committed: the message may
 * have gone out. After the stale time it becomes uncertain, its reservation
 * kept, and it is never sent again automatically.
 */
export async function staleSubmissions(tx: Transaction, workspaceId: string, olderThanSeconds: number) {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and status = 'submitting'
       and submitted_at < now() - make_interval(secs => ${olderThanSeconds})`);
  return rows.rows.map((r) => r.id);
}

export async function markUncertain(tx: Transaction, workspaceId: string, intentId: string): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.send_intents set status = 'unknown', reason = 'no_outcome_recorded', updated_at = now()
     where workspace_id = ${workspaceId} and id = ${intentId} and status = 'submitting'`);
  await tx.execute(sql`
    update coldoutbox.send_attempts set outcome = 'unknown', error_kind = 'no_outcome_recorded', finished_at = now()
     where workspace_id = ${workspaceId} and intent_id = ${intentId} and outcome is null`);
  await parkIntent(tx, workspaceId, intentId);
  return (res.rowCount ?? 0) > 0;
}

/** Workspaces with an intent stuck in "submitting" (scheduler context is not needed: called per workspace). */
export async function workspacesWithOpenWork(tx: Transaction): Promise<string[]> {
  const rows = await tx.execute<{ workspace_id: string }>(sql`
    select distinct workspace_id from coldoutbox.send_schedule limit 500`);
  return rows.rows.map((r) => r.workspace_id);
}

/**
 * Does this attempt still own its message? Locks the intent row until the transaction ends, so the answer
 * holds while the caller acts on it. False once the watchdog, a recovery or a person has closed the attempt
 * or the intent has left "submitting": the worker then submits nothing and changes nothing about the message.
 */
export async function attemptStillOpen(
  tx: Transaction,
  input: { workspaceId: string; intentId: string; attemptId: string },
): Promise<boolean> {
  const intent = await tx.execute<{ status: string }>(sql`
    select status from coldoutbox.send_intents
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} for update`);
  if (intent.rows[0]?.status !== 'submitting') return false;
  // A second statement, so it sees what was committed while the row lock was awaited.
  const attempt = await tx.execute(sql`
    select 1 from coldoutbox.send_attempts
     where workspace_id = ${input.workspaceId} and intent_id = ${input.intentId} and id = ${input.attemptId}
       and outcome is null`);
  return (attempt.rowCount ?? 0) > 0;
}

/**
 * Checked immediately before a message is handed to the provider, with the lead row share-locked so
 * a deletion either commits first (and is seen here) or waits until this check is over. A campaign
 * step stops when its lead is archived or in the Recycle Bin; a manual email stops when its address
 * belongs to a lead deleted after the email was confirmed (an email written after the deletion is
 * the person's own new decision).
 */
export async function leadRemovedBeforeSubmit(
  tx: Transaction,
  intent: Pick<IntentRow, 'workspaceId' | 'kind' | 'leadId' | 'emailHash' | 'createdAt'>,
): Promise<boolean> {
  if (intent.kind === 'campaign' && intent.leadId) {
    const rows = await tx.execute<{ gone: boolean }>(sql`
      select (archived_at is not null or deleted_at is not null) as gone from coldoutbox.leads
       where workspace_id = ${intent.workspaceId} and id = ${intent.leadId} for share`);
    return rows.rows[0]?.gone ?? false;
  }
  if (intent.kind === 'manual') {
    const rows = await tx.execute<{ id: string }>(sql`
      select id from coldoutbox.leads
       where workspace_id = ${intent.workspaceId} and email_hash = ${intent.emailHash}
         and deleted_at is not null and deleted_at >= ${intent.createdAt}::timestamptz
       for share`);
    return rows.rows.length > 0;
  }
  return false;
}

/** Cancel every open step of a person in a campaign (or in every campaign), with a reason. */
export async function cancelOpenSteps(
  tx: Transaction,
  input: { workspaceId: string; emailHash?: string; campaignId?: string; leadId?: string; reason: string },
): Promise<string[]> {
  const parts = [
    sql`workspace_id = ${input.workspaceId}`,
    sql`kind = 'campaign'`,
    sql`status in ('waiting', 'scheduled', 'held')`,
  ];
  if (input.emailHash) parts.push(sql`email_hash = ${input.emailHash}`);
  if (input.campaignId) parts.push(sql`campaign_id = ${input.campaignId}`);
  if (input.leadId) parts.push(sql`lead_id = ${input.leadId}`);
  const res = await tx.execute<{ id: string; campaign_id: string; lead_id: string }>(sql`
    update coldoutbox.send_intents set status = 'cancelled', reason = ${input.reason}, reserved_at = null, updated_at = now()
     where ${sql.join(parts, sql` and `)}
     returning id, campaign_id, lead_id`);
  const ids = res.rows.map((r) => r.id);
  if (ids.length > 0)
    await tx.execute(sql`
      delete from coldoutbox.send_schedule where workspace_id = ${input.workspaceId} and intent_id = any(${uuidArray(ids)})`);
  return ids;
}

/**
 * A do-not-contact entry reaches work that is already queued: open campaign steps are cancelled and their
 * claims released, and a queued manual email or reply to the address is put on hold. Messages already handed
 * to a provider cannot be recalled. The worker repeats the do-not-contact check before every submission; this
 * makes schedules, forecasts and status agree with it at once.
 */
export async function stopPendingOutreach(tx: Transaction, workspaceId: string, emailHash: string): Promise<number> {
  const cancelled = await cancelOpenSteps(tx, { workspaceId, emailHash, reason: 'do_not_contact' });
  await tx.execute(sql`
    update coldoutbox.outreach_claims set released_at = now(), release_reason = 'do_not_contact'
     where workspace_id = ${workspaceId} and email_hash = ${emailHash} and released_at is null
       and not exists (select 1 from coldoutbox.send_intents i
         where i.workspace_id = ${workspaceId} and i.email_hash = ${emailHash} and i.status in ('submitting', 'accepted', 'unknown'))`);
  const held = await tx.execute<{ id: string }>(sql`
    update coldoutbox.send_intents set status = 'held', reason = 'do_not_contact', updated_at = now()
     where workspace_id = ${workspaceId} and email_hash = ${emailHash} and kind <> 'campaign' and status = 'scheduled'
     returning id`);
  const ids = held.rows.map((r) => r.id);
  if (ids.length > 0)
    await tx.execute(sql`
      delete from coldoutbox.send_schedule where workspace_id = ${workspaceId} and intent_id = any(${uuidArray(ids)})`);
  return cancelled.length + ids.length;
}

/** stopPendingOutreach for every address among these that still has queued or waiting work. */
export async function stopPendingOutreachFor(
  tx: Transaction,
  workspaceId: string,
  emailHashes: readonly string[],
): Promise<void> {
  if (emailHashes.length === 0) return;
  const open = await tx.execute<{ email_hash: string }>(sql`
    select distinct email_hash from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and email_hash = any(${textArray(emailHashes)})
       and status in ('waiting', 'scheduled', 'held')`);
  for (const r of open.rows) await stopPendingOutreach(tx, workspaceId, r.email_hash);
}

/** Which of these addresses this mailbox has submitted a message to (lower-cased comparison). */
export async function writtenToByMailbox(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  addresses: readonly string[],
): Promise<Set<string>> {
  if (addresses.length === 0) return new Set();
  const rows = await tx.execute<{ recipient: string }>(sql`
    select distinct lower(i.recipient_email) as recipient from coldoutbox.send_intents i
     where i.workspace_id = ${workspaceId} and i.mailbox_id = ${mailboxId} and i.submitted_at is not null
       and lower(i.recipient_email) = any(${textArray(addresses.map((a) => a.toLowerCase()))})`);
  return new Set(rows.rows.map((r) => r.recipient));
}

/** The addresses ColdOutbox wrote to that an incoming message answers: by its reply headers or its thread. */
export async function recipientsAnswered(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  message: { threadId: string; messageIds: string[] },
): Promise<string[]> {
  const rows = await tx.execute<{ recipient_email: string }>(sql`
    select distinct lower(i.recipient_email) as recipient_email from coldoutbox.send_intents i
     where i.workspace_id = ${workspaceId} and i.submitted_at is not null and i.kind in ('campaign', 'manual', 'reply')
       and (i.internet_message_id = any(${textArray(message.messageIds)})
         or (i.mailbox_id = ${mailboxId} and i.provider_thread_id = ${message.threadId}))
     limit 5`);
  return rows.rows.map((r) => r.recipient_email);
}

/** Hold every open step of a person in a campaign after the given step (a refused or uncertain step). */
export async function holdLaterSteps(
  tx: Transaction,
  input: { workspaceId: string; campaignId: string; leadId: string; reason: string },
): Promise<number> {
  const res = await tx.execute<{ id: string }>(sql`
    update coldoutbox.send_intents set status = 'held', reason = ${input.reason}, updated_at = now()
     where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId} and lead_id = ${input.leadId}
       and kind = 'campaign' and status in ('waiting', 'scheduled')
     returning id`);
  const ids = res.rows.map((r) => r.id);
  if (ids.length > 0)
    await tx.execute(sql`
      delete from coldoutbox.send_schedule where workspace_id = ${input.workspaceId} and intent_id = any(${uuidArray(ids)})`);
  return ids.length;
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export interface ReservationCounts {
  workspace: number;
  mailbox: number;
  domain: number;
  campaignMailbox: number;
  campaignDomain: number;
  campaign: number;
  company: number;
  contact: number;
  /** The mailbox's latest campaign or manual email reservation (the shared minimum gap). */
  lastMailboxAt: Date | null;
  /** This campaign's latest reservation from the mailbox (its own custom interval). */
  lastCampaignMailboxAt: Date | null;
}

/** Reservations in the last 24 hours for every scope that applies to one message. Run under lockReservations. */
export async function reservationCounts(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    mailboxId: string;
    /** The mailbox's address: its global limit counts by address, so a reconnected mailbox keeps its usage. */
    senderEmail: string;
    senderDomain: string;
    campaignId: string | null;
    companyKey: string | null;
    emailHash: string;
  },
): Promise<ReservationCounts> {
  const rows = await tx.execute<{
    workspace: number;
    mailbox: number;
    domain: number;
    campaign_mailbox: number;
    campaign_domain: number;
    campaign: number;
    company: number;
    contact: number;
    last_mailbox: string | null;
    last_campaign_mailbox: string | null;
  }>(sql`
    select count(*)::int as workspace,
           count(*) filter (where mailbox_id = ${input.mailboxId} or lower(sender_email) = lower(${input.senderEmail}))::int as mailbox,
           count(*) filter (where lower(sender_domain) = lower(${input.senderDomain}))::int as domain,
           count(*) filter (where campaign_id = ${input.campaignId} and mailbox_id = ${input.mailboxId})::int as campaign_mailbox,
           count(*) filter (where campaign_id = ${input.campaignId} and sender_domain = ${input.senderDomain})::int as campaign_domain,
           count(*) filter (where campaign_id = ${input.campaignId})::int as campaign,
           count(*) filter (where kind = 'campaign' and company_key is not null and company_key = ${input.companyKey})::int as company,
           count(*) filter (where kind in ('campaign', 'manual') and email_hash = ${input.emailHash})::int as contact,
           max(reserved_at) filter (where mailbox_id = ${input.mailboxId} and kind in ('campaign', 'manual'))::text as last_mailbox,
           max(reserved_at) filter (where mailbox_id = ${input.mailboxId} and campaign_id = ${input.campaignId})::text as last_campaign_mailbox
      from coldoutbox.send_intents
     where workspace_id = ${input.workspaceId} and reserved_at > now() - interval '24 hours' and id <> ${input.intentId}`);
  const r = rows.rows[0];
  return {
    workspace: r?.workspace ?? 0,
    mailbox: r?.mailbox ?? 0,
    domain: r?.domain ?? 0,
    campaignMailbox: r?.campaign_mailbox ?? 0,
    campaignDomain: r?.campaign_domain ?? 0,
    campaign: r?.campaign ?? 0,
    company: r?.company ?? 0,
    contact: r?.contact ?? 0,
    lastMailboxAt: r?.last_mailbox ? new Date(r.last_mailbox) : null,
    lastCampaignMailboxAt: r?.last_campaign_mailbox ? new Date(r.last_campaign_mailbox) : null,
  };
}

// ---------------------------------------------------------------------------
// Outreach claims (1.11)
// ---------------------------------------------------------------------------

/**
 * Claim an address for this campaign. True when the campaign holds the claim
 * (new or already its own); false when another campaign holds it.
 */
export async function claimOutreach(
  tx: Transaction,
  input: { workspaceId: string; emailHash: string; campaignId: string; leadId: string },
): Promise<boolean> {
  await tx.execute(sql`
    insert into coldoutbox.outreach_claims (workspace_id, email_hash, campaign_id, lead_id)
    values (${input.workspaceId}, ${input.emailHash}, ${input.campaignId}, ${input.leadId})
    on conflict (workspace_id, email_hash) where released_at is null do nothing`);
  const rows = await tx.execute<{ campaign_id: string }>(sql`
    select campaign_id from coldoutbox.outreach_claims
     where workspace_id = ${input.workspaceId} and email_hash = ${input.emailHash} and released_at is null`);
  return rows.rows[0]?.campaign_id === input.campaignId;
}

/** claimOutreach for many people: the address hashes this campaign now holds. */
export async function claimOutreachMany(
  tx: Transaction,
  input: { workspaceId: string; campaignId: string; people: readonly { emailHash: string; leadId: string }[] },
): Promise<Set<string>> {
  if (input.people.length === 0) return new Set();
  const rows = JSON.stringify(input.people.map((p) => ({ email_hash: p.emailHash, lead_id: p.leadId })));
  await tx.execute(sql`
    insert into coldoutbox.outreach_claims (workspace_id, email_hash, campaign_id, lead_id)
    select ${input.workspaceId}, v.email_hash, ${input.campaignId}, v.lead_id
      from jsonb_to_recordset(${rows}::jsonb) as v(email_hash text, lead_id uuid)
    on conflict (workspace_id, email_hash) where released_at is null do nothing`);
  const held = await tx.execute<{ email_hash: string }>(sql`
    select email_hash from coldoutbox.outreach_claims
     where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId} and released_at is null
       and email_hash = any(${textArray(input.people.map((p) => p.emailHash))})`);
  return new Set(held.rows.map((r) => r.email_hash));
}

export async function releaseClaims(
  tx: Transaction,
  input: { workspaceId: string; campaignId: string; leadId?: string; reason: string },
): Promise<number> {
  const res = await tx.execute(sql`
    update coldoutbox.outreach_claims set released_at = now(), release_reason = ${input.reason}
     where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId} and released_at is null
       ${input.leadId ? sql`and lead_id = ${input.leadId}` : sql``}`);
  return res.rowCount ?? 0;
}

/** Release claims of people whose sequence in this campaign has nothing open any more. */
export async function releaseFinishedClaims(tx: Transaction, workspaceId: string, campaignId: string): Promise<number> {
  const res = await tx.execute(sql`
    update coldoutbox.outreach_claims c set released_at = now(), release_reason = 'sequence_finished'
     where c.workspace_id = ${workspaceId} and c.campaign_id = ${campaignId} and c.released_at is null
       and not exists (select 1 from coldoutbox.send_intents i
         where i.workspace_id = c.workspace_id and i.campaign_id = c.campaign_id and i.lead_id = c.lead_id
           and i.status in ('waiting', 'scheduled', 'held', 'submitting', 'accepted', 'unknown'))`);
  return res.rowCount ?? 0;
}

/** Addresses another campaign holds, among the given hashes. */
export async function claimedElsewhere(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  hashes: string[],
): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const rows = await tx.execute<{ email_hash: string }>(sql`
    select email_hash from coldoutbox.outreach_claims
     where workspace_id = ${workspaceId} and released_at is null and campaign_id <> ${campaignId}
       and email_hash = any(${textArray(hashes)})`);
  return new Set(rows.rows.map((r) => r.email_hash));
}

// ---------------------------------------------------------------------------
// Campaign run state
// ---------------------------------------------------------------------------

export async function setRunState(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    state: 'running' | 'paused' | 'cancelled' | 'completed';
    userId: string | null;
    pauseReason?: 'manual' | 'safety';
    safetyEvidence?: Record<string, unknown> | null;
    launch?: boolean;
  },
): Promise<void> {
  const paused = input.state === 'paused';
  await tx.execute(sql`
    update coldoutbox.campaigns
       set run_state = ${input.state},
           launched_at = ${input.launch ? sql`coalesce(launched_at, now())` : sql`launched_at`},
           launched_by = ${input.launch ? sql`coalesce(launched_by, ${input.userId}::uuid)` : sql`launched_by`},
           paused_at = ${paused ? sql`now()` : sql`null`}, paused_by = ${paused ? input.userId : null},
           pause_reason = ${paused ? (input.pauseReason ?? 'manual') : null},
           safety_evidence = ${input.safetyEvidence === undefined ? sql`safety_evidence` : input.safetyEvidence === null ? sql`null` : sql`${JSON.stringify(input.safetyEvidence)}::jsonb`},
           finished_at = ${input.state === 'cancelled' || input.state === 'completed' ? sql`now()` : sql`null`}
     where workspace_id = ${input.workspaceId} and id = ${input.campaignId}`);
  if (input.state !== 'running') {
    // Watchdogs of messages already handed over stay, as at the workspace stop.
    await tx.execute(sql`
      delete from coldoutbox.send_schedule s using coldoutbox.send_intents i
       where s.workspace_id = ${input.workspaceId} and i.workspace_id = s.workspace_id and i.id = s.intent_id
         and i.campaign_id = ${input.campaignId} and i.status not in ('submitting', 'accepted')`);
  }
}

/** Share-lock a campaign for one dispatch decision: a pause, cancel or edit waits for it, and it waits for them. */
export async function lockCampaignForDispatch(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<string | null> {
  const rows = await tx.execute<{ run_state: string }>(sql`
    select run_state from coldoutbox.campaigns where workspace_id = ${workspaceId} and id = ${campaignId} for share`);
  return rows.rows[0]?.run_state ?? null;
}

/** Stop gradual sending from growing (the first warning). */
export async function freezeGradual(tx: Transaction, workspaceId: string, campaignId: string): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.campaigns set gradual_frozen_at = coalesce(gradual_frozen_at, now())
     where workspace_id = ${workspaceId} and id = ${campaignId}`);
}

export async function unfreezeGradual(tx: Transaction, workspaceId: string, campaignId: string): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.campaigns set gradual_frozen_at = null where workspace_id = ${workspaceId} and id = ${campaignId}`);
}

export async function runningCampaignIds(tx: Transaction, workspaceId: string): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.campaigns where workspace_id = ${workspaceId} and run_state = 'running'`);
  return rows.rows.map((r) => r.id);
}

/** Mark a running campaign completed when nothing is open any more. */
export async function completeIfDone(tx: Transaction, workspaceId: string, campaignId: string): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.campaigns set run_state = 'completed', finished_at = now()
     where workspace_id = ${workspaceId} and id = ${campaignId} and run_state = 'running'
       and exists (select 1 from coldoutbox.send_intents i where i.workspace_id = ${workspaceId} and i.campaign_id = ${campaignId})
       and not exists (select 1 from coldoutbox.send_intents i
         where i.workspace_id = ${workspaceId} and i.campaign_id = ${campaignId}
           and i.status in ('waiting', 'scheduled', 'held', 'submitting', 'accepted', 'unknown'))`);
  return (res.rowCount ?? 0) > 0;
}

export interface IntentCounts {
  waiting: number;
  scheduled: number;
  held: number;
  submitting: number;
  accepted: number;
  sent: number;
  unknown: number;
  failed: number;
  cancelled: number;
}

const emptyCounts = (): IntentCounts => ({
  waiting: 0,
  scheduled: 0,
  held: 0,
  submitting: 0,
  accepted: 0,
  sent: 0,
  unknown: 0,
  failed: 0,
  cancelled: 0,
});

export async function intentCounts(
  tx: Transaction,
  workspaceId: string,
  filter: { campaignId?: string; kind?: SendKind } = {},
): Promise<IntentCounts> {
  const parts = [sql`workspace_id = ${workspaceId}`, genuine(sql`simulated`)];
  if (filter.campaignId) parts.push(sql`campaign_id = ${filter.campaignId}`);
  if (filter.kind) parts.push(sql`kind = ${filter.kind}`);
  const rows = await tx.execute<{ status: IntentStatus; n: number }>(sql`
    select status, count(*)::int as n from coldoutbox.send_intents where ${sql.join(parts, sql` and `)} group by status`);
  const out = emptyCounts();
  for (const r of rows.rows) out[r.status] = r.n;
  return out;
}

export async function reasonCounts(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<{ status: IntentStatus; reason: string; n: number }[]> {
  const rows = await tx.execute<{ status: IntentStatus; reason: string; n: number }>(sql`
    select status, reason, count(*)::int as n from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and reason is not null and ${genuine(sql`simulated`)}
       and status in ('held', 'cancelled', 'failed', 'unknown', 'scheduled')
     group by status, reason order by n desc limit 50`);
  return rows.rows;
}

export interface IntentListRow extends IntentRow {
  leadName: string | null;
}

interface IntentListFilter {
  campaignId?: string;
  kind?: SendKind;
  statuses?: IntentStatus[];
  conversationId?: string;
  limit: number;
  offset: number;
}

const intentListWhere = (workspaceId: string, filter: IntentListFilter) => {
  const parts = [sql`i.workspace_id = ${workspaceId}`, genuine(sql`i.simulated`)];
  if (filter.campaignId) parts.push(sql`i.campaign_id = ${filter.campaignId}`);
  if (filter.kind) parts.push(sql`i.kind = ${filter.kind}`);
  if (filter.statuses?.length) parts.push(sql`i.status = any(${textArray(filter.statuses)})`);
  if (filter.conversationId) parts.push(sql`i.conversation_id = ${filter.conversationId}`);
  return sql.join(parts, sql` and `);
};

const INTENT_LIST_ORDER = sql`case i.status when 'unknown' then 0 when 'submitting' then 1 when 'held' then 2
  when 'scheduled' then 3 when 'accepted' then 4 when 'waiting' then 5 else 6 end,
  i.due_at nulls last, i.updated_at desc, i.id`;

const LEAD_NAME = sql`coalesce(l.full_name, nullif(concat_ws(' ', l.first_name, l.last_name), ''))`;

async function intentTotal(tx: Transaction, where: ReturnType<typeof intentListWhere>): Promise<number> {
  const total = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.send_intents i where ${where}`);
  return total.rows[0]?.n ?? 0;
}

export async function listIntents(
  tx: Transaction,
  workspaceId: string,
  filter: IntentListFilter,
): Promise<{ rows: IntentListRow[]; total: number }> {
  const where = intentListWhere(workspaceId, filter);
  const rows = await tx.execute<IntentDbRow & { lead_name: string | null }>(sql`
    select ${sql.raw(
      'i.id, i.workspace_id, i.kind, i.campaign_id, i.lead_id, i.step, i.operation_key, i.requested_by, i.mailbox_id, i.sender_email, i.sender_domain, i.recipient_email, i.email_hash, i.company_key, i.subject, i.body, i.fingerprint, i.conversation_id, i.provider_thread_id, i.in_reply_to, i.reference_ids, i.reply_to_provider_message_id, i.status, i.reason, i.due_at::text as due_at, i.reserved_at::text as reserved_at, i.attempts, i.pre_submit_failures, i.submitted_at::text as submitted_at, i.accepted_at::text as accepted_at, i.sent_at::text as sent_at, i.provider_message_id, i.internet_message_id, i.simulated, i.created_at::text as created_at, i.updated_at::text as updated_at',
    )},
           ${LEAD_NAME} as lead_name
      from coldoutbox.send_intents i
      left join coldoutbox.leads l on l.workspace_id = i.workspace_id and l.id = i.lead_id
     where ${where}
     order by ${INTENT_LIST_ORDER}
     limit ${filter.limit} offset ${filter.offset}`);
  return {
    rows: rows.rows.map((r) => ({ ...toIntent(r), leadName: r.lead_name })),
    total: await intentTotal(tx, where),
  };
}

/** What a message list shows of an intent. The message text is not among it and is not read. */
export type IntentSummaryRow = Pick<
  IntentListRow,
  | 'id'
  | 'kind'
  | 'step'
  | 'status'
  | 'reason'
  | 'recipientEmail'
  | 'leadId'
  | 'leadName'
  | 'senderEmail'
  | 'subject'
  | 'dueAt'
  | 'submittedAt'
  | 'acceptedAt'
  | 'sentAt'
  | 'attempts'
  | 'simulated'
>;

/** A page of listIntents, in the same order, without the columns a list never shows. */
export async function listIntentSummaries(
  tx: Transaction,
  workspaceId: string,
  filter: IntentListFilter,
): Promise<{ rows: IntentSummaryRow[]; total: number }> {
  const where = intentListWhere(workspaceId, filter);
  const rows = await tx.execute<
    Pick<
      IntentDbRow,
      | 'id'
      | 'kind'
      | 'step'
      | 'status'
      | 'reason'
      | 'recipient_email'
      | 'lead_id'
      | 'sender_email'
      | 'subject'
      | 'due_at'
      | 'submitted_at'
      | 'accepted_at'
      | 'sent_at'
      | 'attempts'
      | 'simulated'
    > & { lead_name: string | null }
  >(sql`
    select i.id, i.kind, i.step, i.status, i.reason, i.recipient_email, i.lead_id, i.sender_email, i.subject,
           i.due_at::text as due_at, i.submitted_at::text as submitted_at, i.accepted_at::text as accepted_at,
           i.sent_at::text as sent_at, i.attempts, i.simulated, ${LEAD_NAME} as lead_name
      from coldoutbox.send_intents i
      left join coldoutbox.leads l on l.workspace_id = i.workspace_id and l.id = i.lead_id
     where ${where}
     order by ${INTENT_LIST_ORDER}
     limit ${filter.limit} offset ${filter.offset}`);
  return {
    rows: rows.rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      step: r.step,
      status: r.status,
      reason: r.reason,
      recipientEmail: r.recipient_email,
      leadId: r.lead_id,
      leadName: r.lead_name,
      senderEmail: r.sender_email,
      subject: r.subject,
      dueAt: iso(r.due_at),
      submittedAt: iso(r.submitted_at),
      acceptedAt: iso(r.accepted_at),
      sentAt: iso(r.sent_at),
      attempts: r.attempts,
      simulated: r.simulated,
    })),
    total: await intentTotal(tx, where),
  };
}

/** Everyone the campaign has messages for, in any status: one ID each, however many people there are. */
export async function launchedLeadIds(tx: Transaction, workspaceId: string, campaignId: string): Promise<Set<string>> {
  const rows = await tx.execute<{ lead_id: string }>(sql`
    select distinct lead_id from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and kind = 'campaign' and lead_id is not null`);
  return new Set(rows.rows.map((r) => r.lead_id));
}

/** When the campaign's next scheduled message is due, leaving out messages whose stored time is not to be used. */
export async function nextScheduledDueAt(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  except: string[] = [],
): Promise<string | null> {
  const rows = await tx.execute<{ due_at: string | null }>(sql`
    select min(due_at)::text as due_at from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and status = 'scheduled' and ${genuine(sql`simulated`)}
       and not (id = any(${sql.param(except)}::uuid[]))`);
  return iso(rows.rows[0]?.due_at ?? null);
}

/**
 * Intents of the campaign launched people that a person must look at, for re-applying approvals and resuming.
 * Both work from the step's identity and the newly approved text, so the stored text is not read.
 * A step held by a restore from a backup may already have gone out, so it is never offered for release.
 */
export async function heldCampaignIntents(tx: Transaction, workspaceId: string, campaignId: string) {
  const rows = await tx.execute<
    Pick<IntentDbRow, 'id' | 'lead_id' | 'step' | 'mailbox_id' | 'reason' | 'due_at' | 'pre_submit_failures'>
  >(sql`
    select id, lead_id, step, mailbox_id, reason, due_at, pre_submit_failures from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and status = 'held' and submitted_at is null
       and reason is distinct from 'restored_from_backup'`);
  return rows.rows.map((r) => ({
    id: r.id,
    leadId: r.lead_id,
    step: r.step,
    mailboxId: r.mailbox_id,
    reason: r.reason,
    dueAt: iso(r.due_at),
    preSubmitFailures: r.pre_submit_failures,
  }));
}

/**
 * Every step of the campaign that has not been handed over, held or still on its way, with the version it
 * carries: what applying approvals may replace.
 */
export async function unsentCampaignIntents(tx: Transaction, workspaceId: string, campaignId: string) {
  const rows = await tx.execute<
    Pick<
      IntentDbRow,
      'id' | 'lead_id' | 'step' | 'mailbox_id' | 'due_at' | 'pre_submit_failures' | 'status' | 'fingerprint'
    >
  >(sql`
    select id, lead_id, step, mailbox_id, due_at::text as due_at, pre_submit_failures, status, fingerprint
      from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and kind = 'campaign'
       and status in ('waiting', 'scheduled', 'held') and submitted_at is null
       and reason is distinct from 'restored_from_backup'`);
  return rows.rows.map((r) => ({
    id: r.id,
    leadId: r.lead_id,
    step: r.step,
    mailboxId: r.mailbox_id,
    dueAt: iso(r.due_at),
    preSubmitFailures: r.pre_submit_failures,
    status: r.status,
    fingerprint: r.fingerprint,
  }));
}

/** Put the newly approved version on a step that stays as it is on the schedule: only the text changes. */
export async function replaceIntentText(
  tx: Transaction,
  input: { workspaceId: string; intentId: string; subject: string; body: string; fingerprint: string },
): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.send_intents
       set subject = ${input.subject}, body = ${input.body}, fingerprint = ${input.fingerprint}, updated_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} and status in ('waiting', 'scheduled')
       and submitted_at is null`);
  return (res.rowCount ?? 0) > 0;
}

/** Refresh an unsent step with the newly approved version and put it (back) on the schedule. */
export async function refreshHeldIntent(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    subject: string;
    body: string;
    fingerprint: string;
    status: 'scheduled' | 'waiting';
    dueAt: Date | null;
  },
): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.send_intents
       set subject = ${input.subject}, body = ${input.body}, fingerprint = ${input.fingerprint}, status = ${input.status},
           reason = null, due_at = ${input.dueAt ? sql`${input.dueAt.toISOString()}::timestamptz` : sql`due_at`},
           updated_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} and status in ('held', 'scheduled')
       and submitted_at is null`);
  return (res.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Evidence from mailbox sync
// ---------------------------------------------------------------------------

/**
 * Accepted intents of a mailbox that its sync now shows in the Sent folder
 * (same mailbox, same provider message ID, outbound, in a kept conversation).
 */
export async function sentEvidence(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
): Promise<
  {
    intentId: string;
    conversationId: string;
    providerThreadId: string;
    providerMessageId: string;
    internetMessageId: string | null;
    sentAt: Date;
  }[]
> {
  const rows = await tx.execute<{
    intent_id: string;
    conversation_id: string;
    provider_thread_id: string;
    provider_message_id: string;
    internet_message_id: string | null;
    sent_at: string;
  }>(sql`
    select i.id as intent_id, m.conversation_id, m.provider_thread_id, m.provider_message_id, m.internet_message_id,
           coalesce(m.sent_at, m.received_at)::text as sent_at
      from coldoutbox.send_intents i
      join coldoutbox.mail_messages m
        on m.workspace_id = i.workspace_id and m.mailbox_id = i.mailbox_id
       and (m.provider_message_id = i.provider_message_id
            or (i.internet_message_id is not null and m.internet_message_id = i.internet_message_id))
     where i.workspace_id = ${workspaceId} and i.mailbox_id = ${mailboxId} and i.status in ('accepted', 'unknown')
       and m.direction = 'outbound' and m.conversation_id is not null
       and m.removed_at is null
     limit 500`);
  return rows.rows.map((r) => ({
    intentId: r.intent_id,
    conversationId: r.conversation_id,
    providerThreadId: r.provider_thread_id,
    providerMessageId: r.provider_message_id,
    internetMessageId: r.internet_message_id,
    sentAt: new Date(r.sent_at),
  }));
}

/** Store the Message-ID chosen for an intent before it is handed over (kept across a retry before submission). */
export async function setIntentMessageId(
  tx: Transaction,
  workspaceId: string,
  intentId: string,
  messageId: string,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.send_intents set internet_message_id = coalesce(internet_message_id, ${messageId})
     where workspace_id = ${workspaceId} and id = ${intentId}`);
}

/** Identifiers read back from the Sent folder right after acceptance. */
export async function addSentIdentifiers(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    providerMessageId: string | null;
    providerThreadId: string | null;
    internetMessageId: string | null;
  },
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.send_intents
       set provider_message_id = coalesce(provider_message_id, ${input.providerMessageId}),
           provider_thread_id = coalesce(provider_thread_id, ${input.providerThreadId}),
           internet_message_id = coalesce(${input.internetMessageId}, internet_message_id), updated_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} and status = 'accepted'`);
}

/**
 * Mail in a conversation a person linked to this lead from review: their word that it is this person's reply,
 * whatever its address or thread. Counted once its text was read, so the automatic-reply rules have run; until
 * then the mailbox does not count as refreshed and no follow-up goes.
 */
const linkedByPerson = (leadId: SQL) => sql`(m.body_state <> 'pending' and exists (
  select 1 from coldoutbox.mail_match_reviews r
    join coldoutbox.mail_messages k on k.workspace_id = r.workspace_id and k.id = r.message_id
    join coldoutbox.conversation_leads cl on cl.workspace_id = k.workspace_id and cl.conversation_id = k.conversation_id
   where r.workspace_id = m.workspace_id and r.status = 'linked' and r.resolved_by is not null
     and k.conversation_id = m.conversation_id and cl.lead_id = ${leadId}))`;

/**
 * Open campaign steps of people who replied (a human message from them, any
 * human inbound message in the step's conversation or one a person linked to
 * them, or one whose reply headers name a message the sequence sent from that
 * mailbox) after their first step was handed to the provider. Automatic
 * replies are never counted.
 */
export async function repliedOpenSteps(
  tx: Transaction,
  workspaceId: string,
): Promise<{ campaignId: string; leadId: string; emailHash: string; mailboxId: string; repliedAt: Date }[]> {
  const rows = await tx.execute<{
    campaign_id: string;
    lead_id: string;
    email_hash: string;
    mailbox_id: string;
    replied_at: string;
  }>(sql`
    select distinct on (o.campaign_id, o.lead_id) o.campaign_id, o.lead_id, o.email_hash, f.mailbox_id,
           m.received_at::text as replied_at
      from coldoutbox.send_intents o
      join coldoutbox.send_intents f
        on f.workspace_id = o.workspace_id and f.campaign_id = o.campaign_id and f.lead_id = o.lead_id
       and f.kind = 'campaign' and f.submitted_at is not null
      join coldoutbox.leads l on l.workspace_id = o.workspace_id and l.id = o.lead_id
      join coldoutbox.mail_messages m on m.workspace_id = o.workspace_id
       and m.direction = 'inbound' and m.auto_kind is null and m.removed_at is null
       and m.received_at >= f.submitted_at - interval '1 minute'
       and (m.from_address = l.email_key or (f.conversation_id is not null and m.conversation_id = f.conversation_id)
         or (m.mailbox_id = f.mailbox_id
             and (m.in_reply_to = f.internet_message_id or f.internet_message_id = any(m.reference_ids)))
         or ${linkedByPerson(sql`o.lead_id`)})
     where o.workspace_id = ${workspaceId} and o.kind = 'campaign' and o.status in ('waiting', 'scheduled', 'held')
     order by o.campaign_id, o.lead_id, m.received_at
     limit 500`);
  return rows.rows.map((r) => ({
    campaignId: r.campaign_id,
    leadId: r.lead_id,
    emailHash: r.email_hash,
    mailboxId: r.mailbox_id,
    repliedAt: new Date(r.replied_at),
  }));
}

/** A reply observed for one person since their first step went out (dispatch's own check). */
export async function hasReplySince(
  tx: Transaction,
  input: { workspaceId: string; leadId: string; since: string; conversationId: string | null },
): Promise<boolean> {
  const rows = await tx.execute<{ found: boolean }>(sql`
    select exists (
      select 1 from coldoutbox.mail_messages m
        join coldoutbox.leads l on l.workspace_id = m.workspace_id and l.id = ${input.leadId}
       where m.workspace_id = ${input.workspaceId} and m.direction = 'inbound' and m.auto_kind is null
         and m.removed_at is null and m.received_at >= ${input.since}::timestamptz - interval '1 minute'
         and (m.from_address = l.email_key ${input.conversationId ? sql`or m.conversation_id = ${input.conversationId}` : sql``}
           -- From another address, in another thread: its reply headers name a message sent to this person.
           or exists (select 1 from coldoutbox.send_intents s
             where s.workspace_id = m.workspace_id and s.mailbox_id = m.mailbox_id and s.lead_id = l.id
               and s.kind = 'campaign' and s.submitted_at >= ${input.since}::timestamptz
               and (s.internet_message_id = m.in_reply_to or s.internet_message_id = any(m.reference_ids)))
           or ${linkedByPerson(sql`l.id`)})
    ) as found`);
  return rows.rows[0]?.found ?? false;
}

/** Open campaign steps whose address is now on the do-not-contact list. */
export async function suppressedOpenSteps(tx: Transaction, workspaceId: string): Promise<string[]> {
  const rows = await tx.execute<{ email_hash: string }>(sql`
    select distinct i.email_hash from coldoutbox.send_intents i
     where i.workspace_id = ${workspaceId} and i.kind = 'campaign' and i.status in ('waiting', 'scheduled', 'held')
       and exists (select 1 from coldoutbox.suppressions s
         where s.workspace_id = i.workspace_id and s.email_hash = i.email_hash and s.withdrawn_at is null)
     limit 1000`);
  return rows.rows.map((r) => r.email_hash);
}

/**
 * The safety rule's sample: the most recent people of a campaign whose initial
 * email was accepted, newest first, which of them had a permanent address
 * failure reported since, and the failures a person has already reviewed.
 */
export async function safetySample(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  size: number,
): Promise<{ hashes: string[]; failures: Set<string>; reviewed: Set<string> }> {
  const reviewed = await tx.execute<{ hash: string }>(sql`
    select jsonb_array_elements_text(coalesce(safety_evidence->'acknowledged', '[]'::jsonb)) as hash
      from coldoutbox.campaigns where workspace_id = ${workspaceId} and id = ${campaignId}`);
  const rows = await tx.execute<{ email_hash: string; failed: boolean }>(sql`
    select i.email_hash,
           exists (select 1 from coldoutbox.recipient_events e
             where e.workspace_id = i.workspace_id and e.recipient_hash = i.email_hash and e.kind = 'delivery_failure'
               and e.category = 'permanent' and e.scope in ('recipient', 'recipient_domain')
               and e.occurred_at >= i.accepted_at - interval '1 minute') as failed
      from coldoutbox.send_intents i
     where i.workspace_id = ${workspaceId} and i.campaign_id = ${campaignId} and i.step = 'initial'
       and i.accepted_at is not null
     order by i.accepted_at desc limit ${size}`);
  return {
    hashes: rows.rows.map((r) => r.email_hash),
    failures: new Set(rows.rows.filter((r) => r.failed).map((r) => r.email_hash)),
    reviewed: new Set(reviewed.rows.map((r) => r.hash)),
  };
}

/**
 * A person reviewed a safety pause and resumes: remember which failures the pause showed, so those alone
 * cannot pause the campaign again. The failure reports stay, and so does each recipient's block.
 */
export async function acknowledgeSafetyFailures(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<void> {
  const rows = await tx.execute<{ evidence: { failed?: string[]; acknowledged?: string[] } | null }>(sql`
    select safety_evidence as evidence from coldoutbox.campaigns
     where workspace_id = ${workspaceId} and id = ${campaignId} for update`);
  const evidence = rows.rows[0]?.evidence ?? {};
  // A pause recorded without its list of addresses: the failures in the window now are what is reviewed.
  const seen = evidence.failed ?? [...(await safetySample(tx, workspaceId, campaignId, SAFETY_RULE.window)).failures];
  const acknowledged = [...new Set([...(evidence.acknowledged ?? []), ...seen])];
  await tx.execute(sql`
    update coldoutbox.campaigns set safety_evidence = ${JSON.stringify({ ...evidence, acknowledged })}::jsonb
     where workspace_id = ${workspaceId} and id = ${campaignId}`);
}

/** Did anything that freezes gradual sending happen since launch: an unreviewed delivery failure, a sending hold. */
export async function gradualWarning(tx: Transaction, workspaceId: string, campaignId: string): Promise<boolean> {
  const rows = await tx.execute<{ found: boolean }>(sql`
    select exists (
      select 1 from coldoutbox.send_intents i
        join coldoutbox.recipient_events e on e.workspace_id = i.workspace_id and e.recipient_hash = i.email_hash
       where i.workspace_id = ${workspaceId} and i.campaign_id = ${campaignId} and i.accepted_at is not null
         and e.kind = 'delivery_failure' and e.occurred_at >= i.accepted_at - interval '1 minute'
         and not exists (select 1 from coldoutbox.campaigns c
           where c.workspace_id = i.workspace_id and c.id = i.campaign_id
             and coalesce(c.safety_evidence->'acknowledged', '[]'::jsonb) ? e.recipient_hash)
    ) or exists (
      select 1 from coldoutbox.send_intents i
        join coldoutbox.protection_holds h on h.workspace_id = i.workspace_id and h.released_at is null
         and ((h.scope = 'mailbox' and h.target_key = i.sender_email) or (h.scope = 'domain' and h.target_key = i.sender_domain))
       where i.workspace_id = ${workspaceId} and i.campaign_id = ${campaignId}
    ) as found`);
  return rows.rows[0]?.found ?? false;
}

/**
 * Latest sync state of a mailbox, for the refresh before a follow-up. `caughtUp` is true only when the latest
 * attempt finished with nothing left to read: no failure, no unread page, no run in progress and no kept message
 * still waiting for its text (which the recipient-safety rules have not read yet). `failures` counts failed
 * attempts in a row.
 */
export async function mailboxSyncFreshness(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
): Promise<{
  lastSuccessAt: Date | null;
  coverage: string;
  phase: string;
  caughtUp: boolean;
  failures: number;
} | null> {
  const rows = await tx.execute<{
    last_success_at: string | null;
    coverage: string;
    phase: string;
    caught_up: boolean;
    consecutive_failures: number;
  }>(sql`
    select s.last_success_at::text as last_success_at, s.coverage, s.phase, s.consecutive_failures,
           (s.consecutive_failures = 0
            and coalesce(s.last_success_at >= s.last_attempt_at, s.last_success_at is not null)
            and not exists (select 1 from coldoutbox.mail_messages m
              where m.workspace_id = s.workspace_id and m.mailbox_id = s.mailbox_id and m.body_state = 'pending'
                and m.conversation_id is not null and m.removed_at is null)) as caught_up
      from coldoutbox.mailbox_sync_state s
     where s.workspace_id = ${workspaceId} and s.mailbox_id = ${mailboxId}`);
  const r = rows.rows[0];
  return r
    ? {
        lastSuccessAt: r.last_success_at ? new Date(r.last_success_at) : null,
        coverage: r.coverage,
        phase: r.phase,
        caughtUp: r.caught_up,
        failures: r.consecutive_failures,
      }
    : null;
}

/**
 * Why a follow-up may not go on this sync state; asked when it is reserved and again just before submission.
 * 'wait': no clean, complete refresh in the last ten minutes (retry later, longer while syncing keeps failing).
 * 'hold': the mailbox history itself is incomplete.
 */
export function followUpSyncProblem(
  sync: Awaited<ReturnType<typeof mailboxSyncFreshness>>,
  now: number,
): { kind: 'wait'; until: number } | { kind: 'hold' } | null {
  if (!sync) return { kind: 'hold' };
  if (!sync.caughtUp || !sync.lastSuccessAt || sync.lastSuccessAt.getTime() < now - 10 * 60_000)
    return { kind: 'wait', until: now + Math.min(30, 2 ** (sync.failures + 1)) * 60_000 };
  return sync.coverage === 'complete' ? null : { kind: 'hold' };
}

/** The message a reply answers: the newest message in the conversation, with its headers. */
export async function replyTarget(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
): Promise<{
  mailboxId: string;
  providerThreadId: string;
  subject: string;
  lastInbound: {
    providerMessageId: string;
    internetMessageId: string | null;
    references: string[];
    from: string | null;
  } | null;
  lastMessage: { providerMessageId: string; internetMessageId: string | null; references: string[] } | null;
  messageCount: number;
  leadIds: string[];
} | null> {
  const conv = await tx.execute<{
    mailbox_id: string;
    provider_thread_id: string;
    subject: string;
    message_count: number;
  }>(sql`
    select mailbox_id, provider_thread_id, subject, message_count from coldoutbox.mail_conversations
     where workspace_id = ${workspaceId} and id = ${conversationId}`);
  const c = conv.rows[0];
  if (!c) return null;
  const msgs = await tx.execute<{
    provider_message_id: string;
    internet_message_id: string | null;
    reference_ids: string[];
    from_address: string | null;
    direction: string;
    auto_kind: string | null;
  }>(sql`
    select provider_message_id, internet_message_id, reference_ids, from_address, direction, auto_kind
      from coldoutbox.mail_messages
     where workspace_id = ${workspaceId} and conversation_id = ${conversationId} and removed_at is null
     order by received_at desc limit 50`);
  const leads = await tx.execute<{ lead_id: string }>(sql`
    select lead_id from coldoutbox.conversation_leads where workspace_id = ${workspaceId} and conversation_id = ${conversationId}`);
  const inbound = msgs.rows.find((m) => m.direction === 'inbound' && m.auto_kind === null);
  const last = msgs.rows[0];
  return {
    mailboxId: c.mailbox_id,
    providerThreadId: c.provider_thread_id,
    subject: c.subject,
    lastInbound: inbound
      ? {
          providerMessageId: inbound.provider_message_id,
          internetMessageId: inbound.internet_message_id,
          references: inbound.reference_ids,
          from: inbound.from_address,
        }
      : null,
    lastMessage: last
      ? {
          providerMessageId: last.provider_message_id,
          internetMessageId: last.internet_message_id,
          references: last.reference_ids,
        }
      : null,
    messageCount: c.message_count,
    leadIds: leads.rows.map((r) => r.lead_id),
  };
}

// ---------------------------------------------------------------------------
// Notifications (1.56)
// ---------------------------------------------------------------------------

export interface NewNotification {
  kind:
    | 'reply'
    | 'mailbox_disconnected'
    | 'send_uncertain'
    | 'send_refused'
    | 'safety_pause'
    | 'safety_warning'
    | 'sending_stopped';
  severity: 'info' | 'warning' | 'urgent';
  title: string;
  body: string;
  link?: string | null;
  mailboxId?: string | null;
  dedupeKey: string;
}

export async function notify(tx: Transaction, workspaceId: string, n: NewNotification): Promise<boolean> {
  const res = await tx.execute(sql`
    insert into coldoutbox.notifications (workspace_id, kind, severity, title, body, link, mailbox_id, dedupe_key)
    values (${workspaceId}, ${n.kind}, ${n.severity}, ${n.title.slice(0, 120)}, ${n.body.slice(0, 300)},
            ${n.link ?? null}, ${n.mailboxId ?? null}, ${n.dedupeKey.slice(0, 200)})
    on conflict (workspace_id, dedupe_key) do nothing`);
  return (res.rowCount ?? 0) > 0;
}

export interface NotificationRow {
  id: string;
  kind: NewNotification['kind'];
  severity: 'info' | 'warning' | 'urgent';
  title: string;
  body: string;
  link: string | null;
  createdAt: string;
  dismissedAt: string | null;
  /**
   * A reply notification's message, read now (never stored in the notification): who wrote, to which
   * mailbox, and its subject. Present only when the message is still there; visibility is the same as the
   * notification's, so only people who may read that mailbox ever get it.
   */
  reply: {
    senderName: string | null;
    senderAddress: string | null;
    subject: string;
    mailbox: string;
    receivedAt: string;
  } | null;
}

/** Notifications a person may see: reply notifications only for mailboxes they may read. */
export async function listNotifications(
  tx: Transaction,
  workspaceId: string,
  readableMailboxIds: string[],
  options: { includeDismissed: boolean; limit: number },
): Promise<{ rows: NotificationRow[]; open: number; urgent: number }> {
  const visible = sql`(n.mailbox_id is null or n.mailbox_id = any(${uuidArray(readableMailboxIds)}))`;
  const rows = await tx.execute<{
    id: string;
    kind: NewNotification['kind'];
    severity: 'info' | 'warning' | 'urgent';
    title: string;
    body: string;
    link: string | null;
    created_at: string;
    dismissed_at: string | null;
    r_name: string | null;
    r_address: string | null;
    r_subject: string | null;
    r_mailbox: string | null;
    r_at: string | null;
  }>(sql`
    select n.id, n.kind, n.severity, n.title, n.body, n.link, n.created_at::text as created_at,
           n.dismissed_at::text as dismissed_at, d.from_name as r_name, d.from_address as r_address,
           d.subject as r_subject, d.mailbox_email as r_mailbox, d.received_at::text as r_at
      from coldoutbox.notifications n
      left join lateral (
        select m.from_name, m.from_address, m.subject, m.received_at, mb.email as mailbox_email
          from coldoutbox.mail_messages m
          join coldoutbox.mailboxes mb on mb.workspace_id = m.workspace_id and mb.id = m.mailbox_id
         where n.kind = 'reply' and m.workspace_id = n.workspace_id and m.removed_at is null
           and m.id = (case when n.dedupe_key ~ '^reply:[0-9a-f-]{36}$' then substring(n.dedupe_key from 7)::uuid end)
      ) d on true
     where n.workspace_id = ${workspaceId} and ${visible} and ${genuineMailbox(sql`n.mailbox_id`)} ${options.includeDismissed ? sql`` : sql`and n.dismissed_at is null`}
     order by n.dismissed_at is not null, n.created_at desc limit ${options.limit}`);
  const counts = await tx.execute<{ open: number; urgent: number }>(sql`
    select count(*)::int as open, count(*) filter (where n.severity = 'urgent')::int as urgent
      from coldoutbox.notifications n
     where n.workspace_id = ${workspaceId} and n.dismissed_at is null and ${visible}
       and ${genuineMailbox(sql`n.mailbox_id`)}`);
  return {
    rows: rows.rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      severity: r.severity,
      title: r.title,
      body: r.body,
      link: r.link,
      createdAt: iso(r.created_at) ?? '',
      dismissedAt: iso(r.dismissed_at),
      reply:
        r.r_subject !== null && r.r_mailbox !== null
          ? {
              senderName: r.r_name,
              senderAddress: r.r_address,
              subject: r.r_subject,
              mailbox: r.r_mailbox,
              receivedAt: iso(r.r_at) ?? '',
            }
          : null,
    })),
    open: counts.rows[0]?.open ?? 0,
    urgent: counts.rows[0]?.urgent ?? 0,
  };
}

export async function dismissNotifications(
  tx: Transaction,
  workspaceId: string,
  readableMailboxIds: string[],
  userId: string,
  id: string | null,
): Promise<number> {
  const res = await tx.execute(sql`
    update coldoutbox.notifications n set dismissed_at = now(), dismissed_by = ${userId}
     where n.workspace_id = ${workspaceId} and n.dismissed_at is null
       and (n.mailbox_id is null or n.mailbox_id = any(${uuidArray(readableMailboxIds)}))
       ${id ? sql`and n.id = ${id}` : sql``}`);
  return res.rowCount ?? 0;
}

/**
 * New human replies in a mailbox's kept conversations (a lead's, or a Compose email's), not notified yet: one
 * notification per message, by its dedupe key, however often the mailbox is synced. Automatic replies and
 * delivery reports never count.
 */
export async function newLeadReplies(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
): Promise<{ conversationId: string; messageId: string; fromLead: boolean }[]> {
  const rows = await tx.execute<{ conversation_id: string; message_id: string; from_lead: boolean }>(sql`
    select m.conversation_id, m.id as message_id,
           exists (select 1 from coldoutbox.conversation_leads cl
                    where cl.workspace_id = m.workspace_id and cl.conversation_id = m.conversation_id) as from_lead
      from coldoutbox.mail_messages m
     where m.workspace_id = ${workspaceId} and m.mailbox_id = ${mailboxId} and m.direction = 'inbound'
       and m.auto_kind is null and m.conversation_id is not null and m.removed_at is null
       and m.created_at > now() - interval '2 days'
       and not exists (select 1 from coldoutbox.notifications n
         where n.workspace_id = m.workspace_id and n.dedupe_key = 'reply:' || m.id::text)
     order by m.received_at desc limit 50`);
  return rows.rows.map((r) => ({ conversationId: r.conversation_id, messageId: r.message_id, fromLead: r.from_lead }));
}

// ---------------------------------------------------------------------------
// Interested handoff (1.53)
// ---------------------------------------------------------------------------

export async function recordHandoff(
  tx: Transaction,
  input: {
    workspaceId: string;
    conversationId: string;
    mailboxId: string;
    leadId: string | null;
    messageCount: number;
    userId: string;
  },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.conversation_handoffs (workspace_id, conversation_id, mailbox_id, lead_id, message_count, marked_by)
    values (${input.workspaceId}, ${input.conversationId}, ${input.mailboxId}, ${input.leadId}, ${input.messageCount}, ${input.userId})
    returning id`);
  return rows.rows[0]?.id ?? '';
}

export async function latestHandoff(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
): Promise<{ markedAt: string; markedByName: string | null; messageCount: number } | null> {
  const rows = await tx.execute<{ marked_at: string; marked_by_name: string | null; message_count: number }>(sql`
    select h.marked_at::text as marked_at, u.display_name as marked_by_name, h.message_count
      from coldoutbox.conversation_handoffs h left join coldoutbox.users u on u.id = h.marked_by
     where h.workspace_id = ${workspaceId} and h.conversation_id = ${conversationId}
     order by h.marked_at desc limit 1`);
  const r = rows.rows[0];
  return r ? { markedAt: iso(r.marked_at) ?? '', markedByName: r.marked_by_name, messageCount: r.message_count } : null;
}

// ---------------------------------------------------------------------------
// Placement tests (2.04)
// ---------------------------------------------------------------------------

export async function listTestAddresses(
  tx: Transaction,
  workspaceId: string,
): Promise<{ id: string; address: string; addedAt: string; addedByName: string | null }[]> {
  const rows = await tx.execute<{ id: string; address: string; added_at: string; added_by_name: string | null }>(sql`
    select a.id, a.address, a.added_at::text as added_at, u.display_name as added_by_name
      from coldoutbox.placement_test_addresses a left join coldoutbox.users u on u.id = a.added_by
     where a.workspace_id = ${workspaceId} and a.removed_at is null order by a.address limit 50`);
  return rows.rows.map((r) => ({
    id: r.id,
    address: r.address,
    addedAt: iso(r.added_at) ?? '',
    addedByName: r.added_by_name,
  }));
}

export async function isTestAddress(tx: Transaction, workspaceId: string, address: string): Promise<boolean> {
  const rows = await tx.execute<{ found: boolean }>(sql`
    select exists (select 1 from coldoutbox.placement_test_addresses
      where workspace_id = ${workspaceId} and address = ${address} and removed_at is null) as found`);
  return rows.rows[0]?.found ?? false;
}

export async function addTestAddress(tx: Transaction, workspaceId: string, address: string, userId: string) {
  const res = await tx.execute(sql`
    insert into coldoutbox.placement_test_addresses (workspace_id, address, added_by) values (${workspaceId}, ${address}, ${userId})
    on conflict (workspace_id, address) where removed_at is null do nothing`);
  return (res.rowCount ?? 0) > 0;
}

export async function removeTestAddress(tx: Transaction, workspaceId: string, id: string, userId: string) {
  const res = await tx.execute(sql`
    update coldoutbox.placement_test_addresses set removed_at = now(), removed_by = ${userId}
     where workspace_id = ${workspaceId} and id = ${id} and removed_at is null`);
  return (res.rowCount ?? 0) > 0;
}

export async function insertPlacementTest(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    mailboxId: string;
    senderDomain: string;
    address: string;
    userId: string;
  },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.placement_tests (workspace_id, intent_id, mailbox_id, sender_domain, address, created_by)
    values (${input.workspaceId}, ${input.intentId}, ${input.mailboxId}, ${input.senderDomain}, ${input.address}, ${input.userId})
    returning id`);
  return rows.rows[0]?.id ?? '';
}

export interface PlacementTestRow {
  id: string;
  intentId: string;
  mailboxId: string;
  senderEmail: string;
  senderDomain: string;
  address: string;
  status: IntentStatus;
  reason: string | null;
  observedFolder: string | null;
  testProvider: string | null;
  observedOn: string | null;
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  note: string | null;
  observedByName: string | null;
  observedAt: string | null;
  createdAt: string;
  createdByName: string | null;
  acceptedAt: string | null;
}

export async function listPlacementTests(
  tx: Transaction,
  workspaceId: string,
  limit = 50,
): Promise<PlacementTestRow[]> {
  const rows = await tx.execute<{
    id: string;
    intent_id: string;
    mailbox_id: string;
    sender_email: string;
    sender_domain: string;
    address: string;
    status: IntentStatus;
    reason: string | null;
    observed_folder: string | null;
    test_provider: string | null;
    observed_on: string | null;
    spf: string | null;
    dkim: string | null;
    dmarc: string | null;
    note: string | null;
    observed_by_name: string | null;
    observed_at: string | null;
    created_at: string;
    created_by_name: string | null;
    accepted_at: string | null;
  }>(sql`
    select t.id, t.intent_id, t.mailbox_id, i.sender_email, t.sender_domain, t.address, i.status, i.reason,
           t.observed_folder, t.test_provider, to_char(t.observed_on, 'YYYY-MM-DD') as observed_on, t.spf, t.dkim, t.dmarc,
           t.note, ou.display_name as observed_by_name, t.observed_at::text as observed_at, t.created_at::text as created_at,
           cu.display_name as created_by_name, i.accepted_at::text as accepted_at
      from coldoutbox.placement_tests t
      join coldoutbox.send_intents i on i.workspace_id = t.workspace_id and i.id = t.intent_id
      left join coldoutbox.users ou on ou.id = t.observed_by
      left join coldoutbox.users cu on cu.id = t.created_by
     where t.workspace_id = ${workspaceId} and ${genuine(sql`i.simulated`)}
     order by t.created_at desc limit ${limit}`);
  return rows.rows.map((r) => ({
    id: r.id,
    intentId: r.intent_id,
    mailboxId: r.mailbox_id,
    senderEmail: r.sender_email,
    senderDomain: r.sender_domain,
    address: r.address,
    status: r.status,
    reason: r.reason,
    observedFolder: r.observed_folder,
    testProvider: r.test_provider,
    observedOn: r.observed_on,
    spf: r.spf,
    dkim: r.dkim,
    dmarc: r.dmarc,
    note: r.note,
    observedByName: r.observed_by_name,
    observedAt: iso(r.observed_at),
    createdAt: iso(r.created_at) ?? '',
    createdByName: r.created_by_name,
    acceptedAt: iso(r.accepted_at),
  }));
}

export async function recordObservation(
  tx: Transaction,
  input: {
    workspaceId: string;
    testId: string;
    folder: string;
    testProvider: string;
    observedOn: string;
    spf: string;
    dkim: string;
    dmarc: string;
    note: string | null;
    userId: string;
  },
): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.placement_tests
       set observed_folder = ${input.folder}, test_provider = ${input.testProvider}, observed_on = ${input.observedOn}::date,
           spf = ${input.spf}, dkim = ${input.dkim}, dmarc = ${input.dmarc}, note = ${input.note},
           observed_by = ${input.userId}, observed_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.testId}`);
  return (res.rowCount ?? 0) > 0;
}

/** The latest observed authentication results per sending domain (S04's "not observed" panel). */
export async function observedAuthentication(
  tx: Transaction,
  workspaceId: string,
): Promise<
  {
    domain: string;
    spf: string;
    dkim: string;
    dmarc: string;
    folder: string;
    observedOn: string;
    testProvider: string;
  }[]
> {
  const rows = await tx.execute<{
    sender_domain: string;
    spf: string;
    dkim: string;
    dmarc: string;
    observed_folder: string;
    observed_on: string;
    test_provider: string;
  }>(sql`
    select distinct on (sender_domain) sender_domain, coalesce(spf, 'not_checked') as spf,
           coalesce(dkim, 'not_checked') as dkim, coalesce(dmarc, 'not_checked') as dmarc, observed_folder,
           to_char(observed_on, 'YYYY-MM-DD') as observed_on, coalesce(test_provider, 'other') as test_provider
      from coldoutbox.placement_tests
     where workspace_id = ${workspaceId} and observed_at is not null
     order by sender_domain, observed_at desc`);
  return rows.rows.map((r) => ({
    domain: r.sender_domain,
    spf: r.spf,
    dkim: r.dkim,
    dmarc: r.dmarc,
    folder: r.observed_folder,
    observedOn: r.observed_on,
    testProvider: r.test_provider,
  }));
}

// ---------------------------------------------------------------------------
// One-click opt-out tokens
// ---------------------------------------------------------------------------

export async function insertOptOutToken(
  tx: Transaction,
  input: { workspaceId: string; tokenHash: string; emailHash: string; intentId: string },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.opt_out_tokens (token_hash, workspace_id, email_hash, intent_id)
    values (${input.tokenHash}, ${input.workspaceId}, ${input.emailHash}, ${input.intentId})
    on conflict (token_hash) do nothing`);
}

/** Look a token up by its hash (opt-out context only). */
export async function findOptOutToken(
  tx: Transaction,
  tokenHash: string,
): Promise<{ workspaceId: string; emailHash: string; usedAt: string | null } | null> {
  const rows = await tx.execute<{ workspace_id: string; email_hash: string; used_at: string | null }>(sql`
    select workspace_id, email_hash, used_at::text as used_at from coldoutbox.opt_out_tokens where token_hash = ${tokenHash}`);
  const r = rows.rows[0];
  return r ? { workspaceId: r.workspace_id, emailHash: r.email_hash, usedAt: r.used_at } : null;
}

export async function useOptOutToken(tx: Transaction, tokenHash: string): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.opt_out_tokens set used_at = now() where token_hash = ${tokenHash} and used_at is null`);
  return (res.rowCount ?? 0) > 0;
}

/** Add a recipient's own stop request to the do-not-contact list (no person involved). Replaces a weaker entry. */
export async function addRecipientOptOut(tx: Transaction, workspaceId: string, emailHash: string): Promise<boolean> {
  const added = await recordPermanentRefusals(tx, {
    workspaceId,
    emailHashes: [emailHash],
    reason: 'recipient_request',
    note: 'Stop requested through the one-click opt-out.',
  });
  return added > 0;
}

/** Leads of the workspace among the given addresses' comparison keys (a test address may never be a lead). */
export async function leadAddressExists(tx: Transaction, workspaceId: string, emailKey: string): Promise<boolean> {
  const rows = await tx.execute<{ found: boolean }>(sql`
    select exists (select 1 from coldoutbox.leads where workspace_id = ${workspaceId} and email_key = ${emailKey}) as found`);
  return rows.rows[0]?.found ?? false;
}

/** Mailbox facts the dispatcher checks, read fresh (status, scopes, holds). */
export async function mailboxForSending(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
): Promise<{
  id: string;
  email: string;
  domain: string;
  provider: 'google' | 'microsoft';
  status: string;
  simulated: boolean;
  canSend: boolean;
  held: boolean;
  domainHeld: boolean;
  displayName: string | null;
} | null> {
  const rows = await tx.execute<{
    id: string;
    email: string;
    domain: string;
    provider: 'google' | 'microsoft';
    status: string;
    simulated: boolean;
    can_send: boolean;
    held: boolean;
    domain_held: boolean;
    display_name: string | null;
  }>(sql`
    select m.id, m.email, m.domain, m.provider, m.status, m.simulated, m.display_name,
           exists (select 1 from unnest(m.granted_scopes) g where g ilike '%gmail.send' or g ilike '%mail.send') as can_send,
           exists (select 1 from coldoutbox.protection_holds h
             where h.workspace_id = m.workspace_id and h.scope = 'mailbox' and h.target_key = m.email and h.released_at is null) as held,
           exists (select 1 from coldoutbox.protection_holds h
             where h.workspace_id = m.workspace_id and h.scope = 'domain' and h.target_key = m.domain and h.released_at is null) as domain_held
      from coldoutbox.mailboxes m where m.workspace_id = ${workspaceId} and m.id = ${mailboxId}
      for share of m`);
  const r = rows.rows[0];
  return r
    ? {
        id: r.id,
        email: r.email,
        domain: r.domain,
        provider: r.provider,
        status: r.status,
        simulated: r.simulated,
        canSend: r.can_send,
        held: r.held,
        domainHeld: r.domain_held,
        displayName: r.display_name,
      }
    : null;
}

/** Every reservation in the workspace in the last 24 hours. */
export async function reservationTotal(tx: Transaction, workspaceId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and reserved_at > now() - interval '24 hours'`);
  return rows.rows[0]?.n ?? 0;
}

/** A lead's comparison address, for replying in a conversation where they have not written yet. */
export async function leadEmailKey(tx: Transaction, workspaceId: string, leadId: string): Promise<string | null> {
  const rows = await tx.execute<{ email_key: string }>(sql`
    select email_key from coldoutbox.leads where workspace_id = ${workspaceId} and id = ${leadId}`);
  return rows.rows[0]?.email_key ?? null;
}

/** Is the address on the workspace's do-not-contact list? */
export async function isSuppressed(tx: Transaction, workspaceId: string, emailHash: string): Promise<boolean> {
  const rows = await tx.execute<{ found: boolean }>(sql`
    select exists (select 1 from coldoutbox.suppressions
      where workspace_id = ${workspaceId} and email_hash = ${emailHash} and withdrawn_at is null) as found`);
  return rows.rows[0]?.found ?? false;
}

/** A mailbox hold for a provider restriction found while sending (never routed around). */
export async function holdMailboxForRestriction(
  tx: Transaction,
  workspaceId: string,
  mailboxEmail: string,
  detail: string,
): Promise<boolean> {
  const res = await tx.execute(sql`
    insert into coldoutbox.protection_holds (workspace_id, scope, target_key, reason, source, detail)
    values (${workspaceId}, 'mailbox', ${mailboxEmail}, 'provider_restriction', 'mail', ${detail.slice(0, 60)})
    on conflict (workspace_id, scope, target_key, reason) where released_at is null do nothing`);
  return (res.rowCount ?? 0) > 0;
}

/** Can this member still send a manual message from this mailbox? (membership, role and per-mailbox access) */
export async function memberMaySend(
  tx: Transaction,
  workspaceId: string,
  userId: string,
  mailboxId: string,
): Promise<{ role: string } | null> {
  const rows = await tx.execute<{ role: string }>(sql`
    select ms.role from coldoutbox.memberships ms
      join coldoutbox.mailbox_access a on a.workspace_id = ms.workspace_id and a.user_id = ms.user_id and a.mailbox_id = ${mailboxId}
     where ms.workspace_id = ${workspaceId} and ms.user_id = ${userId}`);
  return rows.rows[0] ?? null;
}
