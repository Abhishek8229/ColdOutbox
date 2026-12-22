/**
 * The redesigned application shell against the production build: the
 * collapsible sidebar and its remembered state, the top-right utilities in
 * order (recycle bin, activity, notifications, credits, profile), the profile
 * menu with appearance, the emergency stop kept apart from sign-out, the phone
 * drawer, the Lists page and the AI Overview preview that never answers on its
 * own. Synthetic accounts only.
 */
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, openAccountMenu, openSection, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

test.describe('application shell', () => {
  test('sidebar collapses to icons with tooltips and remembers it @desktop-only', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('rail'));
    await expect(page.getByRole('heading', { level: 1, name: "Rail's workspace" })).toBeVisible();
    const sidebar = page.locator('#app-sidebar');
    await expect(sidebar.getByText('Campaigns', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Collapse the sidebar' }).click();
    await expect(sidebar).toHaveAttribute('data-collapsed', 'true');
    // Names stay available to assistive technology and appear as tooltips on focus.
    const leads = page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('link', { name: 'Leads' });
    await leads.hover();
    await expect(page.locator('.tooltip')).toHaveAttribute('data-state', 'open');
    await expect(page.locator('.tooltip')).toContainText('Leads');
    await expectAccessible(page);

    await page.reload();
    await expect(sidebar).toHaveAttribute('data-collapsed', 'true');
    await page.getByRole('button', { name: 'Expand the sidebar' }).click();
    await expect(sidebar).not.toHaveAttribute('data-collapsed', 'true');
  });

  test('top-right utilities, notifications menu and profile menu', async ({ page, google }) => {
    const person = syntheticIdentity('util');
    await signInAs(page, google, person);
    await expect(page.getByRole('heading', { level: 1, name: "Util's workspace" })).toBeVisible();
    const bar = page.locator('.topbar__utilities');
    const names = await bar
      .locator(':scope > a, :scope > .utility > button')
      .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? el.textContent.trim()));
    expect(names[0]).toBe('Recycle bin');
    expect(names[1]).toBe('Activity');
    expect(names[2]).toMatch(/^Notifications/);
    expect(names.at(-1)).toMatch(/account and sign out$/);
    // The credit balance sits beside the avatar, outside the menu.
    await expect(bar.getByRole('link', { name: /credits left for AI drafting/ })).toBeVisible();

    await page.getByRole('button', { name: /^Notifications/ }).click();
    const notes = page.getByRole('region', { name: 'Notifications' });
    await expect(notes).toBeVisible();
    await expect(notes.getByRole('link', { name: 'View all notifications' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: /^Notifications/ })).toBeFocused();

    await openAccountMenu(page);
    const menu = page.getByRole('region', { name: 'Account' });
    await expect(menu).toContainText(person.email);
    await expect(menu).toContainText('Owner');
    await expect(menu.getByRole('link', { name: 'Account settings' })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Credits and purchases' })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Help and support' })).toBeVisible();
    await expect(menu.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await expectAccessible(page);

    // Appearance: dark mode applies at once and is remembered.
    await menu.getByText('Dark', { exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expectAccessible(page);
    await openAccountMenu(page);
    await page.getByRole('region', { name: 'Account' }).getByText('Light', { exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
  });

  test('the emergency stop stays in the top bar and its menu entry opens the same confirmation', async ({
    page,
    google,
  }) => {
    await signInAs(page, google, syntheticIdentity('halt'));
    const stop = page.getByRole('button', { name: 'Emergency stop', exact: true }).first();
    await expect(stop).toBeVisible();
    await openAccountMenu(page);
    await page.getByRole('region', { name: 'Account' }).getByRole('button', { name: 'Emergency stop' }).click();
    const dialog = page.getByRole('dialog', { name: 'Stop all sending in this workspace?' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();

    await stop.click();
    await dialog.getByRole('button', { name: 'Stop sending now' }).click();
    await expect(page.getByText('Emergency stop is on.')).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Sending stopped' })).toBeVisible();
    await expectNoHorizontalScroll(page);
  });

  test('lists page creates a list and the AI Overview never answers on its own', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('lister'));
    await openSection(page, 'Lists');
    await expect(page.getByRole('heading', { level: 1, name: 'Lists' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'You do not have any lists yet' })).toBeVisible();
    await page.getByRole('button', { name: 'Create list' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Create a list' });
    await dialog.getByLabel(/List name/).fill('Warm intros');
    await dialog.getByRole('button', { name: 'Create list' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'List "Warm intros" created.' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Lists' }).getByRole('link', { name: 'Warm intros' })).toBeVisible();
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);

    let asked = false;
    page.on('request', (r) => {
      if (r.method() !== 'GET' && r.url().includes('/api/')) asked = true;
    });
    await openSection(page, 'AI Overview');
    await expect(page.getByRole('heading', { level: 1, name: 'What do you want to know?' })).toBeVisible();
    await page.getByRole('button', { name: /How many people replied/ }).click();
    await expect(page.getByRole('region', { name: 'Your questions' })).toContainText(
      'AI Overview is not connected yet',
    );
    await expect(page.getByRole('region', { name: 'Your questions' })).toContainText('No answer was generated');
    // Nothing was sent anywhere: no request that changes or asks for anything.
    expect(asked).toBe(false);
    await expectAccessible(page);
  });

  test('the phone drawer opens, navigates and closes @phone-only', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('drawer'));
    const open = page.getByRole('button', { name: 'Open navigation' });
    await expect(open).toBeVisible();
    await open.click();
    const nav = page.getByRole('navigation', { name: 'Workspace sections' });
    await expect(nav).toBeVisible();
    await expectAccessible(page);
    await page.keyboard.press('Escape');
    await expect(nav).toBeHidden();
    await open.click();
    await nav.getByRole('link', { name: 'Campaigns', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Campaigns' })).toBeVisible();
    await expect(nav).toBeHidden();
    await expectNoHorizontalScroll(page);
  });
});
