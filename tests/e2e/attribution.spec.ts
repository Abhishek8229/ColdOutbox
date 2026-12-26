/**
 * Mailbox-specific website attribution in the browser against the production build, with simulated
 * mailboxes and synthetic leads only: a mailbox's link is off until set up under Mailboxes and is
 * checked as typed; a campaign turns it on separately above the structure cards, which then adapt
 * (and restore when it is turned off); the distribution tables in Steps 3, 4 and 5 show each mailbox's
 * link; and two recipients' previews show the link of the mailbox actually assigned to each.
 * Nothing is sent, no AI request is made and no analytics request leaves the machine.
 */
import type { Page } from '@playwright/test';
import { expect, openSection, settle, signInAs, test } from './fixtures.ts';
import { connectThroughUi, openMailboxes, unique } from './mail-helpers.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const shot = (name: string) => `test-results/attribution/${name}.png`;
const LINKS = ['https://portfolio.example?ref=m1', 'https://portfolio.example?ref=m2'] as const;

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

test('website attribution: mailboxes, campaign switch, dynamic structures and per-recipient links @desktop-only', async ({
  page,
  google,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, google, syntheticIdentity('attribution-owner'));
  await openMailboxes(page);
  const boxes = [unique('alex', 'alpha.test'), unique('blair', 'beta.test')] as const;
  for (const b of boxes) await connectThroughUi(page, 'google', b);
  const ws = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
  const row = (email: string) => page.locator('li.mailbox', { hasText: email });
  const toggle = (email: string) => row(email).getByRole('switch', { name: 'Website attribution' });

  // 1. Off for every mailbox until set up; the link is checked as typed and on the server.
  for (const b of boxes) await expect(toggle(b)).not.toBeChecked();
  await page.screenshot({ path: shot('1-mailboxes-off'), fullPage: true });
  await toggle(boxes[0]).check({ force: true });
  const field = row(boxes[0]).getByLabel('Website URL with reference code');
  await field.fill('https://portfolio.example?ref=m1&utm_source=mail');
  await row(boxes[0]).getByRole('button', { name: 'Save' }).click();
  await expect(row(boxes[0])).toContainText('Only the ref parameter is allowed');
  await page.screenshot({ path: shot('2-mailbox-invalid-link'), fullPage: true });
  await field.fill(LINKS[0]);
  await row(boxes[0]).getByRole('button', { name: 'Save' }).click();
  await expect(row(boxes[0])).toContainText('portfolio.example?ref=m1');
  await toggle(boxes[1]).check({ force: true });
  await row(boxes[1]).getByLabel('Website URL with reference code').fill(LINKS[1]);
  await row(boxes[1]).getByRole('button', { name: 'Save' }).click();
  await expect(row(boxes[1])).toContainText('portfolio.example?ref=m2');
  for (const b of boxes) await expect(toggle(b)).toBeChecked();
  await page.screenshot({ path: shot('3-mailboxes-on'), fullPage: true });

  // A campaign with four synthetic people and both mailboxes.
  const leads: string[] = [];
  for (const [email, firstName, company] of [
    ['priya@one.example', 'Priya', 'One Labs'],
    ['omar@two.example', 'Omar', 'Two Works'],
    ['lena@three.example', 'Lena', 'Three Co'],
    ['kofi@four.example', 'Kofi', 'Four Ltd'],
  ])
    leads.push(
      (await api<{ id: string }>(page, 'POST', `/workspaces/${ws}/leads`, { email, fields: { firstName, company } }))
        .id,
    );
  await openSection(page, 'Campaigns');
  await page.getByRole('button', { name: 'Create campaign' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Campaign name/).fill('Portfolio outreach');
  await dialog.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Portfolio outreach' })).toBeVisible();
  const id = /campaigns\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
  const c = await api<{ revision: number }>(page, 'GET', `/workspaces/${ws}/campaigns/${id}`);
  await api(page, 'POST', `/workspaces/${ws}/campaigns/${id}/audience`, {
    expectedRevision: c.revision,
    addLeadIds: leads,
  });
  const at = (q: string) => page.goto(`/w/${ws}/campaigns/${id}?${q}`);

  await at('step=senders');
  for (const b of boxes) await page.getByRole('checkbox', { name: new RegExp(b) }).check();
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Unsaved changes')).toBeHidden();
  const split = page.locator('.sender-split');
  await expect(split.getByRole('columnheader', { name: 'Attribution link' })).toHaveCount(0);

  // 2. Step 4: off by default, the structure cards as they always were.
  await at('step=messages');
  const campaignSwitch = page.getByRole('switch', { name: 'Use mailbox-specific website attribution' });
  await expect(campaignSwitch).not.toBeChecked();
  await page.getByRole('combobox', { name: 'Outreach type' }).selectOption('job');
  const card = page.locator('.structure-card', { hasText: 'Direct job enquiry' });
  await expect(card.locator('.structure-card__link')).toHaveCount(0);
  await page.screenshot({ path: shot('4-structures-attribution-off'), fullPage: true });

  // On: every card shows the wording for its purpose; the chosen structure gets it once.
  await campaignSwitch.check({ force: true });
  await expect(card.locator('.structure-card__link')).toContainText(
    'You can explore my projects and technical experience here',
  );
  await expect(
    page.locator('.structure-card', { hasText: 'Short recruiter introduction' }).locator('.structure-card__link'),
  ).toContainText('My portfolio: {{portfolio_link}}');
  await page.screenshot({ path: shot('5-structures-attribution-on'), fullPage: true });
  await card.getByRole('button', { name: 'Use structure' }).click();
  const preview = page.locator('.structure-summary__preview');
  await preview.locator('summary').click();
  const body = preview.locator('.structure-preview__body').first();
  await expect(body).toContainText('here: {{portfolio_link}}');
  // Off restores the original structure; on again adds it once, never twice.
  await campaignSwitch.uncheck({ force: true });
  await expect(body).not.toContainText('{{portfolio_link}}');
  await campaignSwitch.check({ force: true });
  await expect(body).toContainText('here: {{portfolio_link}}');
  expect(((await body.textContent()) ?? '').split('{{portfolio_link}}').length - 1).toBe(1);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Unsaved changes')).toBeHidden();
  await expect(split.getByRole('columnheader', { name: 'Attribution link' })).toBeVisible();
  await expect(split).toContainText('portfolio.example?ref=m1');
  await expect(split).toContainText('portfolio.example?ref=m2');
  await page.screenshot({ path: shot('6-step4-structure-and-links'), fullPage: true });
  await page.getByRole('tab', { name: 'Export and import' }).click();
  await expect(split.getByRole('columnheader', { name: 'Attribution link' })).toBeVisible();
  await settle(page);

  // 3. Steps 3 and 5 show the same links next to their existing columns.
  await at('step=senders');
  await expect(split.getByRole('columnheader', { name: 'Attribution link' })).toBeVisible();
  await expect(split).toContainText('portfolio.example?ref=m2');
  await page.screenshot({ path: shot('7-step3-senders'), fullPage: true });
  await at('step=schedule');
  await expect(split.getByRole('columnheader', { name: /Daily limit/ })).toBeVisible();
  await expect(split.getByRole('columnheader', { name: 'Attribution link' })).toBeVisible();
  await page.screenshot({ path: shot('8-step5-schedule'), fullPage: true });

  // 4. Two recipients on different mailboxes: each preview shows that mailbox's own link.
  type Draft = { sender: { email: string } | null; steps: { step: string; fingerprint: string }[] };
  const picked = new Map<string, string>();
  for (const lead of leads) {
    const d = await api<Draft>(page, 'GET', `/workspaces/${ws}/campaigns/${id}/drafts/${lead}`);
    const email = d.sender?.email ?? '';
    if (picked.has(email)) continue;
    picked.set(email, lead);
    await api(page, 'POST', `/workspaces/${ws}/campaigns/${id}/drafts/${lead}/initial/edit`, {
      fingerprint: d.steps.find((s) => s.step === 'initial')?.fingerprint,
      subject: 'Software engineering at {{company}}',
      body: 'Hi {{first_name}},\n\nYou can explore my projects and technical experience here: {{portfolio_link}}\n\nWould you be the right person to ask?',
    });
  }
  expect([...picked.keys()].sort()).toEqual([...boxes].sort());
  for (const [i, b] of boxes.entries()) {
    await at(`step=messages&tab=write&lead=${picked.get(b) ?? ''}`);
    await page.getByRole('button', { name: 'Preview saved version' }).click();
    const mail = page.locator('.mail-preview');
    await expect(mail).toContainText(`here: ${LINKS[i] ?? ''}`);
    await expect(mail).not.toContainText(LINKS[1 - i] ?? '');
    await expect(mail.locator('.mail-preview__attr')).toContainText(LINKS[i] ?? '');
    await settle(page);
    await page.screenshot({
      path: shot(`${String(9 + i)}-preview-${i === 0 ? 'mailbox-a' : 'mailbox-b'}`),
      fullPage: true,
    });
  }
});
