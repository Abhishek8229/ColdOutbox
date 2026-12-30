import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Fragment, useId, useState, type CSSProperties, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { ActivityQuery, ActivityToday, Allowance } from '@coldoutbox/contracts';
import { GLOBAL_LIMITS_TEXT, addDays } from '@coldoutbox/core';
import { getActivityHistory, getActivityRecords, getActivityToday, getActivityUpcoming } from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { TrendChart } from '../components/charts.tsx';
import { ErrorNotice, SkeletonRows, useDocumentTitle } from '../components/common.tsx';
import { ChevronDownIcon, ChevronRightIcon, InfoIcon, ShieldIcon } from '../components/icons.ts';
import { n, plural } from '../components/leads.tsx';
import {
  CapacityBadge,
  CapacityBar,
  TYPE_TEXT,
  ZoneSuggestion,
  activityKey,
  dateIn,
  dayText,
  untilText,
} from '../components/send-limits.tsx';
import { useSendingOverview } from '../components/sending.tsx';

/**
 * Sending Activity: what was sent today, what happened before and what is planned, across the
 * workspace. Calendar days use the workspace's reporting time zone; capacity uses the rolling
 * 24-hour reservations the worker enforces. No opens, clicks or recipient tracking.
 */

type Tab = 'today' | 'history' | 'upcoming';
const TABS: { key: Tab; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'history', label: 'History' },
  { key: 'upcoming', label: 'Upcoming' },
];

function Stat({ label, value, sub, tip }: { label: string; value: ReactNode; sub?: ReactNode; tip?: string }) {
  return (
    <div className="act-stat">
      <p className="act-stat__label">
        {label}
        {tip ? (
          <span className="act-stat__tip" data-tip={tip} data-tip-side="bottom" aria-label={tip} role="img">
            <InfoIcon aria-hidden />
          </span>
        ) : null}
      </p>
      <p className="act-stat__value num">{value}</p>
      {sub ? <p className="act-stat__sub">{sub}</p> : null}
    </div>
  );
}

/**
 * Several related counts in one card, each with its own label. A count above zero takes its tone
 * (failed red, on hold or uncertain amber); zero stays neutral, and the label always says what it is.
 */
function SplitStat({
  label,
  items,
  sub,
}: {
  label: string;
  items: { label: string; value: number; tone: 'down' | 'warn' | 'muted'; tip?: string }[];
  sub?: ReactNode;
}) {
  return (
    <div className="act-stat">
      <p className="act-stat__label">{label}</p>
      <dl className="act-counts">
        {items.map((i) => (
          <div
            key={i.label}
            className="act-count"
            data-tone={i.value > 0 && i.tone !== 'muted' ? i.tone : undefined}
            data-tip={i.tip}
            data-tip-side="bottom"
          >
            <dt>{i.label}</dt>
            <dd className="num">{n(i.value)}</dd>
          </div>
        ))}
      </dl>
      {sub ? <p className="act-stat__sub">{sub}</p> : null}
    </div>
  );
}

/** A limit as a figure; without a custom value it is marked as the platform maximum, not a target. */
function LimitValue({
  allowance,
  perDay = false,
}: {
  allowance: Pick<Allowance, 'limit' | 'inherited'>;
  perDay?: boolean;
}) {
  return (
    <>
      {n(allowance.limit)}
      {perDay ? ' a day' : ''}
      {allowance.inherited ? <span className="act-max">Platform max</span> : null}
    </>
  );
}

function AllowanceStat({ allowance }: { allowance: Allowance }) {
  return (
    <div className="act-stat act-stat--wide">
      <p className="act-stat__label">
        Global workspace limit <CapacityBadge state={allowance.state} />
      </p>
      <p className="act-stat__value num">
        {n(allowance.remaining)} <span className="act-stat__unit">of {n(allowance.limit)} left</span>
      </p>
      <CapacityBar allowance={allowance} label="Workspace rolling allowance used" compact />
      <p className="act-stat__sub">
        {n(allowance.used)} used in the last 24 hours
        {allowance.nextFreeAt ? ` · next message fits ${untilText(allowance.nextFreeAt) ?? ''}` : ''}
      </p>
    </div>
  );
}

/** One bar pair per hour of the reporting day: sent (solid) and planned (outlined). */
function HourChart({ data, zone }: { data: ActivityToday; zone: string }) {
  const max = Math.max(4, ...data.timeline.map((b) => b.sent + b.planned));
  const nowHour = Number(
    new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: zone }).format(new Date()),
  );
  const id = useId();
  const empty = data.timeline.every((b) => b.sent + b.planned === 0);
  const nowLabel = `${String(nowHour).padStart(2, '0')}:00`;
  if (empty)
    return (
      <div className="hours-empty" role="status">
        <p className="hours-empty__title">Nothing sent or planned today</p>
        <p className="hours-empty__text">
          Messages appear here by hour once they are sent or scheduled for today ({zone}).
        </p>
      </div>
    );
  return (
    <figure className="hours" aria-labelledby={id}>
      <figcaption id={id} className="visually-hidden">
        Emails sent and planned by hour, {data.date} ({zone}). The current hour is {nowLabel}.
      </figcaption>
      <div className="hours__bars" aria-hidden="true">
        {data.timeline.map((b) => (
          <div
            key={b.bucket}
            className="hours__col"
            data-now={Number(b.bucket) === nowHour || undefined}
            data-tip={`${b.bucket.padStart(2, '0')}:00${Number(b.bucket) === nowHour ? ' (now)' : ''} · ${n(b.sent)} sent${b.planned ? `, ${n(b.planned)} planned` : ''}`}
            data-tip-side="top"
          >
            {Number(b.bucket) === nowHour ? <span className="hours__now">Now</span> : null}
            {b.planned > 0 ? (
              <span className="hours__planned" style={{ '--h': String(b.planned / max) } as CSSProperties} />
            ) : null}
            {b.sent > 0 ? (
              <span className="hours__sent" style={{ '--h': String(b.sent / max) } as CSSProperties} />
            ) : null}
          </div>
        ))}
      </div>
      <div className="hours__axis" aria-hidden="true">
        {['00', '06', '12', '18', '24'].map((h) => (
          <span key={h}>{h}</span>
        ))}
      </div>
      <div className="hours__legend" aria-hidden="true">
        <span data-key="sent">Sent</span>
        <span data-key="planned">Planned (estimate)</span>
        <span data-key="now">Current hour ({nowLabel})</span>
      </div>
      <div className="visually-hidden">
        <table>
          <thead>
            <tr>
              <th scope="col">Hour</th>
              <th scope="col">Sent</th>
              <th scope="col">Planned</th>
            </tr>
          </thead>
          <tbody>
            {data.timeline
              .filter((b) => b.sent + b.planned > 0)
              .map((b) => (
                <tr key={b.bucket}>
                  <th scope="row">{b.bucket.padStart(2, '0')}:00</th>
                  <td>{b.sent}</td>
                  <td>{b.planned}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

function DomainTable({ data, zone }: { data: ActivityToday; zone: string }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  if (data.domains.length === 0)
    return <p className="empty-state empty-state--inline">No sending mailboxes or activity yet.</p>;
  return (
    <div
      className="table-scroll table-scroll--keep"
      tabIndex={0}
      role="region"
      aria-label="Today by domain and mailbox, table"
    >
      <table className="grid grid--keep act-grid">
        <caption className="visually-hidden">Today by sending domain and mailbox</caption>
        <thead>
          <tr>
            <th scope="col">Domain or mailbox</th>
            <th scope="col">Sent today</th>
            <th scope="col">Scheduled</th>
            <th scope="col">Used (24 h)</th>
            <th scope="col">Limit</th>
            <th scope="col">Remaining</th>
            <th scope="col">Next planned</th>
          </tr>
        </thead>
        {data.domains.map((d) => {
          const expanded = open.has(d.domain);
          return (
            <tbody key={d.domain}>
              <tr className="limits-grid__domain">
                <th scope="row">
                  <button
                    type="button"
                    className="limits-grid__toggle"
                    aria-expanded={expanded}
                    onClick={() => {
                      setOpen((s) => {
                        const next = new Set(s);
                        if (next.has(d.domain)) next.delete(d.domain);
                        else next.add(d.domain);
                        return next;
                      });
                    }}
                  >
                    {expanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
                    <span className="limits-grid__name">{d.domain}</span>
                    <span className="faint">{plural(d.mailboxCount, 'mailbox', 'mailboxes')}</span>
                  </button>
                </th>
                <td className="num">{n(d.sent)}</td>
                <td className="num">{n(d.scheduled)}</td>
                <td>
                  <span className="act-used">
                    <span className="num">{n(d.allowance.used)}</span>
                    <CapacityBar allowance={d.allowance} label={`${d.domain} allowance used`} compact />
                  </span>
                </td>
                <td className="num">
                  <LimitValue allowance={d.allowance} />
                </td>
                <td className="num">
                  {n(d.allowance.remaining)} <CapacityBadge state={d.allowance.state} />
                </td>
                <td />
              </tr>
              {expanded
                ? d.mailboxes.map((m) => (
                    <tr key={m.email} className="limits-grid__mailbox">
                      <th scope="row">
                        <span className="limits-grid__name">{m.email}</span>
                        <span className="badges">
                          {m.status && m.status !== 'connected' ? (
                            <span className="badge" data-tone="warn">
                              {m.status.replace(/_/g, ' ')}
                            </span>
                          ) : m.status === null ? (
                            <span className="badge" data-tone="muted">
                              History only
                            </span>
                          ) : null}
                          {m.simulated ? (
                            <span className="badge" data-tone="info">
                              Simulated
                            </span>
                          ) : null}
                        </span>
                      </th>
                      <td className="num">{n(m.sent)}</td>
                      <td className="num">{n(m.scheduled)}</td>
                      <td>
                        <span className="act-used">
                          <span className="num">{n(m.allowance.used)}</span>
                          <CapacityBar allowance={m.allowance} label={`${m.email} allowance used`} compact />
                        </span>
                      </td>
                      <td className="num">
                        <LimitValue allowance={m.allowance} />
                      </td>
                      <td className="num">
                        {n(m.allowance.remaining)} <CapacityBadge state={m.allowance.state} />
                      </td>
                      <td className="num">
                        {m.nextPlannedEstimated ? 'Not before ' : ''}
                        {m.nextPlannedAt ? dateIn(zone, m.nextPlannedAt) : '–'}
                      </td>
                    </tr>
                  ))
                : null}
            </tbody>
          );
        })}
      </table>
    </div>
  );
}

const STATUS_OPTIONS = [
  ['', 'All activity'],
  ['sent', 'Sent'],
  ['scheduled', 'Scheduled'],
  ['in_flight', 'Sending now'],
  ['failed', 'Failed'],
  ['uncertain', 'Uncertain'],
  ['held', 'On hold'],
  ['cancelled', 'Cancelled'],
] as const;

function Records({
  workspaceId,
  base,
  zone,
  title,
  fixedStatus,
}: {
  workspaceId: string;
  base: Partial<ActivityQuery>;
  zone: string;
  title: string;
  fixedStatus?: ActivityQuery['status'];
}) {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<ActivityQuery['status'] | ''>(fixedStatus ?? '');
  const id = useId();
  const q = { ...base, ...(status ? { status } : {}), page };
  const list = useQuery({
    queryKey: [...activityKey(workspaceId), 'records', q],
    queryFn: () => getActivityRecords(workspaceId, q),
    placeholderData: keepPreviousData,
  });
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / list.data.pageSize)) : 1;
  return (
    <section className="act-records" aria-labelledby={id}>
      <div className="act-section__head">
        <h3 id={id} className="card__title">
          {title}
        </h3>
        {fixedStatus ? null : (
          <div className="filter-select">
            <label htmlFor={`${id}-status`} className="visually-hidden">
              Status
            </label>
            <select
              id={`${id}-status`}
              className="select select--compact"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as ActivityQuery['status'] | '');
                setPage(1);
              }}
            >
              {STATUS_OPTIONS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      {list.isError ? <ErrorNotice error={list.error} onRetry={() => void list.refetch()} /> : null}
      {!list.data ? (
        <SkeletonRows rows={4} label="Loading sending records" />
      ) : list.data.rows.length === 0 ? (
        <p className="empty-state empty-state--inline">No sending records match.</p>
      ) : (
        <div
          className="table-scroll table-scroll--keep table-scroll--short"
          tabIndex={0}
          role="region"
          aria-label={`${title}, table`}
        >
          <table className="grid grid--keep act-grid">
            <caption className="visually-hidden">{title}</caption>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Mailbox</th>
                <th scope="col">Campaign</th>
                <th scope="col">Type</th>
                <th scope="col">Status</th>
                <th scope="col">Recipient</th>
              </tr>
            </thead>
            <tbody>
              {list.data.rows.map((r) => (
                <tr key={r.id}>
                  <td className="num">
                    {r.atEstimated ? 'Not before ' : ''}
                    {r.at ? dateIn(zone, r.at) : 'Pending'}
                  </td>
                  <td>{r.mailbox}</td>
                  <td>
                    {r.campaignId ? (
                      <Link className="link" to={`/w/${workspaceId}/campaigns/${r.campaignId}/sending`}>
                        {r.campaignName}
                      </Link>
                    ) : (
                      <span className="faint">{r.campaignName ?? '–'}</span>
                    )}
                  </td>
                  <td>{TYPE_TEXT[r.type]}</td>
                  <td>
                    <span
                      className="badge"
                      data-tone={
                        r.status === 'sent' || r.status === 'accepted'
                          ? 'ok'
                          : r.status === 'failed'
                            ? 'down'
                            : r.status === 'unknown' || r.status === 'held'
                              ? 'warn'
                              : 'muted'
                      }
                    >
                      {r.statusLabel}
                    </span>
                    {r.simulated ? (
                      <span className="badge" data-tone="info">
                        Simulated
                      </span>
                    ) : null}
                    {r.reasonText ? <p className="act-reason">{r.reasonText}</p> : null}
                  </td>
                  <td>{r.recipient}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list.data && list.data.total > list.data.pageSize ? (
        <div className="pager">
          <button
            type="button"
            className="btn btn--ghost btn--small"
            disabled={page <= 1}
            onClick={() => {
              setPage((p) => p - 1);
            }}
          >
            Previous
          </button>
          <span className="faint num">
            Page {page} of {pages} · {plural(list.data.total, 'record')}
          </span>
          <button
            type="button"
            className="btn btn--ghost btn--small"
            disabled={page >= pages}
            onClick={() => {
              setPage((p) => p + 1);
            }}
          >
            Next
          </button>
        </div>
      ) : null}
    </section>
  );
}

function TodayTab({ workspaceId }: { workspaceId: string }) {
  const [view, setView] = useState('');
  const [kind, key] = view.split(':');
  const filter: Partial<ActivityQuery> =
    kind === 'domain' ? { domain: key } : kind === 'mailbox' ? { mailbox: key } : {};
  const today = useQuery({
    queryKey: [...activityKey(workspaceId), 'today', view],
    queryFn: () => getActivityToday(workspaceId, filter),
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
  const id = useId();
  if (today.isError) return <ErrorNotice error={today.error} onRetry={() => void today.refetch()} />;
  const d = today.data;
  if (!d) return <SkeletonRows rows={6} label="Loading today's activity" />;
  const all = d.domains;
  const s = d.summary;
  return (
    <div className="stack act-tab">
      <div className="act-stats" role="group" aria-label="Today">
        <Stat label="Sent today" value={n(s.sent)} tip={GLOBAL_LIMITS_TEXT.sent} />
        <Stat label="Remaining scheduled today" value={n(s.remainingScheduled)} sub="Estimate: planned times" />
        <Stat label="Total planned today" value={n(s.totalPlanned)} sub="Sent plus remaining scheduled" />
        <SplitStat
          label="Needs attention"
          items={[
            { label: 'Failed', value: s.failed, tone: 'down', tip: 'The provider refused it. Nothing was sent.' },
            { label: 'On hold', value: s.held, tone: 'warn', tip: 'Waiting for a person to review it.' },
            {
              label: 'Uncertain',
              value: s.uncertain,
              tone: 'warn',
              tip: 'It may have gone out. Never resent automatically.',
            },
          ]}
          sub={
            s.inFlight > 0
              ? `${n(s.inFlight)} sending now`
              : s.paused > 0
                ? `${n(s.paused)} in paused campaigns`
                : undefined
          }
        />
        <AllowanceStat allowance={d.workspace} />
      </div>
      <p className="act-note">
        {GLOBAL_LIMITS_TEXT.rolling} Calendar day {dayText(d.date)} in {d.timeZone}.
      </p>

      <section className="panel act-section" aria-labelledby={`${id}-tl`}>
        <div className="act-section__head">
          <h2 id={`${id}-tl`} className="card__title">
            Today’s sending timeline
          </h2>
          <div className="filter-select">
            <label htmlFor={`${id}-view`} className="visually-hidden">
              Show
            </label>
            <select
              id={`${id}-view`}
              className="select select--compact"
              value={view}
              onChange={(e) => {
                setView(e.target.value);
              }}
            >
              <option value="">Whole workspace</option>
              {all.map((dom) => (
                <Fragment key={dom.domain}>
                  <option value={`domain:${dom.domain}`}>{dom.domain}</option>
                  {dom.mailboxes.map((m) => (
                    <option key={m.email} value={`mailbox:${m.email}`}>
                      {'\u00a0\u00a0'}
                      {m.email}
                    </option>
                  ))}
                </Fragment>
              ))}
            </select>
          </div>
        </div>
        <HourChart data={d} zone={d.timeZone} />
      </section>

      <section className="act-section" aria-labelledby={`${id}-dom`}>
        <h2 id={`${id}-dom`} className="card__title">
          By domain and mailbox
        </h2>
        <DomainTable data={d} zone={d.timeZone} />
      </section>

      <Records
        workspaceId={workspaceId}
        base={{ ...filter, from: d.date, to: d.date }}
        zone={d.timeZone}
        title="Today’s sending records"
      />
    </div>
  );
}

function RangePicker({
  presets,
  from,
  to,
  onChange,
  min,
  max,
}: {
  presets: { label: string; from: string; to: string }[];
  from: string;
  to: string;
  onChange: (from: string, to: string) => void;
  min?: string;
  max?: string;
}) {
  const id = useId();
  const active = presets.find((p) => p.from === from && p.to === to);
  return (
    <div className="act-range" role="group" aria-label="Date range">
      <div className="segmented">
        {presets.map((p) => (
          <button
            key={p.label}
            type="button"
            className="tab"
            aria-pressed={active?.label === p.label}
            onClick={() => {
              onChange(p.from, p.to);
            }}
          >
            {p.label}
          </button>
        ))}
      </div>
      <span className="act-range__custom">
        <label htmlFor={`${id}-from`} className="visually-hidden">
          From
        </label>
        <input
          id={`${id}-from`}
          type="date"
          className="input input--compact"
          value={from}
          min={min}
          max={to}
          onChange={(e) => {
            if (e.target.value) onChange(e.target.value, to < e.target.value ? e.target.value : to);
          }}
        />
        <span aria-hidden="true">–</span>
        <label htmlFor={`${id}-to`} className="visually-hidden">
          To
        </label>
        <input
          id={`${id}-to`}
          type="date"
          className="input input--compact"
          value={to}
          min={from}
          max={max}
          onChange={(e) => {
            if (e.target.value) onChange(from, e.target.value);
          }}
        />
      </span>
    </div>
  );
}

function HistoryTab({ workspaceId, today }: { workspaceId: string; today: string }) {
  const [params, setParams] = useSearchParams();
  const yesterday = addDays(today, -1);
  const from = params.get('from') ?? addDays(yesterday, -6);
  const to = params.get('to') ?? yesterday;
  const [day, setDay] = useState<string | null>(null);
  const filter: Partial<ActivityQuery> = {
    from,
    to,
    ...(params.get('campaign') ? { campaign: params.get('campaign') ?? '' } : {}),
    ...(params.get('domain') ? { domain: params.get('domain') ?? '' } : {}),
    ...(params.get('mailbox') ? { mailbox: params.get('mailbox') ?? '' } : {}),
    ...(params.get('type') ? { type: params.get('type') as ActivityQuery['type'] } : {}),
  };
  const history = useQuery({
    queryKey: [...activityKey(workspaceId), 'history', filter],
    queryFn: () => getActivityHistory(workspaceId, filter),
    placeholderData: keepPreviousData,
  });
  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
    setDay(null);
  };
  const id = useId();
  const h = history.data;
  const dates: string[] = [];
  for (let d = from; d <= to && dates.length < 400; d = addDays(d, 1)) dates.push(d);
  const byDate = new Map((h?.days ?? []).map((b) => [b.bucket, b]));
  return (
    <div className="stack act-tab">
      <div className="act-filters">
        <RangePicker
          presets={[
            { label: 'Yesterday', from: yesterday, to: yesterday },
            { label: 'Last 7 days', from: addDays(yesterday, -6), to: yesterday },
            { label: 'Last 30 days', from: addDays(yesterday, -29), to: yesterday },
            { label: 'Last 90 days', from: addDays(yesterday, -89), to: yesterday },
          ]}
          from={from}
          to={to}
          max={today}
          onChange={(f, t) => {
            set({ from: f, to: t });
          }}
        />
        <div className="act-filters__selects">
          <select
            aria-label="Campaign"
            className="select select--compact"
            value={params.get('campaign') ?? ''}
            onChange={(e) => {
              set({ campaign: e.target.value });
            }}
          >
            <option value="">All campaigns</option>
            {(h?.campaigns ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Domain"
            className="select select--compact"
            value={params.get('domain') ?? ''}
            onChange={(e) => {
              set({ domain: e.target.value, mailbox: null });
            }}
          >
            <option value="">All domains</option>
            {(h?.domains ?? []).map((d) => (
              <option key={d.domain} value={d.domain}>
                {d.domain}
              </option>
            ))}
          </select>
          <select
            aria-label="Mailbox"
            className="select select--compact"
            value={params.get('mailbox') ?? ''}
            onChange={(e) => {
              set({ mailbox: e.target.value });
            }}
          >
            <option value="">All mailboxes</option>
            {(h?.domains ?? []).flatMap((d) =>
              d.mailboxes.map((m) => (
                <option key={m.email} value={m.email}>
                  {m.email}
                </option>
              )),
            )}
          </select>
          <select
            aria-label="Message type"
            className="select select--compact"
            value={params.get('type') ?? ''}
            onChange={(e) => {
              set({ type: e.target.value });
            }}
          >
            <option value="">All message types</option>
            {Object.entries(TYPE_TEXT).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>
      </div>
      {history.isError ? <ErrorNotice error={history.error} onRetry={() => void history.refetch()} /> : null}
      {!h ? (
        <SkeletonRows rows={6} label="Loading history" />
      ) : (
        <>
          <div className="act-stats" role="group" aria-label="Selected period">
            <Stat label="Emails sent" value={n(h.totals.sent)} tip={GLOBAL_LIMITS_TEXT.sent} />
            <Stat label="Initial emails" value={n(h.totals.byType.initial)} />
            <Stat label="Follow-ups" value={n(h.totals.byType.follow_up_1 + h.totals.byType.follow_up_2)} />
            <SplitStat
              label="Manual, replies and tests"
              items={[
                { label: 'Manual emails', value: h.totals.byType.manual, tone: 'muted' },
                { label: 'Manual replies', value: h.totals.byType.reply, tone: 'muted' },
                { label: 'Inbox tests', value: h.totals.byType.placement_test, tone: 'muted' },
              ]}
            />
            <SplitStat
              label="Not sent as planned"
              items={[
                { label: 'Failed', value: h.totals.failed, tone: 'down', tip: 'The provider refused it.' },
                { label: 'Uncertain', value: h.totals.uncertain, tone: 'warn', tip: 'It may have gone out.' },
              ]}
            />
          </div>
          <section className="panel act-section" aria-labelledby={`${id}-trend`}>
            <h2 id={`${id}-trend`} className="card__title">
              Daily sending volume
            </h2>
            <TrendChart
              labels={dates.map(dayText)}
              caption={`Emails sent per day, ${from} to ${to} (${h.timeZone})`}
              height={200}
              series={[
                {
                  key: 'sent',
                  label: 'Sent',
                  color: '--tone-accepted',
                  values: dates.map((d) => byDate.get(d)?.sent ?? 0),
                },
                {
                  key: 'failed',
                  label: 'Failed',
                  color: '--tone-bounced',
                  values: dates.map((d) => byDate.get(d)?.failed ?? 0),
                },
              ]}
            />
          </section>
          <section className="act-section" aria-labelledby={`${id}-days`}>
            <h2 id={`${id}-days`} className="card__title">
              By day
            </h2>
            <div
              className="table-scroll table-scroll--keep table-scroll--short"
              tabIndex={0}
              role="region"
              aria-label="Sending by day, table"
            >
              <table className="grid grid--keep act-grid">
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Sent</th>
                    <th scope="col">Initial</th>
                    <th scope="col">Follow-ups</th>
                    <th scope="col">Failed</th>
                    <th scope="col">Uncertain</th>
                    <th scope="col">
                      <span className="visually-hidden">Inspect</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {[...dates]
                    .reverse()
                    .filter((d) => byDate.has(d))
                    .map((d) => {
                      const b = byDate.get(d);
                      return (
                        <tr key={d} data-selected={day === d || undefined}>
                          <th scope="row">{dayText(d)}</th>
                          <td className="num">{n(b?.sent ?? 0)}</td>
                          <td className="num">{n(b?.byType.initial ?? 0)}</td>
                          <td className="num">{n((b?.byType.follow_up_1 ?? 0) + (b?.byType.follow_up_2 ?? 0))}</td>
                          <td className="num">{n(b?.failed ?? 0)}</td>
                          <td className="num">{n(b?.uncertain ?? 0)}</td>
                          <td>
                            <button
                              type="button"
                              className="btn btn--ghost btn--small"
                              aria-pressed={day === d}
                              onClick={() => {
                                setDay(day === d ? null : d);
                              }}
                            >
                              Records
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  {h.days.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="faint">
                        Nothing was sent in this period.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </section>
          {day ? (
            <Records
              key={day}
              workspaceId={workspaceId}
              base={{ ...filter, from: day, to: day }}
              zone={h.timeZone}
              title={`Records on ${dayText(day)}`}
            />
          ) : null}
          <section className="act-section" aria-labelledby={`${id}-dom`}>
            <h2 id={`${id}-dom`} className="card__title">
              By domain and mailbox
            </h2>
            {h.domains.length === 0 ? (
              <p className="empty-state empty-state--inline">No sending in this period.</p>
            ) : (
              <div
                className="table-scroll table-scroll--keep"
                tabIndex={0}
                role="region"
                aria-label="Sending by domain and mailbox, table"
              >
                <table className="grid grid--keep act-grid">
                  <thead>
                    <tr>
                      <th scope="col">Domain or mailbox</th>
                      <th scope="col">Sent</th>
                      <th scope="col">Failed</th>
                      <th scope="col">Uncertain</th>
                    </tr>
                  </thead>
                  {h.domains.map((d) => (
                    <tbody key={d.domain}>
                      <tr className="limits-grid__domain">
                        <th scope="row">
                          <span className="limits-grid__name">{d.domain}</span>
                        </th>
                        <td className="num">{n(d.sent)}</td>
                        <td className="num">{n(d.failed)}</td>
                        <td className="num">{n(d.uncertain)}</td>
                      </tr>
                      {d.mailboxes.map((m) => (
                        <tr key={m.email} className="limits-grid__mailbox">
                          <th scope="row">
                            <span className="limits-grid__name">{m.email}</span>
                            {m.status === null ? (
                              <span className="badge" data-tone="muted">
                                History only
                              </span>
                            ) : null}
                          </th>
                          <td className="num">{n(m.sent)}</td>
                          <td className="num">{n(m.failed)}</td>
                          <td className="num">{n(m.uncertain)}</td>
                        </tr>
                      ))}
                    </tbody>
                  ))}
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function UpcomingTab({ workspaceId, today }: { workspaceId: string; today: string }) {
  const [params, setParams] = useSearchParams();
  const tomorrow = addDays(today, 1);
  const from = params.get('from') ?? tomorrow;
  const to = params.get('to') ?? addDays(tomorrow, 6);
  const [day, setDay] = useState<string | null>(null);
  const q: Partial<ActivityQuery> = { from, to };
  const upcoming = useQuery({
    queryKey: [...activityKey(workspaceId), 'upcoming', q],
    queryFn: () => getActivityUpcoming(workspaceId, q),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const id = useId();
  const u = upcoming.data;
  const total = u ? u.days.reduce((s, d) => s + d.total, 0) : 0;
  return (
    <div className="stack act-tab">
      <div className="act-filters">
        <RangePicker
          presets={[
            { label: 'Tomorrow', from: tomorrow, to: tomorrow },
            { label: 'Next 7 days', from: tomorrow, to: addDays(tomorrow, 6) },
            { label: 'Next 30 days', from: tomorrow, to: addDays(tomorrow, 29) },
          ]}
          from={from}
          to={to}
          min={today}
          onChange={(f, t) => {
            const next = new URLSearchParams(params);
            next.set('from', f);
            next.set('to', t);
            setParams(next, { replace: true });
            setDay(null);
          }}
        />
      </div>
      {upcoming.isError ? <ErrorNotice error={upcoming.error} onRetry={() => void upcoming.refetch()} /> : null}
      {!u ? (
        <SkeletonRows rows={6} label="Loading upcoming sending" />
      ) : (
        <>
          <div className="act-stats" role="group" aria-label="Planned">
            <Stat
              label="Scheduled in this range"
              value={n(total)}
              sub="Confirmed times; the worker checks again before each one"
            />
            <Stat
              label="Conditional follow-ups"
              value={n(u.conditionalFollowUps)}
              sub="Only if the previous step is sent and nobody replies"
            />
            <SplitStat
              label="Waiting for a person"
              items={[
                { label: 'On hold', value: u.held, tone: 'warn' },
                { label: 'Paused', value: u.paused, tone: 'muted' },
              ]}
              sub="Not scheduled until a person acts"
            />
            <Stat
              label="Planned after this range"
              value={n(u.laterThanRange)}
              sub={u.undated > 0 ? `${n(u.undated)} without a time yet` : 'Never hidden, only outside the range'}
            />
          </div>
          <section className="act-section" aria-labelledby={`${id}-days`}>
            <h2 id={`${id}-days`} className="card__title">
              Planned by day
            </h2>
            {u.days.length === 0 ? (
              <p className="empty-state empty-state--inline">Nothing is scheduled in this range.</p>
            ) : (
              <div
                className="table-scroll table-scroll--keep table-scroll--short"
                tabIndex={0}
                role="region"
                aria-label="Planned by day, table"
              >
                <table className="grid grid--keep act-grid">
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      <th scope="col">Initial</th>
                      <th scope="col">Follow-ups</th>
                      <th scope="col">Manual &amp; tests</th>
                      <th scope="col">Total</th>
                      <th scope="col">Notes</th>
                      <th scope="col">
                        <span className="visually-hidden">Inspect</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {u.days.map((d) => (
                      <tr key={d.date} data-selected={day === d.date || undefined}>
                        <th scope="row">{dayText(d.date)}</th>
                        <td className="num">{n(d.byType.initial)}</td>
                        <td className="num">{n(d.byType.follow_up_1 + d.byType.follow_up_2)}</td>
                        <td className="num">{n(d.byType.manual + d.byType.reply + d.byType.placement_test)}</td>
                        <td className="num">{n(d.total)}</td>
                        <td>
                          <span className="badges">
                            {d.overLimit.length > 0 ? (
                              <span
                                className="badge"
                                data-tone="warn"
                                data-tip={d.overLimit
                                  .map((o) => `${o.key}: ${n(o.planned)} planned, limit ${n(o.limit)}`)
                                  .join(' · ')}
                                data-tip-side="bottom"
                              >
                                Above a global limit: the excess waits
                              </span>
                            ) : null}
                            {d.deferred > 0 ? (
                              <span className="badge" data-tone="muted">
                                {n(d.deferred)} deferred by a limit
                              </span>
                            ) : null}
                            {d.pendingReplan > 0 ? (
                              <span className="badge" data-tone="muted">
                                {n(d.pendingReplan)} pending re-plan
                              </span>
                            ) : null}
                          </span>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn btn--ghost btn--small"
                            aria-pressed={day === d.date}
                            onClick={() => {
                              setDay(day === d.date ? null : d.date);
                            }}
                          >
                            Timeline
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {day ? (
            <Records
              key={day}
              workspaceId={workspaceId}
              base={{ from: day, to: day }}
              zone={u.timeZone}
              title={`Planned on ${dayText(day)}`}
              fixedStatus="scheduled"
            />
          ) : null}
          <div className="act-split">
            <section className="act-section" aria-labelledby={`${id}-dom`}>
              <h2 id={`${id}-dom`} className="card__title">
                By domain and mailbox
              </h2>
              <div
                className="table-scroll table-scroll--keep table-scroll--short"
                tabIndex={0}
                role="region"
                aria-label="Planned by domain and mailbox, table"
              >
                <table className="grid grid--keep act-grid">
                  <thead>
                    <tr>
                      <th scope="col">Domain or mailbox</th>
                      <th scope="col">Planned</th>
                      <th scope="col">Global limit</th>
                    </tr>
                  </thead>
                  {u.domains.map((d) => (
                    <tbody key={d.domain}>
                      <tr className="limits-grid__domain">
                        <th scope="row">{d.domain}</th>
                        <td className="num">{n(d.total)}</td>
                        <td className="num">
                          <LimitValue allowance={{ limit: d.limit, inherited: d.inherited }} perDay />
                        </td>
                      </tr>
                      {u.mailboxes
                        .filter((m) => m.domain === d.domain)
                        .map((m) => (
                          <tr key={m.email} className="limits-grid__mailbox">
                            <th scope="row">{m.email}</th>
                            <td className="num">{n(m.total)}</td>
                            <td className="num">
                              <LimitValue allowance={{ limit: m.limit, inherited: m.inherited }} perDay />
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  ))}
                </table>
              </div>
            </section>
            <section className="act-section" aria-labelledby={`${id}-camp`}>
              <h2 id={`${id}-camp`} className="card__title">
                By campaign
              </h2>
              <div
                className="table-scroll table-scroll--keep table-scroll--short"
                tabIndex={0}
                role="region"
                aria-label="Planned by campaign, table"
              >
                <table className="grid grid--keep act-grid">
                  <thead>
                    <tr>
                      <th scope="col">Campaign</th>
                      <th scope="col">Scheduled</th>
                      <th scope="col">Conditional</th>
                    </tr>
                  </thead>
                  <tbody>
                    {u.campaigns.map((c) => (
                      <tr key={c.id ?? 'other'}>
                        <th scope="row">
                          {c.id && !c.deleted ? (
                            <Link className="link" to={`/w/${workspaceId}/campaigns/${c.id}/sending`}>
                              {c.name}
                            </Link>
                          ) : (
                            c.name
                          )}
                        </th>
                        <td className="num">{n(c.scheduled)}</td>
                        <td className="num">{n(c.conditional)}</td>
                      </tr>
                    ))}
                    {u.campaigns.length === 0 ? (
                      <tr>
                        <td colSpan={3} className="faint">
                          No running campaign has planned work.
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
          <p className="act-note">
            Times are planned estimates in {u.timeZone}. Every message is checked again just before it goes out; limits
            and pauses can move it later, never earlier.
          </p>
        </>
      )}
    </div>
  );
}

export function SendingActivityPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle('Sending Activity');
  const [params, setParams] = useSearchParams();
  const tab = (TABS.find((t) => t.key === params.get('tab'))?.key ?? 'today') satisfies Tab;
  const overview = useSendingOverview(workspace.id);
  const today = overview.data?.reportingDate;
  return (
    <div className="stack act-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Sending Activity</h1>
          <p className="tool-head__lead">
            Monitor sent emails, available capacity and upcoming sending schedules across your workspace.
          </p>
        </div>
        <Link className="btn btn--secondary btn--small" to={`/w/${workspace.id}/sending/limits`}>
          <ShieldIcon aria-hidden /> Global limits
        </Link>
      </header>
      {overview.data ? (
        <ZoneSuggestion
          workspaceId={workspace.id}
          chosen={overview.data.reportingTimeZoneChosen}
          canEdit={workspace.permissions.includes('sending.limits')}
        />
      ) : null}
      <div className="tabs-bar">
        <div className="view-tabs" role="tablist" aria-label="Sending Activity views">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              className="tab"
              aria-selected={tab === t.key}
              onClick={() => {
                // Each tab is its own history entry, so Back returns to the previous view.
                setParams(t.key === 'today' ? {} : { tab: t.key });
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" aria-label={TABS.find((t) => t.key === tab)?.label}>
        {tab === 'today' ? (
          <TodayTab key={workspace.id} workspaceId={workspace.id} />
        ) : !today ? (
          <SkeletonRows rows={6} label="Loading" />
        ) : tab === 'history' ? (
          <HistoryTab key={workspace.id} workspaceId={workspace.id} today={today} />
        ) : (
          <UpcomingTab key={workspace.id} workspaceId={workspace.id} today={today} />
        )}
      </div>
      {overview.isError ? <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} /> : null}
      <p className="act-note">
        Counts update on their own while this page is open
        {overview.data ? `, by calendar day in ${overview.data.reportingTimeZone}` : ''}.
      </p>
    </div>
  );
}
