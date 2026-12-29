import { activityReason, extractFacts, type ResearchFailure } from '@coldoutbox/core';
import {
  finishResearch,
  getResearch,
  recordActivity,
  withDbContext,
  type Database,
  type Job,
  type ResearchJobData,
} from '@coldoutbox/db';
import { ResearchFetchError, type PageReader } from '@coldoutbox/providers';
import type { Logger } from '@coldoutbox/runtime';
import { JobFailure } from './diagnostic-run.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads one public company page a person named (2.10) and keeps the short
 * sentences found on it, each with the page address and the retrieval time,
 * waiting for a person's review. No model and no draft units are used. When
 * the page cannot be read, nothing is claimed about the company.
 */
export function createResearchHandler(db: Database, reader: PageReader, logger: Logger) {
  return async (jobs: Job<ResearchJobData>[]): Promise<{ facts: number }> => {
    const [job] = jobs;
    const workspaceId = job?.data.workspaceId;
    const researchId = job?.data.researchId;
    if (
      !job ||
      typeof workspaceId !== 'string' ||
      !UUID.test(workspaceId) ||
      typeof researchId !== 'string' ||
      !UUID.test(researchId)
    )
      throw new JobFailure('The research job has no valid workspace or research ID.');
    const research = await withDbContext(db, { workspaceId }, (tx) => getResearch(tx, workspaceId, researchId));
    if (!research || research.status !== 'queued') return { facts: 0 };
    let status: 'done' | 'failed' | 'unavailable' = 'done';
    let errorCode: ResearchFailure | null = null;
    let pageTitle: string | null = null;
    let facts: string[] = [];
    let url = research.url;
    try {
      const page = await reader.read(research.url, job.signal);
      url = page.url;
      const extracted = extractFacts(page.body);
      pageTitle = extracted.title;
      facts = extracted.facts;
      if (facts.length === 0) {
        status = 'unavailable';
        errorCode = 'no_facts';
      }
    } catch (error) {
      errorCode = error instanceof ResearchFetchError ? error.code : 'http_error';
      status = errorCode === 'not_simulated' || errorCode === 'blocked_address' ? 'unavailable' : 'failed';
    }
    const saved = await withDbContext(db, { workspaceId }, async (tx) => {
      const n = await finishResearch(tx, {
        workspaceId,
        id: researchId,
        status,
        errorCode,
        pageTitle,
        simulated: reader.mode === 'simulated',
        facts,
        companyKey: research.companyKey,
        url,
      });
      await recordActivity(tx, {
        workspaceId,
        actorUserId: null,
        actorName: 'ColdOutbox',
        action: 'research.completed',
        reason: activityReason.researchCompleted(n),
        subjectType: 'company',
        subjectId: researchId,
        subjectLabel: research.companyName.slice(0, 200),
        correlationId: `research-${researchId.slice(0, 8)}`,
      });
      return n;
    });
    logger.info({ jobId: job.id, researchId, status, facts: saved, mode: reader.mode }, 'company page read');
    return { facts: saved };
  };
}
