import { sql } from 'drizzle-orm';
import { fromDrizzle, type PgBoss } from 'pg-boss';
import type { DomainCheck } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { genuine } from './context.ts';
import { DOMAIN_CHECK_QUEUE, type DomainCheckJobData } from './queue.ts';

/**
 * Domain check storage. One row per workspace and email domain, refreshed when
 * it expires. Callers run inside withDbContext() with the workspace set.
 */

export interface DueDomain {
  domain: string;
  leads: number;
}

/** Email domains of active leads with no check yet or an expired one, most used first. */
export async function domainsDue(tx: Transaction, workspaceId: string, limit: number): Promise<DueDomain[]> {
  const rows = await tx.execute<{ domain: string; leads: number }>(sql`
    select l.email_domain as domain, count(*)::int as leads
      from coldoutbox.leads l
      left join coldoutbox.domain_checks d on d.workspace_id = l.workspace_id and d.domain = l.email_domain
     where l.workspace_id = ${workspaceId} and l.archived_at is null
       and (d.domain is null or d.expires_at <= now() or not ${genuine(sql`d.method = 'fixture'`)})
     group by l.email_domain
     order by count(*) desc, l.email_domain
     limit ${limit}`);
  return rows.rows;
}

export async function countDomainsDue(tx: Transaction, workspaceId: string): Promise<number> {
  const [row] = (
    await tx.execute<{ n: number }>(sql`
      select count(distinct l.email_domain)::int as n
        from coldoutbox.leads l
        left join coldoutbox.domain_checks d on d.workspace_id = l.workspace_id and d.domain = l.email_domain
       where l.workspace_id = ${workspaceId} and l.archived_at is null
         and (d.domain is null or d.expires_at <= now() or not ${genuine(sql`d.method = 'fixture'`)})`)
  ).rows;
  return row?.n ?? 0;
}

/** Save results. A failed lookup counts its attempts so retries back off. */
export async function saveDomainChecks(
  tx: Transaction,
  workspaceId: string,
  results: { domain: string; check: DomainCheck; method: 'dns' | 'fixture' | 'none' }[],
): Promise<void> {
  if (results.length === 0) return;
  const payload = JSON.stringify(
    results.map((r) => ({
      domain: r.domain,
      domain_state: r.check.domainState,
      mail_route: r.check.mailRoute,
      mx_hosts: r.check.mxHosts,
      failure: r.check.failure,
      method: r.method,
      ttl_hours: r.check.ttlHours,
    })),
  );
  await tx.execute(sql`
    insert into coldoutbox.domain_checks
      (workspace_id, domain, domain_state, mail_route, mx_hosts, failure, method, attempts, checked_at, expires_at)
    select ${workspaceId}, v.domain, v.domain_state, v.mail_route, v.mx_hosts, v.failure, v.method, 1, now(),
           now() + make_interval(hours => v.ttl_hours)
      from jsonb_to_recordset(${payload}::jsonb)
           as v(domain text, domain_state text, mail_route text, mx_hosts jsonb, failure text, method text, ttl_hours int)
    on conflict (workspace_id, domain) do update set
      domain_state = excluded.domain_state,
      mail_route = excluded.mail_route,
      mx_hosts = excluded.mx_hosts,
      failure = excluded.failure,
      method = excluded.method,
      attempts = case when excluded.failure is null then 1 else coldoutbox.domain_checks.attempts + 1 end,
      checked_at = excluded.checked_at,
      expires_at = excluded.expires_at`);
}

/** Attempts so far for domains about to be checked again, for backoff. */
export async function domainAttempts(
  tx: Transaction,
  workspaceId: string,
  domains: string[],
): Promise<Map<string, number>> {
  if (domains.length === 0) return new Map();
  const rows = await tx.execute<{ domain: string; attempts: number }>(sql`
    select domain, attempts from coldoutbox.domain_checks
     where workspace_id = ${workspaceId} and domain = any(${sql.param(domains)}::text[]) and failure is not null`);
  return new Map(rows.rows.map((r) => [r.domain, r.attempts]));
}

/** Queue checks for a workspace. At most one queued and one running per workspace (stately queue). */
export async function enqueueDomainChecks(
  tx: Transaction,
  boss: PgBoss,
  workspaceId: string,
  options: { startAfterSeconds?: number } = {},
): Promise<boolean> {
  const data: DomainCheckJobData = { workspaceId };
  const id = await boss.send(DOMAIN_CHECK_QUEUE, data, {
    db: fromDrizzle(tx, sql),
    singletonKey: workspaceId,
    ...(options.startAfterSeconds ? { startAfter: options.startAfterSeconds } : {}),
  });
  return id !== null;
}

export interface DomainSummary {
  checkedDomains: number;
  dueDomains: number;
  lastCheckedAt: string | null;
}

export async function domainSummary(tx: Transaction, workspaceId: string): Promise<DomainSummary> {
  const [row] = (
    await tx.execute<{ checked: number; last: string | null }>(sql`
      select count(*)::int as checked, max(checked_at)::text as last
        from coldoutbox.domain_checks where workspace_id = ${workspaceId}`)
  ).rows;
  return {
    checkedDomains: row?.checked ?? 0,
    dueDomains: await countDomainsDue(tx, workspaceId),
    lastCheckedAt: row?.last ?? null,
  };
}
