import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { ResultsView } from '@coldoutbox/contracts';
import { STEP_LABELS } from '@coldoutbox/core';
import { getMailboxActivity, getResultContacts, getResults } from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { Pager } from '../components/campaigns.tsx';
import { ErrorNotice, SkeletonRows, formatDate, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { Badge, n } from '../components/leads.tsx';
import { TimelineDialog } from '../components/timeline.tsx';
import { TrendChart } from '../components/charts.tsx';
import { AlertIcon, BanIcon, MailCheckIcon, ReplyIcon, ZapIcon } from '../components/icons.ts';

const pct = (v: number | null) => (v === null ? 'No data' : `${(v * 100).toFixed(1)}%`);

const STATUS_TEXT: Record<string, string> = {
  waiting: 'Waiting',
  scheduled: 'Scheduled',
  held: 'On hold',
  submitting: 'Handing over',
  accepted: 'Accepted',
  sent: 'Accepted, in Sent',
  unknown: 'Uncertain',
  failed: 'Refused',
  cancelled: 'Cancelled',
};

const FILTERS = [
  ['all', 'Everyone'],
  ['replied', 'Replied'],
  ['positive', 'Positive'],
  ['no_reply', 'No reply yet'],
  ['bounced', 'Delivery failed'],
  ['failed', 'Refused'],
  ['uncertain', 'Uncertain'],
] as const;

/**
 * Results (1.55, 1.06, 2.12): what happened, counted from recorded events.
 * People are counted once. A provider's acceptance is shown as accepted,
 * never as delivered. There are no opens or clicks: ColdOutbox does not track
 * them.
 */
export function ResultsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Results · ${workspace.name}`);
  const [params, setParams] = useSearchParams();
  const campaignId = params.get('campaign') ?? '';
  const mailboxId = params.get('mailbox') ?? '';
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const ids = { campaign: useId(), mailbox: useId(), from: useId(), to: useId() };
  const [days, setDays] = useState(30);
  const scope = {
    campaignId: campaignId || undefined,
    mailboxId: mailboxId || undefined,
    from: from || undefined,
    to: to || undefined,
  };
  const results = useQuery({
    queryKey: ['workspace', workspace.id, 'results', scope],
    queryFn: () => getResults(workspace.id, scope),
    placeholderData: keepPreviousData,
  });

  if (!workspace.permissions.includes('results.view')) {
    return (
      <section className="empty-state" aria-labelledby="no-results">
        <h1 id="no-results">Your role does not include results.</h1>
      </section>
    );
  }
  const r = results.data;
  return (
    <div className="stack">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Results</h1>
          <p className="tool-head__lead">
            Counted from recorded sends, replies and outcomes. Accepted means a provider took the message, not that it
            arrived. Opens and clicks are never tracked.
          </p>
        </div>
      </header>

      <div className="tabs-bar">
        <div className="view-tabs" role="group" aria-label="Results views">
          <a className="tab" href="#performance">
            Performance
          </a>
          {workspace.permissions.includes('sending.view') ? (
            <a className="tab" href="#mailbox-activity-title">
              Mailbox activity
            </a>
          ) : null}
        </div>
        <form
          className="toolbar results-filters"
          aria-label="Filters"
          onSubmit={(e) => {
            e.preventDefault();
          }}
        >
          <div className="filter-field">
            <label htmlFor={ids.from}>Initial email from</label>
            <input
              id={ids.from}
              className="input input--compact"
              type="date"
              value={from}
              onChange={(e) => {
                set('from', e.target.value);
              }}
            />
          </div>
          <div className="filter-field">
            <label htmlFor={ids.to}>to</label>
            <input
              id={ids.to}
              className="input input--compact"
              type="date"
              value={to}
              onChange={(e) => {
                set('to', e.target.value);
              }}
            />
          </div>
          <div className="filter-field">
            <label htmlFor={ids.campaign}>Campaign</label>
            <select
              id={ids.campaign}
              className="select select--compact"
              value={campaignId}
              onChange={(e) => {
                set('campaign', e.target.value);
              }}
            >
              <option value="">All campaigns</option>
              {(r?.campaigns ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          {r?.can.mailboxes ? (
            <div className="filter-field">
              <label htmlFor={ids.mailbox}>Sending mailbox</label>
              <select
                id={ids.mailbox}
                className="select select--compact"
                value={mailboxId}
                onChange={(e) => {
                  set('mailbox', e.target.value);
                }}
              >
                <option value="">All mailboxes</option>
                {r.mailboxes.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.email}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
        </form>
      </div>
      {from || to ? (
        <p className="faint results-cohort">
          Showing people whose initial email was handed over {from ? `from ${from}` : ''} {to ? `to ${to}` : ''}. Their
          follow-ups, replies and outcomes count whenever they happened.
        </p>
      ) : null}

      <div id="performance" className="stack">
        {results.isPending ? (
          <div className="results-loading" aria-busy="true">
            <SkeletonRows rows={2} label="Counting results" />
            <section className="panel panel--placeholder" aria-hidden="true" />
          </div>
        ) : results.isError ? (
          <ErrorNotice error={results.error} onRetry={() => void results.refetch()} />
        ) : r ? (
          <ResultsBody
            workspaceId={workspace.id}
            r={r}
            scope={scope}
            trend={
              workspace.permissions.includes('sending.view') ? (
                <ActivityTrend workspaceId={workspace.id} mailboxId={mailboxId} days={days} setDays={setDays} />
              ) : null
            }
          />
        ) : null}
      </div>

      {workspace.permissions.includes('sending.view') ? (
        <MailboxActivity workspaceId={workspace.id} days={days} setDays={setDays} />
      ) : null}
    </div>
  );
}

const PERIODS = [7, 30, 90] as const;

function PeriodSwitch({ days, setDays, label }: { days: number; setDays: (d: number) => void; label: string }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {PERIODS.map((d) => (
        <button
          key={d}
          type="button"
          className="segmented__key"
          aria-pressed={days === d}
          onClick={() => {
            setDays(d);
          }}
        >
          {d} days
        </button>
      ))}
    </div>
  );
}

/** Buckets for the trend: daily for a week, then evenly spaced for longer periods (13 at most). */
function buckets(days: number): { from: string; to: string; label: string }[] {
  const size = days <= 14 ? 1 : days <= 30 ? 3 : 7;
  const fmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
  const out: { from: string; to: string; label: string }[] = [];
  for (let end = today; end > today - days * 86_400_000; end -= size * 86_400_000) {
    const start = Math.max(end - (size - 1) * 86_400_000, today - (days - 1) * 86_400_000);
    out.unshift({
      from: new Date(start).toISOString().slice(0, 10),
      to: new Date(end).toISOString().slice(0, 10),
      label: fmt.format(new Date(end)),
    });
  }
  return out;
}

/** Messages accepted, human replies and refusals over time, summed across the mailboxes in scope. */
function ActivityTrend({
  workspaceId,
  mailboxId,
  days,
  setDays,
}: {
  workspaceId: string;
  mailboxId: string;
  days: number;
  setDays: (d: number) => void;
}) {
  const ranges = useMemo(() => buckets(days), [days]);
  const parts = useQueries({
    queries: ranges.map((b) => ({
      queryKey: ['workspace', workspaceId, 'results', 'trend', mailboxId, b.from, b.to],
      queryFn: () => getMailboxActivity(workspaceId, { from: b.from, to: b.to, ...(mailboxId ? { mailboxId } : {}) }),
      staleTime: 5 * 60_000,
    })),
  });
  const ready = parts.every((p) => p.data);
  const failed = parts.find((p) => p.isError);
  const sum = (key: 'accepted' | 'humanReplies' | 'refused' | 'automaticReplies') =>
    parts.map((p) => (p.data?.mailboxes ?? []).reduce((s, m) => s + m[key], 0));
  return (
    <section className="panel" aria-labelledby="trend-title">
      <div className="card__head">
        <div>
          <h2 id="trend-title" className="card__title">
            Activity over time
          </h2>
          <p className="panel__fine">Every message the mailboxes handed over and what came back, by day or period.</p>
        </div>
        <PeriodSwitch days={days} setDays={setDays} label="Trend period" />
      </div>
      {failed ? (
        <ErrorNotice error={failed.error} onRetry={() => void failed.refetch()} />
      ) : !ready ? (
        <div className="trend trend--loading" aria-busy="true">
          <span className="skeleton trend__skeleton" aria-hidden="true" />
          <p className="visually-hidden">Loading activity</p>
        </div>
      ) : (
        <TrendChart
          labels={ranges.map((b) => b.label)}
          caption={`Accepted messages, human replies, automatic replies and refusals, last ${String(days)} days.`}
          series={[
            { key: 'accepted', label: 'Accepted by provider', color: '--color-accent', values: sum('accepted') },
            { key: 'replies', label: 'Human replies', color: '--color-success', values: sum('humanReplies') },
            { key: 'auto', label: 'Automatic replies', color: '--color-glyph-3', values: sum('automaticReplies') },
            { key: 'refused', label: 'Refused', color: '--color-error', values: sum('refused') },
          ]}
        />
      )}
    </section>
  );
}
function SummaryCard({
  icon,
  label,
  value,
  sub,
  tone,
  title,
}: {
  icon: ReactNode;
  label: string;
  value: number;
  sub: string;
  tone: 'accent' | 'ok' | 'down' | 'muted' | 'info';
  title: string;
}) {
  return (
    <div className="summary" data-tone={tone} title={title}>
      <p className="summary__label">
        {icon}
        {label}
      </p>
      <p className="summary__value num">{n(value)}</p>
      <p className="summary__sub">{sub}</p>
      {/* The definition, for screen readers; pointer users also get it on hover. */}
      <p className="visually-hidden">{title}</p>
    </div>
  );
}

function ResultsBody({
  workspaceId,
  r,
  scope,
  trend,
}: {
  workspaceId: string;
  r: ResultsView;
  scope: { campaignId?: string; mailboxId?: string; from?: string; to?: string };
  trend: ReactNode;
}) {
  const p = r.people;
  const ofAccepted = (v: number) =>
    p.acceptedInitial === 0 ? 'No data' : `${((v / p.acceptedInitial) * 100).toFixed(1)}%`;
  const cards = (
    <div className="summaries" role="group" aria-label="Summary">
      <SummaryCard
        icon={<MailCheckIcon aria-hidden />}
        label="Initial emails accepted"
        value={p.acceptedInitial}
        sub={`of ${n(p.contacted)} handed over, ${n(p.inScope)} planned`}
        tone="accent"
        title="People whose first email a provider accepted. Acceptance is not proof of delivery."
      />
      <SummaryCard
        icon={<ReplyIcon aria-hidden />}
        label="Human replies"
        value={p.replied}
        sub={`${pct(r.rates.reply)} reply rate`}
        tone="info"
        title="Distinct people with a human reply, divided by people whose initial email was accepted."
      />
      <SummaryCard
        icon={<ZapIcon aria-hidden />}
        label="Positive"
        value={p.positive}
        sub={`${pct(r.rates.positive)} positive rate`}
        tone="ok"
        title="Interest confirmed by a person: a label, a handoff or a recorded outcome."
      />
      <SummaryCard
        icon={<AlertIcon aria-hidden />}
        label="Delivery failures"
        value={p.bounced}
        sub={`${ofAccepted(p.bounced)} of accepted`}
        tone="down"
        title="Delivery failures reported back to the mailbox."
      />
      <SummaryCard
        icon={<BanIcon aria-hidden />}
        label="Asked to stop"
        value={p.optedOut}
        sub={`${n(p.automatic)} automatic replies, not counted as replies`}
        tone="muted"
        title="People who asked not to be contacted. They stay blocked in every campaign."
      />
    </div>
  );
  if (p.inScope === 0)
    return (
      <>
        {cards}
        {trend}
        <section className="empty-state empty-state--inline" aria-labelledby="results-empty">
          <h2 id="results-empty">No results yet.</h2>
          <p>
            Results appear once a campaign has been launched and its first messages were handed to a provider. Nothing
            is estimated in the meantime.
          </p>
        </section>
      </>
    );
  return (
    <>
      {cards}
      {trend}
      <section className="panel" aria-labelledby="people-title">
        <div className="card__head">
          <h2 id="people-title" className="card__title">
            People
          </h2>
          <p className="readout">
            {r.firstSubmittedAt ? `First sent ${formatDate(r.firstSubmittedAt)}` : 'Nothing sent yet'}
            {r.lastSubmittedAt ? `, latest ${formatDate(r.lastSubmittedAt)}` : ''}
          </p>
        </div>
        <ol className="funnel" aria-label="People at each stage">
          {(
            [
              ...(p.audience !== null ? [['In the audience', p.audience]] : []),
              ['Planned', p.inScope],
              ['Initial email handed over', p.contacted],
              ['Initial email accepted', p.acceptedInitial],
              ['Replied (human)', p.replied],
              ['Positive', p.positive],
            ] as [string, number][]
          ).map(([label, value], _i, all) => {
            const top = Math.max(1, all[0]?.[1] ?? 1);
            return (
              <li key={label} className="funnel__row" style={{ '--share': String(value / top) } as CSSProperties}>
                <span className="funnel__label">{label}</span>
                <span className="funnel__bar" aria-hidden="true" />
                <span className="funnel__value num">{n(value)}</span>
              </li>
            );
          })}
        </ol>
        <p className="panel__fine">
          Reply rate {pct(r.rates.reply)}: {n(p.replied)} of {n(p.acceptedInitial)} people whose initial email was
          accepted. Delivery failures reported: {n(p.bounced)}. Automatic replies (not counted as replies):{' '}
          {n(p.automatic)}. Asked to stop: {n(p.optedOut)}.
        </p>
      </section>
      <section className="card" aria-labelledby="steps-title">
        <div className="card__head">
          <h2 id="steps-title" className="card__title">
            Initial emails and follow-ups
          </h2>
        </div>
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Messages by step">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col" className="num">
                  Planned
                </th>
                <th scope="col" className="num">
                  Upcoming
                </th>
                <th scope="col" className="num">
                  On hold
                </th>
                <th scope="col" className="num">
                  Accepted
                </th>
                <th scope="col" className="num">
                  In Sent folder
                </th>
                <th scope="col" className="num">
                  Uncertain
                </th>
                <th scope="col" className="num">
                  Refused
                </th>
                <th scope="col" className="num">
                  Cancelled
                </th>
              </tr>
            </thead>
            <tbody>
              {r.steps.map((s) => (
                <tr key={s.step}>
                  <th scope="row">{STEP_LABELS[s.step]}</th>
                  <td className="num">{n(s.planned)}</td>
                  <td className="num">{n(s.upcoming + s.submitting)}</td>
                  <td className="num">{n(s.held)}</td>
                  <td className="num">{n(s.accepted)}</td>
                  <td className="num">{n(s.confirmedSent)}</td>
                  <td className="num">{n(s.uncertain)}</td>
                  <td className="num">{n(s.refused)}</td>
                  <td className="num">{n(s.cancelled)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="faint">
          Counted from {n(r.reconciliation.sendRecords)} send records and {n(r.reconciliation.attempts)} handover
          attempts. A follow-up cancelled by a reply, bounce or stop is shown as cancelled.
          {r.reconciliation.consistent ? ' The totals match the records.' : ''}
        </p>
        {r.reconciliation.notes.length > 0 ? (
          <ul className="plain-list faint">
            {r.reconciliation.notes.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        ) : null}
      </section>

      {r.variants ? (
        <section className="card" aria-labelledby="ab-title">
          <div className="card__head">
            <h2 id="ab-title" className="card__title">
              A/B test: {r.variants.experimentName}
            </h2>
            <p className="readout">{r.variants.observationDays}-day observation period</p>
          </div>
          <p className={r.variants.verdict === 'not_enough_data' ? 'notice' : 'notice notice--ok'}>
            {r.variants.verdictText}
          </p>
          <div className="table-scroll" tabIndex={0} role="region" aria-label="Variants compared">
            <table className="grid">
              <thead>
                <tr>
                  <th scope="col">Variant</th>
                  <th scope="col" className="num">
                    Initial accepted
                  </th>
                  <th scope="col" className="num">
                    Period ended
                  </th>
                  <th scope="col" className="num">
                    Replied within period
                  </th>
                  <th scope="col" className="num">
                    Reply rate
                  </th>
                  <th scope="col" className="num">
                    Positive rate
                  </th>
                </tr>
              </thead>
              <tbody>
                {r.variants.variants.map((v) => (
                  <tr key={v.variant}>
                    <th scope="row">Variant {v.variant.toUpperCase()}</th>
                    <td className="num">{n(v.accepted)}</td>
                    <td className="num">{n(v.closed)}</td>
                    <td className="num">{n(v.repliedInWindow)}</td>
                    <td className="num">{pct(v.replyRate)}</td>
                    <td className="num">{pct(v.positiveRate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="faint">
            Only people whose observation period has ended are compared, and only replies within it count, so both
            variants are measured the same way. Each person received one variant only. At least{' '}
            {r.variants.minimumPerVariant} people per variant are needed before any comparison.
          </p>
        </section>
      ) : null}

      {r.labels.length > 0 || r.outcomes.length > 0 ? (
        <section className="card" aria-labelledby="outcomes-title">
          <div className="card__head">
            <h2 id="outcomes-title" className="card__title">
              Labels and outcomes recorded by people
            </h2>
          </div>
          <div className="results-split">
            <div>
              <h3 className="subhead">Reply labels</h3>
              {r.labels.length === 0 ? (
                <p className="faint">No replies labelled yet.</p>
              ) : (
                <ul className="flag-list">
                  {r.labels.map((l) => (
                    <li key={l.label}>
                      <span className="flag-list__count">{n(l.people)}</span> {l.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h3 className="subhead">Outcomes</h3>
              {r.outcomes.length === 0 ? (
                <p className="faint">No outcomes recorded yet.</p>
              ) : (
                <ul className="flag-list">
                  {r.outcomes.map((o) => (
                    <li key={o.outcome}>
                      <span className="flag-list__count">{n(o.people)}</span> {o.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      ) : null}

      {r.can.contacts ? <Contacts workspaceId={workspaceId} scope={scope} /> : null}
    </>
  );
}

function Contacts({
  workspaceId,
  scope,
}: {
  workspaceId: string;
  scope: { campaignId?: string; mailboxId?: string; from?: string; to?: string };
}) {
  const [filter, setFilter] = useState<string>('all');
  const [page, setPage] = useState(1);
  const [history, setHistory] = useState<{ leadId: string; label: string } | null>(null);
  const list = useQuery({
    queryKey: ['workspace', workspaceId, 'results', 'contacts', scope, filter, page],
    queryFn: () => getResultContacts(workspaceId, { ...scope, filter, page }),
    placeholderData: keepPreviousData,
  });
  return (
    <section className="card" aria-labelledby="contacts-title">
      <div className="card__head">
        <h2 id="contacts-title" className="card__title">
          People behind the numbers
        </h2>
        {list.data ? <p className="readout">{n(list.data.total)} people</p> : null}
      </div>
      <div className="segmented" role="group" aria-label="Show">
        {FILTERS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            className="segmented__key"
            aria-pressed={filter === key}
            onClick={() => {
              setFilter(key);
              setPage(1);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {list.isPending ? (
        <SkeletonRows rows={4} label="Loading people" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.rows.length === 0 ? (
        <p className="faint">Nobody matches this filter.</p>
      ) : (
        <>
          <div className="table-scroll" tabIndex={0} role="region" aria-label="People">
            <table className="grid">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Campaign</th>
                  <th scope="col">Messages</th>
                  <th scope="col">Reply</th>
                  <th scope="col">
                    <span className="visually-hidden">History</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.data.rows.map((c) => (
                  <tr key={`${c.campaignId}-${c.leadId}`}>
                    <th scope="row">
                      {c.name ?? c.email}
                      <span className="cell-sub cell-mono">{c.email}</span>
                    </th>
                    <td>
                      {c.campaignName}
                      <span className="cell-sub">
                        {c.mailboxEmail}
                        {c.variant ? ` · variant ${c.variant.toUpperCase()}` : ''}
                      </span>
                    </td>
                    <td>
                      <ul className="plain-list">
                        {c.steps.map((s) => (
                          <li key={s.step}>
                            {STEP_LABELS[s.step]}: {STATUS_TEXT[s.status] ?? s.status}
                          </li>
                        ))}
                      </ul>
                    </td>
                    <td>
                      {c.repliedAt ? <Badge tone="ok">Replied {formatDateTime(c.repliedAt)}</Badge> : '—'}{' '}
                      {c.positive ? <Badge tone="ok">Positive</Badge> : null}{' '}
                      {c.bounced ? <Badge tone="down">Delivery failed</Badge> : null}{' '}
                      {c.optedOut ? <Badge tone="warn">Asked to stop</Badge> : null}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn--secondary btn--small"
                        onClick={() => {
                          setHistory({ leadId: c.leadId, label: c.name ?? c.email });
                        }}
                      >
                        History
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={page} pageCount={list.data.pageCount} onPage={setPage} label="People pages" />
        </>
      )}
      <TimelineDialog
        workspaceId={workspaceId}
        leadId={history?.leadId ?? null}
        label={history?.label ?? ''}
        onClose={() => {
          setHistory(null);
        }}
      />
    </section>
  );
}

function MailboxActivity({
  workspaceId,
  days,
  setDays,
}: {
  workspaceId: string;
  days: number;
  setDays: (d: number) => void;
}) {
  const activity = useQuery({
    queryKey: ['workspace', workspaceId, 'results', 'mailboxes', days],
    queryFn: () => {
      const now = Date.now();
      const to = new Date(now).toISOString().slice(0, 10);
      const from = new Date(now - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      return getMailboxActivity(workspaceId, { from, to });
    },
  });
  return (
    <section className="card" aria-labelledby="mailbox-activity-title">
      <div className="card__head">
        <h2 id="mailbox-activity-title" className="card__title">
          Mailbox activity
        </h2>
        <PeriodSwitch days={days} setDays={setDays} label="Period" />
      </div>
      <p className="faint">
        Every message each mailbox handed to its provider (campaign steps, manual replies and placement tests) and what
        came back, for the period. Counts only; no message text.
      </p>
      {activity.isPending ? (
        <SkeletonRows rows={3} label="Loading mailbox activity" />
      ) : activity.isError ? (
        <ErrorNotice error={activity.error} onRetry={() => void activity.refetch()} />
      ) : activity.data.mailboxes.length === 0 ? (
        <p className="faint">No mailboxes connected yet.</p>
      ) : (
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Activity by mailbox">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">Mailbox</th>
                <th scope="col" className="num">
                  Accepted
                </th>
                <th scope="col" className="num">
                  Refused
                </th>
                <th scope="col" className="num">
                  Uncertain
                </th>
                <th scope="col" className="num">
                  Human replies
                </th>
                <th scope="col" className="num">
                  Automatic replies
                </th>
                <th scope="col" className="num">
                  Delivery reports
                </th>
              </tr>
            </thead>
            <tbody>
              {activity.data.mailboxes.map((m) => (
                <tr key={m.mailboxId}>
                  <th scope="row">
                    <span className="cell-mono">{m.email}</span>
                    <span className="cell-sub">
                      {n(m.campaignMessages)} campaign · {n(m.manualReplies)} manual replies · {n(m.placementTests)}{' '}
                      tests
                      {m.connected ? '' : ' · not connected'}
                    </span>
                  </th>
                  <td className="num">{n(m.accepted)}</td>
                  <td className="num">{n(m.refused)}</td>
                  <td className="num">{n(m.uncertain)}</td>
                  <td className="num">{n(m.humanReplies)}</td>
                  <td className="num">{n(m.automaticReplies)}</td>
                  <td className="num">{n(m.deliveryReports)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
