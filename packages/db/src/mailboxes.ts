import { sql } from 'drizzle-orm';
import { fromDrizzle, type PgBoss } from 'pg-boss';
import type { Transaction } from './client.ts';
import { MAILBOX_SYNC_QUEUE, type MailboxSyncJobData } from './queue.ts';
import type { MAILBOX_PROVIDER_VALUES, MAILBOX_REASON_VALUES, MAILBOX_STATUS_VALUES } from './schema.ts';

/**
 * Mailbox connections (S03): consent attempts, mailboxes and their aliases,
 * sealed credentials, message access grants and the sync schedule. Callers
 * run inside withDbContext() with the workspace set (the callback first opens
 * its attempt by the state hash), after checking membership and permission.
 */

export type MailProviderName = (typeof MAILBOX_PROVIDER_VALUES)[number];
export type MailboxStatusValue = (typeof MAILBOX_STATUS_VALUES)[number];
export type MailboxReasonValue = (typeof MAILBOX_REASON_VALUES)[number];

export interface ConnectAttemptRow {
  id: string;
  workspaceId: string;
  userId: string;
  provider: MailProviderName;
  bindingHash: string;
  verifierSealed: Buffer;
  redirectUri: string;
  reconnectMailboxId: string | null;
  sending: boolean;
  expiresAt: Date;
  consumedAt: Date | null;
}

export async function createConnectAttempt(
  tx: Transaction,
  input: {
    workspaceId: string;
    userId: string;
    provider: MailProviderName;
    stateHash: string;
    bindingHash: string;
    verifierSealed: Buffer;
    redirectUri: string;
    reconnectMailboxId: string | null;
    sending: boolean;
    ttlSeconds: number;
    id: string;
  },
): Promise<void> {
  // Old attempts are of no use to anyone; keep the table small.
  await tx.execute(sql`
    delete from coldoutbox.mailbox_connect_attempts
     where workspace_id = ${input.workspaceId} and expires_at < now() - interval '1 day'`);
  await tx.execute(sql`
    insert into coldoutbox.mailbox_connect_attempts
      (id, workspace_id, user_id, provider, state_hash, binding_hash, verifier_sealed, redirect_uri,
       reconnect_mailbox_id, sending, expires_at)
    values (${input.id}, ${input.workspaceId}, ${input.userId}, ${input.provider}, ${input.stateHash},
            ${input.bindingHash}, ${input.verifierSealed}, ${input.redirectUri}, ${input.reconnectMailboxId},
            ${input.sending}, now() + make_interval(secs => ${input.ttlSeconds}))`);
}

type AttemptDbRow = {
  id: string;
  workspace_id: string;
  user_id: string;
  provider: MailProviderName;
  binding_hash: string;
  verifier_sealed: Buffer;
  redirect_uri: string;
  reconnect_mailbox_id: string | null;
  sending: boolean;
  expires_at: Date;
  consumed_at: Date | null;
};

const toAttempt = (r: AttemptDbRow): ConnectAttemptRow => ({
  id: r.id,
  workspaceId: r.workspace_id,
  userId: r.user_id,
  provider: r.provider,
  bindingHash: r.binding_hash,
  verifierSealed: r.verifier_sealed,
  redirectUri: r.redirect_uri,
  reconnectMailboxId: r.reconnect_mailbox_id,
  sending: r.sending,
  expiresAt: new Date(r.expires_at),
  consumedAt: r.consumed_at ? new Date(r.consumed_at) : null,
});

/**
 * Spend the attempt with this state, once. Runs with the state hash as
 * context. Returns `replayed` when it was already used, `unknown` when no
 * attempt has this state.
 */
export async function consumeConnectAttempt(
  tx: Transaction,
  stateHash: string,
): Promise<{ kind: 'consumed'; attempt: ConnectAttemptRow } | { kind: 'replayed' | 'unknown' }> {
  const spent = await tx.execute<AttemptDbRow>(sql`
    update coldoutbox.mailbox_connect_attempts set consumed_at = now()
     where state_hash = ${stateHash} and consumed_at is null
    returning id, workspace_id, user_id, provider, binding_hash, verifier_sealed, redirect_uri,
              reconnect_mailbox_id, sending, expires_at, consumed_at`);
  const row = spent.rows[0];
  if (row) return { kind: 'consumed', attempt: toAttempt(row) };
  const seen = await tx.execute(sql`select 1 from coldoutbox.mailbox_connect_attempts where state_hash = ${stateHash}`);
  return { kind: seen.rows.length > 0 ? 'replayed' : 'unknown' };
}

export interface MailboxRecord {
  id: string;
  workspaceId: string;
  provider: MailProviderName;
  providerAccountId: string;
  email: string;
  displayName: string | null;
  domain: string;
  status: MailboxStatusValue;
  statusReason: MailboxReasonValue | null;
  grantedScopes: string[];
  simulated: boolean;
  connectedBy: string;
  connectedAt: Date;
  statusChangedAt: Date;
}

type MailboxDbRow = {
  id: string;
  workspace_id: string;
  provider: MailProviderName;
  provider_account_id: string;
  email: string;
  display_name: string | null;
  domain: string;
  status: MailboxStatusValue;
  status_reason: MailboxReasonValue | null;
  granted_scopes: string[];
  simulated: boolean;
  connected_by: string;
  connected_at: Date;
  status_changed_at: Date;
};

const MAILBOX_COLUMNS = sql`id, workspace_id, provider, provider_account_id, email, display_name, domain, status,
  status_reason, granted_scopes, simulated, connected_by, connected_at, status_changed_at`;

const toMailbox = (r: MailboxDbRow): MailboxRecord => ({
  id: r.id,
  workspaceId: r.workspace_id,
  provider: r.provider,
  providerAccountId: r.provider_account_id,
  email: r.email,
  displayName: r.display_name,
  domain: r.domain,
  status: r.status,
  statusReason: r.status_reason,
  grantedScopes: r.granted_scopes,
  simulated: r.simulated,
  connectedBy: r.connected_by,
  connectedAt: new Date(r.connected_at),
  statusChangedAt: new Date(r.status_changed_at),
});

export async function findMailbox(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  options: { lock?: boolean } = {},
): Promise<MailboxRecord | null> {
  const rows = await tx.execute<MailboxDbRow>(sql`
    select ${MAILBOX_COLUMNS} from coldoutbox.mailboxes
     where workspace_id = ${workspaceId} and id = ${mailboxId}
     ${options.lock ? sql`for update` : sql``}`);
  return rows.rows[0] ? toMailbox(rows.rows[0]) : null;
}

/** The workspace's mailbox for this provider account, if it has one. */
export async function findMailboxByAccount(
  tx: Transaction,
  workspaceId: string,
  provider: MailProviderName,
  providerAccountId: string,
): Promise<MailboxRecord | null> {
  const rows = await tx.execute<MailboxDbRow>(sql`
    select ${MAILBOX_COLUMNS} from coldoutbox.mailboxes
     where workspace_id = ${workspaceId} and provider = ${provider} and provider_account_id = ${providerAccountId}
     for update`);
  return rows.rows[0] ? toMailbox(rows.rows[0]) : null;
}

/** A mailbox of this workspace whose address or alias is one of these addresses. */
export async function findMailboxByAddresses(
  tx: Transaction,
  workspaceId: string,
  addresses: string[],
): Promise<MailboxRecord | null> {
  if (addresses.length === 0) return null;
  const rows = await tx.execute<MailboxDbRow>(sql`
    select ${MAILBOX_COLUMNS} from coldoutbox.mailboxes m
     where m.workspace_id = ${workspaceId}
       and (m.email = any(${sql.param(addresses)}::text[])
            or exists (select 1 from coldoutbox.mailbox_aliases a
                        where a.mailbox_id = m.id and a.address = any(${sql.param(addresses)}::text[])))
     limit 1`);
  return rows.rows[0] ? toMailbox(rows.rows[0]) : null;
}

export async function countMailboxes(tx: Transaction, workspaceId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(
    sql`select count(*)::int as n from coldoutbox.mailboxes where workspace_id = ${workspaceId}`,
  );
  return rows.rows[0]?.n ?? 0;
}

export interface MailboxIdentity {
  provider: MailProviderName;
  providerAccountId: string;
  email: string;
  displayName: string | null;
  domain: string;
  grantedScopes: string[];
  simulated: boolean;
}

/**
 * Add a mailbox. Throws a unique violation (23505 on
 * mailboxes_provider_account_unique) when the account is connected in another
 * workspace; that row stays invisible here.
 */
export async function insertMailbox(
  tx: Transaction,
  workspaceId: string,
  connectedBy: string,
  identity: MailboxIdentity,
): Promise<MailboxRecord> {
  const rows = await tx.execute<MailboxDbRow>(sql`
    insert into coldoutbox.mailboxes
      (workspace_id, provider, provider_account_id, email, display_name, domain, granted_scopes, simulated, connected_by)
    values (${workspaceId}, ${identity.provider}, ${identity.providerAccountId}, ${identity.email},
            ${identity.displayName}, ${identity.domain}, ${sql.param(identity.grantedScopes)}::text[],
            ${identity.simulated}, ${connectedBy})
    returning ${MAILBOX_COLUMNS}`);
  const row = rows.rows[0];
  if (!row) throw new Error('mailbox was not written');
  await tx.execute(sql`
    insert into coldoutbox.mailbox_sync_state (workspace_id, mailbox_id) values (${workspaceId}, ${row.id})
    on conflict do nothing`);
  return toMailbox(row);
}

/** Mark a mailbox connected again with fresh identity details (reconnection). */
export async function markMailboxConnected(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  identity: MailboxIdentity,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.mailboxes set status = 'connected', status_reason = null, status_changed_at = now(),
           email = ${identity.email}, display_name = ${identity.displayName}, domain = ${identity.domain},
           granted_scopes = ${sql.param(identity.grantedScopes)}::text[], simulated = ${identity.simulated}
     where workspace_id = ${workspaceId} and id = ${mailboxId}`);
  await tx.execute(sql`
    insert into coldoutbox.mailbox_sync_state (workspace_id, mailbox_id) values (${workspaceId}, ${mailboxId})
    on conflict do nothing`);
  // A new authorization starts with a clean failure count; the position is kept.
  await tx.execute(sql`
    update coldoutbox.mailbox_sync_state set consecutive_failures = 0, last_error = null, last_error_at = null,
           lease_id = null, lease_expires_at = null, updated_at = now()
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}`);
}

/**
 * Stop a mailbox: new status, credentials deleted, nothing scheduled, the
 * running sync's lease cleared. A sync in progress checks the status before
 * every provider call and every save, so it stops at its next step.
 */
export async function stopMailbox(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  status: Exclude<MailboxStatusValue, 'connected'>,
  reason: MailboxReasonValue,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.mailboxes set status = ${status}, status_reason = ${reason}, status_changed_at = now()
     where workspace_id = ${workspaceId} and id = ${mailboxId}`);
  await tx.execute(sql`
    delete from coldoutbox.mailbox_credentials where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}`);
  await tx.execute(sql`
    update coldoutbox.mailbox_sync_schedule set next_sync_at = null
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}`);
  await tx.execute(sql`
    update coldoutbox.mailbox_sync_state set lease_id = null, lease_expires_at = null, updated_at = now()
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}`);
}

/** Remove a mailbox and everything it owns. Returns how many conversations went with it. */
export async function deleteMailbox(tx: Transaction, workspaceId: string, mailboxId: string): Promise<number> {
  const counted = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.mail_conversations
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}`);
  await tx.execute(sql`delete from coldoutbox.mailboxes where workspace_id = ${workspaceId} and id = ${mailboxId}`);
  return counted.rows[0]?.n ?? 0;
}

export async function replaceAliases(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  aliases: string[],
): Promise<void> {
  await tx.execute(sql`
    delete from coldoutbox.mailbox_aliases where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}`);
  if (aliases.length === 0) return;
  await tx.execute(sql`
    insert into coldoutbox.mailbox_aliases (workspace_id, mailbox_id, address)
    select ${workspaceId}, ${mailboxId}, a from unnest(${sql.param(aliases)}::text[]) a
    on conflict do nothing`);
}

export async function saveCredential(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  keyId: string,
  sealed: Buffer,
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.mailbox_credentials (workspace_id, mailbox_id, key_id, sealed)
    values (${workspaceId}, ${mailboxId}, ${keyId}, ${sealed})
    on conflict (mailbox_id) do update set key_id = excluded.key_id, sealed = excluded.sealed, updated_at = now()`);
}

export async function loadCredential(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
): Promise<{ keyId: string; sealed: Buffer } | null> {
  const rows = await tx.execute<{ key_id: string; sealed: Buffer }>(sql`
    select key_id, sealed from coldoutbox.mailbox_credentials
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}`);
  const row = rows.rows[0];
  return row ? { keyId: row.key_id, sealed: row.sealed } : null;
}

/** Due now (or at `at`). Only connected mailboxes are ever scheduled. */
export async function scheduleSync(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  delaySeconds = 0,
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.mailbox_sync_schedule (mailbox_id, workspace_id, next_sync_at)
    select ${mailboxId}, ${workspaceId}, now() + make_interval(secs => ${delaySeconds})
      from coldoutbox.mailboxes where workspace_id = ${workspaceId} and id = ${mailboxId} and status = 'connected'
    on conflict (mailbox_id) do update set next_sync_at = excluded.next_sync_at`);
}

/** Scheduler only (context scheduler = on): mailboxes due for sync across workspaces, IDs only. */
export async function dueMailboxes(
  tx: Transaction,
  limit: number,
): Promise<{ mailboxId: string; workspaceId: string }[]> {
  const rows = await tx.execute<{ mailbox_id: string; workspace_id: string }>(sql`
    select mailbox_id, workspace_id from coldoutbox.mailbox_sync_schedule
     where next_sync_at is not null and next_sync_at <= now() order by next_sync_at limit ${limit}`);
  return rows.rows.map((r) => ({ mailboxId: r.mailbox_id, workspaceId: r.workspace_id }));
}

/** Scheduler only: every workspace with a mailbox (connected or not), for key rotation. */
export async function scheduledWorkspaces(tx: Transaction): Promise<string[]> {
  const rows = await tx.execute<{ workspace_id: string }>(
    sql`select distinct workspace_id from coldoutbox.mailbox_sync_schedule`,
  );
  return rows.rows.map((r) => r.workspace_id);
}

// ---------------------------------------------------------------------------
// Message access grants
// ---------------------------------------------------------------------------

export async function grantMailboxAccess(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  userId: string,
  grantedBy: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`
    insert into coldoutbox.mailbox_access (workspace_id, mailbox_id, user_id, granted_by)
    values (${workspaceId}, ${mailboxId}, ${userId}, ${grantedBy})
    on conflict do nothing returning user_id`);
  return rows.rows.length > 0;
}

export async function revokeMailboxAccess(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  userId: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`
    delete from coldoutbox.mailbox_access
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and user_id = ${userId}
    returning user_id`);
  return rows.rows.length > 0;
}

/** Mailboxes this member may read. The inbox and lead profiles show nothing from any other. */
export async function readableMailboxIds(tx: Transaction, workspaceId: string, userId: string): Promise<string[]> {
  const rows = await tx.execute<{ mailbox_id: string }>(sql`
    select a.mailbox_id from coldoutbox.mailbox_access a
     where a.workspace_id = ${workspaceId} and a.user_id = ${userId}`);
  return rows.rows.map((r) => r.mailbox_id);
}

export interface AccessEntry {
  userId: string;
  displayName: string;
  role: string;
  grantedAt: Date;
}

export async function listMailboxAccess(
  tx: Transaction,
  workspaceId: string,
  mailboxIds: string[],
): Promise<Map<string, AccessEntry[]>> {
  const out = new Map<string, AccessEntry[]>();
  if (mailboxIds.length === 0) return out;
  const rows = await tx.execute<{
    mailbox_id: string;
    user_id: string;
    display_name: string;
    role: string;
    granted_at: Date;
  }>(sql`
    select a.mailbox_id, a.user_id, u.display_name, m.role, a.granted_at
      from coldoutbox.mailbox_access a
      join coldoutbox.memberships m on m.workspace_id = a.workspace_id and m.user_id = a.user_id
      join coldoutbox.users u on u.id = a.user_id
     where a.workspace_id = ${workspaceId} and a.mailbox_id = any(${sql.param(mailboxIds)}::uuid[])
     order by u.display_name, a.user_id`);
  for (const r of rows.rows) {
    const list = out.get(r.mailbox_id) ?? [];
    list.push({ userId: r.user_id, displayName: r.display_name, role: r.role, grantedAt: new Date(r.granted_at) });
    out.set(r.mailbox_id, list);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Overview for the Mailboxes screen
// ---------------------------------------------------------------------------

export interface MailboxOverviewRow extends MailboxRecord {
  connectedByName: string | null;
  /** Whether the person who connected it still belongs to the workspace. */
  connectorIsMember: boolean;
  aliases: string[];
  phase: string;
  coverage: string;
  lastSuccessAt: Date | null;
  lastAttemptAt: Date | null;
  lastError: string | null;
  lastErrorAt: Date | null;
  consecutiveFailures: number;
  lastRebuildAt: Date | null;
  nextSyncAt: Date | null;
  syncing: boolean;
  conversations: number;
  inbound30: number;
  outbound30: number;
  lastMessageAt: Date | null;
}

export async function listMailboxOverview(tx: Transaction, workspaceId: string): Promise<MailboxOverviewRow[]> {
  const rows = await tx.execute<
    MailboxDbRow & {
      connected_by_name: string | null;
      connector_is_member: boolean;
      aliases: string[] | null;
      phase: string | null;
      coverage: string | null;
      last_success_at: Date | null;
      last_attempt_at: Date | null;
      last_error: string | null;
      last_error_at: Date | null;
      consecutive_failures: number | null;
      last_rebuild_at: Date | null;
      next_sync_at: Date | null;
      syncing: boolean;
      conversations: number;
      inbound30: number;
      outbound30: number;
      last_message_at: Date | null;
    }
  >(sql`
    select m.id, m.workspace_id, m.provider, m.provider_account_id, m.email, m.display_name, m.domain, m.status,
           m.status_reason, m.granted_scopes, m.simulated, m.connected_by, m.connected_at, m.status_changed_at,
           u.display_name as connected_by_name,
           exists (select 1 from coldoutbox.memberships mm
             where mm.workspace_id = m.workspace_id and mm.user_id = m.connected_by) as connector_is_member,
           (select array_agg(a.address order by a.address) from coldoutbox.mailbox_aliases a where a.mailbox_id = m.id) as aliases,
           s.phase, s.coverage, s.last_success_at, s.last_attempt_at, s.last_error, s.last_error_at,
           s.consecutive_failures, s.last_rebuild_at, sc.next_sync_at,
           coalesce(s.lease_expires_at > now(), false) as syncing,
           (select count(*)::int from coldoutbox.mail_conversations c where c.mailbox_id = m.id and c.message_count > 0 and not c.warmup) as conversations,
           (select count(*)::int from coldoutbox.mail_messages x
             where x.mailbox_id = m.id and x.conversation_id is not null and x.removed_at is null
               and x.direction = 'inbound' and x.received_at > now() - interval '30 days'
               and not exists (select 1 from coldoutbox.mail_conversations w where w.id = x.conversation_id and w.warmup)) as inbound30,
           (select count(*)::int from coldoutbox.mail_messages x
             where x.mailbox_id = m.id and x.conversation_id is not null and x.removed_at is null
               and x.direction = 'outbound' and x.received_at > now() - interval '30 days'
               and not exists (select 1 from coldoutbox.mail_conversations w where w.id = x.conversation_id and w.warmup)) as outbound30,
           (select max(c.last_message_at) from coldoutbox.mail_conversations c where c.mailbox_id = m.id and not c.warmup) as last_message_at
      from coldoutbox.mailboxes m
      left join coldoutbox.users u on u.id = m.connected_by
      left join coldoutbox.mailbox_sync_state s on s.mailbox_id = m.id
      left join coldoutbox.mailbox_sync_schedule sc on sc.mailbox_id = m.id
     where m.workspace_id = ${workspaceId}
     order by m.domain, m.email`);
  const date = (v: Date | null) => (v ? new Date(v) : null);
  return rows.rows.map((r) => ({
    ...toMailbox(r),
    connectedByName: r.connected_by_name,
    connectorIsMember: r.connector_is_member,
    aliases: r.aliases ?? [],
    phase: r.phase ?? 'initial',
    coverage: r.coverage ?? 'none',
    lastSuccessAt: date(r.last_success_at),
    lastAttemptAt: date(r.last_attempt_at),
    lastError: r.last_error,
    lastErrorAt: date(r.last_error_at),
    consecutiveFailures: r.consecutive_failures ?? 0,
    lastRebuildAt: date(r.last_rebuild_at),
    nextSyncAt: date(r.next_sync_at),
    syncing: r.syncing,
    conversations: r.conversations,
    inbound30: r.inbound30,
    outbound30: r.outbound30,
    lastMessageAt: date(r.last_message_at),
  }));
}

export async function enqueueMailboxSync(
  tx: Transaction,
  boss: PgBoss,
  workspaceId: string,
  mailboxId: string,
  options: { startAfterSeconds?: number } = {},
): Promise<boolean> {
  const data: MailboxSyncJobData = { workspaceId, mailboxId };
  const id = await boss.send(MAILBOX_SYNC_QUEUE, data, {
    db: fromDrizzle(tx, sql),
    singletonKey: mailboxId,
    ...(options.startAfterSeconds ? { startAfter: options.startAfterSeconds } : {}),
  });
  return id !== null;
}

/** A member's display name, for activity text. Never their address. */
export async function userDisplayName(tx: Transaction, userId: string): Promise<string> {
  const rows = await tx.execute<{ display_name: string }>(
    sql`select display_name from coldoutbox.users where id = ${userId}`,
  );
  return rows.rows[0]?.display_name ?? 'A member';
}

// ---------------------------------------------------------------------------
// Key rotation (docs/mailboxes.md)
// ---------------------------------------------------------------------------

/**
 * The tables, besides message bodies, that hold values sealed under MAILBOX_TOKEN_KEYS, one row per value.
 * Every new sealed column must be added here: rotation and its report cover exactly this list.
 */
const SEALED_ROWS = {
  credential: { table: sql`coldoutbox.mailbox_credentials`, ref: sql`mailbox_id::text`, key: sql`mailbox_id` },
  integration: { table: sql`coldoutbox.workspace_integrations`, ref: sql`provider`, key: sql`provider` },
  analytics: { table: sql`coldoutbox.analytics_connections`, ref: sql`provider`, key: sql`provider` },
  ai: { table: sql`coldoutbox.ai_credentials`, ref: sql`provider`, key: sql`provider` },
  postmaster: { table: sql`coldoutbox.postmaster_connections`, ref: sql`workspace_id::text`, key: sql`workspace_id` },
} as const;
export type SealedKind = keyof typeof SEALED_ROWS | 'body';

/** Sealed values per key ID in one workspace, across every store. */
export async function sealedKeyCounts(tx: Transaction, workspaceId: string): Promise<Map<string, number>> {
  const parts = Object.values(SEALED_ROWS).map(
    (s) => sql`select key_id, count(*)::int as n from ${s.table}
                where workspace_id = ${workspaceId} and sealed is not null group by key_id`,
  );
  parts.push(sql`select body_key_id, count(*)::int from coldoutbox.mail_messages
                  where workspace_id = ${workspaceId} and body_key_id is not null group by body_key_id`);
  const rows = await tx.execute<{ key_id: string; n: number }>(sql.join(parts, sql` union all `));
  const out = new Map<string, number>();
  for (const r of rows.rows) out.set(r.key_id, (out.get(r.key_id) ?? 0) + r.n);
  return out;
}

/** What a sealed value belongs to, for its sealing context. */
export interface SealedValueContext {
  kind: SealedKind;
  /** The mailbox ID (credential, body), the provider (integration, analytics, AI) or the workspace ID. */
  ref: string;
  providerMessageId?: string;
}

/**
 * Re-seal one workspace's values sealed under `fromIds` (old keys this server
 * still has) with the current key, page by page. A value that cannot be
 * opened is skipped and counted, never changed. Values under keys the server
 * does not have are left for the report.
 */
export async function resealWorkspace(
  tx: Transaction,
  workspaceId: string,
  currentId: string,
  fromIds: string[],
  reseal: (sealed: Buffer, context: SealedValueContext) => Buffer | null,
  pageSize = 500,
): Promise<{ changed: number; failed: number }> {
  let changed = 0;
  let failed = 0;
  if (fromIds.length === 0) return { changed, failed };
  for (const [kind, s] of Object.entries(SEALED_ROWS) as [keyof typeof SEALED_ROWS, (typeof SEALED_ROWS)['ai']][]) {
    const rows = await tx.execute<{ ref: string; sealed: Buffer }>(sql`
      select ${s.ref} as ref, sealed from ${s.table}
       where workspace_id = ${workspaceId} and sealed is not null
         and key_id = any(${sql.param(fromIds)}::text[]) for update`);
    for (const row of rows.rows) {
      const next = reseal(row.sealed, { kind, ref: row.ref });
      if (!next) {
        failed += 1;
        continue;
      }
      await tx.execute(sql`
        update ${s.table} set sealed = ${next}, key_id = ${currentId}
         where workspace_id = ${workspaceId} and ${s.ref} = ${row.ref}`);
      changed += 1;
    }
  }
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const bodies = await tx.execute<{
      id: string;
      mailbox_id: string;
      provider_message_id: string;
      body_sealed: Buffer;
    }>(sql`
      select id, mailbox_id, provider_message_id, body_sealed from coldoutbox.mail_messages
       where workspace_id = ${workspaceId} and body_key_id = any(${sql.param(fromIds)}::text[]) and id > ${after}::uuid
       order by id limit ${pageSize} for update`);
    for (const b of bodies.rows) {
      const next = reseal(b.body_sealed, {
        kind: 'body',
        ref: b.mailbox_id,
        providerMessageId: b.provider_message_id,
      });
      if (!next) {
        failed += 1;
        continue;
      }
      await tx.execute(sql`
        update coldoutbox.mail_messages set body_sealed = ${next}, body_key_id = ${currentId}
         where workspace_id = ${workspaceId} and id = ${b.id}`);
      changed += 1;
    }
    const last = bodies.rows.at(-1);
    if (!last || bodies.rows.length < pageSize) break;
    after = last.id;
  }
  return { changed, failed };
}

/** Every workspace, for operator maintenance that must miss none (read in the scheduler context). */
export async function allWorkspaceIds(tx: Transaction): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`select id from coldoutbox.workspaces order by id`);
  return rows.rows.map((r) => r.id);
}
/** The scheduler queued a run: push the due time out so the next pass does not queue it again meanwhile. */
export async function claimScheduledSync(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  seconds: number,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.mailbox_sync_schedule set next_sync_at = now() + make_interval(secs => ${seconds})
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and next_sync_at is not null`);
}
