import { sql } from 'drizzle-orm';
import {
  GLOBAL_LIMIT_CEILINGS,
  domainLimitKey,
  effectiveGlobalLimit,
  mailboxLimitKey,
  type GlobalForecastLimits,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { getSendingState, lockReservations } from './sending.ts';
import { listRamps, rampAllowanceToday } from './warmup.ts';

/**
 * Global sending limits: the workspace limit (workspace_sending.daily_limit, the single source for it)
 * and one row per configured sending domain or mailbox address (sending_limits). A missing row is the
 * documented default, the platform ceiling. Every read runs in the workspace's own context and filters
 * by workspace; row security refuses another workspace's rows as well.
 *
 * Changes take the workspace's reservation lock, the same lock the worker holds while it checks limits
 * and reserves capacity, so a change and a reservation never interleave: once a lower limit commits,
 * no later reservation can be made under the old value.
 */

const DAY_MS = 86_400_000;

export interface GlobalLimitEntry {
  scope: 'domain' | 'mailbox';
  key: string;
  dailyLimit: number;
  updatedAt: string;
  updatedByName: string | null;
}

export interface GlobalLimitsConfig {
  workspaceDaily: number;
  limitsVersion: number;
  reportingTimeZone: string | null;
  entries: GlobalLimitEntry[];
}

export async function loadGlobalLimits(tx: Transaction, workspaceId: string): Promise<GlobalLimitsConfig> {
  const state = await getSendingState(tx, workspaceId);
  const meta = await tx.execute<{ limits_version: string; reporting_time_zone: string | null }>(sql`
    select limits_version::text as limits_version, reporting_time_zone
      from coldoutbox.workspace_sending where workspace_id = ${workspaceId}`);
  const rows = await tx.execute<{
    scope: 'domain' | 'mailbox';
    key: string;
    daily_limit: number;
    updated_at: string;
    updated_by_name: string | null;
  }>(sql`
    select l.scope, l.key, l.daily_limit, l.updated_at::text as updated_at, u.display_name as updated_by_name
      from coldoutbox.sending_limits l left join coldoutbox.users u on u.id = l.updated_by
     where l.workspace_id = ${workspaceId}
     order by l.scope, l.key`);
  return {
    workspaceDaily: state.dailyLimit,
    limitsVersion: Number(meta.rows[0]?.limits_version ?? 0),
    reportingTimeZone: meta.rows[0]?.reporting_time_zone ?? null,
    entries: rows.rows.map((r) => ({
      scope: r.scope,
      key: r.key,
      dailyLimit: r.daily_limit,
      updatedAt: new Date(r.updated_at).toISOString(),
      updatedByName: r.updated_by_name,
    })),
  };
}

/**
 * The global mailbox and domain limits that apply to one message, read fresh (never cached) for the
 * worker's final decision under the reservation lock. A query error throws and the decision rolls back,
 * so nothing is reserved; an unreadable value is treated as 0 by the limit rules.
 */
export async function globalLimitsFor(
  tx: Transaction,
  workspaceId: string,
  senderEmail: string,
  senderDomain: string,
): Promise<{ mailbox: number; domain: number }> {
  const rows = await tx.execute<{ scope: 'domain' | 'mailbox'; daily_limit: number }>(sql`
    select scope, daily_limit from coldoutbox.sending_limits
     where workspace_id = ${workspaceId}
       and ((scope = 'mailbox' and key = ${mailboxLimitKey(senderEmail)})
         or (scope = 'domain' and key = ${domainLimitKey(senderDomain)}))`);
  const of = (scope: 'domain' | 'mailbox') => rows.rows.find((r) => r.scope === scope)?.daily_limit ?? null;
  // A warm-up ramp only ever lowers the mailbox's limit.
  const allowance = await rampAllowanceToday(tx, workspaceId, senderEmail);
  const mailbox = effectiveGlobalLimit('mailbox', of('mailbox'));
  return {
    mailbox: allowance === null ? mailbox : Math.min(mailbox, allowance),
    domain: effectiveGlobalLimit('domain', of('domain')),
  };
}

/**
 * Whether a person chose a daily limit for this mailbox or its domain (required before real sending).
 * A warm-up ramp is such a choice.
 */
export async function hasChosenLimit(
  tx: Transaction,
  workspaceId: string,
  senderEmail: string,
  senderDomain: string,
): Promise<boolean> {
  const rows = await tx.execute<{ found: boolean }>(sql`
    select exists (select 1 from coldoutbox.sending_limits
      where workspace_id = ${workspaceId}
        and ((scope = 'mailbox' and key = ${mailboxLimitKey(senderEmail)})
          or (scope = 'domain' and key = ${domainLimitKey(senderDomain)})))
      or exists (select 1 from coldoutbox.mailbox_ramps
      where workspace_id = ${workspaceId} and mailbox_key = ${mailboxLimitKey(senderEmail)}) as found`);
  return rows.rows[0]?.found ?? false;
}

/** Global limits for a campaign's mailboxes, keyed as the forecast expects (mailbox ID, domain name). */
export async function globalLimitsForMailboxes(
  tx: Transaction,
  workspaceId: string,
  mailboxes: readonly { id: string; email: string; domain: string }[],
): Promise<Required<GlobalForecastLimits>> {
  const out: Required<GlobalForecastLimits> = { mailbox: {}, domain: {}, ramp: {} };
  if (mailboxes.length === 0) return out;
  const rows = await tx.execute<{ scope: 'domain' | 'mailbox'; key: string; daily_limit: number }>(sql`
    select scope, key, daily_limit from coldoutbox.sending_limits where workspace_id = ${workspaceId}`);
  const byKey = new Map(rows.rows.map((r) => [`${r.scope}:${r.key}`, r.daily_limit]));
  const ramps = new Map((await listRamps(tx, workspaceId)).map((r) => [r.mailboxKey, r]));
  for (const m of mailboxes) {
    out.mailbox[m.id] = effectiveGlobalLimit('mailbox', byKey.get(`mailbox:${mailboxLimitKey(m.email)}`) ?? null);
    const ramp = ramps.get(mailboxLimitKey(m.email));
    if (ramp) out.ramp[m.id] = ramp;
    out.domain[m.domain] = effectiveGlobalLimit('domain', byKey.get(`domain:${domainLimitKey(m.domain)}`) ?? null);
  }
  return out;
}

/** The global limits of one mailbox by its ID (planning: placing a message, re-planning a backlog). */
export async function globalLimitsForMailbox(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
): Promise<{ mailbox: number; domain: number }> {
  const box = await tx.execute<{ email: string; domain: string }>(sql`
    select email, domain from coldoutbox.mailboxes where workspace_id = ${workspaceId} and id = ${mailboxId}`);
  const m = box.rows[0];
  if (!m) return { mailbox: 0, domain: 0 };
  return globalLimitsFor(tx, workspaceId, m.email, m.domain);
}

export interface GlobalLimitChange {
  scope: 'workspace' | 'domain' | 'mailbox';
  key: string;
  /** Null: the platform default (no row). */
  from: number | null;
  to: number | null;
}

export class StaleLimitsError extends Error {
  constructor() {
    super('global limits changed since they were read');
  }
}

/**
 * Save global limits in one transaction under the reservation lock. `expectedVersion` must match the
 * version the person read; otherwise nothing changes (StaleLimitsError). A null limit returns a
 * domain or mailbox to the default. Values are validated by the caller and again by the table's checks.
 * Returns only what actually changed, for the activity history.
 */
export async function saveGlobalLimits(
  tx: Transaction,
  input: {
    workspaceId: string;
    userId: string;
    expectedVersion: number;
    workspace?: number;
    domains: { key: string; limit: number | null }[];
    mailboxes: { key: string; limit: number | null }[];
  },
): Promise<{ changes: GlobalLimitChange[]; version: number }> {
  await lockReservations(tx, input.workspaceId);
  await getSendingState(tx, input.workspaceId, 'update');
  const current = await loadGlobalLimits(tx, input.workspaceId);
  if (current.limitsVersion !== input.expectedVersion) throw new StaleLimitsError();
  const changes: GlobalLimitChange[] = [];
  if (input.workspace !== undefined && input.workspace !== current.workspaceDaily) {
    await tx.execute(sql`
      update coldoutbox.workspace_sending set daily_limit = ${input.workspace}, updated_at = now()
       where workspace_id = ${input.workspaceId}`);
    changes.push({ scope: 'workspace', key: input.workspaceId, from: current.workspaceDaily, to: input.workspace });
  }
  const existing = new Map(current.entries.map((e) => [`${e.scope}:${e.key}`, e.dailyLimit]));
  const apply = async (scope: 'domain' | 'mailbox', key: string, limit: number | null) => {
    const before = existing.get(`${scope}:${key}`) ?? null;
    if (before === limit) return;
    if (limit === null)
      await tx.execute(sql`
        delete from coldoutbox.sending_limits
         where workspace_id = ${input.workspaceId} and scope = ${scope} and key = ${key}`);
    else
      await tx.execute(sql`
        insert into coldoutbox.sending_limits (workspace_id, scope, key, daily_limit, updated_by)
        values (${input.workspaceId}, ${scope}, ${key}, ${limit}, ${input.userId})
        on conflict (workspace_id, scope, key)
        do update set daily_limit = excluded.daily_limit, updated_by = excluded.updated_by, updated_at = now()`);
    changes.push({ scope, key, from: before, to: limit });
  };
  for (const d of input.domains) await apply('domain', domainLimitKey(d.key), d.limit);
  for (const m of input.mailboxes) await apply('mailbox', mailboxLimitKey(m.key), m.limit);
  let version = current.limitsVersion;
  if (changes.length > 0) {
    const res = await tx.execute<{ v: string }>(sql`
      update coldoutbox.workspace_sending set limits_version = limits_version + 1, updated_at = now()
       where workspace_id = ${input.workspaceId} returning limits_version::text as v`);
    version = Number(res.rows[0]?.v ?? version + 1);
  }
  return { changes, version };
}

/** The workspace limit without writing anything (for read-only transactions). No row yet: the default. */
export async function workspaceDailyLimit(tx: Transaction, workspaceId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select daily_limit as n from coldoutbox.workspace_sending where workspace_id = ${workspaceId}`);
  return rows.rows[0]?.n ?? GLOBAL_LIMIT_CEILINGS.workspace;
}

/** The workspace's chosen reporting zone, or null (the caller reports in UTC). */
export async function reportingTimeZone(tx: Transaction, workspaceId: string): Promise<string | null> {
  const rows = await tx.execute<{ z: string | null }>(sql`
    select reporting_time_zone as z from coldoutbox.workspace_sending where workspace_id = ${workspaceId}`);
  return rows.rows[0]?.z ?? null;
}

export async function setReportingTimeZone(tx: Transaction, workspaceId: string, timeZone: string): Promise<void> {
  await getSendingState(tx, workspaceId, 'update');
  await tx.execute(sql`
    update coldoutbox.workspace_sending set reporting_time_zone = ${timeZone}, updated_at = now()
     where workspace_id = ${workspaceId}`);
}

// ---------------------------------------------------------------------------
// Rolling usage (the worker's own counting rules, for display)
// ---------------------------------------------------------------------------

export interface RollingScopeUsage {
  used: number;
  /** When the oldest reservations leave the window far enough for one more message under `limit`; null when there is room. */
  nextFreeAt: string | null;
}

export interface RollingUsage {
  workspace: RollingScopeUsage;
  /** By canonical domain key. */
  domains: Map<string, RollingScopeUsage>;
  /** By canonical mailbox address. */
  mailboxes: Map<string, RollingScopeUsage>;
}

/**
 * Reservations in the last 24 hours, counted exactly as the worker counts them (accepted, sent,
 * in-flight, uncertain and refused messages keep their reservation; a message released before it
 * reached the provider has none), grouped by workspace, domain and mailbox address. One query over the
 * reservation index; the window holds at most the workspace ceiling's worth of rows.
 */
export async function rollingUsage(
  tx: Transaction,
  workspaceId: string,
  limits: { workspace: number; domain: (key: string) => number; mailbox: (key: string) => number },
): Promise<RollingUsage> {
  const rows = await tx.execute<{ at: string; email: string; domain: string }>(sql`
    select reserved_at::text as at, lower(sender_email) as email, lower(sender_domain) as domain
      from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and reserved_at > now() - interval '24 hours'
     order by reserved_at desc`);
  const all = rows.rows.map((r) => ({ at: Date.parse(r.at), email: r.email, domain: domainLimitKey(r.domain) }));
  const usage = (times: number[], limit: number): RollingScopeUsage => {
    if (times.length < limit || limit < 0) return { used: times.length, nextFreeAt: null };
    // Newest first: the window has room again when the limit-th newest reservation leaves it.
    const pivot = limit === 0 ? undefined : times[limit - 1];
    return { used: times.length, nextFreeAt: pivot === undefined ? null : new Date(pivot + DAY_MS).toISOString() };
  };
  const group = (key: (r: (typeof all)[number]) => string) => {
    const m = new Map<string, number[]>();
    for (const r of all) {
      const k = key(r);
      const list = m.get(k);
      if (list) list.push(r.at);
      else m.set(k, [r.at]);
    }
    return m;
  };
  const domains = new Map<string, RollingScopeUsage>();
  for (const [k, t] of group((r) => r.domain)) domains.set(k, usage(t, limits.domain(k)));
  const mailboxes = new Map<string, RollingScopeUsage>();
  for (const [k, t] of group((r) => r.email)) mailboxes.set(k, usage(t, limits.mailbox(k)));
  return {
    workspace: usage(
      all.map((r) => r.at),
      limits.workspace,
    ),
    domains,
    mailboxes,
  };
}
