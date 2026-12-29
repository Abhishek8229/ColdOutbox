import { sql } from 'drizzle-orm';
import {
  LIMIT_CEILINGS,
  RECOVERY_CHUNK_PERIODS,
  busyPoints,
  daySeed,
  mailboxAllowance,
  minGapMs,
  placeInPeriod,
  recoveryPeriods,
  replanBacklog,
  sendingPeriods,
  sharedGapMs,
  type BusyPoint,
  type CampaignSettings,
  type SharedScheduleLoad,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { globalLimitsForMailbox } from './sending-limits.ts';

/**
 * Storage side of the sending patterns: what other work already sits in a mailbox, placing one more
 * message into a mailbox's day, and the controlled re-plan after downtime. Every query runs in the
 * workspace's own context and filters by workspace; nothing here submits or reserves anything.
 */

const DAY = 86_400_000;

/**
 * Times already taken in a mailbox in [from, to): planned messages and reservations of every campaign,
 * each with the distance this campaign must keep from it (its own interval from its own messages, the
 * shared minimum gap from other campaigns'). A date-range query on one mailbox; callers keep the range
 * to the period they are planning.
 */
export async function mailboxBusyPoints(
  tx: Transaction,
  input: {
    workspaceId: string;
    mailboxId: string;
    campaignId: string;
    settings: CampaignSettings;
    from: number;
    to: number;
    exceptIntentId?: string | null;
    othersOnly?: boolean;
  },
): Promise<BusyPoint[]> {
  const from = new Date(input.from).toISOString();
  const to = new Date(input.to).toISOString();
  const rows = await tx.execute<{ at: string; own: boolean }>(sql`
    select (case when status = 'scheduled' then due_at else reserved_at end)::text as at,
           (campaign_id is not distinct from ${input.campaignId}::uuid) as own
      from coldoutbox.send_intents
     where workspace_id = ${input.workspaceId} and mailbox_id = ${input.mailboxId}
       and id <> ${input.exceptIntentId ?? '00000000-0000-0000-0000-000000000000'}::uuid
       and (${input.othersOnly === true} = false or campaign_id is distinct from ${input.campaignId}::uuid)
       and ((status = 'scheduled' and due_at >= ${from}::timestamptz and due_at < ${to}::timestamptz)
         or (status <> 'scheduled' and reserved_at >= ${from}::timestamptz and reserved_at < ${to}::timestamptz))`);
  const own: number[] = [];
  const others: number[] = [];
  for (const r of rows.rows) (r.own ? own : others).push(Date.parse(r.at));
  return busyPoints(input.settings, own, others);
}

/** This campaign's messages from one mailbox in [from, to): planned or already reserved. */
async function campaignMailboxLoad(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    mailboxId: string;
    from: number;
    to: number;
    exceptIntentId?: string | null;
  },
): Promise<number> {
  const from = new Date(input.from).toISOString();
  const to = new Date(input.to).toISOString();
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.send_intents
     where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId} and mailbox_id = ${input.mailboxId}
       and id <> ${input.exceptIntentId ?? '00000000-0000-0000-0000-000000000000'}::uuid
       and ((status = 'scheduled' and due_at >= ${from}::timestamptz and due_at < ${to}::timestamptz)
         or (reserved_at >= ${from}::timestamptz and reserved_at < ${to}::timestamptz))`);
  return rows.rows[0]?.n ?? 0;
}

async function senderDomains(
  tx: Transaction,
  workspaceId: string,
  ids: readonly string[],
): Promise<{ id: string; domain: string }[]> {
  if (ids.length === 0) return [];
  const rows = await tx.execute<{ id: string; domain: string }>(sql`
    select id, domain from coldoutbox.mailboxes
     where workspace_id = ${workspaceId} and id in (${sql.join(
       ids.map((id) => sql`${id}::uuid`),
       sql`, `,
     )})`);
  const byId = new Map(rows.rows.map((r) => [r.id, r.domain]));
  return ids.map((id) => ({ id, domain: byId.get(id) ?? '' }));
}

export interface PlaceInput {
  workspaceId: string;
  campaignId: string;
  intentId: string;
  mailboxId: string;
  settings: CampaignSettings;
  /** The earliest the message may go out (a follow-up's eligible time). Never planned earlier. */
  notBefore: number;
  /** The campaign's allowance today (gradual sending included). */
  campaignAllowance: number;
}

/** Sending days placeMessage looks through per call; it is called again whenever a message is placed. */
const PLACE_PERIODS = 30;

/**
 * When one more message of a campaign with a sending pattern should go out: the first sending day at
 * or after `notBefore` that still has room for this campaign's mailbox share and under the mailbox's
 * platform ceiling, in that day's longest free stretch. Each day is read with its own date-range
 * queries, however far ahead it is. After 30 full sending days the message waits at the next day's
 * opening marked 'replan_pending' (pending), and the worker re-plans it there with that day's room, so a
 * long run of full days never strands it or stacks it. Null when the calendar has ended.
 */
export async function placeMessage(
  tx: Transaction,
  input: PlaceInput,
): Promise<{ at: number; pending: boolean } | null> {
  const { settings } = input;
  const periods = sendingPeriods(settings, input.notBefore, PLACE_PERIODS + 1);
  if (periods.length === 0) return null;
  const beyond = periods.length > PLACE_PERIODS ? periods.pop() : undefined;
  const senders = await senderDomains(tx, input.workspaceId, settings.senders.mailboxIds);
  // Global limits are shared by every campaign: they lower this campaign's share of a day, and the
  // mailbox's whole day is never planned past its global limit (at least one place, so a paused limit
  // leaves the message on its day for the worker to defer, instead of pushing it a month ahead).
  const global = await globalLimitsForMailbox(tx, input.workspaceId, input.mailboxId);
  const allowance = mailboxAllowance(settings, senders, input.mailboxId, input.campaignAllowance, global);
  const dayCap = Math.max(1, Math.min(LIMIT_CEILINGS.mailboxDaily, global.mailbox));
  const reach = Math.max(minGapMs(settings), sharedGapMs(settings));
  for (const p of periods) {
    const own = await campaignMailboxLoad(tx, {
      workspaceId: input.workspaceId,
      campaignId: input.campaignId,
      mailboxId: input.mailboxId,
      from: p.open,
      to: p.close,
      exceptIntentId: input.intentId,
    });
    if (own >= allowance) continue;
    const busy = await mailboxBusyPoints(tx, {
      workspaceId: input.workspaceId,
      mailboxId: input.mailboxId,
      campaignId: input.campaignId,
      settings,
      from: p.open - reach,
      to: p.close + reach,
      exceptIntentId: input.intentId,
    });
    if (busy.filter((b) => b.at >= p.open && b.at < p.close).length >= dayCap) continue;
    const at = placeInPeriod({
      start: p.from,
      close: p.close,
      busy,
      seed: daySeed(input.campaignId, input.mailboxId, p.date, `place:${input.intentId}`),
      randomized: settings.pacing?.pattern === 'randomized',
    });
    if (at !== null) return { at, pending: false };
  }
  // Every day looked at is full: continue at the next opening, or keep the last day when the calendar ends.
  const next = beyond ?? periods[periods.length - 1];
  return next ? { at: next.from, pending: true } : null;
}

/** A message this late (worker or server downtime) makes the worker re-plan the rest of its mailbox's day. */
export const RECOVERY_LATE_MS = 10 * 60_000;

export interface RecoveryOutcome {
  moved: number;
  /** Carried to the next run, at the next period's opening. */
  pending: number;
  /** Held because the campaign's end date came first. */
  ended: number;
}

/**
 * The controlled re-plan for one campaign and mailbox, one bounded chunk of sending periods at a time
 * (see replanBacklog). Reads only the messages and other campaigns' times inside that chunk, so its cost
 * does not grow with the campaign's length. Messages carried past the chunk wait at the next opening
 * with reason 'replan_pending'; the worker continues there, so nothing is left behind however long the
 * backlog is. Runs under the workspace's reservation lock: two workers never re-plan at once. Only
 * messages still "scheduled" change, each on its own mailbox; those past the end date are held as
 * schedule_ended, which the campaign's sending page reports.
 */
export async function recoverMailboxSchedule(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    mailboxId: string;
    settings: CampaignSettings;
    now: number;
    campaignAllowance: number;
    armed: boolean;
    chunkPeriods?: number;
  },
): Promise<RecoveryOutcome> {
  const { settings, now } = input;
  const none = { moved: 0, pending: 0, ended: 0 };
  const chunk = input.chunkPeriods ?? RECOVERY_CHUNK_PERIODS;
  const periods = recoveryPeriods(settings, now, chunk);
  const first = periods[0];
  const inChunk = periods.slice(0, chunk);
  const until = inChunk[inChunk.length - 1]?.close;
  // Past the last sending day: everything still planned is held as ended.
  const rows = await tx.execute<{ id: string; due_at: string; step: string | null; retrying: boolean }>(sql`
    select id, due_at::text as due_at, step, pre_submit_failures > 0 as retrying from coldoutbox.send_intents
     where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId}
       and mailbox_id = ${input.mailboxId} and status = 'scheduled' and due_at is not null
       and (${until === undefined} or due_at < ${new Date(until ?? 0).toISOString()}::timestamptz)
     order by due_at, id`);
  if (rows.rows.length === 0) return none;
  const items = rows.rows.map((r) => ({
    id: r.id,
    dueAt: Date.parse(r.due_at),
    followUp: r.step !== 'initial',
    retrying: r.retrying,
  }));
  if (!first || until === undefined) {
    await holdEnded(
      tx,
      input.workspaceId,
      items.map((i) => i.id),
    );
    return { ...none, ended: items.length };
  }
  const used = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.send_intents
     where workspace_id = ${input.workspaceId} and campaign_id = ${input.campaignId}
       and mailbox_id = ${input.mailboxId} and reserved_at >= ${new Date(first.open).toISOString()}::timestamptz`);
  const senders = await senderDomains(tx, input.workspaceId, settings.senders.mailboxIds);
  const reach = sharedGapMs(settings);
  const others = await mailboxBusyPoints(tx, {
    workspaceId: input.workspaceId,
    mailboxId: input.mailboxId,
    campaignId: input.campaignId,
    settings,
    from: first.from - reach,
    to: until + reach,
    othersOnly: true,
  });
  const result = replanBacklog({
    settings,
    seed: input.campaignId,
    mailboxId: input.mailboxId,
    now,
    items,
    usedToday: used.rows[0]?.n ?? 0,
    allowance: mailboxAllowance(
      settings,
      senders,
      input.mailboxId,
      input.campaignAllowance,
      await globalLimitsForMailbox(tx, input.workspaceId, input.mailboxId),
    ),
    busy: others.map((b) => b.at),
    chunkPeriods: chunk,
  });
  const changes = result.changes;
  for (let i = 0; i < changes.length; i += 500) {
    const batch = changes.slice(i, i + 500);
    const values = sql.join(
      batch.map((c) => sql`(${c.id}::uuid, ${new Date(c.dueAt).toISOString()}::timestamptz, ${c.reason}::text)`),
      sql`, `,
    );
    await tx.execute(sql`
      update coldoutbox.send_intents i set due_at = v.at, reason = v.reason, updated_at = now()
        from (values ${values}) as v(id, at, reason)
       where i.workspace_id = ${input.workspaceId} and i.id = v.id and i.status = 'scheduled'`);
    if (input.armed)
      await tx.execute(sql`
        insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
        select v.id, ${input.workspaceId}::uuid, v.at from (values ${values}) as v(id, at, reason)
          join coldoutbox.send_intents i on i.workspace_id = ${input.workspaceId} and i.id = v.id and i.status = 'scheduled'
        on conflict (intent_id) do update set due_at = excluded.due_at`);
  }
  // Messages this run re-laid without moving keep no stale continuation marker.
  const touched = new Set([...changes.map((c) => c.id), ...result.ended]);
  const kept = items.filter((it) => !touched.has(it.id));
  if (kept.length > 0)
    await tx.execute(sql`
      update coldoutbox.send_intents set reason = null, updated_at = now()
       where workspace_id = ${input.workspaceId} and reason = 'replan_pending' and status = 'scheduled'
         and id in (${sql.join(
           kept.map((k) => sql`${k.id}::uuid`),
           sql`, `,
         )}) and due_at < ${new Date(result.coveredUntil ?? 0).toISOString()}::timestamptz`);
  await holdEnded(tx, input.workspaceId, result.ended);
  return {
    moved: changes.length,
    pending: changes.filter((c) => c.reason === 'replan_pending').length,
    ended: result.ended.length,
  };
}

/** Hold messages the calendar can no longer fit (the end date came first). Never sent; a person decides. */
async function holdEnded(tx: Transaction, workspaceId: string, ids: readonly string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 500) {
    const list = sql.join(
      ids.slice(i, i + 500).map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    await tx.execute(sql`
      update coldoutbox.send_intents set status = 'held', reason = 'schedule_ended', updated_at = now()
       where workspace_id = ${workspaceId} and status = 'scheduled' and id in (${list})`);
    await tx.execute(sql`
      delete from coldoutbox.send_schedule where workspace_id = ${workspaceId} and intent_id in (${list})`);
  }
}
/**
 * The moment a rolling 24-hour limit next has room: when the `limit`-th most recent reservation in
 * the scope leaves the window. Null when the scope is not full after all.
 */
export async function limitFreesAt(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    scope:
      'workspace' | 'mailbox' | 'domain' | 'campaign_mailbox' | 'campaign_domain' | 'campaign' | 'company' | 'contact';
    limit: number;
    mailboxId: string;
    senderEmail: string;
    senderDomain: string;
    campaignId: string | null;
    companyKey: string | null;
    emailHash: string;
  },
): Promise<number | null> {
  const filter = {
    workspace: sql`true`,
    mailbox: sql`(mailbox_id = ${input.mailboxId} or lower(sender_email) = lower(${input.senderEmail}))`,
    domain: sql`lower(sender_domain) = lower(${input.senderDomain})`,
    campaign_mailbox: sql`campaign_id = ${input.campaignId} and mailbox_id = ${input.mailboxId}`,
    campaign_domain: sql`campaign_id = ${input.campaignId} and sender_domain = ${input.senderDomain}`,
    campaign: sql`campaign_id = ${input.campaignId}`,
    company: sql`kind = 'campaign' and company_key is not null and company_key = ${input.companyKey}`,
    contact: sql`kind in ('campaign', 'manual') and email_hash = ${input.emailHash}`,
  }[input.scope];
  const rows = await tx.execute<{ at: string }>(sql`
    select reserved_at::text as at from coldoutbox.send_intents
     where workspace_id = ${input.workspaceId} and reserved_at > now() - interval '24 hours'
       and id <> ${input.intentId} and ${filter}
     order by reserved_at desc offset ${Math.max(0, input.limit - 1)} limit 1`);
  const at = rows.rows[0]?.at;
  return at ? Date.parse(at) + DAY : null;
}

/**
 * Work other campaigns (and replies or tests) already planned or reserved, counted per local date in the
 * schedule's time zone: for the chosen mailboxes, their domains and the whole workspace. From a day ago
 * to the last planned message, with no fixed horizon: the counts are grouped in the database, so the
 * result grows with the number of dates that have work, never with the number of messages. Used for
 * capacity at launch and in the preview, so a forecast never promises capacity already taken, however
 * far ahead the campaigns run.
 */
export async function sharedScheduleLoad(
  tx: Transaction,
  input: { workspaceId: string; campaignId: string; mailboxIds: string[]; timeZone: string; which?: 'others' | 'own' },
): Promise<SharedScheduleLoad> {
  const ids = input.mailboxIds;
  const empty: SharedScheduleLoad = { mailboxes: [], domains: [], workspace: [] };
  const whose =
    input.which === 'own'
      ? sql`i.campaign_id = ${input.campaignId}::uuid`
      : sql`i.campaign_id is distinct from ${input.campaignId}::uuid`;
  const window = sql`(${whose})
       and ((i.status = 'scheduled' and i.due_at >= now() - interval '1 day')
         or (i.status <> 'scheduled' and i.reserved_at >= now() - interval '1 day'))`;
  const day = sql`((case when i.status = 'scheduled' then i.due_at else i.reserved_at end) at time zone ${input.timeZone}::text)::date::text`;
  const ws = await tx.execute<{ date: string; n: number }>(sql`
    select ${day} as date, count(*)::int as n from coldoutbox.send_intents i
     where i.workspace_id = ${input.workspaceId} and ${window}
     group by 1 order by 1`);
  const days = (rows: { date: string; n: number }[]) => rows.map((r) => ({ date: r.date, n: r.n }));
  if (ids.length === 0) return { ...empty, workspace: days(ws.rows) };
  const list = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const domains = await tx.execute<{ domain: string }>(sql`
    select distinct domain from coldoutbox.mailboxes where workspace_id = ${input.workspaceId} and id in (${list})`);
  const domainList = domains.rows.map((d) => d.domain);
  const perMailbox = await tx.execute<{ mailbox_id: string; date: string; n: number }>(sql`
    select i.mailbox_id, ${day} as date, count(*)::int as n from coldoutbox.send_intents i
     where i.workspace_id = ${input.workspaceId} and i.mailbox_id in (${list}) and ${window}
     group by 1, 2 order by 1, 2`);
  const perDomain =
    domainList.length === 0
      ? { rows: [] as { domain: string; date: string; n: number }[] }
      : await tx.execute<{ domain: string; date: string; n: number }>(sql`
    select i.sender_domain as domain, ${day} as date, count(*)::int as n from coldoutbox.send_intents i
     where i.workspace_id = ${input.workspaceId} and i.sender_domain in (${sql.join(
       domainList.map((d) => sql`${d}`),
       sql`, `,
     )}) and ${window}
     group by 1, 2 order by 1, 2`);
  const users =
    input.which === 'own'
      ? { rows: [] as { mailbox_id: string; id: string; name: string }[] }
      : await tx.execute<{ mailbox_id: string; id: string; name: string }>(sql`
    select distinct i.mailbox_id, c.id, c.name from coldoutbox.send_intents i
      join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
     where i.workspace_id = ${input.workspaceId} and i.mailbox_id in (${list}) and i.campaign_id <> ${input.campaignId}::uuid
       and c.run_state in ('running', 'paused') and i.status in ('waiting', 'scheduled', 'held')
     limit 500`);
  return {
    mailboxes: ids.map((id) => ({
      id,
      days: days(perMailbox.rows.filter((r) => r.mailbox_id === id)),
      campaigns: users.rows.filter((u) => u.mailbox_id === id).map((u) => ({ id: u.id, name: u.name })),
    })),
    domains: domainList.map((domain) => ({ domain, days: days(perDomain.rows.filter((r) => r.domain === domain)) })),
    workspace: days(ws.rows),
  };
}
