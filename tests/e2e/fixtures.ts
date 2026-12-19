import { test as base, expect, type Page } from '@playwright/test';

/**
 * Every test fails on browser console errors, uncaught page errors, failed
 * requests (unless the test aborted them on purpose) and any request that
 * leaves the local test server.
 */
export const test = base.extend<{ problems: string[] }>({
  problems: [
    async ({ page, baseURL }, use) => {
      const problems: string[] = [];
      const origin = new URL(baseURL ?? 'http://127.0.0.1').origin;
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin && url.protocol !== 'data:') {
          problems.push(`blocked external request: ${url.href}`);
          return route.abort('blockedbyclient');
        }
        return route.fallback();
      });
      page.on('console', (message) => {
        if (message.type() === 'error' && !message.text().includes('net::ERR_FAILED'))
          problems.push(`console error: ${message.text()}`);
      });
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
      page.on('requestfailed', (request) => {
        const reason = request.failure()?.errorText ?? '';
        if (!reason.includes('ERR_FAILED') && !reason.includes('BLOCKED_BY_CLIENT'))
          problems.push(`request failed: ${request.url()} ${reason}`);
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
