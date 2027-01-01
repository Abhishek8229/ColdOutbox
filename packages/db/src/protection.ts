import { sql } from 'drizzle-orm';
import {
  FAILURE_CATEGORY_LABELS,
  FAILURE_TEXT,
  HOLD_SCOPE_LABELS,
  HOLD_TEXT,
  activityReason,
  domainOf,
  type FailureVerdict,
  type HoldReason,
  type HoldScope,
  type HoldSource,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { genuineMailbox } from './context.ts';
import { emailHash, textArray } from './leads.ts';
import { dismissHash } from './mail-sync.ts';
import { recordPermanentRefusals } from './refusals.ts';
import { stopPendingOutreach } from './sending.ts';
import { recordActivity } from './team.ts';

/**
 * S04 protection storage: recipient history from mail, holds and the
 * workspace's do-not-contact list. Callers run inside withDbContext() with the
 * workspace set; every query also names the workspace.
 */

// ---------------------------------------------------------------------------
// Holds
// ---------------------------------------------------------------------------

export interface NewHold {
  workspaceId: string;
  scope: HoldScope;
  targetKey: string;
  reason: HoldReason;
  source: HoldSource;
  detail?: string | null;
  note?: string | null;
  untilOn?: string | null;
  eventId?: string | null;
  createdBy?: string | null;
}

/**
 * Put a target on hold. With an active hold for the same target and reason
 * already in place, nothing new is created; an out-of-office hold takes the
 * newer return date and every hold remembers the latest report. "Newer" is the
 * time of the mail event, not the order it was processed in (a rebuilt history
 * arrives newest first).
 */
export async function placeHold(tx: Transaction, h: NewHold): Promise<{ id: string; created: boolean }> {
  // The new report is older than the one the hold came from.
  const older = sql`exists (select 1 from coldoutbox.recipient_events cur, coldoutbox.recipient_events new
    where cur.id = coldoutbox.protection_holds.event_id and new.id = excluded.event_id
      and new.occurred_at < cur.occurred_at)`;
  const rows = await tx.execute<{ id: string; created: boolean }>(sql`
    insert into coldoutbox.protection_holds
      (workspace_id, scope, target_key, reason, source, detail, note, until_on, event_id, created_by)
    values (${h.workspaceId}, ${h.scope}, ${h.targetKey}, ${h.reason}, ${h.source}, ${h.detail ?? null},
            ${h.note ?? null}, ${h.untilOn ?? null}, ${h.eventId ?? null}, ${h.createdBy ?? null})
    on conflict (workspace_id, scope, target_key, reason) where released_at is null do update set
      until_on = case when excluded.reason = 'out_of_office' and not ${older} then excluded.until_on
                      else coldoutbox.protection_holds.until_on end,
      event_id = case when ${older} then coldoutbox.protection_holds.event_id
                      else coalesce(excluded.event_id, coldoutbox.protection_holds.event_id) end,
      detail = case when ${older} then coalesce(coldoutbox.protection_holds.detail, excluded.detail)
                    else coalesce(excluded.detail, coldoutbox.protection_holds.detail) end
    returning id, (xmax = 0) as created`);
  const row = rows.rows[0];
  if (!row) throw new Error('hold was not written');
  return row;
}

export interface HoldRow {
  id: string;
  scope: HoldScope;
  targetKey: string;
  reason: HoldReason;
  source: HoldSource;
  detail: string | null;
  note: string | null;
  untilOn: string | null;
  createdAt: string;
  createdByName: string | null;
  releasedAt: string | null;
  releasedByName: string | null;
  releaseNote: string | null;
  lead: { id: string; email: string; name: string | null; archived: boolean } | null;
}

type HoldDbRow = {
  id: string;
  scope: HoldScope;
  target_key: string;
  reason: HoldReason;
  source: HoldSource;
  detail: string | null;
  note: string | null;
  until_on: string | null;
  created_at: string;
  created_by_name: string | null;
  released_at: string | null;
  released_by_name: string | null;
  release_note: string | null;
  lead_id: string | null;
  lead_email: string | null;
  lead_name: string | null;
  lead_archived: boolean | null;
};

const toHold = (r: HoldDbRow): HoldRow => ({
  id: r.id,
  scope: r.scope,
  targetKey: r.target_key,
  reason: r.reason,
  source: r.source,
  detail: r.detail,
  note: r.note,
  untilOn: r.until_on,
  createdAt: r.created_at,
  createdByName: r.created_by_name,
  releasedAt: r.released_at,
  releasedByName: r.released_by_name,
  releaseNote: r.release_note,
  lead: r.lead_id
    ? { id: r.lead_id, email: r.lead_email ?? '', name: r.lead_name, archived: r.lead_archived ?? false }
    : null,
});

export interface HoldFilter {
  scopes?: HoldScope[];
  targets?: { scope: HoldScope; keys: string[] }[];
  active?: boolean;
  ids?: string[];
  limit?: number;
}

/** Holds with who placed and released them, and for recipient holds the lead they apply to. */
export async function listHolds(tx: Transaction, workspaceId: string, filter: HoldFilter = {}): Promise<HoldRow[]> {
  const parts = [sql`h.workspace_id = ${workspaceId}`];
  if (filter.scopes?.length) parts.push(sql`h.scope = any(${textArray(filter.scopes)})`);
  if (filter.active === true) parts.push(sql`h.released_at is null`);
  if (filter.active === false) parts.push(sql`h.released_at is not null`);
  if (filter.ids?.length) parts.push(sql`h.id = any(${sql.param(filter.ids)}::uuid[])`);
  if (filter.targets) {
    const any = filter.targets
      .filter((t) => t.keys.length > 0)
      .map((t) => sql`(h.scope = ${t.scope} and h.target_key = any(${textArray(t.keys)}))`);
    parts.push(any.length > 0 ? sql`(${sql.join(any, sql` or `)})` : sql`false`);
  }
  const rows = await tx.execute<HoldDbRow>(sql`
    select h.id, h.scope, h.target_key, h.reason, h.source, h.detail, h.note, to_char(h.until_on, 'YYYY-MM-DD') as until_on,
           h.created_at::text as created_at, cu.display_name as created_by_name, h.released_at::text as released_at,
           ru.display_name as released_by_name, h.release_note,
           l.id as lead_id, l.email as lead_email,
           coalesce(l.full_name, nullif(concat_ws(' ', l.first_name, l.last_name), '')) as lead_name,
           l.archived_at is not null as lead_archived
      from coldoutbox.protection_holds h
      left join coldoutbox.users cu on cu.id = h.created_by
      left join coldoutbox.users ru on ru.id = h.released_by
      left join lateral (
        select x.id, x.email, x.full_name, x.first_name, x.last_name, x.archived_at from coldoutbox.leads x
         where h.scope = 'lead' and x.workspace_id = h.workspace_id and x.email_hash = h.target_key limit 1) l on true
     where ${sql.join(parts, sql` and `)}
     order by h.released_at is not null, h.created_at desc
     limit ${filter.limit ?? 200}`);
  return rows.rows.map(toHold);
}

export type ReleaseResult = { kind: 'released'; hold: HoldRow } | { kind: 'not_found' } | { kind: 'already_released' };

/** Release one hold, with the person's reason. The hold and its release stay in the history. */
export async function releaseHold(
  tx: Transaction,
  input: { workspaceId: string; holdId: string; userId: string; note: string },
): Promise<ReleaseResult> {
  const found = await tx.execute<{ released_at: string | null }>(sql`
    select released_at::text from coldoutbox.protection_holds
     where workspace_id = ${input.workspaceId} and id = ${input.holdId} for update`);
  const row = found.rows[0];
  if (!row) return { kind: 'not_found' };
  if (row.released_at) return { kind: 'already_released' };
  await tx.execute(sql`
    update coldoutbox.protection_holds
       set released_at = now(), released_by = ${input.userId}, release_note = ${input.note}
     where workspace_id = ${input.workspaceId} and id = ${input.holdId}`);
  await endAbsenceWaits(tx, input.workspaceId, input.holdId);
  const [hold] = await listHolds(tx, input.workspaceId, { ids: [input.holdId], limit: 1 });
  if (!hold) return { kind: 'not_found' };
  return { kind: 'released', hold };
}

/**
 * Messages waiting for a return date are looked at now once a person releases that absence. Dispatch still applies
 * every check, so another active hold keeps them back.
 */
async function endAbsenceWaits(tx: Transaction, workspaceId: string, holdId: string): Promise<void> {
  await tx.execute(sql`
    with freed as (
      update coldoutbox.send_intents i set due_at = now(), reason = null, updated_at = now()
        from coldoutbox.protection_holds h
       where h.workspace_id = ${workspaceId} and h.id = ${holdId} and h.scope = 'lead' and h.reason = 'out_of_office'
         and i.workspace_id = h.workspace_id and i.email_hash = h.target_key and i.status = 'scheduled'
         and i.reason = 'waiting_for_return'
      returning i.id)
    update coldoutbox.send_schedule s set due_at = now() from freed
     where s.workspace_id = ${workspaceId} and s.intent_id = freed.id`);
}

/**
 * When a person's confirmed absence ends: the first moment after the stated return date. Null unless every active
 * hold on them is an absence with a date, so undated absences and all other holds wait for a person.
 */
export async function confirmedAbsenceEnd(
  tx: Transaction,
  workspaceId: string,
  emailHash: string,
): Promise<Date | null> {
  const rows = await tx.execute<{ ends_at: string | null }>(sql`
    select case when bool_and(reason = 'out_of_office' and until_on is not null)
                then max((until_on + 1)::timestamptz)::text end as ends_at
      from coldoutbox.protection_holds
     where workspace_id = ${workspaceId} and scope = 'lead' and target_key = ${emailHash} and released_at is null
       and (reason <> 'out_of_office' or until_on is null or until_on >= current_date)`);
  const endsAt = rows.rows[0]?.ends_at;
  return endsAt ? new Date(endsAt) : null;
}

export async function getHold(tx: Transaction, workspaceId: string, holdId: string): Promise<HoldRow | null> {
  const [hold] = await listHolds(tx, workspaceId, { ids: [holdId], limit: 1 });
  return hold ?? null;
}

// ---------------------------------------------------------------------------
// Recipient history from mail
// ---------------------------------------------------------------------------

export type RecipientSignal =
  | { kind: 'delivery_failure'; recipient: string | null; verdict: FailureVerdict }
  | { kind: 'out_of_office'; recipient: string; returnOn: string | null }
  | { kind: 'auto_reply'; recipient: string }
  | { kind: 'stop_request'; recipient: string; explicit: boolean };

export interface SignalInput {
  mailboxId: string;
  mailboxEmail: string;
  providerMessageId: string;
  occurredAt: Date;
  signal: RecipientSignal;
  /** When the signal names no recipient: the single lead of the conversation it arrived in. */
  leadId?: string;
}

export interface SignalOutcome {
  recorded: boolean;
  eventId: string | null;
  suppressed: boolean;
  holds: { scope: HoldScope; reason: HoldReason; created: boolean }[];
}

async function leadsWithHash(tx: Transaction, workspaceId: string, hash: string): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.leads where workspace_id = ${workspaceId} and email_hash = ${hash} limit 5`);
  return rows.rows.map((r) => r.id);
}

/**
 * Record one signal from mail and apply its protection, once. The event is
 * unique by message and recipient: a report seen again (a rebuilt baseline, a
 * moved message, a second worker) changes nothing.
 *
 * - permanent address or domain failure: the address joins the do-not-contact list
 * - temporary delay or unclear result: the recipient is held
 * - sender restriction: the sending mailbox or its domain is held
 * - out-of-office reply: the recipient is held until the return date it states
 * - explicit request to stop: the address joins the do-not-contact list for good and queued work stops
 * - possible stop request: the recipient is held for a person to confirm
 */
export async function recordSignal(tx: Transaction, workspaceId: string, input: SignalInput): Promise<SignalOutcome> {
  const s = input.signal;
  const messageHash = dismissHash(input.mailboxId, input.providerMessageId);
  let recipient = s.recipient;
  if (!recipient && input.leadId) {
    const [lead] = (
      await tx.execute<{ email_key: string }>(sql`
        select email_key from coldoutbox.leads where workspace_id = ${workspaceId} and id = ${input.leadId}`)
    ).rows;
    recipient = lead?.email_key ?? null;
  }
  if (!recipient) {
    // A report seen again without the text that named its recipient is the same report.
    const seen = await tx.execute(sql`
      select 1 from coldoutbox.recipient_events where workspace_id = ${workspaceId} and message_hash = ${messageHash} limit 1`);
    if (seen.rows.length > 0) return { recorded: false, eventId: null, suppressed: false, holds: [] };
  }
  const hash = recipient ? emailHash(workspaceId, recipient) : null;
  const verdict = s.kind === 'delivery_failure' ? s.verdict : null;
  const inserted = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.recipient_events
      (workspace_id, mailbox_id, mailbox_email, message_hash, recipient_hash, recipient_domain, kind, category, scope,
       reason_code, status_code, return_on, occurred_at)
    values (${workspaceId}, ${input.mailboxId}, ${input.mailboxEmail}, ${messageHash},
            ${hash}, ${recipient ? domainOf(recipient) : null}, ${s.kind}, ${verdict?.category ?? null},
            ${verdict?.scope ?? null}, ${verdict?.reason ?? null}, ${verdict?.statusCode ?? null},
            ${s.kind === 'out_of_office' ? s.returnOn : null}, ${input.occurredAt})
    on conflict (workspace_id, message_hash, coalesce(recipient_hash, '')) do nothing
    returning id`);
  const eventId = inserted.rows[0]?.id ?? null;
  const outcome: SignalOutcome = { recorded: eventId !== null, eventId, suppressed: false, holds: [] };
  if (!eventId) return outcome;

  const hold = async (scope: HoldScope, targetKey: string, reason: HoldReason, extra: Partial<NewHold> = {}) => {
    const placed = await placeHold(tx, { workspaceId, scope, targetKey, reason, source: 'mail', eventId, ...extra });
    outcome.holds.push({ scope, reason, created: placed.created });
  };

  let effect = 'Recorded only.';
  if (verdict) {
    if (
      verdict.category === 'permanent' &&
      hash &&
      (verdict.scope === 'recipient' || verdict.scope === 'recipient_domain')
    ) {
      const added = await tx.execute(sql`
        insert into coldoutbox.suppressions (workspace_id, email_hash, reason, event_id)
        values (${workspaceId}, ${hash}, 'delivery_failure', ${eventId})
        on conflict (workspace_id, email_hash) where withdrawn_at is null do nothing`);
      outcome.suppressed = (added.rowCount ?? 0) > 0;
      effect = outcome.suppressed
        ? 'The address joined the do-not-contact list.'
        : 'The address was already on the do-not-contact list.';
    } else if (verdict.category === 'temporary' && hash) {
      await hold('lead', hash, 'delivery_delayed', { detail: verdict.statusCode });
      effect = 'Reminders to this person are held.';
    } else if (verdict.category === 'unclear' && hash) {
      await hold('lead', hash, 'delivery_unclear', { detail: verdict.statusCode });
      effect = 'Reminders to this person are held for review.';
    } else if (verdict.category === 'sender_restriction') {
      if (verdict.scope === 'sender') {
        await hold('mailbox', input.mailboxEmail, 'provider_restriction', { detail: verdict.statusCode });
        effect = 'The sending mailbox is on hold.';
      } else {
        await hold(
          'domain',
          domainOf(input.mailboxEmail),
          verdict.reason === 'authentication_failed' ? 'sender_authentication' : 'sender_policy',
          {
            detail: verdict.statusCode,
          },
        );
        effect = 'The sending domain is on hold.';
      }
    }
  } else if (s.kind === 'out_of_office' && hash) {
    await hold('lead', hash, 'out_of_office', { untilOn: s.returnOn });
  } else if (s.kind === 'stop_request' && hash) {
    if (s.explicit) {
      outcome.suppressed = await recordRefusal(tx, { workspaceId, emailHash: hash, eventId });
      await stopPendingOutreach(tx, workspaceId, hash);
    } else await hold('lead', hash, 'opt_out_review');
  }

  const leadIds = hash ? await leadsWithHash(tx, workspaceId, hash) : [];
  const reason =
    s.kind === 'delivery_failure'
      ? activityReason.deliveryFailure(
          FAILURE_CATEGORY_LABELS[s.verdict.category],
          FAILURE_TEXT[s.verdict.reason].label,
          effect,
        )
      : s.kind === 'stop_request'
        ? s.explicit
          ? activityReason.refusalReceived()
          : activityReason.holdCreatedAutomatically(HOLD_SCOPE_LABELS.lead, HOLD_TEXT.opt_out_review.label)
        : activityReason.autoReply(s.kind === 'out_of_office', s.kind === 'out_of_office' ? s.returnOn : null);
  const action =
    s.kind === 'delivery_failure'
      ? 'delivery.failure_recorded'
      : s.kind === 'stop_request'
        ? s.explicit
          ? 'lead.opt_out_confirmed'
          : 'hold.created'
        : 'lead.auto_reply_recorded';
  const correlationId = `mail-${eventId.slice(0, 8)}`;
  if (leadIds.length > 0) {
    for (const leadId of leadIds) {
      await recordActivity(tx, {
        workspaceId,
        actorUserId: null,
        actorName: 'ColdOutbox',
        action,
        reason,
        subjectType: 'lead',
        subjectId: leadId,
        subjectLabel: 'Lead',
        correlationId,
      });
    }
  } else if (verdict && verdict.category === 'sender_restriction') {
    await recordActivity(tx, {
      workspaceId,
      actorUserId: null,
      actorName: 'ColdOutbox',
      action,
      reason,
      subjectType: 'mailbox',
      subjectId: input.mailboxId,
      subjectLabel: domainOf(input.mailboxEmail),
      correlationId,
    });
  }
  return outcome;
}

export interface RecipientEventRow {
  id: string;
  mailboxId: string;
  mailboxEmail: string;
  kind: 'delivery_failure' | 'out_of_office' | 'auto_reply' | 'stop_request';
  category: 'permanent' | 'temporary' | 'sender_restriction' | 'unclear' | null;
  scope: string | null;
  reasonCode: string | null;
  statusCode: string | null;
  returnOn: string | null;
  occurredAt: string;
  recipientDomain: string | null;
  lead: { id: string; email: string; name: string | null } | null;
}

export interface EventFilter {
  kinds?: string[];
  recipientHashes?: string[];
  mailboxEmails?: string[];
  limit?: number;
}

export async function listRecipientEvents(
  tx: Transaction,
  workspaceId: string,
  filter: EventFilter = {},
): Promise<RecipientEventRow[]> {
  const parts = [sql`e.workspace_id = ${workspaceId}`, genuineMailbox(sql`e.mailbox_id`)];
  if (filter.kinds?.length) parts.push(sql`e.kind = any(${textArray(filter.kinds)})`);
  if (filter.recipientHashes) parts.push(sql`e.recipient_hash = any(${textArray(filter.recipientHashes)})`);
  if (filter.mailboxEmails) parts.push(sql`e.mailbox_email = any(${textArray(filter.mailboxEmails)})`);
  const rows = await tx.execute<{
    id: string;
    mailbox_id: string;
    mailbox_email: string;
    kind: RecipientEventRow['kind'];
    category: RecipientEventRow['category'];
    scope: string | null;
    reason_code: string | null;
    status_code: string | null;
    return_on: string | null;
    occurred_at: string;
    recipient_domain: string | null;
    lead_id: string | null;
    lead_email: string | null;
    lead_name: string | null;
  }>(sql`
    select e.id, e.mailbox_id, e.mailbox_email, e.kind, e.category, e.scope, e.reason_code, e.status_code,
           to_char(e.return_on, 'YYYY-MM-DD') as return_on, e.occurred_at::text as occurred_at, e.recipient_domain,
           l.id as lead_id, l.email as lead_email,
           coalesce(l.full_name, nullif(concat_ws(' ', l.first_name, l.last_name), '')) as lead_name
      from coldoutbox.recipient_events e
      left join lateral (
        select x.id, x.email, x.full_name, x.first_name, x.last_name from coldoutbox.leads x
         where x.workspace_id = e.workspace_id and x.email_hash = e.recipient_hash limit 1) l on true
     where ${sql.join(parts, sql` and `)}
     order by e.occurred_at desc, e.id
     limit ${filter.limit ?? 100}`);
  return rows.rows.map((r) => ({
    id: r.id,
    mailboxId: r.mailbox_id,
    mailboxEmail: r.mailbox_email,
    kind: r.kind,
    category: r.category,
    scope: r.scope,
    reasonCode: r.reason_code,
    statusCode: r.status_code,
    returnOn: r.return_on,
    occurredAt: r.occurred_at,
    recipientDomain: r.recipient_domain,
    lead: r.lead_id ? { id: r.lead_id, email: r.lead_email ?? '', name: r.lead_name } : null,
  }));
}

export interface FailureCounts {
  permanent: number;
  temporary: number;
  senderRestriction: number;
  unclear: number;
}

/** Delivery reports per sending mailbox address over the last `days` days. */
export async function failureCountsByMailbox(
  tx: Transaction,
  workspaceId: string,
  days: number,
): Promise<Map<string, FailureCounts>> {
  const rows = await tx.execute<{ mailbox_email: string; category: string; n: number }>(sql`
    select mailbox_email, category, count(*)::int as n from coldoutbox.recipient_events
     where workspace_id = ${workspaceId} and kind = 'delivery_failure'
       and occurred_at > now() - make_interval(days => ${days}) and ${genuineMailbox(sql`recipient_events.mailbox_id`)}
     group by 1, 2`);
  const out = new Map<string, FailureCounts>();
  for (const r of rows.rows) {
    const c = out.get(r.mailbox_email) ?? { permanent: 0, temporary: 0, senderRestriction: 0, unclear: 0 };
    if (r.category === 'permanent') c.permanent += r.n;
    else if (r.category === 'temporary') c.temporary += r.n;
    else if (r.category === 'sender_restriction') c.senderRestriction += r.n;
    else c.unclear += r.n;
    out.set(r.mailbox_email, c);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The do-not-contact list
// ---------------------------------------------------------------------------

export interface SuppressionListRow {
  id: string;
  reason: string;
  note: string | null;
  createdAt: string;
  createdByName: string | null;
  importFileName: string | null;
  withdrawnAt: string | null;
  withdrawnByName: string | null;
  withdrawnNote: string | null;
  lead: { id: string; email: string; name: string | null; archived: boolean } | null;
}

export async function listSuppressions(
  tx: Transaction,
  workspaceId: string,
  options: { active: boolean; reasons?: string[]; search?: string; limit: number; offset: number },
): Promise<{ rows: SuppressionListRow[]; total: number }> {
  const parts = [
    sql`s.workspace_id = ${workspaceId}`,
    options.active ? sql`s.withdrawn_at is null` : sql`s.withdrawn_at is not null`,
  ];
  if (options.reasons?.length) parts.push(sql`s.reason = any(${textArray(options.reasons)})`);
  const search = (options.search ?? '').trim().toLowerCase();
  if (search) {
    parts.push(sql`exists (select 1 from coldoutbox.leads x where x.workspace_id = s.workspace_id and x.email_hash = s.email_hash
      and x.search_text like ${`%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`})`);
  }
  const where = sql.join(parts, sql` and `);
  const [count] = (
    await tx.execute<{ n: number }>(sql`select count(*)::int as n from coldoutbox.suppressions s where ${where}`)
  ).rows;
  const rows = await tx.execute<{
    id: string;
    reason: string;
    note: string | null;
    created_at: string;
    created_by_name: string | null;
    import_file_name: string | null;
    withdrawn_at: string | null;
    withdrawn_by_name: string | null;
    withdrawn_note: string | null;
    lead_id: string | null;
    lead_email: string | null;
    lead_name: string | null;
    lead_archived: boolean | null;
  }>(sql`
    select s.id, s.reason, s.note, s.created_at::text as created_at, cu.display_name as created_by_name,
           i.file_name as import_file_name, s.withdrawn_at::text as withdrawn_at, wu.display_name as withdrawn_by_name,
           s.withdrawn_note, l.id as lead_id, l.email as lead_email,
           coalesce(l.full_name, nullif(concat_ws(' ', l.first_name, l.last_name), '')) as lead_name,
           l.archived_at is not null as lead_archived
      from coldoutbox.suppressions s
      left join coldoutbox.users cu on cu.id = s.created_by
      left join coldoutbox.users wu on wu.id = s.withdrawn_by
      left join coldoutbox.imports i on i.workspace_id = s.workspace_id and i.id = s.import_id
      left join lateral (
        select x.id, x.email, x.full_name, x.first_name, x.last_name, x.archived_at from coldoutbox.leads x
         where x.workspace_id = s.workspace_id and x.email_hash = s.email_hash limit 1) l on true
     where ${where}
     order by coalesce(s.withdrawn_at, s.created_at) desc, s.id
     limit ${options.limit} offset ${options.offset}`);
  return {
    total: count?.n ?? 0,
    rows: rows.rows.map((r) => ({
      id: r.id,
      reason: r.reason,
      note: r.note,
      createdAt: r.created_at,
      createdByName: r.created_by_name,
      importFileName: r.import_file_name,
      withdrawnAt: r.withdrawn_at,
      withdrawnByName: r.withdrawn_by_name,
      withdrawnNote: r.withdrawn_note,
      lead: r.lead_id
        ? { id: r.lead_id, email: r.lead_email ?? '', name: r.lead_name, archived: r.lead_archived ?? false }
        : null,
    })),
  };
}

export async function suppressionCounts(tx: Transaction, workspaceId: string): Promise<Record<string, number>> {
  const rows = await tx.execute<{ reason: string; n: number }>(sql`
    select reason, count(*)::int as n from coldoutbox.suppressions
     where workspace_id = ${workspaceId} and withdrawn_at is null group by 1`);
  return Object.fromEntries(rows.rows.map((r) => [r.reason, r.n]));
}

/** The active do-not-contact entry for an address hash, if any. */
export async function activeSuppression(
  tx: Transaction,
  workspaceId: string,
  hash: string,
): Promise<{ id: string; reason: string; createdAt: string } | null> {
  const rows = await tx.execute<{ id: string; reason: string; created_at: string }>(sql`
    select id, reason, created_at::text as created_at from coldoutbox.suppressions
     where workspace_id = ${workspaceId} and email_hash = ${hash} and withdrawn_at is null`);
  const r = rows.rows[0];
  return r ? { id: r.id, reason: r.reason, createdAt: r.created_at } : null;
}

/**
 * Add an address to the do-not-contact list by its hash, whether or not it is
 * a lead yet, so a later import or a hand-added lead is blocked from the start.
 */
export async function addSuppression(
  tx: Transaction,
  input: {
    workspaceId: string;
    emailHash: string;
    reason: 'manual' | 'recipient_request';
    note: string | null;
    createdBy: string;
  },
): Promise<boolean> {
  const res = await tx.execute(sql`
    insert into coldoutbox.suppressions (workspace_id, email_hash, reason, note, created_by)
    values (${input.workspaceId}, ${input.emailHash}, ${input.reason}, ${input.note}, ${input.createdBy})
    on conflict (workspace_id, email_hash) where withdrawn_at is null do nothing`);
  await stopPendingOutreach(tx, input.workspaceId, input.emailHash);
  return (res.rowCount ?? 0) > 0;
}

/**
 * The recipient's own unmistakable request, read from their reply (1.14). It is recorded without waiting for a
 * person, as the same permanent entry a one-click opt-out creates. A weaker active entry (by hand, from a
 * bounce) is withdrawn in its favour in the same transaction, so withdrawing that entry later cannot lift the
 * refusal. An imported refusal or an earlier request already stands and is kept.
 */
export async function recordRefusal(
  tx: Transaction,
  input: { workspaceId: string; emailHash: string; eventId: string },
): Promise<boolean> {
  const added = await recordPermanentRefusals(tx, {
    workspaceId: input.workspaceId,
    emailHashes: [input.emailHash],
    reason: 'recipient_request',
    note: 'Asked to stop in a reply.',
    eventId: input.eventId,
  });
  return added > 0;
}

/**
 * The recipient asked to stop (1.14). Their own request is the strongest
 * entry and can never be withdrawn: a weaker active entry (by hand, from a
 * bounce) is withdrawn in its favour in the same transaction, and any
 * pending opt-out review is released.
 */
export async function confirmOptOut(
  tx: Transaction,
  input: { workspaceId: string; emailHash: string; userId: string; note: string | null },
): Promise<{ added: boolean; released: number }> {
  const active = await tx.execute<{ id: string; reason: string }>(sql`
    select id, reason from coldoutbox.suppressions
     where workspace_id = ${input.workspaceId} and email_hash = ${input.emailHash} and withdrawn_at is null for update`);
  const current = active.rows[0];
  let added = false;
  if (!current || current.reason === 'manual' || current.reason === 'delivery_failure') {
    if (current) {
      await tx.execute(sql`
        update coldoutbox.suppressions
           set withdrawn_at = now(), withdrawn_by = ${input.userId},
               withdrawn_note = 'Replaced by the recipient’s own request to stop contact.'
         where id = ${current.id}`);
    }
    added = await addSuppression(tx, {
      workspaceId: input.workspaceId,
      emailHash: input.emailHash,
      reason: 'recipient_request',
      note: input.note,
      createdBy: input.userId,
    });
  }
  const released = await tx.execute(sql`
    update coldoutbox.protection_holds
       set released_at = now(), released_by = ${input.userId}, release_note = 'Opt-out confirmed; the address is blocked.'
     where workspace_id = ${input.workspaceId} and scope = 'lead' and target_key = ${input.emailHash}
       and reason = 'opt_out_review' and released_at is null`);
  // Also when the address was already listed: anything still queued for it stops now.
  await stopPendingOutreach(tx, input.workspaceId, input.emailHash);
  return { added, released: released.rowCount ?? 0 };
}

/** Active holds that apply to a recipient: their own and their company's. */
export async function activeHoldTargets(
  tx: Transaction,
  workspaceId: string,
  emailHashes: string[],
): Promise<Set<string>> {
  if (emailHashes.length === 0) return new Set();
  const rows = await tx.execute<{ target_key: string }>(sql`
    select target_key from coldoutbox.protection_holds
     where workspace_id = ${workspaceId} and scope = 'lead' and released_at is null
       and target_key = any(${textArray(emailHashes)})
       and (reason <> 'out_of_office' or until_on is null or until_on >= current_date)`);
  return new Set(rows.rows.map((r) => r.target_key));
}

/** The lead with this address hash, if the workspace has one. */
export async function leadByHash(
  tx: Transaction,
  workspaceId: string,
  hash: string,
): Promise<{ id: string; email: string; name: string | null; archived: boolean } | null> {
  const rows = await tx.execute<{ id: string; email: string; name: string | null; archived: boolean }>(sql`
    select id, email, coalesce(full_name, nullif(concat_ws(' ', first_name, last_name), '')) as name,
           archived_at is not null as archived
      from coldoutbox.leads where workspace_id = ${workspaceId} and email_hash = ${hash} limit 1`);
  return rows.rows[0] ?? null;
}
