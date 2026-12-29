import type { OperationCategory } from '@coldoutbox/core';
import { API_PREFIX } from '@coldoutbox/contracts';
import { AppError } from '@coldoutbox/runtime';

/**
 * S09 abuse controls for sensitive operations (ARCHITECTURE.md, "Security,
 * abuse response and data lifetime"): each kind of operation has its own
 * limit per workspace, independent of the per-address request limit, so one
 * busy or abusive workspace cannot use up anyone else's share and a burst of
 * one kind (exports) never blocks another (the emergency stop is never
 * limited here). Counters live in memory per API process, like the
 * per-address limits; with several API processes each keeps its own.
 */

export type OperationLimit =
  | 'imports'
  | 'exports'
  | 'ai'
  | 'mailbox_consent'
  | 'invitations'
  | 'manual_sends'
  | 'purchases'
  | 'leads'
  | 'analytics';

export interface GuardedRoute {
  category: OperationCategory;
  limit: OperationLimit;
}

const ws = `${API_PREFIX}/workspaces/:workspaceId`;

/**
 * Changes that the installation hold or a quarantine may pause, keyed by
 * method and route. Anything not listed (reading, editing, opt-outs,
 * do-not-contact entries, resolving uncertain messages, the emergency stop,
 * disconnecting a mailbox) is never paused by them.
 */
export const GUARDED_ROUTES: Readonly<Record<string, GuardedRoute>> = {
  [`POST ${ws}/campaigns/:campaignId/launch`]: { category: 'outbound', limit: 'manual_sends' },
  [`POST ${ws}/campaigns/:campaignId/sending/resume`]: { category: 'outbound', limit: 'manual_sends' },
  // Resuming a restored lead's cancelled steps arms new sends, like resuming a campaign.
  [`POST ${ws}/leads/:leadId/outreach-resume`]: { category: 'outbound', limit: 'manual_sends' },
  // Releasing follow-ups held after a restore from a backup arms new sends too.
  [`POST ${ws}/campaigns/:campaignId/sending/restore-release`]: { category: 'outbound', limit: 'manual_sends' },
  [`POST ${ws}/sending/resume`]: { category: 'outbound', limit: 'manual_sends' },
  [`POST ${ws}/inbox/conversations/:conversationId/reply`]: { category: 'outbound', limit: 'manual_sends' },
  [`POST ${ws}/placement-tests`]: { category: 'outbound', limit: 'manual_sends' },
  [`POST ${ws}/compose/send`]: { category: 'outbound', limit: 'manual_sends' },
  [`PUT ${ws}/compose/emails/:composeId`]: { category: 'outbound', limit: 'manual_sends' },
  [`POST ${ws}/compose/emails/:composeId/reschedule`]: { category: 'outbound', limit: 'manual_sends' },
  [`POST ${ws}/campaigns/:campaignId/drafts/:leadId/:step/generate`]: { category: 'spending', limit: 'ai' },
  [`POST ${ws}/campaigns/:campaignId/ai-batch`]: { category: 'spending', limit: 'ai' },
  [`POST ${ws}/inbox/messages/:messageId/suggest`]: { category: 'spending', limit: 'ai' },
  [`POST ${ws}/campaigns/:campaignId/research`]: { category: 'spending', limit: 'ai' },
  [`POST ${ws}/credits/trial`]: { category: 'spending', limit: 'purchases' },
  [`POST ${ws}/billing/checkout`]: { category: 'spending', limit: 'purchases' },
  // A call to a paid provider with the workspace's saved key.
  [`POST ${ws}/website/analytics/refresh`]: { category: 'spending', limit: 'analytics' },
  [`POST ${ws}/imports`]: { category: 'growth', limit: 'imports' },
  [`POST ${ws}/imports/:importId/confirm`]: { category: 'growth', limit: 'imports' },
  [`POST ${ws}/imports/:importId/retry`]: { category: 'growth', limit: 'imports' },
  [`POST ${ws}/leads/export`]: { category: 'growth', limit: 'exports' },
  [`POST ${ws}/leads`]: { category: 'growth', limit: 'leads' },
  [`POST ${ws}/mailboxes/connect`]: { category: 'growth', limit: 'mailbox_consent' },
  // S10: Postmaster Tools consent counts with mailbox consent; refresh and disconnect are never paused.
  [`POST ${ws}/deliverability/postmaster/connect`]: { category: 'growth', limit: 'mailbox_consent' },
  [`POST ${ws}/invitations`]: { category: 'growth', limit: 'invitations' },
};

export function guardedRoute(method: string, routeUrl: string | undefined): GuardedRoute | null {
  if (!routeUrl) return null;
  return GUARDED_ROUTES[`${method.toUpperCase()} ${routeUrl}`] ?? null;
}

export interface LimitRule {
  max: number;
  windowMs: number;
}

/**
 * Fixed-window counters keyed by limit and subject (a workspace or a client
 * address). Bounded: windows that ended are dropped, and past `maxKeys` the
 * oldest windows go first, so a flood of new keys cannot exhaust memory.
 */
export class WindowCounter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: { maxKeys?: number; now?: () => number } = {}) {
    this.maxKeys = options.maxKeys ?? 50_000;
    this.now = options.now ?? Date.now;
  }

  private current(key: string, rule: LimitRule) {
    const now = this.now();
    const w = this.windows.get(key);
    if (w && now - w.start < rule.windowMs) return w;
    if (w) this.windows.delete(key);
    return null;
  }

  /** Whether one more use fits. Nothing is counted. */
  wouldAllow(key: string, rule: LimitRule): boolean {
    return (this.current(key, rule)?.count ?? 0) < rule.max;
  }

  /** Count one use. Returns false (and counts nothing) when the window is full; then `retryAfterSeconds` says when. */
  take(key: string, rule: LimitRule): { allowed: boolean; retryAfterSeconds: number } {
    const now = this.now();
    let w = this.current(key, rule);
    if (!w) {
      if (this.windows.size >= this.maxKeys) this.evict(now);
      w = { start: now, count: 0 };
      this.windows.set(key, w);
    }
    if (w.count >= rule.max) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((w.start + rule.windowMs - now) / 1000)) };
    }
    w.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private evict(now: number) {
    for (const [key, w] of this.windows) {
      if (now - w.start >= 86_400_000) this.windows.delete(key);
    }
    // Map iteration follows insertion order, so the oldest windows go first.
    for (const key of this.windows.keys()) {
      if (this.windows.size < this.maxKeys) break;
      this.windows.delete(key);
    }
  }
}

const HOUR = 3_600_000;

export interface LimitSettings {
  LIMIT_IMPORTS_PER_HOUR: number;
  LIMIT_EXPORTS_PER_HOUR: number;
  LIMIT_AI_REQUESTS_PER_HOUR: number;
  LIMIT_MAILBOX_CONSENT_PER_HOUR: number;
  LIMIT_INVITATIONS_PER_DAY: number;
  LIMIT_MANUAL_SENDS_PER_HOUR: number;
  LIMIT_PURCHASES_PER_HOUR: number;
  LIMIT_NEW_LEADS_PER_HOUR: number;
}

export function limitRules(config: LimitSettings): Record<OperationLimit, LimitRule> {
  return {
    imports: { max: config.LIMIT_IMPORTS_PER_HOUR, windowMs: HOUR },
    exports: { max: config.LIMIT_EXPORTS_PER_HOUR, windowMs: HOUR },
    ai: { max: config.LIMIT_AI_REQUESTS_PER_HOUR, windowMs: HOUR },
    mailbox_consent: { max: config.LIMIT_MAILBOX_CONSENT_PER_HOUR, windowMs: HOUR },
    invitations: { max: config.LIMIT_INVITATIONS_PER_DAY, windowMs: 24 * HOUR },
    manual_sends: { max: config.LIMIT_MANUAL_SENDS_PER_HOUR, windowMs: HOUR },
    purchases: { max: config.LIMIT_PURCHASES_PER_HOUR, windowMs: HOUR },
    leads: { max: config.LIMIT_NEW_LEADS_PER_HOUR, windowMs: HOUR },
    // The refresh itself also waits between successful reads.
    analytics: { max: 30, windowMs: HOUR },
  };
}

export const LIMIT_MESSAGES: Record<OperationLimit, string> = {
  imports: 'This workspace started many imports in the last hour.',
  exports: 'This workspace downloaded many exports in the last hour.',
  ai: 'This workspace made many AI requests in the last hour.',
  mailbox_consent: 'This workspace started many mailbox connections in the last hour.',
  invitations: 'This workspace sent many invitations today.',
  manual_sends: 'This workspace launched, resumed or sent by hand many times in the last hour.',
  purchases: 'This workspace started many purchases in the last hour.',
  leads: 'This workspace added many leads by hand in the last hour.',
  analytics: 'This workspace refreshed website visits many times in the last hour.',
};

export const leadQuotaReached = (max: number, adding: number | null = null) =>
  new AppError(
    'lead_quota',
    adding === null
      ? `This workspace already holds ${max.toLocaleString('en')} leads, the most this server allows. Remove leads you no longer need, or ask the server operator.`
      : `This import would bring the workspace above ${max.toLocaleString('en')} leads, the most this server allows (it adds ${adding.toLocaleString('en')}). Import a smaller file, remove leads you no longer need, or ask the server operator.`,
    422,
  );
