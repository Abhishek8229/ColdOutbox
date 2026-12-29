/**
 * The Warm-up page against the production build, on desktop and phone: a mailbox ramp is saved, paused,
 * resumed and stopped, the calculator answers, a consenting recipient and a test schedule are saved,
 * and nothing can be activated while sending is off. Synthetic accounts and addresses only.
 */
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, signInAs, test, openSection } from './fixtures.ts';
import { connectThroughUi, openMailboxes, unique } from './mail-helpers.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

test('sets up a ramp, a calculation, test recipients and a schedule without sending', async ({ page, google }) => {
  await signInAs(page, google, syntheticIdentity('warmup'));
  await openMailboxes(page);
  const mailbox = unique('warm', 'kappa.test');
  await connectThroughUi(page, 'google', mailbox);

  await openSection(page, 'Warm-up');
  await expect(page.getByRole('heading', { level: 1, name: 'Warm-up' })).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);

  await page.getByRole('tab', { name: 'Sending Plan' }).click();
  const ramp = page.getByRole('region', { name: 'Ramp up your mailboxes' });
  await ramp.getByRole('checkbox', { name: new RegExp(mailbox) }).check();
  await ramp.getByLabel('Starting allowance per mailbox (a day)').fill('3');
  await ramp.getByLabel('Target allowance per mailbox (a day)').fill('20');
  await ramp.getByLabel('Ramp length (sending days)').fill('30');
  await ramp.getByRole('button', { name: 'Save ramp' }).click();
  await expect(ramp.getByText('Ramp saved.')).toBeVisible();

  const calculator = page.getByRole('region', { name: 'Calculator' });
  await calculator.getByLabel('Outreach recipients').fill('900');
  await expect(calculator.getByRole('table', { name: 'Day by day' })).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);

  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('button', { name: `Pause ramp for ${mailbox}` }).click();
  await expect(page.getByText('Paused', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: `Resume ramp for ${mailbox}` }).click();
  await expect(page.getByRole('button', { name: `Pause ramp for ${mailbox}` })).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);
  await page.getByRole('button', { name: `Stop ramp for ${mailbox}` }).click();
  await page.getByRole('dialog', { name: 'Stop this ramp?' }).getByRole('button', { name: 'Stop ramp' }).click();
  await expect(page.getByRole('button', { name: `Stop ramp for ${mailbox}` })).toBeHidden();

  await page.getByRole('tab', { name: 'Test Recipients' }).click();
  const recipients = page.getByRole('region', { name: 'Test recipients' });
  await recipients.getByLabel('Email address').fill('friend@seed-recipient.test');
  await recipients.getByLabel('This person agreed to receive test messages').check();
  await recipients.getByRole('button', { name: 'Add recipient' }).click();
  await expect(recipients.getByText('friend@seed-recipient.test')).toBeVisible();

  const schedule = page.getByRole('region', { name: 'Scheduled tests' });
  await schedule.getByRole('checkbox', { name: new RegExp(mailbox) }).check();
  await schedule.getByLabel('Subject').fill('Delivery check');
  await schedule.getByLabel('Message').fill('This is a delivery test you agreed to.');
  await schedule.getByRole('button', { name: 'Save schedule' }).click();
  await expect(schedule.getByRole('button', { name: 'Activate', exact: true })).toBeDisabled();
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);

  await page.getByRole('tab', { name: /^Warm-up Inbox/ }).click();
  await expect(page.getByText('No replies to test messages yet.')).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);
});
