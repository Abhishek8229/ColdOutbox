import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { productionSafetyProblems } from './config.ts';
import { postmasterConfigProblems, postmasterGaps, postmasterSettings } from './postmaster-config.ts';

const keys = { MAILBOX_TOKEN_KEYS: `k1:${randomBytes(32).toString('base64')}`, MAILBOX_TOKEN_KEY_ID: 'k1' };
const client = {
  POSTMASTER_GOOGLE_CLIENT_ID: '123456789-abcdef.apps.googleusercontent.com',
  POSTMASTER_GOOGLE_CLIENT_SECRET: 'placeholder-not-a-secret',
};

describe('Postmaster Tools settings', () => {
  it('is off by default and needs nothing then', () => {
    const s = postmasterSettings({ POSTMASTER_TOOLS: 'off' });
    expect([s.mode, s.configured, s.client, s.keyring]).toEqual(['off', false, null, null]);
    expect(postmasterGaps({ POSTMASTER_TOOLS: 'off' })).toEqual([]);
  });

  it('refuses the simulator in production, before start-up, and a non-loopback simulator', () => {
    expect(postmasterConfigProblems({ POSTMASTER_TOOLS: 'simulated' }, 'production')).toHaveLength(1);
    expect(productionSafetyProblems('production', { POSTMASTER_TOOLS: 'simulated' })).toEqual([
      'POSTMASTER_TOOLS: simulated providers are for development and tests; production refuses them',
    ]);
    expect(
      postmasterConfigProblems(
        { POSTMASTER_TOOLS: 'simulated', POSTMASTER_SIMULATOR_URL: 'https://postmaster.example.com' },
        'development',
      ),
    ).toHaveLength(1);
    expect(postmasterConfigProblems({ POSTMASTER_TOOLS: 'live' }, 'production')).toEqual([]);
  });

  it('reports a live setup without its client or keys as not configured instead of stopping the server', () => {
    const missing = postmasterSettings({ POSTMASTER_TOOLS: 'live' });
    expect([missing.mode, missing.configured]).toEqual(['live', false]);
    const gaps = postmasterGaps({ POSTMASTER_TOOLS: 'live' });
    expect(gaps.join(' ')).toMatch(/MAILBOX_TOKEN_KEYS/);
    expect(gaps.join(' ')).toMatch(/POSTMASTER_GOOGLE_CLIENT_ID/);
    expect(gaps.join(' ')).not.toContain('placeholder');
    expect(postmasterGaps({ POSTMASTER_TOOLS: 'live', ...keys, ...client, POSTMASTER_GOOGLE_CLIENT_ID: 'x' })).toEqual([
      'POSTMASTER_GOOGLE_CLIENT_ID: does not look like a Google OAuth web client ID',
    ]);
  });

  it('is configured with a client and keys, and knows when the client is shared with mailboxes', () => {
    const live = postmasterSettings({ POSTMASTER_TOOLS: 'live', ...keys, ...client });
    expect([live.configured, live.simulatorUrl, live.sharesMailboxClient]).toEqual([true, null, false]);
    const shared = postmasterSettings({
      POSTMASTER_TOOLS: 'live',
      ...keys,
      ...client,
      GOOGLE_MAILBOX_CLIENT_ID: client.POSTMASTER_GOOGLE_CLIENT_ID,
    });
    expect(shared.sharesMailboxClient).toBe(true);
    const sim = postmasterSettings({ POSTMASTER_TOOLS: 'simulated', ...keys });
    expect([sim.configured, sim.simulatorUrl]).toEqual([true, 'http://127.0.0.1:4398']);
  });
});
