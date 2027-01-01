import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useEffect, useId } from 'react';
import { Navigate } from 'react-router';
import type { DiagnosticRunList, DiagnosticRunRequest, SystemStatus } from '@coldoutbox/contracts';
import { ApiError, createRun, getSystemStatus, listRuns } from '../api.ts';
import { Mark } from '../components/shell/Brand.tsx';
import {
  apiUnreachableViews,
  isSettled,
  overallSummary,
  runView,
  serverViews,
  webView,
  type ComponentView,
} from '../status-view.ts';

const STATUS_INTERVAL_MS = 5_000;
const appVersion = __APP_VERSION__;
const mode = import.meta.env.MODE;

/** S00 development status page. Development and test only: the API serves no status data in production. */
export function DevStatusPage() {
  const status = useQuery({ queryKey: ['system-status'], queryFn: getSystemStatus });
  useEffect(() => {
    document.title = 'ColdOutbox · development preview';
  }, []);
  // A production server has no diagnostics: nobody is shown this page there.
  if (status.error instanceof ApiError && status.error.code === 'diagnostics_disabled')
    return <Navigate to="/" replace />;
  return (
    <div className="shell dev-status">
      <header className="topbar">
        <div className="container topbar__inner">
          <p className="brand">
            <Mark />
            <span className="brand__name">ColdOutbox</span>
          </p>
          <p className="tag">development preview</p>
        </div>
      </header>

      <main id="main" className="container">
        <section className="intro" aria-labelledby="intro-title">
          <h1 id="intro-title">cold email made simple.</h1>
          <p className="lead">Built for inboxes. No cost to start. Low cost to run.</p>
          <p className="intro__note">
            You are looking at the engineering foundation, not the product. This page checks that the parts ColdOutbox
            runs on are working: the web app, the API, the worker and the database.
          </p>
        </section>

        <SystemSection />
        <DiagnosticsSection />
      </main>

      <footer className="footer">
        <div className="container">
          <p className="footer__inner">
            Open source, self-hosted. No email is sent, no tracking is used and no external service is called from this
            page.
          </p>
        </div>
      </footer>
    </div>
  );
}

function SystemSection() {
  const titleId = useId();
  const query = useQuery({
    queryKey: ['system-status'],
    queryFn: getSystemStatus,
    refetchInterval: STATUS_INTERVAL_MS,
  });
  const web = webView(appVersion, mode);
  const error = query.error instanceof ApiError ? query.error : null;

  let views: ComponentView[] | null = null;
  let summary: string;
  if (query.data) {
    views = [web, ...serverViews(query.data)];
    summary = overallSummary(views);
  } else if (error?.code === 'diagnostics_disabled') {
    summary = error.message;
  } else if (query.isError) {
    views = [web, ...apiUnreachableViews()];
    summary = overallSummary(views);
  } else {
    summary = 'Checking each part.';
  }

  return (
    <section className="section" aria-labelledby={titleId} aria-busy={query.isPending}>
      <div className="section__head">
        <h2 id={titleId}>environment status</h2>
        <div className="section__meta">
          <p className="readout" role="status" aria-live="polite">
            {summary}
          </p>
          <button
            type="button"
            className="btn btn--secondary"
            // Never disabled: the timed refresh would otherwise pull it out of the tab order for a moment.
            // A click while a check is running restarts that check.
            onClick={() => void query.refetch()}
            aria-busy={query.isFetching}
          >
            {query.isFetching ? 'checking' : 'check now'}
          </button>
        </div>
      </div>

      {views ? (
        <SystemMap views={views} />
      ) : error?.code === 'diagnostics_disabled' ? (
        <div className="well well--message">
          <p>
            Status details are only available in development and test environments. Health checks remain at
            /api/v1/health/ready.
          </p>
        </div>
      ) : (
        <MapSkeleton />
      )}

      {query.data ? <QueueReadouts status={query.data} /> : null}
      {query.data ? (
        <p className="checked">
          Checked at {new Date(query.data.checkedAt).toLocaleTimeString()}. Refreshes every 5 seconds.
        </p>
      ) : null}
    </section>
  );
}

const TONE_LABEL = { ok: 'working', warn: 'needs attention', down: 'not working', unknown: 'unknown' } as const;

function SystemMap({ views }: { views: ComponentView[] }) {
  return (
    <ol className="map" aria-label="ColdOutbox components, in the order a request travels">
      {views.map((view) => (
        <li key={view.id} className="node" data-tone={view.tone}>
          <div className="node__head">
            <h3>{view.name}</h3>
            <p className="node__state">
              <span className="visually-hidden">{TONE_LABEL[view.tone]}: </span>
              {view.state}
            </p>
          </div>
          <p className="node__role">{view.role}</p>
          {view.readouts.length > 0 ? (
            <ul className="node__readouts">
              {view.readouts.map((readout) => (
                <li key={readout} className="readout">
                  {readout}
                </li>
              ))}
            </ul>
          ) : null}
          {view.hint ? <p className="node__hint">{view.hint}</p> : null}
        </li>
      ))}
    </ol>
  );
}

function MapSkeleton() {
  return (
    <ol className="map" aria-hidden="true">
      {[0, 1, 2, 3].map((n) => (
        <li key={n} className="node node--skeleton">
          <span className="skeleton skeleton--title" />
          <span className="skeleton skeleton--line" />
          <span className="skeleton skeleton--line skeleton--short" />
        </li>
      ))}
    </ol>
  );
}

function QueueReadouts({ status }: { status: SystemStatus }) {
  const { queue } = status;
  const cell = (label: string, value: number | null) => (
    <div className="stat">
      <dt>{label}</dt>
      <dd className="num">{value ?? 'unknown'}</dd>
    </div>
  );
  return (
    <dl className="stats" aria-label={`Job queue ${queue.name}`}>
      <div className="stat stat--name">
        <dt>job queue</dt>
        <dd className="readout">{queue.name}</dd>
      </div>
      {cell('waiting', queue.waiting)}
      {cell('running', queue.active)}
      {cell('completed', queue.completed)}
      {cell('failed', queue.failed)}
    </dl>
  );
}

function DiagnosticsSection() {
  const titleId = useId();
  const client = useQueryClient();
  const runs = useQuery({
    queryKey: ['diagnostic-runs'],
    queryFn: listRuns,
    refetchInterval: (q) => (q.state.data?.runs.some((r) => !isSettled(r)) ? 1_000 : STATUS_INTERVAL_MS),
  });
  const mutation = useMutation({
    mutationFn: (input: DiagnosticRunRequest) => createRun(input),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['diagnostic-runs'] });
      void client.invalidateQueries({ queryKey: ['system-status'] });
    },
  });
  const disabled = runs.error instanceof ApiError && runs.error.status === 404;
  if (disabled) return null;

  const start = (outcome: 'succeed' | 'fail') => {
    mutation.mutate({ requestKey: crypto.randomUUID(), outcome, holdMs: 0 });
  };

  return (
    <section className="section" aria-labelledby={titleId}>
      <div className="section__head">
        <div>
          <h2 id={titleId}>synthetic jobs</h2>
          <p className="section__lead">
            Queue a job that does nothing outside the database. It proves the API, queue and worker work together.
            Nothing is sent.
          </p>
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              start('succeed');
            }}
            disabled={mutation.isPending}
          >
            {mutation.isPending ? 'queueing' : 'run a synthetic job'}
          </button>
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => {
              start('fail');
            }}
            disabled={mutation.isPending}
          >
            run one that fails
          </button>
        </div>
      </div>

      {mutation.isError ? (
        <p className="alert" role="alert">
          The job was not queued. {mutation.error instanceof ApiError ? mutation.error.message : 'Try again.'}
        </p>
      ) : null}

      <RunsTable query={runs} />
    </section>
  );
}

function RunsTable({ query }: { query: UseQueryResult<DiagnosticRunList> }) {
  if (query.isPending) {
    return (
      <div className="well" aria-busy="true">
        <p className="visually-hidden">Loading recent jobs</p>
        {[0, 1, 2].map((n) => (
          <span key={n} className="skeleton skeleton--row" aria-hidden="true" />
        ))}
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="well well--message" role="alert">
        <p>Recent jobs could not be loaded. {query.error instanceof ApiError ? query.error.message : ''}</p>
        <button type="button" className="btn btn--secondary" onClick={() => void query.refetch()}>
          retry
        </button>
      </div>
    );
  }
  const rows = query.data.runs.map(runView);
  if (rows.length === 0) {
    return (
      <div className="well well--message">
        <p>No synthetic jobs yet. Run one to check the queue and worker end to end.</p>
      </div>
    );
  }
  return (
    // Focusable so keyboard users can scroll it sideways on narrow screens.
    <div className="table-wrap" role="region" aria-label="recent synthetic jobs" tabIndex={0}>
      <table className="runs" role="table">
        <caption className="visually-hidden">Five most recent synthetic jobs</caption>
        <thead>
          <tr role="row">
            <th scope="col" role="columnheader">
              job
            </th>
            <th scope="col" role="columnheader">
              requested
            </th>
            <th scope="col" role="columnheader">
              state
            </th>
            <th scope="col" role="columnheader" className="num">
              attempts
            </th>
            <th scope="col" role="columnheader">
              effect
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} role="row">
              <td role="cell" data-label="job" className="readout" title={row.id}>
                {row.shortId}
              </td>
              <td role="cell" data-label="requested">
                {row.requested}
              </td>
              <td role="cell" data-label="state" className="run-state" data-tone={row.tone}>
                {row.state}
              </td>
              <td role="cell" data-label="attempts" className="num">
                {row.attempts}
              </td>
              <td role="cell" data-label="effect">
                {row.effect}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
