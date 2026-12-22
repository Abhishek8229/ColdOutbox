/**
 * S01 cleanup: renaming a workspace, and plain messages when ColdOutbox is
 * briefly unreachable (for example a proxy's 502 while the server restarts).
 */
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, openAccountMenu, openProfile, openSection, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

test.describe('renaming a workspace', () => {
  test('an owner renames it in place, with validation, and every view follows', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('ruby'));
    await expect(page.getByRole('heading', { level: 1, name: "Ruby's workspace" })).toBeVisible();

    // Workspace settings live in the profile menu.
    await openAccountMenu(page);
    await page.getByRole('region', { name: 'Account' }).getByRole('link', { name: 'Workspace settings' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Workspace settings' })).toBeVisible();
    await page.getByRole('button', { name: 'Rename workspace' }).click();
    const field = page.getByLabel('Workspace name');
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("Ruby's workspace");

    // Empty is refused on the spot, with the reason next to the field.
    await field.fill('   ');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(page.getByRole('alert')).toHaveText('Enter a name for the workspace.');
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);

    // Escape leaves the name as it was.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('main').getByText("Ruby's workspace", { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Rename workspace' }).click();
    await page.getByLabel('Workspace name').fill('  Ruby   Job Search ');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(page.getByRole('main').getByText('Ruby Job Search', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Rename workspace' })).toBeFocused();
    await expect(page.locator('.switcher__name')).toHaveText('Ruby Job Search');
    await expect(page).toHaveTitle('Workspace settings · Ruby Job Search · ColdOutbox');

    await page.goto(page.url().replace(/\/settings$/, ''));
    await expect(page.getByRole('heading', { level: 1, name: 'Ruby Job Search' })).toBeVisible();
    await page.getByRole('link', { name: 'Activity', exact: true }).click();
    const latest = page.getByRole('list', { name: 'Activity, newest first' }).getByRole('listitem').first();
    await expect(latest).toContainText('Workspace renamed');
    await expect(latest).toContainText('Renamed from "Ruby\'s workspace" to "Ruby Job Search" by an owner.');
  });

  test('is not offered to a member who is not an owner', async ({ page, google, browser, baseURL, problems }) => {
    const member = syntheticIdentity('sven');
    await signInAs(page, google, syntheticIdentity('tina'));
    await openSection(page, 'Team');
    await page.getByLabel('Google account email').fill(member.email);
    await page.getByRole('button', { name: 'Create invitation link' }).click();
    const link = await page.getByLabel('Invitation link').inputValue();

    const other = await openProfile(browser, baseURL ?? '', problems);
    try {
      other.google.as(member);
      await other.page.goto(link);
      await other.page.getByRole('button', { name: 'Continue with Google' }).click();
      await other.page.getByRole('button', { name: "Join Tina's workspace" }).click();
      await expect(other.page.getByText('You are an Operator here.')).toBeVisible();
      await openAccountMenu(other.page);
      await other.page
        .getByRole('region', { name: 'Account' })
        .getByRole('link', { name: 'Workspace settings' })
        .click();
      await expect(other.page.getByText('Only owners rename the workspace.')).toBeVisible();
      await expect(other.page.getByRole('button', { name: 'Rename workspace' })).toHaveCount(0);
    } finally {
      await other.context.close();
    }
  });
});

test.describe('when ColdOutbox is briefly unreachable', () => {
  // The 502 answers below are simulated on purpose; the browser logs them.
  test.use({
    expectedFailures: { urls: [/\/api\/v1\/auth\/google\/session$/, /\/api\/v1\/workspaces\/[0-9a-f-]{36}$/] },
  });

  test('a sign-in that meets a 502 explains it in words and works on the next try', async ({ page, google }) => {
    google.as(syntheticIdentity('gale'));
    let down = true;
    await page.route('**/api/v1/auth/google/session', (route) =>
      down ? route.fulfill({ status: 502, contentType: 'text/plain', body: '' }) : route.fallback(),
    );
    await page.goto('/sign-in');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Sign-in did not finish.');
    await expect(alert).toContainText('briefly unavailable');
    await expect(alert).not.toContainText('502');
    await expect(alert).not.toContainText('status');
    await expectAccessible(page);

    down = false;
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { level: 1, name: "Gale's workspace" })).toBeVisible();
  });

  test('a workspace that fails to load offers a retry with a plain reason', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('hugo'));
    await expect(page.getByRole('heading', { level: 1, name: "Hugo's workspace" })).toBeVisible();
    // Let the home page finish loading first: a reload would cancel its requests, which is not what this tests.
    await page.waitForLoadState('networkidle');
    let down = true;
    await page.route(/\/api\/v1\/workspaces\/[0-9a-f-]{36}$/, (route) =>
      down && route.request().method() === 'GET'
        ? route.fulfill({ status: 502, contentType: 'text/plain', body: '' })
        : route.fallback(),
    );
    await page.reload();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('briefly unavailable');
    await expect(alert).not.toContainText('502');
    await expectNoHorizontalScroll(page);

    down = false;
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { level: 1, name: "Hugo's workspace" })).toBeVisible();
  });
});
