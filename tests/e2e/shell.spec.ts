/**
 * The redesigned application shell against the production build: the
 * collapsible sidebar (control under the workspace switcher, the [ shortcut,
 * folding groups, remembered state), the top-right utilities in order (theme,
 * recycle bin, activity, notifications, credits, profile), the theme menu and
 * its persistence, the emergency stop (profile menu while nothing is sending,
 * the top bar while sending is active, never both), the phone drawer, the Lists
 * page and the AI Overview preview that never answers on its own. Synthetic
 * accounts only.
 */
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, openAccountMenu, openSection, settle, signInAs, test } from './fixtures.ts';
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
    // The [ key toggles it too, never while typing.
    await page.locator('body').press('[');
    await expect(sidebar).toHaveAttribute('data-collapsed', 'true');
    await page.locator('body').press('[');
    await expect(sidebar).not.toHaveAttribute('data-collapsed', 'true');

    // A group folds away and stays folded after a reload; its links leave the tab order.
    const group = page.getByRole('button', { name: 'Manage leads' });
    await expect(group).toHaveAttribute('aria-expanded', 'true');
    await group.click();
    await expect(group).toHaveAttribute('aria-expanded', 'false');
    await expect(
      page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('link', { name: 'Leads' }),
    ).toBeHidden();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Manage leads' })).toHaveAttribute('aria-expanded', 'false');
    await page.getByRole('button', { name: 'Manage leads' }).click();
    await expect(
      page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('link', { name: 'Leads' }),
    ).toBeVisible();
  });

  test('top-right utilities, notifications menu and profile menu', async ({ page, google }) => {
    const person = syntheticIdentity('util');
    await signInAs(page, google, person);
    await expect(page.getByRole('heading', { level: 1, name: "Util's workspace" })).toBeVisible();
    const bar = page.locator('.topbar__utilities');
    const names = await bar
      .locator(':scope > a, :scope > .utility > button')
      .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? el.textContent.trim()));
    expect(names[0]).toMatch(/^Theme: /);
    expect(names[1]).toBe('Recycle Bin');
    expect(names[2]).toBe('Activity');
    expect(names[3]).toMatch(/^Notifications/);
    expect(names.at(-1)).toMatch(/account and sign out$/);
    // The credit balance sits beside the avatar, outside the menu, as a status (its page was removed).
    await expect(bar.locator('.credit-chip')).toContainText('credits left for AI drafting');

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
    await expect(menu.getByRole('link', { name: 'Credits and purchases' })).toHaveCount(0);
    await expect(menu.getByRole('link', { name: 'Help and support' })).toBeVisible();
    await expect(menu.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await expectAccessible(page);

    // The theme lives in the top bar now, not in the profile menu.
    await expect(menu.getByText('Appearance')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Dark applies, is remembered across a reload, and System follows the device again.
    const theme = page.getByRole('button', { name: /^Theme: / });
    await theme.click();
    await page.getByRole('region', { name: 'Theme' }).getByRole('button', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect(page.getByRole('button', { name: 'Theme: Dark' })).toBeVisible();
    await expectAccessible(page);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.getByRole('button', { name: /^Theme: / }).click();
    await page.getByRole('region', { name: 'Theme' }).getByRole('button', { name: 'System' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await page.reload();
    await expect(page.getByRole('button', { name: 'Theme: System (dark)' })).toBeVisible();
    await page.emulateMedia({ colorScheme: 'light' });
  });

  test('the theme menu works signed out too', async ({ page }) => {
    await page.goto('/sign-in');
    await page.getByRole('button', { name: /^Theme: / }).click();
    await page.getByRole('region', { name: 'Theme' }).getByRole('button', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
  });

  test('the emergency stop is in the profile menu while nothing is sending, and in the top bar while sending is active', async ({
    page,
    google,
  }) => {
    await signInAs(page, google, syntheticIdentity('halt'));
    const bar = page.locator('.topbar');
    const menu = page.getByRole('region', { name: 'Account' });
    const dialog = page.getByRole('dialog', { name: 'Stop all sending in this workspace?' });
    // Nothing is waiting or being sent: one stop, in the profile menu.
    await openAccountMenu(page);
    await expect(menu.getByRole('button', { name: 'Emergency stop' })).toBeVisible();
    await expect(bar.locator('.topbar__stop').getByRole('button', { name: 'Emergency stop' })).toHaveCount(0);
    await menu.getByRole('button', { name: 'Emergency stop' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();

    // While messages are scheduled (the server's answer, stood in for here), the stop moves to the top bar
    // and leaves the menu. Only the read of the overview is changed; the stop itself goes to the server.
    await page.route('**/api/v1/workspaces/*/sending', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as { counts: Record<string, number> };
      body.counts.scheduled = 3;
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    const stop = bar.locator('.topbar__stop').getByRole('button', { name: 'Emergency stop' });
    await expect(stop).toBeVisible();
    await openAccountMenu(page);
    await expect(menu.getByRole('button', { name: 'Emergency stop' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.unroute('**/api/v1/workspaces/*/sending');

    await stop.click();
    await dialog.getByRole('button', { name: 'Stop sending now' }).click();
    await expect(page.getByText('Emergency stop is on.')).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Sending stopped' })).toBeVisible();
    await expectNoHorizontalScroll(page);
  });

  test.describe('with the sending overview unavailable', () => {
    test.use({ expectedFailures: { urls: [/\/api\/v1\/workspaces\/[^/]+\/sending$/] } });

    test('the emergency stop is still offered and its own answer confirms it', async ({ page, google }) => {
      await signInAs(page, google, syntheticIdentity('outage'));
      await settle(page);
      // The read of the overview fails from the first load; the stop itself reaches the server.
      await page.route('**/api/v1/workspaces/*/sending', (route) =>
        route.request().method() === 'GET' ? route.fulfill({ status: 500, json: { error: {} } }) : route.fallback(),
      );
      await page.reload();
      const stop = page.locator('.topbar__stop').getByRole('button', { name: 'Emergency stop' });
      await expect(stop).toBeVisible();
      await stop.click();
      const dialog = page.getByRole('dialog', { name: 'Stop all sending in this workspace?' });
      await expect(dialog).toContainText('The sending status could not be loaded');
      await dialog.getByRole('button', { name: 'Stop sending now' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Sending stopped' })).toBeVisible();
      await expectNoHorizontalScroll(page);
    });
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
    // The list's own link; the row's import button is named "Import a file into Warm intros".
    const listsRegion = page.getByRole('region', { name: 'Lists' });
    await expect(listsRegion.getByRole('link', { name: 'Warm intros', exact: true })).toBeVisible();
    await expect(listsRegion.getByRole('link', { name: 'Import a file into Warm intros' })).toBeVisible();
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
