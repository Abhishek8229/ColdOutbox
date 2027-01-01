import { randomUUID } from 'node:crypto';
import { activityReason, retryDelaySeconds, sealingContext, type AutoHeaders, type SyncError } from '@coldoutbox/core';
import {
  acquireSyncLease,
  claimScheduledSync,
  dueMailboxes,
  enqueueMailboxSync,
  findMailbox,
  finishSyncRun,
  loadCredential,
  notify,
  pendingBodies,
  recordActivity,
  saveBody,
  stillSyncing,
  stopMailbox,
  withDbContext,
  type Database,
  type Job,
  type MailboxReasonValue,
  type MailboxSyncJobData,
  type PgBoss,
  type RefreshedHeaders,
} from '@coldoutbox/db';
import {
  isMailProviderError,
  type MailProviderError,
  type GmailSession,
  type GraphSession,
  type MailProviders,
} from '@coldoutbox/providers';
import { SealError, type Logger, type MailboxSettings } from '@coldoutbox/runtime';
import { syncGmail } from '../mail/gmail-sync.ts';
import { DeferredReads } from '../mail/deferred-reads.ts';
import { recordDeferred, syncGraph } from '../mail/graph-sync.ts';
import {
  LEASE_SECONDS,
  SyncStopped,
  commit,
  mapLimit,
  recordFilledSignal,
  seal,
  timeLeft,
  type SyncContext,
} from '../mail/pipeline.ts';
import { JobFailure } from './diagnostic-run.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** One run stops starting new pages after this long; the rest continues in the next job. */
const RUN_BUDGET_MS = 40_000;
const BODY_BATCH = 20;

export interface MailboxSyncDeps {
  db: Database;
  boss: PgBoss;
  providers: MailProviders;
  settings: MailboxSettings;
  logger: Logger;
  /** Tests shorten the budget to exercise continuation. */
  runBudgetMs?: number;
  /** S06: confirm sent messages, cancel steps after replies, notify, apply the safety rule. */
  afterSync?: (workspaceId: string, mailboxId: string) => Promise<void>;
}

export type SyncRunOutcome = 'synced' | 'more' | 'busy' | 'stopped' | 'authorization_lost' | 'retry_later';

const LOST: Partial<Record<MailProviderError['kind'], MailboxReasonValue>> = {
  auth_revoked: 'revoked',
  permission_missing: 'permission_missing',
  admin_policy: 'admin_policy',
};

function syncErrorOf(error: unknown): SyncError {
  if (!isMailProviderError(error)) return 'unexpected';
  if (error.kind === 'rate_limited') return 'rate_limited';
  if (error.kind === 'network') return 'network';
  if (error.kind === 'unavailable') return 'provider_unavailable';
  return 'unexpected';
}

/**
 * Fetch bodies of kept messages still waiting for one (linked reviews, earlier failures) and apply the signal
 * rules to them. Always handles one batch; returns true when time ran out with some possibly still waiting.
 */
async function fillBodies(
  ctx: SyncContext,
  /** Null when this message could not be read now; it stays pending. */
  fetch: (id: string) => Promise<{
    body: { text: string; truncated: boolean } | null;
    headers: RefreshedHeaders | null;
    autoHeaders: AutoHeaders | null;
  } | null>,
  reads: DeferredReads | null,
): Promise<boolean> {
  const unreadable: string[] = [];
  for (;;) {
    const waiting = await withDbContext(ctx.db, { workspaceId: ctx.workspaceId }, (tx) =>
      pendingBodies(tx, ctx.workspaceId, ctx.mailboxId, BODY_BATCH, [...(reads?.blocked() ?? []), ...unreadable]),
    );
    if (waiting.length === 0) return false;
    const bodies = await mapLimit(waiting, 4, async (w) => ({ w, got: await fetch(w.providerMessageId) }));
    await commit(ctx, async (tx) => {
      for (const { w, got } of bodies) {
        if (!got) {
          unreadable.push(w.providerMessageId);
          continue;
        }
        reads?.resolve(w.providerMessageId);
        const sealed = seal(ctx, w.providerMessageId, got.body);
        await saveBody(tx, ctx.workspaceId, w.id, sealed === 'none' || sealed === null ? null : sealed, got.headers);
        await recordFilledSignal(ctx, tx, w.id, { text: got.body?.text ?? null, autoHeaders: got.autoHeaders });
      }
    });
    if (waiting.length < BODY_BATCH) return false;
    if (!timeLeft(ctx)) return true;
  }
}

/**
 * Sync one mailbox once: take the lease, open the sealed credential, run the
 * provider's engine within the time budget, record the outcome and schedule
 * the next run. Provider problems are handled here; only database failures
 * escape to the queue's bounded retry.
 */
export async function runMailboxSync(
  deps: MailboxSyncDeps,
  workspaceId: string,
  mailboxId: string,
  signal: AbortSignal,
): Promise<SyncRunOutcome> {
  const { db, settings, logger } = deps;
  const keyring = settings.keyring;
  if (!keyring) return 'stopped';
  const leaseId = randomUUID();
  const log = logger.child({ mailboxId });
  const state = await withDbContext(db, { workspaceId }, (tx) =>
    acquireSyncLease(tx, workspaceId, mailboxId, leaseId, LEASE_SECONDS),
  );
  if (!state) return 'busy';

  const loaded = await withDbContext(db, { workspaceId }, async (tx) => ({
    mailbox: await findMailbox(tx, workspaceId, mailboxId),
    credential: await loadCredential(tx, workspaceId, mailboxId),
  }));
  const mailbox = loaded.mailbox;
  if (!mailbox) return 'stopped';
  // A mailbox made by the simulator is never read at a real provider: release the lease and look again much
  // later (it is removed or reconnected by then).
  if (mailbox.simulated && settings.mode !== 'simulated') {
    await withDbContext(db, { workspaceId }, (tx) =>
      finishSyncRun(tx, workspaceId, mailboxId, leaseId, { ok: true, more: true }, 86_400),
    );
    log.info('simulator mailbox on a server with real providers; not synced');
    return 'stopped';
  }

  const lose = async (reason: MailboxReasonValue): Promise<SyncRunOutcome> => {
    const recorded = await withDbContext(db, { workspaceId }, async (tx) => {
      const current = await findMailbox(tx, workspaceId, mailboxId, { lock: true });
      // Disconnected meanwhile, or reconnected (which clears the lease): this run's view is stale.
      if (current?.status !== 'connected') return false;
      if (!(await stillSyncing(tx, workspaceId, mailboxId, leaseId))) return false;
      await stopMailbox(tx, workspaceId, mailboxId, 'reconnect_required', reason);
      await recordActivity(tx, {
        workspaceId,
        actorUserId: null,
        actorName: 'ColdOutbox',
        action: 'mailbox.authorization_lost',
        reason: activityReason.mailboxAuthorizationLost(reason.replace('_', ' ')),
        subjectType: 'mailbox',
        subjectId: mailboxId,
        subjectLabel: mailbox.domain,
        details: { provider: mailbox.provider },
        correlationId: `sync-${leaseId.slice(0, 8)}`,
      });
      // S06: an in-app notification (1.56), without the address.
      await notify(tx, workspaceId, {
        kind: 'mailbox_disconnected',
        severity: 'urgent',
        title: 'A mailbox needs reconnecting',
        body: 'The provider refused ColdOutbox’s authorization. Sync and sending from this mailbox stopped until an owner reconnects it.',
        link: `/w/${workspaceId}/mailboxes`,
        mailboxId: null,
        dedupeKey: `disconnected:${mailboxId}:${new Date().toISOString().slice(0, 10)}`,
      });
      return true;
    });
    if (!recorded) return 'stopped';
    log.warn({ reason }, 'mailbox authorization lost; all sync work stopped');
    return 'authorization_lost';
  };

  let credential: string;
  try {
    if (!loaded.credential) return await lose('revoked');
    credential = keyring.openText(loaded.credential.sealed, sealingContext.credential(workspaceId, mailboxId));
  } catch (error) {
    if (error instanceof SealError) return lose('credentials_unreadable');
    throw error;
  }

  let session: GmailSession | GraphSession;
  try {
    session =
      mailbox.provider === 'google' ? deps.providers.openGmail(credential) : deps.providers.openGraph(credential);
  } catch {
    return lose('revoked');
  }
  const ctx: SyncContext = {
    db,
    keyring,
    logger: log,
    workspaceId,
    mailboxId,
    mailboxEmail: mailbox.email,
    leaseId,
    session,
    signal,
    deadline: Date.now() + (deps.runBudgetMs ?? RUN_BUDGET_MS),
    lookbackDays: settings.lookbackDays,
    baselineMaxMessages: settings.baselineMaxMessages,
  };

  const reads =
    mailbox.provider === 'google' ? null : new DeferredReads(state.cursor['deferred'], state.consecutiveFailures, log);
  try {
    const graph = reads ? await syncGraph(ctx, session as GraphSession, state, reads) : null;
    const unread = graph ? graph.more : await syncGmail(ctx, session as GmailSession, state);
    const unfilled = await fillBodies(
      ctx,
      async (id) => {
        if (mailbox.provider === 'google') {
          const gmail = session as GmailSession;
          const meta = await gmail.getMetadata(id);
          return {
            body: meta ? await gmail.getBody(id) : null,
            autoHeaders: meta?.autoHeaders ?? null,
            headers: meta
              ? {
                  to: meta.to.map((a) => a.address),
                  cc: meta.cc.map((a) => a.address),
                  internetMessageId: meta.internetMessageId,
                  inReplyTo: meta.inReplyTo,
                  references: meta.references,
                }
              : null,
          };
        }
        const got = await reads?.read(id, () => (session as GraphSession).details(id, { body: true }));
        if (!got) return null;
        const d = got.value;
        return {
          body: d?.body ?? null,
          headers: d?.headers ? { ...d.headers, inReplyTo: d.inReplyTo, references: d.references } : null,
          autoHeaders: d?.autoHeaders ?? null,
        };
      },
      reads,
    );
    if (graph && reads) await recordDeferred(ctx, reads, graph);
    const more = unread || unfilled;
    // While messages still wait for a retry the mailbox does not count as refreshed, so its follow-ups wait.
    const retryAt = more ? null : (reads?.nextRetryAt() ?? null);
    const retryIn =
      retryAt === null
        ? null
        : Math.min(settings.syncMinutes * 60, Math.max(30, Math.ceil((retryAt - Date.now()) / 1000)));
    await withDbContext(db, { workspaceId }, async (tx) => {
      await finishSyncRun(
        tx,
        workspaceId,
        mailboxId,
        leaseId,
        retryIn === null ? { ok: true, more } : { ok: false, error: 'partial_coverage' },
        retryIn ?? (more ? 0 : settings.syncMinutes * 60),
      );
      if (more) await enqueueMailboxSync(tx, deps.boss, workspaceId, mailboxId, { startAfterSeconds: 1 });
    });
    if (deps.afterSync) {
      try {
        await deps.afterSync(workspaceId, mailboxId);
      } catch (err) {
        log.error({ err }, 'processing after mailbox sync failed; it runs again after the next sync');
      }
    }
    if (retryIn !== null) return 'retry_later';
    return more ? 'more' : 'synced';
  } catch (error) {
    if (error instanceof SyncStopped) {
      log.info('mailbox sync stopped: disconnected, revoked or taken over');
      return 'stopped';
    }
    const lost = isMailProviderError(error) ? LOST[error.kind] : undefined;
    if (lost) return lose(lost);
    const code = syncErrorOf(error);
    const delay = retryDelaySeconds(
      state.consecutiveFailures + 1,
      isMailProviderError(error) ? error.retryAfterSeconds : null,
    );
    log.warn(
      {
        code,
        kind: isMailProviderError(error) ? error.kind : 'unknown',
        retryInSeconds: delay,
        err: isMailProviderError(error) ? undefined : error,
      },
      'mailbox sync failed; retrying later',
    );
    await withDbContext(db, { workspaceId }, (tx) =>
      finishSyncRun(tx, workspaceId, mailboxId, leaseId, { ok: false, error: code }, delay),
    );
    return 'retry_later';
  }
}

export function createMailboxSyncHandler(deps: MailboxSyncDeps) {
  return async (jobs: Job<MailboxSyncJobData>[]): Promise<{ outcome: SyncRunOutcome }> => {
    const [job] = jobs;
    const { workspaceId, mailboxId } = job?.data ?? {};
    if (
      !job ||
      typeof workspaceId !== 'string' ||
      !UUID.test(workspaceId) ||
      typeof mailboxId !== 'string' ||
      !UUID.test(mailboxId)
    ) {
      throw new JobFailure('The mailbox sync job has no valid workspace or mailbox ID.');
    }
    const outcome = await runMailboxSync(deps, workspaceId, mailboxId, job.signal);
    return { outcome };
  };
}

/**
 * The scheduler: every few seconds, queue a sync for each mailbox that is
 * due. It reads only IDs and times across workspaces (scheduler context);
 * the job works inside the mailbox's own workspace. The queue keeps at most
 * one waiting job per mailbox.
 */
export function startMailboxScheduler(deps: MailboxSyncDeps, intervalSeconds: number) {
  let running = true;
  let inFlight: Promise<void> = Promise.resolve();
  const tick = async () => {
    try {
      const due = await withDbContext(deps.db, { scheduler: 'on' }, (tx) => dueMailboxes(tx, 200));
      for (const d of due) {
        await withDbContext(deps.db, { workspaceId: d.workspaceId }, async (tx) => {
          // Claimed for a while, so the next pass does not queue the same mailbox again during the run;
          // the run sets the real next time when it finishes.
          await claimScheduledSync(tx, d.workspaceId, d.mailboxId, 300);
          await enqueueMailboxSync(tx, deps.boss, d.workspaceId, d.mailboxId);
        });
      }
    } catch (err) {
      deps.logger.error({ err }, 'mailbox scheduler pass failed');
    }
  };
  const timer = setInterval(() => {
    if (running) inFlight = inFlight.then(tick);
  }, intervalSeconds * 1000);
  timer.unref();
  inFlight = inFlight.then(tick);
  return {
    async stop() {
      running = false;
      clearInterval(timer);
      await inFlight;
    },
  };
}
