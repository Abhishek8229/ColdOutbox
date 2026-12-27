/**
 * Global Limits and Sending Activity in the browser, against the production build and this run's own
 * test database. Nine simulated mailboxes on three reserved .test domains; earlier sending activity is
 * synthetic rows written straight into the test database (nothing is sent). Screenshots go to
 * test-results/sending-activity/.
 */
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import pg from 'pg';
import { expectAccessible, expectNoHorizontalScroll } from './a11y.ts';
import { expect, openSection, settle, signInAs, test } from './fixtures.ts';
import { connectThroughUi, openMailboxes } from './mail-helpers.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const SHOTS = 'test-results/sending-activity';
// A provider account belongs to one workspace, and other specs in the same run connect addresses such as
// one@alpha.test in their own workspaces. This run's own domains keep the nine mailboxes unique to this test.
const RUN = randomUUID().slice(0, 8);
const DOMAINS = [`alpha-${RUN}.test`, `bravo-${RUN}.test`, `charlie-${RUN}.test`] as const;
const [ALPHA, BRAVO, CHARLIE] = DOMAINS;
const LOCALS = ['one', 'two', 'three'];
const FIRST = `one@${ALPHA}`;
const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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

async function api(page: Page, method: string, path: string, body?: unknown) {
  return page.evaluate(
    async ({ method, path, body }) => {
      const status = (await (await fetch('/api/v1/session')).json()) as { session: { csrfToken: string } };
      const res = await fetch(`/api/v1${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-csrf-token': status.session.csrfToken },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
    },
    { method, path, body },
  );
}

/**
 * Synthetic activity for one mailbox, in one statement: sends today and on the six days before, a
 * failure, an uncertain one, a reply, planned work for the rest of today and the next days, and a
 * conditional follow-up. Times are computed in the database from now().
 */
async function seed(
  ws: string,
  userId: string,
  campaignId: string,
  box: { id: string; email: string; domain: string },
  k: number,
) {
  await sql(
    `with rows (status, kind, step, at, due) as (
       select 'sent', 'campaign', 'initial', now() - (g * 37 % greatest(1, extract(hour from now() at time zone 'UTC')::int * 60)) * interval '1 minute' - interval '5 minutes', null::timestamptz
         from generate_series(1, 12 + $7::int) g
       union all
       select 'sent', 'campaign', case when g % 3 = 0 then 'follow_up_1' else 'initial' end,
              now() - d * interval '1 day' - g * interval '50 minutes', null
         from generate_series(1, 6) d, generate_series(1, 6 + ($7::int + 1) % 5) g
       union all select 'failed', 'campaign', 'initial', now() - interval '1 hour', null where $7::int % 3 = 0
       union all select 'unknown', 'campaign', 'initial', now() - interval '2 hours', null where $7::int = 4
       union all select 'sent', 'reply', null, now() - interval '3 hours', null
       union all select 'scheduled', 'campaign', 'initial', null, now() + g * interval '37 minutes' from generate_series(1, 4) g
       union all
       select 'scheduled', 'campaign', case when g = 1 then 'follow_up_1' else 'initial' end, null,
              now() + d * interval '1 day' + g * interval '1 hour'
         from generate_series(1, 5) d, generate_series(1, 3 + $7::int % 3) g
       union all select 'waiting', 'campaign', 'follow_up_1', null, null)
     insert into coldoutbox.send_intents (workspace_id, kind, campaign_id, lead_id, step, fingerprint, operation_key,
       requested_by, mailbox_id, sender_email, sender_domain, recipient_email, email_hash, subject, body, status,
       due_at, reserved_at, submitted_at, accepted_at, sent_at, simulated)
     select $1, r.kind, case when r.kind = 'campaign' then $3::uuid end, case when r.kind = 'campaign' then gen_random_uuid() end,
            r.step, case when r.kind = 'campaign' then 'synthetic' end,
            case when r.kind = 'campaign' then null else 'op-' || gen_random_uuid() end, $2, $4, $5, $6,
            'person-' || substr(md5(random()::text), 1, 8) || '@lead-co.test', md5(random()::text) || md5(random()::text),
            'Hello', 'A note.', r.status, r.due, r.at, r.at,
            case when r.status = 'sent' then r.at end, case when r.status = 'sent' then r.at end, true
       from rows r`,
    [ws, userId, campaignId, box.id, box.email, box.domain, k],
  );
}
test('global limits and sending activity @desktop-only', async ({ page, google }) => {
  test.setTimeout(300_000);
  await signInAs(page, google, syntheticIdentity('limits-ui'));
  const ws = await activeWorkspace(page);

  // Both controls sit in the middle of the top bar from the start.
  const header = page.locator('.topbar');
  const limitsLink = header.getByRole('link', { name: 'Global Limits' });
  const counter = header.getByRole('link', { name: /sent today/ });
  await expect(limitsLink).toBeVisible();
  await expect(counter).toContainText('0');

  await openMailboxes(page);
  for (const d of DOMAINS) for (const l of LOCALS) await connectThroughUi(page, 'google', `${l}@${d}`);

  // Empty state before any history: every mailbox on the default limits.
  await limitsLink.click();
  await expect(page).toHaveURL(/\/sending\/limits$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Global sending limits' })).toBeVisible();
  await expect(page.getByText('The lowest applicable limit always takes priority.')).toBeVisible();
  await expect(page.locator('.limits-grid__domain')).toHaveCount(3);

  // Synthetic history, a running campaign it belongs to, written to the test database only.
  const session = await api(page, 'GET', '/session');
  const userId = (session.body as { session: { user: { id: string } } }).session.user.id;
  const created = await api(page, 'POST', `/workspaces/${ws}/campaigns`, { name: 'Spring outreach' });
  const campaignId = (created.body as { id: string }).id;
  await sql(`update coldoutbox.campaigns set run_state = 'running', launched_at = now() where id = $1`, [campaignId]);
  const boxes = (await sql(
    `select id, email, domain from coldoutbox.mailboxes where workspace_id = $1 order by domain, email`,
    [ws],
  )) as { id: string; email: string; domain: string }[];
  expect(boxes).toHaveLength(9);
  for (const [k, b] of boxes.entries()) await seed(ws, userId, campaignId, b, k);

  // Individual and bulk limits, saved together.
  await settle(page);
  await page.reload();
  const domainRow = page.locator('.limits-grid__domain', { hasText: ALPHA });
  await domainRow.getByRole('button', { name: new RegExp(escape(ALPHA)) }).click();
  await expect(page.locator('.limits-grid__mailbox')).toHaveCount(3);
  await page.getByLabel(`Limit for ${FIRST}`).fill('999');
  await expect(page.getByText('At most 200 (the platform ceiling).')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await page.getByLabel(`Limit for ${FIRST}`).fill('25');
  await page.getByRole('button', { name: 'Set many at once' }).click();
  await page.getByLabel('Apply to', { exact: true }).selectOption('mailboxes');
  await page.getByLabel('Limit per mailbox').fill('20');
  await expect(page.getByRole('button', { name: /Preview 8 changes/ })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/04-bulk-limits.png`, fullPage: true });
  await page.getByRole('button', { name: /Preview 8 changes/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Apply to the form' }).click();
  await page.getByLabel('Apply to', { exact: true }).selectOption('domains');
  await page.getByLabel('Limit per domain').fill('60');
  await page.getByRole('button', { name: /Preview 3 changes/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Apply to the form' }).click();
  await page.getByLabel('Workspace limit').fill('180');
  await expect(page.getByText(/13 unsaved changes/)).toBeVisible();
  // Discard puts everything back; nothing was saved.
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.getByLabel('Workspace limit')).toHaveValue('2000');
  // Apply again (the bulk panel is still open) and save.
  await page.getByLabel('Apply to', { exact: true }).selectOption('mailboxes');
  await page.getByLabel('Limit per mailbox').fill('20');
  await page.getByRole('button', { name: /Preview 9 changes/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Apply to the form' }).click();
  await page.getByLabel('Apply to', { exact: true }).selectOption('domains');
  await page.getByLabel('Limit per domain').fill('60');
  await page.getByRole('button', { name: /Preview 3 changes/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Apply to the form' }).click();
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByLabel('Workspace limit').fill('180');
  // One domain below what it used: capacity reached, never negative.
  await page.getByLabel(`Limit for ${CHARLIE}`).fill('40');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(/unsaved change/)).toHaveCount(0);
  await settle(page);
  await page.reload();
  await expect(page.getByLabel('Workspace limit')).toHaveValue('180');
  await expect(page.getByLabel(`Limit for ${CHARLIE}`)).toHaveValue('40');
  await expect(page.locator('.limits-summary')).toHaveText('3/3 domains · 9/9 mailboxes configured');
  await page.locator('.limits-grid__domain', { hasText: ALPHA }).getByRole('button').click();
  await expect(page.getByLabel(`Limit for ${FIRST}`)).toHaveValue('20');
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/02-global-limits.png`, fullPage: true });
  await page.locator('.limits-grid__domain', { hasText: CHARLIE }).getByRole('button').click();
  await expect(page.locator('.limits-grid__domain', { hasText: CHARLIE })).toContainText('Limit reached');
  await page.screenshot({ path: `${SHOTS}/03-expanded-limits.png`, fullPage: true });
  await page
    .locator('.limits-grid__domain', { hasText: CHARLIE })
    .screenshot({ path: `${SHOTS}/08-capacity-reached.png` });
  await expectAccessible(page);

  // The counter shows today's confirmed sends; Sending Activity opens from it.
  await expect(counter).not.toContainText(/^\s*0\s*sent/);
  await header.screenshot({ path: `${SHOTS}/01-header.png` });
  await counter.click();
  await expect(page).toHaveURL(/\/sending\/activity$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Sending Activity' })).toBeVisible();
  await expect(counter).toHaveAttribute('aria-current', 'page');
  const todayStats = page.locator('.act-stats');
  await expect(todayStats).toContainText('Sent today');
  await expect(todayStats).toContainText('Global workspace limit');
  await expect(todayStats.locator('.act-count', { hasText: 'Failed' })).toHaveAttribute('data-tone', 'down');
  await expect(
    page.getByText('Daily activity resets at midnight. Sending limits use the previous 24 hours.'),
  ).toBeVisible();
  const sentToday = (await todayStats.locator('.act-stat').first().locator('.act-stat__value').textContent())?.trim();
  await expect(counter).toContainText(sentToday ?? 'x');
  await page.locator('.act-grid .limits-grid__domain', { hasText: BRAVO }).getByRole('button').click();
  await expect(page.locator('.act-grid .limits-grid__mailbox')).toHaveCount(3);
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/05-activity-today.png`, fullPage: true });
  await expectAccessible(page);

  // The timeline narrows to one domain.
  await page.getByLabel('Show').selectOption(`domain:${ALPHA}`);
  await expect(page.getByLabel('Show')).toHaveValue(`domain:${ALPHA}`);

  // History and Upcoming keep their own address, so refresh and Back work.
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page).toHaveURL(/tab=history/);
  await expect(page.getByText('Daily sending volume')).toBeVisible();
  await page.getByRole('button', { name: 'Last 30 days' }).click();
  await expect(page).toHaveURL(/from=/);
  await settle(page);
  await page.reload();
  await expect(page.getByRole('tab', { name: 'History' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'Records' }).first().click();
  await expect(page.getByRole('heading', { name: /Records on/ })).toBeVisible();
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/06-activity-history.png`, fullPage: true });
  await expectAccessible(page);
  await page.getByRole('tab', { name: 'Upcoming' }).click();
  await expect(page).toHaveURL(/tab=upcoming/);
  await expect(page.getByText('Conditional follow-ups')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Planned by day' })).toBeVisible();
  await page.getByRole('button', { name: 'Timeline' }).first().click();
  await expect(page.getByRole('heading', { name: /Planned on/ })).toBeVisible();
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/07-activity-upcoming.png`, fullPage: true });
  await expectAccessible(page);
  await page.goBack();
  await expect(page.getByRole('tab', { name: 'History' })).toHaveAttribute('aria-selected', 'true');

  // The counter follows new sends without a manual refresh.
  const before = Number((await counter.locator('.send-control__value').textContent())?.replace(/\D/g, '') ?? '0');
  await seedOne(ws, userId, boxes[0] ?? { id: '', email: '', domain: '' });
  await expect(counter.locator('.send-control__value')).toHaveText(String(before + 1), { timeout: 30_000 });

  // A campaign that allows more than a global limit says so, with a link.
  await openSection(page, 'Campaigns');
  const id = ((await api(page, 'POST', `/workspaces/${ws}/campaigns`, { name: 'Global check' })).body as { id: string })
    .id;
  await settle(page);
  await page.goto(`/w/${ws}/campaigns/${id}?step=senders`);
  await page.getByRole('checkbox', { name: new RegExp(escape(FIRST)) }).check();
  await page.getByRole('button', { name: /Schedule and limits/ }).click();
  const single = page.locator('[data-form="single"]');
  await single.getByLabel('Emails per day from this mailbox').fill('40');
  await expect(page.locator('.sched-global')).toContainText(
    `Your campaign allows 40 emails per mailbox, but ${FIRST} has a global limit of 20.`,
  );
  await expect(page.locator('.sched-global').getByRole('link', { name: 'View global limits' })).toBeVisible();
  await page.locator('.sched-global').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOTS}/09-campaign-global-limit.png`, fullPage: false });

  // Dark mode.
  await settle(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page
    .locator('.topbar')
    .getByRole('link', { name: /sent today/ })
    .click();
  await expect(page.getByRole('heading', { level: 1, name: 'Sending Activity' })).toBeVisible();
  await settle(page);
  await page.screenshot({ path: `${SHOTS}/10-dark-activity.png`, fullPage: true });
});

async function activeWorkspace(page: Page): Promise<string> {
  await page.waitForURL(/\/w\/[0-9a-f-]{36}/);
  await expect(page.locator('.topbar')).toBeVisible();
  const res = await api(page, 'GET', '/session');
  const ws = (res.body as { session: { activeWorkspaceId: string | null } }).session.activeWorkspaceId ?? '';
  expect(ws).toMatch(/^[0-9a-f-]{36}$/);
  return ws;
}

async function seedOne(ws: string, userId: string, box: { id: string; email: string; domain: string }) {
  const id = randomUUID();
  await sql(
    `insert into coldoutbox.send_intents (id, workspace_id, kind, operation_key, requested_by, mailbox_id, sender_email,
       sender_domain, recipient_email, email_hash, subject, body, status, reserved_at, submitted_at, accepted_at, simulated)
     values ($1, $2, 'reply', $3, $4, $5, $6, $7, 'fresh@lead-co.test', md5($3) || md5($3),
             'Re: hi', 'Thanks.', 'accepted', now(), now(), now(), true)`,
    [id, ws, `op-${id}`, userId, box.id, box.email, box.domain],
  );
}

test.describe('on a phone in India', () => {
  test.use({ timezoneId: 'Asia/Kolkata' });

  test('the header and both pages fit a phone @phone-only', async ({ page, google }) => {
    test.setTimeout(120_000);
    await signInAs(page, google, syntheticIdentity('limits-phone'));
    const ws = await activeWorkspace(page);
    await openMailboxes(page);
    await connectThroughUi(page, 'google', `one@phone-${RUN}.test`);
    const header = page.locator('.topbar');
    await expect(header.getByRole('link', { name: 'Global Limits' })).toBeVisible();
    await expect(header.getByRole('link', { name: /sent today/ })).toBeVisible();
    await page.goto(`/w/${ws}/sending/limits`);
    await expect(page.getByRole('heading', { level: 1, name: 'Global sending limits' })).toBeVisible();
    // Without a custom value the ceiling is named as the platform maximum, and the summary counts what is set.
    await expect(page.locator('.limits-summary')).toHaveText('0/1 domains · 0/1 mailboxes configured');
    await expect(page.getByText('Platform maximum 600')).toBeVisible();
    await expectNoHorizontalScroll(page);
    await settle(page);
    await page.goto(`/w/${ws}/sending/activity`);
    await expect(page.getByRole('heading', { level: 1, name: 'Sending Activity' })).toBeVisible();
    // An empty day says so; the three counts are labelled one by one.
    await expect(page.getByText('Nothing sent or planned today')).toBeVisible();
    for (const label of ['Failed', 'On hold', 'Uncertain'])
      await expect(page.locator('.act-count', { hasText: label })).toContainText('0');
    // The browser's zone is suggested until someone chooses; choosing it saves it and the offer goes away.
    const suggest = page.locator('.zone-suggest');
    // Chromium may report the older name of the same zone.
    await expect(suggest).toContainText(/Asia\/(Kolkata|Calcutta)/);
    await settle(page);
    await page.screenshot({ path: `${SHOTS}/12-mobile-empty-and-zone.png`, fullPage: true });
    await suggest.getByRole('button', { name: /^Use Asia\/(Kolkata|Calcutta)$/ }).click();
    await expect(suggest).toHaveCount(0);
    await expect(page.getByText(/Calendar day .* in Asia\/(Kolkata|Calcutta)/)).toBeVisible();
    await settle(page);
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: `${SHOTS}/11-mobile-activity.png`, fullPage: true });
    await expectAccessible(page);
  });
});
