/**
 * Two people in two separate browser profiles: invitation by private link,
 * explicit acceptance, workspace switching, role change, removal and the
 * wrong-account case. Production build, synthetic identities only.
 */
import type { Page } from '@playwright/test';
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import {
  expect,
  openProfile,
  openSection,
  settle,
  signInAs,
  switchWorkspace,
  test,
  workspaceSwitcher,
  type FakeGoogle,
} from './fixtures.ts';
import { syntheticIdentity, type SyntheticIdentity } from '../support/fake-google.ts';

/** Requests that are refused on purpose once access is gone. */
const NO_ACCESS = [/\/api\/v1\/workspaces\/[0-9a-f-]{36}(\/[a-z-]+)?$/, /\/api\/v1\/invitations\/preview$/];

async function createInvitation(page: Page, email: string, role: 'Operator' | 'Reviewer' | 'Viewer') {
  await openSection(page, 'Team');
  await expect(page.getByRole('heading', { level: 1, name: 'Team' })).toBeVisible();
  await page.getByRole('button', { name: 'Invite member' }).click();
  const dialog = page.getByRole('dialog', { name: 'Invite member' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Google account email').fill(email);
  await dialog.getByLabel('Role', { exact: true }).selectOption({ label: role });
  await dialog.getByRole('button', { name: 'Create invitation link' }).click();
  const link = dialog.getByLabel('Invitation link');
  await expect(link).toHaveValue(/\/invite#[A-Za-z0-9_-]{43}$/);
  const value = await link.inputValue();
  // The link is shown once; closing the dialog returns to the team lists.
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
  return value;
}

async function signInFromInvitation(page: Page, google: FakeGoogle, who: SyntheticIdentity, link: string) {
  google.as(who);
  await page.goto(link);
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to see your invitation' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue with Google' }).click();
}

test.describe('teams across two browser profiles', () => {
  test('invite, accept, switch, change role and remove', async ({ page, google, browser, baseURL, problems }) => {
    const owner = syntheticIdentity('owner');
    const guest = syntheticIdentity('guest');
    await signInAs(page, google, owner);
    await expect(page.getByRole('heading', { level: 1, name: "Owner's workspace" })).toBeVisible();
    const link = await createInvitation(page, guest.email, 'Operator');
    await expect(page.getByRole('list', { name: 'Invitations' })).toContainText(guest.email);
    await expect(page.getByRole('list', { name: 'Invitations' })).toContainText('Waiting');
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);

    const second = await openProfile(browser, baseURL ?? '', problems, NO_ACCESS);
    try {
      const g = second.page;
      // A new account that arrives through the link chooses before any workspace is created.
      await signInFromInvitation(g, second.google, guest, link);
      await expect(g.getByRole('heading', { level: 1, name: "Join Owner's workspace?" })).toBeVisible();
      await expect(g.getByText('Owner Example invited you as Operator.')).toBeVisible();
      await expectAccessible(g);
      await g.getByRole('button', { name: "Join Owner's workspace" }).click();
      await expect(g.getByRole('heading', { level: 1, name: "Owner's workspace" })).toBeVisible();
      await expect(g).toHaveURL(/\/w\/[0-9a-f-]{36}$/);
      await expect(g.getByText('You are an Operator here.')).toBeVisible();
      // Only the joined workspace: no private one was created.
      const menu = g.getByRole('button', { name: 'Open navigation' });
      if (await menu.isVisible()) await menu.click();
      await workspaceSwitcher(g).click();
      await expect(g.getByRole('list', { name: 'Your workspaces' }).getByRole('listitem')).toHaveCount(1);
      await g.keyboard.press('Escape');

      // The link works once.
      await g.goto(link);
      await expect(g.getByRole('heading', { level: 1, name: 'This invitation has already been used.' })).toBeVisible();

      // The owner sees the new member and makes them a Viewer.
      await settle(page);
      await page.reload();
      const members = page.getByRole('list', { name: 'Members' });
      await expect(members.getByRole('listitem')).toHaveCount(2);
      // Choosing an option changes nothing until Save.
      await page.getByLabel('Role for Guest Example').selectOption({ label: 'Viewer' });
      await page.getByRole('button', { name: 'Save role for Guest Example' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Guest Example is now Viewer.' })).toBeAttached();

      await g.goto(link.replace(/\/invite#.*/, '/'));
      await expect(g.getByText('You are a Viewer here.')).toBeVisible();
      await openSection(g, 'Team');
      await expect(g.getByRole('heading', { level: 1, name: 'Team' })).toBeVisible();
      await expect(g.getByRole('button', { name: 'Invite member' })).toHaveCount(0);
      await expect(g.getByRole('button', { name: 'Create invitation link' })).toHaveCount(0);
      await expect(g.getByLabel(/Role for/)).toHaveCount(0);
      await expectAccessible(g);

      // Removal takes effect in the guest's open session.
      await page.getByRole('button', { name: 'Remove Guest Example' }).click();
      const dialog = page.getByRole('dialog', { name: 'Remove Guest Example?' });
      await expect(dialog).toBeVisible();
      await expectAccessible(page);
      await dialog.getByRole('button', { name: 'Remove member' }).click();
      await expect(dialog).toBeHidden();
      await expect(members.getByRole('listitem')).toHaveCount(1);

      await settle(g);
      await g.reload();
      await expect(
        g.getByRole('heading', { level: 1, name: 'You no longer have access to this workspace.' }),
      ).toBeVisible();
      // Nothing from the owner's workspace remains on screen, including the workspace switcher.
      await expect(g.getByText("Owner's workspace")).toHaveCount(0);
      await expect(g.getByText('Owner Example')).toHaveCount(0);
    } finally {
      await second.context.close();
    }
  });

  test('switches between workspaces and shows only the chosen one', async ({
    page,
    google,
    browser,
    baseURL,
    problems,
  }) => {
    const owner = syntheticIdentity('wanda');
    const member = syntheticIdentity('xavier');
    const other = await openProfile(browser, baseURL ?? '', problems);
    try {
      await signInAs(other.page, other.google, member);
      await expect(other.page.getByRole('heading', { level: 1, name: "Xavier's workspace" })).toBeVisible();

      await signInAs(page, google, owner);
      const link = await createInvitation(page, member.email, 'Reviewer');
      await other.page.goto(link);
      await other.page.getByRole('button', { name: "Join Wanda's workspace" }).click();
      await expect(other.page.getByRole('heading', { level: 1, name: "Wanda's workspace" })).toBeVisible();

      await switchWorkspace(other.page, "Xavier's workspace");
      await expect(other.page.getByRole('heading', { level: 1, name: "Xavier's workspace" })).toBeVisible();
      await expect(other.page.getByText('You are an Owner here.')).toBeVisible();
      await switchWorkspace(other.page, "Wanda's workspace");
      await expect(other.page.getByRole('heading', { level: 1, name: "Wanda's workspace" })).toBeVisible();
      await expect(other.page.getByText('You are a Reviewer here.')).toBeVisible();
    } finally {
      await other.context.close();
    }
  });

  test('explains a link opened with the wrong account', async ({ page, google, browser, baseURL, problems }) => {
    const owner = syntheticIdentity('yara');
    await signInAs(page, google, owner);
    const link = await createInvitation(page, 'intended.person@example.com', 'Viewer');

    const wrong = await openProfile(browser, baseURL ?? '', problems, NO_ACCESS);
    try {
      await signInFromInvitation(wrong.page, wrong.google, syntheticIdentity('zed'), link);
      await expect(
        wrong.page.getByRole('heading', { level: 1, name: 'This invitation is for another Google account.' }),
      ).toBeVisible();
      await expect(wrong.page.getByText('i•••@example.com')).toBeVisible();
      await expectAccessible(wrong.page);
      await expectNoHorizontalScroll(wrong.page);
      await wrong.page.getByRole('button', { name: 'Sign out and switch account' }).click();
      await expect(wrong.page.getByRole('heading', { level: 1, name: 'Sign in to see your invitation' })).toBeVisible();
      await expect(wrong.page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    } finally {
      await wrong.context.close();
    }
  });
});

test.describe('the last owner', () => {
  // The server refuses with 409 on purpose; the browser logs that answer.
  test.use({ expectedFailures: { urls: [/\/api\/v1\/workspaces\/[0-9a-f-]{36}\/members\/[0-9a-f-]{36}$/] } });

  test('cannot leave, and the reason is shown', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('last'));
    await openSection(page, 'Team');
    await page.getByRole('button', { name: 'Leave' }).click();
    const dialog = page.getByRole('dialog', { name: /Leave/ });
    await dialog.getByRole('button', { name: 'Leave workspace' }).click();
    await expect(dialog.getByRole('alert')).toContainText('A workspace needs at least one owner.');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });
});
