import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './client.ts';
import { genuine } from './context.ts';
import type { FollowUpTimes } from './follow-up-times.ts';

/**
 * Sending Activity: read-only reporting over send intents. Calendar-day figures use the workspace's
 * reporting time zone; rolling-limit figures live in sending-limits.ts and use reservations. Every
 * query is grouped in the database, bounded to the requested range and filtered by workspace.
 *
 * Counting rules (each message is in exactly one bucket at a time, by its current status):
 * - sent: the provider accepted it ('accepted', or 'sent' once seen in the Sent folder), at the
 *   acceptance time (or the Sent-folder time when the acceptance was never recorded).
 * - uncertain: 'unknown'; failed: 'failed' (a definite refusal), both at their submission time.
 * - in flight: 'submitting'. Scheduled: 'scheduled' at its planned time. On hold: 'held'.
 * - conditional follow-ups: 'waiting' (no time yet: they depend on the previous step).
 * Drafts, previews, forecasts and cancelled messages are never counted as activity.
 */

export const MESSAGE_TYPES = ['initial', 'follow_up_1', 'follow_up_2', 'reply', 'placement_test', 'manual'] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];
export const RECORD_STATUSES = ['sent', 'scheduled', 'in_flight', 'failed', 'uncertain', 'held', 'cancelled'] as const;
export type RecordStatus = (typeof RECORD_STATUSES)[number];

export interface ActivityFilter {
  campaignId?: string;
  domain?: string;
  mailbox?: string;
  type?: MessageType;
}

const SENT_AT = sql`coalesce(i.accepted_at, i.sent_at)`;
const SUBMITTED_AT = sql`coalesce(i.submitted_at, i.updated_at)`;
const TYPE = sql`(case when i.kind = 'campaign' then i.step else i.kind end)`;
/** Work that will go out by itself: replies and tests, or a running campaign's messages. */
const ACTIVE = sql`(i.campaign_id is null or c.run_state = 'running')`;
const iso = (at: number) => new Date(at).toISOString();

function filters(workspaceId: string, f: ActivityFilter): SQL {
  const parts = [sql`i.workspace_id = ${workspaceId}`, genuine(sql`i.simulated`)];
  if (f.campaignId) parts.push(sql`i.campaign_id = ${f.campaignId}::uuid`);
  if (f.domain) parts.push(sql`lower(i.sender_domain) = lower(${f.domain})`);
  if (f.mailbox) parts.push(sql`lower(i.sender_email) = lower(${f.mailbox})`);
  if (f.type) parts.push(sql`${TYPE} = ${f.type}`);
  return sql.join(parts, sql` and `);
}

const between = (expr: SQL, from: number, to: number) =>
  sql`${expr} >= ${iso(from)}::timestamptz and ${expr} < ${iso(to)}::timestamptz`;

/**
 * The planned time every report uses: the stored one, or the corrected one of a follow-up stored too early.
 * Without corrections (the usual case) it is the plain column, so the time indexes still apply.
 */
function plannedTime(times: FollowUpTimes | undefined): { join: SQL; at: SQL; corrected: SQL } {
  if (!times || times.size === 0) return { join: sql``, at: sql`i.due_at`, corrected: sql`false` };
  const rows = JSON.stringify([...times].map(([id, at]) => ({ id, at })));
  return {
    join: sql`left join jsonb_to_recordset(${rows}::jsonb) as fx(id uuid, at timestamptz) on fx.id = i.id`,
    at: sql`(case when fx.id is null then i.due_at else fx.at end)`,
    corrected: sql`fx.id is not null`,
  };
}

/** Confirmed sends in [from, to): the header counter. One range scan of the sent-time index. */
export async function sentCount(tx: Transaction, workspaceId: string, from: number, to: number): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.send_intents i
     where i.workspace_id = ${workspaceId} and i.status in ('accepted', 'sent') and ${between(SENT_AT, from, to)}
       and ${genuine(sql`i.simulated`)}`);
  return rows.rows[0]?.n ?? 0;
}

export interface ActivityTotals {
  sent: number;
  failed: number;
  uncertain: number;
  byType: Record<MessageType, number>;
}

export interface ActivityGroupRow {
  domain: string;
  mailbox: string;
  mailboxId: string | null;
  sent: number;
  failed: number;
  uncertain: number;
  /** Scheduled for the rest of the range, of running campaigns, replies and tests. */
  scheduled: number;
  nextPlannedAt: string | null;
  /** `nextPlannedAt` is the earliest a follow-up may go, not a time on record. */
  nextPlannedEstimated: boolean;
}

/**
 * What happened in [from, to), per sending mailbox (with its domain): sent, failed and uncertain by
 * their own times, and what is still scheduled from `scheduledFrom` to `to`. One grouped query.
 */
export async function activityByMailbox(
  tx: Transaction,
  workspaceId: string,
  input: { from: number; to: number; scheduledFrom: number; filter: ActivityFilter; times?: FollowUpTimes },
): Promise<{ totals: ActivityTotals; rows: ActivityGroupRow[] }> {
  const where = filters(workspaceId, input.filter);
  const due = plannedTime(input.times);
  const sentIn = sql`i.status in ('accepted', 'sent') and ${between(SENT_AT, input.from, input.to)}`;
  const rows = await tx.execute<{
    domain: string;
    mailbox: string;
    mailbox_id: string | null;
    type: MessageType;
    sent: number;
    failed: number;
    uncertain: number;
    scheduled: number;
    next_at: string | null;
    next_stored_at: string | null;
  }>(sql`
    select lower(i.sender_domain) as domain, lower(i.sender_email) as mailbox,
           (array_agg(i.mailbox_id::text order by i.created_at desc))[1] as mailbox_id, ${TYPE} as type,
           count(*) filter (where ${sentIn})::int as sent,
           count(*) filter (where i.status = 'failed' and ${between(SUBMITTED_AT, input.from, input.to)})::int as failed,
           count(*) filter (where i.status = 'unknown' and ${between(SUBMITTED_AT, input.from, input.to)})::int as uncertain,
           count(*) filter (where i.status = 'scheduled' and ${ACTIVE}
                              and ${between(due.at, input.scheduledFrom, input.to)})::int as scheduled,
           min(${due.at}) filter (where i.status = 'scheduled' and ${ACTIVE} and ${due.at} >= now())::text as next_at,
           min(${due.at}) filter (where i.status = 'scheduled' and ${ACTIVE} and ${due.at} >= now()
                                    and not (${due.corrected}))::text as next_stored_at
      from coldoutbox.send_intents i
      left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
      ${due.join}
     where ${where}
       and ((i.status in ('accepted', 'sent') and ${between(SENT_AT, input.from, input.to)})
         or (i.status in ('failed', 'unknown') and ${between(SUBMITTED_AT, input.from, input.to)})
         or (i.status = 'scheduled' and ${due.at} >= ${iso(input.scheduledFrom)}::timestamptz))
     group by 1, 2, 4`);
  const totals: ActivityTotals = {
    sent: 0,
    failed: 0,
    uncertain: 0,
    byType: { initial: 0, follow_up_1: 0, follow_up_2: 0, reply: 0, placement_test: 0, manual: 0 },
  };
  const byBox = new Map<string, ActivityGroupRow>();
  // The earliest time on record per mailbox: the next time is an estimate only when it is earlier than this.
  const stored = new Map<string, string>();
  for (const r of rows.rows) {
    totals.sent += r.sent;
    totals.failed += r.failed;
    totals.uncertain += r.uncertain;
    if (r.type in totals.byType) totals.byType[r.type] += r.sent;
    const row = byBox.get(r.mailbox) ?? {
      domain: r.domain,
      mailbox: r.mailbox,
      mailboxId: r.mailbox_id,
      sent: 0,
      failed: 0,
      uncertain: 0,
      scheduled: 0,
      nextPlannedAt: null,
      nextPlannedEstimated: false,
    };
    row.sent += r.sent;
    row.failed += r.failed;
    row.uncertain += r.uncertain;
    row.scheduled += r.scheduled;
    const next = r.next_at ? new Date(r.next_at).toISOString() : null;
    if (next && (!row.nextPlannedAt || next < row.nextPlannedAt)) row.nextPlannedAt = next;
    const onRecord = r.next_stored_at ? new Date(r.next_stored_at).toISOString() : null;
    const earliestOnRecord = stored.get(r.mailbox);
    if (onRecord && (!earliestOnRecord || onRecord < earliestOnRecord)) stored.set(r.mailbox, onRecord);
    row.nextPlannedEstimated = row.nextPlannedAt !== null && row.nextPlannedAt !== stored.get(r.mailbox);
    byBox.set(r.mailbox, row);
  }
  return { totals, rows: [...byBox.values()] };
}

/** Current state counts that have no reporting day: on hold, in flight, conditional follow-ups. */
export async function currentStateCounts(
  tx: Transaction,
  workspaceId: string,
  filter: ActivityFilter,
): Promise<{ held: number; inFlight: number; waiting: number; paused: number }> {
  const rows = await tx.execute<{ held: number; in_flight: number; waiting: number; paused: number }>(sql`
    select count(*) filter (where i.status = 'held')::int as held,
           count(*) filter (where i.status = 'submitting')::int as in_flight,
           count(*) filter (where i.status = 'waiting' and ${ACTIVE})::int as waiting,
           count(*) filter (where i.status in ('scheduled', 'waiting') and not ${ACTIVE})::int as paused
      from coldoutbox.send_intents i
      left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
     where ${filters(workspaceId, filter)} and i.status in ('held', 'submitting', 'waiting', 'scheduled')`);
  const r = rows.rows[0];
  return { held: r?.held ?? 0, inFlight: r?.in_flight ?? 0, waiting: r?.waiting ?? 0, paused: r?.paused ?? 0 };
}

export interface TimelineBucket {
  /** 0–23 for hours, YYYY-MM-DD for days, both in the reporting time zone. */
  bucket: string;
  sent: number;
  planned: number;
  failed: number;
  uncertain: number;
  byType: Record<MessageType, number>;
}

/**
 * Activity in [from, to) by local hour or local date in `timeZone`: sends, failures and uncertain
 * outcomes by their own times, and scheduled work (running campaigns, replies, tests) from
 * `plannedFrom`. The zone conversion happens in the database, so daylight-saving days are exact.
 */
export async function activityTimeline(
  tx: Transaction,
  workspaceId: string,
  input: {
    from: number;
    to: number;
    plannedFrom: number;
    timeZone: string;
    bucket: 'hour' | 'day';
    filter: ActivityFilter;
    times?: FollowUpTimes;
  },
): Promise<TimelineBucket[]> {
  const due = plannedTime(input.times);
  const t = sql`(case when i.status in ('accepted', 'sent') then ${SENT_AT}
                      when i.status in ('failed', 'unknown') then ${SUBMITTED_AT} else ${due.at} end)`;
  const local = sql`(${t} at time zone ${input.timeZone}::text)`;
  const key = input.bucket === 'hour' ? sql`extract(hour from ${local})::int::text` : sql`${local}::date::text`;
  const rows = await tx.execute<{
    bucket: string;
    type: MessageType;
    sent: number;
    planned: number;
    failed: number;
    uncertain: number;
  }>(sql`
    select ${key} as bucket, ${TYPE} as type,
           count(*) filter (where i.status in ('accepted', 'sent'))::int as sent,
           count(*) filter (where i.status = 'scheduled')::int as planned,
           count(*) filter (where i.status = 'failed')::int as failed,
           count(*) filter (where i.status = 'unknown')::int as uncertain
      from coldoutbox.send_intents i
      left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
      ${due.join}
     where ${filters(workspaceId, input.filter)}
       and ((i.status in ('accepted', 'sent') and ${between(SENT_AT, input.from, input.to)})
         or (i.status in ('failed', 'unknown') and ${between(SUBMITTED_AT, input.from, input.to)})
         or (i.status = 'scheduled' and ${ACTIVE} and ${between(due.at, input.plannedFrom, input.to)}))
     group by 1, 2`);
  const out = new Map<string, TimelineBucket>();
  for (const r of rows.rows) {
    const b = out.get(r.bucket) ?? {
      bucket: r.bucket,
      sent: 0,
      planned: 0,
      failed: 0,
      uncertain: 0,
      byType: { initial: 0, follow_up_1: 0, follow_up_2: 0, reply: 0, placement_test: 0, manual: 0 },
    };
    b.sent += r.sent;
    b.planned += r.planned;
    b.failed += r.failed;
    b.uncertain += r.uncertain;
    if (r.type in b.byType) b.byType[r.type] += r.sent + r.planned;
    out.set(r.bucket, b);
  }
  return [...out.values()];
}

export interface ActivityRecord {
  id: string;
  at: string | null;
  mailbox: string;
  domain: string;
  campaignId: string | null;
  campaignName: string | null;
  campaignDeleted: boolean;
  type: MessageType;
  status: string;
  reason: string | null;
  recipient: string;
  simulated: boolean;
  /** `at` is the earliest a follow-up may go, not a time on record. */
  atEstimated: boolean;
}

/**
 * One page of sending records in [from, to), newest first (upcoming ones soonest first). Manual emails and
 * replies are listed only from mailboxes the reader may open: their recipients are private correspondence.
 * Campaign and placement test records follow their own campaign and deliverability permissions.
 */
export async function activityRecords(
  tx: Transaction,
  workspaceId: string,
  input: {
    readableMailboxIds: string[];
    from: number;
    to: number;
    status: RecordStatus | null;
    filter: ActivityFilter;
    order: 'newest' | 'soonest';
    limit: number;
    offset: number;
    times?: FollowUpTimes;
  },
): Promise<{ rows: ActivityRecord[]; total: number }> {
  const due = plannedTime(input.times);
  const byStatus: Record<RecordStatus, SQL> = {
    sent: sql`i.status in ('accepted', 'sent') and ${between(SENT_AT, input.from, input.to)}`,
    failed: sql`i.status = 'failed' and ${between(SUBMITTED_AT, input.from, input.to)}`,
    uncertain: sql`i.status = 'unknown' and ${between(SUBMITTED_AT, input.from, input.to)}`,
    in_flight: sql`i.status = 'submitting'`,
    scheduled: sql`i.status = 'scheduled' and ${between(due.at, input.from, input.to)}`,
    held: sql`i.status = 'held'`,
    cancelled: sql`i.status = 'cancelled' and ${between(sql`i.updated_at`, input.from, input.to)}`,
  };
  const status = input.status
    ? byStatus[input.status]
    : sql`((${byStatus.sent}) or (${byStatus.failed}) or (${byStatus.uncertain}) or (${byStatus.in_flight})
           or (${byStatus.scheduled}))`;
  const readable = sql`(i.kind not in ('manual', 'reply') or i.mailbox_id = any(${sql.param(input.readableMailboxIds)}::uuid[]))`;
  const where = sql`${filters(workspaceId, input.filter)} and ${status} and ${readable}`;
  const at = sql`(case when i.status in ('accepted', 'sent') then ${SENT_AT}
                       when i.status in ('failed', 'unknown', 'submitting') then ${SUBMITTED_AT}
                       when i.status = 'scheduled' then ${due.at} else i.updated_at end)`;
  const rows = await tx.execute<{
    id: string;
    at: string | null;
    mailbox: string;
    domain: string;
    campaign_id: string | null;
    campaign_name: string | null;
    campaign_deleted: boolean;
    type: MessageType;
    status: string;
    reason: string | null;
    recipient: string;
    simulated: boolean;
    at_estimated: boolean;
  }>(sql`
    select i.id, ${at}::text as at, (i.status = 'scheduled' and ${due.corrected}) as at_estimated,
           i.sender_email as mailbox, lower(i.sender_domain) as domain,
           i.campaign_id, c.name as campaign_name, (c.deleted_at is not null) as campaign_deleted,
           ${TYPE} as type, i.status, i.reason, i.recipient_email as recipient, i.simulated
      from coldoutbox.send_intents i
      left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
      ${due.join}
     where ${where}
     order by ${at} ${input.order === 'soonest' ? sql`asc` : sql`desc`} nulls last, i.id
     limit ${input.limit} offset ${input.offset}`);
  const total = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.send_intents i
      left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
      ${due.join}
     where ${where}`);
  return {
    rows: rows.rows.map((r) => ({
      id: r.id,
      at: r.at ? new Date(r.at).toISOString() : null,
      mailbox: r.mailbox,
      domain: r.domain,
      campaignId: r.campaign_id,
      // A deleted campaign keeps its history under a neutral label, never as an active campaign.
      campaignName: r.campaign_deleted ? null : r.campaign_name,
      campaignDeleted: r.campaign_deleted,
      type: r.type,
      status: r.status,
      reason: r.reason,
      recipient: r.recipient,
      simulated: r.simulated,
      atEstimated: r.at_estimated,
    })),
    total: total.rows[0]?.n ?? 0,
  };
}

export interface UpcomingSummary {
  days: { date: string; byType: Record<MessageType, number>; deferred: number; pendingReplan: number }[];
  domains: { domain: string; date: string; n: number }[];
  mailboxes: { mailbox: string; domain: string; date: string; n: number }[];
  campaigns: { id: string | null; name: string | null; deleted: boolean; n: number; waiting: number }[];
  /** Scheduled after the range: never hidden, only outside it. */
  later: number;
  /** Scheduled but without a time (should not happen; reported honestly if it does). */
  undated: number;
}

/**
 * Planned work in [from, to) by local date: confirmed scheduled messages of running campaigns, replies
 * and tests. Conditional follow-ups ('waiting') have no time until the previous step is sent; they
 * are counted per campaign, never placed on a day.
 */
export async function upcomingSummary(
  tx: Transaction,
  workspaceId: string,
  input: { from: number; to: number; timeZone: string; filter: ActivityFilter; times?: FollowUpTimes },
): Promise<UpcomingSummary> {
  const due = plannedTime(input.times);
  const where = sql`${filters(workspaceId, input.filter)} and i.status = 'scheduled' and ${ACTIVE}`;
  const inRange = between(due.at, input.from, input.to);
  const date = sql`((${due.at} at time zone ${input.timeZone}::text)::date)::text`;
  const base = sql`from coldoutbox.send_intents i
      left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
      ${due.join}`;
  const perDay = await tx.execute<{
    date: string;
    type: MessageType;
    n: number;
    deferred: number;
    pending: number;
  }>(sql`
    select ${date} as date, ${TYPE} as type, count(*)::int as n,
           count(*) filter (where i.reason like 'limit\_%')::int as deferred,
           count(*) filter (where i.reason = 'replan_pending')::int as pending
      ${base} where ${where} and ${inRange} group by 1, 2 order by 1`);
  const perBox = await tx.execute<{ mailbox: string; domain: string; date: string; n: number }>(sql`
    select lower(i.sender_email) as mailbox, lower(i.sender_domain) as domain, ${date} as date, count(*)::int as n
      ${base} where ${where} and ${inRange} group by 1, 2, 3 order by 3, 1`);
  const perCampaign = await tx.execute<{
    id: string | null;
    name: string | null;
    deleted: boolean;
    n: number;
    waiting: number;
  }>(sql`
    select i.campaign_id as id, c.name, coalesce(c.deleted_at is not null, false) as deleted,
           count(*) filter (where i.status = 'scheduled' and ${inRange})::int as n,
           count(*) filter (where i.status = 'waiting')::int as waiting
      ${base} where ${filters(workspaceId, input.filter)} and i.status in ('scheduled', 'waiting') and ${ACTIVE}
     group by 1, 2, 3 order by 4 desc limit 200`);
  const rest = await tx.execute<{ later: number; undated: number }>(sql`
    select count(*) filter (where ${due.at} >= ${iso(input.to)}::timestamptz)::int as later,
           count(*) filter (where ${due.at} is null)::int as undated
      ${base} where ${where}`);
  const days = new Map<string, UpcomingSummary['days'][number]>();
  for (const r of perDay.rows) {
    const d = days.get(r.date) ?? {
      date: r.date,
      byType: { initial: 0, follow_up_1: 0, follow_up_2: 0, reply: 0, placement_test: 0, manual: 0 },
      deferred: 0,
      pendingReplan: 0,
    };
    if (r.type in d.byType) d.byType[r.type] += r.n;
    d.deferred += r.deferred;
    d.pendingReplan += r.pending;
    days.set(r.date, d);
  }
  const domains = new Map<string, { domain: string; date: string; n: number }>();
  for (const r of perBox.rows) {
    const k = `${r.domain}|${r.date}`;
    const d = domains.get(k) ?? { domain: r.domain, date: r.date, n: 0 };
    d.n += r.n;
    domains.set(k, d);
  }
  return {
    days: [...days.values()],
    domains: [...domains.values()],
    mailboxes: perBox.rows,
    campaigns: perCampaign.rows.filter((c) => c.n > 0 || c.waiting > 0),
    later: rest.rows[0]?.later ?? 0,
    undated: rest.rows[0]?.undated ?? 0,
  };
}

/**
 * Sending identities of the workspace: current mailboxes, and addresses no longer connected that still
 * use rolling capacity (reserved in the last 24 hours, read through the reservation index). Older
 * history-only addresses appear in reports from their own activity rows instead.
 */
export async function sendingIdentities(
  tx: Transaction,
  workspaceId: string,
): Promise<
  {
    mailboxId: string | null;
    email: string;
    domain: string;
    status: string | null;
    simulated: boolean;
    displayName: string | null;
  }[]
> {
  const rows = await tx.execute<{
    id: string | null;
    email: string;
    domain: string;
    status: string | null;
    simulated: boolean;
    display_name: string | null;
  }>(sql`
    select m.id, lower(m.email) as email, lower(m.domain) as domain, m.status, m.simulated, m.display_name
      from coldoutbox.mailboxes m where m.workspace_id = ${workspaceId} and ${genuine(sql`m.simulated`)}
    union all
    select null, h.email, h.domain, null, h.simulated, null from (
      select lower(sender_email) as email, min(lower(sender_domain)) as domain, bool_or(simulated) as simulated
        from coldoutbox.send_intents
       where workspace_id = ${workspaceId} and reserved_at > now() - interval '24 hours' and ${genuine(sql`simulated`)}
       group by 1) h
     where not exists (select 1 from coldoutbox.mailboxes m
                        where m.workspace_id = ${workspaceId} and lower(m.email) = h.email)
     order by 3, 2`);
  return rows.rows.map((r) => ({
    mailboxId: r.id,
    email: r.email,
    domain: r.domain,
    status: r.status,
    simulated: r.simulated,
    displayName: r.display_name,
  }));
}

/** Campaigns that ever had a message, for the history filter. Deleted ones are flagged, never shown as active. */
export async function campaignsWithActivity(
  tx: Transaction,
  workspaceId: string,
): Promise<{ id: string; name: string; deleted: boolean }[]> {
  const rows = await tx.execute<{ id: string; name: string; deleted: boolean }>(sql`
    select c.id, c.name, (c.deleted_at is not null) as deleted from coldoutbox.campaigns c
     where c.workspace_id = ${workspaceId}
       and exists (select 1 from coldoutbox.send_intents i where i.workspace_id = c.workspace_id and i.campaign_id = c.id
                     and ${genuine(sql`i.simulated`)})
     order by c.name limit 500`);
  return rows.rows;
}
