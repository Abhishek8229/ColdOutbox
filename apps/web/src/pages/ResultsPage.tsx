import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { ResultsView } from '@coldoutbox/contracts';
import { STEP_LABELS } from '@coldoutbox/core';
import { getMailboxActivity, getResultContacts, getResults } from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { Pager } from '../components/campaigns.tsx';
import { ErrorNotice, SkeletonRows, formatDate, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { Badge, n } from '../components/leads.tsx';
import { TimelineDialog } from '../components/timeline.tsx';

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
      <header className="page-head">
        <p className="eyebrow">{workspace.name}</p>
        <h1>Results</h1>
        <p className="lead">
          What happened to your campaigns, counted from recorded sends, replies and outcomes. Each person counts once.
          “Accepted” means the provider took the message; it is not proof of delivery. Opens and clicks are never
          tracked.
        </p>
      </header>

      <section className="card" aria-label="Filters">
        <div className="form-row results-filters">
          <div className="field">
            <label htmlFor={ids.campaign}>Campaign</label>
            <select
              id={ids.campaign}
              className="select"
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
            <div className="field">
              <label htmlFor={ids.mailbox}>Sending mailbox</label>
              <select
                id={ids.mailbox}
                className="select"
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
          <div className="field">
            <label htmlFor={ids.from}>Initial email from</label>
            <input
              id={ids.from}
              className="input"
              type="date"
              value={from}
              onChange={(e) => {
                set('from', e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.to}>to</label>
            <input
              id={ids.to}
              className="input"
              type="date"
              value={to}
              onChange={(e) => {
                set('to', e.target.value);
              }}
            />
          </div>
        </div>
        <p className="faint">
          Dates choose the people whose initial email was handed to the provider in that range. Their follow-ups,
          replies and outcomes count whenever they happened.
        </p>
      </section>

      {results.isPending ? (
        <SkeletonRows rows={6} label="Counting results" />
      ) : results.isError ? (
        <ErrorNotice error={results.error} onRetry={() => void results.refetch()} />
      ) : r ? (
        <ResultsBody workspaceId={workspace.id} r={r} scope={scope} />
      ) : null}

      {workspace.permissions.includes('sending.view') ? <MailboxActivity workspaceId={workspace.id} /> : null}
    </div>
  );
}

function ResultsBody({
  workspaceId,
  r,
  scope,
}: {
  workspaceId: string;
  r: ResultsView;
  scope: { campaignId?: string; mailboxId?: string; from?: string; to?: string };
}) {
  const p = r.people;
  if (p.inScope === 0)
    return (
      <section className="empty-state" aria-labelledby="results-empty">
        <h2 id="results-empty">No results yet.</h2>
        <p>
          Results appear once a campaign has been launched and its first messages were handed to a provider. Nothing is
          estimated in the meantime.
        </p>
      </section>
    );
  return (
    <>
      <section className="card" aria-labelledby="people-title">
        <div className="card__head">
          <h2 id="people-title" className="card__title">
            People
          </h2>
          <p className="readout">
            {r.firstSubmittedAt ? `First sent ${formatDate(r.firstSubmittedAt)}` : 'Nothing sent yet'}
            {r.lastSubmittedAt ? ` · latest ${formatDate(r.lastSubmittedAt)}` : ''}
          </p>
        </div>
        <div className="tiles tiles--compact">
          {(
            [
              ...(p.audience !== null ? [['In the audience', p.audience]] : []),
              ['Planned', p.inScope],
              ['Initial email handed over', p.contacted],
              ['Initial email accepted', p.acceptedInitial],
              ['Replied (human)', p.replied],
              ['Positive', p.positive],
            ] as [string, number][]
          ).map(([label, value]) => (
            <div key={label} className="tile">
              <p className="tile__figure">{n(value)}</p>
              <p className="tile__text">{label}</p>
            </div>
          ))}
        </div>
        <dl className="facts results-rates">
          <div>
            <dt>Reply rate</dt>
            <dd>
              {pct(r.rates.reply)}{' '}
              <span className="faint">
                ({n(p.replied)} of {n(p.acceptedInitial)} people whose initial email was accepted)
              </span>
            </dd>
          </div>
          <div>
            <dt>Positive rate</dt>
            <dd>
              {pct(r.rates.positive)}{' '}
              <span className="faint">(interest confirmed by a person: a label, a handoff or a recorded outcome)</span>
            </dd>
          </div>
          <div>
            <dt>Delivery failures reported</dt>
            <dd>{n(p.bounced)}</dd>
          </div>
          <div>
            <dt>Automatic replies (not counted as replies)</dt>
            <dd>{n(p.automatic)}</dd>
          </div>
          <div>
            <dt>Asked to stop</dt>
            <dd>{n(p.optedOut)}</dd>
          </div>
        </dl>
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
            className={filter === key ? 'btn btn--primary btn--small' : 'btn btn--secondary btn--small'}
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

function MailboxActivity({ workspaceId }: { workspaceId: string }) {
  const [days, setDays] = useState(30);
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
        <div className="segmented" role="group" aria-label="Period">
          {[7, 30, 90].map((d) => (
            <button
              key={d}
              type="button"
              className={days === d ? 'btn btn--primary btn--small' : 'btn btn--secondary btn--small'}
              aria-pressed={days === d}
              onClick={() => {
                setDays(d);
              }}
            >
              {d} days
            </button>
          ))}
        </div>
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
