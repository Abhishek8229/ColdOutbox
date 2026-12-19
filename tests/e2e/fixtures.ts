import { test as base, expect, type Page } from '@playwright/test';

/**
 * Every test fails on browser console errors, uncaught page errors, failed
 * requests, server errors and any request that leaves the local test server.
 * A test that aborts requests on purpose lists their URLs in `expectedFailures.urls`;
 * only those may fail.
 */
// An object, not a bare array: Playwright reads an array option as [value, options].
export const test = base.extend<{ expectedFailures: { urls: RegExp[] }; problems: string[] }>({
  expectedFailures: [{ urls: [] }, { option: true }],
  problems: [
    async ({ page, baseURL, expectedFailures }, use) => {
      const problems: string[] = [];
      const origin = new URL(baseURL ?? 'http://127.0.0.1').origin;
      const expected = (url: string) => expectedFailures.urls.some((pattern) => pattern.test(url));
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin && url.protocol !== 'data:') {
          problems.push(`blocked external request: ${url.href}`);
          return route.abort('blockedbyclient');
        }
        return route.fallback();
      });
      page.on('console', (message) => {
        if (message.type() !== 'error') return;
        // Chromium reports an aborted fetch as a console error naming the resource URL.
        const url = message.location().url;
        if (message.text().includes('net::ERR_FAILED') && expected(url)) return;
        problems.push(`console error: ${message.text()} (${url})`);
      });
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
      page.on('requestfailed', (request) => {
        if (!expected(request.url()))
          problems.push(`request failed: ${request.url()} ${request.failure()?.errorText ?? ''}`);
      });
      page.on('response', (response) => {
        if (response.status() >= 500) problems.push(`server error ${String(response.status())}: ${response.url()}`);
      });
      await use(problems);
      expect(problems, 'browser problems during the test').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

export async function openStatus(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'cold email made simple.' })).toBeVisible();
}

export function node(page: Page, name: string) {
  return page.getByRole('listitem').filter({ has: page.getByRole('heading', { level: 3, name, exact: true }) });
}

/** Click a job button and return the table row for the job that click created. */
export async function startJob(page: Page, button: 'run a synthetic job' | 'run one that fails') {
  const created = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/diagnostics/runs') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: button }).click();
  const response = await created;
  expect(response.status()).toBe(202);
  const { id } = (await response.json()) as { id: string };
  return page.getByRole('row').filter({ has: page.locator(`[title="${id}"]`) });
}
