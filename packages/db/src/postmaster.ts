import { sql } from 'drizzle-orm';
import { fromDrizzle, type PgBoss } from 'pg-boss';
import type { IsoDay, PostmasterConnectionReason, PostmasterDomainState, PostmasterPoint } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { genuine } from './context.ts';
import { textArray } from './leads.ts';
import { POSTMASTER_QUEUE, type WorkspaceJobData } from './queue.ts';

/**
 * Google Postmaster Tools (S10, 2.06): the workspace's read-only Google
 * authorization, what each read of a sending domain found, and the daily
 * values Google reported. Callers run inside withDbContext() with the
 * workspace set, except consumePostmasterAttempt (state hash context).
 */

const date = (v: Date | string | null) => (v ? new Date(v) : null);

// ---------------------------------------------------------------------------
// Consent attempts
// ---------------------------------------------------------------------------

export interface PostmasterAttemptRow {
  id: string;
  workspaceId: string;
  userId: string;
  bindingHash: string;
  verifierSealed: Buffer;
  redirectUri: string;
  expiresAt: Date;
}

export async function createPostmasterAttempt(
  tx: Transaction,
  input: {
    id: string;
    workspaceId: string;
    userId: string;
    stateHash: string;
    bindingHash: string;
    verifierSealed: Buffer;
    redirectUri: string;
    ttlSeconds: number;
  },
): Promise<void> {
  await tx.execute(sql`
    delete from coldoutbox.postmaster_connect_attempts
     where workspace_id = ${input.workspaceId} and expires_at < now() - interval '1 day'`);
  await tx.execute(sql`
    insert into coldoutbox.postmaster_connect_attempts
      (id, workspace_id, user_id, state_hash, binding_hash, verifier_sealed, redirect_uri, expires_at)
    values (${input.id}, ${input.workspaceId}, ${input.userId}, ${input.stateHash}, ${input.bindingHash},
            ${input.verifierSealed}, ${input.redirectUri}, now() + make_interval(secs => ${input.ttlSeconds}))`);
}

/** Spend the attempt with this state, once. Runs with only the state hash as context. */
export async function consumePostmasterAttempt(
  tx: Transaction,
  stateHash: string,
): Promise<{ kind: 'consumed'; attempt: PostmasterAttemptRow } | { kind: 'replayed' | 'unknown' }> {
  const spent = await tx.execute<{
    id: string;
    workspace_id: string;
    user_id: string;
    binding_hash: string;
    verifier_sealed: Buffer;
    redirect_uri: string;
    expires_at: Date;
  }>(sql`
    update coldoutbox.postmaster_connect_attempts set consumed_at = now()
     where state_hash = ${stateHash} and consumed_at is null
    returning id, workspace_id, user_id, binding_hash, verifier_sealed, redirect_uri, expires_at`);
  const r = spent.rows[0];
  if (r)
    return {
      kind: 'consumed',
      attempt: {
        id: r.id,
        workspaceId: r.workspace_id,
        userId: r.user_id,
        bindingHash: r.binding_hash,
        verifierSealed: r.verifier_sealed,
        redirectUri: r.redirect_uri,
        expiresAt: new Date(r.expires_at),
      },
    };
  const seen = await tx.execute(
    sql`select 1 from coldoutbox.postmaster_connect_attempts where state_hash = ${stateHash}`,
  );
  return { kind: seen.rows.length > 0 ? 'replayed' : 'unknown' };
}

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

export interface PostmasterConnectionRow {
  workspaceId: string;
  accountEmail: string;
  accountSubjectHash: string;
  grantedScopes: string[];
  keyId: string | null;
  sealed: Buffer | null;
  status: 'connected' | 'needs_reconnect';
  statusReason: PostmasterConnectionReason | null;
  simulated: boolean;
  connectedBy: string;
  connectedByName: string | null;
  connectedAt: Date;
  statusChangedAt: Date;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  lastErrorAt: Date | null;
  refreshRequestedAt: Date | null;
  retryAfter: Date | null;
}

export async function getPostmasterConnection(
  tx: Transaction,
  workspaceId: string,
  options: { lock?: boolean } = {},
): Promise<PostmasterConnectionRow | null> {
  const rows = await tx.execute<{
    workspace_id: string;
    account_email: string;
    account_subject_hash: string;
    granted_scopes: string[];
    key_id: string | null;
    sealed: Buffer | null;
    status: PostmasterConnectionRow['status'];
    status_reason: PostmasterConnectionReason | null;
    simulated: boolean;
    connected_by: string;
    connected_by_name: string | null;
    connected_at: Date;
    status_changed_at: Date;
    last_attempt_at: Date | null;
    last_success_at: Date | null;
    last_error: string | null;
    last_error_at: Date | null;
    refresh_requested_at: Date | null;
    retry_after: Date | null;
  }>(sql`
    select c.*, u.display_name as connected_by_name
      from coldoutbox.postmaster_connections c left join coldoutbox.users u on u.id = c.connected_by
     where c.workspace_id = ${workspaceId} and ${genuine(sql`c.simulated`)}
     ${options.lock ? sql`for update of c` : sql``}`);
  const r = rows.rows[0];
  if (!r) return null;
  return {
    workspaceId: r.workspace_id,
    accountEmail: r.account_email,
    accountSubjectHash: r.account_subject_hash,
    grantedScopes: r.granted_scopes,
    keyId: r.key_id,
    sealed: r.sealed,
    status: r.status,
    statusReason: r.status_reason,
    simulated: r.simulated,
    connectedBy: r.connected_by,
    connectedByName: r.connected_by_name,
    connectedAt: new Date(r.connected_at),
    statusChangedAt: new Date(r.status_changed_at),
    lastAttemptAt: date(r.last_attempt_at),
    lastSuccessAt: date(r.last_success_at),
    lastError: r.last_error,
    lastErrorAt: date(r.last_error_at),
    refreshRequestedAt: date(r.refresh_requested_at),
    retryAfter: date(r.retry_after),
  };
}

/**
 * Store a new authorization. Another Google account replaces the previous
 * one completely: its cached statistics came through that account's access,
 * so they are deleted with it.
 */
export async function savePostmasterConnection(
  tx: Transaction,
  input: {
    workspaceId: string;
    accountEmail: string;
    accountSubjectHash: string;
    grantedScopes: string[];
    keyId: string;
    sealed: Buffer;
    simulated: boolean;
    userId: string;
  },
): Promise<{ reconnected: boolean; accountChanged: boolean }> {
  const prior = await getPostmasterConnection(tx, input.workspaceId, { lock: true });
  const accountChanged = prior !== null && prior.accountSubjectHash !== input.accountSubjectHash;
  if (accountChanged) await deletePostmasterConnection(tx, input.workspaceId);
  // A connection of the other kind (simulated or real) goes with its statistics before the new one is stored.
  await tx.execute(sql`
    delete from coldoutbox.postmaster_connections
     where workspace_id = ${input.workspaceId} and simulated <> ${input.simulated}`);
  await tx.execute(sql`
    insert into coldoutbox.postmaster_connections
      (workspace_id, account_email, account_subject_hash, granted_scopes, key_id, sealed, status, status_reason,
       simulated, connected_by)
    values (${input.workspaceId}, ${input.accountEmail}, ${input.accountSubjectHash},
            ${textArray(input.grantedScopes)}, ${input.keyId}, ${input.sealed}, 'connected', null,
            ${input.simulated}, ${input.userId})
    on conflict (workspace_id) do update set
      account_email = excluded.account_email, granted_scopes = excluded.granted_scopes,
      key_id = excluded.key_id, sealed = excluded.sealed, status = 'connected', status_reason = null,
      simulated = excluded.simulated, connected_by = excluded.connected_by, connected_at = now(),
      status_changed_at = now(), last_error = null, last_error_at = null, retry_after = null`);
  return { reconnected: prior !== null && !accountChanged, accountChanged };
}

/** Remove the authorization; its domains and statistics go with it. */
export async function deletePostmasterConnection(tx: Transaction, workspaceId: string): Promise<boolean> {
  const res = await tx.execute(sql`delete from coldoutbox.postmaster_connections where workspace_id = ${workspaceId}`);
  return (res.rowCount ?? 0) > 0;
}

/**
 * Stop using the authorization until an owner connects again. The sealed
 * token is erased (it no longer works or may no longer be used); statistics
 * already read stay, with their dates. Returns true when the state changed.
 */
export async function markPostmasterNeedsReconnect(
  tx: Transaction,
  workspaceId: string,
  reason: PostmasterConnectionReason,
): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.postmaster_connections
       set status = 'needs_reconnect', status_reason = ${reason}, key_id = null, sealed = null,
           status_changed_at = now(), last_error = ${reason}, last_error_at = now()
     where workspace_id = ${workspaceId} and status = 'connected'`);
  return (res.rowCount ?? 0) > 0;
}

/** Replace the sealed credential after Google issued a new refresh token. */
export async function updatePostmasterCredential(
  tx: Transaction,
  workspaceId: string,
  keyId: string,
  sealed: Buffer,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.postmaster_connections set key_id = ${keyId}, sealed = ${sealed}
     where workspace_id = ${workspaceId} and status = 'connected'`);
}

/** Record the end of one sync: a success clears the error, an error keeps the last success time. */
export async function finishPostmasterSync(
  tx: Transaction,
  workspaceId: string,
  outcome: { error: string | null; retryAfterSeconds?: number | null },
): Promise<void> {
  const retry = outcome.retryAfterSeconds ?? null;
  await tx.execute(sql`
    update coldoutbox.postmaster_connections set
      last_attempt_at = now(),
      last_success_at = case when ${outcome.error}::text is null then now() else last_success_at end,
      last_error = ${outcome.error}, last_error_at = case when ${outcome.error}::text is null then null else now() end,
      retry_after = case when ${retry}::int is null then null else now() + make_interval(secs => ${retry}::int) end
     where workspace_id = ${workspaceId}`);
}

/**
 * Count a person's refresh request. Allowed at most once per `cooldownMinutes`
 * and never before a wait Google asked for. Returns when the next one is
 * allowed when refused.
 */
export async function requestPostmasterRefresh(
  tx: Transaction,
  workspaceId: string,
  cooldownMinutes: number,
): Promise<{ allowed: true } | { allowed: false; nextAt: Date }> {
  const row = (
    await tx.execute<{ next_at: Date | null }>(sql`
      select greatest(refresh_requested_at + make_interval(mins => ${cooldownMinutes}), retry_after) as next_at
        from coldoutbox.postmaster_connections where workspace_id = ${workspaceId} for update`)
  ).rows[0];
  const nextAt = date(row?.next_at ?? null);
  if (nextAt && nextAt.getTime() > Date.now()) return { allowed: false, nextAt };
  await tx.execute(sql`
    update coldoutbox.postmaster_connections set refresh_requested_at = now() where workspace_id = ${workspaceId}`);
  return { allowed: true };
}

export async function enqueuePostmasterSync(tx: Transaction, boss: PgBoss, workspaceId: string): Promise<boolean> {
  const data: WorkspaceJobData = { workspaceId };
  const id = await boss.send(POSTMASTER_QUEUE, data, { db: fromDrizzle(tx, sql), singletonKey: workspaceId });
  return id !== null;
}

// ---------------------------------------------------------------------------
// Domains and daily statistics
// ---------------------------------------------------------------------------

export interface PostmasterDomainRow {
  domain: string;
  state: PostmasterDomainState;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  latestReportOn: IsoDay | null;
  rejectedValues: number;
  simulated: boolean;
}

export async function listPostmasterDomains(tx: Transaction, workspaceId: string): Promise<PostmasterDomainRow[]> {
  const rows = await tx.execute<{
    domain: string;
    state: PostmasterDomainState;
    last_attempt_at: Date | null;
    last_success_at: Date | null;
    latest_report_on: string | null;
    rejected_values: number;
    simulated: boolean;
  }>(sql`
    select domain, state, last_attempt_at, last_success_at, latest_report_on::text as latest_report_on,
           rejected_values, simulated
      from coldoutbox.postmaster_domains
     where workspace_id = ${workspaceId} and ${genuine(sql`simulated`)} order by domain`);
  return rows.rows.map((r) => ({
    domain: r.domain,
    state: r.state,
    lastAttemptAt: date(r.last_attempt_at),
    lastSuccessAt: date(r.last_success_at),
    latestReportOn: r.latest_report_on,
    rejectedValues: r.rejected_values,
    simulated: r.simulated,
  }));
}

/** The newest day with any stored value for a domain, or null. */
export async function latestPostmasterDay(
  tx: Transaction,
  workspaceId: string,
  domain: string,
): Promise<IsoDay | null> {
  const row = (
    await tx.execute<{ day: string | null }>(sql`
      select max(report_on)::text as day from coldoutbox.postmaster_daily_stats
       where workspace_id = ${workspaceId} and domain = ${domain}`)
  ).rows[0];
  return row?.day ?? null;
}

/**
 * Save one read of one domain. For each metric group Google answered, the
 * stored values in the window are replaced by exactly what it returned, so a
 * revised or withdrawn day follows Google; a group it refused keeps its
 * earlier values. An error saves only the state and the attempt time.
 */
export async function savePostmasterRead(
  tx: Transaction,
  workspaceId: string,
  input: {
    domain: string;
    state: PostmasterDomainState;
    simulated: boolean;
    window?: { from: IsoDay; to: IsoDay };
    /** Metric keys whose values in the window are replaced. */
    replaced?: string[];
    points?: PostmasterPoint[];
    rejected?: number;
  },
): Promise<void> {
  const succeeded = input.window !== undefined;
  await tx.execute(sql`
    insert into coldoutbox.postmaster_domains (workspace_id, domain, state, last_attempt_at, last_success_at,
                                               rejected_values, simulated)
    values (${workspaceId}, ${input.domain}, ${input.state}, now(), ${succeeded ? sql`now()` : sql`null`},
            ${input.rejected ?? 0}, ${input.simulated})
    on conflict (workspace_id, domain) do update set
      state = excluded.state, last_attempt_at = now(),
      last_success_at = ${succeeded ? sql`now()` : sql`coldoutbox.postmaster_domains.last_success_at`},
      rejected_values = ${succeeded ? sql`excluded.rejected_values` : sql`coldoutbox.postmaster_domains.rejected_values`},
      simulated = excluded.simulated, updated_at = now()`);
  if (!input.window) return;
  const replaced = input.replaced ?? [];
  if (replaced.length > 0) {
    await tx.execute(sql`
      delete from coldoutbox.postmaster_daily_stats
       where workspace_id = ${workspaceId} and domain = ${input.domain}
         and report_on between ${input.window.from}::date and ${input.window.to}::date
         and metric = any(${textArray(replaced)})`);
  }
  const points = (input.points ?? []).filter((p) => replaced.includes(p.metric));
  for (let i = 0; i < points.length; i += 500) {
    const chunk = points.slice(i, i + 500);
    await tx.execute(sql`
      insert into coldoutbox.postmaster_daily_stats (workspace_id, domain, report_on, metric, value)
      select ${workspaceId}, ${input.domain}, d::date, m, v
        from unnest(${textArray(chunk.map((p) => p.day))}, ${textArray(chunk.map((p) => p.metric))},
                    ${sql`${sql.param(chunk.map((p) => p.value))}::float8[]`}) as t(d, m, v)`);
  }
  await tx.execute(sql`
    update coldoutbox.postmaster_domains
       set latest_report_on = (select max(report_on) from coldoutbox.postmaster_daily_stats s
                                where s.workspace_id = ${workspaceId} and s.domain = ${input.domain})
     where workspace_id = ${workspaceId} and domain = ${input.domain}`);
}

/** Stored values of one domain between two days (both included). */
export async function readPostmasterStats(
  tx: Transaction,
  workspaceId: string,
  domain: string,
  from: IsoDay,
  to: IsoDay,
): Promise<PostmasterPoint[]> {
  const rows = await tx.execute<{ day: string; metric: string; value: number }>(sql`
    select report_on::text as day, metric, value from coldoutbox.postmaster_daily_stats
     where workspace_id = ${workspaceId} and domain = ${domain}
       and report_on between ${from}::date and ${to}::date
     order by report_on, metric`);
  // node-postgres reads double precision as a JavaScript number.
  return rows.rows.map((r) => ({ day: r.day, metric: r.metric, value: r.value }));
}
