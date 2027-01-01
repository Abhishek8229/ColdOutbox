/**
 * S07 screens in the browser against the production build, with every AI and
 * research setting at its default (off): Results shows its empty state,
 * the removed Writing and AI page redirects to Campaigns, a lead's panel
 * shows its timeline and records an outcome, and the campaign builder's writing step, the A/B test editor and the draft panel
 * work with manual and pasted text only. Synthetic accounts only.
 */
import { expectAccessible } from './a11y.ts';
import { expect, signInAs, test, openSection } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

test.describe('results, writing and AI with AI off', () => {
  test('every new screen renders and the manual path works', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('results'));

    await openSection(page, 'Results');
    await expect(page.getByRole('heading', { level: 1, name: 'Results' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'No results yet.' })).toBeVisible();
    // Mailbox activity became the per-mailbox and per-domain performance section in the revamp.
    const senders = page.getByRole('region', { name: 'Mailboxes and domains' });
    await expect(senders.getByRole('heading', { level: 2, name: 'Mailboxes and domains' })).toBeVisible();
    await expect(senders.getByRole('radiogroup', { name: 'Group by' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Mailboxes and domains' })).toHaveAttribute(
      'href',
      '#mailbox-activity-title',
    );
    await expectAccessible(page);

    // The standalone Writing and AI page was removed: it is gone from the sidebar and its old URL lands on Campaigns.
    await expect(page.getByRole('navigation').getByRole('link', { name: 'Writing and AI' })).toHaveCount(0);
    const wsId = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    await page.goto(`/w/${wsId}/writing/credits`);
    await expect(page).toHaveURL(new RegExp(`/w/${wsId}/campaigns$`));

    // A lead's panel: outcomes and the timeline.
    await openSection(page, 'Leads');
    await page.getByRole('button', { name: 'Add a lead' }).click();
    await page.getByLabel(/Email address/).fill('timeline.person@results.example');
    await page.getByRole('button', { name: 'Add lead' }).click();
    await expect(page.getByRole('heading', { name: 'Activity timeline' })).toBeVisible();
    await page.getByRole('button', { name: 'Record outcome' }).click();
    await expect(page.getByText('Outcome recorded: Interested')).toBeVisible();
    await expectAccessible(page);
    await page.keyboard.press('Escape');

    // The campaign builder's writing step, the A/B editor and the draft panel, on a campaign with one shared
    // template (the API default without a writing method; the creation dialog's own choices are in writing.spec.ts).
    await openSection(page, 'Campaigns');
    const ws = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const id = await page.evaluate(async (workspaceId) => {
      const status = (await (await fetch('/api/v1/session')).json()) as { session: { csrfToken: string } };
      const res = await fetch(`/api/v1/workspaces/${workspaceId}/campaigns`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': status.session.csrfToken },
        body: JSON.stringify({ name: 'Results check' }),
      });
      return ((await res.json()) as { id: string }).id;
    }, ws);
    await page.goto(`/w/${ws}/campaigns/${id}?step=audience`);
    await page
      .getByRole('button', { name: /Audience/ })
      .first()
      .click();
    await page.getByLabel('Add people from your leads').fill('timeline.person');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByRole('button', { name: 'In the campaign' })).toBeVisible();

    // With AI off the step offers company research only.
    await page.getByRole('button', { name: /Company research/ }).click();
    await expect(page.getByLabel('Research the companies in this audience')).toBeVisible();
    await expect(page.getByLabel('Allow AI-written drafts for this campaign')).toHaveCount(0);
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
    await expect(drawer.getByRole('button', { name: 'Edit for this person' })).toBeVisible();
    await expect(drawer.getByRole('heading', { name: 'AI draft' })).toHaveCount(0);
    await drawer.getByRole('button', { name: 'Edit for this person' }).click();
    await drawer.getByLabel('I pasted this text from another tool').check();
    await drawer.getByRole('button', { name: 'Save this person’s version' }).click();
    await expect(drawer.getByText('Pasted from another tool').first()).toBeVisible();
    await expect(drawer.getByText('Earlier versions (1)')).toBeVisible();
    await expectAccessible(page);
  });
});
