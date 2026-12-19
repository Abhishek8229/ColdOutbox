import type { FullConfig } from '@playwright/test';
import { TEST_GOOGLE_CLIENT_ID, generateFakeGoogleKeys, publicKeysJson } from '../support/fake-google.ts';
import { startStack } from '../support/stack.ts';

export default async function globalSetup(config: FullConfig): Promise<() => Promise<void>> {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) throw new Error('playwright.config.ts must set use.baseURL');
  // A signing key for this run only. Test workers read it to mint synthetic ID tokens.
  const keys = generateFakeGoogleKeys();
  process.env.COLDOUTBOX_E2E_GOOGLE_KEYS = JSON.stringify(keys);
  const stack = await startStack({
    port: Number(new URL(baseURL).port),
    logLevel: 'warn',
    apiEnv: {
      GOOGLE_CLIENT_ID: TEST_GOOGLE_CLIENT_ID,
      AUTH_TEST_IDP_KEYS: publicKeysJson(keys),
      // Every test signs in from 127.0.0.1, so the per-address limits are raised for the suite.
      AUTH_RATE_LIMIT_PER_MINUTE: '2000',
      API_RATE_LIMIT_PER_MINUTE: '20000',
      // Fixed DNS answers for domain checks; the browser suite never sends a DNS query.
      DOMAIN_CHECKS: 'fixture',
    },
    workerEnv: { DOMAIN_CHECKS: 'fixture' },
  });
  return async () => {
    const codes = await stack.stop('signal');
    await stack.dispose();
    if (codes.api !== 0 || codes.worker !== 0) {
      throw new Error(
        `Processes did not stop cleanly: ${JSON.stringify(codes)}\n${stack.api.output()}\n${stack.worker.output()}`,
      );
    }
  };
}
