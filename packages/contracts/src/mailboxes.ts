import { z } from 'zod';

/**
 * Mailbox connections and the read-only inbox (S03). Responses never carry
 * tokens, authorization codes, state values or sealed data.
 */

const isoDateTime = z.iso.datetime({ offset: true });

export const mailProvider = z.enum(['google', 'microsoft']);
export type MailProviderValue = z.infer<typeof mailProvider>;

export const MAILBOX_CONNECT_RESULTS = [
  'connected',
  'reconnected',
  'denied',
  'invalid',
  'replayed',
  'expired',
  'not_allowed',
  'missing_permission',
  'personal_account',
  'account_mismatch',
  'alias_of_existing',
  'connected_elsewhere',
  'admin_policy',
  'limit',
  'failed',
] as const;
export type MailboxConnectResult = (typeof MAILBOX_CONNECT_RESULTS)[number];

export const mailboxSettingsView = z.object({
  mode: z.enum(['off', 'live', 'simulated']),
  providers: z.array(z.object({ provider: mailProvider, available: z.boolean() })),
  maxPerWorkspace: z.number().int(),
  lookbackDays: z.number().int(),
  syncMinutes: z.number().int(),
});
export type MailboxSettingsView = z.infer<typeof mailboxSettingsView>;

export const accessEntry = z.object({
  userId: z.uuid(),
  displayName: z.string(),
  role: z.string(),
  grantedAt: isoDateTime,
});

export const mailboxActivity = z.object({
  conversations: z.number().int().nonnegative(),
  inbound30: z.number().int().nonnegative(),
  outbound30: z.number().int().nonnegative(),
  lastMessageAt: isoDateTime.nullable(),
});
export type MailboxActivity = z.infer<typeof mailboxActivity>;

export const mailboxSummary = z.object({
  id: z.uuid(),
  provider: mailProvider,
  email: z.string(),
  displayName: z.string().nullable(),
  domain: z.string(),
  aliases: z.array(z.string()),
  status: z.enum(['connected', 'reconnect_required', 'disconnected']),
  statusReason: z.string().nullable(),
  statusText: z.string().nullable(),
  simulated: z.boolean(),
  /** S06: the mailbox was connected with send permission (gmail.send or Mail.Send). */
  canSend: z.boolean(),
  connectedBy: z.string().nullable(),
  connectedByYou: z.boolean(),
  connectedAt: isoDateTime,
  statusChangedAt: isoDateTime,
  sync: z.object({
    phase: z.enum(['initial', 'incremental', 'rebuilding']),
    coverage: z.enum(['none', 'partial', 'complete']),
    lastSuccessAt: isoDateTime.nullable(),
    lastAttemptAt: isoDateTime.nullable(),
    nextSyncAt: isoDateTime.nullable(),
    syncing: z.boolean(),
    lastRebuildAt: isoDateTime.nullable(),
    problem: z.object({ code: z.string(), text: z.string(), at: isoDateTime.nullable() }).nullable(),
  }),
  /** Whether you may read this mailbox's conversations. */
  canRead: z.boolean(),
  /** Counts of kept work conversations; null when you may not read the mailbox. */
  activity: mailboxActivity.nullable(),
  /** Who may read it. Shown to the person who connected it and to owners. */
  access: z.array(accessEntry).nullable(),
  canManageAccess: z.boolean(),
  /** Giving access: the person who connected it, or an owner once that person has left the workspace. */
  canGrantAccess: z.boolean(),
});
export type MailboxSummary = z.infer<typeof mailboxSummary>;

export const domainGroup = z.object({
  domain: z.string(),
  mailboxes: z.array(mailboxSummary),
  connected: z.number().int().nonnegative(),
  /** Combined activity of the mailboxes in this domain you may read. */
  activity: mailboxActivity,
});
export type DomainGroup = z.infer<typeof domainGroup>;

export const mailboxOverview = z.object({
  settings: mailboxSettingsView,
  domains: z.array(domainGroup),
  total: z.number().int().nonnegative(),
  connected: z.number().int().nonnegative(),
  needsAttention: z.number().int().nonnegative(),
});
export type MailboxOverview = z.infer<typeof mailboxOverview>;

export const connectMailboxRequest = z.object({
  provider: mailProvider,
  reconnectMailboxId: z.uuid().optional(),
  /** S06: also ask for send permission. Off unless the owner chose to allow sending from this mailbox. */
  sending: z.boolean().optional(),
});
export type ConnectMailboxRequest = z.infer<typeof connectMailboxRequest>;

export const connectMailboxResponse = z.object({ authorizationUrl: z.url() });

export const disconnectResponse = z.object({
  /** revoked: the provider withdrew the authorization. not_supported or failed: remove the app in the account's settings too. */
  revocation: z.enum(['revoked', 'not_supported', 'failed', 'not_needed']),
});

export const accessChangeRequest = z.object({ userId: z.uuid() });

export const leadRef = z.object({ id: z.uuid(), email: z.string(), name: z.string().nullable() });

export const conversationSummary = z.object({
  id: z.uuid(),
  mailbox: z.object({
    id: z.uuid(),
    email: z.string(),
    provider: mailProvider,
    status: z.enum(['connected', 'reconnect_required', 'disconnected']),
  }),
  subject: z.string(),
  participants: z.array(z.string()),
  messageCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  lastMessageAt: isoDateTime,
  lastInboundAt: isoDateTime.nullable(),
  lastFrom: z.object({ address: z.string(), name: z.string().nullable() }).nullable(),
  lastDirection: z.enum(['inbound', 'outbound']).nullable(),
  /** Plain text, one line. */
  preview: z.string().nullable(),
  leads: z.array(leadRef),
});
export type ConversationSummary = z.infer<typeof conversationSummary>;

export const readableMailbox = z.object({
  id: z.uuid(),
  email: z.string(),
  domain: z.string(),
  provider: mailProvider,
  status: z.enum(['connected', 'reconnect_required', 'disconnected']),
  coverage: z.enum(['none', 'partial', 'complete']),
  lastSuccessAt: isoDateTime.nullable(),
});

export const conversationPage = z.object({
  conversations: z.array(conversationSummary),
  nextCursor: z.string().nullable(),
  counts: z.object({
    conversations: z.number().int().nonnegative(),
    unread: z.number().int().nonnegative(),
    openReviews: z.number().int().nonnegative(),
  }),
  readableMailboxes: z.array(readableMailbox),
  /** Mailboxes in the workspace you have no message access to. Their conversations are not shown. */
  hiddenMailboxes: z.number().int().nonnegative(),
});
export type ConversationPage = z.infer<typeof conversationPage>;

export const conversationMessage = z.object({
  id: z.uuid(),
  direction: z.enum(['inbound', 'outbound']),
  from: z.object({ address: z.string(), name: z.string().nullable() }).nullable(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  sentAt: isoDateTime.nullable(),
  receivedAt: isoDateTime,
  unread: z.boolean(),
  folder: z.string(),
  /** Plain text only. Never HTML. */
  body: z.string().nullable(),
  bodyState: z.enum(['stored', 'pending', 'not_kept', 'unreadable']),
  bodyTruncated: z.boolean(),
  removed: z.boolean(),
  /** S04: an automated message, not a human reply. */
  autoKind: z.enum(['delivery_report', 'out_of_office', 'auto_reply']).nullable(),
});
export type ConversationMessage = z.infer<typeof conversationMessage>;

export const conversationDetail = z.object({
  conversation: conversationSummary,
  /** The newest messages, oldest first. */
  messages: z.array(conversationMessage),
  /** Older messages of a long conversation not included. */
  olderHidden: z.number().int().nonnegative(),
});
export type ConversationDetail = z.infer<typeof conversationDetail>;

export const inboxSenderList = z.object({
  senders: z.array(z.object({ address: z.string(), conversations: z.number().int() })),
});

export const matchReview = z.object({
  id: z.uuid(),
  mailbox: z.object({ id: z.uuid(), email: z.string() }),
  from: z.object({ address: z.string(), name: z.string().nullable() }).nullable(),
  subject: z.string(),
  receivedAt: isoDateTime,
  candidate: z.object({ conversationId: z.uuid(), subject: z.string(), leads: z.array(leadRef) }),
});
export type MatchReview = z.infer<typeof matchReview>;

export const matchReviewList = z.object({ reviews: z.array(matchReview) });

export const resolveReviewRequest = z.object({ decision: z.enum(['link', 'dismiss']) });

export const leadConversations = z.object({
  conversations: z.array(conversationSummary),
  /** True when you may read no mailbox at all, so nothing could be shown. */
  noAccess: z.boolean(),
});
export type LeadConversations = z.infer<typeof leadConversations>;
