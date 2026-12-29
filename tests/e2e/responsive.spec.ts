/**
 * Phone layouts and role differences that the overflow checks did not catch: the top bar must not cover
 * itself, the Compose actions must not cover the message, phone tables keep every label, and a Reviewer
 * can read company names. Synthetic .test accounts only.
 */
import type { Locator, Page } from '@playwright/test';
import { createInvitation, expect, openProfile, settle, signInAs, test } from './fixtures.ts';
import { connectThroughUi, openMailboxes, unique } from './mail-helpers.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const NO_ACCESS = [/\/api\/v1\/invitations\/preview$/];

/** Pairs of visible top-bar controls that cover each other. */
const headerOverlaps = (page: Page) =>
  page.evaluate(() => {
    const controls = [...document.querySelectorAll('.topbar a, .topbar button')].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== 'hidden';
    });
    const found: string[] = [];
    controls.forEach((first, i) => {
      for (const second of controls.slice(i + 1)) {
        const a = first.getBoundingClientRect();
        const b = second.getBoundingClientRect();
        const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (x > 1 && y > 1)
          found.push(`${first.getAttribute('aria-label') ?? first.textContent} / ${second.textContent}`);
      }
    });
    return found;
  });

/** Nothing else is drawn over the middle of the element. */
const uncovered = (cell: Locator) =>
  cell.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + Math.min(12, r.width / 2), r.top + r.height / 2);
    return hit !== null && el.contains(hit);
  });

test.describe('@desktop-only phone layouts and roles', () => {
  test('keeps controls, messages, labels and names readable', async ({ page, google, browser, baseURL, problems }) => {
    test.setTimeout(120_000);
    await signInAs(page, google, syntheticIdentity('responsive'));
    await openMailboxes(page);
    const box = unique('layout', 'responsive.test');
    await connectThroughUi(page, 'google', box);
    const ws = /\/w\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const status = await page.evaluate(async (workspaceId) => {
      const session = (await (await fetch('/api/v1/session')).json()) as { session: { csrfToken: string } };
      const res = await fetch(`/api/v1/workspaces/${workspaceId}/leads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': session.session.csrfToken },
        body: JSON.stringify({ email: 'ana@layout-co.test', fields: { fullName: 'Ana Ray', company: 'Layout Co' } }),
      });
      await res.json(); // an unread body is aborted by the next navigation
      return res.status;
    }, ws);
    expect(status).toBe(201);

    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/w/${ws}/compose`);
    const message = page.getByRole('textbox', { name: /Message/ }).first();
    await message.fill('One.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.');
    await message.scrollIntoViewIfNeeded();
    const text = await message.boundingBox();
    const send = await page.getByRole('button', { name: 'Send now' }).boundingBox();
    expect(send?.y ?? 0).toBeGreaterThanOrEqual((text?.y ?? 0) + (text?.height ?? 0));

    await settle(page);
    await page.goto(`/w/${ws}/results`);
    const performance = page.getByRole('region', { name: 'By mailbox' });
    await expect(performance.locator('td[data-label="Bounces"]')).toBeVisible();
    await expect(performance.locator('td[data-label="Opt-outs"]')).toBeVisible();
    expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(360);

    await settle(page);
    await page.goto(`/w/${ws}/sending/limits`);
    const remaining = page.locator('.limits-grid td[data-label="Remaining"]').first();
    await expect(remaining).toBeVisible();
    const cell = await remaining.boundingBox();
    expect((cell?.x ?? 0) + (cell?.width ?? 0)).toBeLessThanOrEqual(360);

    // The emergency stop in the bar, the widest the top bar gets.
    await settle(page);
    await page.goto(`/w/${ws}`);
    await page.getByRole('button', { name: /account and sign out$/ }).click();
    await page.getByRole('button', { name: 'Emergency stop' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Stop sending now' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    for (const width of [360, 390, 412]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await headerOverlaps(page), `top bar at ${String(width)}px`).toEqual([]);
    }

    // A Reviewer has no checkbox column; the name column must not sit over the company.
    await page.setViewportSize({ width: 1440, height: 900 });
    await settle(page);
    const guest = syntheticIdentity('reviewer');
    const link = await createInvitation(page, guest.email, 'Reviewer');
    const second = await openProfile(browser, baseURL ?? '', problems, NO_ACCESS);
    try {
      const g = second.page;
      second.google.as(guest);
      await g.goto(link);
      await g.getByRole('button', { name: 'Continue with Google' }).click();
      await g.getByRole('button', { name: /^Join / }).click();
      await expect(g.getByRole('button', { name: /account and sign out$/ })).toBeVisible();
      await g.setViewportSize({ width: 1440, height: 900 });
      await settle(g, 800);
      await g.goto(`/w/${ws}/leads`);
      const company = g.getByRole('row').filter({ hasText: 'ana@layout-co.test' }).getByText('Layout Co');
      await expect(company).toBeVisible();
      expect(await uncovered(company)).toBe(true);
      await settle(g);
    } finally {
      await second.context.close();
    }
  });
});
