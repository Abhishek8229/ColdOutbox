/**
 * Planning without a mailbox, in the browser against the production build: a fresh workspace imports people for a
 * campaign, writes and approves their emails and simulates with assumed capacity. No mailbox is connected, so
 * nothing can be sent. Synthetic reserved-domain addresses only.
 */
import type { Page } from '@playwright/test';
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { createDraft, expect, openSection, settle, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const CSV = ['Email,First Name,Company', 'priya@one.example,Priya,One Labs', 'omar@two.example,Omar,Two Works'].join(
  '\n',
);
const shot = (project: string, name: string) => `test-results/planning/${project}-${name}.png`;
const PEOPLE = ['Priya', 'Omar'];

const step = (page: Page, name: RegExp) =>
  page.getByRole('navigation', { name: 'Campaign steps' }).getByRole('button', { name }).click();

/** Open one person's drafts from the People table on Checks and approval. */
async function openPerson(page: Page, name: string) {
  await page.getByRole('table', { name: 'People and their drafts' }).getByRole('button', { name }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByRole('heading', { level: 2, name })).toBeVisible();
  return drawer;
}

async function approveCurrent(page: Page, label: 'Initial email' | 'Follow-up 1') {
  const drawer = page.getByRole('dialog');
  const tab = drawer.getByRole('tab', { name: new RegExp(`^${label}`) });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  const approve = drawer.getByRole('button', { name: 'Approve this exact version' });
  // Advisory warnings on a hand-written draft are reviewed one at a time before approving.
  const review = drawer.getByRole('checkbox', { name: 'I reviewed this warning' });
  await settle(page);
  while ((await review.count()) > 0) {
    const before = await review.count();
    await review.first().click();
    await expect(review).toHaveCount(before - 1);
    await settle(page);
  }
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect(tab).toHaveAccessibleName(new RegExp(`${label}.*Approved`));
  await settle(page);
}

test('a campaign is prepared, approved and simulated before any mailbox is connected', async ({
  page,
  google,
}, testInfo) => {
  test.setTimeout(150_000);
  const project = testInfo.project.name;
  await signInAs(page, google, syntheticIdentity(`planner-${project}`));
  await openSection(page, 'Campaigns');
  await page.getByRole('button', { name: 'Create campaign' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Campaign name/).fill('Planned launch');
  await expect(dialog.getByRole('radio', { name: 'Individual approval', exact: true })).toBeChecked();
  // The radios are visually hidden; a person presses the card.
  await dialog.locator('label', { has: page.getByRole('radio', { name: 'Manual', exact: true }) }).click();
  await expect(dialog.getByRole('radio', { name: 'Manual', exact: true })).toBeChecked();
  await createDraft(page, 'Planned launch');
  const campaignUrl = page.url().split('?')[0] ?? '';
  const notice = page.getByText('Planning mode.', { exact: true });
  await expect(notice).toBeVisible();

  // Import people for this campaign, then review who joins.
  await page.getByRole('link', { name: 'Import from file' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Import a file' })).toBeVisible();
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'planning.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) });
  await expect(page.getByRole('heading', { name: 'Step 2 of 4: match columns' })).toBeVisible();
  await expect(page.locator('.tally')).toBeVisible();
  await page.getByLabel('Lead source (Required)').fill('Synthetic supplier');
  await page.getByRole('button', { name: /^Import \d/ }).click();
  await expect(page.getByRole('heading', { name: 'Imported' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('link', { name: /^Review who joins/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Add 2 people' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await settle(page);

  // Senders: nothing to choose, and it says planning can carry on.
  await step(page, /Senders/);
  await expect(page.getByText(/No mailbox is connected yet, and you can carry on without one/)).toBeVisible();
  await settle(page);

  // Write each person's own emails.
  await step(page, /Messages and follow-ups/);
  await page.getByRole('tab', { name: 'Structure and sequence' }).click();
  await page.locator('label', { has: page.getByRole('radio', { name: 'One', exact: true }) }).click();
  await expect(page.getByRole('radio', { name: 'One', exact: true })).toBeChecked();
  await page.locator('#writer-signature').fill('Regards,\n{{sender_name}}');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Unsaved changes')).toBeHidden();
  await settle(page);
  await page.getByRole('tab', { name: 'Write drafts' }).click();
  for (const name of PEOPLE) {
    const choose = page.getByRole('button', { name: /^Choose recipient/ });
    await expect(page.locator('.writer__main')).toBeVisible();
    await settle(page);
    if (await choose.isVisible()) await choose.click();
    await page.locator('.writer__person', { hasText: name }).click();
    await expect(page.getByRole('heading', { level: 3, name })).toBeVisible();
    for (const [label, subject, body] of [
      ['Initial email', `A question for ${name}`, `Hello ${name},\n\nA short note about your team.`],
      ['Follow-up 1', '', `Hello ${name}, following up on my note.`],
    ] as const) {
      await page.getByRole('tab', { name: label }).click();
      if (subject) await page.locator('#writer-subject').fill(subject);
      await page.locator('#writer-body').fill(body);
      await page.getByRole('button', { name: 'Save draft', exact: true }).first().click();
      await expect(page.locator('.writer__meta').getByText('Written by hand')).toBeVisible();
      await expect(page.locator('#writer-body')).toHaveValue(body);
      await settle(page);
    }
  }

  // A start date: without one there is nothing to forecast.
  await step(page, /Schedule and limits/);
  await expect(page.getByText(/Planning without a mailbox\. Set your days/)).toBeVisible();
  await page.getByLabel('Start date').fill('2099-01-05');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Unsaved changes')).toBeHidden();
  await settle(page);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: shot(project, 'schedule'), fullPage: true });

  // Permission evidence, then approve every message one by one.
  await step(page, /Checks and approval/);
  await page.getByRole('button', { name: 'Record evidence for all 2' }).click();
  const permission = page.getByRole('dialog', { name: 'Record permission evidence' });
  await permission.getByLabel('Basis').selectOption('assessed');
  await permission.getByLabel(/Where the evidence is kept/).fill('Synthetic browser test');
  await permission.getByRole('button', { name: 'Record for 2' }).click();
  await expect(permission).toBeHidden();
  await settle(page);
  for (const name of PEOPLE) {
    const drawer = await openPerson(page, name);
    await expect(drawer.getByText('[Your name]').first()).toBeVisible();
    await approveCurrent(page, 'Initial email');
    await approveCurrent(page, 'Follow-up 1');
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(drawer).toBeHidden();
    await settle(page);
  }
  const approved = page.getByRole('group').or(page.getByLabel('Drafts', { exact: true }));
  await expect(approved.locator('.tally__item', { hasText: 'Fully approved' }).first()).toContainText('2');

  // Simulate with assumed capacity.
  const simulate = async () => {
    await page.getByText('Only fully approved people').click();
    await expect(page.getByRole('radio', { name: 'Only fully approved people' })).toBeChecked();
    await page.getByRole('button', { name: 'Run simulation' }).click();
    await expect(page.getByText('Hypothetical capacity.')).toBeVisible();
  };
  await page.getByLabel('Mailboxes', { exact: true }).fill('1');
  await page.getByLabel('Emails per mailbox per day').fill('1');
  await simulate();
  await expect(notice).toBeVisible();
  await expect(page.getByText(/1 assumed mailbox at up to 1 emails? a day/)).toBeVisible();
  await expect(page.getByText('Simulation only.')).toBeVisible();
  await expect(page.getByText('Assumed mailbox 1').first()).toBeVisible();
  // Two people with one follow-up each: every message is planned, and more assumed capacity finishes sooner.
  const tally = (label: string) => page.locator('.tally__item').filter({ has: page.getByText(label, { exact: true }) });
  await expect(tally('Initial emails')).toContainText('2');
  await expect(tally('Follow-up 1')).toContainText('2');
  const span = page.locator('dt', { hasText: 'First and last sending day' }).locator('+ dd');
  const slow = await span.innerText();
  await page.getByLabel('Emails per mailbox per day').fill('5');
  await simulate();
  await expect(span).not.toHaveText(slow);
  await page.getByLabel('Emails per mailbox per day').fill('1');
  await simulate();
  await expect(span).toHaveText(slow);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
  await page.screenshot({ path: shot(project, 'simulation'), fullPage: true });

  // Everything is still there after a reload, including the assumed figures in this browser.
  await settle(page);
  await page.reload();
  await expect(notice).toBeVisible();
  await expect(page.getByLabel('Emails per mailbox per day')).toHaveValue('1');
  await expect(approved.locator('.tally__item', { hasText: 'Fully approved' }).first()).toContainText('2');
  for (const name of PEOPLE) {
    const drawer = await openPerson(page, name);
    await expect(drawer.getByRole('tab', { name: /^Initial email.*Approved/ })).toBeVisible();
    await expect(drawer.getByRole('tab', { name: /^Follow-up 1.*Approved/ })).toBeVisible();
    await expect(drawer.getByText(`A short note about your team.`).first()).toBeVisible();
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(drawer).toBeHidden();
    await settle(page);
  }
  await simulate();
  await settle(page);

  // Nothing was launched, and the sending screen offers no way to launch.
  await page.goto(`${campaignUrl}/sending`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await settle(page);
  await expect(page.getByRole('button', { name: 'Launch campaign' })).toBeDisabled();
  await expect(page.getByText(/Choose at least one sending mailbox/)).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: shot(project, 'sending'), fullPage: true });
});
