/** The public Privacy Policy and Terms of Service: readable without signing in, linked and accessible. */
import type { Page } from '@playwright/test';
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, settle, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const POLICIES = [
  { path: '/privacy', name: 'Privacy Policy', mustSay: 'Google API Services User Data Policy' },
  { path: '/terms', name: 'Terms of Service', mustSay: 'MIT licence' },
] as const;

async function expectPolicy(page: Page, policy: (typeof POLICIES)[number]) {
  await expect(page).toHaveTitle(`${policy.name} · ColdOutbox`);
  await expect(page.getByRole('heading', { level: 1, name: policy.name })).toBeVisible();
  await expect(page.getByRole('article')).toContainText(policy.mustSay);
  await expect(page.getByText(/^Effective /)).toBeVisible();
  await expect(page.getByText(/^Last updated /)).toBeVisible();
  // A policy without a working contact address must never ship.
  await expect(page.getByRole('article').locator('a[href^="mailto:"]').first()).toHaveAttribute(
    'href',
    /^mailto:[^@\s]+@[^@\s]+\.[a-z]+$/,
  );
}

/** Every contents link points at a section of the page. */
async function expectContentsResolve(page: Page) {
  const missing = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')]
      .map((a) => a.getAttribute('href')?.slice(1) ?? '')
      .filter((id) => !document.getElementById(id)),
  );
  expect(missing).toEqual([]);
}

for (const policy of POLICIES) {
  test(`${policy.path} opens directly without signing in, survives a reload and reads in both themes`, async ({
    page,
  }) => {
    const response = await page.goto(policy.path);
    expect(response?.status()).toBe(200);
    await expectPolicy(page, policy);
    await settle(page);
    await page.reload();
    await expectPolicy(page, policy);
    await expectContentsResolve(page);
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);

    await page.getByRole('button', { name: /^Theme:/ }).click();
    await page.getByRole('button', { name: 'Dark', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect(page.locator('html')).not.toHaveAttribute('data-theme-switch');
    await expectAccessible(page);
  });
}

test('the home page footer and the sign-in page link to both policies', async ({ page }) => {
  await page.goto('/');
  for (const from of ['/', '/sign-in']) {
    for (const policy of POLICIES) {
      await settle(page);
      await page.goto(from);
      const scope = from === '/' ? page.getByRole('navigation', { name: 'Footer' }) : page.getByRole('main');
      await scope.getByRole('link', { name: policy.name }).click();
      await expect(page).toHaveURL((url) => url.pathname === policy.path);
      await expectPolicy(page, policy);
      // Arriving from the foot of a long page starts at the top of the new one.
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    }
  }
});

test('the policies describe what the hosted service does, including real sending', async ({ page }) => {
  await page.goto('/privacy');
  const privacy = page.getByRole('article');
  for (const heading of [
    'Google Workspace and Microsoft 365 mailboxes',
    'Google Postmaster Tools',
    'Company research',
    'Blocklist checks with HetrixTools',
    'Website attribution and Simple Analytics',
    'No email tracking',
  ])
    await expect(privacy.getByRole('heading', { name: heading })).toBeVisible();
  for (const statement of [
    'ColdOutbox sends email only from a mailbox you connected and allowed to send',
    'The hosted service offers no built-in AI',
    'gmail.readonly',
    'Mail.Read',
    'does not track email opens or individual clicks',
  ])
    await expect(privacy).toContainText(statement);
  // Statements from before sending and the connections were switched on must not come back.
  await expect(privacy).not.toContainText('switched off');
  await expect(privacy).not.toContainText(/simulat/i);
  await expect(privacy).not.toContainText('Mailbox connection is currently switched off');
  await expect(privacy).not.toContainText('mailboxes (not enabled)');

  await page.goto('/terms');
  const terms = page.getByRole('article');
  await expect(terms).toContainText('Connecting Google Workspace and Microsoft 365 mailboxes');
  await expect(terms).toContainText('Nothing is sent until you launch it');
  await expect(terms).toContainText('only email people you have permission to email');
  await expect(terms).not.toContainText(/switched off|simulat/i);
  await expect(terms).not.toContainText('Connecting Gmail or Microsoft mailboxes, and sending email.');
});

test('the operator contact is a mail link on the sign-in, help and account pages', async ({ page, google }) => {
  const contactLink = () => page.getByRole('main').getByRole('link', { name: 'support@coldoutbox.example.com' });
  const mailto = 'mailto:support@coldoutbox.example.com';

  await page.goto('/sign-in');
  await expect(contactLink()).toHaveAttribute('href', mailto);
  await settle(page);

  await signInAs(page, google, syntheticIdentity('contact'));
  await expect(page.getByRole('heading', { level: 1, name: "Contact's workspace" })).toBeVisible();
  await settle(page);
  const workspace = new URL(page.url()).pathname.match(/^\/w\/[^/]+/)?.[0] ?? '';
  for (const path of ['help', 'account']) {
    await page.goto(`${workspace}/${path}`);
    await expect(contactLink()).toHaveAttribute('href', mailto);
    await settle(page);
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
  }
});

test('a signed-in person can read the policies too', async ({ page, google }) => {
  await signInAs(page, google, syntheticIdentity('legal'));
  await expect(page.getByRole('heading', { level: 1, name: "Legal's workspace" })).toBeVisible();
  await settle(page);
  await page.goto('/privacy');
  await expectPolicy(page, POLICIES[0]);
});
