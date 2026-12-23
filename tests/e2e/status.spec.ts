import AxeBuilder from '@axe-core/playwright';
import { STATUS_PATH, expect, node, openStatus, startJob, test } from './fixtures.ts';

test.describe('development status page', () => {
  test('shows the identity, the preview label and the real state of every component', async ({ page }) => {
    await openStatus(page);
    await expect(page).toHaveTitle('ColdOutbox · development preview');
    await expect(page.getByText('ColdOutbox', { exact: true })).toBeVisible();
    await expect(page.getByText('development preview', { exact: true })).toBeVisible();
    await expect(page.getByText('Built for inboxes. No cost to start. Low cost to run.')).toBeVisible();
    await expect(page.getByText(/not the product/)).toBeVisible();

    await expect(node(page, 'web app')).toContainText('loaded');
    await expect(node(page, 'api')).toContainText('running');
    await expect(node(page, 'api')).toContainText('version smoke');
    await expect(node(page, 'database')).toContainText('connected');
    await expect(node(page, 'database')).toContainText(/postgres 18\.\d+/);
    await expect(node(page, 'database')).toContainText(/migrations (\d+) of \1(?!\d)/);
    await expect(node(page, 'background worker')).toContainText('running');
    await expect(node(page, 'background worker')).toContainText(/heartbeat (just now|\d+ s ago)/);
    await expect(page.getByRole('status')).toHaveText('Everything is running.');
    await expect(page.getByRole('definition').filter({ hasText: 'diagnostic-run' })).toBeVisible();
  });

  test('runs a synthetic job through the queue and the worker', async ({ page }) => {
    await openStatus(page);
    const row = await startJob(page, 'run a synthetic job');
    await expect(row).toContainText('completed');
    await expect(row).toContainText('applied once');
    await expect(row).toContainText('1 of 3');
  });

  test('shows a job that fails after its retries', async ({ page }) => {
    await openStatus(page);
    const row = await startJob(page, 'run one that fails');
    await expect(row).toContainText('failed', { timeout: 30_000 });
    await expect(row).toContainText('3 of 3');
    await expect(row).toContainText('not applied');
  });

  test('has no detectable accessibility violations (WCAG 2.2 AA rules)', async ({ page }) => {
    await openStatus(page);
    await expect(page.getByRole('status')).toHaveText('Everything is running.');
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
      .analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.help} (${String(v.nodes.length)})`)).toEqual([]);
  });

  test('works with the keyboard and shows a visible focus ring @desktop-only', async ({ page }) => {
    await openStatus(page);
    const order: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      await page.keyboard.press('Tab');
      const focused = page.locator(':focus');
      order.push((await focused.textContent()) ?? '');
      const outline = await focused.evaluate((el) => getComputedStyle(el).outlineStyle);
      expect(outline).not.toBe('none');
    }
    // The refresh button stays in the tab order while a timed check runs; only its label changes then.
    expect(order.map((t) => (t === 'checking' ? 'check now' : t))).toEqual([
      'check now',
      'run a synthetic job',
      'run one that fails',
    ]);
    const created = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/diagnostics/runs') && r.request().method() === 'POST',
    );
    await page.keyboard.press('Enter');
    const { id, outcome } = (await (await created).json()) as { id: string; outcome: string };
    expect(outcome).toBe('fail');
    await expect(page.locator(`[title="${id}"]`)).toBeVisible();
  });

  test('fits the screen without horizontal scrolling', async ({ page }) => {
    await openStatus(page);
    await expect(page.getByRole('status')).toHaveText('Everything is running.');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

test.describe('loading, error and recovery states', () => {
  // These tests abort status and job requests on purpose. Only those may fail.
  test.use({ expectedFailures: { urls: [/\/api\/v1\/system\/status$/, /\/api\/v1\/diagnostics\/runs$/] } });

  test('shows a loading skeleton while the status is on its way', async ({ page }) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/v1/system/status', async (route) => {
      await gate;
      await route.fallback();
    });
    await page.goto(STATUS_PATH);
    await expect(page.getByRole('status')).toHaveText('Checking each part.');
    await expect(page.locator('.node--skeleton')).toHaveCount(4);
    release();
    await expect(page.getByRole('status')).toHaveText('Everything is running.');
  });

  test('explains an unreachable API, without guessing, and recovers on retry', async ({ page }) => {
    let down = true;
    await page.route('**/api/v1/system/status', (route) => (down ? route.abort('failed') : route.fallback()));
    await page.goto(STATUS_PATH);
    await expect(node(page, 'api')).toContainText('not answering');
    await expect(node(page, 'database')).toContainText('unknown');
    await expect(node(page, 'background worker')).toContainText('unknown');
    await expect(page.getByRole('status')).toHaveText('Needs attention: api not answering.');

    down = false;
    await page.getByRole('button', { name: 'check now' }).click();
    await expect(page.getByRole('status')).toHaveText('Everything is running.');
  });

  test('explains a worker that has not started', async ({ page }) => {
    await page.route('**/api/v1/system/status', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { worker: Record<string, unknown> };
      body.worker = { ...body.worker, status: 'never-seen', lastSeenAt: null, ageSeconds: null, version: null };
      await route.fulfill({ response, json: body });
    });
    await openStatus(page);
    await expect(node(page, 'background worker')).toContainText('not started yet');
    await expect(node(page, 'background worker')).toContainText('Queued jobs wait safely until then.');
  });

  test('offers a retry when recent jobs cannot be loaded', async ({ page }) => {
    let fail = true;
    await page.route('**/api/v1/diagnostics/runs', (route) =>
      fail && route.request().method() === 'GET' ? route.abort('failed') : route.fallback(),
    );
    await openStatus(page);
    const alert = page.getByRole('alert').filter({ hasText: 'Recent jobs could not be loaded.' });
    await expect(alert).toBeVisible();
    fail = false;
    await alert.getByRole('button', { name: 'retry' }).click();
    await expect(page.getByRole('table')).toBeVisible();
  });
});
