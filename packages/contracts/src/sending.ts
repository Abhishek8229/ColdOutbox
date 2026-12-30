import { z } from 'zod';
import {
  AUTH_RESULTS,
  INTENT_STATUSES,
  PLACEMENT_FOLDERS,
  SEND_KINDS,
  SEQUENCE_STEPS,
  TEST_PROVIDERS,
} from '@coldoutbox/core';

/**
 * S06 contracts: the emergency stop, workspace limit, campaign launch and
 * run state, upcoming and finished messages, uncertain sends, manual replies,
 * interested handoffs, notifications and manual placement tests. No message
 * content of the inbox appears here except a person's own reply status.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const isoDate = z.iso.date();
const operationKey = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const intentStatus = z.enum(INTENT_STATUSES);
const outboundMode = z.enum(['off', 'simulated', 'live']);

const counts = z.object({
  waiting: z.number().int(),
  scheduled: z.number().int(),
  held: z.number().int(),
  submitting: z.number().int(),
  accepted: z.number().int(),
  sent: z.number().int(),
  unknown: z.number().int(),
  failed: z.number().int(),
  cancelled: z.number().int(),
});

export const sendingOverview = z.object({
  outbound: outboundMode,
  outboundExplanation: z.string(),
  stop: z.object({
    stopped: z.boolean(),
    stoppedAt: isoDateTime.nullable(),
    stoppedBy: z.string().nullable(),
    note: z.string().nullable(),
    resumedAt: isoDateTime.nullable(),
    resumedBy: z.string().nullable(),
    inFlight: z.number().int(),
  }),
  dailyLimit: z.number().int(),
  ceiling: z.number().int(),
  reserved24h: z.number().int(),
  /** Confirmed sends (provider accepted) since midnight in the reporting time zone. */
  sentToday: z.number().int(),
  reportingDate: isoDate,
  reportingTimeZone: z.string(),
  /** False until someone chose a zone: reports use UTC meanwhile. */
  reportingTimeZoneChosen: z.boolean(),
  counts,
  notifications: z.object({ open: z.number().int(), urgent: z.number().int() }),
  can: z.object({ stop: z.boolean(), resume: z.boolean(), setLimit: z.boolean() }),
});
export type SendingOverview = z.infer<typeof sendingOverview>;

export const stopRequest = z.object({ note: z.string().max(300).optional() });
export const stopResult = z.object({ stopped: z.boolean(), inFlight: z.number().int(), parked: z.number().int() });
export const resumePreview = z.object({
  stopped: z.boolean(),
  scheduled: z.number().int(),
  held: z.number().int(),
  unknown: z.number().int(),
  submitting: z.number().int(),
  runningCampaigns: z.number().int(),
  explanation: z.string(),
});
export const resumeRequest = z.object({ confirm: z.literal(true) });
export const resumeResult = z.object({ resumed: z.boolean(), rearmed: z.number().int() });
export const limitRequest = z.object({ dailyLimit: z.number().int().min(0).max(2000) });

const reasonRow = z.object({ status: intentStatus, reason: z.string(), label: z.string(), count: z.number().int() });

export const campaignRun = z.object({
  campaignId: z.uuid(),
  revision: z.number().int(),
  runState: z.enum(['not_launched', 'running', 'paused', 'cancelled', 'completed']),
  launchedAt: isoDateTime.nullable(),
  pausedAt: isoDateTime.nullable(),
  pauseReason: z.enum(['manual', 'safety']).nullable(),
  safety: z
    .object({ rule: z.string(), failures: z.number().int(), sample: z.number().int(), at: z.string().nullable() })
    .nullable(),
  gradual: z.object({
    enabled: z.boolean(),
    todayLimit: z.number().int(),
    frozen: z.boolean(),
  }),
  outbound: outboundMode,
  workspaceStopped: z.boolean(),
  readiness: z.object({
    ready: z.number().int(),
    /**
     * Exactly what a launch would queue: new people's steps plus the launched messages it updates to the newly
     * approved version (held ones it puts back, and `replaceMessages` still on their way).
     */
    messages: z.number().int(),
    refreshMessages: z.number().int(),
    /** Of `refreshMessages`: not held, only their superseded content is replaced. */
    replaceMessages: z.number().int(),
    refreshPeople: z.number().int(),
    /** Identifies that exact set; sent back as `confirmPlan`. */
    planDigest: z.string(),
    alreadyLaunched: z.number().int(),
    claimedElsewhere: z.number().int(),
    blockers: z.array(z.string()),
    notes: z.array(z.string()),
  }),
  counts,
  reasons: z.array(reasonRow),
  nextDueAt: isoDateTime.nullable(),
  /** `nextDueAt` is the earliest a follow-up may go, not a time on record. */
  nextDueEstimated: z.boolean(),
  footer: z.string(),
  can: z.object({
    launch: z.boolean(),
    pause: z.boolean(),
    resume: z.boolean(),
    cancel: z.boolean(),
    resolve: z.boolean(),
  }),
});
export type CampaignRun = z.infer<typeof campaignRun>;
/** The same view as polled with `readiness=none`: the recipients are not checked, so launching is not offered. */
export const campaignStatus = campaignRun.extend({ readiness: campaignRun.shape.readiness.nullable() });
export type CampaignStatus = z.infer<typeof campaignStatus>;

export const launchRequest = z.object({
  expectedRevision: z.number().int().min(1),
  /** The number of people the person saw and confirmed. A different number refuses the launch. */
  confirmPeople: z.number().int().min(0),
  /** The `planDigest` that was confirmed. Required when launched messages would be updated or put back. */
  confirmPlan: z.string().max(64).optional(),
});
export const launchResult = z.object({ added: z.number().int(), refreshed: z.number().int(), run: campaignRun });
export const runActionRequest = z.object({ note: z.string().max(300).optional() });

export const intentRow = z.object({
  id: z.uuid(),
  kind: z.enum(SEND_KINDS),
  step: z.enum(SEQUENCE_STEPS).nullable(),
  status: intentStatus,
  statusLabel: z.string(),
  reason: z.string().nullable(),
  reasonText: z.string().nullable(),
  recipient: z.string(),
  leadId: z.uuid().nullable(),
  leadName: z.string().nullable(),
  sender: z.string(),
  subject: z.string(),
  dueAt: isoDateTime.nullable(),
  /** `dueAt` is the earliest a follow-up may go, not a time on record. */
  dueEstimated: z.boolean(),
  submittedAt: isoDateTime.nullable(),
  acceptedAt: isoDateTime.nullable(),
  sentAt: isoDateTime.nullable(),
  attempts: z.number().int(),
  simulated: z.boolean(),
});
export type IntentRowView = z.infer<typeof intentRow>;
export const intentPage = z.object({
  rows: z.array(intentRow),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
});

export const resolveRequest = z.object({ outcome: z.enum(['sent', 'not_sent']), note: z.string().min(3).max(300) });

// Inbox: manual replies and interested handoff

export const replyRequest = z.object({
  operationKey,
  body: z.string().min(1).max(10_000),
  /** The person confirmed the exact sender, recipient, subject and text shown to them. */
  confirm: z.literal(true),
});

export const conversationOutbound = z.object({
  canReply: z.boolean(),
  blockers: z.array(z.string()),
  sender: z.string().nullable(),
  recipient: z.string().nullable(),
  subject: z.string(),
  replies: z.array(
    z.object({
      id: z.uuid(),
      status: intentStatus,
      statusLabel: z.string(),
      reasonText: z.string().nullable(),
      preview: z.string(),
      createdAt: isoDateTime,
      sentAt: isoDateTime.nullable(),
    }),
  ),
  handoff: z
    .object({
      markedAt: isoDateTime,
      markedBy: z.string().nullable(),
      messageCount: z.number().int(),
    })
    .nullable(),
  canHandoff: z.boolean(),
  providerLink: z.string().nullable(),
  provider: z.enum(['google', 'microsoft']),
  simulated: z.boolean(),
  messageCount: z.number().int(),
});
export type ConversationOutbound = z.infer<typeof conversationOutbound>;

export const interestedRequest = z.object({ confirm: z.literal(true) });

// Notifications

export const notificationList = z.object({
  notifications: z.array(
    z.object({
      id: z.uuid(),
      kind: z.string(),
      severity: z.enum(['info', 'warning', 'urgent']),
      title: z.string(),
      body: z.string(),
      link: z.string().nullable(),
      createdAt: isoDateTime,
      dismissedAt: isoDateTime.nullable(),
    }),
  ),
  open: z.number().int(),
  urgent: z.number().int(),
});
export type NotificationListView = z.infer<typeof notificationList>;

// Placement tests

export const placementOverview = z.object({
  addresses: z.array(
    z.object({ id: z.uuid(), address: z.string(), addedAt: isoDateTime, addedBy: z.string().nullable() }),
  ),
  tests: z.array(
    z.object({
      id: z.uuid(),
      sender: z.string(),
      senderDomain: z.string(),
      address: z.string(),
      status: intentStatus,
      statusLabel: z.string(),
      reasonText: z.string().nullable(),
      acceptedAt: isoDateTime.nullable(),
      observed: z
        .object({
          folder: z.enum(PLACEMENT_FOLDERS),
          folderLabel: z.string(),
          testProvider: z.string(),
          observedOn: isoDate,
          spf: z.enum(AUTH_RESULTS),
          dkim: z.enum(AUTH_RESULTS),
          dmarc: z.enum(AUTH_RESULTS),
          note: z.string().nullable(),
          observedBy: z.string().nullable(),
        })
        .nullable(),
      createdAt: isoDateTime,
      createdBy: z.string().nullable(),
    }),
  ),
  mailboxes: z.array(
    z.object({
      id: z.uuid(),
      email: z.string(),
      canSend: z.boolean(),
      connected: z.boolean(),
      simulated: z.boolean(),
    }),
  ),
  outbound: outboundMode,
  can: z.object({ manageAddresses: z.boolean(), send: z.boolean() }),
});
export type PlacementOverview = z.infer<typeof placementOverview>;

export const testAddressRequest = z.object({ address: z.string().min(3).max(254) });
export const placementRequest = z.object({
  operationKey,
  mailboxId: z.uuid(),
  address: z.string().min(3).max(254),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(5_000),
  confirm: z.literal(true),
});
export const observationRequest = z.object({
  folder: z.enum(PLACEMENT_FOLDERS),
  testProvider: z.enum(TEST_PROVIDERS),
  observedOn: isoDate,
  spf: z.enum(AUTH_RESULTS),
  dkim: z.enum(AUTH_RESULTS),
  dmarc: z.enum(AUTH_RESULTS),
  note: z.string().max(300).optional(),
});
export const queuedIntent = z.object({ intentId: z.uuid(), status: intentStatus, repeated: z.boolean() });

// ---------------------------------------------------------------------------
// Optional outreach resumption after a restore from the Recycle Bin
// ---------------------------------------------------------------------------

/** One step deleting the lead cancelled, as it could be resumed now, or why not. */
export const resumableStep = z.object({
  intentId: z.uuid(),
  step: z.enum(SEQUENCE_STEPS),
  label: z.string(),
  /** Resumable now when selected (follow-ups may also need their previous step selected: see `needs`). */
  resumable: z.boolean(),
  /** Why it cannot be resumed, in plain words. Empty when resumable. */
  reasons: z.array(z.string()),
  /** The previous step that must be selected too, when it was cancelled as well. */
  needs: z.uuid().nullable(),
  /** The earliest time it could go out, by the campaign's schedule and pacing; null when it waits for the previous step. */
  earliestAt: isoDateTime.nullable(),
  /** In words, for a step that waits for the previous one. */
  earliestText: z.string(),
});
export type ResumableStep = z.infer<typeof resumableStep>;

export const resumableCampaign = z.object({
  campaignId: z.uuid(),
  name: z.string(),
  /** Running, paused, stopped, completed or not launched: only a running campaign resumes anything. */
  runState: z.enum(['not_launched', 'running', 'paused', 'cancelled', 'completed']),
  statusText: z.string(),
  mailbox: z.object({ id: z.uuid(), email: z.string() }),
  sent: z.number().int(),
  lastContactedAt: isoDateTime.nullable(),
  steps: z.array(resumableStep),
  /** Reasons the whole campaign cannot resume for this person. */
  reasons: z.array(z.string()),
});
export type ResumableCampaign = z.infer<typeof resumableCampaign>;

export const outreachResumeView = z.object({
  leadId: z.uuid(),
  /** Still in the Recycle Bin: restore first. */
  deleted: z.boolean(),
  campaigns: z.array(resumableCampaign),
  /** Manual emails from Compose to this person held when the lead was deleted: confirmed again in Compose only. */
  heldComposeEmails: z.number().int(),
});
export type OutreachResumeView = z.infer<typeof outreachResumeView>;

export const outreachResumeRequest = z.object({
  /** Exactly the cancelled steps to resume, chosen one by one. */
  intentIds: z.array(z.uuid()).min(1).max(60),
});
export type OutreachResumeRequest = z.infer<typeof outreachResumeRequest>;

export const outreachResumeResult = z.object({
  /** Steps resumed now: their new linked intents. */
  resumed: z.array(
    z.object({
      intentId: z.uuid(),
      replacementId: z.uuid(),
      step: z.enum(SEQUENCE_STEPS),
      status: z.enum(INTENT_STATUSES),
      dueAt: isoDateTime.nullable(),
    }),
  ),
  /** Steps a previous (or concurrent) request already resumed: nothing new was written for them. */
  already: z.array(z.uuid()),
});
export type OutreachResumeResult = z.infer<typeof outreachResumeResult>;

// ---------------------------------------------------------------------------
// Releasing follow-ups held after a restore from a backup
// ---------------------------------------------------------------------------

export const restoreHeldStep = z.object({
  intentId: z.uuid(),
  leadId: z.uuid(),
  recipientEmail: z.string(),
  senderEmail: z.string(),
  step: z.enum(SEQUENCE_STEPS),
  label: z.string(),
  releasable: z.boolean(),
  /** Why it stays held; empty when it can be released. */
  reasons: z.array(z.string()),
  /** The earlier held step it can only be released with. */
  needs: z.uuid().nullable(),
});
export type RestoreHeldStep = z.infer<typeof restoreHeldStep>;

export const restoreReviewView = z.object({
  steps: z.array(restoreHeldStep),
  /** People of this campaign with a step still held by a restore; the steps above are one page of them. */
  people: z.number().int(),
  page: z.number().int(),
  pageCount: z.number().int(),
});
export type RestoreReviewView = z.infer<typeof restoreReviewView>;

export const restoreReleaseRequest = z.object({
  /** Exactly the reviewed steps to release. */
  intentIds: z.array(z.uuid()).min(1).max(100),
  /** The person checked the Sent folder and confirms these were not sent. */
  confirm: z.literal(true),
});
export type RestoreReleaseRequest = z.infer<typeof restoreReleaseRequest>;

export const restoreReleaseResult = z.object({
  released: z.array(z.object({ intentId: z.uuid(), status: z.enum(INTENT_STATUSES), dueAt: isoDateTime.nullable() })),
  /** Steps no longer held by a restore (a previous or concurrent request released them, or they ended). */
  already: z.array(z.uuid()),
});
export type RestoreReleaseResult = z.infer<typeof restoreReleaseResult>;
