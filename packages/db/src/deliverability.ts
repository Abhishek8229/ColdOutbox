import { sql } from 'drizzle-orm';
import { fromDrizzle, type PgBoss } from 'pg-boss';
import type { CheckResult, MailProvider } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { textArray } from './leads.ts';
import { BLOCKLIST_QUEUE, SENDER_DOMAIN_QUEUE, type WorkspaceJobData } from './queue.ts';

/**
 * Sending domains (S04, 1.03 and 2.05): the domains of a workspace's connected
 * mailboxes, with their latest DNS health and blocklist results, and the
 * workspace's own blocklist monitoring account. Callers run inside
 * withDbContext() with the workspace set.
 */

export interface SenderDomainRow {
  domain: string;
  providers: MailProvider[];
  mailboxes: number;
  dkimSelectors: string[];
  health: CheckResult[] | null;
  healthMethod: 'dns' | 'fixture' | 'none' | null;
  healthCheckedAt: Date | null;
  healthRequestedAt: Date | null;
  blocklistState: string | null;
  blocklistListed: string[];
  blocklistCheckedAt: Date | null;
  blocklistFetchedAt: Date | null;
  blocklistSimulated: boolean;
}

/** Every domain with a mailbox that is not disconnected, with whatever results exist for it. */
export async function listSenderDomains(tx: Transaction, workspaceId: string): Promise<SenderDomainRow[]> {
  const rows = await tx.execute<{
    domain: string;
    providers: MailProvider[];
    mailboxes: number;
    dkim_selectors: string[] | null;
    health: CheckResult[] | null;
    health_method: SenderDomainRow['healthMethod'];
    health_checked_at: Date | null;
    health_requested_at: Date | null;
    blocklist_state: string | null;
    blocklist_listed: string[] | null;
    blocklist_checked_at: Date | null;
    blocklist_fetched_at: Date | null;
    blocklist_simulated: boolean | null;
  }>(sql`
    select m.domain, array_agg(distinct m.provider) as providers, count(*)::int as mailboxes,
           d.dkim_selectors, d.health, d.health_method, d.health_checked_at, d.health_requested_at,
           d.blocklist_state, d.blocklist_listed, d.blocklist_checked_at, d.blocklist_fetched_at, d.blocklist_simulated
      from coldoutbox.mailboxes m
      left join coldoutbox.sender_domains d on d.workspace_id = m.workspace_id and d.domain = m.domain
     where m.workspace_id = ${workspaceId} and m.status <> 'disconnected'
     group by m.domain, d.dkim_selectors, d.health, d.health_method, d.health_checked_at, d.health_requested_at,
              d.blocklist_state, d.blocklist_listed, d.blocklist_checked_at, d.blocklist_fetched_at, d.blocklist_simulated
     order by m.domain`);
  const date = (v: Date | null) => (v ? new Date(v) : null);
  return rows.rows.map((r) => ({
    domain: r.domain,
    providers: r.providers,
    mailboxes: r.mailboxes,
    dkimSelectors: r.dkim_selectors ?? [],
    health: r.health,
    healthMethod: r.health_method,
    healthCheckedAt: date(r.health_checked_at),
    healthRequestedAt: date(r.health_requested_at),
    blocklistState: r.blocklist_state,
    blocklistListed: r.blocklist_listed ?? [],
    blocklistCheckedAt: date(r.blocklist_checked_at),
    blocklistFetchedAt: date(r.blocklist_fetched_at),
    blocklistSimulated: r.blocklist_simulated ?? false,
  }));
}

/**
 * A check handles a bounded number of domains. Taking those checked longest ago (never checked first) means
 * every domain gets a dated result over successive checks. The sort is stable, so ties stay alphabetical.
 */
export function leastRecentlyChecked<T>(items: readonly T[], at: (item: T) => Date | null | undefined): T[] {
  return [...items].sort((a, b) => (at(a)?.getTime() ?? 0) - (at(b)?.getTime() ?? 0));
}

/** Domains whose health was never checked, or is older than `hours`. */
export async function senderDomainsDue(tx: Transaction, workspaceId: string, hours: number): Promise<number> {
  const [row] = (
    await tx.execute<{ n: number }>(sql`
      select count(distinct m.domain)::int as n from coldoutbox.mailboxes m
        left join coldoutbox.sender_domains d on d.workspace_id = m.workspace_id and d.domain = m.domain
       where m.workspace_id = ${workspaceId} and m.status <> 'disconnected'
         and (d.health_checked_at is null or d.health_checked_at < now() - make_interval(hours => ${hours}))`)
  ).rows;
  return row?.n ?? 0;
}

export async function markHealthRequested(tx: Transaction, workspaceId: string, domains: string[]): Promise<void> {
  if (domains.length === 0) return;
  await tx.execute(sql`
    insert into coldoutbox.sender_domains (workspace_id, domain, health_requested_at)
    select ${workspaceId}, d, now() from unnest(${textArray(domains)}) d
    on conflict (workspace_id, domain) do update set health_requested_at = now(), updated_at = now()`);
}

export async function saveDomainHealth(
  tx: Transaction,
  workspaceId: string,
  domain: string,
  health: CheckResult[],
  method: 'dns' | 'fixture' | 'none',
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.sender_domains (workspace_id, domain, health, health_method, health_checked_at)
    values (${workspaceId}, ${domain}, ${JSON.stringify(health)}::jsonb, ${method}, now())
    on conflict (workspace_id, domain) do update set
      health = excluded.health, health_method = excluded.health_method,
      health_checked_at = excluded.health_checked_at, updated_at = now()`);
}

export async function setDkimSelectors(
  tx: Transaction,
  workspaceId: string,
  domain: string,
  selectors: string[],
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.sender_domains (workspace_id, domain, dkim_selectors)
    values (${workspaceId}, ${domain}, ${textArray(selectors)})
    on conflict (workspace_id, domain) do update set dkim_selectors = excluded.dkim_selectors, updated_at = now()`);
}

export interface BlocklistSave {
  domain: string;
  state: string;
  listed: string[];
  checkedAt: Date | null;
  simulated: boolean;
}

/** Save the latest blocklist reading. An error keeps the previous listing and its date. */
export async function saveBlocklist(tx: Transaction, workspaceId: string, r: BlocklistSave): Promise<void> {
  const keep = r.state === 'error';
  await tx.execute(sql`
    insert into coldoutbox.sender_domains
      (workspace_id, domain, blocklist_state, blocklist_listed, blocklist_checked_at, blocklist_fetched_at, blocklist_simulated)
    values (${workspaceId}, ${r.domain}, ${r.state}, ${JSON.stringify(r.listed)}::jsonb, ${r.checkedAt}, now(), ${r.simulated})
    on conflict (workspace_id, domain) do update set
      blocklist_state = excluded.blocklist_state,
      blocklist_listed = case when ${keep} then coldoutbox.sender_domains.blocklist_listed else excluded.blocklist_listed end,
      blocklist_checked_at = case when ${keep} then coldoutbox.sender_domains.blocklist_checked_at else excluded.blocklist_checked_at end,
      blocklist_fetched_at = excluded.blocklist_fetched_at,
      blocklist_simulated = excluded.blocklist_simulated,
      updated_at = now()`);
}

export async function enqueueSenderDomainChecks(tx: Transaction, boss: PgBoss, workspaceId: string): Promise<boolean> {
  const data: WorkspaceJobData = { workspaceId };
  const id = await boss.send(SENDER_DOMAIN_QUEUE, data, { db: fromDrizzle(tx, sql), singletonKey: workspaceId });
  return id !== null;
}

export async function enqueueBlocklistRefresh(tx: Transaction, boss: PgBoss, workspaceId: string): Promise<boolean> {
  const data: WorkspaceJobData = { workspaceId };
  const id = await boss.send(BLOCKLIST_QUEUE, data, { db: fromDrizzle(tx, sql), singletonKey: workspaceId });
  return id !== null;
}

// ---------------------------------------------------------------------------
// The workspace's own blocklist monitoring account
// ---------------------------------------------------------------------------

export interface IntegrationRow {
  keyId: string;
  sealed: Buffer;
  configuredAt: Date;
  configuredByName: string | null;
  lastStatus: string | null;
  lastCheckedAt: Date | null;
}

export async function getIntegration(
  tx: Transaction,
  workspaceId: string,
  provider: 'hetrixtools',
): Promise<IntegrationRow | null> {
  const rows = await tx.execute<{
    key_id: string;
    sealed: Buffer;
    configured_at: Date;
    configured_by_name: string | null;
    last_status: string | null;
    last_checked_at: Date | null;
  }>(sql`
    select i.key_id, i.sealed, i.configured_at, u.display_name as configured_by_name, i.last_status, i.last_checked_at
      from coldoutbox.workspace_integrations i left join coldoutbox.users u on u.id = i.configured_by
     where i.workspace_id = ${workspaceId} and i.provider = ${provider}`);
  const r = rows.rows[0];
  if (!r) return null;
  return {
    keyId: r.key_id,
    sealed: r.sealed,
    configuredAt: new Date(r.configured_at),
    configuredByName: r.configured_by_name,
    lastStatus: r.last_status,
    lastCheckedAt: r.last_checked_at ? new Date(r.last_checked_at) : null,
  };
}

export async function saveIntegration(
  tx: Transaction,
  input: { workspaceId: string; provider: 'hetrixtools'; keyId: string; sealed: Buffer; userId: string },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.workspace_integrations (workspace_id, provider, key_id, sealed, configured_by)
    values (${input.workspaceId}, ${input.provider}, ${input.keyId}, ${input.sealed}, ${input.userId})
    on conflict (workspace_id, provider) do update set
      key_id = excluded.key_id, sealed = excluded.sealed, configured_by = excluded.configured_by,
      configured_at = now(), last_status = null, last_checked_at = null`);
}

export async function deleteIntegration(
  tx: Transaction,
  workspaceId: string,
  provider: 'hetrixtools',
): Promise<boolean> {
  const res = await tx.execute(sql`
    delete from coldoutbox.workspace_integrations where workspace_id = ${workspaceId} and provider = ${provider}`);
  return (res.rowCount ?? 0) > 0;
}

export async function setIntegrationStatus(
  tx: Transaction,
  workspaceId: string,
  provider: 'hetrixtools',
  status: string,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.workspace_integrations set last_status = ${status}, last_checked_at = now()
     where workspace_id = ${workspaceId} and provider = ${provider}`);
}
