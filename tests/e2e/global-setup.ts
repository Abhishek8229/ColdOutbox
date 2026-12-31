import type { FullConfig } from '@playwright/test';
import { TEST_GOOGLE_CLIENT_ID, generateFakeGoogleKeys, publicKeysJson } from '../support/fake-google.ts';
import { randomBytes } from 'node:crypto';
import { MailSimulator } from '../support/mail-simulator.ts';
import { PostmasterSimulator } from '../support/postmaster-simulator.ts';
import { startStack } from '../support/stack.ts';

export default async function globalSetup(config: FullConfig): Promise<() => Promise<void>> {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) throw new Error('playwright.config.ts must set use.baseURL');
  // A signing key for this run only. Test workers read it to mint synthetic ID tokens.
  const keys = generateFakeGoogleKeys();
  process.env.COLDOUTBOX_E2E_GOOGLE_KEYS = JSON.stringify(keys);
  // The local mailbox provider double (S03). Test workers steer it through its control endpoints.
  const sim = new MailSimulator();
  await sim.start();
  process.env.COLDOUTBOX_E2E_MAIL_SIMULATOR = sim.url;
  // S10: the local Google Postmaster Tools double, steered through its control endpoints.
  const postmaster = new PostmasterSimulator();
  await postmaster.start();
  process.env.COLDOUTBOX_E2E_POSTMASTER_SIMULATOR = postmaster.url;
  const mail = {
    MAILBOX_PROVIDERS: 'simulated',
    MAILBOX_SIMULATOR_URL: sim.url,
    MAILBOX_TOKEN_KEYS: `k1:${randomBytes(32).toString('base64')}`,
    MAILBOX_TOKEN_KEY_ID: 'k1',
    POSTMASTER_TOOLS: 'simulated',
    POSTMASTER_SIMULATOR_URL: postmaster.url,
  };
  // Opt-in for a local run that should confirm and schedule through the simulator (COLDOUTBOX_E2E_OUTBOUND=simulated).
  // Unset, sending stays off as everywhere else in the suite.
  const outbound: Record<string, string> =
    process.env.COLDOUTBOX_E2E_OUTBOUND === 'simulated' ? { OUTBOUND_SENDING: 'simulated' } : {};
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
      OPERATOR_CONTACT: 'support@coldoutbox.example.com',
      ...mail,
      ...outbound,
    },
    workerEnv: { DOMAIN_CHECKS: 'fixture', ...mail, ...outbound, MAILBOX_SCHEDULER_SECONDS: '1' },
  });
  // Specs that need synthetic history in this run's own database (never the development one) read its name.
  process.env.COLDOUTBOX_E2E_DATABASE = stack.database.name;
  return async () => {
    const codes = await stack.stop('signal');
    await stack.dispose();
    await sim.stop();
    await postmaster.stop();
    if (codes.api !== 0 || codes.worker !== 0) {
      throw new Error(
        `Processes did not stop cleanly: ${JSON.stringify(codes)}\n${stack.api.output()}\n${stack.worker.output()}`,
      );
    }
  };
}
