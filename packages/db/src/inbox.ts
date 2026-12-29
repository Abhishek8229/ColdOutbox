import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './client.ts';

/**
 * Unified inbox reads (1.51) and lead conversation history (1.30). Every read
 * takes the list of mailboxes the person may read (readableMailboxIds) and
 * returns nothing from any other mailbox, so a member without message access
 * learns nothing about its conversations.
 */

export interface ConversationListQuery {
  workspaceId: string;
  readable: string[];
  mailboxId?: string | null;
  domain?: string | null;
  /** Exact participant address (comparison key). */
  sender?: string | null;
  search?: string | null;
  unreadOnly?: boolean;
  leadId?: string | null;
  /** Only these conversations. */
  ids?: string[];
  /** Warm-up (delivery test) threads instead of outreach ones. They never mix. */
  warmup?: boolean;
  /** Include conversations whose messages were all deleted in the mailbox. */
  includeEmpty?: boolean;
  cursor?: { lastMessageAt: string; id: string } | null;
  limit: number;
}

export interface ConversationSummaryRow {
  id: string;
  mailboxId: string;
  mailboxEmail: string;
  provider: string;
  mailboxStatus: string;
  subject: string;
  participants: string[];
  messageCount: number;
  unreadCount: number;
  lastMessageAt: Date;
  lastInboundAt: Date | null;
  lastFromAddress: string | null;
  lastFromName: string | null;
  lastDirection: string | null;
  lastBodyKeyId: string | null;
  lastBodySealed: Buffer | null;
  lastMessageId: string | null;
  lastProviderMessageId: string | null;
  leads: { id: string; email: string; name: string | null }[];
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function listConversations(tx: Transaction, q: ConversationListQuery): Promise<ConversationSummaryRow[]> {
  if (q.readable.length === 0) return [];
  const where: SQL[] = [
    sql`c.workspace_id = ${q.workspaceId}`,
    sql`c.mailbox_id = any(${sql.param(q.readable)}::uuid[])`,
  ];
  // A lookup by ID (a single conversation) finds either kind; every list shows one kind only.
  if (!q.ids) where.push(q.warmup ? sql`c.warmup` : sql`not c.warmup`);
  if (!q.includeEmpty) where.push(sql`c.message_count > 0`);
  if (q.ids) where.push(sql`c.id = any(${sql.param(q.ids)}::uuid[])`);
  if (q.mailboxId) where.push(sql`c.mailbox_id = ${q.mailboxId}`);
  if (q.domain) where.push(sql`mb.domain = ${q.domain}`);
  if (q.sender) where.push(sql`${q.sender} = any(c.participants)`);
  if (q.unreadOnly) where.push(sql`c.unread_count > 0`);
  if (q.leadId) {
    where.push(sql`exists (select 1 from coldoutbox.conversation_leads x
                            where x.conversation_id = c.id and x.lead_id = ${q.leadId})`);
  }
  if (q.search) {
    const like = `%${escapeLike(q.search.toLowerCase())}%`;
    where.push(sql`(lower(c.subject) like ${like}
                    or exists (select 1 from unnest(c.participants) p where p like ${like})
                    or exists (select 1 from coldoutbox.conversation_leads x
                                 join coldoutbox.leads l on l.workspace_id = x.workspace_id and l.id = x.lead_id
                                where x.conversation_id = c.id
                                  and lower(coalesce(l.full_name, '') || ' ' || coalesce(l.company, '')) like ${like}))`);
  }
  if (q.cursor) {
    where.push(sql`(c.last_message_at, c.id) < (${q.cursor.lastMessageAt}::timestamptz, ${q.cursor.id}::uuid)`);
  }
  const rows = await tx.execute<{
    id: string;
    mailbox_id: string;
    mailbox_email: string;
    provider: string;
    mailbox_status: string;
    subject: string;
    participants: string[];
    message_count: number;
    unread_count: number;
    last_message_at: Date;
    last_inbound_at: Date | null;
    last_from_address: string | null;
    last_from_name: string | null;
    last_direction: string | null;
    last_body_key_id: string | null;
    last_body_sealed: Buffer | null;
    last_message_id: string | null;
    last_provider_message_id: string | null;
    leads: { id: string; email: string; name: string | null }[] | null;
  }>(sql`
    select c.id, c.mailbox_id, mb.email as mailbox_email, mb.provider, mb.status as mailbox_status, c.subject,
           c.participants, c.message_count, c.unread_count, c.last_message_at, c.last_inbound_at,
           lm.from_address as last_from_address, lm.from_name as last_from_name, lm.direction as last_direction,
           lm.body_key_id as last_body_key_id, lm.body_sealed as last_body_sealed, lm.id as last_message_id,
           lm.provider_message_id as last_provider_message_id,
           (select json_agg(json_build_object('id', l.id, 'email', l.email, 'name', l.full_name) order by l.email)
              from coldoutbox.conversation_leads x
              join coldoutbox.leads l on l.workspace_id = x.workspace_id and l.id = x.lead_id
             where x.conversation_id = c.id) as leads
      from coldoutbox.mail_conversations c
      join coldoutbox.mailboxes mb on mb.workspace_id = c.workspace_id and mb.id = c.mailbox_id
      left join lateral (
        select m.id, m.provider_message_id, m.from_address, m.from_name, m.direction, m.body_key_id, m.body_sealed
          from coldoutbox.mail_messages m
         where m.conversation_id = c.id and m.removed_at is null
         order by m.received_at desc, m.id desc limit 1) lm on true
     where ${sql.join(where, sql` and `)}
     order by c.last_message_at desc, c.id desc
     limit ${q.limit}`);
  return rows.rows.map((r) => ({
    id: r.id,
    mailboxId: r.mailbox_id,
    mailboxEmail: r.mailbox_email,
    provider: r.provider,
    mailboxStatus: r.mailbox_status,
    subject: r.subject,
    participants: r.participants,
    messageCount: r.message_count,
    unreadCount: r.unread_count,
    lastMessageAt: new Date(r.last_message_at),
    lastInboundAt: r.last_inbound_at ? new Date(r.last_inbound_at) : null,
    lastFromAddress: r.last_from_address,
    lastFromName: r.last_from_name,
    lastDirection: r.last_direction,
    lastBodyKeyId: r.last_body_key_id,
    lastBodySealed: r.last_body_sealed,
    lastMessageId: r.last_message_id,
    lastProviderMessageId: r.last_provider_message_id,
    leads: r.leads ?? [],
  }));
}

export interface ConversationMessageRow {
  id: string;
  providerMessageId: string;
  direction: 'inbound' | 'outbound';
  fromAddress: string | null;
  fromName: string | null;
  to: string[];
  cc: string[];
  subject: string;
  sentAt: Date | null;
  receivedAt: Date;
  unread: boolean;
  folder: string;
  bodyState: 'stored' | 'pending' | 'not_kept';
  bodyKeyId: string | null;
  bodySealed: Buffer | null;
  bodyTruncated: boolean;
  removed: boolean;
  autoKind: 'delivery_report' | 'out_of_office' | 'auto_reply' | null;
}

/** Most messages one thread view returns; the newest are kept when a conversation is longer. */
export const MAX_THREAD_MESSAGES = 200;

export interface ConversationDetailRow {
  summary: ConversationSummaryRow;
  messages: ConversationMessageRow[];
}

export async function getConversation(
  tx: Transaction,
  workspaceId: string,
  readable: string[],
  conversationId: string,
): Promise<ConversationDetailRow | null> {
  const [single] = await listConversations(tx, {
    workspaceId,
    readable,
    ids: [conversationId],
    includeEmpty: true,
    limit: 1,
  });
  if (!single) return null;
  const rows = await tx.execute<{
    id: string;
    provider_message_id: string;
    direction: 'inbound' | 'outbound';
    from_address: string | null;
    from_name: string | null;
    to_addresses: string[];
    cc_addresses: string[];
    subject: string;
    sent_at: Date | null;
    received_at: Date;
    unread: boolean;
    folder: string;
    body_state: 'stored' | 'pending' | 'not_kept';
    body_key_id: string | null;
    body_sealed: Buffer | null;
    body_truncated: boolean;
    removed_at: Date | null;
    auto_kind: 'delivery_report' | 'out_of_office' | 'auto_reply' | null;
  }>(sql`
    select id, provider_message_id, direction, from_address, from_name, to_addresses, cc_addresses, subject, sent_at, received_at,
           unread, folder, body_state, body_key_id, body_sealed, body_truncated, removed_at, auto_kind
      from coldoutbox.mail_messages
     where workspace_id = ${workspaceId} and conversation_id = ${conversationId}
     order by received_at desc, id desc
     limit ${MAX_THREAD_MESSAGES}`);
  return {
    summary: single,
    // The newest messages, shown oldest first.
    messages: [...rows.rows].reverse().map((r) => ({
      id: r.id,
      providerMessageId: r.provider_message_id,
      direction: r.direction,
      fromAddress: r.from_address,
      fromName: r.from_name,
      to: r.to_addresses,
      cc: r.cc_addresses,
      subject: r.subject,
      sentAt: r.sent_at ? new Date(r.sent_at) : null,
      receivedAt: new Date(r.received_at),
      unread: r.unread,
      folder: r.folder,
      bodyState: r.body_state,
      bodyKeyId: r.body_key_id,
      bodySealed: r.body_sealed,
      bodyTruncated: r.body_truncated,
      removed: r.removed_at !== null,
      autoKind: r.auto_kind,
    })),
  };
}

export interface InboxCounts {
  conversations: number;
  unread: number;
  openReviews: number;
}

export async function inboxCounts(
  tx: Transaction,
  workspaceId: string,
  readable: string[],
  warmup = false,
): Promise<InboxCounts> {
  if (readable.length === 0) return { conversations: 0, unread: 0, openReviews: 0 };
  const rows = await tx.execute<{ conversations: number; unread: number; reviews: number }>(sql`
    select (select count(*)::int from coldoutbox.mail_conversations
             where workspace_id = ${workspaceId} and mailbox_id = any(${sql.param(readable)}::uuid[])
               and message_count > 0 and warmup = ${warmup}) as conversations,
           (select count(*)::int from coldoutbox.mail_conversations
             where workspace_id = ${workspaceId} and mailbox_id = any(${sql.param(readable)}::uuid[])
               and unread_count > 0 and warmup = ${warmup}) as unread,
           (select count(*)::int from coldoutbox.mail_match_reviews
             where workspace_id = ${workspaceId} and mailbox_id = any(${sql.param(readable)}::uuid[])
               and status = 'open') as reviews`);
  const r = rows.rows[0];
  return { conversations: r?.conversations ?? 0, unread: r?.unread ?? 0, openReviews: r?.reviews ?? 0 };
}

/** Senders across readable conversations, for the sender filter. */
export async function inboxSenders(
  tx: Transaction,
  workspaceId: string,
  readable: string[],
  limit = 200,
): Promise<{ address: string; conversations: number }[]> {
  if (readable.length === 0) return [];
  const rows = await tx.execute<{ address: string; n: number }>(sql`
    select p as address, count(*)::int as n
      from coldoutbox.mail_conversations c, unnest(c.participants) p
     where c.workspace_id = ${workspaceId} and c.mailbox_id = any(${sql.param(readable)}::uuid[])
       and c.message_count > 0 and not c.warmup
     group by p order by count(*) desc, p limit ${limit}`);
  return rows.rows.map((r) => ({ address: r.address, conversations: r.n }));
}

export interface ReviewRow {
  id: string;
  mailboxId: string;
  mailboxEmail: string;
  fromAddress: string | null;
  fromName: string | null;
  subject: string;
  receivedAt: Date;
  candidateConversationId: string;
  candidateSubject: string;
  candidateLeads: { id: string; email: string; name: string | null }[];
  createdAt: Date;
}

export async function listReviews(tx: Transaction, workspaceId: string, readable: string[]): Promise<ReviewRow[]> {
  if (readable.length === 0) return [];
  const rows = await tx.execute<{
    id: string;
    mailbox_id: string;
    mailbox_email: string;
    from_address: string | null;
    from_name: string | null;
    subject: string;
    received_at: Date;
    candidate_conversation_id: string;
    candidate_subject: string;
    candidate_leads: { id: string; email: string; name: string | null }[] | null;
    created_at: Date;
  }>(sql`
    select r.id, r.mailbox_id, mb.email as mailbox_email, m.from_address, m.from_name, m.subject, m.received_at,
           r.candidate_conversation_id, c.subject as candidate_subject,
           (select json_agg(json_build_object('id', l.id, 'email', l.email, 'name', l.full_name) order by l.email)
              from coldoutbox.conversation_leads x
              join coldoutbox.leads l on l.workspace_id = x.workspace_id and l.id = x.lead_id
             where x.conversation_id = c.id) as candidate_leads,
           r.created_at
      from coldoutbox.mail_match_reviews r
      join coldoutbox.mail_messages m on m.workspace_id = r.workspace_id and m.id = r.message_id
      join coldoutbox.mail_conversations c on c.workspace_id = r.workspace_id and c.id = r.candidate_conversation_id
      join coldoutbox.mailboxes mb on mb.workspace_id = r.workspace_id and mb.id = r.mailbox_id
     where r.workspace_id = ${workspaceId} and r.status = 'open' and m.conversation_id is null
       and r.mailbox_id = any(${sql.param(readable)}::uuid[])
     order by r.created_at desc limit 100`);
  return rows.rows.map((r) => ({
    id: r.id,
    mailboxId: r.mailbox_id,
    mailboxEmail: r.mailbox_email,
    fromAddress: r.from_address,
    fromName: r.from_name,
    subject: r.subject,
    receivedAt: new Date(r.received_at),
    candidateConversationId: r.candidate_conversation_id,
    candidateSubject: r.candidate_subject,
    candidateLeads: r.candidate_leads ?? [],
    createdAt: new Date(r.created_at),
  }));
}

export interface ReviewTarget {
  id: string;
  mailboxId: string;
  messageId: string;
  providerMessageId: string;
  providerThreadId: string;
  subject: string;
  candidateConversationId: string;
}

export async function findOpenReview(
  tx: Transaction,
  workspaceId: string,
  readable: string[],
  reviewId: string,
): Promise<ReviewTarget | null> {
  if (readable.length === 0) return null;
  const rows = await tx.execute<{
    id: string;
    mailbox_id: string;
    message_id: string;
    provider_message_id: string;
    provider_thread_id: string;
    subject: string;
    candidate_conversation_id: string;
  }>(sql`
    select r.id, r.mailbox_id, r.message_id, m.provider_message_id, m.provider_thread_id, m.subject,
           r.candidate_conversation_id
      from coldoutbox.mail_match_reviews r
      join coldoutbox.mail_messages m on m.workspace_id = r.workspace_id and m.id = r.message_id
     where r.workspace_id = ${workspaceId} and r.id = ${reviewId} and r.status = 'open'
       and m.conversation_id is null
       and r.mailbox_id = any(${sql.param(readable)}::uuid[])
     for update of r`);
  const r = rows.rows[0];
  return r
    ? {
        id: r.id,
        mailboxId: r.mailbox_id,
        messageId: r.message_id,
        providerMessageId: r.provider_message_id,
        providerThreadId: r.provider_thread_id,
        subject: r.subject,
        candidateConversationId: r.candidate_conversation_id,
      }
    : null;
}

/**
 * A person confirmed the possible match: the message gets a conversation of
 * its own provider thread, linked to the candidate's leads, and its body is
 * fetched on the next sync. Later messages in that thread then match by
 * thread.
 */
export async function linkReview(
  tx: Transaction,
  workspaceId: string,
  review: ReviewTarget,
  userId: string,
  subjectKey: string,
): Promise<string> {
  const conv = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.mail_conversations (workspace_id, mailbox_id, provider_thread_id, subject, subject_key)
    values (${workspaceId}, ${review.mailboxId}, ${review.providerThreadId}, ${review.subject}, ${subjectKey})
    on conflict (mailbox_id, provider_thread_id) do update set subject = coldoutbox.mail_conversations.subject
    returning id`);
  const conversationId = conv.rows[0]?.id;
  if (!conversationId) throw new Error('conversation was not written');
  await tx.execute(sql`
    insert into coldoutbox.conversation_leads (workspace_id, conversation_id, lead_id)
    select ${workspaceId}, ${conversationId}, lead_id from coldoutbox.conversation_leads
     where workspace_id = ${workspaceId} and conversation_id = ${review.candidateConversationId}
    on conflict do nothing`);
  await tx.execute(sql`
    update coldoutbox.mail_messages set conversation_id = ${conversationId}, updated_at = now(),
           body_state = case when body_state = 'stored' then 'stored' else 'pending' end
     where workspace_id = ${workspaceId} and id = ${review.messageId}`);
  await tx.execute(sql`
    update coldoutbox.mail_conversations c set participants = coalesce((
      select array_agg(distinct p) from coldoutbox.mail_messages m,
             unnest(array[m.from_address] || m.to_addresses || m.cc_addresses) p
       where m.conversation_id = c.id and p is not null
         and p not in (select mb.email from coldoutbox.mailboxes mb where mb.id = c.mailbox_id)
         and p not in (select a.address from coldoutbox.mailbox_aliases a where a.mailbox_id = c.mailbox_id)), '{}')
     where c.workspace_id = ${workspaceId} and c.id = ${conversationId}`);
  await tx.execute(sql`
    update coldoutbox.mail_match_reviews set status = 'linked', resolved_by = ${userId}, resolved_at = now()
     where workspace_id = ${workspaceId} and id = ${review.id}`);
  await tx.execute(sql`
    update coldoutbox.mail_conversations c set
      (message_count, unread_count, first_message_at, last_message_at, last_inbound_at) = (
        select count(*)::int, (count(*) filter (where m.unread and m.direction = 'inbound'))::int,
               min(m.received_at), max(m.received_at), max(m.received_at) filter (where m.direction = 'inbound')
          from coldoutbox.mail_messages m where m.conversation_id = c.id and m.removed_at is null)
     where c.workspace_id = ${workspaceId} and c.id = ${conversationId}`);
  return conversationId;
}

/** Not related: delete the held message (and its review) and remember only a hash of its provider ID. */
export async function dismissReview(
  tx: Transaction,
  workspaceId: string,
  review: ReviewTarget,
  messageHash: string,
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.mail_dismissed (workspace_id, mailbox_id, message_hash)
    values (${workspaceId}, ${review.mailboxId}, ${messageHash}) on conflict do nothing`);
  await tx.execute(sql`
    delete from coldoutbox.mail_messages
     where workspace_id = ${workspaceId} and id = ${review.messageId} and conversation_id is null`);
}
