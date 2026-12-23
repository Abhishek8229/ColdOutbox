import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  booleanFlag,
  commonEnvShape,
  databaseUrlRules,
  isPostgresUrl,
  parseEnv,
  port,
  postgresUrl,
  productionSafetyProblems,
} from './config.ts';

const shape = {
  ...commonEnvShape,
  DATABASE_URL: postgresUrl(),
  API_PORT: port(4310),
  FEATURE: booleanFlag(false),
};

const strongUrl = 'postgres://coldoutbox_app:Zq8vN3kL0pR7sT2wX5yB@db.internal:5432/coldoutbox';

describe('isPostgresUrl', () => {
  it.each([
    ['postgres://u:p@localhost:5432/db', true],
    ['postgresql://u@host/db', true],
    ['mysql://u:p@host/db', false],
    ['postgres://host/db', false],
    ['postgres://u:p@host', false],
    ['not a url', false],
  ])('%s -> %s', (value, expected) => {
    expect(isPostgresUrl(value)).toBe(expected);
  });
});

describe('parseEnv', () => {
  it('applies defaults and coerces numbers and flags', () => {
    const config = parseEnv(shape, { APP_ENV: 'development', DATABASE_URL: strongUrl });
    expect(config).toMatchObject({
      APP_ENV: 'development',
      LOG_LEVEL: 'info',
      API_PORT: 4310,
      FEATURE: false,
      SHUTDOWN_TIMEOUT_MS: 25_000,
    });
  });

  it('treats empty strings as unset', () => {
    const config = parseEnv(shape, { APP_ENV: 'test', DATABASE_URL: strongUrl, API_PORT: '', FEATURE: '' });
    expect(config.API_PORT).toBe(4310);
    expect(config.FEATURE).toBe(false);
  });

  it('reports every invalid variable at once without echoing values', () => {
    const secretLookingValue = 'mysql://user:TopSecretValue123@host/db';
    let caught: unknown;
    try {
      parseEnv(shape, { APP_ENV: 'staging', DATABASE_URL: secretLookingValue, API_PORT: '99999', FEATURE: 'yes' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const error = caught as ConfigError;
    const keys = error.problems.map((p) => p.split(':')[0]);
    expect(keys).toEqual(expect.arrayContaining(['APP_ENV', 'DATABASE_URL', 'API_PORT', 'FEATURE']));
    expect(error.message).not.toContain('TopSecretValue123');
  });

  it('requires APP_ENV explicitly', () => {
    expect(() => parseEnv(shape, { DATABASE_URL: strongUrl })).toThrow(/APP_ENV/);
  });

  it('runs refine rules after the shape validates', () => {
    expect(() =>
      parseEnv(
        shape,
        { APP_ENV: 'production', DATABASE_URL: 'postgres://app:replace-with-generated-value@db/app' },
        {
          refine: (c) => databaseUrlRules(c.APP_ENV, { DATABASE_URL: c.DATABASE_URL }),
        },
      ),
    ).toThrow(/placeholder/);
  });
});

describe('databaseUrlRules', () => {
  it('allows any password outside production', () => {
    expect(databaseUrlRules('development', { DATABASE_URL: 'postgres://u:postgres@localhost/db' })).toEqual([]);
    expect(databaseUrlRules('test', { DATABASE_URL: 'postgres://u@localhost/db' })).toEqual([]);
  });

  it.each([
    ['postgres://u@db/app', /requires a database password/],
    ['postgres://u:postgres@db/app', /placeholder or default/],
    ['postgres://u:change-me-please-now@db/app', /placeholder or default/],
    ['postgres://u:short@db/app', /at least 16/],
  ])('refuses %s in production', (url, pattern) => {
    const problems = databaseUrlRules('production', { DATABASE_URL: url });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(pattern);
    expect(problems[0]).not.toMatch(/postgres:\/\//);
  });

  it('accepts a strong production password', () => {
    expect(databaseUrlRules('production', { DATABASE_URL: strongUrl })).toEqual([]);
  });
});

describe('S09 production safety', () => {
  it('refuses every simulated provider and fixed test answer in production only', () => {
    const simulated = {
      MAILBOX_PROVIDERS: 'simulated',
      OUTBOUND_SENDING: 'simulated',
      AI_DRAFTS: 'simulated',
      HOSTED_AI: 'simulated',
      PAYMENTS: 'simulated',
      COMPANY_RESEARCH: 'simulated',
      BLOCKLIST_MONITOR: 'simulated',
      DOMAIN_CHECKS: 'fixture',
    };
    const problems = productionSafetyProblems('production', simulated);
    expect(problems).toHaveLength(8);
    for (const key of Object.keys(simulated)) expect(problems.join('\n')).toContain(`${key}:`);
    expect(productionSafetyProblems('development', simulated)).toEqual([]);
    expect(productionSafetyProblems('production', { MAILBOX_PROVIDERS: 'off', OUTBOUND_SENDING: 'live' })).toEqual([]);
  });
});
