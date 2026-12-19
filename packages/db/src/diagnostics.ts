import { desc, eq, sql } from 'drizzle-orm';
import { fromDrizzle, type Db, type PgBoss } from 'pg-boss';
import type { Database, Transaction } from './client.ts';
import { DIAGNOSTIC_QUEUE, findJob, type DiagnosticJobData } from './queue.ts';
import { MAX_DIAGNOSTIC_HOLD_MS, diagnosticRuns, type DiagnosticOutcome } from './schema.ts';

/**
 * Synthetic diagnostic jobs. They have no external effect. They exist to prove
 * the job system: a run row and its job commit together or not at all, the
 * worker applies the effect exactly once, and failures stay observable.
 */

export type DiagnosticRun = typeof diagnosticRuns.$inferSelect;

export interface DiagnosticRequest {
  requestKey: string;
  outcome: DiagnosticOutcome;
  holdMs: number;
}

export type CreateDiagnosticResult =
  { kind: 'created'; run: DiagnosticRun } | { kind: 'existing'; run: DiagnosticRun } | { kind: 'conflict' };

function assertRequest(request: DiagnosticRequest): void {
  if (!Number.isInteger(request.holdMs) || request.holdMs < 0 || request.holdMs > MAX_DIAGNOSTIC_HOLD_MS) {
    throw new RangeError(`holdMs must be an integer between 0 and ${String(MAX_DIAGNOSTIC_HOLD_MS)}`);
  }
}

/**
 * Insert the run and enqueue its job inside the caller's transaction. The job ID
 * equals the run ID, so a repeated enqueue for the same run cannot create a
 * second job. If the transaction rolls back, neither the row nor the job exists.
 */
export async function enqueueDiagnosticRun(
  tx: Transaction,
  boss: PgBoss,
  request: DiagnosticRequest,
): Promise<CreateDiagnosticResult> {
  assertRequest(request);
  const inserted = await tx
    .insert(diagnosticRuns)
    .values({ requestKey: request.requestKey, outcome: request.outcome, holdMs: request.holdMs })
    .onConflictDoNothing({ target: diagnosticRuns.requestKey })
    .returning();
  const run = inserted[0];
  if (run) {
    const data: DiagnosticJobData = { runId: run.id };
    const jobId = await boss.send(DIAGNOSTIC_QUEUE, data, { id: run.id, db: fromDrizzle(tx, sql) });
    if (jobId !== run.id) throw new Error('The diagnostic job was not created.');
    return { kind: 'created', run };
  }

  // The key was used before. Same content returns the recorded run; different content conflicts.
  const [existing] = await tx.select().from(diagnosticRuns).where(eq(diagnosticRuns.requestKey, request.requestKey));
  if (!existing) throw new Error('A conflicting diagnostic run disappeared during the request.');
  if (existing.outcome !== request.outcome || existing.holdMs !== request.holdMs) return { kind: 'conflict' };
  return { kind: 'existing', run: existing };
}

export function createDiagnosticRun(
  db: Database,
  boss: PgBoss,
  request: DiagnosticRequest,
): Promise<CreateDiagnosticResult> {
  return db.transaction((tx) => enqueueDiagnosticRun(tx, boss, request));
}

export type JobState = 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';

export interface DiagnosticRunView {
  run: DiagnosticRun;
  job: { state: JobState; retryCount: number; retryLimit: number; failureMessage: string | null } | null;
}

function failureMessage(output: unknown): string | null {
  if (typeof output !== 'object' || output === null) return null;
  const message = (output as { message?: unknown }).message;
  return typeof message === 'string' ? message.slice(0, 200) : null;
}

export async function getDiagnosticRun(db: Database, boss: PgBoss, id: string): Promise<DiagnosticRunView | null> {
  const [run] = await db.select().from(diagnosticRuns).where(eq(diagnosticRuns.id, id));
  if (!run) return null;
  const job = await findJob(boss, DIAGNOSTIC_QUEUE, id);
  return {
    run,
    job: job
      ? {
          state: job.state,
          retryCount: job.retryCount,
          retryLimit: job.retryLimit,
          failureMessage: job.state === 'failed' || job.state === 'retry' ? failureMessage(job.output) : null,
        }
      : null,
  };
}

export async function listRecentDiagnosticRuns(db: Database, limit: number): Promise<DiagnosticRun[]> {
  return db.select().from(diagnosticRuns).orderBy(desc(diagnosticRuns.requestedAt)).limit(limit);
}

// ---------------------------------------------------------------------------
// Worker-side statements. They run on the pg-boss transactional worker's own
// transaction, so the effect and the job completion commit together.
// ---------------------------------------------------------------------------

export interface LockedRun {
  outcome: DiagnosticOutcome;
  status: 'queued' | 'completed';
  holdMs: number;
}

/** Lock the run row for the rest of the job's transaction. */
export async function lockDiagnosticRun(tx: Db, runId: string): Promise<LockedRun | null> {
  const { rows } = await tx.executeSql(
    `select outcome, status, hold_ms from coldoutbox.diagnostic_runs where id = $1 for update`,
    [runId],
  );
  const row = rows[0] as { outcome: DiagnosticOutcome; status: 'queued' | 'completed'; hold_ms: number } | undefined;
  return row ? { outcome: row.outcome, status: row.status, holdMs: row.hold_ms } : null;
}

/** Apply the run's effect once. Returns false when it was already applied. */
export async function completeDiagnosticRun(tx: Db, runId: string): Promise<boolean> {
  const { rows } = await tx.executeSql(
    `update coldoutbox.diagnostic_runs
        set status = 'completed', completed_at = now(), effect_count = effect_count + 1
      where id = $1 and status = 'queued'
      returning id`,
    [runId],
  );
  return rows.length === 1;
}
