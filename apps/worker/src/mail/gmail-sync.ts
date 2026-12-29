import { knownMessages, markDeleted, recordActivity, saveSyncPosition, withDbContext } from '@coldoutbox/db';
import { activityReason } from '@coldoutbox/core';
import { MailProviderError, type GmailSession, type MessageBody, type NormalizedMessage } from '@coldoutbox/providers';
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
 * Gmail sync (developers.google.com/workspace/gmail/api/guides/sync).
 *
 * Baseline: the history ID is taken from the profile first, then every
 * message received in the look-back window is listed and its headers read.
 * Only messages of work conversations are kept. When the listing finishes,
 * sync continues from that history ID, so nothing that arrived during the
 * baseline is missed (it is seen again, and saving is idempotent).
 *
 * Incremental: history.list from the stored history ID, one page per
 * transaction. The stored position moves only with the page it covers.
 *
 * Expired history (404): the mailbox goes back to a baseline ("rebuilding"),
 * which reconciles everything in the window again, and the event is recorded.
 */

interface GmailCursor {
  historyId?: string;
  pageToken?: string | null;
  baseline?: { startHistoryId: string; pageToken: string | null; after: string; examined: number };
}

const METADATA_PARALLEL = 4;

async function metadataFor(session: GmailSession, ids: string[]): Promise<NormalizedMessage[]> {
  const metas = await mapLimit(ids, METADATA_PARALLEL, (id) => session.getMetadata(id));
  return metas.filter((m): m is NormalizedMessage => m !== null);
}

async function bodiesFor(session: GmailSession, ids: string[]): Promise<Map<string, MessageBody | null>> {
  const bodies = await mapLimit(ids, METADATA_PARALLEL, async (id) => [id, await session.getBody(id)] as const);
  return new Map(bodies);
}

/** One run. Returns true when more work is waiting (the caller schedules a continuation). */
export async function syncGmail(
  ctx: SyncContext,
  session: GmailSession,
  state: { phase: string; cursor: Record<string, unknown> },
): Promise<boolean> {
  let cursor = state.cursor as GmailCursor;
  let phase = state.phase;

  if (phase !== 'incremental' || !cursor.historyId) {
    if (!cursor.baseline) {
      await check(ctx);
      const profile = await session.profile();
      // The grant must still be for the mailbox that was connected.
      if (profile.email !== ctx.mailboxEmail) throw new MailProviderError('auth_revoked');
      cursor = {
        baseline: {
          startHistoryId: profile.historyId,
          pageToken: null,
          after: new Date(Date.now() - ctx.lookbackDays * 86_400_000).toISOString(),
          examined: 0,
        },
      };
      await commit(ctx, async (tx) => {
        await saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, { cursor: cursor as Record<string, unknown> });
      });
    }
    const baseline = cursor.baseline;
    if (!baseline) return false;
    while (timeLeft(ctx)) {
      await check(ctx);
      const page = await session.listMessages({ after: new Date(baseline.after), pageToken: baseline.pageToken });
      const room = Math.max(0, ctx.baselineMaxMessages - baseline.examined);
      const ids = page.ids.slice(0, room).map((m) => m.id);
      const metas = await metadataFor(session, ids);
      const classified = await classify(ctx, metas);
      const bodies = await bodiesFor(
        session,
        classified.filter((c) => needsBody(c) || needsReportBody(c)).map((c) => c.meta.providerMessageId),
      );
      const examined = baseline.examined + ids.length;
      const capped =
        examined >= ctx.baselineMaxMessages && (page.nextPageToken !== null || ids.length < page.ids.length);
      const done = page.nextPageToken === null || capped;
      const next: GmailCursor = done
        ? { historyId: baseline.startHistoryId, pageToken: null }
        : { baseline: { ...baseline, pageToken: page.nextPageToken, examined } };
      await save(ctx, classified, bodies, {
        cursor: next as Record<string, unknown>,
        ...(done ? { phase: 'incremental', coverage: capped ? 'partial' : 'complete' } : {}),
        examined: ids.length - classified.length,
      });
      cursor = next;
      if (done) {
        phase = 'incremental';
        break;
      }
      baseline.pageToken = page.nextPageToken;
      baseline.examined = examined;
    }
    if (phase !== 'incremental') return true;
  }

  while (timeLeft(ctx)) {
    await check(ctx);
    const historyId = cursor.historyId;
    if (!historyId) return true;
    let page;
    try {
      page = await session.history({ startHistoryId: historyId, pageToken: cursor.pageToken ?? null });
    } catch (error) {
      if (error instanceof MailProviderError && error.kind === 'history_expired') {
        await commit(ctx, async (tx) => {
          await saveSyncPosition(tx, ctx.workspaceId, ctx.mailboxId, {
            phase: 'rebuilding',
            coverage: 'partial',
            cursor: {},
            rebuilt: true,
          });
          await recordActivity(tx, {
            workspaceId: ctx.workspaceId,
            actorUserId: null,
            actorName: 'ColdOutbox',
            action: 'mailbox.history_rebuilt',
            reason: activityReason.mailboxHistoryRebuilt(),
            subjectType: 'mailbox',
            subjectId: ctx.mailboxId,
            subjectLabel: ctx.mailboxEmail.slice(ctx.mailboxEmail.indexOf('@') + 1),
            correlationId: `sync-${ctx.leaseId.slice(0, 8)}`,
          });
        });
        ctx.logger.warn({ mailboxId: ctx.mailboxId }, 'gmail history expired, rebuilding the baseline');
        return true;
      }
      throw error;
    }
    // Label changes matter only for messages ColdOutbox keeps (read state, moves to spam or trash).
    const known = await withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, (tx) =>
      knownMessages(tx, ctx.workspaceId, ctx.mailboxId, page.changed),
    );
    const ids = [...page.added, ...page.changed.filter((id) => known.has(id))];
    const metas = await metadataFor(session, ids);
    const classified = await classify(ctx, metas);
    const bodies = await bodiesFor(
      session,
      classified.filter((c) => needsBody(c) || needsReportBody(c)).map((c) => c.meta.providerMessageId),
    );
    const next: GmailCursor = page.nextPageToken
      ? { historyId, pageToken: page.nextPageToken }
      : { historyId: page.historyId, pageToken: null };
    await save(
      ctx,
      classified,
      bodies,
      { cursor: next as Record<string, unknown>, examined: ids.length - classified.length },
      (tx) => markDeleted(tx, ctx.workspaceId, ctx.mailboxId, page.deleted).then(() => undefined),
    );
    cursor = next;
    if (!page.nextPageToken) return false;
  }
  return true;
}
