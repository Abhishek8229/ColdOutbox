import { describe, expect, it } from 'vitest';
import { ConfigError } from '@coldoutbox/runtime';
import { loadWorkerConfig } from './config.ts';

const base = { APP_ENV: 'development', DATABASE_URL: 'postgres://app:local@127.0.0.1:54329/coldoutbox' };

describe('loadWorkerConfig', () => {
  it('applies safe defaults', () => {
    expect(loadWorkerConfig(base)).toMatchObject({
      WORKER_CONCURRENCY: 2,
      WORKER_HEARTBEAT_SECONDS: 10,
      WORKER_POLL_INTERVAL_SECONDS: 2,
      WORKER_MONITOR_INTERVAL_SECONDS: 30,
      DB_POOL_MAX: 3,
    });
  });

  it('bounds concurrency and polling', () => {
    expect(() => loadWorkerConfig({ ...base, WORKER_CONCURRENCY: '50' })).toThrow(ConfigError);
    expect(() => loadWorkerConfig({ ...base, WORKER_POLL_INTERVAL_SECONDS: '0.1' })).toThrow(
      /WORKER_POLL_INTERVAL_SECONDS/,
    );
  });

  it('refuses a weak database password in production', () => {
    expect(() => loadWorkerConfig({ ...base, APP_ENV: 'production' })).toThrow(/at least 16 characters/);
  });
});
