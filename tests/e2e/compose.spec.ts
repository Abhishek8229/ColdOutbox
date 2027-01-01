/**
 * Compose in the browser, against the production build and this run's own test database: simulated
 * mailboxes on reserved .test domains, synthetic recipients, and earlier contact written straight into
 * the test database (nothing is sent). With COLDOUTBOX_E2E_OUTBOUND=simulated the email is also
 * confirmed and scheduled; with sending off (the suite default) the preview shows that instead.
 * Screenshots go to test-results/compose/.
 */
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import pg from 'pg';
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, openSection, settle, signInAs, test } from './fixtures.ts';
import { connectThroughUi, openMailboxes } from './mail-helpers.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const SHOTS = 'test-results/compose';

async function sql(text: string, values: unknown[] = []) {
  const admin = process.env.DATABASE_ADMIN_URL ?? process.env.TEST_DATABASE_ADMIN_URL ?? '';
  const name = process.env.COLDOUTBOX_E2E_DATABASE ?? '';
  if (!admin || !name.startsWith('co_t_')) throw new Error('the browser suite has no test database');
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as Record<string, unknown>[];
  } finally {
    await client.end();
  }
}

async function api(page: Page, method: string, path: string) {
  return page.evaluate(
    async ({ method, path }) => {
      const res = await fetch(`/api/v1${path}`, { method });
      return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
    },
    { method, path },
  );
}

async function activeWorkspace(page: Page): Promise<{ ws: string; userId: string }> {
  await page.waitForURL(/\/w\/[0-9a-f-]{36}/);
  await expect(page.locator('.topbar')).toBeVisible();
  const res = await api(page, 'GET', '/session');
  const s = (res.body as { session: { activeWorkspaceId: string | null; user: { id: string } } }).session;
  return { ws: s.activeWorkspaceId ?? '', userId: s.user.id };
}

/** An earlier manual email to `to` from `from`, `days` ago, confirmed in the Sent folder (synthetic). */
async function earlierContact(
  ws: string,
  userId: string,
  from: { id: string; email: string },
  to: string,
  days: number,
) {
  await sql(
    `insert into coldoutbox.send_intents (workspace_id, kind, operation_key, requested_by, mailbox_id, sender_email,
       sender_domain, recipient_email, email_hash, subject, body, status, reserved_at, submitted_at, accepted_at,
       sent_at, simulated)
     values ($1::uuid, 'manual', $2, $3, $4, $5, split_part($5, '@', 2), $6,
             encode(sha256(convert_to($1::text || ':' || lower($6::text), 'UTF8')), 'hex'), 'Earlier note', 'Earlier.',
             'sent', now() - $7::int * interval '1 day', now() - $7::int * interval '1 day',
             now() - $7::int * interval '1 day', now() - $7::int * interval '1 day', true)`,
    [ws, `op-${randomUUID()}`, userId, from.id, from.email, to, days],
  );
}

/** A scheduled manual email written straight into the test database (when sending is off on this server). */
async function scheduledRow(
  ws: string,
  userId: string,
  from: { id: string; email: string },
  to: string,
  hours: number,
) {
  const [i] = (await sql(
    `insert into coldoutbox.send_intents (workspace_id, kind, operation_key, requested_by, mailbox_id, sender_email,
       sender_domain, recipient_email, email_hash, subject, body, fingerprint, status, due_at, simulated)
     values ($1::uuid, 'manual', $2, $3, $4, $5, split_part($5, '@', 2), $6,
             encode(sha256(convert_to($1::text || ':' || lower($6::text), 'UTF8')), 'hex'), 'Quarterly check-in',
             'Hello.', $7, 'scheduled', date_trunc('hour', now()) + $8::int * interval '1 hour', true)
     returning id, due_at`,
    [ws, `compose:${randomUUID()}`, userId, from.id, from.email, to, 'a'.repeat(64), hours],
  )) as { id: string; due_at: Date }[];
  await sql(
    `insert into coldoutbox.compose_emails (workspace_id, created_by, mailbox_id, recipient, subject, body, intent_id,
       scheduled_for, time_zone, confirmed_at)
     values ($1, $2, $3, $4, 'Quarterly check-in', 'Hello.', $5, $6, 'Europe/London', now())`,
    [ws, userId, from.id, to, i?.id, i?.due_at],
  );
}

/** Grant the send scope the "Allow sending" step adds (test database only; the consent flow is covered elsewhere). */
async function allowSending(ws: string) {
  await sql(
    `update coldoutbox.mailboxes set granted_scopes = array_append(granted_scopes, 'https://www.googleapis.com/auth/gmail.send')
      where workspace_id = $1 and not exists (select 1 from unnest(granted_scopes) g where g ilike '%gmail.send')`,
    [ws],
  );
}

async function chooseMailbox(page: Page, search: string, email: string) {
  await page.locator('#compose-from').click();
  const panel = page.getByRole('region', { name: 'Sending mailboxes' });
  await panel.getByLabel('Search mailboxes').fill(search);
  await panel.getByRole('button', { name: new RegExp(email.replace(/[.@]/g, '\\$&')) }).click();
  await expect(page.locator('#compose-from')).toContainText(email);
}

test('compose, drafts, preview, schedule and scheduled emails @desktop-only', async ({ page, google }) => {
  test.setTimeout(240_000);
  await signInAs(page, google, syntheticIdentity('compose-ui'));
  const { ws, userId } = await activeWorkspace(page);
  await openMailboxes(page);
  for (const e of ['one@alpha.test', 'two@alpha.test', 'three@bravo.test']) await connectThroughUi(page, 'google', e);
  await allowSending(ws);
  const boxes = (await sql(`select id, email from coldoutbox.mailboxes where workspace_id = $1 order by email`, [
    ws,
  ])) as { id: string; email: string }[];
  const one = boxes.find((b) => b.email === 'one@alpha.test');
  if (!one) throw new Error('no mailbox');
  await earlierContact(ws, userId, one, 'ana@client-co.test', 4);

  // A permanent place under Engage, with its own address.
  await openSection(page, 'Compose');
  await expect(page).toHaveURL(new RegExp(`/w/${ws}/compose$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Compose' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Compose' })).toHaveAttribute('aria-selected', 'true');
  const mode = ((await api(page, 'GET', `/workspaces/${ws}/compose`)).body as { mode: string }).mode;

  // From: searchable, grouped by domain, with status and capacity; full addresses, one search icon.
  await page.locator('#compose-from').click();
  const panel = page.getByRole('region', { name: 'Sending mailboxes' });
  await expect(panel.getByRole('group', { name: 'alpha.test' })).toBeVisible();
  await expect(panel.getByRole('group', { name: 'bravo.test' })).toBeVisible();
  await expect(panel.getByText('Simulated')).toHaveCount(0);
  await expect(panel.locator('.from-picker__search svg')).toHaveCount(1);
  const email = panel.locator('.from-picker__item-email').first();
  expect(await email.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/11-mailbox-dropdown.png` });
  await page.keyboard.press('Escape');
  await chooseMailbox(page, 'alpha', 'one@alpha.test');
  const side = page.locator('.compose-side');
  await expect(side).toContainText('200 of 200 remaining');
  await expect(side).toContainText('Available now: 200');

  // To: one person; earlier contact is a warning, with history on demand.
  const to = page.getByLabel('To', { exact: true });
  await to.fill('ana@client-co.test, bo@client-co.test');
  await to.blur();
  await expect(page.getByText('Enter one email address.')).toBeVisible();
  await to.fill('ana@client-co.test');
  await to.press('Enter'); // Never sends or opens anything.
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const note = page.getByRole('region', { name: 'About this recipient' });
  await expect(note).toContainText(/Last contacted 4 days ago .* through one@alpha\.test/);
  await expect(note).toContainText('No reply recorded.');
  await note.getByRole('button', { name: 'View contact history' }).click();
  await expect(note.locator('.rp__detail li')).toHaveCount(1);

  // A lead in an active and a draft campaign, never contacted: found as soon as the address is typed.
  const lead = await page.evaluate(
    async ({ ws }) => {
      const status = (await (await fetch('/api/v1/session')).json()) as { session: { csrfToken: string } };
      const post = async (path: string, body: unknown) =>
        (await (
          await fetch(`/api/v1/workspaces/${ws}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': status.session.csrfToken },
            body: JSON.stringify(body),
          })
        ).json()) as { id: string; revision?: number };
      const l = await post('/leads', {
        email: 'aresh@growth-co.test',
        fields: { firstName: 'Aresh', lastName: 'Mishra', company: 'Growth Co', title: 'Chief Technology Officer' },
      });
      const ids: string[] = [];
      for (const name of ['Job Outreach January', 'Partner intros']) {
        const created = await post('/campaigns', { name });
        const detail = (await (await fetch(`/api/v1/workspaces/${ws}/campaigns/${created.id}`)).json()) as {
          revision: number;
        };
        await post(`/campaigns/${created.id}/audience`, { expectedRevision: detail.revision, addLeadIds: [l.id] });
        ids.push(created.id);
      }
      return { id: l.id, campaigns: ids };
    },
    { ws },
  );
  await sql(`update coldoutbox.campaigns set run_state = 'running', launched_at = now() where id = $1`, [
    lead.campaigns[0],
  ]);
  // A slow answer for an earlier address never shows under a newer one.
  let delayed = false;
  await page.route('**/compose/recipient', async (route) => {
    if (!delayed && (route.request().postData() ?? '').includes('aresh@growth-co.test')) {
      delayed = true;
      await new Promise((r) => setTimeout(r, 2500));
    }
    await route.continue();
  });
  await to.fill('aresh@growth-co.test');
  await expect(page.getByText('Checking this address in the workspace…')).toBeVisible();
  await page.waitForTimeout(700);
  await to.fill('new-person@fresh-co.test');
  await page.waitForTimeout(3000);
  await expect(page.getByRole('region', { name: 'About this recipient' })).toHaveCount(0);
  await page.unroute('**/compose/recipient');
  await to.fill('Aresh@Growth-Co.test');
  const found = page.getByRole('region', { name: 'About this recipient' });
  await expect(found).toContainText('Recipient found — Aresh Mishra');
  await expect(found).toContainText('Chief Technology Officer · Growth Co');
  await expect(found).toContainText('Already exists in Leads.');
  await expect(found).toContainText('Included in active campaign: Job Outreach January');
  await found.getByRole('button', { name: '+1 more' }).click();
  await expect(found.getByRole('list', { name: 'Campaigns' })).toContainText('Draft, not launched');
  await expect(found.getByRole('link', { name: 'View lead' })).toHaveAttribute('target', '_blank');
  await expect(found.getByRole('link', { name: 'View campaign' })).toBeVisible();
  await settle(page);
  await page.locator('.compose-card').screenshot({ path: `${SHOTS}/12-recipient-panel.png` });
  await to.fill('ana@client-co.test');
  await expect(note).toContainText(/Last contacted 4 days ago/);
  await page.getByLabel('Subject', { exact: true }).fill('A quick idea for Client Co');
  await page
    .getByLabel('Message', { exact: true })
    .fill(
      'Hi Ana,\n\nI saw the new site launch. Two small ideas for the booking page: https://example.com/notes\n\nHappy to send details.',
    );
  await page.getByRole('button', { name: /^Signature/ }).click();
  await page.getByRole('textbox', { name: 'Signature' }).fill('Sam Rivera\nExample Studio');
  await expect(page.locator('.save-status')).toHaveText(/Draft saved/, { timeout: 10_000 });
  await expect(page).toHaveURL(/\?draft=[0-9a-f-]{36}$/);
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/01-compose.png` });
  await page.locator('.compose-layout').screenshot({ path: `${SHOTS}/02-history-and-capacity.png` });
  await expectAccessible(page);

  // Drafts survive a refresh.
  await page.reload();
  await expect(page.getByLabel('Subject', { exact: true })).toHaveValue('A quick idea for Client Co');
  await expect(page.locator('#compose-from')).toContainText('one@alpha.test');
  await expect(page.getByRole('textbox', { name: 'Signature' })).toHaveValue('Sam Rivera\nExample Studio');

  // The final preview: exactly what is submitted, signature once, the opt-out line, the links.
  await page.getByRole('button', { name: 'Send now' }).click();
  const preview = page.getByRole('dialog', { name: 'Review and send' });
  await expect(preview).toContainText('<one@alpha.test>');
  await expect(preview).toContainText('ana@client-co.test');
  await expect(preview.locator('.preview-body__text')).toHaveText(
    /Happy to send details\.\s+Sam Rivera\s+Example Studio$/,
  );
  await expect(preview.locator('.preview-body__footer')).toContainText('reply "stop"');
  await expect(preview.locator('.preview-links')).toContainText('https://example.com/notes');
  await expect(preview.locator('.preview-warnings')).toContainText('last contacted 4 days ago');
  await expect(preview.getByRole('button', { name: 'Back to edit' })).toBeFocused();
  if (mode === 'simulated') {
    await expect(preview.getByRole('group', { name: 'Why you may write to them' })).toBeVisible();
    await expect(preview.getByRole('button', { name: 'Confirm and send' })).toBeDisabled();
  } else {
    await expect(preview.getByRole('alert')).toContainText('Sending is turned off on this server');
    await expect(preview.getByRole('button', { name: 'Confirm and send' })).toBeDisabled();
  }
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/03-final-preview.png` });
  await preview.getByRole('button', { name: 'Back to edit' }).click();
  await expect(preview).toHaveCount(0);

  // Schedule send: date, time and zone, with a plain confirmation of the moment.
  await page.getByRole('button', { name: 'Schedule send' }).click();
  const sched = page.getByRole('dialog', { name: 'Schedule send' });
  await sched.getByLabel('Time zone').selectOption('Europe/London');
  await sched.getByRole('button', { name: 'Tomorrow 09:00' }).click();
  await expect(sched.locator('.schedule-sum')).toContainText('09:00');
  await sched.getByLabel('Date').fill('2020-01-01');
  await expect(sched.getByText('That time has already passed.')).toBeVisible();
  await expect(sched.getByRole('button', { name: 'Continue to preview' })).toBeDisabled();
  await sched.getByRole('button', { name: 'Tomorrow 09:00' }).click();
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/04-schedule-dialog.png` });
  await sched.getByRole('button', { name: 'Continue to preview' }).click();
  const schedPreview = page.getByRole('dialog', { name: 'Review and schedule' });
  await expect(schedPreview).toContainText('Europe/London');
  if (mode === 'simulated') {
    // Ana never wrote and nothing records permission: confirming needs a basis first.
    const basis = schedPreview.getByRole('group', { name: 'Why you may write to them' });
    await expect(schedPreview.getByRole('button', { name: 'Confirm schedule' })).toBeDisabled();
    await basis.getByLabel('Basis').selectOption('relationship');
    await basis.getByLabel('Where the evidence is kept').fill('Synthetic: project notes');
    await settle(page);
    await page.screenshot({ path: `${SHOTS}/04b-first-contact-basis.png` });
    await expectAccessible(page);
    await schedPreview.getByRole('button', { name: 'Confirm schedule' }).click();
    await expect(page.locator('.compose-result')).toContainText('Scheduled');
    await page.getByRole('button', { name: 'Write another email' }).click();
  } else {
    await schedPreview.getByRole('button', { name: 'Back to edit' }).click();
    await scheduledRow(ws, userId, one, 'cy@client-co.test', 26);
    await page.getByRole('button', { name: 'New email' }).click();
  }

  // A second draft, then the Drafts tab.
  await chooseMailbox(page, 'bravo', 'three@bravo.test');
  await page.getByLabel('To', { exact: true }).fill('dee@other-co.test');
  await page.getByLabel('Subject', { exact: true }).fill('Following up on our call');
  await expect(page.locator('.save-status')).toHaveText(/Draft saved/, { timeout: 10_000 });
  await page.getByRole('tab', { name: /Drafts/ }).click();
  await expect(page).toHaveURL(/tab=drafts/);
  const drafts = page.getByRole('region', { name: 'Drafts' });
  await expect(drafts.getByRole('row')).toHaveCount(mode === 'simulated' ? 2 : 3);
  await expect(drafts).toContainText('three@bravo.test');
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/05-drafts.png`, fullPage: true });
  await drafts.getByRole('button', { name: 'Delete draft to dee@other-co.test' }).click();
  await page.getByRole('dialog', { name: 'Delete this draft?' }).getByRole('button', { name: 'Delete draft' }).click();
  await expect(page.getByRole('tabpanel').getByText('dee@other-co.test')).toHaveCount(0);
  // Back returns to the previous view.
  await page.goBack();
  await expect(page.getByRole('tab', { name: 'Compose' })).toHaveAttribute('aria-selected', 'true');

  // Scheduled: status, time and zone, with edit, reschedule and cancel before submission.
  await page.getByRole('tab', { name: /Scheduled/ }).click();
  const upcoming = page.getByRole('region', { name: 'Upcoming manual emails' });
  await expect(upcoming.getByRole('row')).toHaveCount(2);
  await expect(upcoming).toContainText('Europe/London');
  await expect(upcoming).toContainText('Scheduled');
  await settle(page);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/06-scheduled.png`, fullPage: true });
  await upcoming.getByRole('button', { name: /^Reschedule email to/ }).click();
  await expect(page.getByRole('dialog', { name: 'Reschedule' })).toContainText('Sends');
  await page.getByRole('dialog', { name: 'Reschedule' }).getByRole('button', { name: 'Back to edit' }).click();
  await upcoming.getByRole('button', { name: /^Cancel email to/ }).click();
  await page.getByRole('dialog', { name: 'Cancel this email?' }).getByRole('button', { name: 'Cancel email' }).click();
  await expect(page.getByRole('region', { name: 'Recent manual emails' })).toContainText('Cancelled');
  await expectAccessible(page);

  // Dark theme keeps the same layout.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByRole('tab', { name: 'Compose' }).click();
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/07-compose-dark.png`, fullPage: true });
  await page.locator('#compose-from').click();
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/13-mailbox-dropdown-dark.png` });
  await page.keyboard.press('Escape');
});

test('compose fits a phone @phone-only', async ({ page, google }) => {
  test.setTimeout(180_000);
  await signInAs(page, google, syntheticIdentity('compose-phone'));
  const { ws } = await activeWorkspace(page);
  await openMailboxes(page);
  await connectThroughUi(page, 'google', 'one@phone-co.test');
  await allowSending(ws);
  await openSection(page, 'Compose');
  await expect(page.getByRole('heading', { level: 1, name: 'Compose' })).toBeVisible();
  await page.locator('#compose-from').click();
  await expectNoHorizontalScroll(page);
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/14-phone-dropdown.png` });
  await page.keyboard.press('Escape');
  await chooseMailbox(page, 'phone', 'one@phone-co.test');
  await page.getByLabel('To', { exact: true }).fill('ana@client-co.test');
  await page.getByLabel('Subject', { exact: true }).fill('A quick idea');
  await page.getByLabel('Message', { exact: true }).fill('Hi Ana,\n\nA short note from my phone.');
  await expect(page.locator('.save-status')).toHaveText(/Draft saved/, { timeout: 10_000 });
  await expectNoHorizontalScroll(page);
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/08-phone-compose.png`, fullPage: true });
  await page.getByRole('button', { name: 'Send now' }).click();
  const preview = page.getByRole('dialog', { name: 'Review and send' });
  await expect(preview).toContainText('ana@client-co.test');
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/09-phone-preview.png` });
  await preview.getByRole('button', { name: 'Back to edit' }).click();
  await page.getByRole('tab', { name: /Drafts/ }).click();
  await expect(page.getByRole('region', { name: 'Drafts' })).toContainText('ana@client-co.test');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/10-phone-drafts.png`, fullPage: true });
});

test('manually saved leads from the Leads page @desktop-only', async ({ page, google }) => {
  test.setTimeout(120_000);
  await signInAs(page, google, syntheticIdentity('manual-leads-ui'));
  const { ws, userId } = await activeWorkspace(page);
  await openMailboxes(page);
  await connectThroughUi(page, 'google', 'one@saved-co.test');
  const [box] = (await sql(`select id, email from coldoutbox.mailboxes where workspace_id = $1`, [ws])) as {
    id: string;
    email: string;
  }[];
  if (!box) throw new Error('no mailbox');
  // Accepted Compose emails (synthetic): two to the same person, one to someone else.
  await earlierContact(ws, userId, box, 'ana@client-co.test', 4);
  await earlierContact(ws, userId, box, 'ana@client-co.test', 1);
  await earlierContact(ws, userId, box, 'bo@other-co.test', 2);
  await openSection(page, 'Leads');
  await page.getByRole('link', { name: 'Manually saved leads' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${ws}/leads/manual$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Manually saved leads' })).toBeVisible();
  const table = page.getByRole('region', { name: 'Manually saved leads' });
  await expect(table.getByRole('row')).toHaveCount(3);
  await expect(page.getByText('2 recipients')).toBeVisible();
  await expect(table.getByRole('row', { name: /ana@client-co\.test/ })).toContainText('2 emails');
  await expect(table.getByRole('row', { name: /ana@client-co\.test/ })).toContainText('No reply');
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/15-manually-saved-leads.png` });
  await page.getByLabel('Search by name or email').fill('bo@');
  await expect(table.getByRole('row')).toHaveCount(2);
  await expect(page.getByText('1 recipient', { exact: true })).toBeVisible();
  await table.getByRole('button', { name: 'Add to Leads' }).click();
  await expect(page.getByText('bo@other-co.test was added to your regular Leads.')).toBeVisible();
  await expect(table.getByRole('link', { name: 'In Leads' })).toBeVisible();
  await expectAccessible(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('Search by name or email').fill('');
  await expect(table).toContainText('ana@client-co.test');
  await expect(table).toContainText('bo@other-co.test');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}/16-manually-saved-leads-phone.png`, fullPage: true });
});

test('a Compose reply notification opens its conversation, and revoked access hides it @desktop-only', async ({
  page,
  google,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, google, syntheticIdentity('compose-notes-ui'));
  const { ws, userId } = await activeWorkspace(page);
  await openMailboxes(page);
  await connectThroughUi(page, 'google', 'one@notes-co.test');
  const [box] = (await sql(`select id, email from coldoutbox.mailboxes where workspace_id = $1`, [ws])) as {
    id: string;
    email: string;
  }[];
  if (!box) throw new Error('no mailbox');
  // A Compose email to someone who is not a lead, its conversation and her reply, as mailbox sync keeps them.
  await earlierContact(ws, userId, box, 'nora@person.test', 2);
  const [conv] = (await sql(
    `insert into coldoutbox.mail_conversations (workspace_id, mailbox_id, provider_thread_id, subject, subject_key,
       participants, message_count, last_message_at, last_inbound_at)
     values ($1, $2, 'thr-notes', 'Hello Nora', 'hello nora', '{nora@person.test}', 1, now(), now()) returning id`,
    [ws, box.id],
  )) as { id: string }[];
  await sql(`update coldoutbox.send_intents set conversation_id = $2 where workspace_id = $1 and kind = 'manual'`, [
    ws,
    conv?.id,
  ]);
  const [msg] = (await sql(
    `insert into coldoutbox.mail_messages (workspace_id, mailbox_id, conversation_id, provider_message_id,
       provider_thread_id, provider_version, direction, from_address, from_name, to_addresses, subject, received_at,
       unread, folder, body_state)
     values ($1, $2, $3, 'msg-notes', 'thr-notes', 1, 'inbound', 'nora@person.test', 'Nora Vale', $4, 'Re: Hello Nora',
       now(), true, 'inbox', 'not_kept') returning id`,
    [ws, box.id, conv?.id, [box.email]],
  )) as { id: string }[];
  await sql(
    `insert into coldoutbox.notifications (workspace_id, kind, severity, title, body, link, mailbox_id, dedupe_key)
     values ($1, 'reply', 'info', 'New reply to your email', 'Someone you emailed from Compose replied.', $2, $3, $4)
     on conflict do nothing`,
    [ws, `/w/${ws}/inbox?c=${conv?.id ?? ''}`, box.id, `reply:${msg?.id ?? ''}`],
  );
  await page.reload();
  await page.getByRole('button', { name: /Notifications/ }).click();
  const note = page.locator('.note', { hasText: 'New reply from Nora Vale' });
  await expect(note).toContainText('wrote to one@notes-co.test: “Re: Hello Nora”');
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/17-reply-notification.png` });
  await note.getByRole('link', { name: 'New reply from Nora Vale' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${ws}/inbox\\?c=${conv?.id ?? ''}`));
  // The conversation itself. The notification menu, which also names the subject, closes behind it.
  await expect(page.locator('.thread').getByRole('heading', { name: 'Hello Nora' })).toBeVisible();
  await settle(page);
  // Access removed while the conversation is open: the next list refresh drops it from the screen.
  await sql(`delete from coldoutbox.mailbox_access where workspace_id = $1 and user_id = $2`, [ws, userId]);
  await expect(page.getByText('Re: Hello Nora')).toHaveCount(0, { timeout: 45_000 });
  await expect(page.getByRole('heading', { name: 'Hello Nora' })).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]c=/);
  await sql(
    `insert into coldoutbox.mailbox_access (workspace_id, mailbox_id, user_id, granted_by) values ($1, $2, $3, $3)`,
    [ws, box.id, userId],
  );
  // Manually saved leads shows her while the mailbox is readable...
  await page.goto(`/w/${ws}/leads/manual`);
  await expect(page.getByRole('region', { name: 'Manually saved leads' })).toContainText('nora@person.test');
  // ...and nothing once access to that mailbox is revoked: the list, the count and the notification.
  await sql(`delete from coldoutbox.mailbox_access where workspace_id = $1 and user_id = $2`, [ws, userId]);
  await page.reload();
  await expect(page.getByText('Nobody yet')).toBeVisible();
  await expect(page.getByText('0 recipients')).toBeVisible();
  await page.getByRole('button', { name: /Notifications/ }).click();
  await expect(page.locator('.note', { hasText: 'Nora Vale' })).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/18-revoked-access.png` });
});
