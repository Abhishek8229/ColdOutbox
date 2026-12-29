import {
  activityReason,
  lookupKeys,
  planImport,
  tooManyNewNames,
  readStagedRows,
  type ColumnMapping,
  type ConflictPolicy,
  type PlanOptions,
  type StagedRow,
} from '@coldoutbox/core';
import {
  LEAD_IMPORT_RETRY_LIMIT,
  getImport,
  loadStagedRows,
  lockImport,
  lockLeadWrites,
  lookupForImport,
  purgeFinishedImportRows,
  recordActivity,
  recordImportProgress,
  refreshLeadStatistics,
  setImportStatus,
  withDbContext,
  writeImport,
  type Database,
  type Job,
  type LeadImportJobData,
  type PgBoss,
  enqueueDomainChecks,
} from '@coldoutbox/db';
import type { Logger } from '@coldoutbox/runtime';
import { JobFailure } from './diagnostic-run.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const IMPORT_FAILURE = {
  invalidJob: 'The import job has no valid workspace or import ID.',
  retrying: 'The import hit a problem and will be retried automatically. No leads were changed.',
  failed: 'The import failed and changed nothing. Retry it, or upload the file again.',
} as const;

interface ImportOptions {
  sourceName: string;
  tags: string[];
  policy: ConflictPolicy;
  destination?: { listId: string | null; listName: string | null } | undefined;
}

/**
 * Runs one confirmed import.
 *
 * 1. A short transaction marks it running (and counts the attempt).
 * 2. One transaction does all of the work: it takes the workspace's
 *    lead-writing lock, plans the rows again against the workspace as it is
 *    now, locks every matched lead, writes leads, evidence, tags and
 *    do-not-contact entries, records each row's outcome and marks the import
 *    completed. A crash or error rolls back everything, so a retry starts
 *    clean and nothing is ever half imported.
 * 3. Progress is written from separate short transactions, so the screen can
 *    show it while the main transaction is still open.
 *
 * The workspace context comes from the job, and every query also names the
 * workspace, so a job can never touch another workspace's rows.
 */
export function createLeadImportHandler(db: Database, logger: Logger, deps: { boss: PgBoss; domainChecks: boolean }) {
  return async (jobs: Job<LeadImportJobData>[]): Promise<{ status: string }> => {
    const [job] = jobs;
    const workspaceId = job?.data.workspaceId;
    const importId = job?.data.importId;
    if (
      !job ||
      typeof workspaceId !== 'string' ||
      !UUID.test(workspaceId) ||
      typeof importId !== 'string' ||
      !UUID.test(importId)
    ) {
      throw new JobFailure(IMPORT_FAILURE.invalidJob);
    }
    const log = logger.child({ jobId: job.id, importId, attempt: job.retryCount });

    const startState = await withDbContext(db, { workspaceId }, async (tx) => {
      const row = await lockImport(tx, workspaceId, importId);
      if (!row) return 'missing' as const;
      if (row.status !== 'queued' && row.status !== 'running') return row.status;
      await setImportStatus(tx, {
        workspaceId,
        importId,
        status: 'running',
        started: true,
        countAttempt: true,
        processedRows: 0,
        failureMessage: null,
      });
      return 'started' as const;
    });
    if (startState !== 'started') {
      log.info({ state: startState }, 'import job has nothing to do');
      return { status: startState };
    }

    const started = Date.now();
    let lastProgress = 0;
    const progress = async (done: number) => {
      if (Date.now() - lastProgress < 500) return;
      lastProgress = Date.now();
      await withDbContext(db, { workspaceId }, (tx) =>
        recordImportProgress(tx, { workspaceId, importId, processedRows: done }),
      ).catch((err: unknown) => {
        log.warn({ err }, 'could not record import progress');
      });
    };

    try {
      const result = await withDbContext(db, { workspaceId }, async (tx) => {
        await lockLeadWrites(tx, workspaceId);
        // Read again after the lock: another delivery of this job may have finished it meanwhile.
        const row = await getImport(tx, workspaceId, importId);
        if (!row || row.status !== 'running') return null;
        const options = row.options as unknown as ImportOptions;
        const stored = await loadStagedRows(tx, workspaceId, importId);
        const staged: StagedRow[] = stored.map((r) => ({
          rowNumber: r.rowNumber,
          values: r.values,
          unreadable: r.unreadable,
        }));
        const planOptions: PlanOptions = {
          headers: row.headers,
          mapping: row.mapping as ColumnMapping[],
          retainUnmapped: row.retainUnmapped,
          policy: options.policy,
        };
        const candidates = readStagedRows(staged, planOptions);
        const keys = lookupKeys(candidates);
        const lookup = await lookupForImport(tx, workspaceId, keys.keys, keys.linkedin, { lock: true });
        const plan = planImport(staged, candidates, lookup, planOptions);
        // Checked at confirmation too; stages or lists added since then could only make it smaller.
        if (tooManyNewNames(plan)) throw new Error('import would create too many stages or lists');
        const written = await writeImport(tx, {
          workspaceId,
          importId,
          actorUserId: row.confirmedBy,
          plan,
          staged,
          defaultSourceName: options.sourceName,
          extraTags: options.tags,
          destinationListId: options.destination?.listId ?? null,
          onProgress: (done) =>
            progress(Math.min(row.rowCount, Math.round((done / Math.max(1, plan.leads.size)) * row.rowCount))),
        });
        const summary = {
          ...plan.counts,
          tagLinks: written.tagLinks,
          suppressionsAdded: written.suppressionsAdded,
          sourceRows: written.sourceRows,
          durationMs: Date.now() - started,
          ...(options.destination?.listId
            ? {
                list: {
                  listId: options.destination.listId,
                  name: options.destination.listName ?? 'List',
                  added: written.list?.added ?? 0,
                  alreadyMembers: written.list?.alreadyMembers ?? 0,
                  missing: written.list === null,
                },
              }
            : {}),
        };
        // Refresh planner statistics in the same transaction, so they become visible together with the new rows.
        // Without them, the first searches after a large import can be planned as if the tables were empty.
        if (plan.leads.size >= 200) await refreshLeadStatistics(tx);
        await setImportStatus(tx, {
          workspaceId,
          importId,
          status: 'completed',
          summary,
          processedRows: row.rowCount,
          finished: true,
        });
        await recordActivity(tx, {
          workspaceId,
          actorUserId: null,
          actorName: 'ColdOutbox',
          action: 'import.completed',
          reason: activityReason.importCompleted({
            created: plan.counts.created,
            updated: plan.counts.updated,
            unchanged: plan.counts.unchanged,
            notImported: plan.counts.invalid_email + plan.counts.missing_email + plan.counts.unreadable,
          }),
          subjectType: 'import',
          subjectId: importId,
          subjectLabel: row.fileName,
          correlationId: `job:${job.id}`.slice(0, 64),
        });
        await purgeFinishedImportRows(tx, workspaceId, 24);
        // New addresses get their domain checked in the background, in the same transaction as the import.
        if (deps.domainChecks && plan.counts.created > 0) await enqueueDomainChecks(tx, deps.boss, workspaceId);
        return summary;
      });
      log.info(
        result
          ? { rows: result.rows, created: result.created, updated: result.updated, durationMs: result.durationMs }
          : {},
        result ? 'import completed' : 'import already handled',
      );
      return { status: result ? 'completed' : 'skipped' };
    } catch (err) {
      const final = job.retryCount >= LEAD_IMPORT_RETRY_LIMIT;
      log.error({ err, final }, 'import attempt failed');
      await withDbContext(db, { workspaceId }, async (tx) => {
        const row = await lockImport(tx, workspaceId, importId);
        if (!row || row.status !== 'running') return;
        await setImportStatus(tx, {
          workspaceId,
          importId,
          status: final ? 'failed' : 'queued',
          failureMessage: final ? IMPORT_FAILURE.failed : IMPORT_FAILURE.retrying,
          processedRows: 0,
          ...(final ? { finished: false } : {}),
        });
        if (final) {
          await recordActivity(tx, {
            workspaceId,
            actorUserId: null,
            actorName: 'ColdOutbox',
            action: 'import.failed',
            reason: activityReason.importFailed(),
            subjectType: 'import',
            subjectId: importId,
            subjectLabel: row.fileName,
            correlationId: `job:${job.id}`.slice(0, 64),
          });
        }
      }).catch((markErr: unknown) => {
        log.error({ err: markErr }, 'could not record the import failure');
      });
      throw new JobFailure(final ? IMPORT_FAILURE.failed : IMPORT_FAILURE.retrying);
    }
  };
}
