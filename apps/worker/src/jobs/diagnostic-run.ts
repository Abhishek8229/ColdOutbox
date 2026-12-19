import { setTimeout as delay } from 'node:timers/promises';
import {
  completeDiagnosticRun,
  lockDiagnosticRun,
  type DiagnosticJobData,
  type Job,
  type QueueDb,
} from '@coldoutbox/db';
import type { Logger } from '@coldoutbox/runtime';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DiagnosticResult {
  applied: boolean;
}

/**
 * Processes one synthetic diagnostic run inside the job's own transaction.
 *
 * - The run row is locked, so two deliveries of the same run serialise.
 * - A run that is already completed is acknowledged without a second effect.
 * - "fail" runs throw, so retries and final failure are observable.
 * - The optional hold honours the job's abort signal, so shutdown and expiry
 *   interrupt it and the job is retried instead of silently lost.
 */
export function createDiagnosticRunHandler(logger: Logger) {
  return async (jobs: Job<DiagnosticJobData>[], tx: QueueDb): Promise<DiagnosticResult> => {
    const [job] = jobs;
    if (!job) throw new Error('No job was delivered to the diagnostic handler.');
    const runId = job.data.runId;
    if (typeof runId !== 'string' || !UUID.test(runId)) throw new Error('The diagnostic job has no valid run ID.');

    const run = await lockDiagnosticRun(tx, runId);
    if (!run) throw new Error('The diagnostic run does not exist.');
    if (run.status === 'completed') {
      logger.info({ jobId: job.id, runId }, 'diagnostic run already completed, duplicate delivery ignored');
      return { applied: false };
    }
    if (run.holdMs > 0) await delay(run.holdMs, undefined, { signal: job.signal });
    if (run.outcome === 'fail') throw new Error('Synthetic failure requested by the diagnostic run.');

    const applied = await completeDiagnosticRun(tx, runId);
    logger.info({ jobId: job.id, runId, applied, retryCount: job.retryCount }, 'diagnostic run processed');
    return { applied };
  };
}
