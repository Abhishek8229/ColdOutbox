import { z } from 'zod';
import {
  BLOCKLIST_STATES,
  CHECK_STATUSES,
  SPF_CONFIDENCE,
  FAILURE_CATEGORIES,
  FAILURE_REASONS,
  HEALTH_CHECKS,
  HOLD_REASONS,
  HOLD_SCOPES,
  HOLD_SOURCES,
  READINESS_ITEM_STATUSES,
  READINESS_OVERALL,
} from '@coldoutbox/core';

/**
 * S04 contracts: domain health, blocklist results, mailbox readiness, holds,
 * recipient history, the do-not-contact list and company profiles. Responses
 * never carry message text, API keys or another workspace's data.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const isoDate = z.iso.date();

export const protectedLeadRef = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  archived: z.boolean(),
});

export const holdView = z.object({
  id: z.uuid(),
  scope: z.enum(HOLD_SCOPES),
  reason: z.enum(HOLD_REASONS),
  source: z.enum(HOLD_SOURCES),
  /** What is held, in words: a mailbox address, a domain, a company or "this lead". Never an address hash. */
  target: z.string(),
  detail: z.string().nullable(),
  note: z.string().nullable(),
  untilOn: isoDate.nullable(),
  /** False for an out-of-office hold whose return date has passed, and for a released hold. */
  applies: z.boolean(),
  createdAt: isoDateTime,
  createdBy: z.string().nullable(),
  releasedAt: isoDateTime.nullable(),
  releasedBy: z.string().nullable(),
  releaseNote: z.string().nullable(),
  lead: protectedLeadRef.nullable(),
  canRelease: z.boolean(),
});
export type HoldView = z.infer<typeof holdView>;

export const recipientEventView = z.object({
  id: z.uuid(),
  kind: z.enum(['delivery_failure', 'out_of_office', 'auto_reply', 'stop_request']),
  category: z.enum(FAILURE_CATEGORIES).nullable(),
  reason: z.enum(FAILURE_REASONS).nullable(),
  statusCode: z.string().nullable(),
  returnOn: isoDate.nullable(),
  occurredAt: isoDateTime,
  mailboxEmail: z.string(),
  recipientDomain: z.string().nullable(),
  lead: z.object({ id: z.uuid(), email: z.string(), name: z.string().nullable() }).nullable(),
});
export type RecipientEventView = z.infer<typeof recipientEventView>;

export const releaseHoldRequest = z.object({ note: z.string().min(1).max(300) });
export const companyHoldRequest = z.object({ note: z.string().min(1).max(300) });
export const confirmOptOutRequest = z.object({ note: z.string().max(300).optional() });

// ---------------------------------------------------------------------------
// Deliverability: domain health, blocklists, readiness
// ---------------------------------------------------------------------------

export const spfDetailView = z.object({
  confidence: z.enum(SPF_CONFIDENCE),
  lookups: z.number().int(),
  lookupLimit: z.number().int(),
  complete: z.boolean(),
  circular: z.boolean(),
  voidLookups: z.number().int(),
  /** Absent on results saved before address records were read per IP version. */
  voidByFamily: z.object({ ipv4: z.number().int(), ipv6: z.number().int() }).optional(),
  voidLimit: z.number().int(),
  providers: z.array(
    z.object({
      provider: z.enum(['google', 'microsoft']),
      authorized: z.boolean(),
      /** The include is there, but an earlier term rejects some addresses, or may reject the mail. */
      coverage: z.enum(['partial', 'unknown']).optional(),
      min: z.number().int(),
      max: z.number().int(),
    }),
  ),
  includes: z.array(
    z.object({
      domain: z.string(),
      via: z.enum(['include', 'redirect']),
      depth: z.number().int(),
      lookups: z.number().int(),
    }),
  ),
  problems: z.array(z.string()),
});
export type SpfDetailView = z.infer<typeof spfDetailView>;

export const checkResultView = z.object({
  check: z.enum(HEALTH_CHECKS),
  status: z.enum(CHECK_STATUSES),
  summary: z.string(),
  recommendation: z.string().nullable(),
  records: z.array(z.string()),
  /** SPF only: what following includes and redirects found. Absent on other checks and on older results. */
  spf: spfDetailView.optional(),
});
export type CheckResultView = z.infer<typeof checkResultView>;

export const readinessView = z.object({
  overall: z.enum(READINESS_OVERALL),
  items: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      status: z.enum(READINESS_ITEM_STATUSES),
      text: z.string(),
      action: z.string().nullable(),
    }),
  ),
});

export const senderDomainView = z.object({
  domain: z.string(),
  providers: z.array(z.enum(['google', 'microsoft'])),
  mailboxes: z.number().int(),
  customSelectors: z.array(z.string()),
  selectorsChecked: z.array(z.string()),
  health: z
    .object({
      checkedAt: isoDateTime,
      method: z.enum(['dns', 'fixture', 'none']),
      worst: z.enum(CHECK_STATUSES),
      checks: z.array(checkResultView),
    })
    .nullable(),
  healthRequestedAt: isoDateTime.nullable(),
  /** True when a check was asked for and has not finished yet. */
  checking: z.boolean(),
  blocklist: z.object({
    state: z.enum(BLOCKLIST_STATES),
    listed: z.array(z.string()),
    checkedAt: isoDateTime.nullable(),
    fetchedAt: isoDateTime.nullable(),
    simulated: z.boolean(),
  }),
  holds: z.array(holdView),
});
export type SenderDomainView = z.infer<typeof senderDomainView>;

export const mailboxReadinessView = z.object({
  id: z.uuid(),
  email: z.string(),
  domain: z.string(),
  provider: z.enum(['google', 'microsoft']),
  status: z.enum(['connected', 'reconnect_required', 'disconnected']),
  simulated: z.boolean(),
  readiness: readinessView,
  holds: z.array(holdView),
});
export type MailboxReadinessView = z.infer<typeof mailboxReadinessView>;

export const deliverabilityOverview = z.object({
  dnsChecks: z.enum(['dns', 'fixture', 'off']),
  blocklist: z.object({
    mode: z.enum(['off', 'simulated', 'live']),
    configured: z.boolean(),
    configuredAt: isoDateTime.nullable(),
    configuredBy: z.string().nullable(),
    lastStatus: z.string().nullable(),
    lastCheckedAt: isoDateTime.nullable(),
  }),
  domains: z.array(senderDomainView),
  mailboxes: z.array(mailboxReadinessView),
  failures: z.array(recipientEventView),
});
export type DeliverabilityOverview = z.infer<typeof deliverabilityOverview>;

export const dkimSelectorsRequest = z.object({ selectors: z.array(z.string().max(120)).max(10) });
export const integrationKeyRequest = z.object({ apiKey: z.string().min(16).max(200) });
export const queuedResponse = z.object({ queued: z.boolean() });

// ---------------------------------------------------------------------------
// The do-not-contact list and holds
// ---------------------------------------------------------------------------

export const SUPPRESSION_REASON_VALUES = [
  'manual',
  'imported_refusal',
  'recipient_request',
  'delivery_failure',
] as const;
export type SuppressionReasonValue = (typeof SUPPRESSION_REASON_VALUES)[number];

export const suppressionView = z.object({
  id: z.uuid(),
  reason: z.enum(SUPPRESSION_REASON_VALUES),
  note: z.string().nullable(),
  createdAt: isoDateTime,
  createdBy: z.string().nullable(),
  importFileName: z.string().nullable(),
  withdrawnAt: isoDateTime.nullable(),
  withdrawnBy: z.string().nullable(),
  withdrawnNote: z.string().nullable(),
  lead: protectedLeadRef.nullable(),
});

export const suppressionPage = z.object({
  rows: z.array(suppressionView),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
});

export const protectionOverview = z.object({
  doNotContact: z.record(z.string(), z.number().int()),
  holds: z.array(holdView),
  events: z.array(recipientEventView),
});
export type ProtectionOverview = z.infer<typeof protectionOverview>;

export const addDoNotContactRequest = z.object({
  email: z.string().min(3).max(320),
  reason: z.enum(['manual', 'recipient_request']),
  note: z.string().max(300).optional(),
});

export const addressCheckRequest = z.object({ email: z.string().min(1).max(320) });
export const addressCheckResponse = z.object({
  valid: z.boolean(),
  blocked: z.boolean(),
  reason: z.enum(SUPPRESSION_REASON_VALUES).nullable(),
  since: isoDateTime.nullable(),
  lead: protectedLeadRef.nullable(),
  activeHolds: z.number().int(),
  added: z.boolean().optional(),
});
export type AddressCheckResponse = z.infer<typeof addressCheckResponse>;

// ---------------------------------------------------------------------------
// Company profiles
// ---------------------------------------------------------------------------

export const companySummary = z.object({
  key: z.string(),
  name: z.string().nullable(),
  domain: z.string().nullable(),
  contacts: z.number().int(),
  archived: z.number().int(),
  contactedBefore: z.number().int(),
  doNotContact: z.number().int(),
  heldContacts: z.number().int(),
  companyHolds: z.number().int(),
  lastContactOn: isoDate.nullable(),
  conversations: z.number().int(),
});

export const companyPage = z.object({
  rows: z.array(companySummary),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
  noMailAccess: z.boolean(),
});
export type CompanyPage = z.infer<typeof companyPage>;

export const companyDetail = z.object({
  key: z.string(),
  name: z.string().nullable(),
  domain: z.string().nullable(),
  contacts: z.array(
    z.object({
      id: z.uuid(),
      email: z.string(),
      name: z.string().nullable(),
      title: z.string().nullable(),
      stage: z.string().nullable(),
      priorState: z.string(),
      priorLastContactOn: isoDate.nullable(),
      suppressed: z.boolean(),
      held: z.boolean(),
      archived: z.boolean(),
      conversations: z.number().int(),
      lastMessageAt: isoDateTime.nullable(),
    }),
  ),
  conversations: z.array(
    z.object({
      id: z.uuid(),
      subject: z.string(),
      mailboxEmail: z.string(),
      lastMessageAt: isoDateTime.nullable(),
      messageCount: z.number().int(),
      leadNames: z.array(z.string()),
    }),
  ),
  noMailAccess: z.boolean(),
  holds: z.array(holdView),
  events: z.array(recipientEventView),
  canHold: z.boolean(),
});
export type CompanyDetail = z.infer<typeof companyDetail>;
