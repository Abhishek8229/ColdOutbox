import { describe, expect, it } from 'vitest';
import type { DiagnosticRun, SystemStatus } from '@coldoutbox/contracts';
import { apiUnreachableViews, formatAge, isSettled, overallSummary, runView, serverViews } from './status-view.ts';

const healthy: SystemStatus = {
  environment: 'development',
  checkedAt: '2026-12-19T10:00:00.000Z',
  api: { status: 'ok', version: '0.0.0-dev', nodeVersion: '24.24.0', uptimeSeconds: 75 },
  database: { status: 'ok', latencyMs: 3, serverVersion: '18.7' },
  migrations: { status: 'current', applied: 1, expected: 1 },
  worker: {
    status: 'online',
    lastSeenAt: '2026-12-19T09:59:58.000Z',
    ageSeconds: 2,
    version: '0.0.0-dev',
    staleAfterSeconds: 30,
  },
  queue: { name: 'diagnostic-run', status: 'ok', waiting: 0, active: 0, completed: 4, failed: 1 },
};

const byId = (status: SystemStatus) => Object.fromEntries(serverViews(status).map((v) => [v.id, v]));

describe('serverViews', () => {
  it('reports a healthy installation with measured readouts only', () => {
    const views = byId(healthy);
    expect(views.api).toMatchObject({
      tone: 'ok',
      state: 'running',
      readouts: ['version 0.0.0-dev', 'node 24.24.0', 'up 1 min'],
    });
    expect(views.database).toMatchObject({
      tone: 'ok',
      state: 'connected',
      readouts: ['postgres 18.7', '3 ms round trip', 'migrations 1 of 1'],
      hint: null,
    });
    expect(views.worker).toMatchObject({
      tone: 'ok',
      state: 'running',
      readouts: ['heartbeat 2 s ago', 'version 0.0.0-dev'],
    });
    expect(overallSummary(serverViews(healthy))).toBe('Everything is running.');
  });

  it('explains pending migrations and an unreachable database', () => {
    expect(byId({ ...healthy, migrations: { status: 'pending', applied: 0, expected: 1 } }).database).toMatchObject({
      tone: 'warn',
      state: 'migrations pending',
      hint: 'Run pnpm db:migrate.',
    });
    const down = byId({
      ...healthy,
      database: { status: 'unavailable', latencyMs: null, serverVersion: null },
      migrations: { status: 'unknown', applied: null, expected: 1 },
      worker: { ...healthy.worker, status: 'unknown', ageSeconds: null, lastSeenAt: null, version: null },
    });
    expect(down.database).toMatchObject({ tone: 'down', state: 'unreachable', readouts: [] });
    expect(down.worker).toMatchObject({ tone: 'unknown', state: 'unknown' });
  });

  it.each([
    ['stale', 'down', 'heartbeat missing'],
    ['stopped', 'warn', 'stopped cleanly'],
    ['never-seen', 'warn', 'not started yet'],
  ] as const)('worker %s is %s', (status, tone, state) => {
    const view = byId({ ...healthy, worker: { ...healthy.worker, status } }).worker;
    expect(view).toMatchObject({ tone, state });
    expect(view?.hint).toBeTruthy();
  });

  it('names what needs attention', () => {
    const summary = overallSummary(serverViews({ ...healthy, worker: { ...healthy.worker, status: 'stale' } }));
    expect(summary).toBe('Needs attention: background worker heartbeat missing.');
  });
});

describe('apiUnreachableViews', () => {
  it('does not guess database or worker state', () => {
    const views = apiUnreachableViews();
    expect(views.map((v) => [v.id, v.tone])).toEqual([
      ['api', 'down'],
      ['database', 'unknown'],
      ['worker', 'unknown'],
    ]);
  });
});

describe('formatAge', () => {
  it.each([
    [0.4, 'just now'],
    [12, '12 s ago'],
    [600, '10 min ago'],
    [7200, '2 h ago'],
    [3 * 86400, '3 days ago'],
  ])('%s s -> %s', (seconds, text) => {
    expect(formatAge(seconds)).toBe(text);
  });
});

describe('runView', () => {
  const run = (job: DiagnosticRun['job'], effectCount = 0): DiagnosticRun => ({
    id: '0b6f2c4e-1111-4a5b-9c0d-222233334444',
    outcome: 'succeed',
    holdMs: 0,
    status: effectCount ? 'completed' : 'queued',
    effectCount,
    requestedAt: '2026-12-19T10:00:00.000Z',
    completedAt: effectCount ? '2026-12-19T10:00:01.000Z' : null,
    job,
  });

  it('describes waiting, completed and failed jobs', () => {
    expect(runView(run({ state: 'created', retryCount: 0, retryLimit: 2, failureMessage: null }))).toMatchObject({
      shortId: '0b6f2c4e',
      state: 'waiting',
      tone: 'warn',
      attempts: '0 of 3',
      effect: 'not applied',
    });
    expect(runView(run({ state: 'completed', retryCount: 0, retryLimit: 2, failureMessage: null }, 1))).toMatchObject({
      state: 'completed',
      tone: 'ok',
      attempts: '1 of 3',
      effect: 'applied once',
    });
    expect(runView(run({ state: 'failed', retryCount: 2, retryLimit: 2, failureMessage: 'x' }))).toMatchObject({
      state: 'failed',
      tone: 'down',
      attempts: '3 of 3',
    });
  });

  it('flags a duplicate effect instead of hiding it', () => {
    expect(runView(run({ state: 'completed', retryCount: 0, retryLimit: 2, failureMessage: null }, 2)).effect).toBe(
      'applied 2 times',
    );
  });

  it('knows which runs are settled', () => {
    expect(isSettled(run({ state: 'active', retryCount: 0, retryLimit: 2, failureMessage: null }))).toBe(false);
    expect(isSettled(run({ state: 'failed', retryCount: 2, retryLimit: 2, failureMessage: null }))).toBe(true);
    expect(isSettled(run(null))).toBe(false);
  });
});
