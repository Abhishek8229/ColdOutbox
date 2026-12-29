import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Local runs read the database administrator URL from the .env file written by
// `pnpm setup:local`. Existing environment variables always win.
if (existsSync('.env')) process.loadEnvFile('.env');

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * Tests run against workspace TypeScript sources, not built output. Explicit
 * aliases keep third-party packages on their normal resolution rules.
 */
const shared = {
  resolve: {
    alias: {
      '@coldoutbox/runtime': source('./packages/runtime/src/index.ts'),
      '@coldoutbox/db': source('./packages/db/src/index.ts'),
      '@coldoutbox/contracts': source('./packages/contracts/src/index.ts'),
      '@coldoutbox/core': source('./packages/core/src/index.ts'),
      '@coldoutbox/providers': source('./packages/providers/src/index.ts'),
    },
  },
};

/** CI sets JUNIT_OUTPUT so the gate job can verify real test counts. */
const junitOutput = process.env.JUNIT_OUTPUT;

export default defineConfig({
  test: {
    reporters: junitOutput ? ['default', ['junit', { outputFile: junitOutput }]] : ['default'],
    projects: [
      {
        ...shared,
        test: {
          name: 'unit',
          environment: 'node',
          include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'scripts/**/*.test.ts'],
          exclude: ['**/*.int.test.ts', '**/node_modules/**', '**/dist/**'],
        },
      },
      {
        ...shared,
        test: {
          name: 'integration',
          environment: 'node',
          include: ['tests/integration/**/*.int.test.ts'],
          globalSetup: ['tests/support/vitest-global-setup.ts'],
          // Files run one at a time: each starts workers and connection pools, and
          // timing-sensitive shutdown tests stay deterministic on small machines.
          fileParallelism: false,
          testTimeout: 90_000,
          hookTimeout: 60_000,
        },
      },
      {
        ...shared,
        test: {
          // Benchmarks on disposable databases (pnpm test:bench). Run by hand, not in CI: they take minutes.
          name: 'bench',
          environment: 'node',
          include: ['tests/bench/**/*.bench.int.ts'],
          globalSetup: ['tests/support/vitest-global-setup.ts'],
          fileParallelism: false,
          testTimeout: 1_800_000,
          hookTimeout: 300_000,
        },
      },
      {
        ...shared,
        test: {
          name: 'smoke',
          environment: 'node',
          include: ['tests/smoke/**/*.smoke.test.ts'],
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
