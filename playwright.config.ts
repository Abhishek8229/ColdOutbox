import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

// Local runs read DATABASE_ADMIN_URL from the .env written by pnpm setup:local.
if (existsSync('.env')) process.loadEnvFile('.env');

const port = Number(process.env.COLDOUTBOX_E2E_PORT ?? '4391');
const junitOutput = process.env.JUNIT_OUTPUT;

/**
 * Browser tests run against the production build (pnpm build first): the built
 * API serves the built web app, and the built worker processes jobs, all on a
 * fresh test database. No external network is used.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 15_000 },
  reporter: junitOutput ? [['list'], ['junit', { outputFile: junitOutput }]] : [['list']],
  globalSetup: './tests/e2e/global-setup.ts',
  outputDir: 'test-results/e2e',
  use: {
    baseURL: `http://127.0.0.1:${String(port)}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // Requests that leave the local test server are blocked by the fixture in tests/e2e/fixtures.ts.
    serviceWorkers: 'block',
  },
  projects: [
    // Phone-only checks (the navigation drawer) are filtered out of the desktop run the same way.
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
      grepInvert: /@phone-only/,
    },
    // Keyboard checks run at desktop size only. They are filtered out here rather
    // than skipped, so reports never contain skipped tests.
    { name: 'phone', use: { ...devices['Pixel 7'] }, grepInvert: /@desktop-only/ },
  ],
});
