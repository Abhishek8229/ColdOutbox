import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { KnownConversation, MatchDecision, SubjectCandidate } from '@coldoutbox/core';
import type { Transaction } from './client.ts';

/**
 * Sync persistence (S03). Every function runs in the mailbox's workspace
 * context, inside the transaction that also moves the sync position, so a
 * position never advances past messages that were not saved.
 */

export interface SyncStateRecord {
  phase: 'initial' | 'incremental' | 'rebuilding';
  coverage: 'none' | 'partial' | 'complete';
  cursor: Record<string, unknown>;
  consecutiveFailures: number;
  lastSuccessAt: Date | null;
}

/**
 * Take the mailbox's sync lease, or return null when another worker holds it
 * or the mailbox is not connected. The lease expires on its own if the
 * holder dies.
 */
export async function acquireSyncLease(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  leaseId: string,
  seconds: number,
): Promise<SyncStateRecord | null> {
  const rows = await tx.execute<{
    phase: SyncStateRecord['phase'];
    coverage: SyncStateRecord['coverage'];
    cursor: Record<string, unknown>;
    consecutive_failures: number;
    last_success_at: Date | null;
  }>(sql`
    update coldoutbox.mailbox_sync_state s
       set lease_id = ${leaseId}, lease_expires_at = now() + make_interval(secs => ${seconds}),
           last_attempt_at = now(), updated_at = now()
      from coldoutbox.mailboxes m
     where s.workspace_id = ${workspaceId} and s.mailbox_id = ${mailboxId}
       and m.workspace_id = s.workspace_id and m.id = s.mailbox_id and m.status = 'connected'
       and (s.lease_id is null or s.lease_expires_at < now())
    returning s.phase, s.coverage, s.cursor, s.consecutive_failures, s.last_success_at`);
  const row = rows.rows[0];
  if (!row) return null;
  return {
    phase: row.phase,
    coverage: row.coverage,
    cursor: row.cursor,
    consecutiveFailures: row.consecutive_failures,
    lastSuccessAt: row.last_success_at ? new Date(row.last_success_at) : null,
  };
}

/**
 * Inside a saving transaction: confirm this worker still holds the lease and
 * the mailbox is still connected, and extend the lease. Locks the mailbox row
 * (shared), so a disconnect waits for this save or this save sees the
 * disconnect. False means stop at once and save nothing.
 */
export async function holdSyncLease(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  leaseId: string,
  seconds: number,
): Promise<boolean> {
  const mailbox = await tx.execute<{ status: string }>(sql`
    select status from coldoutbox.mailboxes where workspace_id = ${workspaceId} and id = ${mailboxId} for share`);
  if (mailbox.rows[0]?.status !== 'connected') return false;
  const rows = await tx.execute(sql`
    update coldoutbox.mailbox_sync_state
       set lease_expires_at = now() + make_interval(secs => ${seconds}), updated_at = now()
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and lease_id = ${leaseId}
    returning mailbox_id`);
  return rows.rows.length > 0;
}

/** Cheap check between provider calls: is this mailbox still connected and the lease ours? */
export async function stillSyncing(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  leaseId: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`
    select 1 from coldoutbox.mailbox_sync_state s
      join coldoutbox.mailboxes m on m.workspace_id = s.workspace_id and m.id = s.mailbox_id
     where s.workspace_id = ${workspaceId} and s.mailbox_id = ${mailboxId} and s.lease_id = ${leaseId}
       and m.status = 'connected'`);
  return rows.rows.length > 0;
}

export async function saveSyncPosition(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  update: {
    phase?: SyncStateRecord['phase'];
    coverage?: SyncStateRecord['coverage'];
    cursor?: Record<string, unknown>;
    examined?: number;
    kept?: number;
    rebuilt?: boolean;
  },
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.mailbox_sync_state set
      phase = coalesce(${update.phase ?? null}, phase),
      coverage = coalesce(${update.coverage ?? null}, coverage),
      cursor = coalesce(${update.cursor ? JSON.stringify(update.cursor) : null}::jsonb, cursor),
      messages_examined = messages_examined + ${update.examined ?? 0},
      messages_kept = messages_kept + ${update.kept ?? 0},
      history_rebuilds = history_rebuilds + ${update.rebuilt ? 1 : 0},
      last_rebuild_at = case when ${update.rebuilt ?? false} then now() else last_rebuild_at end,
      updated_at = now()
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}`);
}

/**
 * End of a run: release the lease, record the outcome and when to run next. The success time advances only when
 * the run caught up (`more` false), so it never stands for a refresh that left pages unread.
 */
export async function finishSyncRun(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  leaseId: string,
  outcome: { ok: true; more?: boolean } | { ok: false; error: string },
  nextInSeconds: number | null,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.mailbox_sync_state set
      lease_id = null, lease_expires_at = null,
      last_success_at = case when ${outcome.ok && !outcome.more} then now() else last_success_at end,
      consecutive_failures = case when ${outcome.ok} then 0 else consecutive_failures + 1 end,
      last_error = case when ${outcome.ok} then null else ${outcome.ok ? null : outcome.error} end,
      last_error_at = case when ${outcome.ok} then last_error_at else now() end,
      updated_at = now()
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and lease_id = ${leaseId}`);
  if (nextInSeconds !== null) {
    await tx.execute(sql`
      update coldoutbox.mailbox_sync_schedule sc set next_sync_at = now() + make_interval(secs => ${nextInSeconds})
       where sc.workspace_id = ${workspaceId} and sc.mailbox_id = ${mailboxId}
         and exists (select 1 from coldoutbox.mailboxes m
                      where m.workspace_id = sc.workspace_id and m.id = sc.mailbox_id and m.status = 'connected')`);
  }
}

// ---------------------------------------------------------------------------
// Lookups for matching
// ---------------------------------------------------------------------------

export async function mailboxAddresses(tx: Transaction, workspaceId: string, mailboxId: string): Promise<Set<string>> {
  const rows = await tx.execute<{ address: string }>(sql`
    select email as address from coldoutbox.mailboxes where workspace_id = ${workspaceId} and id = ${mailboxId}
    union select address from coldoutbox.mailbox_aliases where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}`);
  return new Set(rows.rows.map((r) => r.address));
}

export async function leadsByAddress(
  tx: Transaction,
  workspaceId: string,
  addresses: string[],
): Promise<Map<string, string>> {
  if (addresses.length === 0) return new Map();
  const rows = await tx.execute<{ id: string; email_key: string }>(sql`
    select id, email_key from coldoutbox.leads
     where workspace_id = ${workspaceId} and email_key = any(${sql.param(addresses)}::text[])`);
  return new Map(rows.rows.map((r) => [r.email_key, r.id]));
}

/**
 * Outreach evidence for lead addresses: when ColdOutbox first submitted a message to each (from any mailbox),
 * or null when only the imported history records contact. Addresses with neither are left out.
 */
export async function outreachEvidence(
  tx: Transaction,
  workspaceId: string,
  addresses: string[],
): Promise<Map<string, number | null>> {
  if (addresses.length === 0) return new Map();
  const rows = await tx.execute<{ email_key: string; since: string | null }>(sql`
    select l.email_key,
           (select min(i.submitted_at)::text from coldoutbox.send_intents i
             where i.workspace_id = l.workspace_id and i.email_hash = l.email_hash and i.submitted_at is not null) as since
      from coldoutbox.leads l
     where l.workspace_id = ${workspaceId} and l.email_key = any(${sql.param(addresses)}::text[])
       and (l.prior_state in ('contacted', 'replied', 'interested', 'not_interested')
         or exists (select 1 from coldoutbox.send_intents i
           where i.workspace_id = l.workspace_id and i.email_hash = l.email_hash and i.submitted_at is not null))`);
  return new Map(rows.rows.map((r) => [r.email_key, r.since === null ? null : Date.parse(r.since)]));
}

export async function conversationsByThread(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  threadIds: string[],
): Promise<Map<string, KnownConversation>> {
  if (threadIds.length === 0) return new Map();
  const rows = await tx.execute<{ id: string; provider_thread_id: string; lead_ids: string[] }>(sql`
    select c.id, c.provider_thread_id,
           coalesce(array_agg(cl.lead_id) filter (where cl.lead_id is not null), '{}') as lead_ids
      from coldoutbox.mail_conversations c
      left join coldoutbox.conversation_leads cl on cl.conversation_id = c.id
     where c.workspace_id = ${workspaceId} and c.mailbox_id = ${mailboxId}
       and c.provider_thread_id = any(${sql.param(threadIds)}::text[])
     group by c.id`);
  return new Map(rows.rows.map((r) => [r.provider_thread_id, { id: r.id, leadIds: r.lead_ids }]));
}

export async function conversationsByMessageIds(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  messageIds: string[],
): Promise<Map<string, KnownConversation>> {
  if (messageIds.length === 0) return new Map();
  const rows = await tx.execute<{ internet_message_id: string; id: string; lead_ids: string[] }>(sql`
    select m.internet_message_id, c.id,
           coalesce(array_agg(cl.lead_id) filter (where cl.lead_id is not null), '{}') as lead_ids
      from coldoutbox.mail_messages m
      join coldoutbox.mail_conversations c on c.id = m.conversation_id
      left join coldoutbox.conversation_leads cl on cl.conversation_id = c.id
     where m.workspace_id = ${workspaceId} and m.mailbox_id = ${mailboxId}
       and m.internet_message_id = any(${sql.param(messageIds)}::text[])
     group by m.internet_message_id, c.id`);
  return new Map(rows.rows.map((r) => [r.internet_message_id, { id: r.id, leadIds: r.lead_ids }]));
}

export async function conversationsBySubject(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  subjectKeys: string[],
): Promise<Map<string, SubjectCandidate[]>> {
  const keys = subjectKeys.filter((k) => k !== '');
  if (keys.length === 0) return new Map();
  const rows = await tx.execute<{ id: string; subject_key: string; domains: string[] }>(sql`
    select c.id, c.subject_key, array_agg(distinct l.email_domain) as domains
      from coldoutbox.mail_conversations c
      join coldoutbox.conversation_leads cl on cl.conversation_id = c.id
      join coldoutbox.leads l on l.workspace_id = cl.workspace_id and l.id = cl.lead_id
     where c.workspace_id = ${workspaceId} and c.mailbox_id = ${mailboxId}
       and c.subject_key = any(${sql.param(keys)}::text[])
     group by c.id, c.subject_key`);
  const out = new Map<string, SubjectCandidate[]>();
  for (const r of rows.rows) {
    const list = out.get(r.subject_key) ?? [];
    list.push({ id: r.id, leadDomains: r.domains });
    out.set(r.subject_key, list);
  }
  return out;
}

export const dismissHash = (mailboxId: string, providerMessageId: string): string =>
  createHash('sha256').update(`${mailboxId}:${providerMessageId}`, 'utf8').digest('hex');

export async function dismissedMessages(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  providerMessageIds: string[],
): Promise<Set<string>> {
  if (providerMessageIds.length === 0) return new Set();
  const byHash = new Map(providerMessageIds.map((id) => [dismissHash(mailboxId, id), id]));
  const rows = await tx.execute<{ message_hash: string }>(sql`
    select message_hash from coldoutbox.mail_dismissed
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}
       and message_hash = any(${sql.param([...byHash.keys()])}::text[])`);
  return new Set(rows.rows.map((r) => byHash.get(r.message_hash)).filter((id): id is string => !!id));
}

/** Stored state of these provider messages: version, body and conversation. */
export async function knownMessages(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  providerMessageIds: string[],
): Promise<Map<string, { version: number; bodyState: string; conversationId: string | null; removed: boolean }>> {
  if (providerMessageIds.length === 0) return new Map();
  const rows = await tx.execute<{
    provider_message_id: string;
    provider_version: string;
    body_state: string;
    conversation_id: string | null;
    removed: boolean;
  }>(sql`
    select provider_message_id, provider_version, body_state, conversation_id, removed_at is not null as removed
      from coldoutbox.mail_messages
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}
       and provider_message_id = any(${sql.param(providerMessageIds)}::text[])`);
  return new Map(
    rows.rows.map((r) => [
      r.provider_message_id,
      {
        version: Number(r.provider_version),
        bodyState: r.body_state,
        conversationId: r.conversation_id,
        removed: r.removed,
      },
    ]),
  );
}

// ---------------------------------------------------------------------------
// Saving messages
// ---------------------------------------------------------------------------

export interface StoredMessageInput {
  providerMessageId: string;
  providerThreadId: string;
  version: number;
  internetMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
  direction: 'inbound' | 'outbound';
  fromAddress: string | null;
  fromName: string | null;
  to: string[];
  cc: string[];
  subject: string;
  subjectKey: string;
  participants: string[];
  sentAt: Date | null;
  receivedAt: Date;
  unread: boolean;
  folder: 'inbox' | 'sent' | 'archive' | 'spam' | 'trash' | 'other';
  providerFolderId: string | null;
  /** S04: an automated message (delivery report, absence or other automatic reply). */
  autoKind?: 'delivery_report' | 'out_of_office' | 'auto_reply' | null;
}

export interface PersistItem {
  message: StoredMessageInput;
  decision: Exclude<MatchDecision, { kind: 'exclude' }>;
  /** Sealed body when it was fetched for this save; otherwise the body is fetched later. */
  body: { keyId: string; sealed: Buffer; truncated: boolean } | 'none' | null;
}

export interface PersistResult {
  saved: number;
  skippedOlder: number;
  conversations: Set<string>;
}

/**
 * Save messages and the conversations, lead links and review items they
 * need. Idempotent: the same message saved twice, or an older version of it
 * saved after a newer one, changes nothing.
 */
export async function persistMessages(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  items: PersistItem[],
): Promise<PersistResult> {
  const touched = new Set<string>();
  const threadConversation = new Map<string, string>();
  let saved = 0;
  let skippedOlder = 0;

  for (const item of items) {
    const m = item.message;
    let conversationId: string | null = null;
    if (item.decision.kind === 'include') {
      conversationId = item.decision.conversationId ?? threadConversation.get(m.providerThreadId) ?? null;
      if (!conversationId) {
        const conv = await tx.execute<{ id: string }>(sql`
          insert into coldoutbox.mail_conversations
            (workspace_id, mailbox_id, provider_thread_id, subject, subject_key, participants)
          values (${workspaceId}, ${mailboxId}, ${m.providerThreadId}, ${m.subject}, ${m.subjectKey},
                  ${sql.param(m.participants.slice(0, 100))}::text[])
          on conflict (mailbox_id, provider_thread_id) do update set subject = coldoutbox.mail_conversations.subject
          returning id`);
        conversationId = conv.rows[0]?.id ?? null;
        if (!conversationId) throw new Error('conversation was not written');
      }
      threadConversation.set(m.providerThreadId, conversationId);
      await tx.execute(sql`
        update coldoutbox.mail_conversations c set participants = (
          select coalesce(array_agg(p order by p), '{}') from (
            select distinct p from unnest(c.participants || ${sql.param(m.participants.slice(0, 100))}::text[]) p limit 100) x)
         where c.workspace_id = ${workspaceId} and c.id = ${conversationId}`);
      if (item.decision.leadIds.length > 0) {
        await tx.execute(sql`
          insert into coldoutbox.conversation_leads (workspace_id, conversation_id, lead_id)
          select ${workspaceId}, ${conversationId}, l from unnest(${sql.param(item.decision.leadIds)}::uuid[]) l
          on conflict do nothing`);
      }
    }

    const body =
      item.decision.kind === 'review'
        ? { state: 'not_kept', keyId: null, sealed: null, truncated: false }
        : item.body === 'none'
          ? { state: 'not_kept', keyId: null, sealed: null, truncated: false }
          : item.body
            ? { state: 'stored', keyId: item.body.keyId, sealed: item.body.sealed, truncated: item.body.truncated }
            : { state: 'pending', keyId: null, sealed: null, truncated: false };

    const rows = await tx.execute<{ id: string; conversation_id: string | null }>(sql`
      insert into coldoutbox.mail_messages
        (workspace_id, mailbox_id, conversation_id, provider_message_id, provider_thread_id, provider_version,
         internet_message_id, in_reply_to, reference_ids, direction, from_address, from_name, to_addresses,
         cc_addresses, subject, sent_at, received_at, unread, folder, provider_folder_id, body_state, body_key_id,
         body_sealed, body_truncated, auto_kind)
      values (${workspaceId}, ${mailboxId}, ${conversationId}, ${m.providerMessageId}, ${m.providerThreadId},
              ${m.version}, ${m.internetMessageId}, ${m.inReplyTo}, ${sql.param(m.references)}::text[], ${m.direction},
              ${m.fromAddress}, ${m.fromName}, ${sql.param(m.to)}::text[], ${sql.param(m.cc)}::text[], ${m.subject},
              ${m.sentAt}, ${m.receivedAt}, ${m.unread}, ${m.folder}, ${m.providerFolderId}, ${body.state},
              ${body.keyId}, ${body.sealed}, ${body.truncated}, ${m.autoKind ?? null})
      on conflict (mailbox_id, provider_message_id) do update set
        conversation_id = coalesce(coldoutbox.mail_messages.conversation_id, excluded.conversation_id),
        -- A message held for review kept no recipients or reply headers; a kept one gets them now.
        to_addresses = case when excluded.conversation_id is not null then excluded.to_addresses else coldoutbox.mail_messages.to_addresses end,
        cc_addresses = case when excluded.conversation_id is not null then excluded.cc_addresses else coldoutbox.mail_messages.cc_addresses end,
        reference_ids = case when excluded.conversation_id is not null then excluded.reference_ids else coldoutbox.mail_messages.reference_ids end,
        in_reply_to = case when excluded.conversation_id is not null then excluded.in_reply_to else coldoutbox.mail_messages.in_reply_to end,
        internet_message_id = case when excluded.conversation_id is not null then excluded.internet_message_id else coldoutbox.mail_messages.internet_message_id end,
        provider_version = excluded.provider_version,
        unread = excluded.unread,
        folder = excluded.folder,
        provider_folder_id = excluded.provider_folder_id,
        removed_at = null,
        auto_kind = coalesce(coldoutbox.mail_messages.auto_kind, excluded.auto_kind),
        body_state = case when coldoutbox.mail_messages.body_state = 'stored' then 'stored'
                          when excluded.conversation_id is null and coldoutbox.mail_messages.conversation_id is null then 'not_kept'
                          else excluded.body_state end,
        body_key_id = case when coldoutbox.mail_messages.body_state = 'stored' then coldoutbox.mail_messages.body_key_id
                           when excluded.conversation_id is null and coldoutbox.mail_messages.conversation_id is null then null
                           else excluded.body_key_id end,
        body_sealed = case when coldoutbox.mail_messages.body_state = 'stored' then coldoutbox.mail_messages.body_sealed
                           when excluded.conversation_id is null and coldoutbox.mail_messages.conversation_id is null then null
                           else excluded.body_sealed end,
        body_truncated = case when coldoutbox.mail_messages.body_state = 'stored' then coldoutbox.mail_messages.body_truncated
                              else excluded.body_truncated end,
        updated_at = now()
      where excluded.provider_version >= coldoutbox.mail_messages.provider_version
      returning id, conversation_id`);
    const row = rows.rows[0];
    if (!row) {
      skippedOlder += 1;
      continue;
    }
    saved += 1;
    if (row.conversation_id) {
      touched.add(row.conversation_id);
      // A held message that now belongs to a kept conversation needs no decision any more.
      await tx.execute(sql`
        update coldoutbox.mail_match_reviews set status = 'linked', resolved_at = now()
         where workspace_id = ${workspaceId} and message_id = ${row.id} and status = 'open'`);
    }
    if (item.decision.kind === 'review' && !row.conversation_id) {
      await tx.execute(sql`
        insert into coldoutbox.mail_match_reviews (workspace_id, mailbox_id, message_id, candidate_conversation_id, reason)
        values (${workspaceId}, ${mailboxId}, ${row.id}, ${item.decision.candidateConversationId}, 'subject_only')
        on conflict (message_id) do nothing`);
    }
  }
  await refreshConversations(tx, workspaceId, [...touched]);
  return { saved, skippedOlder, conversations: touched };
}

/**
 * Recount conversations from their messages, so totals never drift whatever
 * order events arrive in. The subject is the earliest message's, whichever
 * message was saved first (the subject key, without reply prefixes, is the same).
 */
export async function refreshConversations(tx: Transaction, workspaceId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute(sql`
    update coldoutbox.mail_conversations c set
      subject = coalesce((
        select m.subject from coldoutbox.mail_messages m
         where m.conversation_id = c.id order by m.received_at, m.id limit 1), c.subject),
      (message_count, unread_count, first_message_at, last_message_at, last_inbound_at) = (
        select count(*)::int,
               (count(*) filter (where m.unread and m.direction = 'inbound'))::int,
               min(m.received_at), max(m.received_at),
               max(m.received_at) filter (where m.direction = 'inbound')
          from coldoutbox.mail_messages m
         where m.conversation_id = c.id and m.removed_at is null)
     where c.workspace_id = ${workspaceId} and c.id = any(${sql.param(ids)}::uuid[])`);
}

/** Gmail: a message deleted at history `version`. An older add replayed later cannot bring it back. */
export async function markDeleted(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  removals: { id: string; version: number }[],
): Promise<number> {
  const touched: string[] = [];
  for (const r of removals) {
    const rows = await tx.execute<{ conversation_id: string | null }>(sql`
      update coldoutbox.mail_messages set removed_at = now(), provider_version = ${r.version}, updated_at = now()
       where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and provider_message_id = ${r.id}
         and provider_version <= ${r.version}
      returning conversation_id`);
    for (const row of rows.rows) if (row.conversation_id) touched.push(row.conversation_id);
  }
  await refreshConversations(tx, workspaceId, touched);
  return touched.length;
}

/**
 * Graph: messages that left a folder. Only a message still recorded in that
 * folder is marked removed; one that already arrived in its new folder (same
 * immutable ID) is left alone, and a later arrival clears the mark.
 */
export async function markLeftFolder(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  folderId: string,
  providerMessageIds: string[],
): Promise<number> {
  if (providerMessageIds.length === 0) return 0;
  const rows = await tx.execute<{ conversation_id: string | null }>(sql`
    update coldoutbox.mail_messages set removed_at = now(), updated_at = now()
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}
       and provider_message_id = any(${sql.param(providerMessageIds)}::text[])
       and provider_folder_id = ${folderId} and removed_at is null
    returning conversation_id`);
  const touched = rows.rows.map((r) => r.conversation_id).filter((id): id is string => !!id);
  await refreshConversations(tx, workspaceId, touched);
  return rows.rows.length;
}

/**
 * Graph: stored messages that arrived in a folder but whose headers could not be read again. Only where they are
 * now is recorded, so what was read before stays.
 */
export async function markArrived(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  messages: Pick<StoredMessageInput, 'providerMessageId' | 'version' | 'unread' | 'folder' | 'providerFolderId'>[],
): Promise<void> {
  const touched: string[] = [];
  for (const m of messages) {
    const rows = await tx.execute<{ conversation_id: string | null }>(sql`
      update coldoutbox.mail_messages set removed_at = null, folder = ${m.folder},
             provider_folder_id = ${m.providerFolderId}, unread = ${m.unread}, provider_version = ${m.version},
             updated_at = now()
       where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId}
         and provider_message_id = ${m.providerMessageId} and provider_version <= ${m.version}
      returning conversation_id`);
    for (const row of rows.rows) if (row.conversation_id) touched.push(row.conversation_id);
  }
  await refreshConversations(tx, workspaceId, touched);
}

/** Stop waiting for the text of messages that could not be read; a later successful read still stores it. */
export async function abandonBodies(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  providerMessageIds: string[],
): Promise<void> {
  if (providerMessageIds.length === 0) return;
  await tx.execute(sql`
    update coldoutbox.mail_messages set body_state = 'not_kept', updated_at = now()
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and body_state = 'pending'
       and provider_message_id = any(${sql.param(providerMessageIds)}::text[])`);
}

/** Messages in kept conversations whose body still has to be fetched. */
export async function pendingBodies(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  limit: number,
  /** Provider message IDs not to try now. */
  except: string[] = [],
): Promise<{ id: string; providerMessageId: string }[]> {
  const rows = await tx.execute<{ id: string; provider_message_id: string }>(sql`
    select id, provider_message_id from coldoutbox.mail_messages
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and body_state = 'pending'
       and conversation_id is not null and removed_at is null
       and not (provider_message_id = any(${sql.param(except)}::text[]))
     order by received_at desc limit ${limit}`);
  return rows.rows.map((r) => ({ id: r.id, providerMessageId: r.provider_message_id }));
}

export interface RefreshedHeaders {
  to: string[];
  cc: string[];
  internetMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
}

export async function saveBody(
  tx: Transaction,
  workspaceId: string,
  messageId: string,
  body: { keyId: string; sealed: Buffer; truncated: boolean } | null,
  headers?: RefreshedHeaders | null,
): Promise<void> {
  // A message linked from review was held with sender, subject and date only; its other headers arrive now.
  if (headers) {
    await tx.execute(sql`
      update coldoutbox.mail_messages set to_addresses = ${sql.param(headers.to)}::text[],
             cc_addresses = ${sql.param(headers.cc)}::text[], internet_message_id = ${headers.internetMessageId},
             in_reply_to = ${headers.inReplyTo}, reference_ids = ${sql.param(headers.references)}::text[]
       where workspace_id = ${workspaceId} and id = ${messageId} and body_state = 'pending'`);
  }
  if (body) {
    await tx.execute(sql`
      update coldoutbox.mail_messages set body_state = 'stored', body_key_id = ${body.keyId}, body_sealed = ${body.sealed},
             body_truncated = ${body.truncated}, updated_at = now()
       where workspace_id = ${workspaceId} and id = ${messageId} and body_state = 'pending'`);
  } else {
    await tx.execute(sql`
      update coldoutbox.mail_messages set body_state = 'not_kept', updated_at = now()
       where workspace_id = ${workspaceId} and id = ${messageId} and body_state = 'pending'`);
  }
}

/**
 * A kept message as the signal rules read it, once its text arrived after it was saved. `linkedAddresses` are the
 * lead addresses of its conversation when a person linked it from review; otherwise empty.
 */
export async function filledMessage(
  tx: Transaction,
  workspaceId: string,
  messageId: string,
): Promise<{
  providerMessageId: string;
  providerThreadId: string;
  conversationId: string;
  fromAddress: string | null;
  fromName: string | null;
  subject: string;
  receivedAt: Date;
  inReplyTo: string | null;
  references: string[];
  leadIds: string[];
  linkedAddresses: string[];
} | null> {
  const rows = await tx.execute<{
    provider_message_id: string;
    provider_thread_id: string;
    conversation_id: string;
    from_address: string | null;
    from_name: string | null;
    subject: string;
    received_at: string;
    in_reply_to: string | null;
    reference_ids: string[];
    lead_ids: string[];
    linked_addresses: string[];
  }>(sql`
    select m.provider_message_id, m.provider_thread_id, m.conversation_id, m.from_address, m.from_name, m.subject,
           m.received_at::text as received_at, m.in_reply_to, m.reference_ids,
           array(select cl.lead_id::text from coldoutbox.conversation_leads cl
                  where cl.workspace_id = m.workspace_id and cl.conversation_id = m.conversation_id) as lead_ids,
           array(select l.email_key from coldoutbox.mail_match_reviews r
                   join coldoutbox.conversation_leads cl
                     on cl.workspace_id = r.workspace_id and cl.conversation_id = m.conversation_id
                   join coldoutbox.leads l on l.workspace_id = cl.workspace_id and l.id = cl.lead_id
                  where r.workspace_id = m.workspace_id and r.message_id = m.id
                    and r.status = 'linked' and r.resolved_by is not null) as linked_addresses
      from coldoutbox.mail_messages m
     where m.workspace_id = ${workspaceId} and m.id = ${messageId} and m.conversation_id is not null`);
  const r = rows.rows[0];
  return r
    ? {
        providerMessageId: r.provider_message_id,
        providerThreadId: r.provider_thread_id,
        conversationId: r.conversation_id,
        fromAddress: r.from_address,
        fromName: r.from_name,
        subject: r.subject,
        receivedAt: new Date(r.received_at),
        inReplyTo: r.in_reply_to,
        references: r.reference_ids,
        leadIds: r.lead_ids,
        linkedAddresses: r.linked_addresses,
      }
    : null;
}

/** The names of the leads with these addresses or IDs, for reading who an automatic reply is about. */
export async function leadNames(
  tx: Transaction,
  workspaceId: string,
  input: { addresses?: readonly string[]; leadIds?: readonly string[] },
): Promise<{ address: string; firstName: string | null; lastName: string | null; fullName: string | null }[]> {
  const rows = await tx.execute<{
    email_key: string;
    first_name: string | null;
    last_name: string | null;
    full_name: string | null;
  }>(sql`
    select email_key, first_name, last_name, full_name from coldoutbox.leads
     where workspace_id = ${workspaceId}
       and (email_key = any(${sql.param([...(input.addresses ?? [])])}::text[])
         or id = any(${sql.param([...(input.leadIds ?? [])])}::uuid[]))`);
  return rows.rows.map((r) => ({
    address: r.email_key,
    firstName: r.first_name,
    lastName: r.last_name,
    fullName: r.full_name,
  }));
}

/** Label a kept message as automated, so it is never read as a person's reply. */
export async function setAutoKind(
  tx: Transaction,
  workspaceId: string,
  messageId: string,
  autoKind: NonNullable<StoredMessageInput['autoKind']>,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.mail_messages set auto_kind = coalesce(auto_kind, ${autoKind}), updated_at = now()
     where workspace_id = ${workspaceId} and id = ${messageId}`);
}

// ---------------------------------------------------------------------------
// Microsoft Graph folders
// ---------------------------------------------------------------------------

export interface FolderRecord {
  folderId: string;
  name: string;
  wellKnown: string | null;
  nextLink: string | null;
  deltaLink: string | null;
  lastSyncedAt: Date | null;
}

export async function listFolders(tx: Transaction, workspaceId: string, mailboxId: string): Promise<FolderRecord[]> {
  const rows = await tx.execute<{
    folder_id: string;
    name: string;
    well_known: string | null;
    next_link: string | null;
    delta_link: string | null;
    last_synced_at: Date | null;
  }>(sql`
    select folder_id, name, well_known, next_link, delta_link, last_synced_at from coldoutbox.mailbox_folders
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and removed_at is null
     order by case well_known when 'inbox' then 0 when 'sentitems' then 1 else 2 end, folder_id`);
  return rows.rows.map((r) => ({
    folderId: r.folder_id,
    name: r.name,
    wellKnown: r.well_known,
    nextLink: r.next_link,
    deltaLink: r.delta_link,
    lastSyncedAt: r.last_synced_at ? new Date(r.last_synced_at) : null,
  }));
}

/** Record the folders Graph reports now. New ones start a first round; ones that vanished stop being synced. */
export async function syncFolderList(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  folders: { id: string; name: string; wellKnown: string | null }[],
): Promise<void> {
  for (const f of folders) {
    await tx.execute(sql`
      insert into coldoutbox.mailbox_folders (workspace_id, mailbox_id, folder_id, name, well_known)
      values (${workspaceId}, ${mailboxId}, ${f.id}, ${f.name}, ${f.wellKnown})
      on conflict (mailbox_id, folder_id) do update set name = excluded.name, well_known = excluded.well_known,
        removed_at = null`);
  }
  await tx.execute(sql`
    update coldoutbox.mailbox_folders set removed_at = now()
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and removed_at is null
       and not (folder_id = any(${sql.param(folders.map((f) => f.id))}::text[]))`);
}

export async function saveFolderPosition(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  folderId: string,
  position: { nextLink: string | null; deltaLink: string | null; reset?: boolean },
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.mailbox_folders set
      next_link = ${position.nextLink},
      delta_link = case when ${position.reset ?? false} then null else coalesce(${position.deltaLink}, delta_link) end,
      resets = resets + ${position.reset ? 1 : 0},
      last_synced_at = case when ${position.nextLink === null && !position.reset} then now() else last_synced_at end
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and folder_id = ${folderId}`);
}

/**
 * Leads of the messages this mailbox submitted, by Message-ID. A reply can be synced before the Sent copy of the
 * message it answers, or the copy may be gone: the send record still says whom it was written to.
 */
export async function leadsByOutreachMessageIds(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  messageIds: string[],
): Promise<Map<string, string[]>> {
  if (messageIds.length === 0) return new Map();
  const rows = await tx.execute<{ internet_message_id: string; lead_ids: string[] }>(sql`
    select internet_message_id, array_agg(distinct lead_id) as lead_ids from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and submitted_at is not null
       and lead_id is not null and internet_message_id = any(${sql.param(messageIds)}::text[])
     group by internet_message_id`);
  return new Map(rows.rows.map((r) => [r.internet_message_id, r.lead_ids]));
}

/** When this mailbox first handed outreach to the provider, or null. Nothing received earlier can answer it. */
export async function firstOutreachAt(tx: Transaction, workspaceId: string, mailboxId: string): Promise<number | null> {
  const rows = await tx.execute<{ since: string | null }>(sql`
    select min(submitted_at)::text as since from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and submitted_at is not null
       and kind in ('campaign', 'manual', 'reply')`);
  const since = rows.rows[0]?.since;
  return since ? Date.parse(since) : null;
}

/**
 * Manual emails (Compose) this mailbox handed to the provider, among the threads and Message-IDs of a batch:
 * their own sent copy and the replies to them are kept, even when the recipient is not a lead. Matched only
 * by the provider thread, the message's own IDs and reply headers, never by an address alone.
 */
export async function manualSentMatches(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  batch: { threadIds: string[]; messageIds: string[]; providerIds: string[] },
): Promise<{ threads: Set<string>; messageIds: Set<string>; providerIds: Set<string> }> {
  const empty = { threads: new Set<string>(), messageIds: new Set<string>(), providerIds: new Set<string>() };
  if (batch.threadIds.length + batch.messageIds.length + batch.providerIds.length === 0) return empty;
  const rows = await tx.execute<{
    provider_thread_id: string | null;
    internet_message_id: string | null;
    provider_message_id: string | null;
  }>(sql`
    select provider_thread_id, internet_message_id, provider_message_id from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and mailbox_id = ${mailboxId} and kind = 'manual'
       and status in ('accepted', 'sent', 'unknown')
       and (provider_thread_id = any(${sql.param(batch.threadIds)}::text[])
         or internet_message_id = any(${sql.param(batch.messageIds)}::text[])
         or provider_message_id = any(${sql.param(batch.providerIds)}::text[]))`);
  for (const r of rows.rows) {
    if (r.provider_thread_id) empty.threads.add(r.provider_thread_id);
    if (r.internet_message_id) empty.messageIds.add(r.internet_message_id);
    if (r.provider_message_id) empty.providerIds.add(r.provider_message_id);
  }
  return empty;
}

/** Link confirmed manual emails to the conversation their sent copy was kept in (once). */
export async function linkManualConversations(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
): Promise<number> {
  const res = await tx.execute(sql`
    update coldoutbox.send_intents i set conversation_id = m.conversation_id, updated_at = now()
      from coldoutbox.mail_messages m
     where i.workspace_id = ${workspaceId} and i.mailbox_id = ${mailboxId} and i.kind = 'manual'
       and i.conversation_id is null and i.status in ('accepted', 'sent', 'unknown')
       and m.workspace_id = i.workspace_id and m.mailbox_id = i.mailbox_id and m.direction = 'outbound'
       and m.conversation_id is not null and m.removed_at is null
       and (m.provider_message_id = i.provider_message_id
            or (i.internet_message_id is not null and m.internet_message_id = i.internet_message_id))`);
  return res.rowCount ?? 0;
}
