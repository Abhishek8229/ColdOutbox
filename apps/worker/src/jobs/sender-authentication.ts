import { DOMAIN_HEALTH_TTL_HOURS, sendingDomainInput, sendingDomainNotes } from '@coldoutbox/core';
import {
  authenticationPublished,
  enqueueSenderDomainChecks,
  markHealthRequested,
  senderDomainHealth,
  type PgBoss,
  type Transaction,
} from '@coldoutbox/db';

/**
 * The launch gate again, for a scheduled campaign message about to go: DNS may have changed since it was
 * confirmed. The verdict is the one launch and Apply approvals use (sendingDomainNotes), on the stored result.
 * Callers apply it where launch does (real sending of campaign mail) and hold the reservation lock, so one
 * worker at a time decides whether a new check is needed.
 */

const TTL_MS = DOMAIN_HEALTH_TTL_HOURS * 3_600_000;
/** While neither SPF nor DKIM is confirmed: how old the result may be, and how long a waiting message waits. */
const RECHECK_MS = 15 * 60_000;
/** The longest a message waits for a requested check of old or missing evidence. */
const CHECK_WAIT_MS = 30 * 60_000;
/** How soon a message waiting for that check looks again. */
const CHECK_RETRY_MS = 2 * 60_000;

export interface AuthenticationWait {
  reason: 'domain_unauthenticated' | 'waiting_for_domain_check';
  retryAt: number;
}

/** The launch gate's verdict on a stored result: a domain with neither SPF nor DKIM. */
function unauthenticated(stored: Parameters<typeof sendingDomainInput>[0], now: number): boolean {
  return sendingDomainNotes([sendingDomainInput(stored)], new Date(now)).unauthenticated.length > 0;
}

/** The verdict alone, without asking for a check: the last look before the provider call. */
export async function senderUnauthenticated(
  tx: Transaction,
  workspaceId: string,
  domain: string,
  now: number,
): Promise<boolean> {
  return unauthenticated(await senderDomainHealth(tx, workspaceId, domain), now);
}

/** Why the message must wait for its sending domain, or null when it may go. */
export async function senderAuthentication(
  tx: Transaction,
  input: {
    workspaceId: string;
    domain: string;
    now: number;
    boss: PgBoss;
    /** Whether this server runs DNS checks. Without them only the stored result counts, as at launch. */
    refresh: boolean;
  },
): Promise<AuthenticationWait | null> {
  const { workspaceId, domain, now } = input;
  const stored = await senderDomainHealth(tx, workspaceId, domain);
  const blocked = unauthenticated(stored, now);
  let awaitingCheck = false;
  if (input.refresh) {
    const checkedAt = stored.healthCheckedAt?.getTime() ?? null;
    const age = checkedAt === null ? Infinity : now - checkedAt;
    const outdated = age > TTL_MS;
    if (outdated || (age > RECHECK_MS && !authenticationPublished(stored.health ?? []))) {
      let requested = stored.healthRequestedAt?.getTime() ?? 0;
      // A request already answered, or unanswered for a day, is asked again.
      if (requested <= (checkedAt ?? 0) || now - requested > TTL_MS) {
        await markHealthRequested(tx, workspaceId, [domain]);
        requested = now;
      }
      // One waiting and one running check per workspace, however many messages ask.
      await enqueueSenderDomainChecks(tx, input.boss, workspaceId);
      // Bounded: a check that never answers must not keep mail back for good; the stored result then decides.
      awaitingCheck = outdated && now - requested < CHECK_WAIT_MS;
    }
  }
  if (blocked) return { reason: 'domain_unauthenticated', retryAt: now + RECHECK_MS };
  if (awaitingCheck) return { reason: 'waiting_for_domain_check', retryAt: now + CHECK_RETRY_MS };
  return null;
}
