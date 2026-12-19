import type { DiagnosticRun, SystemStatus } from '@coldoutbox/contracts';

/**
 * Turns the API's status into what the screen says. Pure, so every wording and
 * state rule is unit-tested. Nothing here is invented: each line comes from a
 * field the API measured, and missing data is shown as unknown.
 */

export type Tone = 'ok' | 'warn' | 'down' | 'unknown';

export interface ComponentView {
  id: 'web' | 'api' | 'database' | 'worker';
  name: string;
  role: string;
  tone: Tone;
  state: string;
  readouts: string[];
  hint: string | null;
}

export function formatAge(seconds: number): string {
  if (seconds < 1) return 'just now';
  if (seconds < 90) return `${String(Math.round(seconds))} s ago`;
  if (seconds < 90 * 60) return `${String(Math.round(seconds / 60))} min ago`;
  if (seconds < 36 * 3600) return `${String(Math.round(seconds / 3600))} h ago`;
  return `${String(Math.round(seconds / 86400))} days ago`;
}

export function formatUptime(seconds: number): string {
  if (seconds < 60) return `${String(seconds)} s`;
  if (seconds < 3600) return `${String(Math.floor(seconds / 60))} min`;
  return `${String(Math.floor(seconds / 3600))} h ${String(Math.floor((seconds % 3600) / 60))} min`;
}

export function webView(version: string, mode: string): ComponentView {
  return {
    id: 'web',
    name: 'web app',
    role: 'this page, built with Vite and React',
    tone: 'ok',
    state: 'loaded',
    readouts: [`version ${version}`, `mode ${mode}`],
    hint: null,
  };
}

export function apiUnreachableViews(): ComponentView[] {
  return [
    {
      id: 'api',
      name: 'api',
      role: 'serves this page, checks and records decisions',
      tone: 'down',
      state: 'not answering',
      readouts: [],
      hint: 'Start it with pnpm dev, then retry.',
    },
    ...(['database', 'worker'] as const).map<ComponentView>((id) => ({
      id,
      name: id === 'database' ? 'database' : 'background worker',
      role: id === 'database' ? 'PostgreSQL, remembers what happened' : 'runs queued jobs when the browser is closed',
      tone: 'unknown',
      state: 'unknown',
      readouts: [],
      hint: 'Only the API can check this.',
    })),
  ];
}

export function serverViews(status: SystemStatus): ComponentView[] {
  const { api, database, migrations, worker } = status;

  const databaseTone: Tone = database.status !== 'ok' ? 'down' : migrations.status === 'current' ? 'ok' : 'warn';
  const databaseState =
    database.status !== 'ok'
      ? 'unreachable'
      : migrations.status === 'current'
        ? 'connected'
        : migrations.status === 'pending'
          ? 'migrations pending'
          : migrations.status === 'mismatch'
            ? 'migration history mismatch'
            : 'migrations unknown';
  const databaseHint =
    database.status !== 'ok'
      ? 'Start it with pnpm db:up, or run pnpm setup:local.'
      : migrations.status === 'pending'
        ? 'Run pnpm db:migrate.'
        : migrations.status === 'mismatch'
          ? 'An applied migration differs from this release. Do not edit applied migrations.'
          : null;

  const workerTone: Tone =
    worker.status === 'online'
      ? 'ok'
      : worker.status === 'stale'
        ? 'down'
        : worker.status === 'unknown'
          ? 'unknown'
          : 'warn';
  const workerState = {
    online: 'running',
    stale: 'heartbeat missing',
    stopped: 'stopped cleanly',
    'never-seen': 'not started yet',
    unknown: 'unknown',
  }[worker.status];
  const workerHint = {
    online: null,
    stale: `No heartbeat for more than ${String(worker.staleAfterSeconds)} s. It may have crashed or lost the database.`,
    stopped: 'Start it with pnpm dev. Queued jobs wait safely until then.',
    'never-seen': 'Start it with pnpm dev. Queued jobs wait safely until then.',
    unknown: 'The database could not be read.',
  }[worker.status];

  return [
    {
      id: 'api',
      name: 'api',
      role: 'serves this page, checks and records decisions',
      tone: 'ok',
      state: 'running',
      readouts: [`version ${api.version}`, `node ${api.nodeVersion}`, `up ${formatUptime(api.uptimeSeconds)}`],
      hint: null,
    },
    {
      id: 'database',
      name: 'database',
      role: 'PostgreSQL, remembers what happened',
      tone: databaseTone,
      state: databaseState,
      readouts: [
        ...(database.serverVersion ? [`postgres ${database.serverVersion}`] : []),
        ...(database.latencyMs !== null ? [`${String(database.latencyMs)} ms round trip`] : []),
        ...(migrations.applied !== null
          ? [`migrations ${String(migrations.applied)} of ${String(migrations.expected)}`]
          : []),
      ],
      hint: databaseHint,
    },
    {
      id: 'worker',
      name: 'background worker',
      role: 'runs queued jobs when the browser is closed',
      tone: workerTone,
      state: workerState,
      readouts: [
        ...(worker.ageSeconds !== null ? [`heartbeat ${formatAge(worker.ageSeconds)}`] : []),
        ...(worker.version ? [`version ${worker.version}`] : []),
      ],
      hint: workerHint,
    },
  ];
}

export function overallSummary(views: readonly ComponentView[]): string {
  const problems = views.filter((v) => v.tone === 'down' || v.tone === 'warn');
  if (problems.length === 0 && views.every((v) => v.tone === 'ok')) return 'Everything is running.';
  if (problems.length === 0) return 'Some readings are unknown.';
  return `Needs attention: ${problems.map((v) => `${v.name} ${v.state}`).join(', ')}.`;
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

export function isSettled(run: DiagnosticRun): boolean {
  return run.job !== null && TERMINAL.has(run.job.state);
}

export interface RunView {
  id: string;
  shortId: string;
  requested: string;
  tone: Tone;
  state: string;
  attempts: string;
  effect: string;
}

export function runView(run: DiagnosticRun): RunView {
  const job = run.job;
  const state =
    job === null
      ? 'job missing'
      : job.state === 'created'
        ? 'waiting'
        : job.state === 'retry'
          ? 'waiting to retry'
          : job.state;
  const tone: Tone =
    job === null
      ? 'down'
      : job.state === 'completed'
        ? 'ok'
        : job.state === 'failed' || job.state === 'cancelled'
          ? 'down'
          : 'warn';
  return {
    id: run.id,
    shortId: run.id.slice(0, 8),
    requested: run.outcome === 'succeed' ? 'succeed' : 'fail on purpose',
    tone,
    state,
    attempts: job
      ? `${String(job.retryCount + (job.state === 'created' ? 0 : 1))} of ${String(job.retryLimit + 1)}`
      : 'none',
    effect:
      run.effectCount === 1
        ? 'applied once'
        : run.effectCount === 0
          ? 'not applied'
          : `applied ${String(run.effectCount)} times`,
  };
}
