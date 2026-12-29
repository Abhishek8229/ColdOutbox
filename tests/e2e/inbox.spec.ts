/**
 * The read-only unified inbox and lead conversation history in the browser
 * (S03: 1.30, 1.51), production build and local provider double: only lead
 * conversations appear, threads are plain text with nothing loaded from a
 * message, filters and search, possible matches, the lead profile, and the
 * phone layout. Synthetic data only.
 */
import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, signInAs, test, openSection } from './fixtures.ts';
import { connectThroughUi, openMailboxes, simControl } from './mail-helpers.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

async function importLeads(page: Page, rows: { email: string; name: string; company: string }[]) {
  await openSection(page, 'Imports');
  await page.getByRole('link', { name: 'Import a file' }).first().click();
  // Mail sync keeps a lead's messages only after outreach to them; 'Contacted' records that history.
  const csv = ['Email,Name,Company,Status', ...rows.map((r) => `${r.email},${r.name},${r.company},Contacted`)].join(
    '\n',
  );
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'leads.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByRole('heading', { name: 'Step 2 of 4: match columns' })).toBeVisible();
  await page.getByLabel('Lead source (Required)').fill('Synthetic list');
  await page.getByRole('button', { name: /^Import \d/ }).click();
  await expect(page.getByRole('heading', { name: 'Imported' })).toBeVisible({ timeout: 30_000 });
}

/** A workspace with two leads and one synced mailbox holding their conversations and unrelated mail. */
async function prepare(page: Page, google: Parameters<typeof signInAs>[1], label: string) {
  const tag = randomBytes(3).toString('hex');
  const lena = `lena-${tag}@client-one.test`;
  const omar = `omar-${tag}@client-two.test`;
  const box = `inbox-${tag}@alpha.test`;
  await signInAs(page, google, syntheticIdentity(label));
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await importLeads(page, [
    { email: lena, name: 'Lena Lead', company: 'Client One' },
    { email: omar, name: 'Omar Lead', company: 'Client Two' },
  ]);
  await simControl('mailbox', { provider: 'google', email: box });
  await simControl('deliver', {
    email: box,
    message: {
      from: { address: box },
      to: [{ address: lena }],
      subject: 'Introduction',
      text: 'Hello Lena.',
      unread: false,
    },
  });
  await simControl('deliver', {
    email: box,
    message: {
      from: { address: omar, name: 'Omar Lead' },
      subject: 'Pricing question',
      html: '<p>What is the <b>price</b>?</p><img src="https://tracker.example/open.gif" alt="x"><script>steal()</script><a href="https://example.com/terms">terms</a>',
    },
  });
  await simControl('deliver', {
    email: box,
    message: { from: { address: 'friend@personal.test' }, subject: 'Weekend', text: 'Private plans.' },
  });
  await simControl('deliver', {
    email: box,
    message: {
      from: { address: `someone-${tag}@client-one.test` },
      subject: 'RE: Introduction',
      text: 'Maybe related.',
    },
  });
  await openMailboxes(page);
  await connectThroughUi(page, 'google', box);
  await expect(page.getByText(/Last synced/)).toBeVisible({ timeout: 30_000 });
  return { lena, omar, box };
}

test.describe('the unified inbox', () => {
  test('shows only lead conversations, as plain text, with filters and possible matches', async ({ page, google }) => {
    test.setTimeout(90_000);
    const { omar, box } = await prepare(page, google, 'reader');
    await openSection(page, 'Inbox');
    await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
    const conversations = page.getByRole('list', { name: 'Conversations' });
    await expect(conversations.getByRole('listitem')).toHaveCount(2);
    await expect(conversations).not.toContainText('Weekend');
    await expect(conversations).toContainText(box);
    await expect(page.getByLabel('Inbox summary')).toContainText('2 conversations');
    await expect(page.getByLabel('Inbox summary')).toContainText('1 possible match');
    await expectAccessible(page);

    await conversations.getByRole('link', { name: /Pricing question/ }).click();
    const thread = page.getByRole('article');
    await expect(thread.getByRole('heading', { level: 2, name: 'Pricing question' })).toBeVisible();
    await expect(thread).toContainText('What is the price?');
    await expect(thread).toContainText('terms');
    await expect(thread).toContainText(`In mailbox ${box}`);
    await expect(thread.getByRole('link', { name: 'Lead: Omar Lead' })).toBeVisible();
    // Nothing from the message is active: no images, scripts, frames or links from it.
    expect(await thread.locator('img, script, iframe, object, form').count()).toBe(0);
    expect(await thread.locator('.message__body a').count()).toBe(0);
    await expectAccessible(page);

    // On a phone the open conversation fills the screen; going back shows the list and its filters.
    if (test.info().project.name === 'phone') {
      await thread.getByRole('button', { name: 'Back to conversations' }).click();
    }
    await page.getByLabel('Unread only').check();
    await expect(conversations.getByRole('listitem')).toHaveCount(1);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await page.getByLabel('Search subject, address or lead').fill('introduction');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(conversations.getByRole('listitem')).toHaveCount(1);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await page.getByLabel('Sender or recipient').selectOption(omar);
    await expect(conversations.getByRole('listitem')).toHaveCount(1);
    await expect(conversations).toContainText('Pricing question');
    await page.getByRole('button', { name: 'Clear filters' }).click();

    await page.getByRole('button', { name: /Possible matches \(1\)/ }).click();
    const reviews = page.getByRole('list', { name: 'Possible matches' });
    await expect(reviews).toContainText('RE: Introduction');
    await expectAccessible(page);
    await reviews.getByRole('button', { name: 'Not related' }).click();
    await expect(page.getByText('Nothing to review.')).toBeVisible();
  });

  test('lists previous conversations on the lead profile and opens them in the inbox', async ({ page, google }) => {
    test.setTimeout(90_000);
    await prepare(page, google, 'profile');
    await openSection(page, 'Leads');
    await page
      .getByRole('button', { name: /Omar Lead/ })
      .first()
      .click();
    const drawer = page.getByRole('dialog', { name: 'Omar Lead' });
    await expect(drawer.getByRole('heading', { level: 3, name: 'Conversations' })).toBeVisible();
    await drawer.getByRole('link', { name: 'Pricing question' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
    await expect(page.getByRole('article').getByRole('heading', { level: 2, name: 'Pricing question' })).toBeVisible();
  });

  test('reads at any size: on a phone the list, then the thread with a way back', async ({ page, google }, info) => {
    test.setTimeout(90_000);
    await prepare(page, google, 'phone-reader');
    await openSection(page, 'Inbox');
    const conversations = page.getByRole('list', { name: 'Conversations' });
    await expect(conversations.getByRole('listitem')).toHaveCount(2);
    await expectNoHorizontalScroll(page);
    await conversations.getByRole('link', { name: /Introduction/ }).click();
    await expect(page.getByRole('article')).toContainText('Hello Lena.');
    await expectNoHorizontalScroll(page);
    await expectAccessible(page);
    if (info.project.name === 'phone') {
      // One column: the thread replaces the list until the person goes back.
      await expect(conversations).toBeHidden();
      await page.getByRole('button', { name: 'Back to conversations' }).click();
    }
    await expect(conversations).toBeVisible();
  });
});
