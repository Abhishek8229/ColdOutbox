import { activityReason, blocklistState, sealingContext, type BlocklistError } from '@coldoutbox/core';
import {
  getIntegration,
  leastRecentlyChecked,
  listSenderDomains,
  placeHold,
  recordActivity,
  saveBlocklist,
  setIntegrationStatus,
  withDbContext,
  type Database,
  type Job,
  type WorkspaceJobData,
} from '@coldoutbox/db';
import { BlocklistProviderError, MAX_DOMAINS, type BlocklistMonitor } from '@coldoutbox/providers';
import type { BlocklistSettings, Logger } from '@coldoutbox/runtime';
import { JobFailure } from './diagnostic-run.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GAP_MS = 750;

const pause = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Reads HetrixTools blacklist monitor results for one workspace's sending
 * domains (2.05), with the workspace's own API key, one domain at a time.
 * A listing puts the domain on hold for an owner to review. An error keeps
 * the previous result with its date and is shown as an error, never as
 * "not listed".
 */
export function createBlocklistHandler(
  db: Database,
  settings: BlocklistSettings,
  monitor: BlocklistMonitor,
  logger: Logger,
) {
  return async (jobs: Job<WorkspaceJobData>[]): Promise<{ read: number }> => {
    const [job] = jobs;
    const workspaceId = job?.data.workspaceId;
    if (!job || typeof workspaceId !== 'string' || !UUID.test(workspaceId)) {
      throw new JobFailure('The blocklist job has no valid workspace ID.');
    }
    const { domains, apiKey } = await withDbContext(db, { workspaceId }, async (tx) => {
      const list = await listSenderDomains(tx, workspaceId);
      if (settings.mode === 'simulated') return { domains: list, apiKey: 'simulated' };
      const integration = await getIntegration(tx, workspaceId, 'hetrixtools');
      if (!integration || !settings.keyring) return { domains: list, apiKey: null };
      try {
        return {
          domains: list,
          apiKey: settings.keyring.openText(integration.sealed, sealingContext.integration(workspaceId, 'hetrixtools')),
        };
      } catch {
        await setIntegrationStatus(tx, workspaceId, 'hetrixtools', 'key_unreadable');
        return { domains: list, apiKey: null };
      }
    });
    if (!apiKey) return { read: 0 };

    let read = 0;
    let failure: BlocklistError | null = null;
    for (const d of leastRecentlyChecked(domains, (x) => x.blocklistFetchedAt).slice(0, MAX_DOMAINS)) {
      if (job.signal.aborted) break;
      if (read > 0 && monitor.mode === 'live') await pause(GAP_MS);
      try {
        const result = await monitor.monitorFor(apiKey, d.domain, job.signal);
        const state = blocklistState(result, new Date());
        await withDbContext(db, { workspaceId }, async (tx) => {
          await saveBlocklist(tx, workspaceId, {
            domain: d.domain,
            state,
            listed: result?.listed ?? [],
            checkedAt: result?.lastCheckAt ?? null,
            simulated: monitor.mode === 'simulated',
          });
          if (state === 'listed') {
            const placed = await placeHold(tx, {
              workspaceId,
              scope: 'domain',
              targetKey: d.domain,
              reason: 'blocklist_listing',
              source: 'blocklist',
              detail: `${String(result?.listed.length ?? 0)} lists`,
            });
            if (placed.created) {
              await recordActivity(tx, {
                workspaceId,
                actorUserId: null,
                actorName: 'ColdOutbox',
                action: 'blocklist.listing_found',
                reason: activityReason.listingFound(result?.listed.length ?? 0),
                subjectType: 'domain',
                subjectId: workspaceId,
                subjectLabel: d.domain,
                correlationId: `blocklist-${job.id.slice(0, 8)}`,
              });
            }
          }
        });
        read += 1;
      } catch (error) {
        failure = error instanceof BlocklistProviderError ? error.kind : 'unexpected';
        await withDbContext(db, { workspaceId }, (tx) =>
          saveBlocklist(tx, workspaceId, {
            domain: d.domain,
            state: 'error',
            listed: [],
            checkedAt: null,
            simulated: monitor.mode === 'simulated',
          }),
        );
        // A refused key or a rate limit applies to every domain: stop for now.
        if (failure === 'auth_failed' || failure === 'rate_limited') break;
      }
    }
    if (settings.mode === 'live') {
      await withDbContext(db, { workspaceId }, (tx) =>
        setIntegrationStatus(tx, workspaceId, 'hetrixtools', failure ?? 'ok'),
      );
    }
    logger.info({ jobId: job.id, read, failure }, 'blocklist results read');
    return { read };
  };
}
