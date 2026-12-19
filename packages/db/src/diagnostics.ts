import { eq, sql } from 'drizzle-orm';
import { fromDrizzle, type Db, type PgBoss } from 'pg-boss';
import type { Database, Transaction } from './client.ts';
import { DIAGNOSTIC_QUEUE, type DiagnosticJobData } from './queue.ts';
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

// A type alias (not an interface) so it satisfies drizzle's Record<string, unknown> row constraint.
type ViewRow = {
  id: string;
  request_key: string;
  outcome: DiagnosticOutcome;
  hold_ms: number;
  status: 'queued' | 'completed';
  effect_count: number;
  requested_at: Date;
  completed_at: Date | null;
  job_state: JobState | null;
  retry_count: number | null;
  retry_limit: number | null;
  failure_message: string | null;
};

/**
 * The run and its job are read in one statement, so both come from the same
 * snapshot. Two separate reads could pair a stale run row with a newer job state
 * (for example "completed" with no effect) when the worker commits in between.
 * The join reads pg-boss's documented job table.
 */
const VIEW_SELECT = sql`
  select r.id, r.request_key, r.outcome, r.hold_ms, r.status, r.effect_count, r.requested_at, r.completed_at,
         j.state::text as job_state, j.retry_count, j.retry_limit,
         case when j.state in ('failed', 'retry') then left(j.output->>'message', 200) end as failure_message
    from coldoutbox.diagnostic_runs r
    left join pgboss.job j on j.name = ${DIAGNOSTIC_QUEUE} and j.id = r.id`;

function toView(row: ViewRow): DiagnosticRunView {
  return {
    run: {
      id: row.id,
      requestKey: row.request_key,
      outcome: row.outcome,
      holdMs: row.hold_ms,
      status: row.status,
      effectCount: row.effect_count,
      requestedAt: new Date(row.requested_at),
      completedAt: row.completed_at ? new Date(row.completed_at) : null,
    },
    job:
      row.job_state === null
        ? null
        : {
            state: row.job_state,
            retryCount: row.retry_count ?? 0,
            retryLimit: row.retry_limit ?? 0,
            failureMessage: row.failure_message,
          },
  };
}

export async function getDiagnosticRun(db: Database, id: string): Promise<DiagnosticRunView | null> {
  const result = await db.execute<ViewRow>(sql`${VIEW_SELECT} where r.id = ${id}`);
  const row = result.rows[0];
  return row ? toView(row) : null;
}

export async function listRecentDiagnosticRuns(db: Database, limit: number): Promise<DiagnosticRunView[]> {
  const result = await db.execute<ViewRow>(sql`${VIEW_SELECT} order by r.requested_at desc limit ${limit}`);
  return result.rows.map(toView);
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
        set status = 'completed', completed_at = clock_timestamp(), effect_count = effect_count + 1
      where id = $1 and status = 'queued'
      returning id`,
    [runId],
  );
  return rows.length === 1;
}
