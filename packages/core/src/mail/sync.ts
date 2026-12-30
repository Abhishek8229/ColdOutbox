/**
 * Mailbox connection and synchronisation states (1.04) and the words shown
 * for them. Shared by the API, the worker and the web app.
 */

export const MAIL_PROVIDERS = ['google', 'microsoft'] as const;
export type MailProvider = (typeof MAIL_PROVIDERS)[number];

export const MAIL_PROVIDER_LABELS: Record<MailProvider, string> = {
  google: 'Google Workspace',
  microsoft: 'Microsoft 365',
};

/**
 * - connected: ColdOutbox holds a working authorization and syncs on a schedule.
 * - reconnect_required: the provider refused the authorization (revoked,
 *   expired, missing permission, administrator policy). All work for the
 *   mailbox stopped and the stored credentials were deleted.
 * - disconnected: a person disconnected it in ColdOutbox. Credentials were
 *   revoked where the provider allows it and deleted.
 */
export const MAILBOX_STATUSES = ['connected', 'reconnect_required', 'disconnected'] as const;
export type MailboxStatus = (typeof MAILBOX_STATUSES)[number];

export const MAILBOX_STATUS_REASONS = [
  'revoked',
  'permission_missing',
  'admin_policy',
  'disconnected_by_user',
  'credentials_unreadable',
] as const;
export type MailboxStatusReason = (typeof MAILBOX_STATUS_REASONS)[number];

export const STATUS_REASON_TEXT: Record<MailboxStatusReason, string> = {
  revoked:
    'The provider no longer accepts ColdOutbox’s access. It was removed in the account’s security settings, expired, or the password changed. Reconnect to continue.',
  permission_missing:
    'The provider says read access to mail was not granted. Reconnect and leave the mail permission ticked.',
  admin_policy:
    'An administrator of this account’s organization blocked ColdOutbox. Ask them to allow the ColdOutbox app, then reconnect.',
  disconnected_by_user: 'Disconnected in ColdOutbox. Access was removed and no mail is read.',
  credentials_unreadable:
    'ColdOutbox can no longer read its stored access for this mailbox (the server’s encryption keys changed). Reconnect to continue.',
};

/** Problems of the latest sync attempt, shown with the next step. */
export const SYNC_ERRORS = [
  'rate_limited',
  'provider_unavailable',
  'network',
  'unexpected',
  'history_expired',
  'partial_coverage',
] as const;
export type SyncError = (typeof SYNC_ERRORS)[number];

export const SYNC_ERROR_TEXT: Record<SyncError, string> = {
  rate_limited: 'The provider asked ColdOutbox to slow down. Sync continues automatically after a pause.',
  provider_unavailable: 'The provider did not answer properly. ColdOutbox tries again automatically.',
  network: 'ColdOutbox could not reach the provider. It tries again automatically.',
  unexpected: 'Sync stopped with an unexpected problem. ColdOutbox tries again automatically.',
  history_expired:
    'The provider no longer had the change history ColdOutbox needed, so recent mail is being checked again from the start.',
  partial_coverage: 'Some folders, messages or older mail could not be checked yet.',
};

export const SYNC_PHASES = ['initial', 'incremental', 'rebuilding'] as const;
export type SyncPhase = (typeof SYNC_PHASES)[number];

export const SYNC_COVERAGE = ['none', 'partial', 'complete'] as const;
export type SyncCoverage = (typeof SYNC_COVERAGE)[number];

/**
 * Delay before the next attempt after `failures` consecutive failures: 1, 2, 4 ... minutes, at most 60. A wait the
 * provider asks for is kept even when it is longer, up to a day.
 */
export function retryDelaySeconds(failures: number, retryAfterSeconds?: number | null): number {
  const exponential = Math.min(3600, 60 * 2 ** Math.max(0, Math.min(failures - 1, 6)));
  if (retryAfterSeconds && retryAfterSeconds > 0) return Math.min(86_400, Math.max(30, retryAfterSeconds));
  return exponential;
}

/** After this many failed attempts in a row the mailbox shows a sync problem. Earlier ones retry quietly. */
export const VISIBLE_FAILURES = 2;

/**
 * Associated data for sealed values (packages/runtime/src/sealed.ts). Binding
 * each value to its workspace and record means a sealed value copied to
 * another row or workspace cannot be opened.
 */
export const sealingContext = {
  credential: (workspaceId: string, mailboxId: string) => `coldoutbox:mailbox-credential:${workspaceId}:${mailboxId}`,
  body: (workspaceId: string, mailboxId: string, providerMessageId: string) =>
    `coldoutbox:mail-body:${workspaceId}:${mailboxId}:${providerMessageId}`,
  verifier: (attemptId: string) => `coldoutbox:connect-verifier:${attemptId}`,
  integration: (workspaceId: string, provider: string) => `coldoutbox:integration:${workspaceId}:${provider}`,
  /** S07: a workspace's own AI provider key. */
  aiCredential: (workspaceId: string, provider: string) => `coldoutbox:ai-credential:${workspaceId}:${provider}`,
  /** S10: a workspace's Google Postmaster Tools authorization. */
  postmaster: (workspaceId: string) => `coldoutbox:postmaster-credential:${workspaceId}`,
  /** S10: the PKCE verifier of one Postmaster Tools consent attempt. */
  postmasterVerifier: (attemptId: string) => `coldoutbox:postmaster-verifier:${attemptId}`,
};
