import { z } from 'zod';
import { PERFORMANCE_NOTES, PLAIN_TEXT_MODES } from '@coldoutbox/core';

/**
 * Website attribution and website analytics (final revamp). Attribution adds
 * one aggregate code per sending mailbox to links of the workspace's own
 * website. Analytics are aggregate visit counts from the workspace's own
 * Simple Analytics account: website visits, never email opens or clicks, and
 * never people.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const isoDate = z.iso.date();

export const attributionCodeView = z.object({
  mailboxId: z.uuid(),
  email: z.string().nullable(),
  domain: z.string(),
  code: z.string(),
  connected: z.boolean(),
  /** Exactly what a link to the website becomes for this mailbox. */
  example: z.string().nullable(),
  /** Mailbox-level website attribution: the mailbox's own link (kept when turned off) and whether it is on. */
  url: z.string().nullable(),
  enabled: z.boolean(),
  /** The link points somewhere other than the workspace website, so it is not used until saved again. */
  outdated: z.boolean(),
});

export const analyticsStatus = z.object({
  /** off: not set up on this server; simulated: synthetic numbers; live: the real API. */
  mode: z.enum(['off', 'simulated', 'live']),
  connected: z.boolean(),
  hostname: z.string().nullable(),
  events: z.array(z.string()),
  /** ok, or why the last reading failed: invalid_key, forbidden, plan_required, badge_required, not_found,
   * rate_limited, unavailable or invalid_response. */
  lastStatus: z.string().nullable(),
  lastSyncedAt: isoDateTime.nullable(),
  syncedFrom: isoDate.nullable(),
  syncedTo: isoDate.nullable(),
  connectedAt: isoDateTime.nullable(),
  connectedBy: z.string().nullable(),
  /** The earliest time a manual refresh is accepted again. */
  nextRefreshAt: isoDateTime.nullable(),
});
export type AnalyticsStatusView = z.infer<typeof analyticsStatus>;

export const websiteSettings = z.object({
  attribution: z
    .object({
      enabled: z.boolean(),
      siteHost: z.string(),
      plainText: z.enum(PLAIN_TEXT_MODES),
      updatedAt: isoDateTime,
    })
    .nullable(),
  codes: z.array(attributionCodeView),
  analytics: analyticsStatus,
  can: z.object({ manage: z.boolean(), refresh: z.boolean() }),
});
export type WebsiteSettingsView = z.infer<typeof websiteSettings>;

export const attributionRequest = z.object({
  enabled: z.boolean(),
  site: z.string().min(1).max(300),
  plainText: z.enum(PLAIN_TEXT_MODES),
});
export type AttributionRequest = z.infer<typeof attributionRequest>;

export const attributionCodeRequest = z.object({ code: z.string().min(1).max(32) });

/** A mailbox's own website link, for example https://portfolio.example/?ref=m1. Checked again on the server. */
export const mailboxWebsiteLinkRequest = z.object({ url: z.string().min(1).max(300) });
export type MailboxWebsiteLinkRequest = z.infer<typeof mailboxWebsiteLinkRequest>;

export const analyticsConnectRequest = z.object({
  hostname: z.string().min(3).max(300),
  /** Required to connect; leave out to keep the saved key when only the events change. */
  apiKey: z.string().min(1).max(300).optional(),
  events: z.array(z.string().min(1).max(100)).max(10),
});
export type AnalyticsConnectRequest = z.infer<typeof analyticsConnectRequest>;

const visitCounts = z.object({
  pageviews: z.number().int(),
  visitors: z.number().int(),
});

const performanceRow = z.object({
  key: z.string(),
  label: z.string(),
  /** Mailbox rows: its domain. Domain rows: null. */
  domain: z.string().nullable(),
  mailboxes: z.number().int(),
  connected: z.boolean(),
  code: z.string().nullable(),
  /** Campaign emails the provider accepted in the period. */
  sent: z.number().int(),
  confirmedSent: z.number().int(),
  refused: z.number().int(),
  /** Everything the mailbox handed over (campaign steps, manual replies, placement tests). */
  accepted: z.number().int(),
  uncertain: z.number().int(),
  manualReplies: z.number().int(),
  placementTests: z.number().int(),
  automaticReplies: z.number().int(),
  deliveryReports: z.number().int(),
  humanReplies: z.number().int(),
  bounces: z.number().int(),
  optOuts: z.number().int(),
  /**
   * Null when unknown, which is not zero: analytics not connected, no day of the period read, or no code of
   * the mailbox read. Covers only `analytics.coveredDays` of the period.
   */
  visits: visitCounts.nullable(),
  /** Mailboxes of this row whose visits are not in `visits` although days of the period were read. */
  visitsMissing: z.number().int(),
  previousVisits: visitCounts.nullable(),
  events: z.array(z.object({ event: z.string(), total: z.number().int() })).nullable(),
  previous: z.object({ sent: z.number().int(), humanReplies: z.number().int(), bounces: z.number().int() }),
  placement: z
    .object({ folder: z.string().nullable(), observedOn: isoDate.nullable(), createdAt: isoDateTime })
    .nullable(),
  notes: z.array(z.object({ code: z.enum(PERFORMANCE_NOTES), tone: z.enum(['info', 'warn']), text: z.string() })),
});
export type PerformanceRowView = z.infer<typeof performanceRow>;

export const performanceView = z.object({
  days: z.number().int(),
  from: isoDate,
  to: isoDate,
  /**
   * not_available (off on this server), not_connected, not_synced, error (the last reading failed; earlier
   * numbers may still be shown), partial (the last reading does not cover the whole period) or ok.
   */
  analytics: z.object({
    state: z.enum(['not_available', 'not_connected', 'not_synced', 'error', 'partial', 'ok']),
    lastStatus: z.string().nullable(),
    lastSyncedAt: isoDateTime.nullable(),
    attributionOn: z.boolean(),
    siteHost: z.string().nullable(),
    /** The part of the period the last reading covers (UTC, inclusive). Numbers are for these days only. */
    coveredDays: z.number().int(),
    coveredFrom: isoDate.nullable(),
    coveredTo: isoDate.nullable(),
    /** Event totals exist for a period of this length, ending at `coveredTo`. */
    eventsRead: z.boolean(),
    /** Visits to the whole website in the covered days (any source), for context. */
    siteVisits: visitCounts.nullable(),
    /** The event names read from the website, as configured. */
    events: z.array(z.string()),
    /** Null counts are unknown: a day that was not read, or (attributed) no mailbox code was read. */
    trend: z.array(
      z.object({ day: isoDate, attributed: z.number().int().nullable(), site: z.number().int().nullable() }),
    ),
  }),
  mailboxes: z.array(performanceRow),
  domains: z.array(performanceRow),
});
export type PerformanceView = z.infer<typeof performanceView>;
