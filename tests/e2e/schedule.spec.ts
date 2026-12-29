/**
 * Schedule and limits shows the campaign's chosen senders (final revamp): a clear message with none,
 * a single-mailbox view with one, and domain groups with several, switching as the choice changes.
 * Simulated mailboxes through the local provider double only; nothing is sent.
 */
import type { Page } from '@playwright/test';
import { expectAccessible } from './a11y.ts';
import { expect, openSection, settle, signInAs, test } from './fixtures.ts';
import { connectThroughUi, openMailboxes, unique } from './mail-helpers.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

test('schedule shows none, one or several senders and follows the choice @desktop-only', async ({ page, google }) => {
  await signInAs(page, google, syntheticIdentity('scheduler'));
  await openMailboxes(page);
  const boxes = [unique('one', 'alpha.test'), unique('two', 'alpha.test'), unique('three', 'beta.test')];
  for (const b of boxes) await connectThroughUi(page, 'google', b);

  await openSection(page, 'Campaigns');
  await page.getByRole('button', { name: 'Create campaign' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Campaign name/).fill('Schedule senders');
  await dialog.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Schedule senders' })).toBeVisible();
  const base = page.url().split('?')[0] ?? '';
  const panel = page.locator('.schedule-senders');

  await settle(page);
  await page.goto(`${base}?step=schedule`);
  await expect(panel.getByRole('heading', { name: 'No senders selected' })).toBeVisible();
  await panel.getByRole('button', { name: 'Select senders' }).click();
  await expect(page).toHaveURL(/step=senders/);

  // One mailbox: the single view.
  await page.getByRole('checkbox', { name: new RegExp(boxes[0] ?? '') }).check();
  await page.getByRole('button', { name: /Schedule and limits/ }).click();
  await expect(panel.getByRole('heading', { name: 'Sending from one mailbox' })).toBeVisible();
  await expect(panel).toContainText(boxes[0] ?? '');
  // The one-mailbox form, with its own controls.
  const banner = page.locator('.sched-mode');
  const tip =
    'We recommend using one mailbox per campaign for simpler scheduling, easier management and less confusion.';
  await expect(banner).toHaveAttribute('data-mode', 'simple');
  await expect(banner).toContainText(
    'You’re using Simple mode because one mailbox is selected. Select multiple mailboxes in Senders to unlock Advanced mode.',
  );
  await expect(banner).toContainText(tip);
  const single = page.locator('[data-form="single"]');
  await expect(single.getByRole('heading', { name: `When ${boxes[0] ?? ''} sends` })).toBeVisible();
  await expect(single.getByLabel('Emails per day from this mailbox')).toHaveValue('30');
  await expect(page.locator('[data-form="multi"]')).toHaveCount(0);
  await single.getByLabel('Start date').fill('2099-01-05');
  await single.getByLabel('Emails per day from this mailbox').fill('25');
  await expect(page.getByText('A fixed ceiling of 2,000 messages')).toHaveCount(0);
  await expect(page.getByText('One message to a person per day')).toHaveCount(0);
  await expectAccessible(page);
  await page.screenshot({ path: 'test-results/writing/12-schedule-one.png', fullPage: true });

  // Several: grouped by domain, with the count; the view switches without a reload.
  await panel.getByRole('button', { name: 'Change senders' }).click();
  await page.getByRole('checkbox', { name: new RegExp(boxes[1] ?? '') }).check();
  await page.getByRole('checkbox', { name: new RegExp(boxes[2] ?? '') }).check();
  await page.getByRole('button', { name: /Schedule and limits/ }).click();
  await expect(panel.getByRole('heading', { name: 'Sending from 3 mailboxes on 2 domains' })).toBeVisible();
  await expect(panel.locator('.schedule-senders__group')).toHaveCount(2);
  await expect(panel.locator('.schedule-senders__group', { hasText: 'alpha.test' })).toContainText('2 mailboxes');
  // The multi-mailbox form replaces it, and the values typed before (saved on the way) are kept.
  await expect(banner).toHaveAttribute('data-mode', 'advanced');
  await expect(banner).toContainText('You’re using Advanced mode because multiple mailboxes are selected.');
  await expect(banner).toContainText(tip);
  const multi = page.locator('[data-form="multi"]');
  await expect(page.locator('[data-form="single"]')).toHaveCount(0);
  await expect(multi.getByRole('heading', { name: 'Shared schedule' })).toBeVisible();
  await expect(multi.getByLabel('Start date')).toHaveValue('2099-01-05');
  await expect(multi.getByLabel('Each mailbox, per day')).toHaveValue('25');
  const capacity = multi.locator('.sched-capacity');
  await expect(capacity.getByRole('row', { name: /alpha\.test/ })).toContainText('50');
  await expect(capacity.getByRole('row', { name: /Campaign total/ })).toContainText('75');
  await multi.getByLabel('Each domain, per day').fill('40');
  await expect(capacity.getByRole('row', { name: /alpha\.test/ })).toContainText('Domain limit');
  await expect(page.getByText('A fixed ceiling of 2,000 messages')).toHaveCount(0);
  await expectAccessible(page);
  await page.screenshot({ path: 'test-results/writing/13-schedule-many.png', fullPage: true });
  // "Senders" in the banner opens the Senders step.
  await settle(page);
  await banner.getByRole('button', { name: 'Senders' }).click();
  await expect(page).toHaveURL(/step=senders/);
});

const shot = (name: string) => `test-results/schedule-patterns/${name}.png`;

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

test('sending patterns, live figures, capacity notes and the preview in both modes @desktop-only', async ({
  page,
  google,
}) => {
  await signInAs(page, google, syntheticIdentity('pattern-planner'));
  await openMailboxes(page);
  const boxes = [unique('north', 'alpha.test'), unique('south', 'alpha.test'), unique('east', 'beta.test')];
  for (const b of boxes) await connectThroughUi(page, 'google', b);
  const ws = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
  const leads: string[] = [];
  for (let i = 0; i < 12; i += 1)
    leads.push(
      (
        await api<{ id: string }>(page, 'POST', `/workspaces/${ws}/leads`, {
          email: `person${String(i)}@company${String(i)}.example`,
          fields: { firstName: `Person ${String(i)}`, company: `Company ${String(i)}` },
        })
      ).id,
    );
  const overview = await api<{ domains: { mailboxes: { id: string; email: string }[] }[] }>(
    page,
    'GET',
    `/workspaces/${ws}/mailboxes`,
  );
  const idOf = (email: string) => overview.domains.flatMap((d) => d.mailboxes).find((m) => m.email === email)?.id ?? '';

  await openSection(page, 'Campaigns');
  await page.getByRole('button', { name: 'Create campaign' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Campaign name/).fill('Patterns');
  await dialog.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Patterns' })).toBeVisible();
  const id = /campaigns\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
  // Audience, one sender and a schedule starting tomorrow (UTC), set through the API with synthetic data.
  const c0 = await api<{ revision: number }>(page, 'GET', `/workspaces/${ws}/campaigns/${id}`);
  await api(page, 'POST', `/workspaces/${ws}/campaigns/${id}/audience`, {
    expectedRevision: c0.revision,
    addLeadIds: leads,
  });
  await api(page, 'POST', `/workspaces/${ws}/campaigns/${id}/permissions`, {
    allMissing: true,
    audienceDigest: (
      await api<{ permissionTargets: { digest: string } }>(page, 'GET', `/workspaces/${ws}/campaigns/${id}/checks`)
    ).permissionTargets.digest,
    basis: 'assessed',
    reference: 'Synthetic browser test',
  });
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const c1 = await api<{ revision: number; name: string; settings: Record<string, unknown> & { schedule: object } }>(
    page,
    'GET',
    `/workspaces/${ws}/campaigns/${id}`,
  );
  await api(page, 'PUT', `/workspaces/${ws}/campaigns/${id}`, {
    expectedRevision: c1.revision,
    name: c1.name,
    settings: {
      ...c1.settings,
      senders: { mailboxIds: [idOf(boxes[0] ?? '')] },
      schedule: {
        ...c1.settings.schedule,
        timeZone: 'UTC',
        startDate: tomorrow,
        endDate: null,
        days: [1, 2, 3, 4, 5, 6, 7],
        windowStart: '08:30',
        windowEnd: '13:00',
        excluded: [],
      },
    },
  });
  await page.goto(`/w/${ws}/campaigns/${id}?step=schedule`);

  // Simple mode: the three patterns, randomized by default for a new campaign.
  await expect(page.locator('.sched-mode')).toHaveAttribute('data-mode', 'simple');
  const single = page.locator('[data-form="single"]');
  await expect(single.getByRole('heading', { name: 'Sending pattern' })).toBeVisible();
  for (const name of ['Randomized distribution', 'Fixed distribution', 'Custom interval'])
    await expect(single.getByRole('radio', { name })).toBeVisible();
  await expect(single.getByRole('radio', { name: 'Randomized distribution' })).toBeChecked();
  const facts = single.getByTestId('pattern-facts');
  // 12 people in a 270-minute window: about one every 22 minutes 30 seconds on average.
  await expect(facts).toContainText('Estimated average gap');
  await expect(facts).toContainText('22 minutes 30 seconds');
  await expect(facts).toContainText('Estimated last send');
  await expect(single.getByTestId('custom-interval')).toHaveCount(0);
  await expect(page.getByText('Pace per mailbox')).toHaveCount(0);
  await expect(page.getByText('A fixed ceiling of 2,000 messages')).toHaveCount(0);
  await single.getByRole('heading', { name: 'Sending pattern' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('1-simple-randomized') });

  // The preview: collapsed by default, then the day's estimated times.
  const preview = single.getByTestId('schedule-preview');
  await expect(preview).not.toHaveAttribute('open', '');
  await preview.getByText('Preview sending schedule').click();
  const summary = preview.getByTestId('preview-summary');
  await expect(summary).toContainText('Total planned');
  await expect(summary).toContainText('12');
  await expect(preview).toContainText('Estimates only');
  await preview.getByText(/^Estimated sending times \(/).click();
  await expect(preview.getByRole('row')).toHaveCount(13);
  await expectAccessible(page);
  await preview.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('5-preview-expanded') });

  // Fixed: a regular interval, stated exactly.
  await single.getByText('Fixed distribution').click();
  await expect(single.getByRole('radio', { name: 'Fixed distribution' })).toBeChecked();
  await expect(single.getByText('Approximately one email every 22 minutes 30 seconds.')).toBeVisible();
  await expect(preview.getByRole('cell', { name: /^08:30:00/ })).toBeVisible();
  await expect(preview.getByRole('cell', { name: /^08:52:30/ })).toBeVisible();
  await single.getByRole('heading', { name: 'Sending pattern' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('2-simple-fixed') });

  // Custom: its fields appear, invalid values explain themselves, and the capacity note follows the values.
  await single.getByText('Custom interval').click();
  const custom = single.getByTestId('custom-interval');
  await expect(custom).toBeVisible();
  await custom.getByLabel('Minimum interval').fill('1');
  await expect(custom.getByRole('alert')).toContainText('cannot be below 2 minutes');
  await custom.getByLabel('Minimum interval').fill('15');
  await custom.getByLabel('Maximum interval').fill('10');
  await expect(custom.getByRole('alert')).toContainText('cannot be shorter than the minimum');
  await custom.getByLabel('Maximum interval').fill('20');
  await expect(custom.getByRole('alert')).toHaveCount(0);
  const capNote = single.locator('[data-note="custom-cap"]');
  await expect(capNote).toContainText('You selected 30 emails a day with a minimum interval of 15 minutes. Only 18');
  await single.getByRole('heading', { name: 'Sending pattern' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('3-custom-interval') });
  await capNote.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('6-capacity-warning') });
  await single.getByLabel('Emails per day from this mailbox').fill('18');
  await expect(capNote).toHaveCount(0);

  // Saved and still there after a reload.
  await page.getByRole('button', { name: 'Save draft' }).click();
  await settle(page);
  await page.reload();
  await expect(single.getByRole('radio', { name: 'Custom interval' })).toBeChecked();
  await expect(single.getByTestId('custom-interval').getByLabel('Minimum interval')).toHaveValue('15');
  await expect(single.getByTestId('custom-interval').getByLabel('Maximum interval')).toHaveValue('20');

  // Advanced mode with three mailboxes on two domains: the same choices, kept, plus per-mailbox views.
  await page.locator('.schedule-senders').getByRole('button', { name: 'Change senders' }).click();
  await page.getByRole('checkbox', { name: new RegExp(boxes[1] ?? '') }).check();
  await page.getByRole('checkbox', { name: new RegExp(boxes[2] ?? '') }).check();
  await page.getByRole('button', { name: /Schedule and limits/ }).click();
  await expect(page.locator('.sched-mode')).toHaveAttribute('data-mode', 'advanced');
  const multi = page.locator('[data-form="multi"]');
  await expect(multi.getByRole('radio', { name: 'Custom interval' })).toBeChecked();
  await multi.getByText('Randomized distribution').click();
  const multiPreview = multi.getByTestId('schedule-preview');
  await multiPreview.getByText('Preview sending schedule').click();
  const view = multiPreview.getByLabel('View');
  await expect(view.locator('option')).toHaveText(['Combined schedule', 'By domain', ...boxes]);
  await view.selectOption({ label: 'By domain' });
  await expect(multiPreview.locator('.sched-timeline__row')).toHaveCount(2);
  await view.selectOption({ label: 'Combined schedule' });
  await expectAccessible(page);
  await multi.getByRole('heading', { name: 'Sending pattern' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('4-advanced-multi'), fullPage: true });

  // Dark appearance and a phone-sized layout: nothing spills sideways.
  await page.emulateMedia({ colorScheme: 'dark' });
  await multi.getByRole('heading', { name: 'Sending pattern' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('7-advanced-dark') });
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await multi.getByRole('heading', { name: 'Sending pattern' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('8-phone-dark') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: shot('9-phone-light') });
});
