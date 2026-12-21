import {
  counterparts,
  domainOf,
  isOutbound,
  matchMessage,
  sealingContext,
  subjectKey,
  type MatchContext,
  type MatchDecision,
} from '@coldoutbox/core';
import {
  conversationsByMessageIds,
  conversationsBySubject,
  conversationsByThread,
  dismissedMessages,
  holdSyncLease,
  knownMessages,
  leadsByAddress,
  mailboxAddresses,
  persistMessages,
  saveCredential,
  saveSyncPosition,
  stillSyncing,
  withDbContext,
  type Database,
  type PersistItem,
  type StoredMessageInput,
  type Transaction,
} from '@coldoutbox/db';
import type { CredentialHolder, MessageBody, NormalizedMessage } from '@coldoutbox/providers';
import type { Keyring, Logger } from '@coldoutbox/runtime';

/** Thrown when the mailbox was disconnected or the lease lost: stop at once and save nothing more. */
export class SyncStopped extends Error {
  constructor() {
    super('The mailbox is no longer being synced by this worker.');
    this.name = 'SyncStopped';
  }
}

export const LEASE_SECONDS = 120;

export interface SyncContext {
  db: Database;
  keyring: Keyring;
  logger: Logger;
  workspaceId: string;
  mailboxId: string;
  mailboxEmail: string;
  leaseId: string;
  session: CredentialHolder;
  signal: AbortSignal;
  deadline: number;
  lookbackDays: number;
  baselineMaxMessages: number;
}

export const timeLeft = (ctx: SyncContext): boolean => Date.now() < ctx.deadline && !ctx.signal.aborted;

/** Before each provider call: stop when the mailbox was disconnected or revoked in the meantime. */
export async function check(ctx: SyncContext): Promise<void> {
  if (ctx.signal.aborted) throw new SyncStopped();
  const ok = await withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, (tx) =>
    stillSyncing(tx, ctx.workspaceId, ctx.mailboxId, ctx.leaseId),
  );
  if (!ok) throw new SyncStopped();
}

/** Run `fn` over items with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const work = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i] as T);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
  return out;
}

/**
 * A saving transaction: confirm the lease and connection first (holding a
 * share lock on the mailbox so a disconnect cannot slip in between), run the
 * writes, and store refreshed provider tokens in the same commit.
 */
export async function commit(ctx: SyncContext, fn: (tx: Transaction) => Promise<void>): Promise<void> {
  await withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, async (tx) => {
    if (!(await holdSyncLease(tx, ctx.workspaceId, ctx.mailboxId, ctx.leaseId, LEASE_SECONDS))) {
      throw new SyncStopped();
    }
    await fn(tx);
    const updated = ctx.session.updatedCredential();
    if (updated) {
      await saveCredential(
        tx,
        ctx.workspaceId,
        ctx.mailboxId,
        ctx.keyring.currentId,
        ctx.keyring.seal(updated, sealingContext.credential(ctx.workspaceId, ctx.mailboxId)),
      );
    }
  });
}

export interface Classified {
  meta: NormalizedMessage;
  decision: MatchDecision;
  stored: { bodyState: string } | undefined;
}

/** Decide for a batch which messages are kept and where (core matching rules), in one read. */
export async function classify(ctx: SyncContext, metas: NormalizedMessage[]): Promise<Classified[]> {
  const messages = metas.filter((m) => !m.draft);
  if (messages.length === 0) return [];
  return withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, async (tx) => {
    const own = await mailboxAddresses(tx, ctx.workspaceId, ctx.mailboxId);
    const addresses = [...new Set(messages.flatMap((m) => counterparts(m, own)))];
    const refs = [...new Set(messages.flatMap((m) => [m.inReplyTo, ...m.references].filter((r): r is string => !!r)))];
    const context: MatchContext = {
      ownAddresses: own,
      leadByAddress: await leadsByAddress(tx, ctx.workspaceId, addresses),
      conversationByThread: await conversationsByThread(tx, ctx.workspaceId, ctx.mailboxId, [
        ...new Set(messages.map((m) => m.providerThreadId)),
      ]),
      conversationByMessageId: await conversationsByMessageIds(tx, ctx.workspaceId, ctx.mailboxId, refs),
      conversationsBySubject: await conversationsBySubject(tx, ctx.workspaceId, ctx.mailboxId, [
        ...new Set(messages.map((m) => subjectKey(m.subject))),
      ]),
      dismissed: await dismissedMessages(
        tx,
        ctx.workspaceId,
        ctx.mailboxId,
        messages.map((m) => m.providerMessageId),
      ),
    };
    const stored = await knownMessages(
      tx,
      ctx.workspaceId,
      ctx.mailboxId,
      messages.map((m) => m.providerMessageId),
    );
    const out: Classified[] = messages.map((meta) => ({
      meta,
      decision: matchMessage(meta.providerMessageId, meta, context),
      stored: stored.get(meta.providerMessageId),
    }));
    // A thread or reply that starts in this same batch: later messages of it belong too.
    for (let pass = 0; pass < 3; pass += 1) {
      const threads = new Map<string, string[]>();
      const ids = new Map<string, string[]>();
      for (const c of out) {
        if (c.decision.kind !== 'include') continue;
        threads.set(c.meta.providerThreadId, c.decision.leadIds);
        if (c.meta.internetMessageId) ids.set(c.meta.internetMessageId, c.decision.leadIds);
      }
      let changed = false;
      for (const c of out) {
        if (c.decision.kind === 'include' || (c.decision.kind === 'exclude' && c.decision.reason === 'dismissed'))
          continue;
        const byThread = threads.get(c.meta.providerThreadId);
        const byRef = [c.meta.inReplyTo, ...c.meta.references]
          .map((r) => (r ? ids.get(r) : undefined))
          .find((v) => v !== undefined);
        const leadIds = byThread ?? byRef;
        if (leadIds) {
          c.decision = {
            kind: 'include',
            basis: byThread ? 'thread' : 'reply_headers',
            conversationId: null,
            leadIds: [...leadIds],
          };
          changed = true;
        }
      }
      if (!changed) break;
    }
    return out;
  });
}

export function storedInput(meta: NormalizedMessage, own: Set<string>): StoredMessageInput {
  return {
    providerMessageId: meta.providerMessageId,
    providerThreadId: meta.providerThreadId,
    version: meta.version,
    internetMessageId: meta.internetMessageId,
    inReplyTo: meta.inReplyTo,
    references: meta.references,
    direction: isOutbound(meta, own) ? 'outbound' : 'inbound',
    fromAddress: meta.from?.address ?? null,
    fromName: meta.from?.name ?? null,
    to: meta.to.map((a) => a.address),
    cc: meta.cc.map((a) => a.address),
    subject: meta.subject,
    subjectKey: subjectKey(meta.subject),
    participants: counterparts(meta, own),
    sentAt: meta.sentAt,
    receivedAt: meta.receivedAt,
    unread: meta.unread,
    folder: meta.folder,
    providerFolderId: meta.providerFolderId,
  };
}

/**
 * A message held for review keeps only who sent it, its subject and its date (plus the provider IDs
 * needed to find it again). Recipients, reply headers and text are read only if a person links it.
 */
export function heldInput(meta: NormalizedMessage, own: Set<string>): StoredMessageInput {
  return {
    ...storedInput(meta, own),
    internetMessageId: null,
    inReplyTo: null,
    references: [],
    to: [],
    cc: [],
    participants: [],
    unread: false,
  };
}

export function seal(ctx: SyncContext, providerMessageId: string, body: MessageBody | null): PersistItem['body'] {
  if (!body) return 'none';
  return {
    keyId: ctx.keyring.currentId,
    sealed: ctx.keyring.seal(body.text, sealingContext.body(ctx.workspaceId, ctx.mailboxId, providerMessageId)),
    truncated: body.truncated,
  };
}

/**
 * Save the kept messages of a batch with their bodies, plus whatever else
 * `extra` writes (removals, the new position), in one transaction.
 */
export async function save(
  ctx: SyncContext,
  classified: Classified[],
  bodies: Map<string, MessageBody | null>,
  position: Parameters<typeof saveSyncPosition>[3],
  extra?: (tx: Transaction) => Promise<void>,
): Promise<{ kept: number }> {
  let kept = 0;
  await commit(ctx, async (tx) => {
    const own = await mailboxAddresses(tx, ctx.workspaceId, ctx.mailboxId);
    const items: PersistItem[] = [];
    for (const c of classified) {
      if (c.decision.kind === 'exclude') continue;
      const fetched = bodies.has(c.meta.providerMessageId)
        ? seal(ctx, c.meta.providerMessageId, bodies.get(c.meta.providerMessageId) ?? null)
        : null;
      items.push({
        message: c.decision.kind === 'review' ? heldInput(c.meta, own) : storedInput(c.meta, own),
        decision: c.decision,
        body: fetched,
      });
    }
    const result = await persistMessages(tx, ctx.workspaceId, ctx.mailboxId, items);
    kept = result.saved;
    // Subject-only possibilities, including conversations this same batch just started: held for review.
    const leftovers = classified.filter((c) => c.decision.kind === 'exclude' && c.decision.reason === 'not_work');
    if (leftovers.length > 0) {
      const subjects = await conversationsBySubject(
        tx,
        ctx.workspaceId,
        ctx.mailboxId,
        leftovers.map((c) => subjectKey(c.meta.subject)),
      );
      const reviews: PersistItem[] = [];
      for (const c of leftovers) {
        const others = counterparts(c.meta, own);
        const domains = new Set(others.map(domainOf));
        const candidate = (subjects.get(subjectKey(c.meta.subject)) ?? []).find((s) =>
          s.leadDomains.some((d) => domains.has(d)),
        );
        if (!candidate || others.length === 0) continue;
        reviews.push({
          message: heldInput(c.meta, own),
          decision: { kind: 'review', reason: 'subject_only', candidateConversationId: candidate.id },
          body: null,
        });
      }
      if (reviews.length > 0) await persistMessages(tx, ctx.workspaceId, ctx.mailboxId, reviews);
    }
    if (extra) await extra(tx);
    await saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, {
      ...position,
      examined: classified.length + (position.examined ?? 0),
      kept,
    });
  });
  return { kept };
}

/** Kept messages that still need their body (newly kept, or stored before a body could be read). */
export const needsBody = (c: Classified): boolean => c.decision.kind === 'include' && c.stored?.bodyState !== 'stored';
