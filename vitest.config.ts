import { defineConfig } from 'vitest/config';

/** Resolve workspace packages to their TypeScript sources during tests. */
const conditions = ['@coldoutbox/source', 'module', 'node', 'import', 'default'];

const shared = {
  resolve: { conditions },
  ssr: { resolve: { conditions, externalConditions: ['@coldoutbox/source'] } },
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
    ],
  },
});
