import type { MailboxConnectResult, MailboxSummary } from '@coldoutbox/contracts';
import { MAIL_PROVIDER_LABELS } from '@coldoutbox/core';

/** Words for mailbox screens. Plain language, with the next step. */

export const providerLabel = (provider: MailboxSummary['provider']) => MAIL_PROVIDER_LABELS[provider];

export const CONNECT_RESULT_TEXT: Record<MailboxConnectResult, { tone: 'ok' | 'warn' | 'error'; text: string }> = {
  connected: {
    tone: 'ok',
    text: 'Mailbox connected. ColdOutbox is checking recent mail for conversations with your leads.',
  },
  reconnected: { tone: 'ok', text: 'Mailbox reconnected. Sync continues from where it stopped.' },
  denied: { tone: 'warn', text: 'Connection cancelled on the provider’s screen. Nothing was connected.' },
  invalid: {
    tone: 'error',
    text: 'That connection link could not be confirmed, so nothing was connected. Start again from Mailboxes in the same browser.',
  },
  replayed: { tone: 'error', text: 'That connection link was already used. Start again from Mailboxes.' },
  expired: { tone: 'error', text: 'The connection took longer than 10 minutes. Start again from Mailboxes.' },
  not_allowed: {
    tone: 'error',
    text: 'You can no longer connect mailboxes in this workspace (your role changed). Nothing was connected.',
  },
  missing_permission: {
    tone: 'error',
    text: 'Read access to mail was not granted, so nothing was connected. Connect again and leave the mail permission ticked.',
  },
  personal_account: {
    tone: 'error',
    text: 'Personal accounts (Gmail, Outlook.com) cannot be connected. Use a Google Workspace or Microsoft 365 work mailbox.',
  },
  account_mismatch: {
    tone: 'error',
    text: 'You signed in to a different account than the mailbox you were reconnecting. Nothing changed. Reconnect with the same address.',
  },
  alias_of_existing: {
    tone: 'warn',
    text: 'That address is an alias of a mailbox already connected here, so it was not added again. Aliases are shown with their mailbox.',
  },
  connected_elsewhere: {
    tone: 'error',
    text: 'This mailbox is connected to another ColdOutbox workspace. Disconnect it there first.',
  },
  admin_policy: {
    tone: 'error',
    text: 'An administrator of that organization blocks ColdOutbox. Ask them to allow the app, then connect again.',
  },
  limit: { tone: 'error', text: 'This workspace already has the most mailboxes this server allows.' },
  failed: { tone: 'error', text: 'The provider did not complete the connection. Try again in a moment.' },
};

export const isConnectResult = (value: string | null): value is MailboxConnectResult =>
  value !== null && Object.hasOwn(CONNECT_RESULT_TEXT, value);

export const STATUS_LABEL: Record<MailboxSummary['status'], string> = {
  connected: 'Connected',
  reconnect_required: 'Reconnect needed',
  disconnected: 'Disconnected',
};

export const FOLDER_LABEL: Record<string, string> = {
  inbox: 'Inbox',
  sent: 'Sent',
  archive: 'Archived',
  spam: 'Junk',
  trash: 'Deleted',
  other: 'Other folder',
};

/** Where a person removes ColdOutbox's access themselves. */
export const REVOKE_HELP: Record<MailboxSummary['provider'], { label: string; url: string }> = {
  google: {
    label: 'Google Account, Third-party apps with account access',
    url: 'https://myaccount.google.com/permissions',
  },
  microsoft: { label: 'My Apps (myapps.microsoft.com)', url: 'https://myapps.microsoft.com' },
};

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

/** "3 minutes ago", "yesterday": for sync times, with the exact time in a tooltip. */
export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return 'just now';
  if (abs < 3_600) return relative.format(Math.round(seconds / 60), 'minute');
  if (abs < 86_400) return relative.format(Math.round(seconds / 3_600), 'hour');
  return relative.format(Math.round(seconds / 86_400), 'day');
}
