import { describe, expect, it } from 'vitest';
import { loadApiConfig } from '../../api/src/config.ts';
import { loadWorkerConfig } from './config.ts';

const production = {
  APP_ENV: 'production',
  DATABASE_URL: 'postgres://app:n0t-a-real-but-long-value@db:5432/coldoutbox',
  PUBLIC_ORIGIN: 'https://coldoutbox.example.com',
};

/** Every setting that selects a test double, each refused by every process, including ones that ignore it. */
const UNSAFE = {
  MAILBOX_PROVIDERS: 'simulated',
  OUTBOUND_SENDING: 'simulated',
  BLOCKLIST_MONITOR: 'simulated',
  AI_DRAFTS: 'simulated',
  COMPANY_RESEARCH: 'simulated',
  HOSTED_AI: 'simulated',
  PAYMENTS: 'simulated',
  POSTMASTER_TOOLS: 'simulated',
  WEBSITE_ANALYTICS: 'simulated',
  DOMAIN_CHECKS: 'fixture',
  AUTH_TEST_IDP_KEYS: '{"k":"-----BEGIN PUBLIC KEY-----"}',
};

describe('production refuses test doubles at start-up', () => {
  it('starts with none set', () => {
    expect(() => loadApiConfig(production)).not.toThrow();
    expect(() => loadWorkerConfig(production)).not.toThrow();
  });

  it.each(Object.entries(UNSAFE))('refuses %s in the API and the worker', (name, value) => {
    const env = { ...production, [name]: value };
    for (const load of [loadApiConfig, loadWorkerConfig]) expect(() => load(env)).toThrow(name);
  });

  it('starts with Postmaster Tools live but without its client', () => {
    const env = {
      ...production,
      POSTMASTER_TOOLS: 'live',
      MAILBOX_TOKEN_KEY_ID: 'k1',
      MAILBOX_TOKEN_KEYS: `k1:${Buffer.alloc(32, 7).toString('base64')}`,
    };
    expect(() => loadApiConfig(env)).not.toThrow();
    expect(() => loadWorkerConfig(env)).not.toThrow();
  });
});
