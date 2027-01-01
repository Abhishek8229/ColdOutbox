import { sql } from 'drizzle-orm';
import {
  isAttributionCode,
  parseWebsiteLink,
  suggestedCode,
  withReferenceCode,
  WEBSITE_LINK_MAX,
  type PlainTextMode,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { genuine, genuineMailbox } from './context.ts';

/**
 * Website attribution settings, mailbox codes and cached Simple Analytics
 * counts (final revamp). Every query names the workspace; row security
 * (0036) enforces the same.
 */

export interface AttributionSettingsRow {
  enabled: boolean;
  siteHost: string;
  plainText: PlainTextMode;
  updatedAt: Date;
}

export async function getAttributionSettings(
  tx: Transaction,
  workspaceId: string,
): Promise<AttributionSettingsRow | null> {
  const rows = await tx.execute<{ enabled: boolean; site_host: string; plain_text: PlainTextMode; updated_at: Date }>(
    sql`select enabled, site_host, plain_text, updated_at from coldoutbox.website_attribution
         where workspace_id = ${workspaceId}`,
  );
  const r = rows.rows[0];
  return r
    ? { enabled: r.enabled, siteHost: r.site_host, plainText: r.plain_text, updatedAt: new Date(r.updated_at) }
    : null;
}

export async function saveAttributionSettings(
  tx: Transaction,
  input: { workspaceId: string; enabled: boolean; siteHost: string; plainText: PlainTextMode; userId: string },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.website_attribution (workspace_id, enabled, site_host, plain_text, updated_by)
    values (${input.workspaceId}, ${input.enabled}, ${input.siteHost}, ${input.plainText}, ${input.userId})
    on conflict (workspace_id) do update set enabled = excluded.enabled, site_host = excluded.site_host,
      plain_text = excluded.plain_text, updated_by = excluded.updated_by, updated_at = now()`);
}

export interface AttributionCodeRow {
  mailboxId: string;
  code: string;
  domain: string;
  /** The mailbox's current address, or null when it was removed. */
  email: string | null;
  connected: boolean;
  /** Mailbox-level website attribution: the mailbox's own link (kept when turned off) and whether it is on. */
  url: string | null;
  enabled: boolean;
}

export async function listAttributionCodes(tx: Transaction, workspaceId: string): Promise<AttributionCodeRow[]> {
  const rows = await tx.execute<{
    mailbox_id: string;
    code: string;
    domain: string;
    email: string | null;
    connected: boolean | null;
    url: string | null;
    enabled: boolean;
  }>(sql`
    select c.mailbox_id, c.code, c.domain, m.email, m.status = 'connected' as connected, c.url, c.enabled
      from coldoutbox.mailbox_attribution_codes c
      left join coldoutbox.mailboxes m on m.workspace_id = c.workspace_id and m.id = c.mailbox_id
     where c.workspace_id = ${workspaceId}
     order by c.domain, c.created_at, c.code
     limit 500`);
  return rows.rows.map((r) => ({
    mailboxId: r.mailbox_id,
    code: r.code,
    domain: r.domain,
    email: r.email,
    connected: r.connected ?? false,
    url: r.url,
    enabled: r.enabled,
  }));
}

/**
 * Give every mailbox without a code a stable one: d<n>m<k>, where n numbers
 * the domain in the order its first code was made and k the mailbox within
 * the domain. A code is never reused or renumbered, so removing or reordering
 * mailboxes changes no existing code. Returns how many were made.
 */
export async function ensureAttributionCodes(tx: Transaction, workspaceId: string): Promise<number> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`coldoutbox:attribution:${workspaceId}`}))`);
  const missing = await tx.execute<{ id: string; domain: string }>(sql`
    select m.id, m.domain from coldoutbox.mailboxes m
     where m.workspace_id = ${workspaceId}
       and not exists (select 1 from coldoutbox.mailbox_attribution_codes c
                        where c.workspace_id = m.workspace_id and c.mailbox_id = m.id)
     order by m.domain, m.created_at, m.id
     limit 500`);
  if (missing.rows.length === 0) return 0;
  const existing = await tx.execute<{ code: string; domain: string; created_at: Date }>(sql`
    select code, domain, created_at from coldoutbox.mailbox_attribution_codes
     where workspace_id = ${workspaceId} order by created_at, code`);
  const taken = new Set([
    ...existing.rows.map((r) => r.code),
    ...(await attributionCodeOwners(tx, workspaceId)).keys(),
  ]);
  const domainOrder: string[] = [];
  const perDomain = new Map<string, number>();
  for (const r of existing.rows) {
    if (!domainOrder.includes(r.domain)) domainOrder.push(r.domain);
    perDomain.set(r.domain, (perDomain.get(r.domain) ?? 0) + 1);
  }
  const made: { mailbox_id: string; code: string; domain: string }[] = [];
  for (const m of missing.rows) {
    if (!domainOrder.includes(m.domain)) domainOrder.push(m.domain);
    const d = domainOrder.indexOf(m.domain) + 1;
    let k = (perDomain.get(m.domain) ?? 0) + 1;
    let code = suggestedCode(d, k);
    while (taken.has(code)) code = suggestedCode(d, ++k);
    perDomain.set(m.domain, k);
    taken.add(code);
    made.push({ mailbox_id: m.id, code, domain: m.domain });
  }
  await tx.execute(sql`
    insert into coldoutbox.mailbox_attribution_codes (workspace_id, mailbox_id, code, domain)
    select ${workspaceId}, v.mailbox_id, v.code, v.domain
      from jsonb_to_recordset(${JSON.stringify(made)}::jsonb) as v(mailbox_id uuid, code text, domain text)
    on conflict do nothing`);
  await recordCodeOwners(
    tx,
    workspaceId,
    made.map((m) => ({ code: m.code, mailboxId: m.mailbox_id })),
  );
  return made.length;
}

/** Every code each mailbox has used: visits counted under any of them belong to that mailbox. */
export async function attributionCodeOwners(tx: Transaction, workspaceId: string): Promise<Map<string, string>> {
  const rows = await tx.execute<{ code: string; mailbox_id: string }>(sql`
    select code, mailbox_id from coldoutbox.attribution_code_history where workspace_id = ${workspaceId}`);
  return new Map(rows.rows.map((r) => [r.code, r.mailbox_id]));
}

async function recordCodeOwners(tx: Transaction, workspaceId: string, items: { code: string; mailboxId: string }[]) {
  if (items.length === 0) return;
  await tx.execute(sql`
    insert into coldoutbox.attribution_code_history (workspace_id, code, mailbox_id)
    select ${workspaceId}, v.code, v.mailbox_id
      from jsonb_to_recordset(${JSON.stringify(items.map((i) => ({ code: i.code, mailbox_id: i.mailboxId })))}::jsonb)
           as v(code text, mailbox_id uuid)
    on conflict do nothing`);
}

export type SetCodeResult = 'changed' | 'unchanged' | 'taken' | 'invalid' | 'too_long' | 'not_found';

export async function setAttributionCode(
  tx: Transaction,
  input: { workspaceId: string; mailboxId: string; code: string },
): Promise<SetCodeResult> {
  if (!isAttributionCode(input.code)) return 'invalid';
  const current = await tx.execute<{ code: string; url: string | null }>(sql`
    select code, url from coldoutbox.mailbox_attribution_codes
     where workspace_id = ${input.workspaceId} and mailbox_id = ${input.mailboxId} for update`);
  const row = current.rows[0];
  if (!row) return 'not_found';
  if (row.code === input.code) return 'unchanged';
  const clash = await tx.execute(sql`
    select 1 from coldoutbox.mailbox_attribution_codes
     where workspace_id = ${input.workspaceId} and code = ${input.code}`);
  if (clash.rows.length > 0) return 'taken';
  // A code another mailbox used keeps its past visits there, so it cannot move here.
  const owner = (await attributionCodeOwners(tx, input.workspaceId)).get(input.code);
  if (owner && owner !== input.mailboxId) return 'taken';
  await recordCodeOwners(tx, input.workspaceId, [{ code: input.code, mailboxId: input.mailboxId }]);
  // The mailbox's website link carries the code: it changes with it, so there is one source of truth.
  const url = row.url ? withReferenceCode(row.url, input.code) : null;
  if (url && url.length > WEBSITE_LINK_MAX) return 'too_long';
  await tx.execute(sql`
    update coldoutbox.mailbox_attribution_codes set code = ${input.code}, url = ${url}, updated_at = now()
     where workspace_id = ${input.workspaceId} and mailbox_id = ${input.mailboxId}`);
  return 'changed';
}

/** The website links campaigns may use: each turned-on mailbox's own link, and the websites they point to. */
export interface MailboxWebsiteLinks {
  links: Map<string, string>;
  hosts: Set<string>;
}

export async function mailboxWebsiteLinks(tx: Transaction, workspaceId: string): Promise<MailboxWebsiteLinks> {
  // Once the workspace names a website, a link to any other site (for example an earlier one) is not used.
  const site = (await getAttributionSettings(tx, workspaceId))?.siteHost ?? null;
  const rows = await tx.execute<{ mailbox_id: string; url: string }>(sql`
    select mailbox_id, url from coldoutbox.mailbox_attribution_codes
     where workspace_id = ${workspaceId} and enabled and url is not null`);
  const links = new Map<string, string>();
  const hosts = new Set<string>();
  for (const r of rows.rows) {
    // Stored links were checked when saved; one that no longer passes the rules is never used.
    const parsed = parseWebsiteLink(r.url, site);
    if (!parsed.ok || parsed.url !== r.url) continue;
    links.set(r.mailbox_id, r.url);
    hosts.add(parsed.host);
  }
  return { links, hosts };
}

export type SetWebsiteLinkResult =
  { kind: 'saved' | 'unchanged' } | { kind: 'not_found' } | { kind: 'taken'; email: string | null };

/**
 * Turn on a mailbox's website link (already checked with parseWebsiteLink). Its code becomes the
 * mailbox's code, unique in the workspace, so visits per code always mean one mailbox.
 */
export async function setMailboxWebsiteLink(
  tx: Transaction,
  input: { workspaceId: string; mailboxId: string; url: string; code: string },
): Promise<SetWebsiteLinkResult> {
  if (!isAttributionCode(input.code)) return { kind: 'not_found' };
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`coldoutbox:attribution:${input.workspaceId}`}))`);
  const mailbox = await tx.execute<{ domain: string }>(sql`
    select domain from coldoutbox.mailboxes where workspace_id = ${input.workspaceId} and id = ${input.mailboxId}`);
  const domain = mailbox.rows[0]?.domain;
  if (!domain) return { kind: 'not_found' };
  const clash = await tx.execute<{ email: string | null }>(sql`
    select m.email from coldoutbox.mailbox_attribution_codes c
      left join coldoutbox.mailboxes m on m.workspace_id = c.workspace_id and m.id = c.mailbox_id
     where c.workspace_id = ${input.workspaceId} and c.code = ${input.code} and c.mailbox_id <> ${input.mailboxId}`);
  if (clash.rows.length > 0) return { kind: 'taken', email: clash.rows[0]?.email ?? null };
  const owner = (await attributionCodeOwners(tx, input.workspaceId)).get(input.code);
  if (owner && owner !== input.mailboxId) return { kind: 'taken', email: null };
  await recordCodeOwners(tx, input.workspaceId, [{ code: input.code, mailboxId: input.mailboxId }]);
  const before = await tx.execute<{ url: string | null; enabled: boolean }>(sql`
    select url, enabled from coldoutbox.mailbox_attribution_codes
     where workspace_id = ${input.workspaceId} and mailbox_id = ${input.mailboxId} for update`);
  const prev = before.rows[0];
  if (prev && prev.enabled && prev.url === input.url) return { kind: 'unchanged' };
  await tx.execute(sql`
    insert into coldoutbox.mailbox_attribution_codes (workspace_id, mailbox_id, code, domain, url, enabled)
    values (${input.workspaceId}, ${input.mailboxId}, ${input.code}, ${domain}, ${input.url}, true)
    on conflict (workspace_id, mailbox_id) do update
      set code = excluded.code, url = excluded.url, enabled = true, updated_at = now()`);
  return { kind: 'saved' };
}

/** Turn a mailbox's website link off. The link is kept so it can be turned on again; the mailbox stays connected. */
export async function disableMailboxWebsiteLink(
  tx: Transaction,
  input: { workspaceId: string; mailboxId: string },
): Promise<boolean> {
  const r = await tx.execute(sql`
    update coldoutbox.mailbox_attribution_codes set enabled = false, updated_at = now()
     where workspace_id = ${input.workspaceId} and mailbox_id = ${input.mailboxId} and enabled`);
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Simple Analytics
// ---------------------------------------------------------------------------

export interface AnalyticsConnectionRow {
  hostname: string;
  keyId: string | null;
  sealed: Buffer | null;
  events: string[];
  simulated: boolean;
  lastStatus: string | null;
  lastAttemptAt: Date | null;
  lastSyncedAt: Date | null;
  syncedFrom: string | null;
  syncedTo: string | null;
  connectedAt: Date;
  connectedByName: string | null;
}

export async function getAnalyticsConnection(
  tx: Transaction,
  workspaceId: string,
  options: { lock?: boolean } = {},
): Promise<AnalyticsConnectionRow | null> {
  const rows = await tx.execute<{
    hostname: string;
    key_id: string | null;
    sealed: Buffer | null;
    events: string[];
    simulated: boolean;
    last_status: string | null;
    last_attempt_at: Date | null;
    last_synced_at: Date | null;
    synced_from: string | null;
    synced_to: string | null;
    connected_at: Date;
    connected_by_name: string | null;
  }>(sql`
    select a.hostname, a.key_id, a.sealed, a.events, a.simulated, a.last_status, a.last_attempt_at, a.last_synced_at,
           to_char(a.synced_from, 'YYYY-MM-DD') as synced_from, to_char(a.synced_to, 'YYYY-MM-DD') as synced_to,
           a.connected_at, (select u.display_name from coldoutbox.users u where u.id = a.connected_by) as connected_by_name
      from coldoutbox.analytics_connections a
     where a.workspace_id = ${workspaceId} and ${genuine(sql`a.simulated`)} ${options.lock ? sql`for update of a` : sql``}`);
  const r = rows.rows[0];
  if (!r) return null;
  const date = (v: Date | null) => (v ? new Date(v) : null);
  return {
    hostname: r.hostname,
    keyId: r.key_id,
    sealed: r.sealed,
    events: r.events,
    simulated: r.simulated,
    lastStatus: r.last_status,
    lastAttemptAt: date(r.last_attempt_at),
    lastSyncedAt: date(r.last_synced_at),
    syncedFrom: r.synced_from,
    syncedTo: r.synced_to,
    connectedAt: new Date(r.connected_at),
    connectedByName: r.connected_by_name,
  };
}

export async function saveAnalyticsConnection(
  tx: Transaction,
  input: {
    workspaceId: string;
    hostname: string;
    keyId: string | null;
    sealed: Buffer | null;
    events: string[];
    simulated: boolean;
    userId: string;
    /** A new key or website starts the cache again. */
    reset: boolean;
  },
): Promise<void> {
  if (input.reset) await deleteAnalyticsConnection(tx, input.workspaceId);
  // A connection of the other kind (simulated or real) is replaced, never reused with the new key's readings.
  await tx.execute(sql`
    delete from coldoutbox.analytics_connections
     where workspace_id = ${input.workspaceId} and simulated <> ${input.simulated}`);
  await tx.execute(sql`
    insert into coldoutbox.analytics_connections
      (workspace_id, provider, hostname, key_id, sealed, events, simulated, connected_by)
    values (${input.workspaceId}, 'simple_analytics', ${input.hostname}, ${input.keyId}, ${input.sealed},
            ${sql.param(input.events)}::text[], ${input.simulated}, ${input.userId})
    on conflict (workspace_id) do update set events = excluded.events`);
}

export async function deleteAnalyticsConnection(tx: Transaction, workspaceId: string): Promise<boolean> {
  const res = await tx.execute(sql`delete from coldoutbox.analytics_connections where workspace_id = ${workspaceId}`);
  return (res.rowCount ?? 0) > 0;
}

export async function markAnalyticsAttempt(tx: Transaction, workspaceId: string): Promise<void> {
  await tx.execute(sql`update coldoutbox.analytics_connections set last_attempt_at = now()
    where workspace_id = ${workspaceId}`);
}

export async function setAnalyticsStatus(tx: Transaction, workspaceId: string, status: string): Promise<void> {
  await tx.execute(sql`update coldoutbox.analytics_connections set last_status = ${status}
    where workspace_id = ${workspaceId}`);
}

/**
 * Refuse a manual refresh for `seconds` from now when the provider asks for a longer wait than the usual
 * interval of `intervalSeconds`, by moving the recorded attempt forward.
 */
export async function holdAnalyticsRefresh(
  tx: Transaction,
  workspaceId: string,
  seconds: number,
  intervalSeconds: number,
): Promise<void> {
  if (seconds <= intervalSeconds) return;
  await tx.execute(sql`update coldoutbox.analytics_connections
    set last_attempt_at = now() + make_interval(secs => ${seconds - intervalSeconds})
    where workspace_id = ${workspaceId}`);
}

export interface AnalyticsSnapshot {
  /**
   * The first and last day the reading covers; a day in between without a row had no recorded visits.
   * `from` is null when the provider returned no day at all for the whole website.
   */
  from: string | null;
  to: string;
  daily: { ref: string; day: string; pageviews: number; visitors: number }[];
  events: { periodDays: 7 | 14 | 30 | 90; ref: string; event: string; total: number }[];
}

/** Mailboxes with at least one code that existed at the last reading, so its visits were asked for. */
export async function mailboxesWithReadCodes(tx: Transaction, workspaceId: string): Promise<Set<string>> {
  const rows = await tx.execute<{ mailbox_id: string }>(sql`
    select distinct h.mailbox_id from coldoutbox.attribution_code_history h
      join coldoutbox.analytics_connections a on a.workspace_id = h.workspace_id
     where h.workspace_id = ${workspaceId} and h.first_used_at <= a.last_synced_at and ${genuine(sql`a.simulated`)}`);
  return new Set(rows.rows.map((r) => r.mailbox_id));
}

/** Replace the cached counts with a complete new reading, in one transaction. */
export async function storeAnalyticsSnapshot(
  tx: Transaction,
  workspaceId: string,
  s: AnalyticsSnapshot,
): Promise<void> {
  await tx.execute(sql`delete from coldoutbox.analytics_daily where workspace_id = ${workspaceId}`);
  await tx.execute(sql`delete from coldoutbox.analytics_events where workspace_id = ${workspaceId}`);
  for (let i = 0; i < s.daily.length; i += 2000) {
    await tx.execute(sql`
      insert into coldoutbox.analytics_daily (workspace_id, ref, day, pageviews, visitors)
      select ${workspaceId}, v.ref, v.day, v.pageviews, v.visitors
        from jsonb_to_recordset(${JSON.stringify(s.daily.slice(i, i + 2000))}::jsonb)
             as v(ref text, day date, pageviews integer, visitors integer)
      on conflict do nothing`);
  }
  if (s.events.length > 0) {
    await tx.execute(sql`
      insert into coldoutbox.analytics_events (workspace_id, period_days, ref, event, total)
      select ${workspaceId}, v."periodDays", v.ref, v.event, v.total
        from jsonb_to_recordset(${JSON.stringify(s.events)}::jsonb)
             as v("periodDays" smallint, ref text, event text, total integer)
      on conflict do nothing`);
  }
  await tx.execute(sql`
    update coldoutbox.analytics_connections
       set last_status = 'ok', last_synced_at = now(), synced_from = ${s.from}::date, synced_to = ${s.to}::date
     where workspace_id = ${workspaceId}`);
}

export interface RefTotals {
  ref: string;
  pageviews: number;
  visitors: number;
}

/** Totals per code between two dates (inclusive), from the cache. */
export async function analyticsTotals(
  tx: Transaction,
  workspaceId: string,
  from: string,
  to: string,
): Promise<RefTotals[]> {
  const rows = await tx.execute<{ ref: string; pageviews: number; visitors: number }>(sql`
    select ref, sum(pageviews)::int as pageviews, sum(visitors)::int as visitors
      from coldoutbox.analytics_daily
     where workspace_id = ${workspaceId} and day between ${from}::date and ${to}::date
     group by ref`);
  return rows.rows;
}

export async function analyticsDailySeries(
  tx: Transaction,
  workspaceId: string,
  from: string,
  to: string,
): Promise<{ ref: string; day: string; pageviews: number }[]> {
  const rows = await tx.execute<{ ref: string; day: string; pageviews: number }>(sql`
    select ref, to_char(day, 'YYYY-MM-DD') as day, pageviews from coldoutbox.analytics_daily
     where workspace_id = ${workspaceId} and day between ${from}::date and ${to}::date
     order by day`);
  return rows.rows;
}

export async function analyticsEventTotals(
  tx: Transaction,
  workspaceId: string,
  periodDays: number,
): Promise<{ ref: string; event: string; total: number }[]> {
  const rows = await tx.execute<{ ref: string; event: string; total: number }>(sql`
    select ref, event, total from coldoutbox.analytics_events
     where workspace_id = ${workspaceId} and period_days = ${periodDays}`);
  return rows.rows;
}

// ---------------------------------------------------------------------------
// Mailbox and domain performance (Results)
// ---------------------------------------------------------------------------

export interface MailboxOutcomeRow {
  mailboxId: string;
  /** Permanent delivery failures reported back to the mailbox in the period. */
  bounces: number;
  /** One-click opt-outs used in the period, for messages this mailbox sent. */
  optOuts: number;
}

export async function mailboxOutcomes(
  tx: Transaction,
  input: { workspaceId: string; from: string; to: string },
): Promise<MailboxOutcomeRow[]> {
  const rows = await tx.execute<{ mailbox_id: string; bounces: number; opt_outs: number }>(sql`
    with b as (
      select mailbox_id, count(*)::int as n from coldoutbox.recipient_events
       where workspace_id = ${input.workspaceId} and kind = 'delivery_failure' and category = 'permanent'
         and occurred_at >= ${input.from}::timestamptz and occurred_at < ${input.to}::timestamptz
         and ${genuineMailbox(sql`recipient_events.mailbox_id`)}
       group by mailbox_id
    ), o as (
      select i.mailbox_id, count(*)::int as n from coldoutbox.opt_out_tokens t
        join coldoutbox.send_intents i on i.workspace_id = t.workspace_id and i.id = t.intent_id
       where t.workspace_id = ${input.workspaceId} and t.used_at >= ${input.from}::timestamptz
         and t.used_at < ${input.to}::timestamptz and ${genuine(sql`i.simulated`)}
       group by i.mailbox_id
    )
    select coalesce(b.mailbox_id, o.mailbox_id) as mailbox_id, coalesce(b.n, 0) as bounces, coalesce(o.n, 0) as opt_outs
      from b full join o on o.mailbox_id = b.mailbox_id`);
  return rows.rows.map((r) => ({ mailboxId: r.mailbox_id, bounces: r.bounces, optOuts: r.opt_outs }));
}

export interface LatestPlacementRow {
  mailboxId: string;
  folder: string | null;
  observedOn: string | null;
  createdAt: string;
}

/** The newest manual placement test of each mailbox, observed or not. */
export async function latestPlacementTests(tx: Transaction, workspaceId: string): Promise<LatestPlacementRow[]> {
  const rows = await tx.execute<{
    mailbox_id: string;
    folder: string | null;
    observed_on: string | null;
    created_at: string;
  }>(sql`
    select distinct on (mailbox_id) mailbox_id, observed_folder as folder,
           to_char(observed_on, 'YYYY-MM-DD') as observed_on, created_at::text as created_at
      from coldoutbox.placement_tests where workspace_id = ${workspaceId}
        and ${genuineMailbox(sql`placement_tests.mailbox_id`)}
     order by mailbox_id, created_at desc`);
  return rows.rows.map((r) => ({
    mailboxId: r.mailbox_id,
    folder: r.folder,
    observedOn: r.observed_on,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}
