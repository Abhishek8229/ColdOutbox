import {
  analyseSpf,
  dkimSelectorsFor,
  evaluateDomainHealth,
  isReservedDomain,
  type CheckResult,
  type DomainDnsEvidence,
} from '@coldoutbox/core';
import {
  leastRecentlyChecked,
  listSenderDomains,
  saveDomainHealth,
  withDbContext,
  type Database,
  type Job,
  type WorkspaceJobData,
} from '@coldoutbox/db';
import type { DomainResolver } from '@coldoutbox/providers';
import type { Logger } from '@coldoutbox/runtime';
import { JobFailure } from './diagnostic-run.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DOMAINS = 50;

/** A reserved test name (example.com, *.test) is never looked up in real DNS. */
function reservedResult(): CheckResult[] {
  return (['spf', 'dkim', 'dmarc', 'mx'] as const).map((check) => ({
    check,
    status: 'unknown' as const,
    summary: 'This is a reserved test domain, so ColdOutbox does not look it up in DNS.',
    recommendation: null,
    records: [],
  }));
}

/**
 * Domain health for one workspace's sending domains (1.03): SPF, DKIM, DMARC
 * and MX from DNS. Lookups run outside any transaction; each domain's result
 * is saved in its own short transaction. Only DNS is queried; no mail server
 * is contacted and nothing is changed.
 */
export function createSenderDomainHandler(db: Database, resolver: DomainResolver, logger: Logger) {
  return async (jobs: Job<WorkspaceJobData>[]): Promise<{ checked: number }> => {
    const [job] = jobs;
    const workspaceId = job?.data.workspaceId;
    if (!job || typeof workspaceId !== 'string' || !UUID.test(workspaceId)) {
      throw new JobFailure('The domain health job has no valid workspace ID.');
    }
    // Checks someone asked for and is still waiting for come first, then the oldest results.
    const all = await withDbContext(db, { workspaceId }, (tx) => listSenderDomains(tx, workspaceId));
    const waiting = (d: (typeof all)[number]) =>
      d.healthRequestedAt !== null && d.healthRequestedAt.getTime() > (d.healthCheckedAt?.getTime() ?? 0);
    const domains = leastRecentlyChecked(all, (d) => (waiting(d) ? null : d.healthCheckedAt)).slice(0, MAX_DOMAINS);
    let checked = 0;
    for (const d of domains) {
      if (job.signal.aborted) break;
      if (resolver.mode === 'system' && isReservedDomain(d.domain)) {
        await withDbContext(db, { workspaceId }, (tx) =>
          saveDomainHealth(tx, workspaceId, d.domain, reservedResult(), 'none'),
        );
        continue;
      }
      const selectors = dkimSelectorsFor(d.providers, d.dkimSelectors);
      const [mx, root, dmarc, ...dkim] = await Promise.all([
        resolver.mx(d.domain),
        resolver.txt(d.domain),
        resolver.txt(`_dmarc.${d.domain}`),
        ...selectors.map((s) => resolver.txt(`${s}._domainkey.${d.domain}`)),
      ]);
      // Includes and redirects are followed after the domain's own record is read (bounded in number and time).
      const spf = await analyseSpf(d.domain, root, resolver, d.providers);
      const evidence: DomainDnsEvidence = {
        mx,
        root,
        spf,
        dmarc,
        dkim: selectors.map((selector, i) => ({ selector, lookup: dkim[i] ?? { kind: 'failed', code: 'UNKNOWN' } })),
      };
      const health = evaluateDomainHealth(evidence, d.providers);
      await withDbContext(db, { workspaceId }, (tx) =>
        saveDomainHealth(tx, workspaceId, d.domain, health.checks, resolver.mode === 'system' ? 'dns' : 'fixture'),
      );
      checked += 1;
    }
    logger.info({ jobId: job.id, checked }, 'sender domain health saved');
    return { checked };
  };
}
