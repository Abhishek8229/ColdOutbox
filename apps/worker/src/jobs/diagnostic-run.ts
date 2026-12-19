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
 * A job failure whose message is safe to store with the job and show through the
 * API. pg-boss keeps the thrown error as the job's output, so any other error is
 * logged here and replaced with a generic message.
 */
export class JobFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobFailure';
  }
}

export const FAILURE_MESSAGES = {
  requested: 'Synthetic failure requested by the diagnostic run.',
  interrupted: 'The job was interrupted before it finished and will be retried.',
  missingRun: 'The diagnostic run does not exist.',
  invalidJob: 'The diagnostic job has no valid run ID.',
  unexpected: 'The job failed unexpectedly. Details are in the worker log.',
} as const;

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
    if (!job) throw new JobFailure(FAILURE_MESSAGES.invalidJob);
    const runId = job.data.runId;
    if (typeof runId !== 'string' || !UUID.test(runId)) throw new JobFailure(FAILURE_MESSAGES.invalidJob);

    try {
      const run = await lockDiagnosticRun(tx, runId);
      if (!run) throw new JobFailure(FAILURE_MESSAGES.missingRun);
      if (run.status === 'completed') {
        logger.info({ jobId: job.id, runId }, 'diagnostic run already completed, duplicate delivery ignored');
        return { applied: false };
      }
      if (run.holdMs > 0) await delay(run.holdMs, undefined, { signal: job.signal });
      if (run.outcome === 'fail') throw new JobFailure(FAILURE_MESSAGES.requested);

      const applied = await completeDiagnosticRun(tx, runId);
      logger.info({ jobId: job.id, runId, applied, retryCount: job.retryCount }, 'diagnostic run processed');
      return { applied };
    } catch (err) {
      if (err instanceof JobFailure) throw err;
      if (job.signal.aborted) throw new JobFailure(FAILURE_MESSAGES.interrupted);
      logger.error({ err, jobId: job.id, runId }, 'diagnostic run failed');
      throw new JobFailure(FAILURE_MESSAGES.unexpected);
    }
  };
}
