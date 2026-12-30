import {
  analyseMessage,
  counterparts,
  domainOf,
  isDeliveryReportCandidate,
  isOutbound,
  matchMessage,
  readAbsence,
  sealingContext,
  subjectKey,
  type AutoKind,
  type MatchContext,
  type MatchDecision,
  type MessageSignal,
  type SignalMessage,
} from '@coldoutbox/core';
import {
  conversationsByMessageIds,
  conversationsBySubject,
  conversationsByThread,
  dismissedMessages,
  filledMessage,
  holdSyncLease,
  knownMessages,
  leadNames,
  leadsByAddress,
  leadsByOutreachMessageIds,
  manualSentMatches,
  outreachEvidence,
  mailboxAddresses,
  persistMessages,
  recipientsAnswered,
  recordSignal,
  saveCredential,
  saveSyncPosition,
  setAutoKind,
  stillSyncing,
  writtenToByMailbox,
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
  /** S04: looks like a delivery report; its text is read (never stored unless kept) to find the recipient. */
  report: boolean;
  /** S04: the lead who sent it, when the sender is one. */
  fromLeadId: string | null;
}

/** The parts of a message the S04 signal rules read. */
export function signalMessage(
  meta: Pick<NormalizedMessage, 'from' | 'subject' | 'autoHeaders'>,
  own: ReadonlySet<string>,
): SignalMessage {
  return {
    direction: isOutbound(meta, own) ? 'outbound' : 'inbound',
    from: meta.from?.address ?? null,
    subject: meta.subject,
    headers: meta.autoHeaders ?? null,
  };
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
      outreachSince: await outreachEvidence(tx, ctx.workspaceId, addresses),
      conversationByThread: await conversationsByThread(tx, ctx.workspaceId, ctx.mailboxId, [
        ...new Set(messages.map((m) => m.providerThreadId)),
      ]),
      conversationByMessageId: await conversationsByMessageIds(tx, ctx.workspaceId, ctx.mailboxId, refs),
      outreachByMessageId: await leadsByOutreachMessageIds(tx, ctx.workspaceId, ctx.mailboxId, refs),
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
    // Compose: the sent copy of a manual email and the replies in its thread or to its Message-ID.
    const manual = await manualSentMatches(tx, ctx.workspaceId, ctx.mailboxId, {
      threadIds: [...new Set(messages.map((m) => m.providerThreadId))],
      messageIds: [...new Set([...refs, ...messages.map((m) => m.internetMessageId).filter((r): r is string => !!r)])],
      providerIds: messages.map((m) => m.providerMessageId),
    });
    const ofManual = (meta: NormalizedMessage): 'thread' | 'reply_headers' | null => {
      if (manual.threads.has(meta.providerThreadId) || manual.providerIds.has(meta.providerMessageId)) return 'thread';
      if (meta.internetMessageId && manual.messageIds.has(meta.internetMessageId)) return 'thread';
      return [meta.inReplyTo, ...meta.references].some((r) => r && manual.messageIds.has(r)) ? 'reply_headers' : null;
    };
    const decide = (meta: NormalizedMessage) => {
      const decision = matchMessage(meta.providerMessageId, meta, context);
      if (decision.kind === 'include' || (decision.kind === 'exclude' && decision.reason === 'dismissed'))
        return decision;
      const basis = ofManual(meta);
      return basis ? { kind: 'include' as const, basis, conversationId: null, leadIds: [] } : decision;
    };
    const out: Classified[] = messages.map((meta) => ({
      meta,
      decision: decide(meta),
      stored: stored.get(meta.providerMessageId),
      report: isDeliveryReportCandidate(signalMessage(meta, own)),
      fromLeadId: meta.from ? (context.leadByAddress.get(meta.from.address) ?? null) : null,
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

export function storedInput(
  meta: NormalizedMessage,
  own: Set<string>,
  autoKind: AutoKind | null = null,
): StoredMessageInput {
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
    autoKind,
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
  /** Messages whose details could not be read yet: what they call for is decided by the full read. */
  unread: ReadonlySet<string> = new Set(),
): Promise<{ kept: number }> {
  let kept = 0;
  await commit(ctx, async (tx) => {
    const own = await mailboxAddresses(tx, ctx.workspaceId, ctx.mailboxId);
    // S04 signals first, so kept messages are labelled as automated in the same save.
    const signals = new Map<string, MessageSignal>();
    for (const c of classified) {
      if (!signalApplies(c)) continue;
      const body = bodies.get(c.meta.providerMessageId)?.text ?? null;
      signals.set(
        c.meta.providerMessageId,
        analyseMessage({ ...signalMessage(c.meta, own), receivedAt: c.meta.receivedAt }, body),
      );
    }
    const items: PersistItem[] = [];
    for (const c of classified) {
      if (c.decision.kind === 'exclude') continue;
      const fetched = bodies.has(c.meta.providerMessageId)
        ? seal(ctx, c.meta.providerMessageId, bodies.get(c.meta.providerMessageId) ?? null)
        : null;
      items.push({
        message:
          c.decision.kind === 'review'
            ? heldInput(c.meta, own)
            : storedInput(c.meta, own, autoKindOf(signals.get(c.meta.providerMessageId))),
        decision: c.decision,
        body: fetched,
      });
    }
    const result = await persistMessages(tx, ctx.workspaceId, ctx.mailboxId, items);
    kept = result.saved;
    // A partial copy can misread an absence or a bounce, and the first event recorded for a message is the one
    // kept. Only a request to stop, which can only block, is taken from it.
    const settled = classified.filter(
      (c) => !unread.has(c.meta.providerMessageId) || signals.get(c.meta.providerMessageId)?.kind === 'stop_request',
    );
    await recordSignals(ctx, tx, settled, signals, own, bodies);
    // Subject-only possibilities, including conversations this same batch just started: held for review.
    const leftovers = classified.filter(
      (c) => c.decision.kind === 'exclude' && c.decision.reason === 'not_work' && !c.report,
    );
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

/**
 * A delivery report outside any kept conversation: its text is read once to
 * find the recipient and the reason, and never stored.
 */
export const needsReportBody = (c: Classified): boolean =>
  c.report && c.decision.kind === 'exclude' && c.decision.reason === 'not_work';

/** Signals are read from kept messages and from delivery reports outside a kept conversation. */
const signalApplies = (c: Classified): boolean => c.decision.kind === 'include' || needsReportBody(c);

function autoKindOf(signal: MessageSignal | undefined): AutoKind | null {
  if (!signal) return null;
  if (signal.kind === 'delivery_report') return 'delivery_report';
  if (signal.kind === 'out_of_office') return 'out_of_office';
  if (signal.kind === 'auto_reply') return 'auto_reply';
  return null;
}

type SignalSource = Pick<Classified, 'decision'> & {
  meta: Pick<
    NormalizedMessage,
    'providerMessageId' | 'providerThreadId' | 'inReplyTo' | 'references' | 'from' | 'subject' | 'receivedAt'
  >;
};

/**
 * The same signal rules for a kept message whose text arrived after it was saved, such as one a person linked from
 * review. Runs in the transaction that stores the text; each event is recorded once per message and recipient.
 */
export async function recordFilledSignal(
  ctx: SyncContext,
  tx: Transaction,
  messageId: string,
  fetched: { text: string | null; autoHeaders: NormalizedMessage['autoHeaders'] },
): Promise<void> {
  const stored = await filledMessage(tx, ctx.workspaceId, messageId);
  if (!stored) return;
  const own = await mailboxAddresses(tx, ctx.workspaceId, ctx.mailboxId);
  const meta = {
    providerMessageId: stored.providerMessageId,
    providerThreadId: stored.providerThreadId,
    inReplyTo: stored.inReplyTo,
    references: stored.references,
    from: stored.fromAddress ? { address: stored.fromAddress, name: stored.fromName } : null,
    subject: stored.subject,
    receivedAt: stored.receivedAt,
    autoHeaders: fetched.autoHeaders ?? null,
  };
  const signal = analyseMessage({ ...signalMessage(meta, own), receivedAt: meta.receivedAt }, fetched.text);
  if (signal.kind === 'none') return;
  const autoKind = autoKindOf(signal);
  if (autoKind) await setAutoKind(tx, ctx.workspaceId, messageId, autoKind);
  // A person tied this message to these recipients, so a request to stop in it is theirs too, not only the
  // sender's. Recorded first: the weaker hold for "answered" addresses below is then the same event.
  if (signal.kind === 'stop_request' && stored.linkedAddresses.length > 0) {
    const written = await writtenToByMailbox(tx, ctx.workspaceId, ctx.mailboxId, stored.linkedAddresses);
    for (const recipient of written.size > 0 ? written : stored.linkedAddresses)
      await recordSignal(tx, ctx.workspaceId, {
        mailboxId: ctx.mailboxId,
        mailboxEmail: ctx.mailboxEmail,
        providerMessageId: meta.providerMessageId,
        occurredAt: meta.receivedAt,
        signal: { kind: 'stop_request', recipient, explicit: signal.explicit },
      });
  }
  const decision: MatchDecision = {
    kind: 'include',
    basis: 'thread',
    conversationId: stored.conversationId,
    leadIds: stored.leadIds,
  };
  await recordSignals(
    ctx,
    tx,
    [{ meta, decision }],
    new Map([[meta.providerMessageId, signal]]),
    own,
    new Map([[meta.providerMessageId, { text: fetched.text ?? '' }]]),
    stored.linkedAddresses,
  );
}

/**
 * The addresses written to that a message from another address is about: the leads a person linked it to, else
 * those it answers by thread or reply headers, else those of its conversation. None when it is from one of them.
 */
async function writtenToAbout(
  ctx: SyncContext,
  tx: Transaction,
  c: SignalSource,
  sender: string,
  own: ReadonlySet<string>,
  linked: string[],
): Promise<string[]> {
  if (c.decision.kind !== 'include') return [];
  let found = linked;
  if (found.length === 0)
    found = await recipientsAnswered(tx, ctx.workspaceId, ctx.mailboxId, {
      threadId: c.meta.providerThreadId,
      messageIds: [c.meta.inReplyTo, ...c.meta.references].filter((r): r is string => !!r),
    });
  if (found.length === 0)
    found = (await leadNames(tx, ctx.workspaceId, { leadIds: c.decision.leadIds })).map((l) => l.address);
  if (found.includes(sender)) return [];
  const written = await writtenToByMailbox(tx, ctx.workspaceId, ctx.mailboxId, found);
  // A linked conversation may have been written to from another mailbox; a person tied it to these people.
  const about = written.size > 0 ? [...written] : linked.length > 0 ? linked : found;
  return about.filter((r) => !own.has(r));
}

/**
 * Record the protection each signal calls for (S04), in the saving
 * transaction. A report is tied to its recipients by the report itself; when
 * it names none, to the single lead of the conversation it arrived in.
 */
async function recordSignals(
  ctx: SyncContext,
  tx: Transaction,
  classified: SignalSource[],
  signals: Map<string, MessageSignal>,
  own: ReadonlySet<string>,
  bodies: ReadonlyMap<string, { text: string } | null>,
  linked: string[] = [],
): Promise<void> {
  for (const c of classified) {
    const signal = signals.get(c.meta.providerMessageId);
    if (!signal || signal.kind === 'none') continue;
    const base = {
      mailboxId: ctx.mailboxId,
      mailboxEmail: ctx.mailboxEmail,
      providerMessageId: c.meta.providerMessageId,
      occurredAt: c.meta.receivedAt,
    };
    if (signal.kind === 'delivery_report') {
      const recipients = signal.recipients.filter((r) => !own.has(r));
      const single =
        c.decision.kind === 'include' && c.decision.leadIds.length === 1 ? c.decision.leadIds[0] : undefined;
      if (recipients.length === 0) {
        await recordSignal(tx, ctx.workspaceId, {
          ...base,
          ...(single ? { leadId: single } : {}),
          signal: { kind: 'delivery_failure', recipient: null, verdict: signal.verdict },
        });
        continue;
      }
      for (const recipient of recipients) {
        await recordSignal(tx, ctx.workspaceId, {
          ...base,
          signal: { kind: 'delivery_failure', recipient, verdict: signal.verdict },
        });
      }
      // A report may name the address mail was forwarded to. The address actually written to is protected too,
      // held for a person rather than listed: the report does not name it.
      if (c.decision.kind !== 'include' || signal.verdict.category === 'sender_restriction') continue;
      const written = await recipientsAnswered(tx, ctx.workspaceId, ctx.mailboxId, {
        threadId: c.meta.providerThreadId,
        messageIds: [c.meta.inReplyTo, ...c.meta.references].filter((r): r is string => !!r),
      });
      if (written.some((r) => recipients.includes(r))) continue;
      const verdict =
        signal.verdict.category === 'permanent' ? { ...signal.verdict, category: 'unclear' as const } : signal.verdict;
      for (const recipient of written.filter((r) => !own.has(r)))
        await recordSignal(tx, ctx.workspaceId, {
          ...base,
          signal: { kind: 'delivery_failure', recipient, verdict },
        });
      continue;
    }
    const sender = c.meta.from?.address;
    if (!sender || own.has(sender) || c.decision.kind !== 'include') continue;
    if (signal.kind === 'out_of_office' || signal.kind === 'auto_reply') {
      // An assistant's or colleague's reply may be about the person written to, who is then protected too.
      const about = await writtenToAbout(ctx, tx, c, sender, own, linked);
      const people = await leadNames(tx, ctx.workspaceId, { addresses: about });
      let senderAway = signal.kind === 'out_of_office';
      for (const address of about) {
        const reading = readAbsence(
          {
            signal: signal.kind,
            senderName: c.meta.from?.name ?? null,
            subject: c.meta.subject,
            body: bodies.get(c.meta.providerMessageId)?.text ?? null,
            receivedAt: c.meta.receivedAt,
          },
          people.find((p) => p.address === address) ?? { address, firstName: null, lastName: null, fullName: null },
        );
        if (reading.recipient === 'no') continue;
        // Without a date the hold waits for a person, which is also the review when it is unclear who is away.
        await recordSignal(tx, ctx.workspaceId, {
          ...base,
          signal: { kind: 'out_of_office', recipient: address, returnOn: reading.returnOn },
        });
        // Their absence, not the sender's: the sender is not held with their dates.
        if (reading.recipient === 'absent' && !reading.senderAway) senderAway = false;
      }
      await recordSignal(tx, ctx.workspaceId, {
        ...base,
        signal:
          senderAway && signal.kind === 'out_of_office'
            ? { kind: 'out_of_office', recipient: sender, returnOn: signal.returnOn }
            : { kind: 'auto_reply', recipient: sender },
      });
    } else {
      await recordSignal(tx, ctx.workspaceId, {
        ...base,
        signal: { kind: 'stop_request', recipient: sender, explicit: signal.explicit },
      });
      // Someone may answer from another address than the one written to. That address is held for a person
      // to decide: the request is not provably its owner's.
      const answered = await recipientsAnswered(tx, ctx.workspaceId, ctx.mailboxId, {
        threadId: c.meta.providerThreadId,
        messageIds: [c.meta.inReplyTo, ...c.meta.references].filter((r): r is string => !!r),
      });
      for (const recipient of answered.filter((r) => r !== sender && !own.has(r)))
        await recordSignal(tx, ctx.workspaceId, {
          ...base,
          signal: { kind: 'stop_request', recipient, explicit: false },
        });
    }
  }
}
