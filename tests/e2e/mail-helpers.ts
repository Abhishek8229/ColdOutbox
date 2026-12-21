/** Shared helpers for the mailbox and inbox browser tests: the provider double's controls and the consent flow. */
import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect } from './fixtures.ts';

const SIM = process.env.COLDOUTBOX_E2E_MAIL_SIMULATOR ?? '';

export async function simControl(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${SIM}/__control/${path}`, { method: 'POST', body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`simulator control ${path} failed: ${String(res.status)}`);
  return (await res.json()) as Record<string, unknown>;
}

export const unique = (local: string, domain: string) => `${local}-${randomBytes(3).toString('hex')}@${domain}`;

export async function openMailboxes(page: Page) {
  await page.getByRole('link', { name: 'Mailboxes', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Mailboxes' })).toBeVisible();
}

/** Connect through ColdOutbox's disclosure and the provider double's consent screen. */
export async function connectThroughUi(
  page: Page,
  provider: 'google' | 'microsoft',
  email: string,
  options: { withoutMail?: boolean; cancel?: boolean; expect?: RegExp } = {},
) {
  await simControl('mailbox', { provider, email });
  const label = provider === 'google' ? 'Google Workspace' : 'Microsoft 365';
  await page.getByRole('button', { name: `Connect ${label}` }).click();
  const dialog = page.getByRole('dialog', { name: `Connect a ${label} mailbox` });
  await expect(dialog).toContainText('separate from signing in');
  await expect(dialog).toContainText('keeps only conversations with leads');
  await dialog
    .getByRole('button', { name: provider === 'google' ? 'Continue to Google' : 'Continue to Microsoft' })
    .click();
  await expect(page.getByRole('heading', { level: 1, name: `Simulated ${label} consent` })).toBeVisible();
  if (options.withoutMail) await page.getByRole('checkbox').uncheck();
  if (options.cancel) await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  else await page.getByRole('button', { name: `Continue as ${email}` }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Mailboxes' })).toBeVisible();
  await expect(page.getByText(options.expect ?? /Mailbox connected\./)).toBeVisible();
}
