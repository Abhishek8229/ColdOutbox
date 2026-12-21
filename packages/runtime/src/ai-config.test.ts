import { describe, expect, it } from 'vitest';
import { aiConfigProblems, aiEnvShape, aiSettings } from './ai-config.ts';
import { parseEnv } from './config.ts';

const parse = (env: Record<string, string>) => parseEnv(aiEnvShape, env);

describe('AI and research settings (S07)', () => {
  it('turns everything off by default', () => {
    const c = parse({});
    expect(c).toMatchObject({ AI_DRAFTS: 'off', COMPANY_RESEARCH: 'off', AI_EXTERNAL_MAILBOX_CONTENT: false });
    expect(aiConfigProblems(c, 'production')).toEqual([]);
    expect(aiSettings(c)).toMatchObject({ mode: 'off', research: 'off', keyring: null, externalMailboxContent: false });
  });

  it('refuses simulations in production and a live writer without a model and sealing keys', () => {
    expect(
      aiConfigProblems(parse({ AI_DRAFTS: 'simulated', COMPANY_RESEARCH: 'simulated' }), 'production'),
    ).toHaveLength(2);
    expect(aiConfigProblems(parse({ AI_DRAFTS: 'simulated' }), 'development')).toEqual([]);
    const live = aiConfigProblems(parse({ AI_DRAFTS: 'live' }), 'development');
    expect(live.some((p) => p.startsWith('WIRO_MODEL'))).toBe(true);
    expect(live.some((p) => p.includes('MAILBOX_TOKEN_KEYS'))).toBe(true);
    expect(aiConfigProblems(parse({ WIRO_API_BASE: 'http://10.0.0.1' }), 'development')).toHaveLength(1);
  });
});
