/**
 * Continue with Google, private workspaces and sessions in a real browser
 * against the production build. Google is replaced by a local stand-in; the
 * server verifies every token with Google's library and the test keys.
 */
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import {
  createInvitation,
  expect,
  openProfile,
  openSection,
  settle,
  signInAs,
  signOutFromMenu,
  test,
} from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

test.describe('the public page', () => {
  test('introduces ColdOutbox with the product and leads to sign-in', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle('ColdOutbox: cold email made simple');
    await expect(page.getByRole('heading', { level: 1, name: 'Cold email made simple.' })).toBeVisible();
    await expect(page.getByText('Built for inboxes. Almost free.')).toBeVisible();
    // The product preview switches views with its tabs.
    const views = page.getByRole('tablist', { name: 'Product views' });
    await views.getByRole('tab', { name: 'Inbox' }).click();
    await expect(page.getByRole('tabpanel')).toContainText('Follow-ups for Priya were cancelled');
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
    await page.getByRole('link', { name: 'Start free with Google' }).first().click();
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  });
});

test.describe('sign-in screen', () => {
  test('explains what signing in means and offers only Google', async ({ page }) => {
    await page.goto('/sign-in');
    await expect(page).toHaveTitle('Sign in · ColdOutbox');
    await expect(page.getByRole('heading', { level: 1, name: 'Sign in to ColdOutbox' })).toBeVisible();
    await expect(page.getByText('Signing in gives no access to your email.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
  });

  test('keeps credentials out of browser storage', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('storage'));
    await expect(page.getByRole('heading', { level: 1, name: "Storage's workspace" })).toBeVisible();
    const stored = await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }));
    expect(stored).toEqual({ local: 0, session: 0 });
    // The session cookie is HttpOnly, so page scripts cannot read it.
    expect(await page.evaluate(() => document.cookie)).toBe('');
    const cookies = await page.context().cookies();
    const session = cookies.find((c) => c.name === 'co_session');
    expect(session).toMatchObject({ httpOnly: true, sameSite: 'Strict' });
  });
});

test.describe('signing in', () => {
  test('creates a private workspace on first sign-in, resumes it after a refresh and signs out', async ({
    page,
    google,
  }) => {
    const ada = syntheticIdentity('ada');
    await signInAs(page, google, ada);
    await expect(page).toHaveURL(/\/w\/[0-9a-f-]{36}$/);
    const home = page.url();
    await expect(page.getByRole('heading', { level: 1, name: "Ada's workspace" })).toBeVisible();
    await expect(page.getByText('You are an Owner here.')).toBeVisible();
    await expect(page.getByText('1 member')).toBeVisible();
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);

    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: "Ada's workspace" })).toBeVisible();

    await openSection(page, 'Team');
    await expect(page.getByRole('heading', { level: 1, name: 'Team' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Members' }).getByRole('listitem')).toHaveCount(1);
    await expect(page.getByRole('list', { name: 'Members' }).getByText(ada.email)).toBeVisible();
    await expectAccessible(page);

    await signOutFromMenu(page);
    await expect(page.getByText('You signed out.')).toBeVisible();
    // The button appears once a fresh sign-in attempt is prepared; leaving earlier would abort that request.
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();

    // Going back to the workspace URL shows sign-in, not cached workspace data.
    await page.goto(home);
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByText("Ada's workspace")).toHaveCount(0);

    // Signing in again resumes the same workspace.
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page).toHaveURL(home);
  });

  test('recovers from a cancelled sign-in', async ({ page, google }) => {
    google.as(syntheticIdentity('cancel'));
    google.mode('cancel');
    await page.goto('/sign-in');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);

    google.mode('sign-in');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { level: 1, name: "Cancel's workspace" })).toBeVisible();
  });
});

test.describe('a refused sign-in', () => {
  // The server answers 401 on purpose; the browser logs that answer as a console error.
  test.use({ expectedFailures: { urls: [/\/api\/v1\/auth\/google\/session$/] } });

  test('is explained and the person can try again', async ({ page, google }) => {
    google.as(syntheticIdentity('retry'));
    google.mode('wrong-audience');
    await page.goto('/sign-in');
    const refused = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/google/session'));
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    expect((await refused).status()).toBe(401);
    await expect(page.getByRole('alert')).toContainText('Google sign-in could not be confirmed.');

    google.mode('sign-in');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { level: 1, name: "Retry's workspace" })).toBeVisible();
  });
});

test.describe('sessions across tabs and people', () => {
  test('signs out every tab of the profile and clears what they showed', async ({ page, google, context }) => {
    await signInAs(page, google, syntheticIdentity('tabs'));
    await expect(page.getByRole('heading', { level: 1, name: "Tabs' workspace" })).toBeVisible();

    const second = await context.newPage();
    await second.goto(page.url());
    await expect(second.getByRole('heading', { level: 1, name: "Tabs' workspace" })).toBeVisible();
    await signOutFromMenu(second);
    await expect(second.getByText('You signed out.')).toBeVisible();
    await expect(second.getByRole('button', { name: 'Continue with Google' })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByText("Tabs' workspace")).toHaveCount(0);

    // Both tabs now show sign-in, each with its own attempt. Signing in from the tab that prepared first still works.
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { level: 1, name: "Tabs' workspace" })).toBeVisible();
    await second.close();
  });

  test('keeps two people in separate private workspaces', async ({ page, google, browser, baseURL, problems }) => {
    await signInAs(page, google, syntheticIdentity('ann'));
    await expect(page.getByRole('heading', { level: 1, name: "Ann's workspace" })).toBeVisible();
    const annHome = page.url();

    // Ben's direct request for Ann's workspace is answered 404 on purpose.
    const other = await openProfile(browser, baseURL ?? '', problems, [/\/api\/v1\/workspaces\/[0-9a-f-]{36}$/]);
    try {
      await signInAs(other.page, other.google, syntheticIdentity('ben'));
      await expect(other.page.getByRole('heading', { level: 1, name: "Ben's workspace" })).toBeVisible();
      // Let Ben's home finish loading first: leaving mid-request would cancel it, which is not what this tests.
      await other.page.waitForLoadState('networkidle');
      // Ben opens Ann's workspace URL directly.
      await settle(other.page);
      await other.page.goto(annHome);
      await expect(
        other.page.getByRole('heading', { level: 1, name: 'You no longer have access to this workspace.' }),
      ).toBeVisible();
      await expectAccessible(other.page);
      await expect(other.page.getByText("Ann's workspace")).toHaveCount(0);
    } finally {
      await other.context.close();
    }
  });
});

test.describe('keyboard', () => {
  test('reaches sign-in and the workspace controls with visible focus @desktop-only', async ({ page, google }) => {
    google.as(syntheticIdentity('keys'));
    await page.goto('/sign-in');
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to sign-in' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'ColdOutbox home' })).toBeFocused();
    await page.keyboard.press('Tab');
    // The appearance menu sits beside the wordmark, before the sign-in button.
    await expect(page.getByRole('button', { name: /^Theme: / })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: "Keys' workspace" })).toBeVisible();

    const stops: string[] = [];
    await page.locator('body').focus();
    // Every workspace section in the sidebar: Tab until Team, bounded by the sidebar's controls plus the skip link.
    const bound = (await page.locator('#app-sidebar a, #app-sidebar button').count()) + 1;
    for (let i = 0; i < bound && !stops.includes('Team'); i += 1) {
      await page.keyboard.press('Tab');
      const focused = page.locator(':focus');
      stops.push((await focused.getAttribute('aria-label')) ?? (await focused.textContent())?.trim() ?? '');
      expect(await focused.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
    }
    expect(stops.slice(0, 2)).toEqual(['Skip to content', 'ColdOutbox home']);
    expect(stops[2]).toContain("Keys' workspace");
    expect(stops).toContain('Home');
    expect(stops).toContain('Leads');
    expect(stops).toContain('Imports');
    expect(stops).toContain('Mailboxes');
    expect(stops).toContain('Team');
  });
});
test.describe('a sign-out that does not reach the server', () => {
  test.use({ expectedFailures: { urls: [/\/api\/v1\/session\/logout$/] } });

  test('says so and keeps the person signed in, then signs out on retry', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('offline'));
    await expect(page.getByRole('heading', { level: 1, name: "Offline's workspace" })).toBeVisible();
    let down = true;
    await page.route('**/api/v1/session/logout', (route) => (down ? route.abort('failed') : route.fallback()));
    await signOutFromMenu(page);
    await expect(page.getByRole('alert')).toContainText('Sign-out did not finish');
    await expect(page.getByRole('heading', { level: 1, name: "Offline's workspace" })).toBeVisible();

    down = false;
    await page.getByRole('region', { name: 'Account' }).getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByText('You signed out.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  });
});

test.describe('no workspace yet', () => {
  test('a new account from an invitation can create its own workspace instead', async ({
    page,
    google,
    browser,
    baseURL,
    problems,
  }) => {
    const newcomer = syntheticIdentity('newcomer');
    await signInAs(page, google, syntheticIdentity('host'));
    const link = await createInvitation(page, newcomer.email);

    const other = await openProfile(browser, baseURL ?? '', problems);
    try {
      other.google.as(newcomer);
      await other.page.goto(link);
      await other.page.getByRole('button', { name: 'Continue with Google' }).click();
      await expect(other.page.getByRole('button', { name: "Join Host's workspace" })).toBeVisible();
      // Leaving the choice for later: the start page offers a private workspace, nothing is created yet.
      await other.page.goto('/');
      await expect(
        other.page.getByRole('heading', { level: 1, name: 'You are not in any workspace yet.' }),
      ).toBeVisible();
      await expectAccessible(other.page);
      await expectNoHorizontalScroll(other.page);
      await other.page.getByRole('button', { name: 'Create my private workspace' }).click();
      await expect(other.page.getByRole('heading', { level: 1, name: "Newcomer's workspace" })).toBeVisible();
    } finally {
      await other.context.close();
    }
  });
});
