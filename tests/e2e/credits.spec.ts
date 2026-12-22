/**
 * S08 screens in the browser against the production build, with the hosted
 * trial, hosted AI and purchases at their defaults (off): Writing and AI has
 * a Credits and purchases screen under the same tab, which says the trial
 * and checkout are not offered, shows empty balances and history, and keeps
 * manual writing free. Synthetic accounts only.
 */
import { expectAccessible } from './a11y.ts';
import { expect, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

test.describe('credits and purchases with everything off', () => {
  test('the screen renders its empty states under Writing and AI', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('credits'));
    const nav = page.getByRole('navigation', { name: 'Workspace sections' });
    await nav.getByRole('link', { name: 'Writing and AI', exact: true }).click();
    await page
      .getByRole('navigation', { name: 'Writing and AI' })
      .getByRole('link', { name: 'Credits and purchases' })
      .click();
    await expect(page.getByRole('heading', { level: 1, name: 'Credits and purchases' })).toBeVisible();
    await expect(page.getByText('The free trial is not offered on this server')).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Purchased drafting units' })).toBeVisible();
    await expect(page.getByText(/Purchases are not offered on this server/)).toBeVisible();
    await expect(page.getByText('No purchases yet.')).toBeVisible();
    await expect(page.getByText('No units have been added or used yet.')).toBeVisible();
    await expectAccessible(page);
  });
});
