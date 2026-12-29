import type pg from 'pg';
import { QUEUE_SCHEMA } from './queue.ts';
import { quoteIdent } from './identifiers.ts';

export interface QueueCounts {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
}

/**
 * Live job counts for one queue, read from pg-boss's documented job table.
 * "waiting" covers created and retry jobs.
 */
export async function queueCounts(pool: Pick<pg.Pool, 'query'>, queue: string): Promise<QueueCounts> {
  const result = await pool.query<{ state: string; n: string }>(
    `select state, count(*) as n from ${quoteIdent(QUEUE_SCHEMA)}.job where name = $1 group by state`,
    [queue],
  );
  const counts: QueueCounts = { waiting: 0, active: 0, completed: 0, failed: 0 };
  for (const row of result.rows) {
    const n = Number(row.n);
    if (row.state === 'created' || row.state === 'retry') counts.waiting += n;
    else if (row.state === 'active') counts.active += n;
    else if (row.state === 'completed') counts.completed += n;
    else if (row.state === 'failed') counts.failed += n;
  }
  return counts;
}
