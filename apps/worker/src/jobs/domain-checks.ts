import { classifyDomain, isReservedDomain, type DomainCheck } from '@coldoutbox/core';
import {
  domainAttempts,
  domainsDue,
  enqueueDomainChecks,
  saveDomainChecks,
  withDbContext,
  type Database,
  type DomainCheckJobData,
  type Job,
  type PgBoss,
} from '@coldoutbox/db';
import type { DomainResolver } from '@coldoutbox/providers';
import type { Logger } from '@coldoutbox/runtime';
import { JobFailure } from './diagnostic-run.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BATCH = 40;
const PARALLEL = 6;

/**
 * Checks a batch of one workspace's email domains, then queues the next batch
 * if more are due. Lookups run outside any transaction; results are saved in
 * one short transaction. Reserved test names are never looked up by the real
 * resolver. Only domains are queried; no mail server is ever contacted.
 */
export function createDomainCheckHandler(db: Database, boss: PgBoss, resolver: DomainResolver, logger: Logger) {
  return async (jobs: Job<DomainCheckJobData>[]): Promise<{ checked: number }> => {
    const [job] = jobs;
    const workspaceId = job?.data.workspaceId;
    if (!job || typeof workspaceId !== 'string' || !UUID.test(workspaceId)) {
      throw new JobFailure('The domain check job has no valid workspace ID.');
    }
    const due = await withDbContext(db, { workspaceId }, (tx) => domainsDue(tx, workspaceId, BATCH));
    if (due.length === 0) return { checked: 0 };
    const attempts = await withDbContext(db, { workspaceId }, (tx) =>
      domainAttempts(
        tx,
        workspaceId,
        due.map((d) => d.domain),
      ),
    );

    const results: { domain: string; check: DomainCheck; method: 'dns' | 'fixture' | 'none' }[] = [];
    const queue = due.map((d) => d.domain);
    const work = async () => {
      for (let domain = queue.shift(); domain !== undefined; domain = queue.shift()) {
        if (job.signal.aborted) return;
        if (resolver.mode === 'system' && isReservedDomain(domain)) {
          results.push({
            domain,
            method: 'none',
            check: { domainState: 'reserved', mailRoute: 'unknown', mxHosts: [], failure: null, ttlHours: 168 },
          });
          continue;
        }
        const mx = await resolver.mx(domain);
        const address = mx.kind === 'no_records' ? await resolver.address(domain) : null;
        results.push({
          domain,
          method: resolver.mode === 'system' ? 'dns' : 'fixture',
          check: classifyDomain(mx, address, attempts.get(domain) ?? 0),
        });
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
    await withDbContext(db, { workspaceId }, async (tx) => {
      await saveDomainChecks(tx, workspaceId, results);
      // More to do: the next batch runs as its own job, so one workspace never holds a worker for long.
      if (due.length === BATCH) await enqueueDomainChecks(tx, boss, workspaceId, { startAfterSeconds: 1 });
    });
    logger.info(
      { jobId: job.id, checked: results.length, failed: results.filter((r) => r.check.failure).length },
      'domain checks saved',
    );
    return { checked: results.length };
  };
}
