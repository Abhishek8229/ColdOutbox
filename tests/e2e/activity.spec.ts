/**
 * Activity history (1.57) in the browser: who did what, when and why, with the
 * request ID, readable by owners and operators only.
 */
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, openProfile, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

test.describe('activity history', () => {
  test('shows each change with actor, time, reason, record and request ID', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('hana'));
    await expect(page.getByRole('heading', { level: 2, name: 'Recent activity' })).toBeVisible();
    await expect(page.getByText('Workspace created by Hana Example')).toBeVisible();

    await page.getByRole('link', { name: 'Team', exact: true }).click();
    await page.getByLabel('Google account email').fill('new.person@example.com');
    await page.getByRole('button', { name: 'Create invitation link' }).click();
    await expect(page.getByLabel('Invitation link')).toBeVisible();

    await page.getByRole('link', { name: 'Activity', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Activity' })).toBeVisible();
    const items = page.getByRole('list', { name: 'Activity, newest first' }).getByRole('listitem');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText('Invitation created');
    await expect(items.nth(0)).toContainText('by Hana Example');
    await expect(items.nth(0)).toContainText('Invited by private link as Operator.');
    await expect(items.nth(0)).toContainText(/Request ID\s*[0-9a-f-]{36}/);
    await expect(items.nth(1)).toContainText('Workspace created');
    // The history never shows the invited address or the link.
    await expect(page.getByRole('list', { name: 'Activity, newest first' })).not.toContainText('@');
    await expect(page.getByRole('list', { name: 'Activity, newest first' })).not.toContainText('/invite#');
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
  });

  test('is hidden from a viewer, and refused if opened directly', async ({
    page,
    google,
    browser,
    baseURL,
    problems,
  }) => {
    const viewer = syntheticIdentity('ivan');
    await signInAs(page, google, syntheticIdentity('jade'));
    await page.getByRole('link', { name: 'Team', exact: true }).click();
    await page.getByLabel('Google account email').fill(viewer.email);
    await page.getByLabel('Role', { exact: true }).selectOption({ label: 'Viewer' });
    await page.getByRole('button', { name: 'Create invitation link' }).click();
    const link = await page.getByLabel('Invitation link').inputValue();

    const second = await openProfile(browser, baseURL ?? '', problems, [
      /\/api\/v1\/workspaces\/[0-9a-f-]{36}\/activity/,
    ]);
    try {
      second.google.as(viewer);
      await second.page.goto(link);
      await second.page.getByRole('button', { name: 'Continue with Google' }).click();
      await second.page.getByRole('button', { name: "Join Jade's workspace" }).click();
      await expect(second.page.getByText('You are a Viewer here.')).toBeVisible();
      await expect(second.page.getByRole('link', { name: 'Activity', exact: true })).toHaveCount(0);
      await expect(second.page.getByRole('heading', { name: 'Recent activity' })).toHaveCount(0);

      await second.page.goto(`${new URL(second.page.url()).pathname}/activity`);
      await expect(second.page.getByRole('alert')).toContainText('Your role in this workspace does not include');
      await expectAccessible(second.page);
    } finally {
      await second.context.close();
    }
  });

  test('can be reached and read with the keyboard @desktop-only', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('kai'));
    await expect(page.getByRole('link', { name: 'Activity', exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Activity', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Activity' })).toBeVisible();
    // Focus moves to the new page's main region after navigation.
    await expect(page.locator('main')).toBeFocused();
  });
});
