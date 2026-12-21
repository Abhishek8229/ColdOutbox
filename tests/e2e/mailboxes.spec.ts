/**
 * Mailboxes in the browser (S03: 1.01, 1.02, 1.04, 2.18) against the
 * production build and the local provider double: consent through the
 * provider's (simulated) screens, domains above mailboxes, sync status,
 * revoked access with reconnection, disconnection, refusals, and
 * accessibility at desktop and phone sizes. Synthetic accounts only.
 */
import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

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

test.describe('mailboxes', () => {
  test('connects nine mailboxes on three domains and groups them @desktop-only', async ({ page, google }) => {
    test.setTimeout(120_000);
    await signInAs(page, google, syntheticIdentity('nine'));
    await openMailboxes(page);
    await expect(page.getByRole('heading', { level: 2, name: 'No mailboxes connected yet.' })).toBeVisible();
    await expect(page.getByText('Simulated providers.')).toBeVisible();
    await expectAccessible(page);
    const tag = randomBytes(3).toString('hex');
    const domains = [`alpha-${tag}.test`, `beta-${tag}.test`, `gamma-${tag}.test`];
    for (const [i, domain] of domains.entries()) {
      for (const name of ['one', 'two', 'three']) {
        await connectThroughUi(page, i === 2 ? 'microsoft' : 'google', `${name}@${domain}`);
      }
    }
    await expect(page.getByLabel('Mailbox summary')).toContainText('9 mailboxes');
    await expect(page.getByLabel('Mailbox summary')).toContainText('3 domains');
    for (const domain of domains) {
      const list = page.getByRole('list', { name: `Mailboxes on ${domain}` });
      await expect(list.getByRole('listitem').filter({ hasText: domain })).toHaveCount(3);
    }
    await expect(page.getByRole('list', { name: `Mailboxes on gamma-${tag}.test` })).toContainText('Microsoft 365');
    // The worker syncs each one; every mailbox reports its last sync.
    await expect(page.getByText(/Last synced/)).toHaveCount(9, { timeout: 30_000 });
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
  });

  test('explains refusals and cancellations without connecting anything', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('refusals'));
    await openMailboxes(page);
    await connectThroughUi(page, 'google', unique('person', 'gmail.com'), { expect: /Personal accounts/ });
    await expect(page.getByRole('alert')).toContainText('Use a Google Workspace or Microsoft 365 work mailbox.');
    await connectThroughUi(page, 'google', unique('nomail', 'delta.test'), {
      withoutMail: true,
      expect: /Read access to mail was not granted/,
    });
    await connectThroughUi(page, 'microsoft', unique('cancel', 'delta.test'), {
      cancel: true,
      expect: /Connection cancelled/,
    });
    await expect(page.getByRole('heading', { level: 2, name: 'No mailboxes connected yet.' })).toBeVisible();
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.getByText('Connection cancelled')).toHaveCount(0);
    await expectAccessible(page);
  });

  test('shows lost access, then reconnects; disconnects with a clear next step', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('lost'));
    await openMailboxes(page);
    const email = unique('lost', 'epsilon.test');
    await connectThroughUi(page, 'google', email);
    const row = page.getByRole('listitem').filter({ hasText: email });
    await expect(row.getByText(/Last synced/)).toBeVisible({ timeout: 20_000 });

    await simControl('revoke', { email });
    await row.getByRole('button', { name: 'Sync now' }).click();
    await expect(row.getByText('Reconnect needed')).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText('The provider no longer accepts ColdOutbox’s access.');
    await expect(page.getByLabel('Mailbox summary')).toContainText('1 need attention');
    await expectAccessible(page);

    await row.getByRole('button', { name: 'Reconnect' }).click();
    const dialog = page.getByRole('dialog', { name: `Reconnect ${email}` });
    await dialog.getByRole('button', { name: 'Continue to Google' }).click();
    await page.getByRole('button', { name: `Continue as ${email}` }).click();
    await expect(page.getByText('Mailbox reconnected.')).toBeVisible();
    await expect(row.getByText('Connected', { exact: true })).toBeVisible();

    await row.getByRole('button', { name: 'Disconnect' }).click();
    const confirm = page.getByRole('dialog', { name: `Disconnect ${email}?` });
    await expect(confirm).toContainText('Google is asked to revoke the access too.');
    await confirm.getByRole('button', { name: 'Disconnect' }).click();
    await expect(row.getByText('Disconnected', { exact: true })).toBeVisible();
    await expect(row).toContainText('Disconnected in ColdOutbox.');
    await expect(row.getByRole('button', { name: 'Reconnect' })).toBeVisible();
  });

  test('fits a phone and keeps the connect dialog accessible', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('phone'));
    await openMailboxes(page);
    await connectThroughUi(page, 'microsoft', unique('phone', 'zeta.test'));
    await expect(page.getByText(/Last synced/)).toBeVisible({ timeout: 20_000 });
    await expectNoHorizontalScroll(page);
    await page.getByRole('button', { name: 'Connect Google Workspace' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectAccessible(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expectAccessible(page);
  });
});
