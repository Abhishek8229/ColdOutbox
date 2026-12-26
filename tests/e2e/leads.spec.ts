/**
 * Imports and the lead tracker in a real browser against the production build:
 * upload, column matching, review, confirmation, progress, summary, the
 * problem report, the table, filters, the lead panel and role limits.
 * Synthetic files only.
 */
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, openProfile, openSection, settle, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import type { Page } from '@playwright/test';

const FILE = [
  'Email,First Name,Last Name,Job Title,Company,Company Domain,Tags,Email Verification Status,Hiring Signal',
  'ada@acme.example,Ada,Lovelace,Engineer,Acme,acme.example,"remote, backend",VALID,old note',
  'grace@navy.example,Grace,Hopper,CTO,Navy Labs,labs.example,,good,',
  'careers@acme.example,,,,Acme,acme.example,,,',
  'not-an-address,=1+2,Broken,,,,,,',
  'ADA@acme.example,,,,,,frontend,,',
].join('\n');

async function uploadFile(page: Page, name: string, body: string) {
  await openSection(page, 'Imports');
  await page.getByRole('link', { name: 'Import a file' }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Import a file' })).toBeVisible();
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(body) });
  await expect(page.getByRole('heading', { name: 'Step 2 of 4: match columns' })).toBeVisible();
}

async function finishImport(page: Page, source = 'Synthetic supplier') {
  await expect(page.locator('.tally')).toBeVisible();
  await page.getByLabel('Lead source (Required)').fill(source);
  await page.getByRole('button', { name: /^Import \d/ }).click();
  await expect(page.getByRole('heading', { name: 'Imported' })).toBeVisible({ timeout: 30_000 });
}

/** Every facet (lists, needs attention, sources, tags, imports and the rest) sits in the Filters popover. */
async function openFilters(page: Page) {
  await page.getByRole('button', { name: /^Filters/ }).click();
  const filters = page.getByRole('navigation', { name: 'Lead views and filters' });
  await expect(filters).toBeVisible();
  return filters;
}

async function closeFilters(page: Page) {
  await page.getByRole('button', { name: 'Close filters' }).click();
  await expect(page.getByRole('navigation', { name: 'Lead views and filters' })).toBeHidden();
}

/** Stages and lists, Export and Check domains are in the More actions menu beside Add a lead. */
async function openMore(page: Page) {
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('region', { name: 'More actions' })).toBeVisible();
}

test.describe('importing leads', () => {
  test('match columns, review, confirm and see the result', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('ivy'));
    await openSection(page, 'Leads');
    await expect(page.getByRole('heading', { name: 'No leads yet.' })).toBeVisible();
    await expectAccessible(page);

    await uploadFile(page, 'synthetic.csv', FILE);
    // Suggested columns, with an unknown heading kept as Extra Information under its own name.
    await expect(page.getByLabel('Email', { exact: true })).toHaveValue('email');
    await expect(page.getByLabel('Hiring Signal', { exact: true })).toHaveValue('custom');
    await expect(page.getByLabel('Extra Information name for Hiring Signal')).toHaveValue('Hiring Signal');
    await page.getByLabel('Extra Information name for Hiring Signal').fill('Hiring signal');
    await expect(page.getByRole('button', { name: /^Import \d/ })).toBeDisabled();
    await page.getByRole('button', { name: 'Save column choices and update the preview' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Column choices saved' })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Column choices saved' })).toContainText(
      'Nothing has been imported yet',
    );

    const tally = page.locator('.tally');
    await expect(tally).toContainText('New lead');
    await expect(tally.locator('.tally__item').filter({ hasText: 'New lead' })).toContainText('3');
    await expect(tally.locator('.tally__item').filter({ hasText: 'Repeats an earlier row' })).toContainText('1');
    await expect(page.getByRole('region', { name: 'Rows to check' })).toContainText('The address has no @.');
    await expect(page.locator('.flag-list').getByText('Shared mailbox such as careers@.')).toBeVisible();
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);

    // The problem report keeps formula-looking values inert.
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download all as CSV' }).click();
    const file = await download;
    const text = await (await file.createReadStream()).toArray();
    const csv = Buffer.concat(text as Buffer[]).toString('utf8');
    expect(csv).toContain("'=1+2");
    expect(csv).not.toMatch(/,=1\+2/);

    // The lead source is required: the Import button waits, and the error box explains why until it is filled.
    const sourceField = page.getByLabel('Lead source (Required)');
    const required = page.getByText(
      'Source name is required. Please enter where these leads came from before proceeding with the import.',
    );
    await expect(required).toBeVisible();
    await expect(sourceField).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('button', { name: /^Import \d/ })).toBeDisabled();
    await sourceField.fill('   ');
    await expect(required).toBeVisible();
    await expect(page.getByRole('button', { name: /^Import \d/ })).toBeDisabled();
    await expectAccessible(page);
    await sourceField.fill('Manual Research');
    await expect(required).toBeHidden();
    await expect(sourceField).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('button', { name: /^Import \d/ })).toBeEnabled();

    await finishImport(page);
    await expect(page.locator('.tally__item').filter({ hasText: 'New lead' })).toContainText('3');
    await expectAccessible(page);

    await page.getByRole('link', { name: 'View these leads' }).click();
    const table = page.getByRole('region', { name: /^Leads, 3 results/ });
    await expect(table).toBeVisible();
    await expect(page.getByRole('list', { name: 'Active filters' })).toContainText('Import: synthetic.csv');
    await expect(table).toContainText('Ada Lovelace');
    await expect(table).toContainText('Shared mailbox');
    await expect(table).toContainText('Domain differs');
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);

    // Search narrows the table and the address keeps the filter.
    await page.getByLabel('Search leads').fill('grace');
    await expect(page.getByRole('region', { name: /^Leads, 1 result/ })).toBeVisible();
    await expect(page).toHaveURL(/q=grace/);

    // The lead panel shows the supplier's claim separately from ColdOutbox's own checks.
    await page.getByRole('button', { name: /^Grace Hopper/ }).click();
    const panel = page.getByRole('dialog', { name: 'Grace Hopper' });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Their claim, not a ColdOutbox check');
    await expect(panel).toContainText('This does not show that the mailbox exists');
    await expect(panel).toContainText('Synthetic supplier');
    await expectAccessible(page);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(page.getByRole('button', { name: /^Grace Hopper/ })).toBeFocused();
  });
});

test.describe('refused files', () => {
  // The server answers 422 on purpose here.
  test.use({ expectedFailures: { urls: [/\/api\/v1\/workspaces\/[0-9a-f-]{36}\/imports\?name=/] } });

  test('refuses a file that cannot be read, with a plain reason', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('jules'));
    await openSection(page, 'Imports');
    await expect(page.getByRole('heading', { name: 'No imports yet.' })).toBeVisible();
    await page.getByRole('link', { name: 'Import a file' }).first().click();
    await page
      .locator('input[type=file]')
      .setInputFiles({ name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF') });
    await expect(page.getByRole('alert')).toContainText('Choose a CSV file or an .xlsx workbook');
    await page
      .locator('input[type=file]')
      .setInputFiles({ name: 'empty.csv', mimeType: 'text/csv', buffer: Buffer.from('Email,Name\n') });
    await expect(page.getByRole('alert')).toContainText('This file has a header but no rows below it.');
    await expectAccessible(page);
  });
});

test.describe('the lead table', () => {
  test('sorts, pages and filters by the facet counts @desktop-only', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('kira'));
    const rows = ['Email,Company,Job Title,Tags'];
    for (let i = 0; i < 60; i += 1)
      rows.push(
        `p${String(i).padStart(3, '0')}@co${String(i % 7)}.example,Co ${String(i % 7)},Role ${String(i)},${i % 2 ? 'even' : 'odd'}`,
      );
    await uploadFile(page, 'sixty.csv', rows.join('\n'));
    await finishImport(page);
    await openSection(page, 'Leads');
    await expect(page.getByText('1–50 of 60')).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByText('51–60 of 60')).toBeVisible();
    await page.getByRole('button', { name: 'Name and address' }).click();
    await expect(page.getByRole('columnheader', { name: /Name and address/ })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
    await expect(page.locator('.grid--leads tbody tr').first()).toContainText('p000@co0.example');
    await (await openFilters(page)).getByRole('button', { name: /^odd/ }).click();
    await expect(page.getByText('1–30 of 30')).toBeVisible();
    await closeFilters(page);
    await expect(page.getByRole('list', { name: 'Active filters' })).toContainText('Tag: odd');
    await page.getByRole('button', { name: 'Remove filter Tag: odd' }).click();
    await expect(page.getByText('1–50 of 60')).toBeVisible();
    // Keyboard: the first row opens with Enter and Escape returns.
    await page.locator('.cell-open').first().focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.cell-open').first()).toBeFocused();
  });
});

test.describe('who can see and import leads', () => {
  test('a reviewer can look but not import, and a viewer is told why there is nothing', async ({
    page,
    google,
    browser,
    baseURL,
    problems,
  }) => {
    test.setTimeout(120_000);
    const owner = syntheticIdentity('lior');
    await signInAs(page, google, owner);
    await uploadFile(page, 'team.csv', 'Email,Company\nshared@team.example,Team Co\n');
    await finishImport(page);
    for (const [label, role] of [
      ['milareviewer', 'Reviewer'],
      ['nedviewer', 'Viewer'],
    ] as const) {
      await openSection(page, 'Team');
      await expect(page.getByRole('heading', { level: 1, name: 'Team' })).toBeVisible();
      // Let the member and invitation lists finish loading, so the reload cancels nothing.
      await expect(page.getByRole('list', { name: 'Members' })).toBeVisible();
      await expect(page.getByText('Loading invitations')).toHaveCount(0);
      // A fresh page, so the link field cannot still show the previous invitation.
      await settle(page);
      await page.reload();
      const who = syntheticIdentity(label);
      await page.getByRole('button', { name: 'Invite member' }).click();
      const invite = page.getByRole('dialog', { name: 'Invite member' });
      await expect(invite).toBeVisible();
      await invite.getByLabel('Google account email').fill(who.email);
      await invite.getByLabel('Role', { exact: true }).selectOption({ label: role });
      await invite.getByRole('button', { name: 'Create invitation link' }).click();
      const linkField = invite.getByLabel('Invitation link');
      await expect(linkField).toHaveValue(/\/invite#[A-Za-z0-9_-]{43}$/);
      const link = await linkField.inputValue();
      // The link is shown once; closing the dialog returns to the team lists.
      await invite.getByRole('button', { name: 'Done' }).click();
      await expect(invite).toBeHidden();
      const profile = await openProfile(browser, baseURL ?? '', problems);
      try {
        profile.google.as(who);
        await profile.page.goto(link);
        await profile.page.getByRole('button', { name: 'Continue with Google' }).click();
        await profile.page.getByRole('button', { name: /^Join / }).click();
        await expect(profile.page.getByText(`You are a ${role} here.`)).toBeVisible();
        if (role === 'Reviewer') {
          await openSection(profile.page, 'Leads');
          await expect(profile.page.getByRole('region', { name: /^Leads, 1 result/ })).toBeVisible();
          await expect(profile.page.getByRole('link', { name: 'Import a file' })).toHaveCount(0);
          await expect(profile.page.getByRole('button', { name: 'Add a lead' })).toHaveCount(0);
          await expect(profile.page.getByRole('checkbox')).toHaveCount(0);
          await profile.page.getByRole('button', { name: /shared@team\.example/ }).click();
          await expect(profile.page.getByRole('dialog')).toBeVisible();
          await expect(profile.page.getByRole('form', { name: 'Edit lead' })).toHaveCount(0);
          await profile.page.keyboard.press('Escape');
        } else {
          await expect(profile.page.getByRole('link', { name: 'Leads', exact: true })).toHaveCount(0);
          await settle(profile.page);
          await profile.page.goto(`${new URL(profile.page.url()).pathname}/leads`);
          await expect(profile.page.getByRole('heading', { name: 'Your role does not include leads.' })).toBeVisible();
          await expectAccessible(profile.page);
        }
      } finally {
        await profile.context.close();
      }
    }
  });
});

test.describe('lead safety', () => {
  test('shows domain results and stops contact with one address', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('wren'));
    await uploadFile(
      page,
      'domains.csv',
      'Email,First Name\nok@fine-mx.test,Ok\ngone@lost-nxdomain.test,Gone\nno@refuse-nullmx.test,No\n',
    );
    await finishImport(page);
    await openSection(page, 'Leads');
    // Domain checks run in the background with fixed test answers; the counts refresh on reload.
    await expect(async () => {
      await settle(page);
      await page.reload();
      await expect(page.getByText(/Domains checked: 3/)).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await expect(page.getByRole('region', { name: /^Leads, 3 results/ })).toBeVisible();
    // The facets are in the Filters popover on every screen size.
    const sidebar = await openFilters(page);
    await sidebar.getByRole('button', { name: /Domain cannot receive mail/ }).click();
    const table = page.getByRole('region', { name: /^Leads, 2 results/ });
    await expect(table).toContainText('Domain not found');
    await expect(table).toContainText('Refuses mail');
    await closeFilters(page);
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Remove filter Domain cannot receive mail' }).click();
    await page.getByRole('button', { name: /^Ok ok@fine-mx\.test/ }).click();
    const panel = page.getByRole('dialog', { name: 'Ok' });
    await expect(panel).toContainText('The domain names mail servers (MX).');
    await expect(panel).toContainText('never one mailbox');
    await panel.getByRole('button', { name: 'Do not contact' }).click();
    const confirm = page.getByRole('dialog', { name: 'Stop all contact with this address?' });
    await confirm.getByLabel('Note (optional)').fill('Asked to stop');
    await expectAccessible(page);
    await confirm.getByRole('button', { name: 'Do not contact' }).click();
    await expect(panel).toContainText('On the do-not-contact list.');
    // An owner can withdraw a mistaken manual entry, with a reason.
    await expect(panel.getByRole('button', { name: 'Withdraw do-not-contact' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: /^Leads, 3 results/ })).toContainText('Do not contact');
  });
});

test.describe('working with leads', () => {
  test('bulk stage with a review, editing, adding, exporting and stage settings', async ({ page, google }) => {
    test.setTimeout(90_000);
    await signInAs(page, google, syntheticIdentity('tamsin'));
    await uploadFile(
      page,
      'work.csv',
      'Email,First Name,Last Name,Company\nada@acme.example,Ada,Lovelace,Acme\ngrace@navy.example,Grace,Hopper,Navy\nlin@labs.example,Lin,Wu,Labs\n',
    );
    await finishImport(page);
    await openSection(page, 'Leads');
    await expect(page.getByRole('region', { name: /^Leads, 3 results/ })).toBeVisible();

    // Select the page, choose a stage, review the server's count, then apply.
    // Phones hide the table heading, so they get their own page checkbox.
    await (
      test.info().project.name === 'phone'
        ? page.getByLabel('Select the leads on this page')
        : page.getByRole('checkbox', { name: 'Select every lead on this page' })
    ).check();
    const bar = page.getByRole('region', { name: 'Selected leads' });
    await expect(bar).toContainText('3 leads selected');
    await bar.getByLabel('Action for the selected leads').selectOption('set_stage');
    await bar.getByLabel('Stage for the selected leads').selectOption({ label: 'Shortlisted' });
    await bar.getByRole('button', { name: 'Review change' }).click();
    const review = page.getByRole('dialog', { name: 'Review the change' });
    await expect(review).toContainText(/This will set the stage to “Shortlisted”/);
    await expectAccessible(page);
    await review.getByRole('button', { name: /^Apply to/ }).click();
    await expect(page.getByText(/^Done: 3 leads changed/)).toBeVisible();
    await expect(page.getByRole('region', { name: /^Leads, 3 results/ })).toContainText('Shortlisted');

    // Edit one lead in the side panel.
    await page.getByRole('button', { name: /^Ada Lovelace/ }).click();
    const panel = page.getByRole('dialog', { name: 'Ada Lovelace' });
    const editor = panel.getByRole('form', { name: 'Edit lead' });
    await editor.getByLabel('Company', { exact: true }).fill('Acme Labs');
    await editor.getByLabel('Tags').fill('warm, referral');
    await editor.getByRole('button', { name: 'Save changes' }).click();
    await expect(editor.getByRole('status')).toHaveText('Saved.');
    await expectAccessible(page);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(page.getByRole('region', { name: /^Leads, 3 results/ })).toContainText('Acme Labs');

    // Add a lead by hand; a formula-looking value stays inert in the export.
    await page.getByRole('button', { name: 'Add a lead' }).click();
    const adding = page.getByRole('dialog', { name: 'Add a lead' });
    await adding.getByLabel('Email address').fill('nia@fresh.example');
    await adding.getByLabel('First name').fill('Nia');
    await adding.getByLabel('Company').fill('=SUM(1,2)');
    await expectAccessible(page);
    await adding.getByRole('button', { name: 'Add lead' }).click();
    await expect(page.getByText('Lead added.')).toBeVisible();
    await expect(page.getByRole('dialog', { name: /Nia/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: /^Leads, 4 results/ })).toBeVisible();

    const download = page.waitForEvent('download');
    await openMore(page);
    await page.getByRole('button', { name: 'Export 4 leads' }).click();
    const file = await download;
    const csv = Buffer.concat((await (await file.createReadStream()).toArray()) as Buffer[]).toString('utf8');
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('nia@fresh.example');
    expect(csv).toContain('Acme Labs');
    expect(csv).toContain("'=SUM(1,2)");
    expect(csv.split('\r\n').filter((l) => l.trim() !== '')).toHaveLength(5);

    // Stages are the workspace's own and can be added and renamed.
    if (!(await page.getByRole('link', { name: 'Stages and lists' }).isVisible())) await openMore(page);
    await page.getByRole('link', { name: 'Stages and lists' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Stages and lists' })).toBeVisible();
    const stages = page.getByRole('region', { name: 'Stages' });
    await expect(stages.getByText('3 leads')).toBeVisible();
    await stages.getByLabel('New stage').fill('Phone screen');
    await stages.getByRole('button', { name: 'Add stage' }).click();
    await expect(stages.getByRole('textbox', { name: 'Stage name' }).last()).toHaveValue('Phone screen');
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
  });
});

test.describe('a bulk review that cannot count', () => {
  // The preview answers 409 on purpose here (review finding: the dialog used to trap the person).
  test.use({ expectedFailures: { urls: [/\/leads\/bulk\/preview$/] } });

  test('can still be cancelled with Cancel or Escape', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('ugo'));
    await uploadFile(page, 'two.csv', 'Email\na@one.example\nb@two.example\n');
    await finishImport(page);
    await openSection(page, 'Leads');
    await expect(page.getByRole('region', { name: /^Leads, 2 results/ })).toBeVisible();
    await page.route('**/leads/bulk/preview', (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'target_not_found', message: 'That list no longer exists.', requestId: 'req-test' },
        }),
      }),
    );
    await (
      test.info().project.name === 'phone'
        ? page.getByLabel('Select the leads on this page')
        : page.getByRole('checkbox', { name: 'Select every lead on this page' })
    ).check();
    const bar = page.getByRole('region', { name: 'Selected leads' });
    await bar.getByLabel('Action for the selected leads').selectOption('archive');
    await bar.getByRole('button', { name: 'Review change' }).click();
    const review = page.getByRole('dialog', { name: 'Review the change' });
    await expect(review.getByRole('alert')).toContainText('That list no longer exists.');
    await expect(review.getByRole('button', { name: 'Apply' })).toBeDisabled();
    await expect(review.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(review).toBeHidden();
    await bar.getByRole('button', { name: 'Review change' }).click();
    await review.getByRole('button', { name: 'Cancel' }).click();
    await expect(review).toBeHidden();
  });
});

test.describe('importing the same file again', () => {
  test('says plainly that nothing changes, and tells repeated file names apart by time', async ({ page, google }) => {
    await signInAs(page, google, syntheticIdentity('quinn'));
    const body = 'Email,First Name\nrepeat@one.example,Rae\n';
    await uploadFile(page, 'repeat.csv', body);
    await finishImport(page);
    await uploadFile(page, 'repeat.csv', body);
    await expect(page.getByRole('note').filter({ hasText: 'Importing this file changes no lead' })).toBeVisible();
    await finishImport(page);
    await expect(page.getByRole('heading', { name: 'Imported: no leads changed' })).toBeVisible();
    await expect(page.getByText(/so no lead changed/)).toBeVisible();
    await expectAccessible(page);

    await openSection(page, 'Leads');
    const sidebar = await openFilters(page);
    // Two imports of repeat.csv, each with its own time.
    await expect(sidebar.getByRole('button', { name: /^repeat\.csv/ })).toHaveCount(2);
    await expect(
      sidebar
        .getByRole('button', { name: /^repeat\.csv/ })
        .first()
        .locator('time'),
    ).toBeVisible();
  });
});

test.describe('lists from the lead table', () => {
  test('make a list in the sidebar, add one lead in its panel and several from the bulk bar', async ({
    page,
    google,
  }) => {
    test.setTimeout(90_000);
    const phone = test.info().project.name === 'phone';
    await signInAs(page, google, syntheticIdentity('lister'));
    await uploadFile(
      page,
      'lists.csv',
      'Email,First Name\none@l.example,One\ntwo@l.example,Two\nthree@l.example,Three\n',
    );
    await finishImport(page);
    await openSection(page, 'Leads');
    await expect(page.getByRole('region', { name: /^Leads, 3 results/ })).toBeVisible();
    const sidebar = await openFilters(page);
    await expect(sidebar.getByText('No lists yet.', { exact: false })).toBeVisible();
    await expect(sidebar.getByRole('button', { name: 'Create' })).toBeDisabled();
    await sidebar.getByLabel('New list name').fill('Warm intros');
    await sidebar.getByRole('button', { name: 'Create' }).click();
    await expect(sidebar.getByRole('status').filter({ hasText: 'List “Warm intros” created' })).toBeVisible();
    // The list's own filter, in the Lists group; its origin filter is named "Imported through Warm intros".
    await expect(
      sidebar.getByRole('region', { name: 'Lists' }).getByRole('button', { name: /^Warm intros/ }),
    ).toBeVisible();
    await expect(
      sidebar
        .getByRole('region', { name: 'Imported through' })
        .getByRole('button', { name: 'Imported through Warm intros' }),
    ).toBeVisible();
    await closeFilters(page);

    // One lead, from its panel.
    await page.getByRole('button', { name: /^One one@l\.example/ }).click();
    const panel = page.getByRole('dialog', { name: 'One' });
    const lists = panel.getByRole('group', { name: 'Lists' });
    await lists.getByRole('checkbox', { name: 'Warm intros' }).check();
    await expect(lists.getByRole('status')).toHaveText('Added to “Warm intros”.');
    await expectAccessible(page);
    await lists.getByLabel('New list').fill('Referrals');
    await lists.getByRole('button', { name: 'Create and add' }).click();
    await expect(lists.getByRole('checkbox', { name: 'Referrals' })).toBeChecked();
    await expect(panel.getByText('Added to the list "Referrals".')).toBeVisible();
    await page.keyboard.press('Escape');

    // Several leads, from the bulk bar, into a list made on the spot.
    await (
      phone
        ? page.getByLabel('Select the leads on this page')
        : page.getByRole('checkbox', { name: 'Select every lead on this page' })
    ).check();
    const bar = page.getByRole('region', { name: 'Selected leads' });
    await expect(bar.getByLabel('Action for the selected leads').locator('option').nth(1)).toHaveText('Add to a list');
    await bar.getByLabel('Action for the selected leads').selectOption('add_to_list');
    await bar.getByLabel('List for the selected leads').selectOption({ label: 'New list…' });
    await bar.getByLabel('Name of the new list (Required)').fill('Batch A');
    await bar.getByRole('button', { name: 'Create list' }).click();
    await expect(bar.getByLabel('List for the selected leads')).toHaveValue(/[0-9a-f-]{36}/);
    await bar.getByRole('button', { name: 'Review change' }).click();
    await page
      .getByRole('dialog', { name: 'Review the change' })
      .getByRole('button', { name: /^Apply to/ })
      .click();
    await expect(page.getByText('Done: 3 leads changed.')).toBeVisible();
    await expect(page.getByRole('region', { name: /^Leads, 3 results/ })).toContainText('Batch A');

    if (!phone) {
      // The filters live in a popover, so the table always has the whole width; they open and close from
      // the Filters button. Review finding: on a narrow screen they must stay reachable too.
      await openFilters(page);
      await closeFilters(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByRole('button', { name: /^Filters/ })).toBeVisible();
      await openFilters(page);
      await closeFilters(page);
      await page.setViewportSize({ width: 1440, height: 900 });
    }

    // Review finding: "New list…" chosen for Add never carries into Remove.
    await (
      phone
        ? page.getByLabel('Select the leads on this page')
        : page.getByRole('checkbox', { name: 'Select every lead on this page' })
    ).check();
    await bar.getByLabel('Action for the selected leads').selectOption('add_to_list');
    await bar.getByLabel('List for the selected leads').selectOption({ label: 'New list…' });
    await bar.getByLabel('Action for the selected leads').selectOption('remove_from_list');
    await expect(bar.getByLabel('List for the selected leads')).toHaveValue('');
    await expect(bar.getByRole('button', { name: 'Review change' })).toBeDisabled();
    await expectNoHorizontalScroll(page);
  });
});
