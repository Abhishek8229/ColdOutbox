/**
 * S07 screens in the browser against the production build, with every AI and
 * research setting at its default (off): Results shows its empty state,
 * Writing and AI says AI is off and keeps writing samples (add, read,
 * remove), a lead's panel shows its timeline and records an outcome, and the
 * campaign builder's writing step, the A/B test editor and the draft panel
 * work with manual and pasted text only. Synthetic accounts only.
 */
import { expectAccessible } from './a11y.ts';
import { expect, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

test.describe('results, writing and AI with AI off', () => {
  test('every new screen renders and the manual path works', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('results'));
    const nav = page.getByRole('navigation', { name: 'Workspace sections' });

    await nav.getByRole('link', { name: 'Results', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Results' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'No results yet.' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Mailbox activity' })).toBeVisible();
    await expectAccessible(page);

    await nav.getByRole('link', { name: 'Writing and AI', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Writing and AI' })).toBeVisible();
    await expect(page.getByText('AI writing is turned off on this server').first()).toBeVisible();
    await page.getByLabel('Title').fill('My usual tone');
    await page
      .getByLabel('Text', { exact: true })
      .fill('Hi there,\n\nA short, friendly note from me. Thanks for reading.');
    await page.getByRole('button', { name: 'Add sample' }).click();
    await expect(page.getByText('My usual tone')).toBeVisible();
    await page.getByRole('button', { name: 'Read', exact: true }).click();
    await expect(page.getByText('A short, friendly note from me.')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.getByText('No samples yet.')).toBeVisible();

    // A lead's panel: outcomes and the timeline.
    await nav.getByRole('link', { name: 'Leads', exact: true }).click();
    await page.getByRole('button', { name: 'Add a lead' }).click();
    await page.getByLabel(/Email address/).fill('timeline.person@results.example');
    await page.getByRole('button', { name: 'Add lead' }).click();
    await expect(page.getByRole('heading', { name: 'Activity timeline' })).toBeVisible();
    await page.getByRole('button', { name: 'Record outcome' }).click();
    await expect(page.getByText('Outcome recorded: Interested')).toBeVisible();
    await expectAccessible(page);
    await page.keyboard.press('Escape');

    // The campaign builder's writing step, the A/B editor and the draft panel.
    await nav.getByRole('link', { name: 'Campaigns', exact: true }).click();
    await page.getByLabel(/Campaign name/).fill('Results check');
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page
      .getByRole('button', { name: /Audience/ })
      .first()
      .click();
    await page.getByLabel('Add people from your leads').fill('timeline.person');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByRole('button', { name: 'In the campaign' })).toBeVisible();

    await page.getByRole('button', { name: /Writing help and research/ }).click();
    await expect(page.getByText('AI writing is turned off on this server').first()).toBeVisible();
    await page.getByLabel('Allow AI-written drafts for this campaign').check();
    await expect(page.getByText('Lead fields the AI writer may use')).toBeVisible();
    await page.getByLabel('Research the companies in this audience').check();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText('Unsaved changes')).toBeHidden();
    await expectAccessible(page);

    await page.getByRole('button', { name: /Messages and follow-ups/ }).click();
    await page.getByLabel('Compare a second version of the messages').check();
    await expect(page.getByRole('heading', { name: 'Initial email, variant B' })).toBeVisible();
    await page.getByLabel('Subject (Required)').first().fill('Hello {{first_name|there}}');
    await page.getByLabel('Message (Required)').first().fill('A short note.\n\nReply stop and I will not write again.');
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText('Unsaved changes')).toBeHidden();
    await page.getByRole('button', { name: 'Preview' }).first().click();
    const drawer = page.getByRole('dialog');
    await expect(drawer.getByText(/AI writing is turned off on this server/)).toBeVisible();
    await drawer.getByRole('button', { name: 'Edit for this person' }).click();
    await drawer.getByLabel('I pasted this text from another tool').check();
    await drawer.getByRole('button', { name: 'Save this person’s version' }).click();
    await expect(drawer.getByText('Pasted from another tool').first()).toBeVisible();
    await expect(drawer.getByText('Earlier versions (1)')).toBeVisible();
    await expectAccessible(page);
  });
});
