import {
  abandonBodies,
  conversationsBySubject,
  firstOutreachAt,
  knownMessages,
  listFolders,
  markArrived,
  markLeftFolder,
  saveFolderPosition,
  saveSyncPosition,
  syncFolderList,
  mailboxAddresses,
  writtenToByMailbox,
  withDbContext,
  type FolderRecord,
  type Transaction,
} from '@coldoutbox/db';
import {
  MailProviderError,
  type GraphFolder,
  type GraphSession,
  type MessageBody,
  type NormalizedMessage,
} from '@coldoutbox/providers';
import { subjectKey } from '@coldoutbox/core';
import {
  check,
  classify,
  commit,
  mapLimit,
  needsBody,
  needsReportBody,
  save,
  storedInput,
  timeLeft,
  type SyncContext,
} from './pipeline.ts';
import type { DeferredReads } from './deferred-reads.ts';

/**
 * Microsoft Graph sync, one delta round per folder
 * (learn.microsoft.com/graph/delta-query-messages).
 *
 * Every folder a person reads mail in is tracked: Inbox, Sent Items, Junk,
 * Deleted Items, Archive and their own folders (where rules move mail), but
 * not Drafts or Outbox. Each folder keeps its own next link (round in
 * progress) and delta link (position after the last round), saved with the
 * page they follow. Immutable IDs keep a message's identity when it moves, so
 * a move shows up as "left folder A" and "arrived in folder B" for the same
 * message, in either order. A 410 resets only that folder.
 *
 * A message whose details cannot be read does not stop its page: it is set aside and tried again later
 * (see deferred-reads.ts).
 */

const FOLDER_REFRESH_MS = 30 * 60_000;
const PAGES_PER_FOLDER = 10;
const DETAIL_PARALLEL = 4;
const RETRY_BATCH = 20;

interface GraphCursor {
  foldersRefreshedAt?: string;
  /** Folders the current refresh has not finished, when it needs more than one run. */
  pending?: string[];
}

const toGraphFolder = (f: FolderRecord): GraphFolder => ({ id: f.folderId, name: f.name, wellKnown: f.wellKnown });

/** One run. `more`: work is waiting; `complete`: every folder has been read; `cursor`: what the run saved. */
export async function syncGraph(
  ctx: SyncContext,
  session: GraphSession,
  state: { phase: string; cursor: Record<string, unknown>; consecutiveFailures: number },
  reads: DeferredReads,
): Promise<{ more: boolean; complete: boolean; cursor: Record<string, unknown> }> {
  const cursor = state.cursor as GraphCursor;
  const refreshedAt = cursor.foldersRefreshedAt ? Date.parse(cursor.foldersRefreshedAt) : 0;
  const load = () =>
    withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, (tx) => listFolders(tx, ctx.workspaceId, ctx.mailboxId));
  let folders = await load();
  let foldersRefreshedAt = cursor.foldersRefreshedAt;
  if (folders.length === 0 || Date.now() - refreshedAt > FOLDER_REFRESH_MS) {
    await check(ctx);
    const current = await session.folders();
    foldersRefreshedAt = new Date().toISOString();
    await commit(ctx, async (tx) => {
      await syncFolderList(tx, ctx.workspaceId, ctx.mailboxId, current);
      await saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, { cursor: { ...cursor, foldersRefreshedAt } });
    });
    folders = await load();
  }
  // Every folder must be read before the mailbox counts as refreshed. After a failure, start over.
  const carried = state.consecutiveFailures === 0 ? (cursor.pending ?? []) : [];
  const pending = new Set(carried.length > 0 ? carried : folders.map((f) => f.folderId));

  const since = new Date(Date.now() - ctx.lookbackDays * 86_400_000);
  // Unfinished rounds first, then folders never synced, then the rest by age.
  const order = [...folders].sort((a, b) => {
    const rank = (f: FolderRecord) => (f.nextLink ? 0 : f.deltaLink ? 2 : 1);
    return rank(a) - rank(b) || (a.lastSyncedAt?.getTime() ?? 0) - (b.lastSyncedAt?.getTime() ?? 0);
  });

  const position = () => withDeferred({ ...cursor, foldersRefreshedAt }, reads);
  await retryDeferred(ctx, session, reads, folders, position);

  for (const folder of order) {
    if (!timeLeft(ctx)) break;
    let link = folder.nextLink ?? folder.deltaLink;
    let resets = 0;
    for (let pages = 0; pages < PAGES_PER_FOLDER && timeLeft(ctx); pages += 1) {
      await check(ctx);
      let page;
      try {
        page = await session.delta(toGraphFolder(folder), link, since);
      } catch (error) {
        if (error instanceof MailProviderError && error.kind === 'sync_reset' && resets === 0) {
          resets += 1;
          await commit(ctx, async (tx) => {
            await saveFolderPosition(tx, ctx.workspaceId, ctx.mailboxId, folder.folderId, {
              nextLink: null,
              deltaLink: null,
              reset: true,
            });
            await saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, { coverage: 'partial' });
          });
          ctx.logger.warn({ mailboxId: ctx.mailboxId }, 'graph folder position expired, starting the folder again');
          link = null;
          continue;
        }
        throw error;
      }
      for (const id of page.removed) reads.removed(id);
      await keep(ctx, session, reads, page.messages, position, async (tx) => {
        await markLeftFolder(tx, ctx.workspaceId, ctx.mailboxId, folder.folderId, page.removed);
        await saveFolderPosition(tx, ctx.workspaceId, ctx.mailboxId, folder.folderId, {
          nextLink: page.nextLink,
          deltaLink: page.deltaLink,
        });
      });
      if (!page.nextLink) {
        pending.delete(folder.folderId);
        break;
      }
      link = page.nextLink;
    }
  }

  const after = await load();
  const complete = after.every((f) => f.deltaLink !== null && f.nextLink === null);
  const unread = after.map((f) => f.folderId).filter((id) => pending.has(id));
  const saved = withDeferred({ foldersRefreshedAt, pending: unread }, reads);
  await commit(ctx, (tx) =>
    saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, {
      cursor: saved,
      coverage: coverageOf(complete, reads),
      ...(complete ? { phase: 'incremental' as const } : {}),
    }),
  );
  return { more: !complete || unread.length > 0, complete, cursor: saved };
}

/** A message still set aside leaves the reply history incomplete. */
const coverageOf = (complete: boolean, reads: DeferredReads) =>
  complete && reads.list().length === 0 ? ('complete' as const) : ('partial' as const);

function withDeferred(cursor: Record<string, unknown>, reads: DeferredReads): Record<string, unknown> {
  const rest = { ...cursor };
  delete rest['deferred'];
  const deferred = reads.list();
  return deferred.length > 0 ? { ...rest, deferred } : rest;
}

/** After the body pass: save what is still set aside, and stop waiting for text that was given up on. */
export async function recordDeferred(
  ctx: SyncContext,
  reads: DeferredReads,
  run: { complete: boolean; cursor: Record<string, unknown> },
): Promise<void> {
  await commit(ctx, async (tx) => {
    await abandonBodies(tx, ctx.workspaceId, ctx.mailboxId, reads.exhausted());
    await saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, {
      cursor: withDeferred(run.cursor, reads),
      coverage: coverageOf(run.complete, reads),
    });
  });
}

/** Try the set-aside messages that are due, through the same matching and saving as a delta page. */
async function retryDeferred(
  ctx: SyncContext,
  session: GraphSession,
  reads: DeferredReads,
  folders: FolderRecord[],
  position: () => Record<string, unknown>,
): Promise<void> {
  const due = reads.due();
  if (due.length === 0) return;
  const stored = await withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, (tx) =>
    knownMessages(tx, ctx.workspaceId, ctx.mailboxId, due),
  );
  // A kept message still waiting for its text is tried by the body pass instead, unless it was seen leaving a
  // folder: then this finds out whether it still exists.
  const listed = due.filter((id) => stored.get(id)?.bodyState !== 'pending' || stored.get(id)?.removed);
  const messages: NormalizedMessage[] = [];
  for (const id of listed.slice(0, RETRY_BATCH)) {
    if (!timeLeft(ctx)) break;
    await check(ctx);
    const got = await reads.read(id, () => session.message(id, folders.map(toGraphFolder)));
    if (!got) continue;
    const found = got.value;
    if (!found) {
      reads.resolve(id);
      ctx.logger.warn({ mailboxId: ctx.mailboxId }, 'a message set aside earlier no longer exists');
    } else if (stored.get(id)?.bodyState === 'pending') {
      await commit(ctx, async (tx) => {
        const own = await mailboxAddresses(tx, ctx.workspaceId, ctx.mailboxId);
        await markArrived(tx, ctx.workspaceId, ctx.mailboxId, [storedInput(found, own)]);
      });
    } else messages.push(found);
  }
  await keep(ctx, session, reads, messages, position);
}

/** Read what may be kept of these messages and save it, with whatever else `extra` writes, in one transaction. */
async function keep(
  ctx: SyncContext,
  session: GraphSession,
  reads: DeferredReads,
  messages: NormalizedMessage[],
  position: () => Record<string, unknown>,
  extra?: (tx: Transaction) => Promise<void>,
): Promise<void> {
  const details = await detailsFor(ctx, session, reads, messages);
  const { failed } = details;
  const classified = await classify(ctx, details.metas);
  const bodies = new Map<string, MessageBody | null>();
  const wanted = classified.filter(
    (c) => (needsBody(c) || needsReportBody(c)) && !failed.has(c.meta.providerMessageId),
  );
  for (const c of wanted) {
    bodies.set(c.meta.providerMessageId, details.bodies.get(c.meta.providerMessageId) ?? null);
  }
  // Bodies of messages that turned out to be kept only after the headers were read.
  await mapLimit(
    wanted.filter((c) => !details.bodies.has(c.meta.providerMessageId)),
    DETAIL_PARALLEL,
    async ({ meta: { providerMessageId: id } }) => {
      const got = await reads.read(id, () => session.details(id, { body: true }));
      if (got) bodies.set(id, got.value?.body ?? null);
      else {
        bodies.delete(id);
        failed.add(id);
      }
    },
  );
  // Drafts are never kept, so there is nothing about them to wait for.
  for (const m of messages) if (m.draft) reads.resolve(m.providerMessageId);
  for (const c of classified) {
    const id = c.meta.providerMessageId;
    // A text still awaited stays with the body pass, which counts its tries.
    if (!failed.has(id) && !(c.stored?.bodyState === 'pending' && !bodies.has(id))) reads.resolve(id);
  }
  // Without its details, a new message is saved as listed (its text pending) so a reply shows at once. A stored
  // one keeps what was read before, and an unread delivery report waits for its text.
  const usable = classified.filter(
    (c) => !failed.has(c.meta.providerMessageId) || (!c.stored && !(c.decision.kind === 'exclude' && c.report)),
  );
  const arrived = classified.filter((c) => failed.has(c.meta.providerMessageId) && c.stored);
  const read = { examined: messages.length - classified.length, cursor: position() };
  const also = async (tx: Transaction) => {
    if (arrived.length > 0) {
      const own = await mailboxAddresses(tx, ctx.workspaceId, ctx.mailboxId);
      await markArrived(
        tx,
        ctx.workspaceId,
        ctx.mailboxId,
        arrived.map((c) => storedInput(c.meta, own)),
      );
    }
    if (extra) await extra(tx);
  };
  await save(ctx, usable, bodies, read, also, failed);
}

/**
 * Graph's delta results carry no reply headers, and internetMessageHeaders is
 * returned only by a request for the single message. They are read for messages
 * that may be kept: with the plain-text body for messages in a known thread or
 * from a lead, and without the body for other incoming mail received since this
 * mailbox first submitted outreach. A reply can come from another address, in a
 * new conversation and under a new subject, and then only its headers link it
 * (Gmail returns them with every message's metadata). Headers of mail that
 * turns out to be unrelated are not stored, and its body is never requested.
 */
async function detailsFor(
  ctx: SyncContext,
  session: GraphSession,
  reads: DeferredReads,
  messages: NormalizedMessage[],
): Promise<{ metas: NormalizedMessage[]; bodies: Map<string, MessageBody | null>; failed: Set<string> }> {
  const first = await classify(ctx, messages);
  const failed = new Set<string>();
  const bodies = new Map<string, MessageBody | null>();
  const detailed = new Map<string, NormalizedMessage>();
  const excluded = first.filter((c) => c.decision.kind === 'exclude' && c.decision.reason === 'not_work' && !c.report);
  const known = await withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, async (tx) => ({
    since: await firstOutreachAt(tx, ctx.workspaceId, ctx.mailboxId),
    written: await writtenToByMailbox(
      tx,
      ctx.workspaceId,
      ctx.mailboxId,
      excluded.flatMap((c) => (c.meta.from ? [c.meta.from.address] : [])),
    ),
    // A kept conversation the mailbox never submitted to (imported history) can still be answered.
    subjects: await conversationsBySubject(
      tx,
      ctx.workspaceId,
      ctx.mailboxId,
      excluded.map((c) => subjectKey(c.meta.subject)),
    ),
  }));
  const since = known.since;
  const answering = new Set(
    excluded.filter(
      (c) =>
        (since !== null && c.meta.folder !== 'sent' && c.meta.receivedAt.getTime() >= since - 60_000) ||
        (c.meta.from && known.written.has(c.meta.from.address)) ||
        known.subjects.has(subjectKey(c.meta.subject)),
    ),
  );
  await mapLimit(
    // S04: delivery reports outside kept conversations are read too, to find their recipient (never stored).
    first.filter((c) => c.decision.kind !== 'exclude' || needsReportBody(c) || answering.has(c)),
    DETAIL_PARALLEL,
    async (c) => {
      const withBody = (c.decision.kind === 'include' && c.stored?.bodyState !== 'stored') || needsReportBody(c);
      const id = c.meta.providerMessageId;
      const got = await reads.read(id, () => session.details(id, { body: withBody }));
      if (!got) {
        failed.add(id);
        return;
      }
      const d = got.value;
      if (!d) return;
      if (withBody) bodies.set(c.meta.providerMessageId, d.body);
      detailed.set(c.meta.providerMessageId, {
        ...c.meta,
        inReplyTo: d.inReplyTo,
        references: d.references,
        autoHeaders: d.autoHeaders ?? null,
      });
    },
  );
  return { metas: messages.map((m) => detailed.get(m.providerMessageId) ?? m), bodies, failed };
}
