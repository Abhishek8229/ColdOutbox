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
import { TrendChart, type Series } from '../components/charts.tsx';
import { PopoverPanel, useIds, usePopover } from '../components/ui/Popover.tsx';
import {
  BanIcon,
  CampaignIcon,
  ChevronDownIcon,
  DateRangeIcon,
  InfoIcon,
  MailCheckIcon,
  MailboxIcon,
  MailXIcon,
  ReplyIcon,
  ThumbsUpIcon,
} from '../components/icons.ts';

/** A rate as a percentage; null (nobody in the denominator yet) reads as an em dash. */
const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
const NO_RATE = 'No rate yet: nobody in this group has an accepted initial email.';

/** "22 Dec 2026" for a YYYY-MM-DD filter value, read as a calendar date. */
const dayText = (d: string) =>
  new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${d}T00:00:00Z`),
  );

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
  const set = (values: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace: true });
  };
  const ids = { campaign: useId(), mailbox: useId() };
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
  const canSending = workspace.permissions.includes('sending.view');
  return (
    <div className="stack results">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Results</h1>
          <p className="tool-head__lead">
            Counted from recorded sends, replies and outcomes. Opens and clicks are never tracked.
          </p>
        </div>
      </header>

      <div className="tabs-bar results-bar">
        <div className="view-tabs" role="group" aria-label="Results views">
          <a className="tab" href="#performance">
            Performance
          </a>
          {canSending ? (
            <a className="tab" href="#mailbox-activity-title">
              Mailbox activity
            </a>
          ) : null}
        </div>
        <form
          className="results-filters"
          aria-label="Filters"
          onSubmit={(e) => {
            e.preventDefault();
          }}
        >
          <DateRange
            days={days}
            setDays={setDays}
            from={from}
            to={to}
            setDates={(f, t) => {
              set({ from: f, to: t });
            }}
            showPeriod={canSending}
          />
          <div className="filter-select">
            <label htmlFor={ids.campaign} className="visually-hidden">
              Campaign
            </label>
            <CampaignIcon aria-hidden />
            <select
              id={ids.campaign}
              className="select select--compact"
              value={campaignId}
              onChange={(e) => {
                set({ campaign: e.target.value });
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
            <div className="filter-select">
              <label htmlFor={ids.mailbox} className="visually-hidden">
                Sending mailbox
              </label>
              <MailboxIcon aria-hidden />
              <select
                id={ids.mailbox}
                className="select select--compact"
                value={mailboxId}
                onChange={(e) => {
                  set({ mailbox: e.target.value });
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
        <p className="results-cohort">
          Counting people whose initial email was handed over
          {from ? ` from ${dayText(from)}` : ''}
          {to ? ` to ${dayText(to)}` : ''}. Their follow-ups, replies and outcomes count whenever they happened.
        </p>
      ) : null}

      <div id="performance" className="stack results__body">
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
            trend={canSending ? <ActivityTrend workspaceId={workspace.id} mailboxId={mailboxId} days={days} /> : null}
          />
        ) : null}
      </div>

      {canSending ? <MailboxActivity workspaceId={workspace.id} days={days} /> : null}
    </div>
  );
}

const PERIODS = [7, 30, 90] as const;

/**
 * One date control for the page. The period (7, 30 or 90 days) sets the chart
 * and the mailbox table; the optional initial-email dates narrow the people
 * counted everywhere else, exactly as the separate date fields did before.
 */
function DateRange({
  days,
  setDays,
  from,
  to,
  setDates,
  showPeriod,
}: {
  days: number;
  setDays: (d: number) => void;
  from: string;
  to: string;
  setDates: (from: string, to: string) => void;
  showPeriod: boolean;
}) {
  const [pop, trigger, panel] = usePopover();
  const panelId = useIds('results-dates');
  const fromId = useId();
  const toId = useId();
  const dated = Boolean(from || to);
  const datesText =
    from && to
      ? `${dayText(from)} – ${dayText(to)}`
      : from
        ? `from ${dayText(from)}`
        : to
          ? `until ${dayText(to)}`
          : '';
  const label = showPeriod ? `Last ${String(days)} days` : dated ? `Initial email ${datesText}` : 'All dates';
  return (
    <div className="date-range">
      <button
        ref={trigger}
        type="button"
        className="btn btn--secondary date-range__trigger"
        aria-expanded={pop.open}
        aria-controls={panelId}
        onClick={pop.toggle}
      >
        <DateRangeIcon aria-hidden />
        <span className="date-range__label">
          {label}
          {showPeriod && dated ? <span className="date-range__extra">Initial email {datesText}</span> : null}
        </span>
        <ChevronDownIcon aria-hidden className="date-range__chev" />
      </button>
      <PopoverPanel state={pop} panel={panel} id={panelId} label="Date range" align="end" className="date-range__panel">
        {showPeriod ? (
          <div className="date-range__part">
            <p className="date-range__title">Activity period</p>
            <p className="date-range__hint">For the chart and the mailbox table.</p>
            <div className="date-range__presets" role="group" aria-label="Activity period">
              {PERIODS.map((d) => (
                <button
                  key={d}
                  type="button"
                  className="date-range__preset"
                  aria-pressed={days === d}
                  data-autofocus={days === d || undefined}
                  onClick={() => {
                    setDays(d);
                    pop.close();
                  }}
                >
                  Last {d} days
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="date-range__part">
          <p className="date-range__title">Initial email sent</p>
          <p className="date-range__hint">Counts only people whose first email was handed over in these dates.</p>
          <div className="date-range__dates">
            <div className="field">
              <label htmlFor={fromId}>Initial email from</label>
              <input
                id={fromId}
                className="input input--compact"
                type="date"
                value={from}
                max={to || undefined}
                data-autofocus={showPeriod ? undefined : true}
                onChange={(e) => {
                  setDates(e.target.value, to);
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={toId}>to</label>
              <input
                id={toId}
                className="input input--compact"
                type="date"
                value={to}
                min={from || undefined}
                onChange={(e) => {
                  setDates(from, e.target.value);
                }}
              />
            </div>
          </div>
          {dated ? (
            <button
              type="button"
              className="btn btn--ghost btn--small date-range__clear"
              onClick={() => {
                setDates('', '');
              }}
            >
              Clear dates
            </button>
          ) : null}
        </div>
      </PopoverPanel>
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

/** Each line keeps its metric's colour everywhere: cards, chart, legend and tooltip. */
const TREND_SERIES = [
  { key: 'accepted', label: 'Accepted by provider', color: '--tone-accepted', field: 'accepted' },
  { key: 'replies', label: 'Human replies', color: '--tone-replied', field: 'humanReplies' },
  { key: 'auto', label: 'Automatic replies', color: '--color-muted', field: 'automaticReplies' },
  { key: 'refused', label: 'Refused by provider', color: '--tone-violet', field: 'refused' },
] as const;

interface Drawn {
  signature: string;
  days: number;
  labels: string[];
  series: Series[];
}

/** Messages accepted, human replies and refusals over time, summed across the mailboxes in scope. */
function ActivityTrend({ workspaceId, mailboxId, days }: { workspaceId: string; mailboxId: string; days: number }) {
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
  let current: Drawn | null = null;
  if (ready) {
    const series: Series[] = TREND_SERIES.map((s) => ({
      key: s.key,
      label: s.label,
      color: s.color,
      values: parts.map((p) => (p.data?.mailboxes ?? []).reduce((sum, m) => sum + m[s.field], 0)),
    }));
    current = {
      signature: `${String(days)}:${mailboxId}:${series.map((s) => s.values.join(',')).join('|')}`,
      days,
      labels: ranges.map((b) => b.label),
      series,
    };
  }
  // Keep the last drawing on screen while another period loads, so the chart
  // changes once, from the old lines to the new, instead of blinking out.
  const [shown, setShown] = useState<Drawn | null>(null);
  if (current && current.signature !== shown?.signature) setShown(current);
  const view = current ?? shown;
  return (
    <section className="panel trend-panel" aria-labelledby="trend-title">
      <div className="card__head">
        <div>
          <h2 id="trend-title" className="card__title">
            Activity over time
          </h2>
          <p className="panel__fine">What the mailboxes handed over and what came back. Dates are in UTC.</p>
        </div>
        <p className="readout">Last {days} days</p>
      </div>
      {failed ? (
        <ErrorNotice error={failed.error} onRetry={() => void failed.refetch()} />
      ) : !view ? (
        <div className="trend trend--loading" aria-busy="true">
          <span className="skeleton trend__skeleton" aria-hidden="true" />
          <p className="visually-hidden">Loading activity</p>
        </div>
      ) : (
        <TrendChart
          labels={view.labels}
          busy={!current}
          caption={`Accepted messages, human replies, automatic replies and refusals, last ${String(view.days)} days.`}
          emptyText={`No messages handed over in the last ${String(view.days)} days.`}
          series={view.series}
        />
      )}
    </section>
  );
}
type Tone = 'accepted' | 'replied' | 'positive' | 'bounced' | 'optout';

function SummaryCard({
  icon,
  label,
  value,
  sub,
  subTip,
  tone,
  title,
}: {
  icon: ReactNode;
  label: string;
  value: number;
  sub: ReactNode;
  /** Explains a missing rate on hover or focus. */
  subTip?: string;
  tone: Tone;
  title: string;
}) {
  const defId = useId();
  return (
    <div className="summary" data-tone={tone}>
      <p className="summary__label">
        <span className="summary__icon" aria-hidden="true">
          {icon}
        </span>
        <span className="summary__name">
          {label}
          <button
            type="button"
            className="summary__info"
            aria-label={`About ${label}`}
            aria-describedby={defId}
            data-tip={title}
            data-tip-side="bottom"
          >
            <InfoIcon aria-hidden />
          </button>
        </span>
      </p>
      <p className="summary__value num">{n(value)}</p>
      <p className="summary__sub" data-tip={subTip} data-tip-side="bottom">
        {sub}
      </p>
      <p id={defId} className="visually-hidden">
        {title}
      </p>
    </div>
  );
}

/** A rate line: the figure and its name, or an em dash with the reason the rate does not exist yet. */
function Rate({ value, name }: { value: number | null; name: string }) {
  if (value === null)
    return (
      <>
        <span className="summary__rate" aria-hidden="true">
          —
        </span>{' '}
        {name} appears after the first accepted email
      </>
    );
  return (
    <>
      <span className="summary__rate">{pct(value)}</span> {name}
    </>
  );
}

/** Non-uniform stagger: each bar starts a little sooner after the previous one. */
const STAGGER_MS = [0, 45, 80, 105, 125, 140, 150];

function Bars({
  rows,
  label,
}: {
  rows: { key: string; label: string; value: number; tone?: Tone | 'neutral' }[];
  label: string;
}) {
  const top = Math.max(1, ...rows.map((r) => r.value));
  // Bars grow again only when the numbers change, never on a refetch that returns the same ones.
  const signature = rows.map((r) => `${r.key}:${String(r.value)}`).join('|');
  return (
    <ol key={signature} className="bars" aria-label={label}>
      {rows.map((row, i) => (
        <li
          key={row.key}
          className="bars__row"
          data-tone={row.tone ?? 'neutral'}
          style={
            {
              '--share': String(row.value / top),
              '--delay': `${String(STAGGER_MS[Math.min(i, STAGGER_MS.length - 1)] ?? 0)}ms`,
            } as CSSProperties
          }
        >
          <span className="bars__label">{row.label}</span>
          <span className="bars__track" aria-hidden="true">
            <span className="bars__fill" />
          </span>
          <span className="bars__value num">{n(row.value)}</span>
        </li>
      ))}
    </ol>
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
  const noAccepted = p.acceptedInitial === 0;
  const cards = (
    <div className="summaries" role="group" aria-label="Summary">
      <SummaryCard
        icon={<MailCheckIcon />}
        label="Initial emails accepted"
        value={p.acceptedInitial}
        sub={
          p.inScope === 0
            ? 'Nothing planned yet'
            : p.contacted === 0
              ? `None handed over yet, ${n(p.inScope)} planned`
              : `of ${n(p.contacted)} handed over, ${n(p.inScope)} planned`
        }
        tone="accepted"
        title="People whose first email a provider accepted. Acceptance is not proof of delivery."
      />
      <SummaryCard
        icon={<ReplyIcon />}
        label="Human replies"
        value={p.replied}
        sub={<Rate value={r.rates.reply} name="reply rate" />}
        subTip={r.rates.reply === null ? NO_RATE : undefined}
        tone="replied"
        title="Distinct people with a human reply, divided by people whose initial email was accepted."
      />
      <SummaryCard
        icon={<ThumbsUpIcon />}
        label="Positive"
        value={p.positive}
        sub={<Rate value={r.rates.positive} name="positive rate" />}
        subTip={r.rates.positive === null ? NO_RATE : undefined}
        tone="positive"
        title="Interest confirmed by a person: a label, a handoff or a recorded outcome."
      />
      <SummaryCard
        icon={<MailXIcon />}
        label="Delivery failures"
        value={p.bounced}
        sub={
          noAccepted ? (
            'No emails accepted yet'
          ) : (
            <>
              <span className="summary__rate">{`${((p.bounced / p.acceptedInitial) * 100).toFixed(1)}%`}</span> of
              accepted
            </>
          )
        }
        tone="bounced"
        title="Delivery failures reported back to the mailbox."
      />
      <SummaryCard
        icon={<BanIcon />}
        label="Asked to stop"
        value={p.optedOut}
        sub={`${n(p.automatic)} automatic replies, not counted as replies`}
        tone="optout"
        title="People who asked not to be contacted. They stay blocked in every campaign."
      />
    </div>
  );
  if (p.inScope === 0)
    return (
      <>
        {cards}
        {trend}
        <section className="empty-state empty-state--inline results-empty" aria-labelledby="results-empty">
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
      <div className="results-pair">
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
          <Bars
            label="People at each stage"
            rows={[
              ...(p.audience !== null ? [{ key: 'audience', label: 'In the audience', value: p.audience }] : []),
              { key: 'planned', label: 'Planned', value: p.inScope },
              { key: 'contacted', label: 'Initial email handed over', value: p.contacted },
              { key: 'accepted', label: 'Initial email accepted', value: p.acceptedInitial, tone: 'accepted' },
              { key: 'replied', label: 'Replied (human)', value: p.replied, tone: 'replied' },
              { key: 'positive', label: 'Positive', value: p.positive, tone: 'positive' },
            ]}
          />
          <p className="panel__fine">
            {r.rates.reply === null
              ? 'The reply rate appears once a provider accepts the first initial email.'
              : `Reply rate ${pct(r.rates.reply)}: ${n(p.replied)} of ${n(p.acceptedInitial)} people whose initial email was accepted.`}{' '}
            Delivery failures reported: {n(p.bounced)}. Automatic replies (not counted as replies): {n(p.automatic)}.
            Asked to stop: {n(p.optedOut)}.
          </p>
        </section>

        <section className="panel" aria-labelledby="outcomes-title">
          <div className="card__head">
            <h2 id="outcomes-title" className="card__title">
              Labels and outcomes recorded by people
            </h2>
          </div>
          <div className="results-split">
            <div className="breakdown">
              <h3 className="breakdown__title">Reply labels</h3>
              {r.labels.length === 0 ? (
                <p className="faint">No replies labelled yet.</p>
              ) : (
                <Bars
                  label="People per reply label"
                  rows={r.labels.map((l) => ({ key: l.label, label: l.text, value: l.people }))}
                />
              )}
            </div>
            <div className="breakdown">
              <h3 className="breakdown__title">Outcomes</h3>
              {r.outcomes.length === 0 ? (
                <p className="faint">No outcomes recorded yet.</p>
              ) : (
                <Bars
                  label="People per outcome"
                  rows={r.outcomes.map((o) => ({ key: o.outcome, label: o.text, value: o.people }))}
                />
              )}
            </div>
          </div>
        </section>
      </div>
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

function MailboxActivity({ workspaceId, days }: { workspaceId: string; days: number }) {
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
        <p className="readout">Last {days} days</p>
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
