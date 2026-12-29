import { sql, type SQL } from 'drizzle-orm';
import type { SequenceStep } from '@coldoutbox/core';
import type { Transaction } from './client.ts';

/**
 * Campaign results (1.55, 1.06, 2.12) counted from recorded events only:
 * send intents and their attempts, kept mail, delivery reports, the
 * do-not-contact list, interested handoffs, reply labels set by a person and
 * recorded outcomes. Nothing is estimated and nothing comes from tracking:
 * there are no opens or clicks to count. People are counted once (distinct
 * leads), a provider's acceptance is never called delivery, and a human
 * reply excludes delivery reports and automatic replies.
 *
 * The date range selects a cohort: people whose initial email was handed to
 * the provider in the range. Their follow-ups, replies and outcomes count
 * whenever they happened.
 */

export interface ResultsScope {
  workspaceId: string;
  campaignId: string | null;
  mailboxId: string | null;
  /** Inclusive start, UTC ISO timestamp. */
  from: string | null;
  /** Exclusive end, UTC ISO timestamp. */
  to: string | null;
}

const n = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));

/**
 * An intent that still stands: not one a later linked intent replaced (a step resumed after a restore from the
 * Recycle Bin). Each campaign step of a person then counts once, as it is now.
 */
const current = (alias: 'i' | 'x' | 'y') =>
  sql.raw(
    `not exists (select 1 from coldoutbox.send_intents rep where rep.workspace_id = ${alias}.workspace_id and rep.replaces_intent_id = ${alias}.id)`,
  );

/** The scope's initial intents (one per person and campaign), as a CTE body. */
function initialScope(s: ResultsScope): SQL {
  const parts = [
    sql`i.workspace_id = ${s.workspaceId}`,
    sql`i.kind = 'campaign'`,
    sql`i.step = 'initial'`,
    current('i'),
  ];
  if (s.campaignId) parts.push(sql`i.campaign_id = ${s.campaignId}`);
  if (s.mailboxId) parts.push(sql`i.mailbox_id = ${s.mailboxId}`);
  if (s.from) parts.push(sql`i.submitted_at >= ${s.from}::timestamptz`);
  if (s.to) parts.push(sql`i.submitted_at < ${s.to}::timestamptz`);
  return sql`select i.campaign_id, i.lead_id, i.mailbox_id, i.variant, i.experiment_id, i.status, i.email_hash,
                    i.conversation_id, i.submitted_at, i.accepted_at, i.sent_at
               from coldoutbox.send_intents i where ${sql.join(parts, sql` and `)}`;
}

/**
 * Whether message `m` answers the send `a` to lead `l`: it is in that send's conversation, or comes from the
 * person's address with no later send to them (and no conversation of another send) to claim it.
 */
const fromThisSend = (s: ResultsScope) => sql`(
  (a.conversation_id is not null and m.conversation_id = a.conversation_id)
  or (m.from_address = l.email_key and not exists (
    select 1 from coldoutbox.send_intents o
     where o.workspace_id = ${s.workspaceId} and o.email_hash = a.email_hash and o.submitted_at is not null
       and o.campaign_id is distinct from a.campaign_id
       and ((o.submitted_at > a.submitted_at and o.submitted_at <= m.received_at)
         or o.conversation_id = m.conversation_id))))`;

/** Warm-up (delivery test) threads never count towards outreach figures. Applies to mail_messages as m. */
const outreachMessage = sql`not exists (select 1 from coldoutbox.mail_conversations w
  where w.id = m.conversation_id and w.warmup)`;

/** A manual reply inside a warm-up thread is not an outreach reply. Applies to send_intents as i. */
const notTestReply = sql`not (i.kind = 'reply' and exists (select 1 from coldoutbox.mail_conversations w
  where w.workspace_id = i.workspace_id and w.id = i.conversation_id and w.warmup))`;

/** Evidence per person in scope: whether and when they replied, failed, opted out or showed interest. */
function evidence(s: ResultsScope): SQL {
  return sql`ini as (${initialScope(s)}), ${evidenceFor(s, sql`ini`)}`;
}

/** `acc` and `ev` for the initial intents in `people` (the whole scope, or just the rows of one page). */
function evidenceFor(s: ResultsScope, people: SQL): SQL {
  return sql`
    acc as (select * from ${people} where status in ('accepted', 'sent') and submitted_at is not null),
    ev as (
      select a.campaign_id, a.lead_id, a.variant, a.experiment_id, a.mailbox_id, a.submitted_at,
             coalesce(a.accepted_at, a.sent_at, a.submitted_at) as accepted_at,
             (select min(m.received_at) from coldoutbox.mail_messages m
                join coldoutbox.leads l on l.workspace_id = m.workspace_id and l.id = a.lead_id
               where m.workspace_id = ${s.workspaceId} and m.direction = 'inbound' and m.auto_kind is null
                 and ${outreachMessage}
                 and m.removed_at is null and m.received_at >= a.submitted_at - interval '1 minute'
                 and ${fromThisSend(s)}
             ) as replied_at,
             exists (select 1 from coldoutbox.recipient_events re
               where re.workspace_id = ${s.workspaceId} and re.recipient_hash = a.email_hash
                 and re.kind = 'delivery_failure' and re.category = 'permanent'
                 and re.occurred_at >= a.submitted_at - interval '1 minute') as bounced,
             exists (select 1 from coldoutbox.mail_messages m
                join coldoutbox.leads l on l.workspace_id = m.workspace_id and l.id = a.lead_id
               where m.workspace_id = ${s.workspaceId} and m.direction = 'inbound'
                 and m.auto_kind in ('out_of_office', 'auto_reply') and m.removed_at is null and ${outreachMessage}
                 and m.received_at >= a.submitted_at - interval '1 minute'
                 and ${fromThisSend(s)}
             ) as automatic,
             exists (select 1 from coldoutbox.suppressions su
               where su.workspace_id = ${s.workspaceId} and su.email_hash = a.email_hash
                 -- Only a person's own request: bounces and manual blocks are counted elsewhere.
                 and su.reason in ('recipient_request', 'imported_refusal')
                 and su.withdrawn_at is null and su.created_at >= a.submitted_at - interval '1 minute') as opted_out,
             (select min(x.at) from (
                select o.recorded_at as at from coldoutbox.contact_outcomes o
                 where o.workspace_id = ${s.workspaceId} and o.lead_id = a.lead_id and o.withdrawn_at is null
                   and o.outcome in ('interested', 'referral', 'meeting', 'interview', 'offer')
                   and (o.campaign_id = a.campaign_id or (o.campaign_id is null and o.recorded_at >= a.submitted_at))
                union all
                select h.marked_at from coldoutbox.conversation_handoffs h
                 where h.workspace_id = ${s.workspaceId} and h.lead_id = a.lead_id and h.marked_at >= a.submitted_at
                union all
                select p.created_at from coldoutbox.reply_labels p
                 where p.workspace_id = ${s.workspaceId} and p.lead_id = a.lead_id and p.source = 'person'
                   and p.created_at >= a.submitted_at
                   and p.created_at = (select max(q.created_at) from coldoutbox.reply_labels q
                     where q.workspace_id = p.workspace_id and q.message_id = p.message_id and q.source = 'person')
                   and p.label = 'interested'
             ) x) as positive_at
        from acc a
    )`;
}

export interface StepCount {
  step: SequenceStep;
  planned: number;
  upcoming: number;
  held: number;
  submitting: number;
  accepted: number;
  confirmedSent: number;
  uncertain: number;
  refused: number;
  cancelled: number;
}

export interface ResultsSummary {
  audience: number | null;
  peopleInScope: number;
  contacted: number;
  uniqueContacted: number;
  acceptedInitial: number;
  replied: number;
  positive: number;
  bounced: number;
  automatic: number;
  optedOut: number;
  steps: StepCount[];
  labels: { label: string; people: number }[];
  outcomes: { outcome: string; people: number }[];
  firstSubmittedAt: string | null;
  lastSubmittedAt: string | null;
  sendRecords: number;
  attempts: number;
}

export async function resultsSummary(tx: Transaction, s: ResultsScope): Promise<ResultsSummary> {
  const counts = await tx.execute<{
    people: number;
    contacted: number;
    unique_contacted: number;
    accepted_initial: number;
    replied: number;
    positive: number;
    bounced: number;
    automatic: number;
    opted_out: number;
    first_at: string | null;
    last_at: string | null;
  }>(sql`
    with ${evidence(s)}
    select (select count(distinct (campaign_id, lead_id))::int from ini) as people,
           (select count(distinct (campaign_id, lead_id))::int from ini where submitted_at is not null) as contacted,
           (select count(distinct email_hash)::int from ini where submitted_at is not null) as unique_contacted,
           (select count(*)::int from ev) as accepted_initial,
           (select count(*)::int from ev where replied_at is not null) as replied,
           (select count(*)::int from ev where positive_at is not null) as positive,
           (select count(*)::int from ev where bounced) as bounced,
           (select count(*)::int from ev where automatic) as automatic,
           (select count(*)::int from ev where opted_out) as opted_out,
           (select min(submitted_at)::text from ini) as first_at,
           (select max(submitted_at)::text from ini) as last_at`);
  const c = counts.rows[0];
  // Step counts for the same people: every step's intent, by its own state.
  const peopleFilter =
    s.from || s.to ? sql`and (x.campaign_id, x.lead_id) in (select campaign_id, lead_id from ini)` : sql``;
  const scopeParts = [sql`x.workspace_id = ${s.workspaceId}`, sql`x.kind = 'campaign'`, current('x')];
  if (s.campaignId) scopeParts.push(sql`x.campaign_id = ${s.campaignId}`);
  if (s.mailboxId) scopeParts.push(sql`x.mailbox_id = ${s.mailboxId}`);
  const steps = await tx.execute<{
    step: SequenceStep;
    planned: number;
    upcoming: number;
    held: number;
    submitting: number;
    accepted: number;
    sent: number;
    unknown: number;
    failed: number;
    cancelled: number;
  }>(sql`
    with ini as (${initialScope(s)})
    select x.step,
           count(*)::int as planned,
           count(*) filter (where x.status in ('waiting', 'scheduled'))::int as upcoming,
           count(*) filter (where x.status = 'held')::int as held,
           count(*) filter (where x.status = 'submitting')::int as submitting,
           count(*) filter (where x.status = 'accepted')::int as accepted,
           count(*) filter (where x.status = 'sent')::int as sent,
           count(*) filter (where x.status = 'unknown')::int as unknown,
           count(*) filter (where x.status = 'failed')::int as failed,
           count(*) filter (where x.status = 'cancelled')::int as cancelled
      from coldoutbox.send_intents x
     where ${sql.join(scopeParts, sql` and `)} ${peopleFilter}
     group by x.step`);
  const order: SequenceStep[] = ['initial', 'follow_up_1', 'follow_up_2'];
  const stepRows: StepCount[] = order.map((step) => {
    const r = steps.rows.find((x) => x.step === step);
    return {
      step,
      planned: r?.planned ?? 0,
      upcoming: r?.upcoming ?? 0,
      held: r?.held ?? 0,
      submitting: r?.submitting ?? 0,
      accepted: (r?.accepted ?? 0) + (r?.sent ?? 0),
      confirmedSent: r?.sent ?? 0,
      uncertain: r?.unknown ?? 0,
      refused: r?.failed ?? 0,
      cancelled: r?.cancelled ?? 0,
    };
  });
  const labels = await tx.execute<{ label: string; people: number }>(sql`
    with ${evidence(s)}
    select latest.label, count(distinct latest.lead_id)::int as people
      from (select distinct on (r.message_id) r.message_id, r.lead_id, r.label
              from coldoutbox.reply_labels r
             where r.workspace_id = ${s.workspaceId} and r.source = 'person'
               and exists (select 1 from ev where ev.lead_id = r.lead_id and r.created_at >= ev.submitted_at)
             order by r.message_id, r.created_at desc) latest
     group by latest.label`);
  const outcomes = await tx.execute<{ outcome: string; people: number }>(sql`
    with ini as (${initialScope(s)})
    select o.outcome, count(distinct o.lead_id)::int as people
      from coldoutbox.contact_outcomes o
     where o.workspace_id = ${s.workspaceId} and o.withdrawn_at is null
       and exists (select 1 from ini where ini.lead_id = o.lead_id and ini.submitted_at is not null
                     and (o.campaign_id = ini.campaign_id or (o.campaign_id is null and o.recorded_at >= ini.submitted_at)))
     group by o.outcome`);
  const raw = await tx.execute<{ records: number; attempts: number }>(sql`
    with scoped as (select x.id from coldoutbox.send_intents x where ${sql.join(scopeParts, sql` and `)})
    select (select count(*)::int from scoped) as records,
           (select count(*)::int from coldoutbox.send_attempts a
             where a.workspace_id = ${s.workspaceId} and a.intent_id in (select id from scoped)) as attempts`);
  let audience: number | null = null;
  if (s.campaignId && !s.mailboxId && !s.from && !s.to) {
    const a = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from coldoutbox.campaign_enrollments
       where workspace_id = ${s.workspaceId} and campaign_id = ${s.campaignId} and removed_at is null`);
    audience = a.rows[0]?.n ?? 0;
  }
  return {
    audience,
    peopleInScope: n(c?.people),
    contacted: n(c?.contacted),
    uniqueContacted: n(c?.unique_contacted),
    acceptedInitial: n(c?.accepted_initial),
    replied: n(c?.replied),
    positive: n(c?.positive),
    bounced: n(c?.bounced),
    automatic: n(c?.automatic),
    optedOut: n(c?.opted_out),
    steps: stepRows,
    labels: labels.rows,
    outcomes: outcomes.rows,
    firstSubmittedAt: c?.first_at ? new Date(c.first_at).toISOString() : null,
    lastSubmittedAt: c?.last_at ? new Date(c.last_at).toISOString() : null,
    sendRecords: raw.rows[0]?.records ?? 0,
    attempts: raw.rows[0]?.attempts ?? 0,
  };
}

export interface VariantResult {
  variant: 'a' | 'b';
  accepted: number;
  closed: number;
  repliedInWindow: number;
  positiveInWindow: number;
  repliedAll: number;
}

/**
 * Reply outcomes per variant over the same observation period: a person
 * counts in the closed cohort once `days` have passed since their initial
 * email was accepted, and only replies within those days count for both.
 */
export async function variantResults(
  tx: Transaction,
  s: ResultsScope & { campaignId: string },
  experimentId: string,
  days: number,
): Promise<VariantResult[]> {
  const rows = await tx.execute<{
    variant: 'a' | 'b';
    accepted: number;
    closed: number;
    replied_window: number;
    positive_window: number;
    replied_all: number;
  }>(sql`
    with ${evidence(s)}
    select variant,
           count(*)::int as accepted,
           count(*) filter (where accepted_at <= now() - make_interval(days => ${days}))::int as closed,
           count(*) filter (where accepted_at <= now() - make_interval(days => ${days})
             and replied_at is not null and replied_at <= accepted_at + make_interval(days => ${days}))::int as replied_window,
           count(*) filter (where accepted_at <= now() - make_interval(days => ${days})
             and positive_at is not null and positive_at <= accepted_at + make_interval(days => ${days}))::int as positive_window,
           count(*) filter (where replied_at is not null)::int as replied_all
      from ev
     where experiment_id = ${experimentId} and variant is not null
     group by variant`);
  return (['a', 'b'] as const).map((v) => {
    const r = rows.rows.find((x) => x.variant === v);
    return {
      variant: v,
      accepted: r?.accepted ?? 0,
      closed: r?.closed ?? 0,
      repliedInWindow: r?.replied_window ?? 0,
      positiveInWindow: r?.positive_window ?? 0,
      repliedAll: r?.replied_all ?? 0,
    };
  });
}

export interface ContactResultRow {
  campaignId: string;
  campaignName: string;
  leadId: string;
  email: string;
  name: string | null;
  company: string | null;
  mailboxEmail: string;
  variant: 'a' | 'b' | null;
  steps: { step: SequenceStep; status: string; submittedAt: string | null }[];
  repliedAt: string | null;
  positive: boolean;
  bounced: boolean;
  optedOut: boolean;
}

export type ContactFilter = 'all' | 'replied' | 'positive' | 'no_reply' | 'failed' | 'uncertain' | 'bounced';

/** People in scope with their step states and evidence, newest first. */
export async function resultContacts(
  tx: Transaction,
  s: ResultsScope,
  filter: ContactFilter,
  page: number,
  pageSize: number,
): Promise<{ rows: ContactResultRow[]; total: number }> {
  const where =
    filter === 'replied'
      ? sql`ev.replied_at is not null`
      : filter === 'positive'
        ? sql`ev.positive_at is not null`
        : filter === 'no_reply'
          ? sql`ev.lead_id is not null and ev.replied_at is null`
          : filter === 'bounced'
            ? sql`ev.bounced`
            : filter === 'failed'
              ? sql`exists (select 1 from coldoutbox.send_intents f where f.workspace_id = ${s.workspaceId} and f.campaign_id = ini.campaign_id and f.lead_id = ini.lead_id and f.status = 'failed')`
              : filter === 'uncertain'
                ? sql`exists (select 1 from coldoutbox.send_intents f where f.workspace_id = ${s.workspaceId} and f.campaign_id = ini.campaign_id and f.lead_id = ini.lead_id and f.status = 'unknown')`
                : sql`true`;
  const byEvidence = ['replied', 'positive', 'no_reply', 'bounced'].includes(filter);
  /** One page of the scope, newest first, with the total. */
  const pageOf = (join: SQL) => sql`
    select ini.*, count(*) over ()::int as total
      from ini ${join}
     where ${where}
     order by ini.submitted_at desc nulls last, ini.lead_id
     limit ${pageSize} offset ${(page - 1) * pageSize}`;
  const rows = await tx.execute<{
    campaign_id: string;
    campaign_name: string;
    lead_id: string;
    email: string;
    name: string | null;
    company: string | null;
    mailbox_email: string;
    variant: 'a' | 'b' | null;
    steps: { step: SequenceStep; status: string; submitted_at: string | null }[] | null;
    replied_at: string | null;
    positive: boolean;
    bounced: boolean;
    opted_out: boolean;
    total: number;
  }>(sql`
    with ${
      byEvidence
        ? sql`${evidence(s)}, page as (${pageOf(sql`left join ev on ev.campaign_id = ini.campaign_id and ev.lead_id = ini.lead_id`)})`
        : // Evidence costs several lookups per person: read it for the rows of this page only.
          sql`ini as (${initialScope(s)}), page as (${pageOf(sql``)}), ${evidenceFor(s, sql`page`)}`
    }
    select ini.campaign_id, c.name as campaign_name, ini.lead_id, l.email,
           coalesce(l.full_name, nullif(concat_ws(' ', l.first_name, l.last_name), '')) as name, l.company,
           (select y.sender_email from coldoutbox.send_intents y where y.workspace_id = ${s.workspaceId}
              and y.campaign_id = ini.campaign_id and y.lead_id = ini.lead_id and y.step = 'initial' and ${current('y')}) as mailbox_email,
           ini.variant,
           (select json_agg(json_build_object('step', y.step, 'status', y.status, 'submitted_at', y.submitted_at)
                   order by case y.step when 'initial' then 0 when 'follow_up_1' then 1 else 2 end)
              from coldoutbox.send_intents y where y.workspace_id = ${s.workspaceId}
               and y.campaign_id = ini.campaign_id and y.lead_id = ini.lead_id and y.kind = 'campaign' and ${current('y')}) as steps,
           ev.replied_at::text as replied_at, ev.positive_at is not null as positive, coalesce(ev.bounced, false) as bounced,
           coalesce(ev.opted_out, false) as opted_out, ini.total
      from page ini
      join coldoutbox.leads l on l.workspace_id = ${s.workspaceId} and l.id = ini.lead_id
      join coldoutbox.campaigns c on c.workspace_id = ${s.workspaceId} and c.id = ini.campaign_id
      left join ev on ev.campaign_id = ini.campaign_id and ev.lead_id = ini.lead_id
     order by ini.submitted_at desc nulls last, ini.lead_id`);
  return {
    total: rows.rows[0]?.total ?? 0,
    rows: rows.rows.map((r) => ({
      campaignId: r.campaign_id,
      campaignName: r.campaign_name,
      leadId: r.lead_id,
      email: r.email,
      name: r.name,
      company: r.company,
      mailboxEmail: r.mailbox_email,
      variant: r.variant,
      steps: (r.steps ?? []).map((x) => ({
        step: x.step,
        status: x.status,
        submittedAt: x.submitted_at ? new Date(x.submitted_at).toISOString() : null,
      })),
      repliedAt: r.replied_at ? new Date(r.replied_at).toISOString() : null,
      positive: r.positive,
      bounced: r.bounced,
      optedOut: r.opted_out,
    })),
  };
}

export interface MailboxActivityRow {
  mailboxId: string;
  email: string;
  connected: boolean;
  accepted: number;
  confirmedSent: number;
  refused: number;
  uncertain: number;
  campaignMessages: number;
  composeEmails: number;
  manualReplies: number;
  placementTests: number;
  humanReplies: number;
  automaticReplies: number;
  deliveryReports: number;
}

/**
 * Activity per sending mailbox in a period (1.06): what the provider accepted,
 * refused or left uncertain (by attempt time), and what came back (by
 * received time). Counts only; no message content.
 */
export async function mailboxActivity(
  tx: Transaction,
  input: { workspaceId: string; from: string; to: string; mailboxId: string | null },
): Promise<MailboxActivityRow[]> {
  const only = input.mailboxId ? sql`and q.mailbox_id = ${input.mailboxId}` : sql``;
  const rows = await tx.execute<{
    mailbox_id: string;
    email: string;
    connected: boolean;
    accepted: number;
    confirmed: number;
    refused: number;
    uncertain: number;
    campaign: number;
    manual: number;
    replies_sent: number;
    tests: number;
    human: number;
    automatic: number;
    reports: number;
  }>(sql`
    with att as (
      select i.mailbox_id, i.sender_email, i.kind, a.outcome, i.status, i.sent_at
        from coldoutbox.send_attempts a
        join coldoutbox.send_intents i on i.workspace_id = a.workspace_id and i.id = a.intent_id
       where a.workspace_id = ${input.workspaceId} and a.finished_at >= ${input.from}::timestamptz
         and a.finished_at < ${input.to}::timestamptz and ${notTestReply}
    ),
    inb as (
      select m.mailbox_id, m.auto_kind,
             exists (select 1 from coldoutbox.conversation_leads cl
               where cl.workspace_id = m.workspace_id and cl.conversation_id = m.conversation_id) as from_lead
        from coldoutbox.mail_messages m
       where m.workspace_id = ${input.workspaceId} and m.direction = 'inbound' and m.removed_at is null
         and ${outreachMessage}
         and m.received_at >= ${input.from}::timestamptz and m.received_at < ${input.to}::timestamptz
    ),
    ids as (
      select id as mailbox_id from coldoutbox.mailboxes where workspace_id = ${input.workspaceId}
      union select distinct mailbox_id from att
    )
    select q.mailbox_id, coalesce(mb.email, (select max(sender_email) from att where att.mailbox_id = q.mailbox_id), 'Removed mailbox') as email,
           coalesce(mb.status = 'connected', false) as connected,
           (select count(*)::int from att where att.mailbox_id = q.mailbox_id and att.outcome = 'accepted') as accepted,
           (select count(*)::int from att where att.mailbox_id = q.mailbox_id and att.outcome = 'accepted' and att.status = 'sent') as confirmed,
           (select count(*)::int from att where att.mailbox_id = q.mailbox_id and att.outcome = 'refused') as refused,
           (select count(*)::int from att where att.mailbox_id = q.mailbox_id and att.outcome = 'unknown') as uncertain,
           (select count(*)::int from att where att.mailbox_id = q.mailbox_id and att.outcome = 'accepted' and att.kind = 'campaign') as campaign,
           (select count(*)::int from att where att.mailbox_id = q.mailbox_id and att.outcome = 'accepted' and att.kind = 'manual') as manual,
           (select count(*)::int from att where att.mailbox_id = q.mailbox_id and att.outcome = 'accepted' and att.kind = 'reply') as replies_sent,
           (select count(*)::int from att where att.mailbox_id = q.mailbox_id and att.outcome = 'accepted' and att.kind = 'placement_test') as tests,
           (select count(*)::int from inb where inb.mailbox_id = q.mailbox_id and inb.auto_kind is null and inb.from_lead) as human,
           (select count(*)::int from inb where inb.mailbox_id = q.mailbox_id and inb.auto_kind in ('out_of_office', 'auto_reply')) as automatic,
           (select count(*)::int from inb where inb.mailbox_id = q.mailbox_id and inb.auto_kind = 'delivery_report') as reports
      from ids q
      left join coldoutbox.mailboxes mb on mb.workspace_id = ${input.workspaceId} and mb.id = q.mailbox_id
     where true ${only}
     order by email
     limit 100`);
  return rows.rows.map((r) => ({
    mailboxId: r.mailbox_id,
    email: r.email,
    connected: r.connected,
    accepted: r.accepted,
    confirmedSent: r.confirmed,
    refused: r.refused,
    uncertain: r.uncertain,
    campaignMessages: r.campaign,
    composeEmails: r.manual,
    manualReplies: r.replies_sent,
    placementTests: r.tests,
    humanReplies: r.human,
    automaticReplies: r.automatic,
    deliveryReports: r.reports,
  }));
}

/** Daily totals for the Results trend, in one pass: the same counts mailboxActivity shows, by UTC day. */
export async function activityByDay(
  tx: Transaction,
  input: { workspaceId: string; from: string; to: string; mailboxId: string | null },
): Promise<{ day: string; accepted: number; refused: number; humanReplies: number; automaticReplies: number }[]> {
  const sentFrom = input.mailboxId ? sql`and i.mailbox_id = ${input.mailboxId}` : sql``;
  const receivedBy = input.mailboxId ? sql`and m.mailbox_id = ${input.mailboxId}` : sql``;
  const rows = await tx.execute<{
    day: string;
    accepted: number;
    refused: number;
    human: number;
    automatic: number;
  }>(sql`
    with att as (
      select (a.finished_at at time zone 'UTC')::date as day,
             count(*) filter (where a.outcome = 'accepted')::int as accepted,
             count(*) filter (where a.outcome = 'refused')::int as refused
        from coldoutbox.send_attempts a
        join coldoutbox.send_intents i on i.workspace_id = a.workspace_id and i.id = a.intent_id
       where a.workspace_id = ${input.workspaceId} and a.finished_at >= ${input.from}::timestamptz
         and a.finished_at < ${input.to}::timestamptz ${sentFrom} and i.kind <> 'placement_test' and ${notTestReply}
       group by 1
    ),
    inb as (
      select (m.received_at at time zone 'UTC')::date as day,
             count(*) filter (where m.auto_kind is null and exists (select 1 from coldoutbox.conversation_leads cl
               where cl.workspace_id = m.workspace_id and cl.conversation_id = m.conversation_id))::int as human,
             count(*) filter (where m.auto_kind in ('out_of_office', 'auto_reply'))::int as automatic
        from coldoutbox.mail_messages m
       where m.workspace_id = ${input.workspaceId} and m.direction = 'inbound' and m.removed_at is null
         and ${outreachMessage}
         and m.received_at >= ${input.from}::timestamptz and m.received_at < ${input.to}::timestamptz ${receivedBy}
       group by 1
    )
    select coalesce(att.day, inb.day)::text as day, coalesce(att.accepted, 0) as accepted,
           coalesce(att.refused, 0) as refused, coalesce(inb.human, 0) as human,
           coalesce(inb.automatic, 0) as automatic
      from att full join inb on att.day = inb.day
     order by 1`);
  return rows.rows.map((r) => ({
    day: r.day,
    accepted: r.accepted,
    refused: r.refused,
    humanReplies: r.human,
    automaticReplies: r.automatic,
  }));
}
