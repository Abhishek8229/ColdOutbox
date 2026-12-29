import { domainOf, type MailAddress } from './addresses.ts';
import { subjectKey } from './headers.ts';

/**
 * Which synced messages ColdOutbox keeps, and in which conversation (1.51).
 *
 * A mailbox can hold personal and unrelated mail. ColdOutbox keeps a message
 * only when it belongs to a work conversation the workspace is authorized to
 * see, decided in this order:
 *
 * 1. Provider thread. The message is in a provider thread (Gmail thread ID,
 *    Microsoft Graph conversation ID) that already holds a kept conversation
 *    in the same mailbox.
 * 2. Lead address. The message is from a lead's exact address, or sent to it by
 *    this mailbox, and there was outreach to that lead: ColdOutbox submitted a
 *    message to the address (only mail after it counts), or the imported history
 *    records earlier contact. A lead's address alone, and anyone merely copied,
 *    says nothing about whether a message is about that outreach.
 * 3. Reply headers. In-Reply-To or References names the Message-ID of a kept
 *    message, or of outreach submitted, in the same mailbox (RFC 5322 threading).
 *
 * Subjects are never enough. When the only link is a matching subject from
 * the domain of a lead in that conversation, the message is held for a person
 * to review: only its sender, subject and date are kept, no body. Everything
 * else is left in the mailbox and never stored.
 */

export interface MessageFacts {
  providerThreadId: string;
  internetMessageId: string | null;
  inReplyTo: string | null;
  references: readonly string[];
  from: MailAddress | null;
  to: readonly MailAddress[];
  cc: readonly MailAddress[];
  subject: string;
  receivedAt?: Date;
}

export interface KnownConversation {
  id: string;
  leadIds: readonly string[];
}

export interface SubjectCandidate {
  id: string;
  /** Email domains of the conversation's leads. */
  leadDomains: readonly string[];
}

export interface MatchContext {
  /** The mailbox's own address and aliases (comparison keys). */
  ownAddresses: ReadonlySet<string>;
  /** Lead ID by address comparison key, for the addresses in this batch. */
  leadByAddress: ReadonlyMap<string, string>;
  /**
   * Outreach evidence by address: the time of the first message ColdOutbox submitted to it, or null when only
   * the imported history records contact. Addresses without an entry had no outreach.
   */
  outreachSince: ReadonlyMap<string, number | null>;
  /** Kept conversation by provider thread ID, in this mailbox. */
  conversationByThread: ReadonlyMap<string, KnownConversation>;
  /** Kept conversation by the Message-ID of one of its messages, in this mailbox. */
  conversationByMessageId: ReadonlyMap<string, KnownConversation>;
  /** Lead IDs by the Message-ID of outreach this mailbox submitted, whether or not its Sent copy is kept yet. */
  outreachByMessageId?: ReadonlyMap<string, readonly string[]>;
  /** Kept conversations by subject key, in this mailbox. */
  conversationsBySubject: ReadonlyMap<string, readonly SubjectCandidate[]>;
  /** Provider message IDs a person said were not related. */
  dismissed: ReadonlySet<string>;
}

export type MatchBasis = 'thread' | 'lead_address' | 'reply_headers';

export type MatchDecision =
  | {
      kind: 'include';
      basis: MatchBasis;
      /** The existing conversation, or null to start one for this provider thread. */
      conversationId: string | null;
      leadIds: string[];
    }
  | { kind: 'review'; reason: 'subject_only'; candidateConversationId: string }
  | { kind: 'exclude'; reason: 'not_work' | 'dismissed' };

/** Everyone on the message except the mailbox itself. */
export function counterparts(facts: Pick<MessageFacts, 'from' | 'to' | 'cc'>, own: ReadonlySet<string>): string[] {
  const all = [facts.from, ...facts.to, ...facts.cc].filter((a): a is MailAddress => a !== null);
  return [...new Set(all.map((a) => a.address).filter((a) => !own.has(a)))];
}

/** Whether the mailbox sent the message (From is the mailbox or one of its aliases). */
export function isOutbound(facts: Pick<MessageFacts, 'from'>, own: ReadonlySet<string>): boolean {
  return facts.from !== null && own.has(facts.from.address);
}

export function matchMessage(providerMessageId: string, facts: MessageFacts, ctx: MatchContext): MatchDecision {
  if (ctx.dismissed.has(providerMessageId)) return { kind: 'exclude', reason: 'dismissed' };
  const others = counterparts(facts, ctx.ownAddresses);
  const leadIds = [...new Set(others.map((a) => ctx.leadByAddress.get(a)).filter((id): id is string => !!id))];

  const thread = ctx.conversationByThread.get(facts.providerThreadId);
  if (thread) {
    return { kind: 'include', basis: 'thread', conversationId: thread.id, leadIds: union(thread.leadIds, leadIds) };
  }
  const contacted = outreachParties(facts, ctx);
  if (contacted.length > 0) return { kind: 'include', basis: 'lead_address', conversationId: null, leadIds: contacted };

  const references = [facts.inReplyTo, ...facts.references].filter((id): id is string => !!id);
  const referenced = references
    .map((id) => ctx.conversationByMessageId.get(id))
    .find((c): c is KnownConversation => c !== undefined);
  const written = references.map((id) => ctx.outreachByMessageId?.get(id)).find((ids) => ids !== undefined);
  if (referenced || written) {
    const answered = union(referenced?.leadIds ?? [], written ?? []);
    return { kind: 'include', basis: 'reply_headers', conversationId: null, leadIds: answered };
  }

  const key = subjectKey(facts.subject);
  if (key !== '' && others.length > 0) {
    const domains = new Set(others.map(domainOf));
    const candidate = (ctx.conversationsBySubject.get(key) ?? []).find((c) =>
      c.leadDomains.some((d) => domains.has(d)),
    );
    if (candidate) return { kind: 'review', reason: 'subject_only', candidateConversationId: candidate.id };
  }
  return { kind: 'exclude', reason: 'not_work' };
}

/** The leads whose own address sent the message, or was written to by this mailbox, after outreach to them. */
function outreachParties(facts: MessageFacts, ctx: MatchContext): string[] {
  const outbound = isOutbound(facts, ctx.ownAddresses);
  const parties = outbound ? facts.to.map((a) => a.address) : facts.from ? [facts.from.address] : [];
  return [
    ...new Set(
      parties.flatMap((address) => {
        const lead = ctx.leadByAddress.get(address);
        const since = ctx.outreachSince.get(address);
        if (!lead || since === undefined) return [];
        if (since !== null && facts.receivedAt && facts.receivedAt.getTime() < since - 60_000) return [];
        return [lead];
      }),
    ),
  ];
}

function union(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}
