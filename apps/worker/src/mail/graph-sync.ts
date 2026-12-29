import {
  conversationsBySubject,
  firstOutreachAt,
  listFolders,
  markLeftFolder,
  saveFolderPosition,
  saveSyncPosition,
  syncFolderList,
  writtenToByMailbox,
  withDbContext,
  type FolderRecord,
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
  timeLeft,
  type SyncContext,
} from './pipeline.ts';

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
 */

const FOLDER_REFRESH_MS = 30 * 60_000;
const PAGES_PER_FOLDER = 10;
const DETAIL_PARALLEL = 4;

interface GraphCursor {
  foldersRefreshedAt?: string;
  /** Folders the current refresh has not finished, when it needs more than one run. */
  pending?: string[];
}

const toGraphFolder = (f: FolderRecord): GraphFolder => ({ id: f.folderId, name: f.name, wellKnown: f.wellKnown });

/** One run. Returns true when more work is waiting. */
export async function syncGraph(
  ctx: SyncContext,
  session: GraphSession,
  state: { phase: string; cursor: Record<string, unknown>; consecutiveFailures: number },
): Promise<boolean> {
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
      const details = await detailsFor(ctx, session, page.messages);
      const classified = await classify(ctx, details.metas);
      const bodies = new Map<string, MessageBody | null>();
      for (const c of classified) {
        if (needsBody(c) || needsReportBody(c))
          bodies.set(c.meta.providerMessageId, details.bodies.get(c.meta.providerMessageId) ?? null);
      }
      // Bodies of messages that turned out to be kept only after the headers were read.
      const missing = classified.filter(
        (c) => (needsBody(c) || needsReportBody(c)) && !details.bodies.has(c.meta.providerMessageId),
      );
      for (const [id, body] of await fetchBodies(
        session,
        missing.map((c) => c.meta.providerMessageId),
      )) {
        bodies.set(id, body);
      }
      await save(ctx, classified, bodies, { examined: page.messages.length - classified.length }, async (tx) => {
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
  await commit(ctx, (tx) =>
    saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, {
      cursor: { foldersRefreshedAt, pending: unread },
      coverage: complete ? 'complete' : 'partial',
      ...(complete ? { phase: 'incremental' as const } : {}),
    }),
  );
  return !complete || unread.length > 0;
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
  messages: NormalizedMessage[],
): Promise<{ metas: NormalizedMessage[]; bodies: Map<string, MessageBody | null> }> {
  const first = await classify(ctx, messages);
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
      const d = await session.details(c.meta.providerMessageId, { body: withBody });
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
  return { metas: messages.map((m) => detailed.get(m.providerMessageId) ?? m), bodies };
}

async function fetchBodies(session: GraphSession, ids: string[]): Promise<Map<string, MessageBody | null>> {
  const out = new Map<string, MessageBody | null>();
  await mapLimit(ids, DETAIL_PARALLEL, async (id) => {
    const d = await session.details(id, { body: true });
    out.set(id, d ? d.body : null);
  });
  return out;
}
