import type { AutoHeaders, MailAddress, MailProvider } from '@coldoutbox/core';

/**
 * Normalized mailbox provider contract (S03). Google Workspace (Gmail API)
 * and Microsoft 365 (Microsoft Graph) adapters implement it with the
 * providers' maintained libraries: google-auth-library and @googleapis/gmail,
 * and MSAL Node with Graph v1.0 REST. Errors leave an adapter only as a
 * MailProviderError with a fixed message; provider error text, tokens and
 * message content never do.
 */

export type ProviderErrorKind =
  | 'auth_revoked'
  | 'admin_policy'
  | 'permission_missing'
  | 'rate_limited'
  | 'history_expired'
  | 'sync_reset'
  | 'not_found'
  | 'unavailable'
  | 'network'
  | 'invalid_grant_code'
  | 'invalid_recipient'
  | 'refused'
  | 'unexpected';

const MESSAGES: Record<ProviderErrorKind, string> = {
  auth_revoked: 'The provider no longer accepts this authorization.',
  admin_policy: 'An administrator policy blocks this app for the account.',
  permission_missing: 'The authorization does not include the permission needed.',
  rate_limited: 'The provider asked to slow down.',
  history_expired: 'The provider no longer has the change history requested.',
  sync_reset: 'The provider asked for a full resynchronisation of a folder.',
  not_found: 'The provider has no such item.',
  unavailable: 'The provider did not answer properly.',
  network: 'The provider could not be reached.',
  invalid_grant_code: 'The provider refused the authorization code.',
  invalid_recipient: 'The provider refused the recipient address.',
  refused: 'The provider refused the message.',
  unexpected: 'The provider answered in an unexpected way.',
};

export class MailProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly retryAfterSeconds: number | null;
  readonly status: number | null;
  constructor(kind: ProviderErrorKind, options: { retryAfterSeconds?: number | null; status?: number | null } = {}) {
    super(MESSAGES[kind]);
    this.name = 'MailProviderError';
    this.kind = kind;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.status = options.status ?? null;
  }
}

export const isMailProviderError = (error: unknown): error is MailProviderError => error instanceof MailProviderError;

export interface ConnectedAccount {
  /** Stable provider identity: Google primary address, Microsoft home account ID. */
  providerAccountId: string;
  /** Primary address, comparison key. */
  email: string;
  displayName: string | null;
  /** Other addresses the provider reports for the same mailbox. */
  aliases: string[];
  grantedScopes: string[];
  /** Microsoft tenant ID, or null for Google. */
  tenantId: string | null;
}

export interface AuthorizationRequest {
  state: string;
  codeChallenge: string;
  redirectUri: string;
  /** The expected address when reconnecting a mailbox. */
  loginHint?: string;
  /** S06: also ask for send permission (gmail.send, Mail.Send), in context, when the owner chose to allow sending. */
  sending?: boolean;
}

export interface ExchangeRequest {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  /** The consent asked to send too. */
  sending?: boolean;
}

export interface ExchangedAuthorization {
  account: ConnectedAccount;
  /** Provider credential as JSON, sealed by the caller before it is stored. */
  credential: string;
}

export interface MailboxOAuth {
  provider: MailProvider;
  /** Permissions that must all be granted; anything less is refused. */
  requiredScopes: readonly string[];
  authorizationUrl(request: AuthorizationRequest): Promise<string>;
  exchangeCode(request: ExchangeRequest): Promise<ExchangedAuthorization>;
  /** Revoke at the provider where it offers revocation. Best effort; never throws. */
  revoke(credential: string): Promise<'revoked' | 'not_supported' | 'failed'>;
}

export type MessageFolder = 'inbox' | 'sent' | 'archive' | 'spam' | 'trash' | 'other';

/** One message's headers and state, as either provider reports them. Untrusted values are already cleaned. */
export interface NormalizedMessage {
  providerMessageId: string;
  providerThreadId: string;
  /** Moves forward with every change (Gmail history ID, Graph last-modified time in ms). */
  version: number;
  internetMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: MailAddress | null;
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  sentAt: Date | null;
  receivedAt: Date;
  unread: boolean;
  folder: MessageFolder;
  providerFolderId: string | null;
  draft: boolean;
  /**
   * S04: headers that mark automated mail (Auto-Submitted, report Content-Type,
   * X-Failed-Recipients). Gmail reports them with the metadata; Graph only
   * with a message's details, so they are null until those are read.
   */
  autoHeaders?: AutoHeaders | null;
}

export interface MessageBody {
  text: string;
  truncated: boolean;
}

/** A credential holder that reports when the provider issued new tokens, so the caller can store them sealed. */
export interface CredentialHolder {
  /** The credential JSON when it changed since the session opened, otherwise null. */
  updatedCredential(): string | null;
}

export interface GmailHistoryPage {
  added: string[];
  deleted: { id: string; version: number }[];
  /** Messages whose labels changed (read state, moved to spam or trash). */
  changed: string[];
  historyId: string;
  nextPageToken: string | null;
}

export interface GmailSession extends CredentialHolder {
  profile(): Promise<{ email: string; historyId: string }>;
  listMessages(options: { after: Date; pageToken: string | null }): Promise<{
    ids: { id: string; threadId: string }[];
    nextPageToken: string | null;
  }>;
  /** Headers and labels, or null when the message no longer exists. */
  getMetadata(id: string): Promise<NormalizedMessage | null>;
  getBody(id: string): Promise<MessageBody | null>;
  history(options: { startHistoryId: string; pageToken: string | null }): Promise<GmailHistoryPage>;
}

export interface GraphFolder {
  id: string;
  name: string;
  wellKnown: string | null;
}

export interface GraphDeltaPage {
  messages: NormalizedMessage[];
  removed: string[];
  nextLink: string | null;
  deltaLink: string | null;
}

export interface GraphSession extends CredentialHolder {
  folders(): Promise<GraphFolder[]>;
  /** One page of a folder's changes: from `link` (a saved next or delta link) or a new round since `since`. */
  delta(folder: GraphFolder, link: string | null, since: Date): Promise<GraphDeltaPage>;
  /** One message as a delta page lists it, to try it again, or null when it no longer exists. */
  message(id: string, folders: GraphFolder[]): Promise<NormalizedMessage | null>;
  /** Reply headers, and the plain-text body when asked for, or null when the message no longer exists. */
  details(
    id: string,
    options: { body: boolean },
  ): Promise<{
    inReplyTo: string | null;
    references: string[];
    body: MessageBody | null;
    /** S04: automation headers from the internet message headers. */
    autoHeaders?: AutoHeaders | null;
    /** With the body only: recipients and Message-ID, for a message held for review and then linked. */
    headers?: { to: string[]; cc: string[]; internetMessageId: string | null };
  } | null>;
}

/**
 * S06: one outbound message, plain text. Built by the worker from an intent
 * after every check; header values are single lines.
 */
export interface OutboundMessage {
  from: { address: string; name: string | null };
  to: string;
  subject: string;
  body: string;
  /** Gmail: the thread to stay in. */
  threadId: string | null;
  /** Standard reply headers of the message being answered or followed up. */
  inReplyTo: string | null;
  references: string[];
  /**
   * The message's own standard Message-ID, random per message (never per
   * recipient and never reused for tracking). It finds the message again in
   * the Sent folder, since Graph's sendMail returns no ID.
   */
  messageId: string;
  /** RFC 8058 one-click opt-out. Only where the provider lets ColdOutbox set the header (Gmail). */
  listUnsubscribe: string | null;
  /**
   * Optional HTML alternative with the same text, only when website
   * attribution links the workspace's own website. Plain links and text only:
   * no images, styles, scripts or hidden content.
   */
  html?: string | null;
}

export interface SendResult {
  providerMessageId: string | null;
  providerThreadId: string | null;
  internetMessageId: string | null;
}

/** What the mailbox shows for a sent message: is it in Sent, in which thread, to whom. */
export interface SentCheck {
  inSent: boolean;
  providerMessageId: string | null;
  providerThreadId: string | null;
  internetMessageId: string | null;
  to: string[];
}

/**
 * Where a send failed. Before submission nothing reached the provider's send
 * operation, so it may be retried; at submission the outcome is classified
 * and an ambiguous one is never retried.
 */
export class MailSendError extends MailProviderError {
  readonly phase: 'before_submit' | 'submit';
  constructor(
    kind: ProviderErrorKind,
    phase: 'before_submit' | 'submit',
    options: { retryAfterSeconds?: number | null; status?: number | null } = {},
  ) {
    super(kind, options);
    this.name = 'MailSendError';
    this.phase = phase;
  }
}

export const isMailSendError = (error: unknown): error is MailSendError => error instanceof MailSendError;

export interface MailSender extends CredentialHolder {
  /** Obtain a usable token. A failure here means nothing was submitted. */
  prepare(): Promise<void>;
  /** The single submission. Library retries are off; throws MailSendError. */
  send(message: OutboundMessage): Promise<SendResult>;
  /** Read the sent message back from the mailbox, or null when it is not there (yet). */
  check(ref: { providerMessageId: string | null; internetMessageId: string | null }): Promise<SentCheck | null>;
}

export interface MailProviders {
  mode: 'live' | 'simulated';
  oauth: Partial<Record<MailProvider, MailboxOAuth>>;
  openGmail(credential: string): GmailSession;
  openGraph(credential: string): GraphSession;
  /** S06: a sending session for one mailbox. */
  openSender(provider: MailProvider, credential: string): MailSender;
}
