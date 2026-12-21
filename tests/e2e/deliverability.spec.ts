/**
 * Deliverability in the browser (S04 2.07, S06 2.04) against the production
 * build: the page renders its header, navigation and empty state with no
 * mailbox connected and sending off, then with a connected simulated mailbox,
 * and the manual placement test page explains that sending is off. If the
 * app's script never starts, the page says so instead of staying blank.
 * Synthetic accounts only.
 */
import { expectAccessible } from './a11y.ts';
import { expect, signInAs, test } from './fixtures.ts';
import { connectThroughUi, openMailboxes, unique } from './mail-helpers.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const BOOT_FAILURE = 'ColdOutbox did not finish loading.';

test.describe('deliverability', () => {
  test('renders with and without mailboxes, and placement tests explain that sending is off', async ({
    page,
    google,
  }) => {
    await signInAs(page, google, syntheticIdentity('deliver'));
    await page.getByRole('link', { name: 'Deliverability', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Deliverability' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Workspace sections' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'No sending domains yet.' })).toBeVisible();
    await expect(page.getByText(BOOT_FAILURE)).toBeHidden();
    await expectAccessible(page);

    // A full load of the deep link renders the same page.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Deliverability' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Workspace sections' })).toBeVisible();

    await openMailboxes(page);
    await connectThroughUi(page, 'google', unique('deliver', 'eta.test'));
    await page.getByRole('link', { name: 'Deliverability', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Deliverability' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 3, name: 'eta.test' }).first()).toBeVisible({ timeout: 20_000 });
    await expectAccessible(page);

    await page.getByRole('link', { name: 'Manual placement tests' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Manual placement tests' })).toBeVisible();
    await expect(page.getByText('Sending is turned off on this server, so no test can be sent.')).toBeVisible();
    await expectAccessible(page);
  });
});

test.describe('deliverability when the app script fails', () => {
  test.use({ expectedFailures: { urls: [/\/assets\/[^/]+\.js$/] } });

  test('says the app did not load, instead of a blank page', async ({ page }) => {
    await page.route('**/assets/*.js', (route) => route.abort());
    await page.goto('/w/00000000-0000-4000-8000-000000000000/deliverability');
    await expect(page.getByRole('heading', { level: 1, name: BOOT_FAILURE })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Reload the page to try again.')).toBeVisible();
  });
});
