import { z } from 'zod';
import { COMPOSE_LIMITS, CONTACT_BASIS_STATES, INTENT_STATUSES, PERMISSION_BASES } from '@coldoutbox/core';
import { allowanceSchema } from './sending-activity.ts';

/**
 * Compose: one manually written email to one person, without a campaign. Drafts are saved here; a
 * confirmed email becomes a send intent that only the worker submits, after every check again.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const intentStatus = z.enum(INTENT_STATUSES);

export const composeContent = z.object({
  mailboxId: z.uuid().nullable(),
  recipient: z.string().max(COMPOSE_LIMITS.recipient),
  subject: z.string().max(COMPOSE_LIMITS.subject),
  body: z.string().max(COMPOSE_LIMITS.body),
  signature: z.string().max(COMPOSE_LIMITS.signature),
});
export type ComposeContentInput = z.infer<typeof composeContent>;

export const composeScheduleInput = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time: z.string().regex(/^\d{2}:\d{2}$/),
  timeZone: z.string().min(1).max(64),
});
export type ComposeScheduleInput = z.infer<typeof composeScheduleInput>;

export const composeMailbox = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string().nullable(),
  domain: z.string(),
  provider: z.enum(['google', 'microsoft']),
  status: z.string(),
  simulated: z.boolean(),
  /** Can be chosen to send now: connected, allowed to send, not on hold, matching the server's mode. */
  available: z.boolean(),
  /** Why not, in plain words. */
  problem: z.string().nullable(),
  allowance: allowanceSchema,
  domainAllowance: allowanceSchema,
});
export type ComposeMailbox = z.infer<typeof composeMailbox>;

export const composeOverview = z.object({
  mode: z.enum(['off', 'simulated', 'live']),
  /** Why nothing can be sent now (sending off, the emergency stop), or null. */
  blocker: z.string().nullable(),
  canSend: z.boolean(),
  /** The workspace's saved time zone (or UTC) and whether one was chosen. */
  timeZone: z.string(),
  timeZoneChosen: z.boolean(),
  /** The signature the person used last, offered for a new email. */
  signature: z.string(),
  workspace: allowanceSchema,
  mailboxes: z.array(composeMailbox),
  counts: z.object({ drafts: z.number().int(), open: z.number().int() }),
});
export type ComposeOverview = z.infer<typeof composeOverview>;

export const composeDraft = z.object({
  id: z.uuid(),
  mailboxId: z.uuid().nullable(),
  mailboxEmail: z.string().nullable(),
  recipient: z.string(),
  subject: z.string(),
  body: z.string(),
  signature: z.string(),
  revision: z.number().int(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  /** Set once confirmed: the email is scheduled or was handed to the worker. */
  confirmed: z.boolean(),
  status: intentStatus.nullable(),
  scheduledFor: isoDateTime.nullable(),
  timeZone: z.string().nullable(),
  /** A confirmed email may still be edited, rescheduled or cancelled: nothing was handed to the provider. */
  editable: z.boolean(),
});
export type ComposeDraft = z.infer<typeof composeDraft>;

export const composeDraftList = z.object({ drafts: z.array(composeDraft) });

export const composeDraftCreate = z.object({ content: composeContent });
export const composeDraftUpdate = z.object({
  expectedRevision: z.number().int().min(1),
  content: composeContent,
});

const contact = z.object({
  kind: z.enum(['campaign', 'reply', 'manual']),
  /** Initial email, Follow-up 1, Manual reply, Manual email. */
  label: z.string(),
  status: intentStatus,
  statusText: z.string(),
  at: isoDateTime.nullable(),
  /** `at` is the earliest a follow-up may go, not a time on record. */
  atEstimated: z.boolean(),
  sender: z.string(),
  campaignId: z.uuid().nullable(),
  campaignName: z.string().nullable(),
  /** Only when the person may read that mailbox's conversations. */
  conversationId: z.uuid().nullable(),
  /** A manual email's Compose entry (its Scheduled row). */
  composeId: z.uuid().nullable(),
});
export type RecipientContactView = z.infer<typeof contact>;

export const recipientCheckRequest = z.object({ recipient: z.string().max(COMPOSE_LIMITS.recipient) });

export const recipientCampaign = z.object({
  id: z.uuid(),
  name: z.string(),
  /** draft: never launched; active: sending; paused; finished: completed, cancelled or archived. */
  state: z.enum(['draft', 'active', 'paused', 'finished']),
  stateText: z.string(),
  /** Emails ColdOutbox handed over to this person from it. */
  sent: z.number().int(),
});

export const recipientCheck = z.object({
  valid: z.boolean(),
  problem: z.string().nullable(),
  /** The address as it will be used. */
  email: z.string().nullable(),
  /** A rule that forbids writing to this address; a warning confirmation never overrides it. */
  restriction: z.object({ code: z.string(), text: z.string() }).nullable(),
  lastContact: contact.nullable(),
  contactCount: z.number().int(),
  replied: z.object({ at: isoDateTime, conversationId: z.uuid().nullable() }).nullable(),
  /** Contact, a reply or planned email in a mailbox the person cannot read, without any detail of it. */
  otherContact: z.boolean(),
  planned: z.array(contact),
  recent: z.array(contact),
  lead: z
    .object({
      id: z.uuid(),
      name: z.string().nullable(),
      title: z.string().nullable(),
      company: z.string().nullable(),
      archived: z.boolean(),
      priorState: z.string(),
      priorStateText: z.string().nullable(),
      priorLastContactOn: z.string().nullable(),
    })
    .nullable(),
  campaigns: z.array(recipientCampaign),
  /** What the person may open from here (links are shown only for these). */
  can: z.object({ leads: z.boolean(), campaigns: z.boolean(), inbox: z.boolean() }),
});
export type RecipientCheck = z.infer<typeof recipientCheck>;
export const composePreviewRequest = z.object({
  /** The email being edited when it is already scheduled (its own history is not a warning). */
  composeId: z.uuid().nullable(),
  content: composeContent,
  schedule: composeScheduleInput.nullable(),
});

export const composeWarning = z.object({
  code: z.string(),
  text: z.string(),
  /** info: worth knowing (blue); warn: earlier or planned outreach (amber). Neither blocks sending. */
  tone: z.enum(['info', 'warn']),
});

export const composePreview = z.object({
  ok: z.boolean(),
  /** Everything that keeps it from being confirmed now, in plain words. */
  blockers: z.array(z.object({ field: z.string().nullable(), text: z.string() })),
  /** Worth knowing; confirming acknowledges them and never overrides a safety rule. */
  warnings: z.array(composeWarning),
  from: z.object({ address: z.string(), name: z.string().nullable(), simulated: z.boolean() }).nullable(),
  to: z.string().nullable(),
  subject: z.string(),
  /** The complete plain text submitted: message, signature and the opt-out line. */
  text: z.string(),
  /** The opt-out line added under every manual email. */
  footer: z.string(),
  /** Links to the workspace's website as they will be submitted (with the mailbox's code), if any. */
  links: z.array(z.string()),
  html: z.boolean(),
  scheduledFor: isoDateTime.nullable(),
  timeZone: z.string().nullable(),
  /** The time was moved forward because the clock skipped it (daylight saving). */
  adjusted: z.boolean(),
  capacity: z
    .object({
      mailbox: allowanceSchema,
      domain: allowanceSchema,
      workspace: allowanceSchema,
      effective: z.number().int(),
      /** When the next message fits, when nothing fits now and it is calculable. */
      nextFreeAt: isoDateTime.nullable(),
    })
    .nullable(),
  /** Confirms exactly this preview: sender, recipient, subject, text and website links. */
  fingerprint: z.string().nullable(),
  /** Null without a usable recipient. When required, confirming needs a basis for writing to them. */
  contactBasis: z.object({ state: z.enum(CONTACT_BASIS_STATES), required: z.boolean() }).nullable(),
});
export type ComposePreview = z.infer<typeof composePreview>;

/** Why the sender may write to this person, recorded as permission evidence when they confirm. */
const composeBasis = z.object({
  basis: z.enum(PERMISSION_BASES),
  reference: z.string().min(3).max(300),
  /** Required when permission was withdrawn earlier: a deliberate new decision. */
  reinstateWithdrawn: z.boolean().optional(),
});

export const composeSendRequest = z.object({
  composeId: z.uuid(),
  expectedRevision: z.number().int().min(1),
  content: composeContent,
  schedule: composeScheduleInput.nullable(),
  fingerprint: z.string().min(16).max(128),
  /** The person saw the preview and its warnings and confirms. */
  confirm: z.literal(true),
  permission: composeBasis.optional(),
});
export type ComposeSendRequest = z.infer<typeof composeSendRequest>;

export const composeEditRequest = z.object({
  expectedRevision: z.number().int().min(1),
  content: composeContent,
  /** Null: send as soon as the worker allows (an email that was on hold). */
  schedule: composeScheduleInput.nullable(),
  fingerprint: z.string().min(16).max(128),
  confirm: z.literal(true),
  permission: composeBasis.optional(),
});

export const composeRescheduleRequest = z.object({
  expectedRevision: z.number().int().min(1),
  schedule: composeScheduleInput,
  confirm: z.literal(true),
});

export const composeCancelRequest = z.object({
  expectedRevision: z.number().int().min(1),
  confirm: z.literal(true),
});

export const manualEmail = z.object({
  id: z.uuid(),
  intentId: z.uuid(),
  revision: z.number().int(),
  recipient: z.string(),
  subject: z.string(),
  sender: z.string(),
  author: z.string().nullable(),
  status: intentStatus,
  statusText: z.string(),
  reasonText: z.string().nullable(),
  scheduledFor: isoDateTime.nullable(),
  timeZone: z.string().nullable(),
  /** When the worker will look at it next (later than asked when a limit or spacing deferred it). */
  dueAt: isoDateTime.nullable(),
  confirmedAt: isoDateTime.nullable(),
  acceptedAt: isoDateTime.nullable(),
  sentAt: isoDateTime.nullable(),
  conversationId: z.uuid().nullable(),
  editable: z.boolean(),
});
export type ManualEmail = z.infer<typeof manualEmail>;

export const manualEmailList = z.object({ emails: z.array(manualEmail) });

export const composeResult = z.object({
  composeId: z.uuid(),
  intentId: z.uuid(),
  status: intentStatus,
  statusText: z.string(),
  scheduledFor: isoDateTime.nullable(),
  /** The same confirmation arrived again (a double click, a retry): nothing new was created. */
  repeated: z.boolean(),
  email: manualEmail,
});
export type ComposeResult = z.infer<typeof composeResult>;

/** Manually saved leads: people a Compose email was accepted for, one row per address. */
export const manualRecipientList = z.object({
  total: z.number().int(),
  recipients: z.array(
    z.object({
      email: z.string(),
      name: z.string().nullable(),
      /** The regular lead with the same address, if there is one (linked, never copied). */
      leadId: z.uuid().nullable(),
      emails: z.number().int(),
      lastContactedAt: isoDateTime,
      lastMailbox: z.string(),
      repliedAt: isoDateTime.nullable(),
      /** Only when the person may read that mailbox's conversations. */
      conversationId: z.uuid().nullable(),
    }),
  ),
  can: z.object({ addLead: z.boolean() }),
});
export type ManualRecipientList = z.infer<typeof manualRecipientList>;

export const manualRecipientLeadRequest = z.object({ email: z.string().min(3).max(320) });
export const manualRecipientLead = z.object({ leadId: z.uuid() });
