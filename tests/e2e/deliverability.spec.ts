/**
 * Deliverability in the browser (S04 2.07, S06 2.04) against the production
 * build: the page renders its header, navigation and empty state with no
 * mailbox connected and sending off, then with a connected simulated mailbox,
 * and the manual placement test page explains that sending is off. If the
 * app's script never starts, the page says so instead of staying blank. S10:
 * Gmail Postmaster Tools connects through the local Google double, shows
 * dated statistics and disconnects. Synthetic accounts only.
 */
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, signInAs, test, openSection } from './fixtures.ts';
import { connectThroughUi, openMailboxes, unique } from './mail-helpers.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const BOOT_FAILURE = 'ColdOutbox did not finish loading.';
const POSTMASTER_SIM = process.env.COLDOUTBOX_E2E_POSTMASTER_SIMULATOR ?? '';

async function postmasterControl(path: string, body: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${POSTMASTER_SIM}/__control/${path}`, { method: 'POST', body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`postmaster simulator control ${path} failed: ${String(res.status)}`);
}

test.describe('deliverability', () => {
  test('renders with and without mailboxes, and placement tests explain that sending is off', async ({
    page,
    google,
  }) => {
    await signInAs(page, google, syntheticIdentity('deliver'));
    await openSection(page, 'Deliverability');
    await expect(page.getByRole('heading', { level: 1, name: 'Deliverability' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Account and sign out' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'No sending domains yet.' })).toBeVisible();
    await expect(page.getByText(BOOT_FAILURE)).toBeHidden();
    await expectAccessible(page);

    // A full load of the deep link renders the same page.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Deliverability' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Account and sign out' })).toBeVisible();

    await openMailboxes(page);
    await connectThroughUi(page, 'google', unique('deliver', 'eta.test'));
    await openSection(page, 'Deliverability');
    await expect(page.getByRole('heading', { level: 1, name: 'Deliverability' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 3, name: 'eta.test' }).first()).toBeVisible({ timeout: 20_000 });
    await expectAccessible(page);

    await page.getByRole('link', { name: 'Manual placement tests' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Manual placement tests' })).toBeVisible();
    await expect(page.getByText('Sending is turned off on this server, so no test can be sent.')).toBeVisible();
    await expectAccessible(page);
  });
});

test.describe('SPF lookups', () => {
  test('shows the lookups used, and a record that goes over the limit for other senders', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('spf'));
    await openMailboxes(page);
    await connectThroughUi(page, 'google', unique('spf', 'iota.test'));
    await connectThroughUi(page, 'google', unique('spf', 'spfdeep.test'));
    await openSection(page, 'Deliverability');
    const card = (domain: string) => page.getByRole('list', { name: `DNS records of ${domain}` });

    const simple = card('iota.test');
    await expect(simple.getByText('DNS lookups: 2 of 10, 8 spare.')).toBeVisible({ timeout: 20_000 });
    await expect(simple.getByText('Google Workspace: matched after 1 lookup.')).toBeVisible();

    const deep = card('spfdeep.test');
    await expect(deep.getByText('DNS lookups: 11 of 10, 1 over the limit.')).toBeVisible({ timeout: 20_000 });
    await expect(deep.getByText('Potential problem')).toBeVisible();
    await expect(deep.getByText('Google Workspace: matched after 1 lookup.')).toBeVisible();
    await deep.getByText('Where the lookups go', { exact: true }).click();
    await expect(deep.getByText('include:s10.spfdeep.test', { exact: true })).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expectAccessible(page);
    await page.screenshot({ path: 'test-results/deliverability/spf.png', fullPage: true });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expectAccessible(page);
    await page.screenshot({ path: 'test-results/deliverability/spf-dark.png', fullPage: true });
  });
});

test.describe('Gmail Postmaster Tools', () => {
  test('connects read-only, shows dated statistics with gaps, and disconnects', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('postmaster'));
    await openMailboxes(page);
    const box = unique('pm', 'theta.test');
    await connectThroughUi(page, 'google', box);
    const account = unique('verifier', 'theta.test');
    await postmasterControl('account', { email: account, domains: ['theta.test'] });
    await postmasterControl('demo', { domain: 'theta.test', days: 120 });

    await openSection(page, 'Deliverability');
    const section = page.locator('#postmaster');
    await expect(section.getByRole('heading', { level: 2, name: 'Gmail Postmaster Tools' })).toBeVisible();
    await expect(section.getByText('ColdOutbox asks only to read Postmaster Tools statistics.')).toBeVisible();
    await expectAccessible(page);

    await section.getByRole('button', { name: 'Connect Postmaster Tools' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Simulated Google consent' })).toBeVisible();
    await page.getByRole('button', { name: `Continue as ${account}` }).click();
    await expect(page.getByText('Postmaster Tools is connected.')).toBeVisible();
    await expect(page).not.toHaveURL(/postmaster=/);
    await expect(section.getByText(account)).toBeVisible();
    // The worker reads Google (the double) and the charts appear with their dates.
    await expect(section.getByRole('heading', { level: 3, name: 'User-reported spam rate' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(section.getByText(/days with data/)).toBeVisible();
    await expect(section.getByRole('table', { name: /Delivery error rates by reason/ })).toBeAttached();
    await section.getByLabel('Period').selectOption('7');
    await expect(section.getByText(/of 7/)).toBeVisible();
    await expectAccessible(page);

    await section.getByRole('button', { name: 'Disconnect' }).click();
    const dialog = page.getByRole('dialog', { name: 'Disconnect Postmaster Tools?' });
    await dialog.getByRole('button', { name: 'Disconnect' }).click();
    await expect(section.getByRole('button', { name: 'Connect Postmaster Tools' })).toBeVisible();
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
