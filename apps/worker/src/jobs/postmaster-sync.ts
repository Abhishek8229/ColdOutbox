import {
  POSTMASTER_CONNECTION_TEXT,
  POSTMASTER_METRICS,
  activityReason,
  can,
  postmasterSyncWindow,
  sealingContext,
  type PostmasterConnectionReason,
  type PostmasterDomainState,
} from '@coldoutbox/core';
import {
  findMembership,
  finishPostmasterSync,
  getPostmasterConnection,
  latestPostmasterDay,
  leastRecentlyChecked,
  listPostmasterDomains,
  listSenderDomains,
  markPostmasterNeedsReconnect,
  recordActivity,
  savePostmasterRead,
  updatePostmasterCredential,
  withDbContext,
  type Database,
  type Job,
  type Transaction,
  type WorkspaceJobData,
} from '@coldoutbox/db';
import {
  POSTMASTER_GOOGLE_ENDPOINTS,
  classifyPostmasterError,
  openPostmasterSession,
  simulatedPostmasterEndpoints,
  type PostmasterErrorKind,
} from '@coldoutbox/providers';
import type { Logger, PostmasterSettings } from '@coldoutbox/runtime';
import { JobFailure } from './diagnostic-run.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** At most this many sending domains are read per sync, one after the other. */
export const POSTMASTER_MAX_DOMAINS = 25;
const GAP_MS = 500;
const HEADLINE_KEYS = POSTMASTER_METRICS.filter((m) => m.group === 'headline').map((m) => m.key);
const BREAKDOWN_KEYS = POSTMASTER_METRICS.filter((m) => m.group === 'breakdown').map((m) => m.key);

export interface PostmasterSyncDeps {
  db: Database;
  settings: PostmasterSettings;
  logger: Logger;
  now?: () => Date;
  /** Pause between domains in live mode. */
  gapMs?: number;
}

export type PostmasterSyncOutcome =
  | { kind: 'skipped'; reason: 'not_connected' | 'waiting' | 'unconfigured' }
  | { kind: 'stopped'; reason: PostmasterConnectionReason }
  | { kind: 'done'; read: number; error: PostmasterErrorKind | null };

const pause = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Which domain state a provider error leaves behind. */
function domainStateFor(kind: PostmasterErrorKind): PostmasterDomainState {
  if (kind === 'access_denied') return 'access_denied';
  if (kind === 'rate_limited') return 'rate_limited';
  if (kind === 'unavailable') return 'unavailable';
  return 'unexpected';
}

/** Errors that concern the authorization itself, not one domain. */
const CONNECTION_ERRORS: Partial<Record<PostmasterErrorKind, PostmasterConnectionReason>> = {
  auth_revoked: 'revoked',
  permission_missing: 'permission_missing',
  api_disabled: 'api_disabled',
};

async function stopConnection(
  tx: Transaction,
  workspaceId: string,
  reason: PostmasterConnectionReason,
  correlation: string,
): Promise<void> {
  if (await markPostmasterNeedsReconnect(tx, workspaceId, reason)) {
    await recordActivity(tx, {
      workspaceId,
      actorUserId: null,
      actorName: 'ColdOutbox',
      action: 'postmaster.access_lost',
      reason: activityReason.postmasterAccessLost(POSTMASTER_CONNECTION_TEXT[reason]),
      subjectType: 'integration',
      subjectId: workspaceId,
      subjectLabel: 'Google Postmaster Tools',
      correlationId: correlation,
    });
  }
}

/**
 * Read Google Postmaster Tools statistics for one workspace's sending domains
 * (2.06). Read-only: nothing at Google is created, verified or changed, and
 * nothing in ColdOutbox's sending is changed by what it finds.
 *
 * Before each read it checks again that the connection is in use, that the
 * person who connected it is still an owner of the workspace and that the
 * authorization opens; the domains are the workspace's current sending
 * domains. Google's answers are saved per domain; an error keeps the earlier
 * values and their dates. A revoked grant, a missing permission or a
 * disabled API stops the connection until an owner reconnects; a rate limit
 * stops this sync and sets when the next may start.
 */
export async function runPostmasterSync(
  deps: PostmasterSyncDeps,
  workspaceId: string,
  signal: AbortSignal,
): Promise<PostmasterSyncOutcome> {
  const { db, settings } = deps;
  const now = deps.now ?? (() => new Date());
  const correlation = `postmaster-${workspaceId.slice(0, 8)}`;
  if (!settings.configured || !settings.client || !settings.keyring) return { kind: 'skipped', reason: 'unconfigured' };
  const keyring = settings.keyring;
  const conn = await withDbContext(db, { workspaceId }, (tx) => getPostmasterConnection(tx, workspaceId));
  if (!conn || conn.status !== 'connected' || !conn.sealed) return { kind: 'skipped', reason: 'not_connected' };
  if (conn.retryAfter && conn.retryAfter.getTime() > now().getTime()) return { kind: 'skipped', reason: 'waiting' };

  // The authorization belongs to the person who gave it; it is used only while they own this workspace.
  const stillOwner = await withDbContext(db, { userId: conn.connectedBy }, async (tx) => {
    const member = await findMembership(tx, workspaceId, conn.connectedBy);
    return member !== null && can(member.role, 'deliverability.manage');
  });
  if (!stillOwner) {
    await withDbContext(db, { workspaceId }, (tx) => stopConnection(tx, workspaceId, 'connector_removed', correlation));
    return { kind: 'stopped', reason: 'connector_removed' };
  }

  let credential: string;
  try {
    credential = keyring.openText(conn.sealed, sealingContext.postmaster(workspaceId));
  } catch {
    await withDbContext(db, { workspaceId }, (tx) => stopConnection(tx, workspaceId, 'key_unreadable', correlation));
    return { kind: 'stopped', reason: 'key_unreadable' };
  }

  const { domains, known } = await withDbContext(db, { workspaceId }, async (tx) => {
    const rows = new Map((await listPostmasterDomains(tx, workspaceId)).map((d) => [d.domain, d]));
    const sending = leastRecentlyChecked(
      await listSenderDomains(tx, workspaceId),
      (d) => rows.get(d.domain)?.lastAttemptAt,
    ).slice(0, POSTMASTER_MAX_DOMAINS);
    const latest = new Map<string, string | null>();
    for (const d of sending) latest.set(d.domain, await latestPostmasterDay(tx, workspaceId, d.domain));
    return { domains: sending.map((d) => d.domain), known: { rows, latest } };
  });

  const endpoints =
    settings.mode === 'simulated' && settings.simulatorUrl
      ? simulatedPostmasterEndpoints(settings.simulatorUrl)
      : POSTMASTER_GOOGLE_ENDPOINTS;
  const session = openPostmasterSession(settings.client, endpoints, credential);
  const simulated = settings.mode === 'simulated';
  let read = 0;
  let syncError: PostmasterErrorKind | null = null;
  let retryAfter: number | null = null;

  for (const [i, domain] of domains.entries()) {
    if (signal.aborted) break;
    if (i > 0 && settings.mode === 'live') await pause(deps.gapMs ?? GAP_MS);
    const window = postmasterSyncWindow(
      known.latest.get(domain) ?? null,
      known.rows.get(domain)?.lastSuccessAt ?? null,
      now(),
    );
    try {
      const result = await session.readDomain(domain, window, signal);
      const breakdownOk = !('error' in result.breakdown);
      const points = [...result.headline.points, ...('error' in result.breakdown ? [] : result.breakdown.points)];
      const state: PostmasterDomainState =
        result.headline.points.length === 0 ? 'no_data' : breakdownOk ? 'ok' : 'partial';
      await withDbContext(db, { workspaceId }, (tx) =>
        savePostmasterRead(tx, workspaceId, {
          domain,
          state,
          simulated,
          window,
          replaced: breakdownOk ? [...HEADLINE_KEYS, ...BREAKDOWN_KEYS] : HEADLINE_KEYS,
          points,
          rejected: result.headline.rejected + ('error' in result.breakdown ? 0 : result.breakdown.rejected),
        }),
      );
      read += 1;
    } catch (error) {
      const failure = classifyPostmasterError(error);
      const reason = CONNECTION_ERRORS[failure.kind];
      if (reason) {
        await withDbContext(db, { workspaceId }, async (tx) => {
          await stopConnection(tx, workspaceId, reason, correlation);
          await finishPostmasterSync(tx, workspaceId, { error: failure.kind });
        });
        deps.logger.warn({ kind: failure.kind, read }, 'postmaster authorization stopped');
        return { kind: 'stopped', reason };
      }
      await withDbContext(db, { workspaceId }, (tx) =>
        savePostmasterRead(tx, workspaceId, { domain, state: domainStateFor(failure.kind), simulated }),
      );
      if (failure.kind !== 'access_denied')
        syncError = failure.kind === 'invalid_request' ? 'unexpected' : failure.kind;
      if (failure.kind === 'rate_limited') {
        retryAfter = failure.retryAfterSeconds ?? 15 * 60;
        break;
      }
    }
  }

  await withDbContext(db, { workspaceId }, async (tx) => {
    const rotated = session.updatedCredential();
    if (rotated)
      await updatePostmasterCredential(
        tx,
        workspaceId,
        keyring.currentId,
        keyring.seal(rotated, sealingContext.postmaster(workspaceId)),
      );
    await finishPostmasterSync(tx, workspaceId, { error: syncError, retryAfterSeconds: retryAfter });
  });
  deps.logger.info({ read, domains: domains.length, error: syncError }, 'postmaster statistics read');
  return { kind: 'done', read, error: syncError };
}

export function createPostmasterSyncHandler(deps: PostmasterSyncDeps) {
  return async (jobs: Job<WorkspaceJobData>[]): Promise<PostmasterSyncOutcome> => {
    const [job] = jobs;
    const workspaceId = job?.data.workspaceId;
    if (!job || typeof workspaceId !== 'string' || !UUID.test(workspaceId))
      throw new JobFailure('The Postmaster Tools job has no valid workspace ID.');
    return runPostmasterSync(deps, workspaceId, job.signal);
  };
}
