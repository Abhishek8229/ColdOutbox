/**
 * Final revamp, round 2, in the browser against the production build with
 * every AI setting at its default (off) and synthetic leads only: the
 * creation dialog's defaults, choosing a structure, an External AI batch
 * prepared and its sample answer imported, editing an imported draft,
 * switching to Manual and filling missing drafts, and Built-in AI explaining
 * that it is unavailable. Nothing is sent and no AI request is made.
 */
import type { Page } from '@playwright/test';
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, openSection, settle, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const shots = (name: string) => `test-results/writing/${name}.png`;

async function api<T>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const status = (await (await fetch('/api/v1/session')).json()) as { session: { csrfToken: string } };
      const res = await fetch(`/api/v1${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-csrf-token': status.session.csrfToken },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return (await res.json()) as T;
    },
    { method, path, body },
  );
}

async function createWithDialog(page: Page, name: string) {
  await openSection(page, 'Campaigns');
  await page.getByRole('button', { name: 'Create campaign' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio', { name: 'Individual approval', exact: true })).toBeChecked();
  await expect(dialog.getByRole('radio', { name: 'External AI', exact: true })).toBeChecked();
  await dialog.getByLabel(/Campaign name/).fill(name);
  return dialog;
}

test.describe('campaign writing methods', () => {
  test('create, structure, External AI import, edit, Manual fill and Built-in AI off @desktop-only', async ({
    page,
    google,
  }) => {
    await signInAs(page, google, syntheticIdentity('writer'));
    await expect(page.getByRole('button', { name: /account and sign out$/ })).toBeVisible();
    const ws = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const leads: string[] = [];
    for (const [email, firstName, company] of [
      ['priya@one.example', 'Priya', 'One Labs'],
      ['omar@two.example', 'Omar', 'Two Works'],
      ['lena@three.example', 'Lena', 'Three Co'],
    ])
      leads.push(
        (await api<{ id: string }>(page, 'POST', `/workspaces/${ws}/leads`, { email, fields: { firstName, company } }))
          .id,
      );

    const dialog = await createWithDialog(page, 'Backend job outreach');
    await page.screenshot({ path: shots('1-create-dialog') });
    await expectAccessible(page);
    await dialog.getByRole('button', { name: 'Create draft' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Backend job outreach' })).toBeVisible();
    const id = /campaigns\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const c = await api<{ revision: number }>(page, 'GET', `/workspaces/${ws}/campaigns/${id}`);
    await api(page, 'POST', `/workspaces/${ws}/campaigns/${id}/audience`, {
      expectedRevision: c.revision,
      addLeadIds: leads,
    });
    // External AI needs no built-in AI step.
    await expect(page.getByRole('button', { name: /Writing help and research/ })).toHaveCount(0);

    await page.goto(`/w/${ws}/campaigns/${id}?step=messages`);
    await page.getByRole('combobox', { name: 'Outreach type' }).selectOption('job');
    await page.getByRole('button', { name: 'Preview' }).nth(1).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Use structure' }).click();
    await expect(page.getByRole('button', { name: /Edit/ }).first()).toBeVisible();
    // Back to the library in the same category, then keep the chosen structure.
    await page.getByRole('button', { name: 'Back to structures' }).click();
    await expect(page.getByRole('combobox', { name: 'Outreach type' })).toHaveValue('job');
    await expect(page.getByText('Project-led introduction')).toBeVisible();
    await page.getByRole('button', { name: 'Keep the current structure' }).click();
    await expect(page.getByRole('button', { name: 'Back to structures' })).toBeVisible();
    await page.getByRole('radio', { name: 'One', exact: true }).check({ force: true });
    await page.getByLabel('Follow-up 1 after').fill('4');
    await page.getByLabel(/Sender background/).fill('Final-year computer science student. Built a payments API.');
    await page.screenshot({ path: shots('2-setup'), fullPage: true });
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText('Unsaved changes')).toBeHidden();

    await page.getByRole('tab', { name: 'Export and import' }).click();
    // Every later tab has the same Back; unsaved settings survive the round trip.
    await page.getByRole('button', { name: 'Back to structure and sequence' }).click();
    await expect(page.getByLabel(/Sender background/)).toHaveValue(/payments API/);
    await page.getByRole('tab', { name: 'Export and import' }).click();
    await expect(page.getByRole('button', { name: 'Continue to review and edit' })).toBeVisible();
    await page.getByRole('spinbutton', { name: 'Recipients per batch' }).fill('2');
    await expect(page.getByText(/2 batches of up to 2, the last with 1/)).toBeVisible();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText('Unsaved changes')).toBeHidden();
    await page.getByRole('button', { name: 'Prepare prompt' }).click();
    const batch = page.getByRole('dialog');
    const prompt = await batch.getByLabel('AI prompt').inputValue();
    expect(prompt).not.toContain('@one.example');
    const label = /"batch_id": "(B\d+-[2-9A-Z]{4})"/.exec(prompt)?.[1] ?? '';
    const refs = [...prompt.matchAll(/"ref": ?"([2-9A-Z]{4}-\d{2})"/g)].map((m) => m[1] ?? '');
    const people = [...new Set(refs)].slice(0, 2);
    await page.screenshot({ path: shots('3-batch-prompt') });
    await batch.getByRole('button', { name: 'Import response' }).click();
    await batch.getByRole('button', { name: 'Back to prompt' }).click();
    await expect(batch.getByLabel('AI prompt')).toBeVisible();
    await batch.getByRole('button', { name: 'Import response' }).click();
    const answer = {
      version: 1,
      batch_id: label,
      drafts: [...people].reverse().map((ref) => ({
        ref,
        subject: `A note for ${ref}`,
        body: `Hello,\n\nA personalised email for ${ref}.`,
        follow_ups: [{ step: 1, subject: '', body: 'A short follow-up.' }],
      })),
    };
    await batch.getByLabel('Paste the AI’s response').fill('```json\n' + JSON.stringify(answer) + '\n```');
    await batch.getByRole('button', { name: 'Validate' }).click();
    await expect(batch.getByText('Ready to import').first()).toBeVisible();
    await batch.getByRole('button', { name: /Import 2 recipients/ }).click();
    await expect(batch.getByText(/Imported 4 drafts/)).toBeVisible();
    await page.screenshot({ path: shots('4-imported') });
    await batch.getByRole('button', { name: 'Review drafts' }).click();

    await expect(page.getByText(/2 of 3/)).toBeVisible();
    await page
      .getByRole('button', { name: /Priya|Omar|Lena/ })
      .first()
      .click();
    const body = page.getByLabel('Email', { exact: true });
    await expect(body).toHaveValue(/A personalised email for|^$/);
    // Edit one of the imported drafts (the batch's people depend on its random references).
    await page.getByRole('button', { name: /^Ready/ }).click();
    await page.locator('.writer__person').first().click();
    await expect(page.getByLabel('Email', { exact: true })).toHaveValue(/A personalised email for/);
    await page.getByLabel('Email', { exact: true }).fill('Hello,\n\nCorrected by hand.');
    await page.getByRole('button', { name: 'Save draft', exact: true }).first().click();
    await expect(page.locator('.writer__meta').getByText('Written by hand')).toBeVisible();
    await page.screenshot({ path: shots('5-editor') });
    await expectAccessible(page);

    // Switch to Manual: drafts are kept; fill the one still missing from the structure.
    await page.getByRole('button', { name: 'Change method' }).first().click();
    await page.getByRole('dialog').getByRole('radio', { name: 'Manual', exact: true }).check({ force: true });
    await page.getByRole('dialog').getByRole('button', { name: 'Switch to Manual' }).click();
    await page.getByRole('tab', { name: 'Write drafts' }).click();
    await page.getByRole('button', { name: 'Fill missing drafts' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Fill drafts' }).click();
    await expect(page.getByText(/filled for 1 person/)).toBeVisible();
    await expect(page.getByText(/3 of 3|2 of 3/)).toBeVisible();

    // Built-in AI with AI off on this server: explained, nothing turned on.
    await page.getByRole('button', { name: 'Change method' }).first().click();
    await page.getByRole('dialog').getByRole('radio', { name: 'Built-in AI', exact: true }).check({ force: true });
    await expect(page.getByRole('dialog').getByText(/Not available on this server right now/)).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Switch to Built-in AI' }).click();
    await page.getByRole('tab', { name: 'Generate' }).click();
    await expect(page.getByText('Built-in AI is not available right now.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Writing help and research/ })).toBeVisible();
    await page.screenshot({ path: shots('6-builtin-off') });
  });

  test('an imported draft whose recipient changed since the export waits for review', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('writer-changed'));
    await expect(page.getByRole('button', { name: /account and sign out$/ })).toBeVisible();
    const ws = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const lead = await api<{ id: string }>(page, 'POST', `/workspaces/${ws}/leads`, {
      email: 'rahul@four.example',
      fields: { firstName: 'Rahul', company: 'Four Labs' },
    });
    const made = await api<{ id: string; revision: number }>(page, 'POST', `/workspaces/${ws}/campaigns`, {
      name: 'Changed details',
      writingMethod: 'external_ai',
    });
    const base = `/workspaces/${ws}/campaigns/${made.id}`;
    await api(page, 'POST', `${base}/audience`, { expectedRevision: made.revision, addLeadIds: [lead.id] });
    const current = await api<{ revision: number }>(page, 'GET', base);
    const batch = await api<{ batch: { id: string; label: string }; recipients: { ref: string }[] }>(
      page,
      'POST',
      `${base}/external/batches`,
      { batchSize: 1, include: 'initial', expectedRevision: current.revision },
    );
    const raw = JSON.stringify({
      version: 1,
      batch_id: batch.batch.label,
      drafts: batch.recipients.map((r) => ({ ref: r.ref, subject: 'Hello', body: 'Hi Rahul,\n\nA short note.' })),
    });
    await api(page, 'POST', `${base}/external/batches/${batch.batch.id}/import`, { raw });
    const stored = await api<{ version: number }>(page, 'GET', `/workspaces/${ws}/leads/${lead.id}`);
    await api(page, 'PATCH', `/workspaces/${ws}/leads/${lead.id}`, {
      version: stored.version,
      fields: { company: 'Elsewhere Works' },
    });

    await page.goto(`/w/${ws}/campaigns/${made.id}?step=messages&lead=${lead.id}`);
    await page.getByRole('tab', { name: 'Review and edit' }).click();
    const notice = page.getByRole('status').filter({ hasText: 'Recipient details changed' });
    await expect(notice).toContainText('Changed: Company.');
    await expect(notice).not.toContainText('Elsewhere Works');
    await expectNoHorizontalScroll(page);
    await expectAccessible(page);
    await page.screenshot({ path: shots('8-recipient-changed'), fullPage: true });
    await notice.getByRole('button', { name: 'I reviewed this draft' }).click();
    await expect(notice).toBeHidden();
  });

  test('the dialog and the writer fit a phone @phone-only', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('writer-phone'));
    await expect(page.getByRole('button', { name: /account and sign out$/ })).toBeVisible();
    const dialog = await createWithDialog(page, 'Phone check');
    await page.screenshot({ path: shots('7-phone-dialog'), fullPage: true });
    await dialog.getByRole('button', { name: 'Create draft' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Phone check' })).toBeVisible();
    await page.goto(`${page.url().split('?')[0] ?? ''}?step=messages&tab=write`);
    await expect(page.getByRole('button', { name: /Choose recipient/ })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow).toBe(false);
    await page.getByRole('tab', { name: 'Structure and sequence' }).click();
    await expect(page.getByText('Create your own')).toBeVisible();
    await page.screenshot({ path: shots('8-phone-setup'), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);
  });
  test('deleting a campaign needs the typed word @desktop-only', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('deleter'));
    await expect(page.getByRole('button', { name: /account and sign out$/ })).toBeVisible();
    const dialog0 = await createWithDialog(page, 'Old outreach');
    await dialog0.getByRole('button', { name: 'Create draft' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Old outreach' })).toBeVisible();
    await openSection(page, 'Campaigns');
    // The row menu closes on any scroll (existing behaviour), so the wide table is scrolled first.
    const more = page.getByRole('button', { name: 'More for Old outreach' });
    await more.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await more.click();
    await page.getByRole('button', { name: 'Delete campaign' }).click();
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: 'Confirm deletion' });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel(/Type delete to confirm/).fill('delet');
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel(/Type delete to confirm/).fill('delete');
    await expect(confirm).toBeEnabled();
    await page.screenshot({ path: shots('9-delete-dialog') });
    await expectAccessible(page);
    await confirm.click();
    await expect(page.getByRole('link', { name: 'Old outreach' })).toHaveCount(0);
  });
  test('an exported batch reopens with its prompt after closing and refreshing @desktop-only', async ({
    page,
    google,
  }) => {
    await signInAs(page, google, syntheticIdentity('reopener'));
    const dialog0 = await createWithDialog(page, 'Reopen check');
    await dialog0.getByRole('button', { name: 'Create draft' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Reopen check' })).toBeVisible();
    const ws = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const id = /campaigns\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const leads: string[] = [];
    for (const email of ['kim@one.example', 'lou@two.example'])
      leads.push(
        (await api<{ id: string }>(page, 'POST', `/workspaces/${ws}/leads`, { email, fields: { firstName: 'X' } })).id,
      );
    const c = await api<{ revision: number }>(page, 'GET', `/workspaces/${ws}/campaigns/${id}`);
    await api(page, 'POST', `/workspaces/${ws}/campaigns/${id}/audience`, {
      expectedRevision: c.revision,
      addLeadIds: leads,
    });
    const c2 = await api<{ revision: number }>(page, 'GET', `/workspaces/${ws}/campaigns/${id}`);
    const made = await api<{ batch: { label: string } }>(
      page,
      'POST',
      `/workspaces/${ws}/campaigns/${id}/external/batches`,
      {
        batchSize: 5,
        include: 'all',
        expectedRevision: c2.revision,
      },
    );
    await page.goto(`/w/${ws}/campaigns/${id}?step=messages&tab=batches`);
    const open = page.getByRole('button', { name: 'Open', exact: true });
    const batch = page.getByRole('dialog');
    const check = async () => {
      await open.click();
      await expect(batch.getByRole('heading', { name: new RegExp(made.batch.label) })).toBeVisible();
      await expect(batch.getByLabel('AI prompt')).toHaveValue(new RegExp(made.batch.label));
      await expect(batch.getByRole('button', { name: 'Copy AI prompt' })).toBeVisible();
      await expect(batch.getByRole('button', { name: 'Download' })).toBeVisible();
      await expect(batch.getByRole('button', { name: 'Import response' })).toBeVisible();
      // It stays open, then closes and can be opened again.
      await page.waitForTimeout(500);
      await expect(batch).toBeVisible();
      await batch.getByRole('button', { name: 'Close' }).click();
      await expect(batch).toBeHidden();
    };
    await check();
    await check();
    // Let the open requests finish, so the refresh cuts nothing off mid-way.
    await settle(page);
    await page.reload();
    await check();
    // Escape closes it too, and the batch is still listed afterwards.
    await open.click();
    await expect(batch.getByLabel('AI prompt')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(batch).toBeHidden();
    await expect(open).toBeVisible();
  });
  test('a wrong placeholder is named where it is, with Go to fix @desktop-only', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('fixer'));
    const dialog = await createWithDialog(page, 'Fix check');
    await dialog.getByRole('radio', { name: 'Manual', exact: true }).check({ force: true });
    await dialog.getByRole('button', { name: 'Create draft' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Fix check' })).toBeVisible();
    const ws = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const id = /campaigns\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const lead = await api<{ id: string }>(page, 'POST', `/workspaces/${ws}/leads`, {
      email: 'mo@fix.example',
      fields: { firstName: 'Mo' },
    });
    const c = await api<{ revision: number }>(page, 'GET', `/workspaces/${ws}/campaigns/${id}`);
    await api(page, 'POST', `/workspaces/${ws}/campaigns/${id}/audience`, {
      expectedRevision: c.revision,
      addLeadIds: [lead.id],
    });
    await page.goto(`/w/${ws}/campaigns/${id}?step=messages&tab=setup`);
    const message =
      'Unknown placeholder {{Jordan}} in Signature. Use Jordan as plain text or {{sender_name}} for automatic personalisation.';
    await page.locator('#writer-signature').fill('Best,\n{{Jordan}}');
    await expect(page.getByText(message)).toBeVisible();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText('Unsaved changes')).toBeHidden();

    await page.getByRole('tab', { name: 'Write drafts' }).click();
    await page.getByLabel('Subject').fill('Hello {{FirstName}}');
    await expect(
      page.getByText(/Unknown placeholder \{\{FirstName\}\} in Subject\. Did you mean \{\{first_name\}\}\?/),
    ).toBeVisible();
    await page.getByLabel('Subject').fill('Hello Mo');
    await page.getByLabel('Email', { exact: true }).fill('A short note.');
    await page.getByRole('button', { name: 'Save draft', exact: true }).first().click();
    const problems = page.locator('.problem-list');
    await expect(problems.getByText(message)).toBeVisible();
    await page.screenshot({ path: shots('10-problems') });
    await expectAccessible(page);
    await problems
      .getByRole('button', { name: /Go to fix/ })
      .first()
      .click();
    await expect(page.getByRole('tab', { name: 'Structure and sequence' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#writer-signature')).toBeFocused();
  });
  test('Continue is held until every draft is complete and opens what is left @desktop-only', async ({
    page,
    google,
  }) => {
    await signInAs(page, google, syntheticIdentity('gate'));
    const dialog = await createWithDialog(page, 'Gate check');
    await dialog.getByRole('button', { name: 'Create draft' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Gate check' })).toBeVisible();
    const ws = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const id = /campaigns\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const leads: string[] = [];
    for (const email of ['a1@gate.example', 'a2@gate.example', 'a3@gate.example'])
      leads.push(
        (await api<{ id: string }>(page, 'POST', `/workspaces/${ws}/leads`, { email, fields: { firstName: 'G' } })).id,
      );
    const c = await api<{ revision: number }>(page, 'GET', `/workspaces/${ws}/campaigns/${id}`);
    await api(page, 'POST', `/workspaces/${ws}/campaigns/${id}/audience`, {
      expectedRevision: c.revision,
      addLeadIds: leads,
    });
    const c2 = await api<{ revision: number }>(page, 'GET', `/workspaces/${ws}/campaigns/${id}`);
    const made = await api<{ batch: { label: string } }>(
      page,
      'POST',
      `/workspaces/${ws}/campaigns/${id}/external/batches`,
      {
        batchSize: 2,
        include: 'all',
        expectedRevision: c2.revision,
      },
    );
    await page.goto(`/w/${ws}/campaigns/${id}?step=messages&tab=setup`);
    // Not complete in the sidebar while drafts are missing.
    await expect(page.getByRole('button', { name: /Messages and follow-ups/ })).toContainText('1 item to finish');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText(
      `You can’t continue yet. 3 recipients remaining: 2 across 1 unfinished batch, 1 not exported yet. Batch 1 (${made.batch.label}) has 2 recipients left.`,
    );
    await expect(page.getByRole('tab', { name: 'Export and import' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.batch-row[data-highlight]')).toContainText(made.batch.label);
    await expect(page).toHaveURL(/step=messages/);
    await page.screenshot({ path: shots('11-continue-held') });

    // Imports update the warning straight away, and it goes when nothing remains, without Continue or a refresh.
    const importBatch = async (openButton: string) => {
      await page.getByRole('button', { name: openButton, exact: true }).first().click();
      const batch = page.getByRole('dialog');
      const prompt = await batch.getByLabel('AI prompt').inputValue();
      const label = /"batch_id": "(B\d+-[2-9A-Z]{4})"/.exec(prompt)?.[1] ?? '';
      const refs = [...new Set([...prompt.matchAll(/"ref": ?"([2-9A-Z]{4}-\d{2})"/g)].map((m) => m[1] ?? ''))];
      await batch.getByRole('button', { name: 'Import response' }).click();
      const drafts = refs.map((ref) => ({
        ref,
        subject: `Hello ${ref}`,
        body: `A note for ${ref}.`,
        follow_ups: [{ step: 1, subject: '', body: 'A short follow-up.' }],
      }));
      await batch.getByLabel('Paste the AI’s response').fill(JSON.stringify({ version: 1, batch_id: label, drafts }));
      await batch.getByRole('button', { name: 'Validate' }).click();
      await batch.getByRole('button', { name: /^Import \d+ recipient/ }).click();
      await expect(batch.getByText(/Imported \d+ drafts?/)).toBeVisible();
      await batch.getByRole('button', { name: 'Close' }).click();
    };
    const held = page.getByRole('alert');
    await importBatch('Open');
    await expect(held).toContainText('You can’t continue yet. 1 recipient remaining, not exported yet.');
    await expect(held).not.toContainText('3 recipients');
    await page.getByRole('button', { name: 'Prepare prompt' }).click();
    const prepared = page.getByRole('dialog');
    await expect(prepared.getByLabel('AI prompt')).toBeVisible();
    await prepared.getByRole('button', { name: 'Close' }).click();
    await importBatch('Open');
    await expect(held).toHaveCount(0);
    await expect(page.getByText(/recipients? remaining/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Messages and follow-ups/ })).toContainText('Complete');
    await expect(page.getByText('3 of 3')).toBeVisible();

    // Tabs still move freely.
    await page.getByRole('tab', { name: 'Review and edit' }).click();
    await expect(page.getByRole('tab', { name: 'Review and edit' })).toHaveAttribute('aria-selected', 'true');
  });
});
