import {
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
}

const toGraphFolder = (f: FolderRecord): GraphFolder => ({ id: f.folderId, name: f.name, wellKnown: f.wellKnown });

/** One run. Returns true when more work is waiting. */
export async function syncGraph(
  ctx: SyncContext,
  session: GraphSession,
  state: { phase: string; cursor: Record<string, unknown> },
): Promise<boolean> {
  const cursor = state.cursor as GraphCursor;
  const refreshedAt = cursor.foldersRefreshedAt ? Date.parse(cursor.foldersRefreshedAt) : 0;
  const load = () =>
    withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, (tx) => listFolders(tx, ctx.workspaceId, ctx.mailboxId));
  let folders = await load();
  if (folders.length === 0 || Date.now() - refreshedAt > FOLDER_REFRESH_MS) {
    await check(ctx);
    const current = await session.folders();
    await commit(ctx, async (tx) => {
      await syncFolderList(tx, ctx.workspaceId, ctx.mailboxId, current);
      await saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, {
        cursor: { ...cursor, foldersRefreshedAt: new Date().toISOString() },
      });
    });
    folders = await load();
  }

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
      if (!page.nextLink) break;
      link = page.nextLink;
    }
  }

  const after = await load();
  const complete = after.every((f) => f.deltaLink !== null && f.nextLink === null);
  await commit(ctx, (tx) =>
    saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, {
      coverage: complete ? 'complete' : 'partial',
      ...(complete ? { phase: 'incremental' as const } : {}),
    }),
  );
  return !complete;
}

/**
 * Graph's delta results carry no reply headers. They are read for messages
 * that may be kept: with the plain-text body for messages in a known thread
 * or from a lead, and without the body for messages held only by a matching
 * subject (their headers may link them to a kept message). Everything else
 * is left in the mailbox, unread by ColdOutbox.
 */
async function detailsFor(
  ctx: SyncContext,
  session: GraphSession,
  messages: NormalizedMessage[],
): Promise<{ metas: NormalizedMessage[]; bodies: Map<string, MessageBody | null> }> {
  const first = await classify(ctx, messages);
  const bodies = new Map<string, MessageBody | null>();
  const detailed = new Map<string, NormalizedMessage>();
  // A reply in a new conversation may be linked only by its headers: read them (never the body) for mail from
  // an address this mailbox wrote to.
  const excluded = first.filter((c) => c.decision.kind === 'exclude' && c.decision.reason === 'not_work' && !c.report);
  const written = await withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, (tx) =>
    writtenToByMailbox(
      tx,
      ctx.workspaceId,
      ctx.mailboxId,
      excluded.flatMap((c) => (c.meta.from ? [c.meta.from.address] : [])),
    ),
  );
  const answering = new Set(excluded.filter((c) => c.meta.from && written.has(c.meta.from.address)));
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
