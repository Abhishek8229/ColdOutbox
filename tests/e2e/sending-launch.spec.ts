/**
 * The Sending page's launch confirmation, against the production build. The server's sending view is read for a
 * real draft campaign and its figures are replaced with a running campaign that has held messages to put back,
 * so the run does not depend on the server's sending mode. The server's own checks are covered by the
 * integration tests; nothing is launched or sent here.
 */
import { randomUUID } from 'node:crypto';
import type { CampaignRun, IntentRowView } from '@coldoutbox/contracts';
import type { Page } from '@playwright/test';
import { createDraft, expect, openSection, signInAs, test } from './fixtures.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const SENDING = /\/api\/v1\/workspaces\/[^/]+\/campaigns\/[^/]+\/sending(\?readiness=none)?$/;

test.use({ expectedFailures: { urls: [SENDING, /\/campaigns\/[^/]+\/launch$/] } });

async function createCampaign(page: Page): Promise<void> {
  await openSection(page, 'Campaigns');
  await page.getByRole('button', { name: 'Create campaign' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Campaign name/).fill('Held messages');
  await createDraft(page, 'Held messages');
}

test('apply approvals confirms the exact messages and survives a failed refresh @desktop-only', async ({
  page,
  google,
}) => {
  test.setTimeout(90_000);
  await signInAs(page, google, syntheticIdentity('sending-launch'));
  await createCampaign(page);

  const server = { held: 2, digest: 'digest-1', failing: false, checks: 0, polls: 0 };
  let last: CampaignRun | null = null;
  await page.route(SENDING, async (route) => {
    const poll = route.request().url().endsWith('readiness=none');
    if (poll) server.polls += 1;
    else server.checks += 1;
    if (!poll && server.failing) {
      await route.fulfill({
        status: 500,
        json: { error: { code: 'internal', message: 'Synthetic failure.', requestId: 'req-e2e' } },
      });
      return;
    }
    const real = (await (await route.fetch()).json()) as CampaignRun;
    const view: CampaignRun = {
      ...real,
      runState: 'running',
      outbound: 'simulated',
      counts: { ...real.counts, held: server.held },
      readiness: {
        ready: 0,
        messages: server.held,
        refreshMessages: server.held,
        replaceMessages: 0,
        refreshPeople: server.held,
        planDigest: server.digest,
        alreadyLaunched: 3,
        claimedElsewhere: 0,
        blockers: [],
        notes: [],
      },
      can: { ...real.can, launch: !poll },
    };
    if (!poll) last = view;
    await route.fulfill({ json: poll ? { ...view, readiness: null } : view });
  });
  const sent: unknown[] = [];
  await page.route(/\/campaigns\/[^/]+\/launch$/, async (route) => {
    sent.push(route.request().postDataJSON());
    if (sent.length === 1) {
      // Another message was held since the dialog opened: refused, with the new figures to confirm.
      server.held = 3;
      server.digest = 'digest-2';
      await route.fulfill({
        status: 409,
        json: { error: { code: 'launch_changed', message: 'Review and confirm again.', requestId: 'req-e2e' } },
      });
      return;
    }
    await route.fulfill({ json: { added: 0, refreshed: 3, run: last } });
  });

  await page.goto(`${page.url().split('?')[0] ?? ''}/sending`);
  const card = page.getByRole('region', { name: 'Apply new approvals' });
  await expect(card).toContainText('Held, to put back');
  await card.getByRole('button', { name: 'Apply approvals' }).click();
  const dialog = page.getByRole('dialog', { name: 'Apply new approvals?' });
  await expect(dialog).toContainText('2 messages in total, never more');
  await expect(dialog).toContainText('0 newly eligible, approved people: 0 new messages.');
  await expect(dialog).toContainText('2 previously held messages to 2 people put back on the schedule.');
  const confirm = dialog.getByRole('button', { name: 'Apply approvals' });
  await confirm.click();
  await expect(dialog).toContainText('Review and confirm again.');
  await expect(dialog).toContainText('3 messages in total, never more');
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(sent).toMatchObject([
    { confirmPeople: 0, confirmPlan: 'digest-1' },
    { confirmPeople: 0, confirmPlan: 'digest-2' },
  ]);

  // Polling alone does not check the recipients again.
  await expect(card.getByRole('button', { name: 'Apply approvals' })).toBeEnabled();
  const before = { checks: server.checks, polls: server.polls };
  await expect.poll(() => server.polls, { timeout: 25_000 }).toBeGreaterThan(before.polls);
  await page.waitForTimeout(1000);
  expect(server.checks).toBe(before.checks);

  // A changed figure does, and when that check fails the page stays, with launching off.
  server.failing = true;
  server.held = 4;
  await expect(page.getByRole('alert')).toContainText('may be out of date', { timeout: 25_000 });
  await expect(page.getByRole('heading', { level: 1, name: 'Sending' })).toBeVisible();
  await expect(card).toContainText('Held, to put back');
  await expect(card.getByRole('button', { name: 'Apply approvals' })).toBeDisabled();
  expect(server.checks).toBe(before.checks + 1);

  server.failing = false;
  await page.getByRole('alert').getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Apply approvals' })).toBeEnabled();
});

test('a follow-up time that is only the earliest possible is labelled as such', async ({ page, google }) => {
  await signInAs(page, google, syntheticIdentity('sending-times'));
  await createCampaign(page);

  const at = '2027-06-11T18:30:00.000Z';
  await page.route(SENDING, async (route) => {
    const real = (await (await route.fetch()).json()) as CampaignRun;
    await route.fulfill({ json: { ...real, runState: 'running', nextDueAt: at, nextDueEstimated: true } });
  });
  const row = (name: string, dueAt: string | null, dueEstimated: boolean): IntentRowView => ({
    id: randomUUID(),
    kind: 'campaign',
    step: 'follow_up_1',
    status: 'scheduled',
    statusLabel: 'Scheduled',
    reason: null,
    reasonText: null,
    recipient: `${name.toLowerCase()}@times.test`,
    leadId: null,
    leadName: name,
    sender: 'sender@times.test',
    subject: 'Following up',
    dueAt,
    dueEstimated,
    submittedAt: null,
    acceptedAt: null,
    sentAt: null,
    attempts: 0,
    simulated: true,
  });
  const rows = [row('Estimated', at, true), row('Planned', at, false), row('Unknown', null, false)];
  await page.route(/\/sending\/messages(\?.*)?$/, async (route) => {
    await route.fulfill({ json: { rows, total: rows.length, page: 1, pageSize: 50, pageCount: 1 } });
  });

  await page.goto(`${page.url().split('?')[0] ?? ''}/sending`);
  await expect(page.getByText(/Next message due no earlier than /)).toBeVisible();
  await expect(page.getByRole('row', { name: /Estimated/ })).toContainText('Not before ');
  await expect(page.getByRole('row', { name: /Planned/ })).not.toContainText('Not before');
  await expect(page.getByRole('row', { name: /Unknown/ })).toContainText('No confirmed time');
});
